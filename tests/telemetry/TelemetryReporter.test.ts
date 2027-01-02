import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Orchestrator } from '../../src/daemon/Orchestrator.js';
import type { DeployStatus, ProcessInfo, SourceContextFrame } from '../../src/types/index.js';

vi.mock('../../src/probe/resolve-sourcemaps.js', () => ({
  resolveSourceMaps: vi
    .fn()
    .mockImplementation(
      (
        sourceContext: null | SourceContextFrame[],
        topFrame: null | { file: string; line: number; column: number }
      ) => {
        // If sourceContext is provided, simulate resolution
        if (sourceContext && sourceContext.length > 0) {
          return {
            sourceContext: sourceContext.map((f) => ({
              ...f,
              file: f.file.replace('bundle.js', 'original.ts'),
              line: 42,
            })),
            topFrame: topFrame
              ? { ...topFrame, file: topFrame.file.replace('bundle.js', 'original.ts'), line: 42 }
              : null,
            resolvedFunctionName: 'handleRequest',
            resolved: true,
          };
        }
        return { sourceContext, topFrame, resolvedFunctionName: null, resolved: false };
      }
    ),
}));

vi.mock('../../src/probe/compute-fingerprint.js', () => ({
  computeFingerprint: vi.fn().mockReturnValue('computed-fingerprint-abc'),
  parseFunctionName: vi.fn().mockReturnValue(null),
}));
import { ConfigStore } from '../../src/config/ConfigStore.js';
import {
  TELEMETRY_LOG_FLUSH_MAX_LINES,
  TELEMETRY_LOG_RING_SIZE,
  TELEMETRY_MAX_BATCH_SIZE,
  TELEMETRY_MAX_PAYLOAD_BYTES,
} from '../../src/constants.js';
import { TelemetryReporter } from '../../src/telemetry/TelemetryReporter.js';

function createMockOrchestrator() {
  const emitter = new EventEmitter();
  const mock = emitter as unknown as Orchestrator;
  mock.list = vi.fn<() => ProcessInfo[]>().mockReturnValue([]);
  mock.getDaemonStatus = vi.fn().mockReturnValue({
    pid: 1234,
    uptime: 5000,
    processCount: 0,
    workerCount: 0,
  });
  return mock;
}

