import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProcessConfig } from '../../src/types/index.js';
import {
  DEFAULT_LOG_MAX_AGE,
  DEFAULT_LOG_MAX_FILES,
  DEFAULT_LOG_MAX_SIZE,
  DEFAULT_MAX_RESTARTS,
  DEFAULT_MIN_UPTIME,
  DEFAULT_RELOAD_RETRIES,
  DEFAULT_RESTART_DELAY,
  ExecMode,
  KILL_TIMEOUT,
} from '../../src/constants.js';
import { ManagedProcess } from '../../src/daemon/ManagedProcess.js';
import { Orchestrator } from '../../src/daemon/Orchestrator.js';
import { allAppsReady } from './wait-for.js';

describe('Orchestrator.reconcile', () => {
  let tempDir: string;
  let scriptPath: string;
  let scriptPath2: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'orkify-reconcile-test-'));
    scriptPath = join(tempDir, 'app.js');
    scriptPath2 = join(tempDir, 'worker.js');

    const appScript = `
      const http = require('http');
      const server = http.createServer((req, res) => res.end('ok'));
      server.listen(0, () => { if (process.send) process.send('ready'); });
      process.on('SIGTERM', () => server.close(() => process.exit(0)));
    `;

    writeFileSync(scriptPath, appScript);
    writeFileSync(scriptPath2, appScript);
  });

  afterEach(async () => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function makeConfig(name: string, overrides?: Partial<ProcessConfig>): ProcessConfig {
    return {
      name,
      script: scriptPath,
      cwd: tempDir,
      workerCount: 1,
      execMode: ExecMode.FORK,
      watch: false,
      env: {},
      nodeArgs: [],
      args: [],
      killTimeout: KILL_TIMEOUT,
      maxRestarts: DEFAULT_MAX_RESTARTS,
      minUptime: DEFAULT_MIN_UPTIME,
      restartDelay: DEFAULT_RESTART_DELAY,
      sticky: false,
      reloadRetries: DEFAULT_RELOAD_RETRIES,
      logMaxSize: DEFAULT_LOG_MAX_SIZE,
      logMaxFiles: DEFAULT_LOG_MAX_FILES,
      logMaxAge: DEFAULT_LOG_MAX_AGE,
      ...overrides,
    };
  }

  it('starts new processes that are not running', async () => {
    const orkify = new Orchestrator();

    try {
      const result = await orkify.reconcile([makeConfig('api'), makeConfig('worker')]);

      expect(result.started).toEqual(['api', 'worker']);
      expect(result.reloaded).toEqual([]);
      expect(result.deleted).toEqual([]);
      expect(orkify.list()).toHaveLength(2);
    } finally {
      await orkify.shutdown();
    }
  }, 15000);

  it('reloads unchanged processes', async () => {
    const orkify = new Orchestrator();

    try {
      // Start an initial process
      await orkify.up({ script: scriptPath, name: 'api', workers: 1, cwd: tempDir });
      await allAppsReady(orkify);

      // Reconcile with the same config
      const result = await orkify.reconcile([makeConfig('api')]);

      expect(result.started).toEqual([]);
      expect(result.reloaded).toEqual(['api']);
      expect(result.deleted).toEqual([]);
    } finally {
      await orkify.shutdown();
    }
  }, 15000);

  it('deletes processes not in target configs', async () => {
    const orkify = new Orchestrator();

    try {
      await orkify.up({ script: scriptPath, name: 'api', workers: 1, cwd: tempDir });
      await orkify.up({ script: scriptPath, name: 'old-worker', workers: 1, cwd: tempDir });
      await allAppsReady(orkify);

      // Reconcile with only 'api' — 'old-worker' should be deleted
      const result = await orkify.reconcile([makeConfig('api')]);

      expect(result.deleted).toEqual(['old-worker']);
      expect(orkify.getProcessByName('old-worker')).toBeUndefined();
    } finally {
      await orkify.shutdown();
    }
  }, 15000);

  it('replaces processes with changed config', async () => {
    const orkify = new Orchestrator();

    try {
      await orkify.up({ script: scriptPath, name: 'api', workers: 1, cwd: tempDir });
      await allAppsReady(orkify);

      // Reconcile with a different script — should delete + re-up
      const result = await orkify.reconcile([makeConfig('api', { script: scriptPath2 })]);

      // Changed config causes delete + start, which appears as 'started'
      expect(result.started).toEqual(['api']);
      expect(orkify.list()).toHaveLength(1);
    } finally {
      await orkify.shutdown();
    }
  }, 15000);

  it('handles empty target configs (deletes all)', async () => {
    const orkify = new Orchestrator();

    try {
      await orkify.up({ script: scriptPath, name: 'api', workers: 1, cwd: tempDir });
      await allAppsReady(orkify);

      const result = await orkify.reconcile([]);

      expect(result.deleted).toEqual(['api']);
      expect(orkify.list()).toHaveLength(0);
    } finally {
      await orkify.shutdown();
    }
  }, 15000);

  it('merges env from second argument', async () => {
    const orkify = new Orchestrator();

    try {
      const config = makeConfig('api', { env: { APP_ENV: 'production' } });
      await orkify.reconcile([config], { SECRET: 'value' });

      const running = orkify.list();
      expect(running).toHaveLength(1);
      expect(running[0].name).toBe('api');
    } finally {
      await orkify.shutdown();
    }
  }, 15000);

  it('detects cron config change', async () => {
    const orkify = new Orchestrator();

    try {
      await orkify.up({
        script: scriptPath,
        name: 'api',
        workers: 1,
        cwd: tempDir,
        cron: [{ schedule: '*/5 * * * *', path: '/api/cron/check' }],
      });
      await allAppsReady(orkify);

      const result = await orkify.reconcile([
        makeConfig('api', { cron: [{ schedule: '*/10 * * * *', path: '/api/cron/check' }] }),
      ]);

      expect(result.started).toEqual(['api']);
    } finally {
      await orkify.shutdown();
    }
  }, 15000);

  it('treats identical cron as unchanged', async () => {
    const orkify = new Orchestrator();

    try {
      const cron = [{ schedule: '*/5 * * * *', path: '/api/cron/check' }];
      await orkify.up({ script: scriptPath, name: 'api', workers: 1, cwd: tempDir, cron });
      await allAppsReady(orkify);

      const result = await orkify.reconcile([makeConfig('api', { cron })]);

      expect(result.reloaded).toEqual(['api']);
    } finally {
      await orkify.shutdown();
    }
  }, 15000);

  it('detects cron added where none existed', async () => {
    const orkify = new Orchestrator();

    try {
      await orkify.up({ script: scriptPath, name: 'api', workers: 1, cwd: tempDir });
      await allAppsReady(orkify);

      const result = await orkify.reconcile([
        makeConfig('api', { cron: [{ schedule: '*/5 * * * *', path: '/health' }] }),
      ]);

      expect(result.started).toEqual(['api']);
    } finally {
      await orkify.shutdown();
    }
  }, 15000);

  it('detects extra cron job added', async () => {
    const orkify = new Orchestrator();

    try {
      const cron = [{ schedule: '*/5 * * * *', path: '/api/cron/check' }];
      await orkify.up({ script: scriptPath, name: 'api', workers: 1, cwd: tempDir, cron });
      await allAppsReady(orkify);

      const result = await orkify.reconcile([
        makeConfig('api', {
          cron: [...cron, { schedule: '0 * * * *', path: '/api/cron/hourly' }],
        }),
      ]);

      expect(result.started).toEqual(['api']);
    } finally {
      await orkify.shutdown();
    }
  }, 15000);

  // No child processes here: only which path is chosen and what is handed over
  describe('reload or restart', () => {
    beforeEach(() => {
      vi.spyOn(ManagedProcess.prototype, 'start').mockResolvedValue();
      vi.spyOn(ManagedProcess.prototype, 'stop').mockResolvedValue();
      vi.spyOn(ManagedProcess.prototype, 'canReload').mockReturnValue(true);
      vi.spyOn(ManagedProcess.prototype, 'reload').mockResolvedValue(true);
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    /** What orkify.yml looks like when only the required fields are written. */
    function minimal(overrides: Record<string, unknown> = {}): ProcessConfig {
      return { name: 'api', script: scriptPath, cwd: tempDir, ...overrides } as ProcessConfig;
    }

    async function deployTwice(first: ProcessConfig, second: ProcessConfig) {
      const orkify = new Orchestrator();
      await orkify.reconcile([first]);
      return orkify.reconcile([second]);
    }

    it('reloads when omitted fields equal their defaults', async () => {
      const result = await deployTwice(minimal(), minimal());
      expect(result).toEqual({ started: [], reloaded: ['api'], deleted: [], failed: [] });
    });

    it('reloads with workerCount 0, which runs as one worker per CPU core', async () => {
      const result = await deployTwice(minimal({ workerCount: 0 }), minimal({ workerCount: 0 }));
      expect(result.reloaded).toEqual(['api']);
    });

    it('treats workerCount 0 and the same explicit number as equal', async () => {
      const result = await deployTwice(
        minimal({ workerCount: 0 }),
        minimal({ workerCount: cpus().length })
      );
      expect(result.reloaded).toEqual(['api']);
    });

    it('treats a key left empty in YAML as omitted', async () => {
      const result = await deployTwice(minimal(), minimal({ port: null, healthCheck: null }));
      expect(result.reloaded).toEqual(['api']);
    });

    it.each([
      ['workerCount', { workerCount: 3 }],
      ['reloadRetries', { reloadRetries: 1 }],
      ['killTimeout', { killTimeout: 1234 }],
      ['nodeArgs', { nodeArgs: ['--max-old-space-size=512'] }],
      ['healthCheck', { healthCheck: '/health' }],
      ['port', { port: 4000 }],
      ['logMaxFiles', { logMaxFiles: 3 }],
      ['the PORT variable', { env: { PORT: '4000' } }],
    ])('restarts when %s changes', async (_name, change) => {
      const result = await deployTwice(minimal(), minimal(change));
      expect(result.started).toEqual(['api']);
      expect(ManagedProcess.prototype.reload).not.toHaveBeenCalled();
    });

    it('restarts a watched cluster, whose watcher is tied to the old release', async () => {
      const watched = minimal({ workerCount: 2, watch: true });
      expect((await deployTwice(watched, watched)).started).toEqual(['api']);
    });

    it('restarts a process that cannot be reloaded', async () => {
      vi.mocked(ManagedProcess.prototype.canReload).mockReturnValue(false);
      const result = await deployTwice(minimal(), minimal());
      expect(result.started).toEqual(['api']);
      expect(ManagedProcess.prototype.reload).not.toHaveBeenCalled();
    });

    it('restarts a cluster on Windows, where rolling into a new release fails', async () => {
      const original = process.platform;
      Object.defineProperty(process, 'platform', { value: 'win32' });
      try {
        const cluster = minimal({ workerCount: 2 });
        expect((await deployTwice(cluster, cluster)).started).toEqual(['api']);
        expect(ManagedProcess.prototype.reload).not.toHaveBeenCalled();
      } finally {
        Object.defineProperty(process, 'platform', { value: original });
      }
    });

    it('hands the new environment and folder to the reload', async () => {
      const orkify = new Orchestrator();
      await orkify.reconcile([minimal()], { SECRET: 'one', OLD: 'x' });
      await orkify.reconcile([minimal({ env: { A: 'b' } })], { SECRET: 'two' });
      expect(ManagedProcess.prototype.reload).toHaveBeenCalledWith(
        expect.objectContaining({ env: { A: 'b', SECRET: 'two' }, cwd: tempDir })
      );
    });

    it('keeps the generated Server Actions key of a Next.js app, unless one is set', async () => {
      const KEY = 'NEXT_SERVER_ACTIONS_ENCRYPTION_KEY';
      const orkify = new Orchestrator();
      const config = minimal({ framework: 'nextjs' });
      await orkify.reconcile([config]);
      const generated = orkify.getProcessByName('api')?.config.env[KEY];
      expect(generated).toMatch(/^[0-9a-f]{64}$/);

      await orkify.reconcile([config]);
      expect(ManagedProcess.prototype.reload).toHaveBeenLastCalledWith(
        expect.objectContaining({ env: { [KEY]: generated } })
      );
      await orkify.reconcile([config], { [KEY]: 'own' });
      expect(ManagedProcess.prototype.reload).toHaveBeenLastCalledWith(
        expect.objectContaining({ env: { [KEY]: 'own' } })
      );
    });

    it.each(['is incomplete', 'throws'])(
      'reports a failure and no "reloaded" event when the reload %s',
      async (how) => {
        vi.spyOn(console, 'error').mockImplementation(() => {});
        const reload = vi.mocked(ManagedProcess.prototype.reload);
        if (how === 'throws') reload.mockRejectedValue(new Error('Reload timeout'));
        else reload.mockResolvedValue(false);

        const orkify = new Orchestrator();
        const completed = vi.fn();
        orkify.on('reload:complete', completed);
        await orkify.reconcile([minimal()]);
        const result = await orkify.reconcile([minimal()]);
        expect(result).toEqual({ started: [], reloaded: [], deleted: [], failed: ['api'] });
        expect(completed).not.toHaveBeenCalled();
      }
    );

    it('forwards worker events, which the deploy watches for crashes', async () => {
      const orkify = new Orchestrator();
      await orkify.reconcile([minimal()]);
      const container = orkify.getProcessByName('api');
      const onExit = vi.fn();
      const onReady = vi.fn();
      orkify.on('worker:exit', onExit);
      orkify.on('worker:ready', onReady);
      container?.emit('worker:ready', 1);
      container?.emit('worker:exit', { workerId: 1, code: 1, signal: null });
      expect(onReady).toHaveBeenCalledWith({ processName: 'api', workerId: 1 });
      expect(onExit).toHaveBeenCalledWith(
        expect.objectContaining({ processName: 'api', workerId: 1, code: 1 })
      );
    });

    it('restart, reload and down keep going when one process fails', async () => {
      const onError = vi.spyOn(console, 'error').mockImplementation(() => {});
      const orkify = new Orchestrator();
      await orkify.reconcile([minimal(), minimal({ name: 'other' })]);
      const restart = vi.spyOn(ManagedProcess.prototype, 'restart').mockResolvedValue();
      const fail = new Error('nope');

      restart.mockRejectedValueOnce(fail);
      expect((await orkify.restart('all')).map((p) => p.name)).toEqual(['other']);
      vi.mocked(ManagedProcess.prototype.reload).mockRejectedValueOnce(fail);
      expect((await orkify.reload('all')).map((p) => p.name)).toEqual(['other']);
      vi.mocked(ManagedProcess.prototype.stop).mockRejectedValueOnce(fail);
      expect((await orkify.down('all')).map((p) => p.name)).toEqual(['other']);
      expect(onError).toHaveBeenCalledTimes(3);
    });

    it('leaves the running process alone when the new script is missing', async () => {
      const orkify = new Orchestrator();
      await orkify.reconcile([minimal()]);
      await expect(orkify.reconcile([minimal({ script: 'missing.js' })])).rejects.toThrow(
        'Script not found'
      );
      expect(orkify.getProcessByName('api')).toBeDefined();
    });
  });
});
