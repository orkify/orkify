import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProcessConfig, UpPayload } from '../../src/types/index.js';
import { ExecMode } from '../../src/constants.js';
import { Orchestrator } from '../../src/daemon/Orchestrator.js';
import { allAppsReady } from './wait-for.js';

// Allow per-test mocking of cpus() for workers:0 tests
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  return { ...actual, cpus: vi.fn(actual.cpus) };
});

const { cpus } = await import('node:os');

describe('Orchestrator', () => {
  let tempDir: string;
  let scriptPath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'orkify-orchestrator-test-'));
    scriptPath = join(tempDir, 'app.js');

    writeFileSync(
      scriptPath,
      `
      const http = require('http');
      const server = http.createServer((req, res) => {
        res.end('ok');
      });
      server.listen(0, () => {
        if (process.send) process.send('ready');
      });
      process.on('SIGTERM', () => {
        server.close(() => process.exit(0));
      });
      `
    );
  });

  afterEach(async () => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function makePayload(name: string, script?: string): UpPayload {
    return {
      script: script ?? scriptPath,
      name,
      workers: 1,
      cwd: tempDir,
    };
  }

  function makeConfig(name: string, script?: string): ProcessConfig {
    return {
      name,
      script: script ?? scriptPath,
      cwd: tempDir,
      workerCount: 1,
      execMode: ExecMode.FORK,
      watch: false,
      env: {},
      nodeArgs: [],
      args: [],
      killTimeout: 5000,
      maxRestarts: 3,
      minUptime: 1000,
      restartDelay: 100,
      sticky: false,
      logMaxSize: 100 * 1024 * 1024,
      logMaxFiles: 90,
      logMaxAge: 90 * 24 * 60 * 60 * 1000,
    };
  }

  describe('restoreFromMemory', () => {
    it('continues restoring after one config fails', async () => {
      const orkify = new Orchestrator();
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      try {
        const configs: ProcessConfig[] = [
          makeConfig('app-1'),
          makeConfig('app-bad', '/nonexistent/script.js'),
          makeConfig('app-3'),
        ];

        const results = await orkify.restoreFromMemory(configs);

        // 1st and 3rd should be restored; 2nd should have failed
        expect(results).toHaveLength(2);
        expect(results[0].name).toBe('app-1');
        expect(results[1].name).toBe('app-3');

        // Error should be logged for the failed one
        expect(consoleSpy).toHaveBeenCalledWith(
          expect.stringContaining('app-bad'),
          expect.any(String)
        );
      } finally {
        consoleSpy.mockRestore();
        await orkify.shutdown();
      }
    }, 15000);
  });

  describe('up', () => {
    it('allows retry after up() throws', async () => {
      const orkify = new Orchestrator();

      try {
        // First attempt: script doesn't exist → up() throws "Script not found"
        await expect(
          orkify.up(makePayload('retry-test', '/nonexistent/script.js'))
        ).rejects.toThrow('Script not found');

        // Second attempt with same name and valid script should succeed
        // (maps were cleaned up because the error happened before start())
        const info = await orkify.up(makePayload('retry-test'));
        expect(info.name).toBe('retry-test');
      } finally {
        await orkify.shutdown();
      }
    }, 15000);
  });

  describe('down', () => {
    it('continues stopping when one container.stop() throws', async () => {
      const orkify = new Orchestrator();
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      try {
        // Start 3 processes
        await orkify.up(makePayload('stop-1'));
        await orkify.up(makePayload('stop-2'));
        await orkify.up(makePayload('stop-3'));
        await allAppsReady(orkify);

        // Monkey-patch the 2nd container's stop() to throw
        const container2 = orkify.getProcessByName('stop-2');
        expect(container2).toBeDefined();
        if (!container2) throw new Error('unreachable');
        const originalStop = container2.stop.bind(container2);
        container2.stop = async () => {
          throw new Error('Simulated stop failure');
        };

        const results = await orkify.down('all');

        // 1st and 3rd should have been stopped successfully
        expect(results.length).toBeGreaterThanOrEqual(2);

        // Error should be logged
        expect(consoleSpy).toHaveBeenCalledWith(
          expect.stringContaining('stop-2'),
          expect.any(String)
        );

        // Restore original stop for cleanup
        container2.stop = originalStop;
      } finally {
        consoleSpy.mockRestore();
        await orkify.shutdown();
      }
    }, 15000);
  });

  describe('delete', () => {
    it('continues deleting when one container.stop() throws', async () => {
      const orkify = new Orchestrator();
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      try {
        await orkify.up(makePayload('del-1'));
        await orkify.up(makePayload('del-2'));
        await orkify.up(makePayload('del-3'));
        await allAppsReady(orkify);

        // Monkey-patch the 2nd container's stop() to throw
        const container2 = orkify.getProcessByName('del-2');
        expect(container2).toBeDefined();
        if (!container2) throw new Error('unreachable');
        container2.stop = async () => {
          throw new Error('Simulated stop failure');
        };

        const results = await orkify.delete('all');

        // All 3 should be removed from maps (delete always removes, even on stop failure)
        expect(results.length).toBeGreaterThanOrEqual(2);

        // Verify all are removed from maps
        expect(orkify.getProcessByName('del-1')).toBeUndefined();
        expect(orkify.getProcessByName('del-2')).toBeUndefined();
        expect(orkify.getProcessByName('del-3')).toBeUndefined();

        expect(consoleSpy).toHaveBeenCalledWith(
          expect.stringContaining('del-2'),
          expect.any(String)
        );
      } finally {
        consoleSpy.mockRestore();
        // No need to shutdown — all processes deleted
      }
    }, 15000);
  });

  describe('workers: 0 resolves to CPU cores', () => {
    it('resolves workerCount 0 to cpus().length at runtime', async () => {
      // Mock cpus() to return 1 core so the resolution stays in fork mode
      // (cluster mode requires compiled ClusterWrapper.js, unavailable in tests)
      vi.mocked(cpus).mockReturnValue([{}] as ReturnType<typeof cpus>);

      const orkify = new Orchestrator();

      try {
        const info = await orkify.up({
          script: scriptPath,
          name: 'zero-workers',
          workers: 0,
          cwd: tempDir,
        });

        // 0 → cpus().length = 1 → fork mode
        expect(info.workerCount).toBe(1);
        expect(info.execMode).toBe(ExecMode.FORK);
      } finally {
        vi.mocked(cpus).mockRestore();
        await orkify.shutdown();
      }
    }, 15000);
  });

  describe('characters in process names', () => {
    const ODD = ['a\x1b[2Jb', 'a\nb', 'a\x7f', 'a\x9b1m', 'a\u202eb', 'a\u200bb'];

    it.each(ODD)('refuses a new process named %j', async (name) => {
      const orkify = new Orchestrator();
      const error: Error = await orkify.up(makePayload(name)).then(
        () => expect.fail('was accepted'),
        (err) => err
      );
      expect(error.message).toContain('control or invisible characters');
      expect(error.message).not.toContain(name);
      expect(orkify.list()).toEqual([]);
    });

    it('refuses a sticky host that is not an IP address', async () => {
      const script = join(tempDir, 'host.js');
      writeFileSync(script, '');
      const orkify = new Orchestrator();
      await expect(
        orkify.up({ script, cwd: tempDir, sticky: true, port: 3000, host: 'example.com' })
      ).rejects.toThrow('--host must be an IP address');
      expect(orkify.list()).toEqual([]);
    });

    it('checks the default name as well', async () => {
      const script = join(tempDir, 'a\u200bb.js');
      writeFileSync(script, '');
      await expect(new Orchestrator().up({ script, cwd: tempDir })).rejects.toThrow('invisible');
    });

    it.each(['../../x', 'a/../b', 'a/./b', 'a//b', 'a/', '/tmp/x', 'a\\b', '.', '..'])(
      'refuses a new process named %j, because it is used as a file name',
      async (name) => {
        const orkify = new Orchestrator();
        try {
          await expect(orkify.up(makePayload(name))).rejects.toThrow(
            'Process name must not contain'
          );
          await expect(orkify.up(makePayload('a\0b'))).rejects.toThrow('control');
          expect(orkify.list()).toEqual([]);
        } finally {
          await orkify.shutdown();
        }
      }
    );

    it('accepts names in all languages', async () => {
      const orkify = new Orchestrator();
      try {
        const names = ['grüße', '中文', 'emoji-👩\u200d💻', '@scope app', '@scope/app', 'a/b/c'];
        for (const name of names) await orkify.up(makePayload(name));
        expect(orkify.list().map((p) => p.name)).toEqual(names);
      } finally {
        await orkify.shutdown();
      }
    }, 15000);

    it('still restores and controls processes that already have such a name', async () => {
      const orkify = new Orchestrator();
      const name = 'old\x1b[31m';
      try {
        const [info] = await orkify.restoreFromMemory([makeConfig(name)]);
        expect(info.name).toBe(name);
        expect(await orkify.restart(name)).toHaveLength(1);
        expect((await orkify.reconcile([makeConfig(name)])).failed).toEqual([]);
        expect(await orkify.down(name)).toHaveLength(1);
      } finally {
        await orkify.shutdown();
      }
    }, 15000);
  });

  describe('getProcess', () => {
    it('resolves process by numeric id', async () => {
      const orkify = new Orchestrator();

      try {
        const info = await orkify.up(makePayload('by-id'));
        const found = orkify.getProcess(info.id);
        if (!found) throw new Error('expected process');
        expect(found.config.name).toBe('by-id');
      } finally {
        await orkify.shutdown();
      }
    }, 15000);

    it('resolves process by numeric string id', async () => {
      const orkify = new Orchestrator();

      try {
        const info = await orkify.up(makePayload('by-str-id'));
        const found = orkify.getProcess(String(info.id));
        if (!found) throw new Error('expected process');
        expect(found.config.name).toBe('by-str-id');
      } finally {
        await orkify.shutdown();
      }
    }, 15000);

    it('throws for unknown process name', () => {
      const orkify = new Orchestrator();
      expect(() => orkify.getProcess('nonexistent')).toThrow('not found');
    });

    it('takes a name that starts with a number as a name, not as an id', async () => {
      const orkify = new Orchestrator();

      try {
        await orkify.up(makePayload('id-zero'));
        for (const target of ['0d-app', '0x0', '0.5', ' 0', '']) {
          expect(() => orkify.getProcess(target)).toThrow('not found');
          await expect(orkify.down(target)).rejects.toThrow('not found');
        }
        await orkify.up(makePayload('0d-app'));
        expect(orkify.getProcess('0d-app')?.id).toBe(1);
      } finally {
        await orkify.shutdown();
      }
    }, 15000);

    it('prefers a name over an id', async () => {
      const orkify = new Orchestrator();

      try {
        await orkify.up(makePayload('first'));
        await orkify.up(makePayload('0'));
        expect(orkify.getProcess('0')?.id).toBe(1);
        expect(orkify.getProcess(0)?.config.name).toBe('first');
      } finally {
        await orkify.shutdown();
      }
    }, 15000);

    it('throws for unknown numeric id', () => {
      const orkify = new Orchestrator();
      expect(() => orkify.getProcess(9999)).toThrow('not found');
    });
  });

  describe('getCronSecret', () => {
    it('returns cronSecret for process with cron configured', async () => {
      const orkify = new Orchestrator();

      try {
        await orkify.up({
          ...makePayload('cron-app'),
          cron: [{ schedule: '*/5 * * * *', path: '/api/cron/check' }],
        });
        await allAppsReady(orkify);

        const secret = orkify.getCronSecret('cron-app');
        expect(secret).toBeDefined();
        expect(secret).toHaveLength(64);
        expect(secret).toMatch(/^[0-9a-f]{64}$/);
      } finally {
        await orkify.shutdown();
      }
    }, 15000);

    it('returns undefined for process without cron', async () => {
      const orkify = new Orchestrator();

      try {
        await orkify.up(makePayload('no-cron'));
        await allAppsReady(orkify);

        expect(orkify.getCronSecret('no-cron')).toBeUndefined();
      } finally {
        await orkify.shutdown();
      }
    }, 15000);

    it('returns undefined for unknown process', () => {
      const orkify = new Orchestrator();
      expect(orkify.getCronSecret('nonexistent')).toBeUndefined();
    });
  });

  describe('framework detection and encryption key', () => {
    it('sets framework to "nextjs" when package.json has next dependency', async () => {
      writeFileSync(
        join(tempDir, 'package.json'),
        JSON.stringify({ dependencies: { next: '^16.0.0' } }),
        'utf-8'
      );

      const orkify = new Orchestrator();

      try {
        await orkify.up(makePayload('next-app'));
        const proc = orkify.getProcessByName('next-app');
        expect(proc).toBeDefined();
        if (!proc) throw new Error('unreachable');
        expect(proc.config.framework).toBe('nextjs');
      } finally {
        await orkify.shutdown();
      }
    }, 15000);

    it('auto-generates NEXT_SERVER_ACTIONS_ENCRYPTION_KEY for Next.js apps', async () => {
      writeFileSync(
        join(tempDir, 'package.json'),
        JSON.stringify({ dependencies: { next: '^16.0.0' } }),
        'utf-8'
      );

      const orkify = new Orchestrator();

      try {
        await orkify.up(makePayload('next-enc'));
        const proc = orkify.getProcessByName('next-enc');
        expect(proc).toBeDefined();
        if (!proc) throw new Error('unreachable');
        const key = proc.config.env.NEXT_SERVER_ACTIONS_ENCRYPTION_KEY;
        expect(key).toBeDefined();
        expect(key).toHaveLength(64);
        expect(key).toMatch(/^[0-9a-f]{64}$/);
      } finally {
        await orkify.shutdown();
      }
    }, 15000);

    it('does not overwrite user-provided NEXT_SERVER_ACTIONS_ENCRYPTION_KEY', async () => {
      writeFileSync(
        join(tempDir, 'package.json'),
        JSON.stringify({ dependencies: { next: '^16.0.0' } }),
        'utf-8'
      );

      const orkify = new Orchestrator();
      const userKey = 'user-provided-key-1234567890abcdef';

      try {
        await orkify.up({
          ...makePayload('next-user-key'),
          env: { NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: userKey },
        });
        const proc = orkify.getProcessByName('next-user-key');
        expect(proc).toBeDefined();
        if (!proc) throw new Error('unreachable');
        expect(proc.config.env.NEXT_SERVER_ACTIONS_ENCRYPTION_KEY).toBe(userKey);
      } finally {
        await orkify.shutdown();
      }
    }, 15000);

    it('does not set encryption key for non-Next.js apps', async () => {
      writeFileSync(
        join(tempDir, 'package.json'),
        JSON.stringify({ dependencies: { express: '^4.0.0' } }),
        'utf-8'
      );

      const orkify = new Orchestrator();

      try {
        await orkify.up(makePayload('express-app'));
        const proc = orkify.getProcessByName('express-app');
        expect(proc).toBeDefined();
        if (!proc) throw new Error('unreachable');
        expect(proc.config.env.NEXT_SERVER_ACTIONS_ENCRYPTION_KEY).toBeUndefined();
        expect(proc.config.framework).toBeUndefined();
      } finally {
        await orkify.shutdown();
      }
    }, 15000);

    it('user-provided framework takes precedence over detection', async () => {
      // No package.json with next, but user explicitly sets framework
      const orkify = new Orchestrator();

      try {
        await orkify.up({
          ...makePayload('custom-framework'),
          framework: 'nextjs',
        });
        const proc = orkify.getProcessByName('custom-framework');
        expect(proc).toBeDefined();
        if (!proc) throw new Error('unreachable');
        expect(proc.config.framework).toBe('nextjs');
        // Encryption key should still be generated since framework is nextjs
        expect(proc.config.env.NEXT_SERVER_ACTIONS_ENCRYPTION_KEY).toBeDefined();
      } finally {
        await orkify.shutdown();
      }
    }, 15000);

    it('encryption key is stable across calls (stored in config)', async () => {
      writeFileSync(
        join(tempDir, 'package.json'),
        JSON.stringify({ dependencies: { next: '^16.0.0' } }),
        'utf-8'
      );

      const orkify = new Orchestrator();

      try {
        await orkify.up(makePayload('next-stable'));
        const proc = orkify.getProcessByName('next-stable');
        expect(proc).toBeDefined();
        if (!proc) throw new Error('unreachable');
        const key = proc.config.env.NEXT_SERVER_ACTIONS_ENCRYPTION_KEY;
        // Read it again — same config object, same key
        expect(proc.config.env.NEXT_SERVER_ACTIONS_ENCRYPTION_KEY).toBe(key);
      } finally {
        await orkify.shutdown();
      }
    }, 15000);
  });

  describe('getDaemonStatus', () => {
    it('returns process and worker counts', async () => {
      const orkify = new Orchestrator();

      try {
        await orkify.up(makePayload('status-1'));
        await orkify.up(makePayload('status-2'));
        await allAppsReady(orkify);

        const status = orkify.getDaemonStatus();
        expect(status.pid).toBe(process.pid);
        expect(status.uptime).toBeGreaterThan(0);
        expect(status.processCount).toBe(2);
        expect(status.workerCount).toBeGreaterThanOrEqual(2);
      } finally {
        await orkify.shutdown();
      }
    }, 15000);
  });

  describe('shutdown', () => {
    it('continues shutdown when one container.stop() throws', async () => {
      const orkify = new Orchestrator();
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      try {
        await orkify.up(makePayload('shut-1'));
        await orkify.up(makePayload('shut-2'));
        await orkify.up(makePayload('shut-3'));
        await allAppsReady(orkify);

        // Monkey-patch the 2nd container's stop() to throw
        const container2 = orkify.getProcessByName('shut-2');
        expect(container2).toBeDefined();
        if (!container2) throw new Error('unreachable');
        container2.stop = async () => {
          throw new Error('Simulated stop failure');
        };

        // shutdown() should not throw
        await orkify.shutdown();

        // Maps should be cleared
        expect(orkify.list()).toHaveLength(0);
      } finally {
        consoleSpy.mockRestore();
      }
    }, 15000);
  });
});