describe('TelemetryReporter', () => {
  let orchestrator: Orchestrator;
  let reporter: TelemetryReporter;
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    orchestrator = createMockOrchestrator();
    reporter = new TelemetryReporter(
      { apiKey: 'test-key', apiHost: 'https://test.api.com' },
      orchestrator
    );

    fetchSpy = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal('fetch', fetchSpy);
  });

  afterEach(async () => {
    await reporter.shutdown();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('event buffering', () => {
    it('buffers process:start events from Orchestrator', async () => {
      reporter.start();

      (orchestrator as unknown as EventEmitter).emit('process:start', {
        processName: 'app',
        processId: 0,
      });

      await vi.advanceTimersByTimeAsync(10_000);

      expect(fetchSpy).toHaveBeenCalledOnce();
      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.events).toHaveLength(1);
      expect(body.events[0].type).toBe('process:start');
      expect(body.events[0].processName).toBe('app');
      expect(body.events[0].processId).toBe(0);
    });

    it('buffers process:stop events from Orchestrator', async () => {
      reporter.start();

      (orchestrator as unknown as EventEmitter).emit('process:stop', {
        processName: 'app',
        processId: 0,
      });

      await vi.advanceTimersByTimeAsync(10_000);

      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.events[0].type).toBe('process:stop');
    });

    it('buffers reload:complete as process:reloaded', async () => {
      reporter.start();

      (orchestrator as unknown as EventEmitter).emit('reload:complete', {
        processName: 'app',
        processId: 0,
      });

      await vi.advanceTimersByTimeAsync(10_000);

      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.events[0].type).toBe('process:reloaded');
    });

    it('buffers worker:ready events', async () => {
      reporter.start();

      (orchestrator as unknown as EventEmitter).emit('worker:ready', {
        processName: 'app',
        workerId: 1,
      });

      await vi.advanceTimersByTimeAsync(10_000);

      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.events[0].type).toBe('worker:ready');
      expect(body.events[0].workerId).toBe(1);
    });

    it('buffers worker:exit events with zero exit code', async () => {
      reporter.start();

      (orchestrator as unknown as EventEmitter).emit('worker:exit', {
        processName: 'app',
        workerId: 1,
        code: 0,
        signal: null,
      });

      await vi.advanceTimersByTimeAsync(10_000);

      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.events[0].type).toBe('worker:exit');
    });

    it('buffers worker:maxRestarts events', async () => {
      reporter.start();

      (orchestrator as unknown as EventEmitter).emit('worker:maxRestarts', {
        processName: 'app',
        workerId: 2,
      });

      await vi.advanceTimersByTimeAsync(10_000);

      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.events[0].type).toBe('worker:maxRestarts');
      expect(body.events[0].workerId).toBe(2);
    });

    it('buffers worker:memoryRestart events with memory details', async () => {
      reporter.start();

      (orchestrator as unknown as EventEmitter).emit('worker:memoryRestart', {
        processName: 'app',
        workerId: 0,
        memory: 600 * 1024 * 1024,
        limit: 512 * 1024 * 1024,
      });

      await vi.advanceTimersByTimeAsync(10_000);

      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.events[0].type).toBe('worker:memoryRestart');
      expect(body.events[0].workerId).toBe(0);
      expect(body.events[0].details.memory).toBe(600 * 1024 * 1024);
      expect(body.events[0].details.limit).toBe(512 * 1024 * 1024);
    });
  });

  describe('crash events with log ring buffer', () => {
    it('includes last log lines on crash (non-zero exit)', async () => {
      reporter.start();

      // Emit some logs
      (orchestrator as unknown as EventEmitter).emit('log', {
        processName: 'app',
        workerId: 0,
        type: 'out',
        data: 'line 1',
      });
      (orchestrator as unknown as EventEmitter).emit('log', {
        processName: 'app',
        workerId: 0,
        type: 'out',
        data: 'line 2',
      });
      (orchestrator as unknown as EventEmitter).emit('log', {
        processName: 'app',
        workerId: 0,
        type: 'err',
        data: 'Error: crash!',
      });

      // Emit a crash
      (orchestrator as unknown as EventEmitter).emit('worker:exit', {
        processName: 'app',
        workerId: 0,
        code: 1,
        signal: null,
      });

      await vi.advanceTimersByTimeAsync(10_000);

      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      const crashEvent = body.events.find((e: { type: string }) => e.type === 'worker:crash');
      expect(crashEvent).toBeDefined();
      expect(crashEvent.lastLogs).toEqual(['line 1', 'line 2', 'Error: crash!']);
      expect(crashEvent.exitCode).toBe(1);
    });

    it('reports a worker killed from outside as a crash, a stopped one as an exit', async () => {
      reporter.start();
      const emitter = orchestrator as unknown as EventEmitter;
      const exit = { processName: 'app', workerId: 0, code: null, signal: 'SIGKILL' };

      emitter.emit('log', { processName: 'app', workerId: 0, type: 'out', data: 'last words' });
      emitter.emit('worker:exit', { ...exit, expected: false });
      emitter.emit('worker:exit', { ...exit, expected: true });
      emitter.emit('worker:exit', { ...exit, signal: 'SIGTERM', expected: false });

      await vi.advanceTimersByTimeAsync(10_000);

      const { events } = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(events).toHaveLength(3);
      expect(events[0]).toEqual({
        type: 'worker:crash',
        processName: 'app',
        timestamp: expect.any(Number),
        workerId: 0,
        exitCode: null,
        signal: 'SIGKILL',
        lastLogs: ['last words'],
      });
      expect(events[1]).toMatchObject({ type: 'worker:exit', signal: 'SIGKILL' });
      expect(events[2]).toMatchObject({ type: 'worker:exit', signal: 'SIGTERM' });
    });

    it('keeps a crash with a lot of output within the size limit', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      reporter.start();
      const emitter = orchestrator as unknown as EventEmitter;
      for (let worker = 0; worker < 8; worker++) {
        for (let i = 0; i < TELEMETRY_LOG_RING_SIZE; i++) {
          const data = `${'x'.repeat(65_000)} last words of ${worker}`;
          emitter.emit('log', { processName: 'app', workerId: worker, type: 'out', data });
        }
        const exit = { processName: 'app', workerId: worker, code: 1, signal: null };
        emitter.emit('worker:exit', exit);
      }
      await vi.advanceTimersByTimeAsync(10_000);

      const raw: string = fetchSpy.mock.calls[0][1].body;
      expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(TELEMETRY_MAX_PAYLOAD_BYTES + 1024);
      const crashes = (JSON.parse(raw).events as { type: string; lastLogs: string[] }[]).filter(
        (e) => e.type === 'worker:crash'
      );
      expect(crashes).toHaveLength(8);
      crashes.forEach((e, i) => expect(e.lastLogs.at(-1)).toMatch(`last words of ${i}`));
    });

    it('clears log ring after attaching to crash event', async () => {
      reporter.start();

      (orchestrator as unknown as EventEmitter).emit('log', {
        processName: 'app',
        workerId: 0,
        type: 'out',
        data: 'old log',
      });
      (orchestrator as unknown as EventEmitter).emit('worker:exit', {
        processName: 'app',
        workerId: 0,
        code: 1,
        signal: null,
      });

      // Emit another log after crash
      (orchestrator as unknown as EventEmitter).emit('log', {
        processName: 'app',
        workerId: 0,
        type: 'out',
        data: 'new log',
      });
      (orchestrator as unknown as EventEmitter).emit('worker:exit', {
        processName: 'app',
        workerId: 0,
        code: 1,
        signal: null,
      });

      await vi.advanceTimersByTimeAsync(10_000);

      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      const crashes = body.events.filter((e: { type: string }) => e.type === 'worker:crash');
      expect(crashes).toHaveLength(2);
      expect(crashes[0].lastLogs).toEqual(['old log']);
      expect(crashes[1].lastLogs).toEqual(['new log']);
    });

    it('limits log ring to TELEMETRY_LOG_RING_SIZE entries', async () => {
      reporter.start();

      for (let i = 0; i < TELEMETRY_LOG_RING_SIZE + 20; i++) {
        (orchestrator as unknown as EventEmitter).emit('log', {
          processName: 'app',
          workerId: 0,
          type: 'out',
          data: `line ${i}`,
        });
      }

      (orchestrator as unknown as EventEmitter).emit('worker:exit', {
        processName: 'app',
        workerId: 0,
        code: 1,
        signal: null,
      });

      await vi.advanceTimersByTimeAsync(10_000);

      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      const crash = body.events.find((e: { type: string }) => e.type === 'worker:crash');
      expect(crash.lastLogs).toHaveLength(TELEMETRY_LOG_RING_SIZE);
      expect(crash.lastLogs[0]).toBe(`line 20`);
    });
  });

  describe('metrics collection', () => {
    it('collects metrics from orchestrator.list() on interval', async () => {
      vi.mocked(orchestrator.list).mockReturnValue([
        {
          id: 0,
          name: 'app',
          script: '/app.js',
          cwd: '/',
          execMode: 'fork',
          workerCount: 1,
          status: 'online',
          workers: [
            {
              id: 0,
              pid: 5678,
              status: 'online',
              restarts: 0,
              uptime: 3000,
              memory: 50_000_000,
              cpu: 1.5,
              createdAt: Date.now(),
            },
          ],
          createdAt: Date.now(),
          watch: false,
          sticky: false,
        },
      ]);

      reporter.start();
      await vi.advanceTimersByTimeAsync(10_000);

      expect(fetchSpy).toHaveBeenCalledOnce();
      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.metrics).toHaveLength(1);
      expect(body.metrics[0].processName).toBe('app');
      expect(body.metrics[0].workers).toHaveLength(1);
      expect(body.metrics[0].workers[0].pid).toBe(5678);
    });
  });

  describe('cache stats delta', () => {
    it('sends per-flush deltas for cache hits and misses', async () => {
      const processInfo: ProcessInfo = {
        id: 0,
        name: 'app',
        script: '/app.js',
        cwd: '/',
        execMode: 'fork',
        workerCount: 1,
        status: 'online',
        workers: [
          {
            id: 0,
            pid: 5678,
            status: 'online',
            restarts: 0,
            crashes: 0,
            uptime: 10_000,
            memory: 50_000_000,
            cpu: 5,
            createdAt: Date.now(),
            cacheSize: 100,
            cacheHits: 500,
            cacheMisses: 50,
            cacheHitRate: 90.9,
          },
        ],
        createdAt: Date.now(),
        watch: false,
        sticky: false,
      };

      vi.mocked(orchestrator.list).mockReturnValue([processInfo]);
      reporter.start();

      // First flush — no previous values, sends full cumulative total
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fetchSpy).toHaveBeenCalledOnce();
      const body1 = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body1.metrics[0].workers[0].cacheHits).toBe(500);
      expect(body1.metrics[0].workers[0].cacheMisses).toBe(50);
      expect(body1.metrics[0].workers[0].cacheSize).toBe(100);
      expect(body1.metrics[0].workers[0].cacheHitRate).toBe(90.9);

      // Simulate counter growth
      processInfo.workers[0].cacheHits = 600;
      processInfo.workers[0].cacheMisses = 70;

      // Second flush — sends delta
      fetchSpy.mockClear();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(fetchSpy).toHaveBeenCalledOnce();
      const body2 = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body2.metrics[0].workers[0].cacheHits).toBe(100); // 600 - 500
      expect(body2.metrics[0].workers[0].cacheMisses).toBe(20); // 70 - 50
    });

    it('resets delta on worker restart (counter drops)', async () => {
      const processInfo: ProcessInfo = {
        id: 0,
        name: 'app',
        script: '/app.js',
        cwd: '/',
        execMode: 'fork',
        workerCount: 1,
        status: 'online',
        workers: [
          {
            id: 0,
            pid: 5678,
            status: 'online',
            restarts: 0,
            crashes: 0,
            uptime: 10_000,
            memory: 50_000_000,
            cpu: 5,
            createdAt: Date.now(),
            cacheSize: 100,
            cacheHits: 500,
            cacheMisses: 50,
            cacheHitRate: 90.9,
          },
        ],
        createdAt: Date.now(),
        watch: false,
        sticky: false,
      };

      vi.mocked(orchestrator.list).mockReturnValue([processInfo]);
      reporter.start();

      // First flush
      await vi.advanceTimersByTimeAsync(10_000);

      // Worker restarts — counters reset to lower values
      processInfo.workers[0].cacheHits = 10;
      processInfo.workers[0].cacheMisses = 2;

      fetchSpy.mockClear();
      await vi.advanceTimersByTimeAsync(10_000);
      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      // Math.max(0, ...) clamps to 0 — sends 0 not a negative number
      expect(body.metrics[0].workers[0].cacheHits).toBe(0);
      expect(body.metrics[0].workers[0].cacheMisses).toBe(0);
    });

    it('omits cache fields when worker has no cache', async () => {
      vi.mocked(orchestrator.list).mockReturnValue([
        {
          id: 0,
          name: 'app',
          script: '/app.js',
          cwd: '/',
          execMode: 'fork',
          workerCount: 1,
          status: 'online',
          workers: [
            {
              id: 0,
              pid: 5678,
              status: 'online',
              restarts: 0,
              crashes: 0,
              uptime: 10_000,
              memory: 50_000_000,
              cpu: 5,
              createdAt: Date.now(),
            },
          ],
          createdAt: Date.now(),
          watch: false,
          sticky: false,
        },
      ]);

      reporter.start();
      await vi.advanceTimersByTimeAsync(10_000);

      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.metrics[0].workers[0].cacheSize).toBeUndefined();
      expect(body.metrics[0].workers[0].cacheHits).toBeUndefined();
    });
  });

  describe('flush behavior', () => {
    it('POSTs to correct URL with auth header', async () => {
      reporter.start();

      (orchestrator as unknown as EventEmitter).emit('process:start', {
        processName: 'app',
        processId: 0,
      });

      await vi.advanceTimersByTimeAsync(10_000);

      expect(fetchSpy).toHaveBeenCalledOnce();
      const [url, options] = fetchSpy.mock.calls[0];
      expect(url).toBe('https://test.api.com/api/v1/ingest/telemetry');
      expect(options.method).toBe('POST');
      expect(options.headers['Authorization']).toBe('Bearer test-key');
      expect(options.headers['Content-Type']).toBe('application/json');
    });

    it('includes daemon metadata in payload', async () => {
      reporter.start();

      (orchestrator as unknown as EventEmitter).emit('process:start', {
        processName: 'app',
        processId: 0,
      });

      await vi.advanceTimersByTimeAsync(10_000);

      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.daemonPid).toBe(1234);
      expect(body.daemonUptime).toBe(5000);
      expect(body.hostname).toEqual(expect.any(String));
      expect(body.host).toEqual({
        os: expect.any(String),
        arch: expect.any(String),
        nodeVersion: expect.stringMatching(/^v\d+/),
        cpuCount: expect.any(Number),
        totalMemory: expect.any(Number),
      });
      expect(body.sentAt).toEqual(expect.any(Number));
    });

    it('does not POST when there are no events or metrics', async () => {
      reporter.start();

      await vi.advanceTimersByTimeAsync(10_000);

      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('uses custom apiHost in fetch URL', async () => {
      const customReporter = new TelemetryReporter(
        { apiKey: 'key', apiHost: 'http://localhost:3001' },
        orchestrator
      );
      customReporter.start();

      (orchestrator as unknown as EventEmitter).emit('process:start', {
        processName: 'app',
        processId: 0,
      });

      await vi.advanceTimersByTimeAsync(10_000);

      expect(fetchSpy.mock.calls[0][0]).toBe('http://localhost:3001/api/v1/ingest/telemetry');

      await customReporter.shutdown();
    });

    it('force-flushes when buffer reaches MAX_BATCH_SIZE', async () => {
      reporter.start();

      for (let i = 0; i < TELEMETRY_MAX_BATCH_SIZE; i++) {
        (orchestrator as unknown as EventEmitter).emit('process:start', {
          processName: 'app',
          processId: i,
        });
      }

      // Allow microtasks to run (the force-flush is async void)
      await vi.advanceTimersByTimeAsync(0);

      expect(fetchSpy).toHaveBeenCalledOnce();
      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.events).toHaveLength(TELEMETRY_MAX_BATCH_SIZE);
    });
  });

  describe('error handling', () => {
    it('does not throw on fetch failure', async () => {
      fetchSpy.mockRejectedValue(new Error('network error'));
      reporter.start();

      (orchestrator as unknown as EventEmitter).emit('process:start', {
        processName: 'app',
        processId: 0,
      });

      await expect(vi.advanceTimersByTimeAsync(10_000)).resolves.not.toThrow();
    });

    it('restores events to buffer on fetch failure', async () => {
      fetchSpy.mockRejectedValueOnce(new Error('network error'));
      reporter.start();

      (orchestrator as unknown as EventEmitter).emit('process:start', {
        processName: 'app',
        processId: 0,
      });

      await vi.advanceTimersByTimeAsync(10_000);

      // Now make fetch succeed
      fetchSpy.mockResolvedValue({ ok: true });

      await vi.advanceTimersByTimeAsync(10_000);

      // Second call should include the restored event
      expect(fetchSpy).toHaveBeenCalledTimes(2);
      const body = JSON.parse(fetchSpy.mock.calls[1][1].body);
      expect(body.events).toHaveLength(1);
      expect(body.events[0].type).toBe('process:start');
    });

    it('restores events on non-ok response', async () => {
      fetchSpy.mockResolvedValueOnce({ ok: false, status: 500 });
      reporter.start();

      (orchestrator as unknown as EventEmitter).emit('process:start', {
        processName: 'app',
        processId: 0,
      });

      await vi.advanceTimersByTimeAsync(10_000);

      fetchSpy.mockResolvedValue({ ok: true });

      await vi.advanceTimersByTimeAsync(10_000);

      const body = JSON.parse(fetchSpy.mock.calls[1][1].body);
      expect(body.events).toHaveLength(1);
    });

    it('emits only one rate_limited event per streak, resets after a 2xx', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});

      const rl429 = () => ({
        ok: false,
        status: 429,
        statusText: 'Too Many Requests',
        text: () => Promise.resolve('rate_limited'),
        headers: new Headers({ 'Retry-After': '30' }),
      });

      // Two 429s back-to-back → only one event emitted (transition only)
      fetchSpy.mockResolvedValueOnce(rl429());
      fetchSpy.mockResolvedValueOnce(rl429());
      reporter.start();

      (orchestrator as unknown as EventEmitter).emit('process:start', {
        processName: 'app',
        processId: 0,
      });
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.advanceTimersByTimeAsync(10_000);

      // Now succeed — flush sends everything buffered
      fetchSpy.mockResolvedValueOnce({ ok: true });
      await vi.advanceTimersByTimeAsync(10_000);

      const lastSuccess = JSON.parse(fetchSpy.mock.calls[2][1].body);
      const rlEvents = lastSuccess.events.filter(
        (e: { type: string }) => e.type === 'telemetry:rate_limited'
      );
      expect(rlEvents).toHaveLength(1);

      // Now another 429 streak — should emit a fresh event since streak reset
      fetchSpy.mockResolvedValueOnce(rl429());
      await vi.advanceTimersByTimeAsync(10_000);

      fetchSpy.mockResolvedValueOnce({ ok: true });
      await vi.advanceTimersByTimeAsync(10_000);

      const secondSuccess = JSON.parse(fetchSpy.mock.lastCall[1].body);
      const rlEvents2 = secondSuccess.events.filter(
        (e: { type: string }) => e.type === 'telemetry:rate_limited'
      );
      expect(rlEvents2).toHaveLength(1);
    });

    it('logs a distinct warning on 429 and emits a telemetry:rate_limited event', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      fetchSpy.mockResolvedValueOnce({
        ok: false,
        status: 429,
        statusText: 'Too Many Requests',
        text: () => Promise.resolve('rate_limited'),
        headers: new Headers({ 'Retry-After': '42' }),
      });
      reporter.start();

      (orchestrator as unknown as EventEmitter).emit('process:start', {
        processName: 'app',
        processId: 0,
      });

      await vi.advanceTimersByTimeAsync(10_000);

      expect(warnSpy).toHaveBeenCalledTimes(1);
      const msg = String(warnSpy.mock.calls[0][0]);
      expect(msg).toContain('429');
      expect(msg).toContain('42');

      // Next successful flush includes both the original process:start AND the
      // rate_limited event the CLI synthesized.
      fetchSpy.mockResolvedValue({ ok: true });
      await vi.advanceTimersByTimeAsync(10_000);

      const body = JSON.parse(fetchSpy.mock.calls[1][1].body);
      const types = body.events.map((e: { type: string }) => e.type);
      expect(types).toContain('process:start');
      expect(types).toContain('telemetry:rate_limited');

      const rl = body.events.find((e: { type: string }) => e.type === 'telemetry:rate_limited');
      expect(rl.processName).toBe('__agent__');
      expect(rl.details.retryAfter).toBe('42');
      expect(rl.details.status).toBe(429);
    });

    const rejected = (status: number) => ({
      ok: false,
      status,
      statusText: 'Rejected',
      text: () => Promise.resolve('payload_too_large'),
      headers: new Headers(),
    });

    it.each([400, 413, 422])(
      'drops (does NOT restore) a batch the server rejects with %i',
      async (status) => {
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        fetchSpy.mockResolvedValueOnce(rejected(status));
        fetchSpy.mockResolvedValueOnce(rejected(status));
        reporter.start();

        (orchestrator as unknown as EventEmitter).emit('process:start', {
          processName: 'app',
          processId: 0,
        });
        await vi.advanceTimersByTimeAsync(10_000);

        // Fresh data on the next tick — the rejected batch must not ride along.
        (orchestrator as unknown as EventEmitter).emit('process:stop', {
          processName: 'app',
          processId: 0,
        });
        await vi.advanceTimersByTimeAsync(10_000);
        const second = JSON.parse(fetchSpy.mock.calls[1][1].body);
        expect(second.events.map((e: { type: string }) => e.type)).not.toContain('process:start');

        // Two rejections in a row → one error log (once per streak).
        const rejectLogs = errorSpy.mock.calls.filter((c) =>
          String(c[0]).includes('Telemetry batch rejected')
        );
        expect(rejectLogs).toHaveLength(1);
      }
    );

    it('still restores the batch on 5xx after a rejection streak', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      fetchSpy.mockResolvedValueOnce(rejected(413));
      fetchSpy.mockResolvedValueOnce({ ok: false, status: 503, text: () => Promise.resolve('') });
      reporter.start();

      await vi.advanceTimersByTimeAsync(10_000);
      (orchestrator as unknown as EventEmitter).emit('process:start', {
        processName: 'app',
        processId: 0,
      });
      await vi.advanceTimersByTimeAsync(10_000); // 503 → restored

      fetchSpy.mockResolvedValue({ ok: true });
      await vi.advanceTimersByTimeAsync(10_000);
      const body = JSON.parse(fetchSpy.mock.lastCall[1].body);
      expect(body.events.map((e: { type: string }) => e.type)).toContain('process:start');
    });

    it('trims an oversized batch under the byte budget and reports what it dropped', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      reporter.start();

      // 40 crashes with ~30 KB of source context each ≈ 1.2 MB — over the 1 MiB proxy limit.
      for (let i = 0; i < 40; i++) {
        (orchestrator as unknown as EventEmitter).emit('worker:error:captured', {
          processName: 'app',
          workerId: 0,
          error: {
            errorType: 'uncaughtException',
            name: 'Error',
            message: `boom ${i}`,
            stack: 'at bundle.js:1:1',
            fingerprint: `fp${i}`,
            timestamp: i,
            nodeVersion: 'v22.0.0',
            pid: 1,
            sourceContext: [
              {
                file: '/p/bundle.js',
                line: 1,
                column: 1,
                pre: [],
                target: 'x'.repeat(30_000),
                post: [],
              },
            ],
            topFrame: { file: '/p/bundle.js', line: 1, column: 1 },
          },
        });
      }

      await vi.advanceTimersByTimeAsync(10_000);

      const raw: string = fetchSpy.mock.calls[0][1].body;
      expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(TELEMETRY_MAX_PAYLOAD_BYTES + 1024);
      const body = JSON.parse(raw);
      // Every crash still reported — only the heavy context was shed.
      expect(body.errors).toHaveLength(40);
      const trimmed = body.events.find(
        (e: { type: string }) => e.type === 'telemetry:payload_trimmed'
      );
      expect(trimmed.details.slimmedErrors).toBeGreaterThan(0);
      expect(trimmed.details.droppedErrors).toBe(0);
      expect(warnSpy.mock.calls.some((c) => String(c[0]).includes('trimmed'))).toBe(true);
    });

    it('trims restored buffer past MAX_BATCH_SIZE * 2', async () => {
      fetchSpy.mockRejectedValue(new Error('always fails'));
      reporter.start();

      // Fill beyond limit across multiple flushes
      for (let i = 0; i < TELEMETRY_MAX_BATCH_SIZE * 3; i++) {
        (orchestrator as unknown as EventEmitter).emit('process:start', {
          processName: 'app',
          processId: i,
        });
      }

      // Let all pending flushes run
      await vi.advanceTimersByTimeAsync(10_000);
      await vi.advanceTimersByTimeAsync(10_000);

      // Switch to success to inspect the buffer
      fetchSpy.mockResolvedValue({ ok: true });
      await vi.advanceTimersByTimeAsync(10_000);

      const body = JSON.parse(fetchSpy.mock.lastCall[1].body);
      expect(body.events.length).toBeLessThanOrEqual(TELEMETRY_MAX_BATCH_SIZE * 2);
    });
  });

  describe('log level detection', () => {
    it('stderr logs default to error level', async () => {
      reporter.start();

      (orchestrator as unknown as EventEmitter).emit('log', {
        processName: 'app',
        workerId: 0,
        type: 'err',
        data: 'Something broke',
      });

      await vi.advanceTimersByTimeAsync(10_000);

      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      const errorLog = body.logs.find((l: { message: string }) => l.message === 'Something broke');
      expect(errorLog.level).toBe('error');
    });

    it('stderr containing standalone "warning" downgrades to warn level', async () => {
      reporter.start();

      (orchestrator as unknown as EventEmitter).emit('log', {
        processName: 'app',
        workerId: 0,
        type: 'err',
        data: 'warning: something is deprecated',
      });

      await vi.advanceTimersByTimeAsync(10_000);

      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      const warnLog = body.logs.find((l: { message: string }) =>
        l.message.includes('something is deprecated')
      );
      expect(warnLog.level).toBe('warn');
    });

    it('stderr containing both "warning" and "error" stays at error level', async () => {
      reporter.start();

      (orchestrator as unknown as EventEmitter).emit('log', {
        processName: 'app',
        workerId: 0,
        type: 'err',
        data: 'Warning: error occurred in module',
      });

      await vi.advanceTimersByTimeAsync(10_000);

      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.logs[0].level).toBe('error');
    });

    it('stdout logs are info level', async () => {
      reporter.start();

      (orchestrator as unknown as EventEmitter).emit('log', {
        processName: 'app',
        workerId: 0,
        type: 'out',
        data: 'Server started on port 3000',
      });

      await vi.advanceTimersByTimeAsync(10_000);

      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.logs[0].level).toBe('info');
    });

    it('skips primary process logs (workerId < 0) from flush buffer', async () => {
      reporter.start();

      (orchestrator as unknown as EventEmitter).emit('log', {
        processName: 'app',
        workerId: -1,
        type: 'out',
        data: 'internal primary message',
      });
      // Also emit a real worker log so there is something to flush
      (orchestrator as unknown as EventEmitter).emit('log', {
        processName: 'app',
        workerId: 0,
        type: 'out',
        data: 'worker message',
      });

      await vi.advanceTimersByTimeAsync(10_000);

      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.logs).toHaveLength(1);
      expect(body.logs[0].message).toBe('worker message');
    });
  });

  describe('deploy status lifecycle', () => {
    it('includes deploy status in payload when set', async () => {
      reporter.start();

      reporter.setDeployStatus({
        deployId: 'deploy-1',
        targetId: 'target-1',
        phase: 'downloading',
        buildLog: '',
      });

      (orchestrator as unknown as EventEmitter).emit('process:start', {
        processName: 'app',
        processId: 0,
      });

      await vi.advanceTimersByTimeAsync(10_000);

      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.deployStatus).toBeDefined();
      expect(body.deployStatus.deployId).toBe('deploy-1');
      expect(body.deployStatus.phase).toBe('downloading');
    });

    it('clears deploy status after terminal phase is sent', async () => {
      reporter.start();

      reporter.setDeployStatus({
        deployId: 'deploy-1',
        targetId: 'target-1',
        phase: 'success',
        buildLog: '',
      });

      (orchestrator as unknown as EventEmitter).emit('process:start', {
        processName: 'app',
        processId: 0,
      });
      await vi.advanceTimersByTimeAsync(10_000);

      // First flush includes deploy status
      const body1 = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body1.deployStatus.phase).toBe('success');

      // Second flush should not include deploy status (cleared after terminal)
      (orchestrator as unknown as EventEmitter).emit('process:start', {
        processName: 'app',
        processId: 1,
      });
      await vi.advanceTimersByTimeAsync(10_000);

      const body2 = JSON.parse(fetchSpy.mock.calls[1][1].body);
      expect(body2.deployStatus).toBeUndefined();
    });

    const status = (id: string, phase: DeployStatus['phase']) =>
      reporter.setDeployStatus({ deployId: id, targetId: id, phase, buildLog: '' });
    const reported = async (flushes: number) => {
      const from = fetchSpy.mock.calls.length;
      await vi.advanceTimersByTimeAsync(10_000 * flushes);
      return fetchSpy.mock.calls.slice(from).map(([, { body }]) => {
        const { deployStatus } = JSON.parse(body);
        return deployStatus && `${deployStatus.deployId}:${deployStatus.phase}`;
      });
    };

    it('reports the results of all deploys, also if they end at the same time', async () => {
      reporter.start();
      status('a', 'monitoring');
      status('b', 'installing');
      status('a', 'failed');
      status('b', 'reloading');
      status('c', 'success');
      // Results first. Nobody has to wait for them.
      expect((await reported(4)).filter(Boolean)).toEqual([
        'a:failed',
        'c:success',
        'b:reloading',
        'b:reloading',
      ]);
      status('b', 'success');
      expect((await reported(3)).filter(Boolean)).toEqual(['b:success']);
    });

    it('reports deploys that run at the same time in turns', async () => {
      reporter.start();
      status('a', 'installing');
      status('b', 'installing');
      const all = await reported(4);
      expect(all).toEqual(['a:installing', 'b:installing', 'a:installing', 'b:installing']);
    });

    it('does not put a status that did not arrive in the place of a newer one', async () => {
      reporter.start();
      status('a', 'success');
      fetchSpy.mockImplementationOnce(async () => {
        status('a', 'failed');
        throw new Error('offline');
      });
      expect((await reported(3)).filter(Boolean)).toEqual(['a:success', 'a:failed']);
    });

    it('reports a result again that did not arrive, unless there is a newer status', async () => {
      reporter.start();
      status('a', 'success');
      status('b', 'success');
      fetchSpy.mockRejectedValueOnce(new Error('offline'));
      const all = (await reported(4)).filter(Boolean);
      expect(all[0]).toBe('a:success');
      expect(all.slice(1).sort()).toEqual(['a:success', 'b:success']);
    });
  });

  describe('emitEvent and pushEvent', () => {
    it('emitEvent adds an event to the buffer', async () => {
      reporter.start();

      reporter.emitEvent('process:deploy-started', 'deploy', {
        details: { deployId: 'd1', targetId: 't1' },
      });

      await vi.advanceTimersByTimeAsync(10_000);

      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.events).toHaveLength(1);
      expect(body.events[0].type).toBe('process:deploy-started');
      expect(body.events[0].details.deployId).toBe('d1');
    });
  });

  describe('worker:error:captured events', () => {
    it('buffers captured error events with last logs', async () => {
      reporter.start();

      (orchestrator as unknown as EventEmitter).emit('log', {
        processName: 'app',
        workerId: 0,
        type: 'out',
        data: 'before crash',
      });

      (orchestrator as unknown as EventEmitter).emit('worker:error:captured', {
        processName: 'app',
        workerId: 0,
        error: {
          errorType: 'uncaughtException',
          name: 'TypeError',
          message: 'Cannot read property x',
          stack: 'at foo.js:1:1',
          fingerprint: 'abc123',
          timestamp: 1234567890,
          nodeVersion: 'v22.0.0',
          pid: 9999,
        },
      });

      await vi.advanceTimersByTimeAsync(10_000);

      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.errors).toHaveLength(1);
      expect(body.errors[0].name).toBe('TypeError');
      expect(body.errors[0].message).toBe('Cannot read property x');
      expect(body.errors[0].lastLogs).toEqual(['before crash']);
    });

    it('applies source map resolution to error events with sourceContext', async () => {
      reporter.start();

      (orchestrator as unknown as EventEmitter).emit('worker:error:captured', {
        processName: 'app',
        workerId: 0,
        error: {
          errorType: 'uncaughtException',
          name: 'Error',
          message: 'minified error',
          stack: 'at bundle.js:1:500',
          fingerprint: 'original-fp',
          sourceContext: [
            {
              file: '/project/dist/bundle.js',
              line: 1,
              column: 500,
              pre: [],
              target: 'minified code here',
              post: [],
            },
          ],
          topFrame: { file: '/project/dist/bundle.js', line: 1, column: 500 },
          timestamp: Date.now(),
          nodeVersion: 'v22.0.0',
          pid: 1234,
        },
      });

      await vi.advanceTimersByTimeAsync(10_000);

      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.errors).toHaveLength(1);
      const err = body.errors[0];
      expect(err.resolved).toBe(true);
      expect(err.fingerprint).toBe('computed-fingerprint-abc');
      expect(err.sourceContext[0].file).toContain('original.ts');
      expect(err.sourceContext[0].line).toBe(42);
      expect(err.topFrame.file).toContain('original.ts');
    });

    it('preserves original error when sourceContext is null (no source maps)', async () => {
      reporter.start();

      (orchestrator as unknown as EventEmitter).emit('worker:error:captured', {
        processName: 'app',
        workerId: 0,
        error: {
          errorType: 'uncaughtException',
          name: 'Error',
          message: 'plain error',
          stack: 'at app.js:10:5',
          fingerprint: 'keep-this-fp',
          timestamp: Date.now(),
          nodeVersion: 'v22.0.0',
          pid: 1234,
        },
      });

      await vi.advanceTimersByTimeAsync(10_000);

      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.errors).toHaveLength(1);
      expect(body.errors[0].fingerprint).toBe('computed-fingerprint-abc');
      expect(body.errors[0].resolved).toBe(false);
    });

    it('force-flushes when error buffer reaches MAX_BATCH_SIZE', async () => {
      reporter.start();

      for (let i = 0; i < TELEMETRY_MAX_BATCH_SIZE; i++) {
        (orchestrator as unknown as EventEmitter).emit('worker:error:captured', {
          processName: 'app',
          workerId: 0,
          error: {
            errorType: 'uncaughtException',
            name: 'Error',
            message: `error ${i}`,
            stack: '',
          },
        });
      }

      await vi.advanceTimersByTimeAsync(0);

      expect(fetchSpy).toHaveBeenCalledOnce();
      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.errors).toHaveLength(TELEMETRY_MAX_BATCH_SIZE);
    });
  });

  describe('log flush buffer management', () => {
    it('truncates per-worker logs beyond TELEMETRY_LOG_FLUSH_MAX_LINES', async () => {
      reporter.start();

      const lineCount = TELEMETRY_LOG_FLUSH_MAX_LINES + 10;
      for (let i = 0; i < lineCount; i++) {
        (orchestrator as unknown as EventEmitter).emit('log', {
          processName: 'app',
          workerId: 0,
          type: 'out',
          data: `line ${i}`,
        });
      }

      await vi.advanceTimersByTimeAsync(10_000);

      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      // Should have TELEMETRY_LOG_FLUSH_MAX_LINES + 1 truncation marker
      expect(body.logs.length).toBe(TELEMETRY_LOG_FLUSH_MAX_LINES + 1);
      expect(body.logs[0].message).toMatch(/truncated/);
    });
  });

  describe('commands:pending event', () => {
    it('emits commands:pending when response has has_commands', async () => {
      fetchSpy.mockResolvedValue({
        ok: true,
        json: async () => ({ has_commands: true }),
      });

      const pendingSpy = vi.fn();
      reporter.on('commands:pending', pendingSpy);
      reporter.start();

      (orchestrator as unknown as EventEmitter).emit('process:start', {
        processName: 'app',
        processId: 0,
      });

      await vi.advanceTimersByTimeAsync(10_000);

      expect(pendingSpy).toHaveBeenCalledOnce();
    });
  });

  describe('unusable server responses', () => {
    const flush = () => vi.advanceTimersByTimeAsync(10_000);
    const respond = (body: unknown) =>
      fetchSpy.mockResolvedValue({ ok: true, json: async () => body });

    function startWithStore() {
      const configStore = new ConfigStore();
      const updated = vi.fn();
      configStore.on('config:updated', updated);
      reporter = new TelemetryReporter(
        { apiKey: 'test-key', apiHost: 'https://test.api.com' },
        orchestrator,
        configStore
      );
      vi.mocked(orchestrator.list).mockReturnValue([
        { name: 'app', id: 0, workers: [] } as unknown as ProcessInfo,
      ]);
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      reporter.start();
      const warnings = () =>
        warnSpy.mock.calls.filter((c) => String(c[0]).includes('does not understand')).length;
      return { configStore, updated, warnings };
    }

    it('keeps the current config and warns once per streak', async () => {
      const { configStore, updated, warnings } = startWithStore();
      const mcp = { enabled: true, keys: [] };
      respond({ config: { alert_rules: [], mcp }, config_hash: 'good' });
      await flush();
      expect(warnings()).toBe(0);

      respond({ config: { mcp: 'broken' }, config_hash: 'bad' });
      await flush();
      respond(null);
      await flush();
      await flush();
      expect(warnings()).toBe(1);
      expect(updated).toHaveBeenCalledOnce();
      expect(configStore.getHash()).toBe('good');
      expect(configStore.getMcpConfig()).toEqual(mcp);

      respond({ ok: true });
      await flush();
      respond([]);
      await flush();
      expect(warnings()).toBe(2);
    });

    it('gives listeners a complete config when the server leaves out a part', async () => {
      const { updated } = startWithStore();
      respond({ config: { alert_rules: [] }, config_hash: 'h' });
      await flush();
      expect(updated.mock.calls[0][0]).toEqual({
        alert_rules: [],
        mcp: { enabled: false, keys: [] },
      });
    });

    it('does not send the data again when the response cannot be read', async () => {
      startWithStore();
      fetchSpy.mockResolvedValue({ ok: true, json: () => Promise.reject(new Error('not JSON')) });
      (orchestrator as unknown as EventEmitter).emit('process:start', {
        processName: 'app',
        processId: 0,
      });
      await flush();
      await flush();
      expect(JSON.parse(fetchSpy.mock.calls[0][1].body).events).toHaveLength(1);
      expect(JSON.parse(fetchSpy.mock.calls[1][1].body).events).toHaveLength(0);
    });
  });

  it('ignores an error report that cannot be processed', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    reporter.start();
    expect(() =>
      (orchestrator as unknown as EventEmitter).emit('worker:error:captured', {
        processName: 'app',
        workerId: 0,
        error: null,
      })
    ).not.toThrow();
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('invalid error report'));
  });

  describe('subscription_inactive notice', () => {
    const NOTICE = /dashboard paused/i;

    function flushOnce() {
      (orchestrator as unknown as EventEmitter).emit('process:start', {
        processName: 'app',
        processId: 0,
      });
      return vi.advanceTimersByTimeAsync(10_000);
    }

    it('warns exactly once across repeated inactive flushes (streak dedup)', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      fetchSpy.mockResolvedValue({
        ok: true,
        json: async () => ({ ok: true, subscription_inactive: true }),
      });

      reporter.start();
      await flushOnce();
      await flushOnce();
      await flushOnce();

      const notices = warnSpy.mock.calls.filter((c) => NOTICE.test(String(c[0])));
      expect(notices).toHaveLength(1);
    });

    it('does not warn while the subscription is active', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      fetchSpy.mockResolvedValue({
        ok: true,
        json: async () => ({ ok: true }),
      });

      reporter.start();
      await flushOnce();

      expect(warnSpy.mock.calls.filter((c) => NOTICE.test(String(c[0])))).toHaveLength(0);
    });

    it('warns again after recovery then a new inactive streak', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      let inactive = true;
      fetchSpy.mockImplementation(async () => ({
        ok: true,
        json: async () => ({ ok: true, subscription_inactive: inactive }),
      }));

      reporter.start();
      await flushOnce(); // inactive → warn #1
      inactive = false;
      await flushOnce(); // active → resets streak
      inactive = true;
      await flushOnce(); // inactive again → warn #2

      const notices = warnSpy.mock.calls.filter((c) => NOTICE.test(String(c[0])));
      expect(notices).toHaveLength(2);
    });
  });

  describe('worker log fallback to primary ring', () => {
    it('uses primary ring when worker-specific ring is empty', async () => {
      reporter.start();

      // Emit logs from the primary process (workerId -1)
      (orchestrator as unknown as EventEmitter).emit('log', {
        processName: 'app',
        workerId: -1,
        type: 'out',
        data: 'primary captured output',
      });

      // Worker 0 crashes without having its own log ring
      (orchestrator as unknown as EventEmitter).emit('worker:exit', {
        processName: 'app',
        workerId: 0,
        code: 1,
        signal: null,
      });

      await vi.advanceTimersByTimeAsync(10_000);

      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      const crash = body.events.find((e: { type: string }) => e.type === 'worker:crash');
      expect(crash.lastLogs).toEqual(['primary captured output']);
    });
  });

  describe('shutdown', () => {
    it('triggers a final flush', async () => {
      reporter.start();

      (orchestrator as unknown as EventEmitter).emit('process:start', {
        processName: 'app',
        processId: 0,
      });

      vi.useRealTimers();
      await reporter.shutdown();

      expect(fetchSpy).toHaveBeenCalledOnce();
      const body = JSON.parse(fetchSpy.mock.calls[0][1].body);
      expect(body.events).toHaveLength(1);
    });

    it('clears the interval timer', async () => {
      reporter.start();

      vi.useRealTimers();
      await reporter.shutdown();

      // After shutdown, no more flushes should happen
      fetchSpy.mockClear();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });
});
