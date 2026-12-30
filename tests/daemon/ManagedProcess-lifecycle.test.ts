/** What a process keeps, and what it must give up, when it is restarted or stopped. */
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProcessConfig } from '../../src/types/index.js';
import { ExecMode } from '../../src/constants.js';
import { ManagedProcess } from '../../src/daemon/ManagedProcess.js';
import { freePort } from '../integration/isolated-home.js';
import { appReady, eventually } from './wait-for.js';

const hasIPv6 = await new Promise<boolean>((resolve) => {
  const server = createServer();
  server.once('error', () => resolve(false));
  server.listen(0, '::1', () => server.close(() => resolve(true)));
});

describe('ManagedProcess lifecycle', () => {
  let tempDir: string;
  let script: string;
  let pidFile: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'orkify-mp-life-'));
    script = join(tempDir, 'app.js');
    pidFile = join(tempDir, 'pids.txt');
    // Writes down every process that was ever started, and takes a moment to stop
    writeFileSync(
      script,
      `require('fs').appendFileSync(${JSON.stringify(pidFile)}, process.pid + '\\n');
       require('http').createServer().listen(0);
       process.on('SIGTERM', () => setTimeout(() => process.exit(0), 200));`
    );
  });

  afterEach(() => {
    // A process that nobody manages any more would outlive the test
    for (const pid of alive()) process.kill(pid, 'SIGKILL');
    rmSync(tempDir, { recursive: true, force: true });
  });

  const createConfig = (overrides?: Partial<ProcessConfig>): ProcessConfig => ({
    name: 'test-lifecycle',
    script,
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
    ...overrides,
  });

  const started = () =>
    existsSync(pidFile) ? readFileSync(pidFile, 'utf-8').trim().split('\n').map(Number) : [];

  function alive(): number[] {
    return started().filter((pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    });
  }

  interface Internal {
    memoryRestartFork: () => Promise<void>;
    statsInterval: unknown;
  }
  const internalOf = (container: ManagedProcess) => container as unknown as Internal;

  function createCluster(overrides?: Partial<ProcessConfig>) {
    const container = new ManagedProcess(
      0,
      createConfig({ workerCount: 2, execMode: ExecMode.CLUSTER, ...overrides })
    );
    const primary = Object.assign(new EventEmitter(), {
      connected: true,
      stdout: null,
      stderr: null,
      send: vi.fn(),
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const internal = container as any;
    internal.clusterPrimary = primary;
    internal.setupClusterHandlers(primary);
    return { container, primary };
  }

  function listening(primary: EventEmitter, workerId: number, port: number): void {
    const address = { port, address: '127.0.0.1' };
    primary.emit('message', { type: 'worker:listening', workerId, address });
  }

  describe('a stop during a restart', () => {
    it.each([
      ['a restart', (c: ManagedProcess) => c.restart()],
      ['a reload', (c: ManagedProcess) => c.reload()],
      ['a restart because of memory', (c: ManagedProcess) => internalOf(c).memoryRestartFork()],
    ])('wins over %s', async (_label, restart) => {
      const container = new ManagedProcess(0, createConfig());
      await container.start();
      await appReady(container);

      const restarted = restart(container).catch(() => {});
      await container.stop();
      await restarted;

      expect(container.getInfo().status).toBe('stopped');
      expect(internalOf(container).statsInterval).toBeNull();
      expect(started()).toHaveLength(1);
      expect(alive()).toEqual([]);
    });

    it('makes the restart fail, so that nobody takes the process for running', async () => {
      const container = new ManagedProcess(0, createConfig());
      await container.start();
      await appReady(container);
      const restarted = expect(container.restart()).rejects.toThrow('stopped');
      await container.stop();
      await restarted;
    });
  });

  it('two restarts at the same time leave one process', async () => {
    const container = new ManagedProcess(0, createConfig());
    await container.start();
    await appReady(container);

    await Promise.all([internalOf(container).memoryRestartFork(), container.restart()]);
    await appReady(container);

    expect(alive()).toEqual([container.getInfo().pid]);
    await container.stop();
    expect(alive()).toEqual([]);
  });

  it('a restart after a stop that is still running starts the process again', async () => {
    const container = new ManagedProcess(0, createConfig());
    await container.start();
    await appReady(container);

    const stopped = container.stop();
    await container.restart();
    await stopped;
    await appReady(container);

    expect(container.getInfo().status).toBe('online');
    expect(alive()).toEqual([container.getInfo().pid]);
    await container.stop();
  });

  describe('the detected port', () => {
    it('fork mode: follows the port the app listens on after a restart', async () => {
      const portFile = join(tempDir, 'port.txt');
      writeFileSync(
        script,
        `const port = Number(require('fs').readFileSync(${JSON.stringify(portFile)}, 'utf-8'));
         const server = require('http').createServer();
         // The probe reports what the server says it is bound to
         server.address = () => ({ port, address: port === 3000 ? '127.0.0.1' : '127.0.0.2' });
         server.listen(0);`
      );
      const container = new ManagedProcess(0, createConfig());
      writeFileSync(portFile, '3000');
      await container.start();
      await eventually(() => expect(container.getInfo().port).toBe(3000));

      writeFileSync(portFile, '4000');
      await container.restart();
      await appReady(container);
      expect(container.getInfo().port).toBe(4000);
      expect(container.getLocalHost()).toBe('127.0.0.2');
      await container.stop();
    });

    it('is the first one when an app listens on several', () => {
      const { container, primary } = createCluster();
      listening(primary, 0, 3000);
      listening(primary, 1, 9090);
      expect(container.getInfo().port).toBe(3000);
    });

    it('cluster mode: follows the port of the new workers after a reload', async () => {
      const { container, primary } = createCluster();
      listening(primary, 0, 3000);
      listening(primary, 1, 3000);

      const done = container.reload();
      // Still the port of the old workers
      expect(container.getInfo().port).toBe(3000);
      listening(primary, 0, 4000);
      listening(primary, 1, 4000);
      primary.emit('message', { type: 'reload:complete', results: [{ status: 'success' }] });
      await done;
      expect(container.getInfo().port).toBe(4000);
    });
  });

  describe('isHealthy', () => {
    /** An app whose /health answers with the given status, after a moment. */
    async function start(status: number, overrides?: Partial<ProcessConfig>, code = '') {
      const port = await freePort();
      writeFileSync(
        script,
        `const app = require('http').createServer((req, res) => {
           res.statusCode = req.url === '/health' ? ${status} : 200;
           res.end();
         });
         setTimeout(() => app.listen(${port}), 200);
         ${code}`
      );
      const container = new ManagedProcess(
        0,
        createConfig({ port, healthCheck: '/health', ...overrides })
      );
      await container.start();
      return container;
    }

    beforeEach(() => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it.each([
      [true, 200],
      [false, 500],
    ])('is %s when the health check answers with %i', async (healthy, status) => {
      const container = await start(status);
      expect(await container.isHealthy()).toBe(healthy);
      await container.stop();
    });

    it.each([
      ['health check', { healthCheck: undefined }],
      ['port', { port: undefined }],
    ])('is true without a %s', async (_label, overrides) => {
      const container = await start(500, overrides);
      expect(await container.isHealthy()).toBe(true);
      await container.stop();
    });

    it.each([
      [
        'crashes, also when it is up again',
        'const f = __dirname + "/crashed", fs = require("fs"); if (!fs.existsSync(f)) { fs.writeFileSync(f, ""); process.exit(1); }',
      ],
      ['ends', 'process.exit(0);'],
    ])('is false when the app %s', async (_label, code) => {
      const container = await start(200, {}, code);
      expect(await container.isHealthy()).toBe(false);
      await container.stop();
    });

    // `localhost` stands for two addresses. Another user of the host can listen on
    // the one the app does not use.
    it.runIf(hasIPv6).each([
      [true, 200, 500],
      [false, 500, 200],
    ])(
      'is %s when the app answers %i and a server on the other loopback address %i',
      async (healthy, status, otherStatus) => {
        const port = await freePort();
        let asked = 0;
        const other = createServer((_req, res) => {
          asked++;
          res.statusCode = otherStatus;
          res.end();
        });
        await new Promise<void>((resolve) => other.listen(port, '::1', resolve));
        writeFileSync(
          script,
          `require('http').createServer((req, res) => {
             res.statusCode = ${status};
             res.end();
           }).listen(${port}, '127.0.0.1');`
        );
        const container = new ManagedProcess(0, createConfig({ port, healthCheck: '/health' }));
        try {
          await container.start();
          expect(await container.isHealthy()).toBe(healthy);
          expect(asked).toBe(0);
        } finally {
          await container.stop();
          await new Promise((resolve) => other.close(resolve));
        }
      },
      20_000
    );

    it('waits for all workers of a cluster', async () => {
      const { container, primary } = createCluster({ port: 1, healthCheck: '/health' });
      const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response());
      const healthy = container.isHealthy();
      listening(primary, 0, 1);
      await new Promise((r) => setTimeout(r, 250));
      expect(request).not.toHaveBeenCalled();
      listening(primary, 1, 1);
      expect(await healthy).toBe(true);
      expect(request).toHaveBeenCalledTimes(1);
    });

    it('asks the sticky balancer at the address it listens on', async () => {
      const { container, primary } = createCluster({
        port: 1,
        healthCheck: '/health',
        sticky: true,
        host: '::1',
      });
      const request = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response());
      listening(primary, 0, 5000);
      listening(primary, 1, 5001);
      expect(await container.isHealthy()).toBe(true);
      expect(request.mock.calls[0][0]).toBe('http://[::1]:1/health');
    });
  });

  it.each(['app', '.hidden/app'])(
    'watches relative paths in the folder of the app (%s)',
    async (folder) => {
      const cwd = join(tempDir, folder);
      mkdirSync(join(cwd, 'src'), { recursive: true });
      const watched = join(cwd, 'src', 'file.js');
      writeFileSync(watched, '0');
      const container = new ManagedProcess(
        0,
        createConfig({ cwd, watch: true, watchPaths: ['src'] })
      );
      const changed = vi.fn();
      container.on('watch:change', changed);
      await container.start();
      await appReady(container);

      try {
        // Written again until it is seen: the watcher needs a moment before it reports changes
        let n = 0;
        await eventually(() => {
          writeFileSync(watched, String(++n));
          expect(changed).toHaveBeenCalledWith(watched);
        });
      } finally {
        await container.stop();
      }
    }
  );
});
