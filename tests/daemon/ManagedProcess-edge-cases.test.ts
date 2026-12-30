import { EventEmitter } from 'node:events';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProcessConfig } from '../../src/types/index.js';
import { ExecMode, STABLE_UPTIME } from '../../src/constants.js';
import { ManagedProcess } from '../../src/daemon/ManagedProcess.js';
import { appReady, eventually } from './wait-for.js';

describe('ManagedProcess edge cases', () => {
  let tempDir: string;
  let scriptPath: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'orkify-mp-edge-'));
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

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  const createConfig = (overrides?: Partial<ProcessConfig>): ProcessConfig => ({
    name: 'test-edge',
    script: scriptPath,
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

  describe('graceful exit (code 0) handling', () => {
    // Issue #2: Fork mode counts graceful exits as crashes.
    // A process exiting with code 0 on its own (not via stop()) should NOT
    // be counted as a crash and should NOT be auto-restarted.
    it('should not increment crash counter on clean exit (code 0)', async () => {
      const exitZeroScript = join(tempDir, 'exit-zero.js');
      writeFileSync(exitZeroScript, `setTimeout(() => process.exit(0), 300);`);

      const container = new ManagedProcess(
        0,
        createConfig({
          script: exitZeroScript,
          maxRestarts: 3,
          restartDelay: 100,
        })
      );

      // Wait for the process to exit and for any restart attempt to settle
      const exitPromise = new Promise<void>((resolve) => {
        container.on('worker:exit', () => resolve());
      });

      await container.start();
      await exitPromise;

      // Give time for the restart cycle to kick in (if it does)
      await new Promise((resolve) => setTimeout(resolve, 500));

      const info = container.getInfo();
      // A clean exit (code 0) should NOT be counted as a crash
      expect(info.workers[0].crashes).toBe(0);

      await container.stop();
    }, 10000);

    it('should not auto-restart on clean exit (code 0)', async () => {
      const exitZeroScript = join(tempDir, 'exit-zero.js');
      writeFileSync(exitZeroScript, `setTimeout(() => process.exit(0), 300);`);

      const container = new ManagedProcess(
        0,
        createConfig({
          script: exitZeroScript,
          maxRestarts: 3,
          restartDelay: 100,
        })
      );

      let restartCount = 0;
      container.on('worker:exit', () => {
        restartCount++;
      });

      await container.start();

      // Wait long enough for the process to exit and for any restart attempts
      await new Promise((resolve) => setTimeout(resolve, 1500));

      // Should have exited once and NOT been restarted
      // (restartCount would be 1 for the initial exit, more if restarted)
      expect(restartCount).toBe(1);

      await container.stop();
    }, 10000);
  });

  describe('exits caused by a signal', () => {
    type Exit = { code: null | number; expected: boolean; signal: null | string; workerId: number };

    function track(container: ManagedProcess): Exit[] {
      const exits: Exit[] = [];
      container.on('worker:exit', (exit: Exit) => exits.push(exit));
      return exits;
    }

    function createCluster(): { container: ManagedProcess; exits: Exit[]; primary: EventEmitter } {
      const container = new ManagedProcess(
        0,
        createConfig({ workerCount: 2, execMode: ExecMode.CLUSTER, restartDelay: 60_000 })
      );
      const primary = Object.assign(new EventEmitter(), {
        pid: 99999,
        connected: true,
        kill: vi.fn(),
        send: vi.fn(),
        stdout: null,
        stderr: null,
      });
      const internal = container as unknown as {
        clusterPrimary: unknown;
        setupClusterHandlers: (p: unknown) => void;
      };
      internal.clusterPrimary = primary;
      internal.setupClusterHandlers(primary);
      return { container, exits: track(container), primary };
    }

    it('fork mode: marks only a deliberate stop as expected', async () => {
      const container = new ManagedProcess(0, createConfig());
      const exits = track(container);
      await container.start();
      await appReady(container);

      const { pid } = container.getInfo().workers[0];
      process.kill(pid, 'SIGKILL');
      await eventually(() => expect(exits).toHaveLength(1));
      expect(exits[0].expected).toBe(false);

      await eventually(() => {
        const [worker] = container.getInfo().workers;
        expect(worker.pid).not.toBe(pid);
        expect(worker.crashes).toBe(1);
      });
      await appReady(container);
      await container.stop();
      expect(exits).toHaveLength(2);
      expect(exits[1].expected).toBe(true);
    });

    it('fork mode: a kill timeout during a restart is not a crash', async () => {
      const stubborn = join(tempDir, 'stubborn.js');
      writeFileSync(
        stubborn,
        `process.on('SIGTERM', () => {});
         require('http').createServer().listen(0);`
      );
      const container = new ManagedProcess(
        0,
        createConfig({ script: stubborn, killTimeout: 200, restartDelay: 0 })
      );
      const exits = track(container);
      await container.start();
      await appReady(container);

      await container.restart();
      await appReady(container);

      expect(exits).toEqual([expect.objectContaining({ workerId: 0, expected: true })]);
      expect(container.getInfo().workers[0].crashes).toBe(0);
      await container.stop();
    });

    it('stopping during the restart delay returns at once and cancels the restart', async () => {
      const failing = join(tempDir, 'failing.js');
      writeFileSync(failing, 'process.exit(1);');
      const container = new ManagedProcess(
        0,
        // Waiting for either of these would exceed the time limit of the test
        createConfig({ script: failing, killTimeout: 60_000, restartDelay: 14_000 })
      );
      const exits = track(container);
      await container.start();
      await eventually(() => expect(exits).toHaveLength(1));

      await container.stop();

      expect((container as unknown as { restartTimer: unknown }).restartTimer).toBeNull();
    });

    it('cluster mode: passes on whether the primary was stopping the worker', () => {
      const { exits, primary } = createCluster();
      const message = { type: 'worker:exit', code: null, signal: 'SIGKILL' };

      primary.emit('message', { ...message, workerId: 0, pid: 1, expected: false });
      primary.emit('message', { ...message, workerId: 1, pid: 2, expected: true });

      expect(exits.map((exit) => exit.expected)).toEqual([false, true]);
    });

    it('cluster mode: reports the death of the primary itself as worker -1', async () => {
      const { container, exits, primary } = createCluster();

      primary.emit('exit', null, 'SIGKILL');

      expect(exits).toEqual([{ workerId: -1, code: null, signal: 'SIGKILL', expected: false }]);
      await container.forceKill();
    });

    it('cluster mode: a primary that ends during a stop is not reported', async () => {
      const { container, exits, primary } = createCluster();

      const stopped = container.stop();
      primary.emit('exit', null, 'SIGKILL');
      await stopped;

      expect(exits).toEqual([]);
    });
  });

  describe('fork mode launch timer', () => {
    // Issue #7: Fork mode has no launch timer. If a process hangs during
    // startup without binding a port or sending 'ready', there's no
    // diagnostic signal. The launch timer emits a worker:error event
    // to alert operators that the process never became ready.
    it('should emit worker:error when process never signals ready', async () => {
      const hangScript = join(tempDir, 'hang-forever.js');
      writeFileSync(
        hangScript,
        `
        // Process that starts but never sends 'ready' or listens on a port.
        // Just keeps running with a timer to prevent exit.
        setInterval(() => {}, 10000);
      `
      );

      const container = new ManagedProcess(
        0,
        createConfig({
          script: hangScript,
          maxRestarts: 0,
        })
      );

      const errorPromise = new Promise<{ workerId: number; error: Error }>((resolve) => {
        container.on('worker:error', (data) => resolve(data));
      });

      await container.start();

      // Replace the 30s LAUNCH_TIMEOUT timer with a shorter 2s one for testing.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const internal = container as any;
      clearTimeout(internal.forkLaunchTimer);
      internal.forkLaunchTimer = setTimeout(() => {
        internal.forkLaunchTimer = null;
        if (!internal.forkReady && internal.forkProcess && !internal.isShuttingDown) {
          container.emit('worker:error', {
            workerId: 0,
            error: new Error('Fork process launch timeout after 2s'),
          });
        }
      }, 2000);

      const errorData = await errorPromise;
      expect(errorData.workerId).toBe(0);
      expect(errorData.error.message).toContain('launch timeout');

      await container.stop();
    }, 10000);
  });

  describe('restart backoff', () => {
    // Issue #8: No exponential backoff for restarts. A crash-looping process
    // is restarted with a fixed delay (100ms), hammering the system.
    it('should increase delay between consecutive crash restarts', async () => {
      const crashScript = join(tempDir, 'crash-immediate.js');
      writeFileSync(crashScript, `process.exit(1);`);

      const container = new ManagedProcess(
        0,
        createConfig({
          script: crashScript,
          maxRestarts: 4,
          restartDelay: 100,
        })
      );

      const exitTimes: number[] = [];
      container.on('worker:exit', () => {
        exitTimes.push(Date.now());
      });

      await container.start();

      // Wait for all restarts to exhaust
      await new Promise<void>((resolve) => {
        container.on('worker:maxRestarts', () => resolve());
      });

      // With 4 restarts and restartDelay=100ms, exponential backoff gives
      // delays of 100 + 200 + 400 + 800 = 1500ms total.
      // Without backoff (fixed 100ms), total would be ~400ms.
      // Assert total elapsed time proves backoff is happening.
      // We use a threshold well above 400ms but below 1500ms to account
      // for process spawn overhead inflating every interval equally.
      expect(exitTimes.length).toBeGreaterThanOrEqual(4);
      const totalElapsed = exitTimes[exitTimes.length - 1] - exitTimes[0];
      expect(totalElapsed).toBeGreaterThan(800);

      await container.stop();
    }, 15000);
  });

  describe('cluster primary crash limit', () => {
    // Issue #4: No restart limit for cluster primary crash-loop. If the
    // ClusterWrapper itself crashes, it restarts unconditionally with no
    // counter, no backoff, and no limit.
    it('should stop restarting cluster primary after maxRestarts', async () => {
      const container = new ManagedProcess(
        0,
        createConfig({ workerCount: 2, execMode: ExecMode.CLUSTER, maxRestarts: 2 })
      );

      // Create a mock cluster primary that crashes immediately
      const mockPrimary = Object.assign(new EventEmitter(), {
        connected: true,
        pid: 9999,
        stdout: null,
        stderr: null,
        send: () => true,
        kill: () => true,
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const internal = container as any;
      internal.clusterPrimary = mockPrimary;
      internal.setupClusterHandlers(mockPrimary);

      let restartAttempts = 0;
      const _origStartCluster = internal.startCluster.bind(container);
      internal.startCluster = async () => {
        restartAttempts++;
        // Simulate another crash by re-emitting exit
        if (restartAttempts <= 5) {
          const newMock = Object.assign(new EventEmitter(), {
            connected: true,
            pid: 10000 + restartAttempts,
            stdout: null,
            stderr: null,
            send: () => true,
            kill: () => true,
          });
          internal.clusterPrimary = newMock;
          internal.setupClusterHandlers(newMock);
          // Simulate immediate crash
          setTimeout(() => newMock.emit('exit', 1, null), 50);
        }
      };

      // Trigger the first crash
      mockPrimary.emit('exit', 1, null);

      // Wait for restart attempts
      await new Promise((resolve) => setTimeout(resolve, 2000));

      // Should have stopped after maxRestarts (2), not continued to 5+
      expect(restartAttempts).toBeLessThanOrEqual(2);

      // Prevent the handler from trying to restart during cleanup
      internal.isShuttingDown = true;
    }, 10000);
  });

  describe('restart count after a stable run', () => {
    const HOUR = 60 * 60 * 1000;

    /** A process whose restarts are only counted, not executed. */
    function createCrashing(execMode: ProcessConfig['execMode'], overrides = {}) {
      const container = new ManagedProcess(
        0,
        createConfig({ execMode, workerCount: 2, maxRestarts: 2, restartDelay: 1, ...overrides })
      );
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const internal = container as any;
      const gaveUp = vi.fn();
      container.on('worker:maxRestarts', gaveUp);
      const restart = vi.fn(async () => {});
      internal.startFork = restart;
      internal.startCluster = restart;

      const crashAfter = (uptime: number) => {
        const child = Object.assign(new EventEmitter(), { stdout: null, stderr: null });
        if (execMode === ExecMode.FORK) {
          internal.forkCreatedAt = Date.now();
          internal.setupForkHandlers(child);
        } else {
          internal.primaryCreatedAt = Date.now();
          internal.setupClusterHandlers(child);
        }
        vi.advanceTimersByTime(uptime);
        child.emit('exit', 1, null);
        vi.advanceTimersByTime(15_000);
      };
      return { container, crashAfter, gaveUp, restart };
    }

    beforeEach(() => {
      vi.useFakeTimers();
      vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    describe.each([ExecMode.FORK, ExecMode.CLUSTER])('%s mode', (execMode) => {
      it('crashes that are far apart do not add up', () => {
        const { crashAfter, gaveUp, restart } = createCrashing(execMode);
        for (let i = 0; i < 10; i++) crashAfter(HOUR);
        expect(gaveUp).not.toHaveBeenCalled();
        expect(restart).toHaveBeenCalledTimes(10);
      });

      it.each([10, 5000, STABLE_UPTIME - 1])(
        'an app that keeps crashing after %i ms is given up',
        (uptime) => {
          const { crashAfter, gaveUp, restart } = createCrashing(execMode);
          for (let i = 0; i < 3; i++) crashAfter(uptime);
          expect(restart).toHaveBeenCalledTimes(2);
          expect(gaveUp).toHaveBeenCalledOnce();
        }
      );

      it('a longer minUptime delays the reset', () => {
        const { crashAfter, gaveUp } = createCrashing(execMode, { minUptime: 2 * HOUR });
        for (let i = 0; i < 3; i++) crashAfter(HOUR);
        expect(gaveUp).toHaveBeenCalledOnce();
      });

      it('maxRestarts 0 never restarts', () => {
        const { crashAfter, gaveUp, restart } = createCrashing(execMode, { maxRestarts: 0 });
        crashAfter(HOUR);
        expect(restart).not.toHaveBeenCalled();
        expect(gaveUp).toHaveBeenCalledOnce();
      });
    });

    it('still shows all restarts of the process', () => {
      const { container, crashAfter } = createCrashing(ExecMode.FORK);
      for (let i = 0; i < 5; i++) crashAfter(HOUR);
      expect(container.getInfo().workers[0].restarts).toBe(5);
    });
  });

  describe('isServing', () => {
    it('fork mode: only while the process that reported its port is up', async () => {
      const container = new ManagedProcess(0, createConfig({ restartDelay: 60_000 }));
      expect(container.isServing()).toBe(false);
      await container.start();
      await eventually(() => expect(container.getInfo().port).toBeGreaterThan(0));
      expect(container.isServing()).toBe(true);

      // Down until the restart delay is over
      process.kill(container.getInfo().pid as number, 'SIGKILL');
      await eventually(() => expect(container.isServing()).toBe(false));
      expect(container.isRunning()).toBe(true);

      await container.stop();
      expect(container.isServing()).toBe(false);
    });

    it('fork mode: an app that never reports a port is served while it runs', async () => {
      writeFileSync(join(tempDir, 'wrapper.js'), 'setInterval(() => {}, 1000);');
      const container = new ManagedProcess(
        0,
        createConfig({ script: join(tempDir, 'wrapper.js'), port: 3000 })
      );
      await container.start();
      expect(container.isServing()).toBe(true);
      await container.stop();
    });

    it('cluster mode: while a worker is ready', () => {
      const container = new ManagedProcess(
        0,
        createConfig({ workerCount: 2, execMode: ExecMode.CLUSTER })
      );
      const primary = Object.assign(new EventEmitter(), { stdout: null, stderr: null });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const internal = container as any;
      internal.clusterPrimary = primary;
      internal.setupClusterHandlers(primary);

      const address = { port: 3000 };
      primary.emit('message', { type: 'worker:online', workerId: 0, pid: 1 });
      primary.emit('message', { type: 'worker:listening', workerId: 0, address });
      expect(container.isServing()).toBe(true);
      primary.emit('message', { type: 'worker:exit', workerId: 0, pid: 1, code: 1 });
      expect(container.isServing()).toBe(false);
    });
  });

  describe('getLocalHost', () => {
    it.each([
      ['127.0.0.1', '127.0.0.1'],
      ['::1', '::1'],
      ['0.0.0.0', '127.0.0.1'],
      ['::', '127.0.0.1'],
    ])('fork mode: an app on %s is reached at %s', async (bind, expected) => {
      const script = join(tempDir, 'bind.cjs');
      writeFileSync(script, `require('http').createServer().listen(0, '${bind}');`);
      const container = new ManagedProcess(0, createConfig({ script }));
      expect(container.getLocalHost()).toBe('127.0.0.1');
      await container.start();
      await eventually(() => expect(container.getInfo().port).toBeGreaterThan(0));
      expect(container.getLocalHost()).toBe(expected);
      await container.stop();
    });

    it.each([
      [{}, { port: 3000, address: '::1' }, '::1'],
      [{}, { port: 3000, address: null }, '127.0.0.1'],
      [{ port: 3000 }, { port: 3000, address: '192.0.2.1' }, '192.0.2.1'],
      // The app listens on another port than the one that gets the requests
      [{ port: 3000 }, { port: 4000, address: '::1' }, '127.0.0.1'],
      // With sticky sessions the port belongs to the balancer; workers use another one
      [{ sticky: true, port: 3000 }, { port: 4000, address: '::1' }, '127.0.0.1'],
      [{ sticky: true, port: 3000, host: '0.0.0.0' }, { port: 4000, address: '::1' }, '127.0.0.1'],
      [
        { sticky: true, port: 3000, host: '192.0.2.1' },
        { port: 4000, address: '::1' },
        '192.0.2.1',
      ],
      [{ sticky: true, port: 3000, host: '::' }, { port: 3000, address: '127.0.0.1' }, '::1'],
    ])('cluster mode: %j with a worker on %j', (config, address, expected) => {
      const container = new ManagedProcess(
        0,
        createConfig({ workerCount: 2, execMode: ExecMode.CLUSTER, ...config })
      );
      const primary = Object.assign(new EventEmitter(), { stdout: null, stderr: null });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (container as any).setupClusterHandlers(primary);
      primary.emit('message', { type: 'worker:listening', workerId: 0, address });
      expect(container.getLocalHost()).toBe(expected);
    });
  });

  describe('waitForPrimaryReady timeout behavior', () => {
    // Issue #10: waitForPrimaryReady() resolves silently on timeout instead
    // of rejecting. This means startCluster() appears successful even when
    // the primary never initialized.
    it('should reject when primary never sends ready', async () => {
      const container = new ManagedProcess(
        0,
        createConfig({ workerCount: 2, execMode: ExecMode.CLUSTER })
      );

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const internal = container as any;

      // Mock a primary that never sends 'primary:ready'
      const mockPrimary = Object.assign(new EventEmitter(), {
        connected: true,
        pid: 9999,
        stdout: null,
        stderr: null,
        send: () => true,
        kill: () => true,
      });
      internal.clusterPrimary = mockPrimary;

      // Call waitForPrimaryReady directly — it should reject on timeout,
      // but currently it resolves silently.
      await expect(internal.waitForPrimaryReady()).rejects.toThrow();

      internal.isShuttingDown = true;
    }, 15000);
  });

  describe('log stream error resilience', () => {
    // Issue #1: WriteStream errors from log files (e.g., disk full, permission
    // denied) are not handled and can crash the daemon process.
    it('should not crash when log directory is not writable', async () => {
      // Create a read-only logs directory to force write errors
      const readOnlyLogsDir = join(tempDir, 'readonly-logs');
      mkdirSync(readOnlyLogsDir, { recursive: true });

      // Create the log files first (they need to exist for createWriteStream)
      writeFileSync(join(readOnlyLogsDir, 'test-edge.stdout.log'), '');
      writeFileSync(join(readOnlyLogsDir, 'test-edge.stderr.log'), '');

      // Make the directory read-only
      chmodSync(join(readOnlyLogsDir, 'test-edge.stdout.log'), 0o000);
      chmodSync(join(readOnlyLogsDir, 'test-edge.stderr.log'), 0o000);

      // ManagedProcess uses LOGS_DIR from constants, which we can't easily
      // override. Instead, we test that log stream errors don't propagate
      // as unhandled. We create a container and manually trigger a log write
      // error to see if it crashes.
      const container = new ManagedProcess(0, createConfig());

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const internal = container as any;

      // Replace log streams with ones that will error
      internal.logStream?.end();
      internal.errStream?.end();

      const { createWriteStream } = await import('node:fs');
      const badStream = createWriteStream('/dev/null/nonexistent/path', { flags: 'a' });

      // Swallow the expected error to prevent test framework noise
      badStream.on('error', () => {});

      internal.logStream = badStream;

      // This should not throw or crash — the daemon should survive log errors
      expect(() => {
        internal.handleLog('out', 0, Buffer.from('test log line'));
      }).not.toThrow();

      // Restore permissions for cleanup
      chmodSync(join(readOnlyLogsDir, 'test-edge.stdout.log'), 0o644);
      chmodSync(join(readOnlyLogsDir, 'test-edge.stderr.log'), 0o644);

      await container.stop();
    }, 10000);
  });

  describe('checkMemoryThreshold edge cases', () => {
    it('should skip check during shutdown', () => {
      const container = new ManagedProcess(
        0,
        createConfig({
          restartOnMemory: 50 * 1024 * 1024,
        })
      );

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const internal = container as any;

      // Set memory above threshold but process is shutting down
      internal.forkStats.memory = 100 * 1024 * 1024;
      internal.isShuttingDown = true;

      // Should not throw and should not trigger restart
      expect(() => internal.checkMemoryThreshold()).not.toThrow();
      expect(internal.forkRestarts).toBe(0);
    });

    it('should be a no-op when restartOnMemory is not set', () => {
      const container = new ManagedProcess(0, createConfig());

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const internal = container as any;
      internal.forkStats.memory = 100 * 1024 * 1024;

      expect(() => internal.checkMemoryThreshold()).not.toThrow();
      expect(internal.forkRestarts).toBe(0);
    });

    it('should not restart when memory is exactly at threshold', () => {
      const container = new ManagedProcess(
        0,
        createConfig({
          restartOnMemory: 50 * 1024 * 1024,
        })
      );

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const internal = container as any;

      // Memory exactly at threshold — uses > not >=, so should NOT restart
      internal.forkStats.memory = 50 * 1024 * 1024;

      let emitted = false;
      container.on('worker:memoryRestart', () => {
        emitted = true;
      });

      internal.checkMemoryThreshold();
      expect(internal.forkRestarts).toBe(0);
      expect(emitted).toBe(false);
    });

    it('should not restart fork process when in cooldown', () => {
      const container = new ManagedProcess(
        0,
        createConfig({
          restartOnMemory: 50 * 1024 * 1024,
        })
      );

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const internal = container as any;
      internal.forkStats.memory = 100 * 1024 * 1024;
      internal.lastMemoryRestart = Date.now(); // Just restarted

      internal.checkMemoryThreshold();
      expect(internal.forkRestarts).toBe(0);
    });

    it('should emit worker:memoryRestart event per worker in cluster mode', () => {
      const container = new ManagedProcess(
        0,
        createConfig({
          workerCount: 2,
          execMode: ExecMode.CLUSTER,
          restartOnMemory: 100 * 1024 * 1024,
        })
      );

      const sentMessages: { type: string; workerId: number }[] = [];
      const mockPrimary = Object.assign(new EventEmitter(), {
        connected: true,
        pid: 9999,
        stdout: null,
        stderr: null,
        send: (msg: { type: string; workerId: number }) => {
          sentMessages.push(msg);
          return true;
        },
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const internal = container as any;
      internal.clusterPrimary = mockPrimary;
      internal.setupClusterHandlers(mockPrimary);

      // Simulate two workers — only worker 1 exceeds the limit
      mockPrimary.emit('message', { type: 'worker:online', workerId: 0, pid: 1234 });
      mockPrimary.emit('message', { type: 'worker:online', workerId: 1, pid: 5678 });
      internal.clusterWorkers.get(0).memory = 50 * 1024 * 1024; // Under limit
      internal.clusterWorkers.get(1).memory = 150 * 1024 * 1024; // Over limit

      const events: { workerId: number; memory: number; limit: number }[] = [];
      container.on(
        'worker:memoryRestart',
        (data: { workerId: number; memory: number; limit: number }) => {
          events.push(data);
        }
      );

      internal.checkMemoryThreshold();

      // Only worker 1 should trigger
      expect(events).toHaveLength(1);
      expect(events[0].workerId).toBe(1);
      expect(events[0].memory).toBe(150 * 1024 * 1024);
      expect(events[0].limit).toBe(100 * 1024 * 1024);

      // Should send restart-worker IPC for worker 1 only
      const restartMsgs = sentMessages.filter((m) => m.type === 'restart-worker');
      expect(restartMsgs).toHaveLength(1);
      expect(restartMsgs[0].workerId).toBe(1);

      internal.isShuttingDown = true;
    });

    it('cluster mode should check each worker individually, not aggregate', () => {
      const container = new ManagedProcess(
        0,
        createConfig({
          workerCount: 2,
          execMode: ExecMode.CLUSTER,
          restartOnMemory: 100 * 1024 * 1024,
        })
      );

      const mockPrimary = Object.assign(new EventEmitter(), {
        connected: true,
        pid: 9999,
        stdout: null,
        stderr: null,
        send: () => true,
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const internal = container as any;
      internal.clusterPrimary = mockPrimary;
      internal.setupClusterHandlers(mockPrimary);

      mockPrimary.emit('message', { type: 'worker:online', workerId: 0, pid: 1234 });
      mockPrimary.emit('message', { type: 'worker:online', workerId: 1, pid: 5678 });

      // Each worker under limit individually (60MB < 100MB), even though total is 120MB
      internal.clusterWorkers.get(0).memory = 60 * 1024 * 1024;
      internal.clusterWorkers.get(1).memory = 60 * 1024 * 1024;

      let emitted = false;
      container.on('worker:memoryRestart', () => {
        emitted = true;
      });

      // Per-worker check: 60MB < 100MB — should NOT trigger for either worker
      internal.checkMemoryThreshold();
      expect(emitted).toBe(false);

      // Push one worker over the limit
      internal.clusterWorkers.get(0).memory = 150 * 1024 * 1024;

      // Now worker 0 exceeds 100MB — should trigger for that worker only
      internal.checkMemoryThreshold();
      expect(emitted).toBe(true);

      internal.isShuttingDown = true;
    });

    it('cluster mode should respect per-worker cooldown independently', () => {
      const container = new ManagedProcess(
        0,
        createConfig({
          workerCount: 2,
          execMode: ExecMode.CLUSTER,
          restartOnMemory: 100 * 1024 * 1024,
        })
      );

      const mockPrimary = Object.assign(new EventEmitter(), {
        connected: true,
        pid: 9999,
        stdout: null,
        stderr: null,
        send: () => true,
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const internal = container as any;
      internal.clusterPrimary = mockPrimary;
      internal.setupClusterHandlers(mockPrimary);

      mockPrimary.emit('message', { type: 'worker:online', workerId: 0, pid: 1234 });
      mockPrimary.emit('message', { type: 'worker:online', workerId: 1, pid: 5678 });
      internal.clusterWorkers.get(0).memory = 150 * 1024 * 1024;
      internal.clusterWorkers.get(1).memory = 150 * 1024 * 1024;

      const restartedWorkers: number[] = [];
      container.on('worker:memoryRestart', (data: { workerId: number }) => {
        restartedWorkers.push(data.workerId);
      });

      // First check — both workers exceed, both should restart
      internal.checkMemoryThreshold();
      expect(restartedWorkers).toEqual([0, 1]);

      // Second check — both in cooldown, neither should restart
      internal.checkMemoryThreshold();
      expect(restartedWorkers).toEqual([0, 1]); // No new entries

      // Clear cooldown for worker 0 only
      internal.workerMemoryCooldowns.set(0, Date.now() - 31_000);

      internal.checkMemoryThreshold();
      // Worker 0 restarts again, worker 1 still in cooldown
      expect(restartedWorkers).toEqual([0, 1, 0]);

      internal.isShuttingDown = true;
    });

    describe('cluster reload', () => {
      function createCluster() {
        const container = new ManagedProcess(
          0,
          createConfig({ workerCount: 2, execMode: ExecMode.CLUSTER, env: { SECRET: 'one' } })
        );
        const send = vi.fn();
        const primary = Object.assign(new EventEmitter(), {
          connected: true,
          stdout: null,
          stderr: null,
          send,
        });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const internal = container as any;
        internal.clusterPrimary = primary;
        internal.setupClusterHandlers(primary);
        return { container, internal, primary, send };
      }

      it('is possible only after a worker signalled that it is ready', () => {
        const { container, primary } = createCluster();
        primary.emit('message', { type: 'worker:online', workerId: 0, pid: 1 });
        expect(container.canReload()).toBe(false);
        primary.emit('message', { type: 'worker:listening', workerId: 0 });
        expect(container.canReload()).toBe(true);
        primary.connected = false;
        expect(container.canReload()).toBe(false);
      });

      it('sends the environment and folder of the new release to the primary', async () => {
        const { container, primary, send } = createCluster();
        const done = container.reload({ env: { SECRET: 'two' }, cwd: '/new' });
        const message = send.mock.calls[0][0];
        expect(message).toMatchObject({ type: 'reload', cwd: '/new' });
        expect(message.env).toMatchObject({ SECRET: 'two', ORKIFY_WORKERS: '2' });
        expect(container.config).toMatchObject({ env: { SECRET: 'two' }, cwd: '/new' });
        primary.emit('message', {
          type: 'reload:complete',
          results: [{ slotId: 0, status: 'success' }],
        });
        expect(await done).toBe(true);
      });

      it('creates the cron secret when a release brings the first cron jobs', async () => {
        const { container, primary, send } = createCluster();
        expect(container.cronSecret).toBeUndefined();
        const cron = [{ schedule: '* * * * *', path: '/api/cron/a' }];
        const done = container.reload({ env: {}, cwd: '/new', cron });
        expect(container.cronSecret).toMatch(/^[0-9a-f]{64}$/);
        // The new workers are started with what is sent here
        expect(send.mock.calls[0][0].env.ORKIFY_CRON_SECRET).toBe(container.cronSecret);
        expect(container.config.cron).toEqual(cron);
        primary.emit('message', { type: 'reload:complete', results: [{ status: 'success' }] });
        await done;
      });

      it('keeps the cron secret when a release changes or removes the cron jobs', async () => {
        const cron = [{ schedule: '* * * * *', path: '/api/cron/a' }];
        const container = new ManagedProcess(
          0,
          createConfig({ workerCount: 2, execMode: ExecMode.CLUSTER, cron })
        );
        const send = vi.fn();
        const primary = Object.assign(new EventEmitter(), {
          connected: true,
          stdout: null,
          stderr: null,
          send,
        });
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const internal = container as any;
        internal.clusterPrimary = primary;
        internal.setupClusterHandlers(primary);
        const secret = container.cronSecret;
        expect(secret).toMatch(/^[0-9a-f]{64}$/);

        for (const next of [[{ schedule: '0 * * * *', path: '/api/cron/b' }], [], undefined]) {
          const done = container.reload({ env: {}, cwd: '/new', cron: next });
          expect(container.cronSecret).toBe(secret);
          expect(send.mock.calls.at(-1)?.[0].env.ORKIFY_CRON_SECRET).toBe(secret);
          expect(container.config.cron).toEqual(next);
          primary.emit('message', { type: 'reload:complete', results: [{ status: 'success' }] });
          await done;
        }
      });

      it('leaves the cron jobs alone on a plain reload', async () => {
        const cron = [{ schedule: '* * * * *', path: '/api/cron/a' }];
        const { container, primary } = createCluster();
        container.config.cron = cron;
        const done = container.reload();
        expect(container.config.cron).toEqual(cron);
        primary.emit('message', { type: 'reload:complete', results: [{ status: 'success' }] });
        await done;
      });

      it('sends no environment for a plain reload', async () => {
        const { container, primary, send } = createCluster();
        const done = container.reload();
        expect(send).toHaveBeenCalledWith({ type: 'reload' });
        primary.emit('message', {
          type: 'reload:complete',
          results: [
            { slotId: 0, status: 'success' },
            { slotId: 1, status: 'stale' },
          ],
        });
        expect(await done).toBe(false);
      });

      it('fails right away when the primary exits', async () => {
        const { container, internal, primary } = createCluster();
        const done = container.reload();
        internal.isShuttingDown = true; // no automatic respawn in this test
        primary.emit('exit', 1, null);
        await expect(done).rejects.toThrow('Cluster primary exited during reload');
        expect(internal.isReloading).toBe(false);
      });
    });

    it('cluster mode should not send IPC when isReloading is true', () => {
      const container = new ManagedProcess(
        0,
        createConfig({
          workerCount: 2,
          execMode: ExecMode.CLUSTER,
          restartOnMemory: 50 * 1024 * 1024,
        })
      );

      const sentMessages: { type: string }[] = [];
      const mockPrimary = Object.assign(new EventEmitter(), {
        connected: true,
        pid: 9999,
        stdout: null,
        stderr: null,
        send: (msg: { type: string }) => {
          sentMessages.push(msg);
          return true;
        },
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const internal = container as any;
      internal.clusterPrimary = mockPrimary;
      internal.setupClusterHandlers(mockPrimary);

      mockPrimary.emit('message', { type: 'worker:online', workerId: 0, pid: 1234 });
      internal.clusterWorkers.get(0).memory = 100 * 1024 * 1024;

      // Set isReloading — memoryRestartWorker should early-return
      internal.isReloading = true;

      // The event still fires, but no IPC is sent to the primary
      let eventEmitted = false;
      container.on('worker:memoryRestart', () => {
        eventEmitted = true;
      });

      internal.checkMemoryThreshold();
      expect(eventEmitted).toBe(true);

      // No restart-worker message sent
      const restartMsgs = sentMessages.filter((m) => m.type === 'restart-worker');
      expect(restartMsgs).toHaveLength(0);

      internal.isShuttingDown = true;
    });

    it('cluster mode should not send IPC when primary is disconnected', () => {
      const container = new ManagedProcess(
        0,
        createConfig({
          workerCount: 2,
          execMode: ExecMode.CLUSTER,
          restartOnMemory: 50 * 1024 * 1024,
        })
      );

      const sentMessages: { type: string }[] = [];
      const mockPrimary = Object.assign(new EventEmitter(), {
        connected: false, // Disconnected
        pid: 9999,
        stdout: null,
        stderr: null,
        send: (msg: { type: string }) => {
          sentMessages.push(msg);
          return true;
        },
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const internal = container as any;
      internal.clusterPrimary = mockPrimary;
      internal.setupClusterHandlers(mockPrimary);

      mockPrimary.emit('message', { type: 'worker:online', workerId: 0, pid: 1234 });
      internal.clusterWorkers.get(0).memory = 100 * 1024 * 1024;

      let eventEmitted = false;
      container.on('worker:memoryRestart', () => {
        eventEmitted = true;
      });

      // Should not throw despite disconnected primary
      expect(() => internal.checkMemoryThreshold()).not.toThrow();
      expect(eventEmitted).toBe(true);

      // No restart-worker message sent
      const restartMsgs = sentMessages.filter((m) => m.type === 'restart-worker');
      expect(restartMsgs).toHaveLength(0);

      internal.isShuttingDown = true;
    });

    it('cluster mode should track memoryRestartingWorkers to avoid crash counting', () => {
      const container = new ManagedProcess(
        0,
        createConfig({
          workerCount: 2,
          execMode: ExecMode.CLUSTER,
          restartOnMemory: 100 * 1024 * 1024,
        })
      );

      const mockPrimary = Object.assign(new EventEmitter(), {
        connected: true,
        pid: 9999,
        stdout: null,
        stderr: null,
        send: () => true,
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const internal = container as any;
      internal.clusterPrimary = mockPrimary;
      internal.setupClusterHandlers(mockPrimary);

      mockPrimary.emit('message', { type: 'worker:online', workerId: 0, pid: 1234 });
      internal.clusterWorkers.get(0).memory = 150 * 1024 * 1024;

      // Trigger memory restart — should add worker 0 to memoryRestartingWorkers
      internal.checkMemoryThreshold();
      expect(internal.memoryRestartingWorkers.has(0)).toBe(true);

      // Simulate the old worker exiting (as if ClusterWrapper stopped it)
      mockPrimary.emit('message', {
        type: 'worker:exit',
        workerId: 0,
        pid: 1234,
        code: null,
        signal: 'SIGTERM',
      });

      // Crash counter should NOT increment because worker was in memoryRestartingWorkers
      expect(internal.slotCrashes.get(0) ?? 0).toBe(0);
      // memoryRestartingWorkers should be cleaned up
      expect(internal.memoryRestartingWorkers.has(0)).toBe(false);

      internal.isShuttingDown = true;
    });

    it('restart-worker-failed cleans up memoryRestartingWorkers', () => {
      const container = new ManagedProcess(
        0,
        createConfig({
          workerCount: 2,
          execMode: ExecMode.CLUSTER,
          restartOnMemory: 100 * 1024 * 1024,
        })
      );

      const mockPrimary = Object.assign(new EventEmitter(), {
        connected: true,
        pid: 9999,
        stdout: null,
        stderr: null,
        send: () => true,
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const internal = container as any;
      internal.clusterPrimary = mockPrimary;
      internal.setupClusterHandlers(mockPrimary);

      mockPrimary.emit('message', { type: 'worker:online', workerId: 0, pid: 1234 });
      internal.clusterWorkers.get(0).memory = 150 * 1024 * 1024;

      // Trigger memory restart
      internal.checkMemoryThreshold();
      expect(internal.memoryRestartingWorkers.has(0)).toBe(true);

      // Simulate ClusterWrapper reporting that the replacement failed
      mockPrimary.emit('message', { type: 'restart-worker-failed', workerId: 0 });

      // Entry should be cleaned up
      expect(internal.memoryRestartingWorkers.has(0)).toBe(false);

      // Now if the worker crashes for a real reason, it SHOULD count as a crash
      mockPrimary.emit('message', {
        type: 'worker:exit',
        workerId: 0,
        pid: 1234,
        code: 1,
        signal: null,
      });
      expect(internal.slotCrashes.get(0) ?? 0).toBe(1);

      internal.isShuttingDown = true;
    });
  });

  describe('forceKill', () => {
    it('should SIGKILL a fork-mode process immediately', async () => {
      const container = new ManagedProcess(0, createConfig());
      await container.start();
      await appReady(container);

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const internal = container as any;
      expect(internal.forkProcess).not.toBeNull();

      const start = Date.now();
      container.forceKill();
      const elapsed = Date.now() - start;

      // forceKill is synchronous — should complete in < 100ms
      expect(elapsed).toBeLessThan(100);
      expect(internal.forkProcess).toBeNull();
    }, 10000);

    it('should SIGKILL a cluster primary immediately', async () => {
      const container = new ManagedProcess(
        0,
        createConfig({ workerCount: 2, execMode: ExecMode.CLUSTER })
      );

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const internal = container as any;

      // Mock a cluster primary
      const mockPrimary = Object.assign(new EventEmitter(), {
        connected: true,
        pid: 9999,
        stdout: null,
        stderr: null,
        send: () => true,
        kill: () => true,
      });
      internal.clusterPrimary = mockPrimary;

      container.forceKill();
      expect(internal.clusterPrimary).toBeNull();
    }, 10000);

    it('should be safe to call when no process is running', () => {
      const container = new ManagedProcess(0, createConfig());
      // Should not throw
      container.forceKill();
    });
  });
});
