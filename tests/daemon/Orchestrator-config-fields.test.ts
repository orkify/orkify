/**
 * Every setting of a process passes through several hand-written lists: the one a
 * deploy builds, the one a restore builds, and the one that decides whether a new
 * release can roll in or needs a restart. A setting missing from one of them is
 * silently dropped, or restarts an app for nothing. These tests name every setting,
 * and fail when a new one is added without a decision.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CronJob, ProcessConfig } from '../../src/types/index.js';
import { ExecMode } from '../../src/constants.js';
import { ManagedProcess } from '../../src/daemon/ManagedProcess.js';
import { Orchestrator } from '../../src/daemon/Orchestrator.js';

/**
 * What a deploy does when only this setting differs from the running process:
 * - restart: the process is replaced (requests can fail in between)
 * - reload: the release rolls in worker by worker, and the setting is handed over
 * - other: explained at the entry
 */
type Effect = 'other' | 'reload' | 'restart';

const CRON: CronJob[] = [{ schedule: '*/5 * * * *', path: '/api/cron/check' }];

describe('settings of a process', () => {
  let tempDir: string;
  let script: string;
  let otherScript: string;
  let events: Array<{ processName: string; cron: CronJob[] }>;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'orkify-config-fields-'));
    script = join(tempDir, 'app.js');
    otherScript = join(tempDir, 'other.js');
    writeFileSync(script, '');
    writeFileSync(otherScript, '');
    events = [];
    vi.spyOn(ManagedProcess.prototype, 'start').mockResolvedValue();
    vi.spyOn(ManagedProcess.prototype, 'stop').mockResolvedValue();
    vi.spyOn(ManagedProcess.prototype, 'canReload').mockReturnValue(true);
    vi.spyOn(ManagedProcess.prototype, 'reload').mockResolvedValue(true);
    vi.spyOn(ManagedProcess.prototype, 'isRunning').mockReturnValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function orchestrator(): Orchestrator {
    const orkify = new Orchestrator();
    orkify.on('cron:change', (event) => events.push(event));
    return orkify;
  }

  /** A process with every setting set, none at its default. */
  function full(): Required<ProcessConfig> {
    return {
      name: 'api',
      script,
      cwd: tempDir,
      workerCount: 2,
      execMode: ExecMode.CLUSTER,
      watch: false,
      watchPaths: ['src'],
      env: { A: 'one' },
      nodeArgs: ['--max-old-space-size=256'],
      args: ['--flag'],
      killTimeout: 1111,
      maxRestarts: 7,
      minUptime: 2222,
      restartDelay: 333,
      sticky: true,
      port: 4100,
      host: '127.0.0.1',
      reloadRetries: 2,
      healthCheck: '/health',
      logMaxSize: 2_000_000,
      logMaxFiles: 4,
      logMaxAge: 86_400_000,
      restartOnMemory: 500_000_000,
      cron: CRON,
      framework: 'nextjs',
    };
  }

  /** Another value for each setting, and what a deploy does with the difference. */
  function changes(): Record<keyof ProcessConfig, { effect: Effect; value: unknown }> {
    return {
      // Another name is another process
      name: { effect: 'other', value: 'api' },
      script: { effect: 'restart', value: otherScript },
      // Every release has a folder of its own
      cwd: { effect: 'reload', value: join(tempDir ?? '', 'next') },
      workerCount: { effect: 'restart', value: 3 },
      // Follows from workerCount, not a setting of its own
      execMode: { effect: 'other', value: ExecMode.CLUSTER },
      watch: { effect: 'restart', value: true },
      watchPaths: { effect: 'restart', value: ['lib'] },
      env: { effect: 'reload', value: { A: 'two', B: 'new' } },
      nodeArgs: { effect: 'restart', value: ['--max-old-space-size=512'] },
      args: { effect: 'restart', value: ['--other'] },
      killTimeout: { effect: 'restart', value: 1112 },
      maxRestarts: { effect: 'restart', value: 8 },
      minUptime: { effect: 'restart', value: 2223 },
      restartDelay: { effect: 'restart', value: 334 },
      sticky: { effect: 'restart', value: false },
      port: { effect: 'restart', value: 4101 },
      host: { effect: 'restart', value: '0.0.0.0' },
      reloadRetries: { effect: 'restart', value: 1 },
      healthCheck: { effect: 'restart', value: '/ready' },
      logMaxSize: { effect: 'restart', value: 3_000_000 },
      logMaxFiles: { effect: 'restart', value: 5 },
      logMaxAge: { effect: 'restart', value: 172_800_000 },
      restartOnMemory: { effect: 'restart', value: 600_000_000 },
      // The daemon runs the jobs, the app only answers them
      cron: { effect: 'reload', value: [{ schedule: '0 * * * *', path: '/api/cron/hourly' }] },
      framework: { effect: 'reload', value: 'other' },
    };
  }

  /** The settings in the source of `ProcessConfig`, so that a new one cannot be missed. */
  function declaredSettings(): string[] {
    const source = readFileSync(join(process.cwd(), 'src/types/index.ts'), 'utf-8');
    const body = /export interface ProcessConfig \{([\s\S]*?)\n\}/.exec(source)?.[1] ?? '';
    return Array.from(body.matchAll(/^ {2}(\w+)\??:/gm), (match) => match[1]);
  }

  const configOf = (orkify: Orchestrator) => orkify.getProcessByName('api')?.config;
  const settings = Object.keys(changes()) as Array<keyof ProcessConfig>;

  it('are all named here', () => {
    expect(declaredSettings().length).toBeGreaterThan(20);
    expect(settings.sort()).toEqual(declaredSettings().sort());
    expect(Object.keys(full()).sort()).toEqual(declaredSettings().sort());
  });

  it('all reach a process that a deploy starts', async () => {
    const orkify = orchestrator();
    expect(await orkify.reconcile([full()])).toMatchObject({ started: ['api'] });
    expect(configOf(orkify)).toMatchObject({
      ...full(),
      env: expect.objectContaining({ A: 'one' }),
    });
  });

  it('all reach a process that a restore starts', async () => {
    const orkify = orchestrator();
    await orkify.restoreFromMemory([full()]);
    expect(configOf(orkify)).toMatchObject({
      ...full(),
      env: expect.objectContaining({ A: 'one' }),
    });
  });

  it('all come back from the configuration that a snapshot saves', async () => {
    const orkify = orchestrator();
    await orkify.reconcile([full()]);
    const saved = structuredClone(configOf(orkify)) as ProcessConfig;

    const restored = orchestrator();
    await restored.restoreFromMemory([saved]);
    expect(configOf(restored)).toEqual(saved);
  });

  it('all reach a process that a deploy restarts', async () => {
    const orkify = orchestrator();
    await orkify.reconcile([{ ...full(), port: 4999 }]);
    expect(await orkify.reconcile([full()])).toMatchObject({ started: ['api'], reloaded: [] });
    expect(configOf(orkify)).toMatchObject({
      ...full(),
      env: expect.objectContaining({ A: 'one' }),
    });
  });

  describe.each(settings)('%s', (key) => {
    const { effect } = changes()[key];

    it.runIf(effect === 'restart')('restarts the process when a release changes it', async () => {
      const orkify = orchestrator();
      await orkify.reconcile([full()]);
      const result = await orkify.reconcile([{ ...full(), [key]: changes()[key].value }]);
      expect(result).toEqual({ started: ['api'], reloaded: [], deleted: [], failed: [] });
      expect(ManagedProcess.prototype.reload).not.toHaveBeenCalled();
      expect(configOf(orkify)?.[key]).toEqual(changes()[key].value);
    });

    it.runIf(effect === 'reload')(
      'rolls in a release that changes it, without a restart',
      async () => {
        const orkify = orchestrator();
        await orkify.reconcile([full()]);
        const first = orkify.getProcessByName('api');
        const result = await orkify.reconcile([{ ...full(), [key]: changes()[key].value }]);
        expect(result).toEqual({ started: [], reloaded: ['api'], deleted: [], failed: [] });
        expect(ManagedProcess.prototype.stop).not.toHaveBeenCalled();
        expect(orkify.getProcessByName('api')).toBe(first);
        // The reload is what applies it to the running process
        // (a Next.js app gets a generated key on top of its own environment)
        const { value } = changes()[key];
        expect(ManagedProcess.prototype.reload).toHaveBeenCalledWith(
          expect.objectContaining({ [key]: key === 'env' ? expect.objectContaining(value) : value })
        );
      }
    );

    it.runIf(key === 'name')('is another process under another name', async () => {
      const orkify = orchestrator();
      await orkify.reconcile([full()]);
      const result = await orkify.reconcile([{ ...full(), name: 'web' }]);
      expect(result).toEqual({ started: ['web'], reloaded: [], deleted: ['api'], failed: [] });
    });

    it.runIf(key === 'execMode')('follows from the number of workers', async () => {
      const orkify = orchestrator();
      await orkify.reconcile([
        { ...full(), sticky: false, workerCount: 1, execMode: ExecMode.CLUSTER },
      ]);
      expect(configOf(orkify)?.execMode).toBe(ExecMode.FORK);
    });
  });

  it('restarts when the PORT variable changes, which the primary has bound', async () => {
    const orkify = orchestrator();
    await orkify.reconcile([full()], { PORT: '4000' });
    expect(await orkify.reconcile([full()], { PORT: '4001' })).toMatchObject({ started: ['api'] });
  });

  /** The scheduler in the daemon knows the cron jobs only from these events. */
  describe('cron jobs are announced', () => {
    const other: CronJob[] = [{ schedule: '0 * * * *', path: '/api/cron/hourly' }];
    const without = () => ({ ...full(), cron: undefined });

    it('when a process is started by hand, and withdrawn when it is deleted', async () => {
      const orkify = orchestrator();
      await orkify.up({ script, name: 'api', cwd: tempDir, cron: CRON });
      expect(events).toEqual([{ processName: 'api', cron: CRON }]);
      await orkify.delete('api');
      expect(events.at(-1)).toEqual({ processName: 'api', cron: [] });
    });

    it('as none for a process without cron jobs', async () => {
      const orkify = orchestrator();
      await orkify.up({ script, name: 'api', cwd: tempDir });
      expect(events).toEqual([{ processName: 'api', cron: [] }]);
    });

    it('when a deploy starts the process', async () => {
      await orchestrator().reconcile([full()]);
      expect(events).toEqual([{ processName: 'api', cron: CRON }]);
    });

    it('when a restore starts the process', async () => {
      await orchestrator().restoreFromMemory([full()]);
      expect(events).toEqual([{ processName: 'api', cron: CRON }]);
    });

    it.each([
      ['other jobs', other, other],
      ['the same jobs', CRON, CRON],
      ['no jobs any more', undefined, []],
      ['an empty list', [], []],
    ])('when a deploy rolls in a release with %s', async (_label, cron, announced) => {
      const orkify = orchestrator();
      await orkify.reconcile([full()]);
      events.length = 0;
      expect(await orkify.reconcile([{ ...full(), cron }])).toMatchObject({ reloaded: ['api'] });
      expect(events).toEqual([{ processName: 'api', cron: announced }]);
    });

    it('when a deploy gives a process its first jobs', async () => {
      const orkify = orchestrator();
      await orkify.reconcile([without()]);
      events.length = 0;
      expect(await orkify.reconcile([full()])).toMatchObject({ reloaded: ['api'] });
      expect(events).toEqual([{ processName: 'api', cron: CRON }]);
    });

    it('with the jobs of the new release when a deploy has to restart the process', async () => {
      const orkify = orchestrator();
      await orkify.reconcile([full()]);
      events.length = 0;
      await orkify.reconcile([{ ...full(), port: 4101, cron: other }]);
      // Withdrawn with the old process, announced with the new one
      expect(events).toEqual([
        { processName: 'api', cron: [] },
        { processName: 'api', cron: other },
      ]);
    });

    it('as withdrawn when a deploy removes the process', async () => {
      const orkify = orchestrator();
      await orkify.reconcile([full()]);
      events.length = 0;
      await orkify.reconcile([{ ...full(), name: 'web', cron: other }]);
      expect(events).toEqual([
        { processName: 'api', cron: [] },
        { processName: 'web', cron: other },
      ]);
    });

    it.each([
      ['is incomplete', () => vi.mocked(ManagedProcess.prototype.reload).mockResolvedValue(false)],
      [
        'throws',
        () => vi.mocked(ManagedProcess.prototype.reload).mockRejectedValue(new Error('x')),
      ],
    ])('not when the reload %s: the old release keeps its jobs', async (_label, fail) => {
      const orkify = orchestrator();
      await orkify.reconcile([full()]);
      events.length = 0;
      fail();
      expect(await orkify.reconcile([{ ...full(), cron: other }])).toMatchObject({
        failed: ['api'],
      });
      expect(events).toEqual([]);
    });

    it('again when the release before is rolled back in', async () => {
      const orkify = orchestrator();
      await orkify.reconcile([full()]);
      await orkify.reconcile([{ ...full(), cron: other }]);
      events.length = 0;
      await orkify.reconcile([full()]);
      expect(events).toEqual([{ processName: 'api', cron: CRON }]);
    });

    it('not when a process is stopped: it may be started again', async () => {
      const orkify = orchestrator();
      await orkify.reconcile([full()]);
      events.length = 0;
      await orkify.down('api');
      await orkify.restart('api');
      await orkify.reload('api');
      expect(events).toEqual([]);
    });
  });
});
