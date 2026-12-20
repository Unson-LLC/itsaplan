import { describe, it, expect } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../config';
import { execute } from '../execute';

describe('command timeout environment', () => {
  it('passes the resolved timeout to each command, including per-agent overrides', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'itsaplan-timeout-'));
    try {
      const path = join(dir, 'runner.json');
      await writeFile(
        path,
        JSON.stringify({
          url: 'http://localhost:3000',
          command: 'printf \'%s\' "$ITSAPLAN_TIMEOUT_MS"',
          timeoutMs: 10800000,
          env: { ITSAPLAN_TIMEOUT_MS: '1500000' },
          agents: [{ apiKey: 'first' }, { apiKey: 'second', timeoutMs: 60000 }],
        }),
      );
      const configs = await loadConfig(path);
      for (const config of configs) {
        const result = await execute(config, {
          prompt: '',
          systemPrompt: '',
          env: { ITSAPLAN_TIMEOUT_MS: '1' },
        });
        expect(result).toEqual({ status: 'success', output: String(config.timeoutMs) });
      }
      expect(configs.map((config) => config.timeoutMs)).toEqual([10800000, 60000]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('timeout cost observation', () => {
  const fake = `import sys, os\nopen(os.environ["EMIT_LOG"], "a").write(" ".join(sys.argv[1:]) + "\\n")\n`;

  async function run(command: string, timeoutMs: number, emitFlag: string | undefined) {
    const dir = await mkdtemp(join(tmpdir(), 'itsaplan-emit-'));
    try {
      const log = join(dir, 'log');
      const bin = join(dir, 'emit.py');
      await writeFile(bin, fake);
      await writeFile(log, '');
      const env: Record<string, string> = {
        EMIT_LOG: log,
        COST_OBSERVATION_EMIT_BIN: bin,
        // The dummy child records itself the way run-scratch's EXIT trap does.
        CHILD_LOG: log,
      };
      if (emitFlag !== undefined) env.COST_OBSERVATION_EMIT = emitFlag;
      const [config] = await loadConfigFor(dir, command, timeoutMs);
      const result = await execute(config, { prompt: '', systemPrompt: '', env });
      const lines = (await readFile(log, 'utf8')).split('\n').filter(Boolean);
      return { result, lines };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async function loadConfigFor(dir: string, command: string, timeoutMs: number) {
    const path = join(dir, 'runner.json');
    await writeFile(
      path,
      JSON.stringify({ url: 'http://localhost:3000', apiKey: 'k', command, timeoutMs }),
    );
    return loadConfig(path);
  }

  const trap = `trap 'echo child >> "$CHILD_LOG"' EXIT;`;

  it('emits one timeout record when SIGKILL prevents the EXIT trap', async () => {
    const { result, lines } = await run(`${trap} sleep 30`, 300, '1');
    expect(result.status).toBe('failed');
    expect(result.error).toContain('Timed out');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('--exit-code 124');
    expect(lines[0]).toContain('--cli-started 1');
  });

  it('does not emit from the parent after a normal exit', async () => {
    const { result, lines } = await run(`${trap} true`, 5000, '1');
    expect(result.status).toBe('success');
    expect(lines).toEqual(['child']);
  });

  it('does not emit from the parent after a non-timeout failure', async () => {
    const { result, lines } = await run(`${trap} exit 1`, 5000, '1');
    expect(result.status).toBe('failed');
    expect(lines).toEqual(['child']);
  });

  it('never emits when the switch is unset or 0', async () => {
    for (const flag of [undefined, '0']) {
      const { result, lines } = await run('sleep 30', 300, flag);
      expect(result.error).toContain('Timed out');
      expect(lines).toEqual([]);
    }
  });

  it('does not emit when the run is aborted, even at the timeout', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'itsaplan-emit-'));
    try {
      const log = join(dir, 'log');
      const bin = join(dir, 'emit.py');
      await writeFile(bin, fake);
      await writeFile(log, '');
      const [config] = await loadConfigFor(dir, 'sleep 30', 300);
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 300);
      const result = await execute(
        config,
        {
          prompt: '',
          systemPrompt: '',
          env: { COST_OBSERVATION_EMIT: '1', COST_OBSERVATION_EMIT_BIN: bin, EMIT_LOG: log },
        },
        { signal: controller.signal },
      );
      expect(result.status).toBe('failed');
      expect(result.error).not.toContain('Timed out');
      expect(await readFile(log, 'utf8')).toBe('');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps the run result when the emit script fails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'itsaplan-emit-'));
    try {
      const bin = join(dir, 'emit.py');
      await writeFile(bin, 'import sys\nsys.exit(1)\n');
      const [config] = await loadConfigFor(dir, 'sleep 30', 300);
      const result = await execute(config, {
        prompt: '',
        systemPrompt: '',
        env: { COST_OBSERVATION_EMIT: '1', COST_OBSERVATION_EMIT_BIN: bin },
      });
      expect(result.status).toBe('failed');
      expect(result.error).toContain('Timed out');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps the run result when the emit script is missing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'itsaplan-emit-'));
    try {
      const [config] = await loadConfigFor(dir, 'sleep 30', 300);
      const result = await execute(config, {
        prompt: '',
        systemPrompt: '',
        env: { COST_OBSERVATION_EMIT: '1', COST_OBSERVATION_EMIT_BIN: join(dir, 'none.py') },
      });
      expect(result.status).toBe('failed');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
