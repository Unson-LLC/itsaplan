import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { presetOf, type RunnerConfig } from './config';
import { presetArgv, presetPrompt, type Preset } from './presets';

// Runs one task: the command the preset builds, or the operator's own in a shell, with the
// task on stdin and its context in the environment. Everything the agent needs beyond the
// task — the issue, its comments, its fields — it reads itself through the API or MCP with
// the key handed to it here.

// A queued run and a chat message differ only in these.
export interface Task {
  prompt: string;
  // A preset with no flag for it puts this in front of the prompt; the operator's own
  // command reads it from the environment.
  systemPrompt: string;
  env: Record<string, string>;
  // The coding agent session to resume, for a preset that keeps them.
  sessionId?: string | null;
}

export interface Outcome {
  status: 'success' | 'failed';
  output: string;
  error?: string;
}

// Only the tail of each stream is reported, so a long transcript still shows its ending —
// the part that says what the agent did — without sending megabytes back.
const OUTPUT_LIMIT = 8000;
const ERROR_LIMIT = 400;

// Applied as the output arrives, so a command that prints for half an hour does not buffer
// all of it to have everything but the last few kilobytes thrown away.
function tail(text: string, limit: number): string {
  return text.length <= limit ? text : `…${text.slice(-limit)}`;
}

function childEnv(config: RunnerConfig, task: Task): Record<string, string> {
  return {
    ...(process.env as Record<string, string>),
    ...config.env,
    ITSAPLAN_URL: config.url,
    ITSAPLAN_API_KEY: config.apiKey,
    ...task.env,
    ITSAPLAN_TIMEOUT_MS: String(config.timeoutMs),
  };
}

// The command gets its own process group, so the Ctrl-C that stops the runner does not
// reach it — the runner promises to finish what is in flight. The timeout and the
// member's stop then have to kill that group themselves, or a command that is a
// pipeline leaves its children behind.
function killGroup(pid: number): void {
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

const EMIT_FALLBACK = '/opt/itsaplan-runner/bin/cost_observation_emit.py';
const EMIT_TIMEOUT_MS = 15000;

function emitScript(env: Record<string, string>): string | null {
  const entry = process.argv[1];
  const candidates = [
    env.COST_OBSERVATION_EMIT_BIN,
    entry ? join(dirname(entry), 'cost_observation_emit.py') : undefined,
    EMIT_FALLBACK,
  ];
  return candidates.find((path) => path && existsSync(path)) ?? null;
}

// A command stopped by SIGKILL cannot run its own EXIT trap, so the runner records the
// timed-out attempt once. Exit code 124 is what the emit script maps to reason "timeout".
// Never fails the run, and logs no prompt, output or environment value.
async function emitTimeout(env: Record<string, string>, startedMs: number): Promise<void> {
  if (env.COST_OBSERVATION_EMIT !== '1') return;
  const script = emitScript(env);
  if (!script) {
    console.error('cost observation: emit script not found');
    return;
  }
  await new Promise<void>((resolve) => {
    execFile(
      'python3',
      [
        '-I',
        script,
        '--exit-code',
        '124',
        '--started',
        String(startedMs / 1000),
        '--cli-started',
        '1',
      ],
      { env, timeout: EMIT_TIMEOUT_MS, killSignal: 'SIGKILL' },
      (error) => {
        if (error) console.error('cost observation: emit failed');
        resolve();
      },
    );
  });
}

// A preset is spawned directly, with no shell in between: the session id and the
// operator's arguments reach the command as they are, with nothing to quote. The
// operator's own command goes through a shell, which is what it was written for.
function spawnArgs(
  config: RunnerConfig,
  preset: Preset | undefined,
  task: Task,
): [string, string[]] {
  if (!preset) return ['sh', ['-c', config.command ?? '']];
  return [
    preset.bin,
    presetArgv(preset, task.sessionId ?? null, task.systemPrompt, config.args, task.prompt),
  ];
}

// A CLI that took the task as an argument would read it twice if it also arrived here.
function stdinText(preset: Preset | undefined, task: Task): string {
  if (!preset) return task.prompt;
  if (preset.promptVia === 'arg') return '';
  return presetPrompt(preset, task.systemPrompt, task.prompt);
}

// `onData` sees stdout as it arrives, for a caller that reports the output while the
// command is still running. `signal` ends the command the way the timeout does, for a
// chat answer the member stopped.
export async function execute(
  config: RunnerConfig,
  task: Task,
  opts: { onData?: (chunk: string) => void; signal?: AbortSignal } = {},
): Promise<Outcome> {
  const preset = presetOf(config);
  const [bin, args] = spawnArgs(config, preset, task);
  const env = childEnv(config, task);
  const startedMs = Date.now();
  const child = spawn(bin, args, {
    cwd: config.cwd,
    env,
    detached: true,
  });

  const kill = () => {
    if (child.pid !== undefined) killGroup(child.pid);
  };
  let timedOut = false;
  const timer = setTimeout(() => {
    // The command already ended or was stopped: the exit is not a timeout and nothing is killed.
    if (opts.signal?.aborted || child.exitCode !== null || child.signalCode !== null) return;
    timedOut = true;
    kill();
  }, config.timeoutMs);
  opts.signal?.addEventListener('abort', kill, { once: true });

  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    stdout = tail(stdout + chunk, OUTPUT_LIMIT);
    opts.onData?.(chunk);
  });
  child.stderr.on('data', (chunk: string) => {
    stderr = tail(stderr + chunk, ERROR_LIMIT);
  });
  // A command that ignores stdin closes the pipe before the prompt is written, which is an
  // EPIPE the runner has no reason to fail on.
  child.stdin.on('error', () => {});
  child.stdin.end(stdinText(preset, task));

  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (exitCode, exitSignal) => resolve({ code: exitCode, signal: exitSignal }));
  });

  let code: number | null;
  let signal: string | null;
  try {
    ({ code, signal } = await exited);
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', kill);
  }

  const output = stdout.trim();
  if (code === 0) return { status: 'success', output };
  // The timeout says more about the failure than whatever the command printed. Only a
  // SIGKILL exit proves the runner's kill ended the command: the timer can fire just
  // after the command exited by itself, before the exit status is seen.
  if (timedOut && signal === 'SIGKILL') {
    await emitTimeout(env, startedMs);
    return { status: 'failed', output, error: `Timed out after ${config.timeoutMs}ms` };
  }
  return {
    status: 'failed',
    output,
    error:
      stderr.trim() || (signal ? `Command killed by ${signal}` : `Command exited with ${code}`),
  };
}
