import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Orchestrator } from '../../src/daemon/Orchestrator.js';
import type { ProcessInfo, TelemetryPayload } from '../../src/types/index.js';
import { AlertEvaluator } from '../../src/alerts/AlertEvaluator.js';
import { ConfigStore } from '../../src/config/ConfigStore.js';
import {
  TELEMETRY_MAX_ALERTS,
  TELEMETRY_MAX_BATCH_SIZE,
  TELEMETRY_MAX_ERRORS,
  TELEMETRY_MAX_EVENTS,
  TELEMETRY_MAX_LAST_LOGS,
  TELEMETRY_MAX_LOGS,
  TELEMETRY_MAX_METRICS,
  TELEMETRY_MAX_PROCESS_NAME_LENGTH,
  TELEMETRY_MAX_SOURCE_FRAMES,
} from '../../src/constants.js';
import { limitPayload } from '../../src/telemetry/payload-limits.js';
import { TelemetryReporter } from '../../src/telemetry/TelemetryReporter.js';

const MAX = {
  alerts: TELEMETRY_MAX_ALERTS,
  errors: TELEMETRY_MAX_ERRORS,
  events: TELEMETRY_MAX_EVENTS,
  logs: TELEMETRY_MAX_LOGS,
  metrics: TELEMETRY_MAX_METRICS,
};
type ListName = keyof typeof MAX;
const LISTS = Object.keys(MAX) as ListName[];

/** `count` minimal items numbered by their timestamp */
function items(count: number, extra: object = {}): never[] {
  return Array.from({ length: count }, (_, i) => ({
    processName: 'app',
    timestamp: i,
    lastLogs: [],
    ...extra,
  })) as never[];
}

function payload(over: Partial<TelemetryPayload> = {}): TelemetryPayload {
  return {
    daemonPid: 1,
    hostname: 'h',
    events: [],
    metrics: [],
    errors: [],
    logs: [],
    sentAt: 1,
    ...over,
  } as unknown as TelemetryPayload;
}

describe('limitPayload', () => {
  it('has the limits of the ingest API', () => {
    expect(MAX).toEqual({ alerts: 1000, errors: 500, events: 1000, logs: 5000, metrics: 1000 });
  });

  it.each([
    ['without alerts', payload({ events: items(3), logs: items(20), errors: items(2) })],
    ['with alerts', payload({ alerts: items(2), metrics: items(4) })],
    [
      'exactly at every limit',
      payload(Object.fromEntries(LISTS.map((name) => [name, items(MAX[name])]))),
    ],
  ])('leaves a payload %s unchanged byte for byte', (_name, original) => {
    const result = limitPayload(original);
    expect(JSON.stringify(result.payload)).toBe(JSON.stringify(original));
    expect(result.shortened).toBe(0);
    expect(Object.values(result.overflow).flat()).toEqual([]);
  });

  it.each(LISTS)('keeps the newest %s and returns the older ones as overflow', (name) => {
    const result = limitPayload(payload({ [name]: items(MAX[name] + 7) }));
    const kept = result.payload[name] as Array<{ timestamp: number }>;
    expect(kept).toHaveLength(MAX[name]);
    expect(kept[0].timestamp).toBe(7);
    expect(result.overflow[name].map((i) => i.timestamp)).toEqual([0, 1, 2, 3, 4, 5, 6]);
  });

  it('caps last logs (newest) and source context (nearest frames) per item', () => {
    const numbers = (n: number) => Array.from({ length: n }, (_, i) => i);
    const long = {
      lastLogs: numbers(TELEMETRY_MAX_LAST_LOGS + 5),
      sourceContext: numbers(TELEMETRY_MAX_SOURCE_FRAMES + 5),
    };
    const result = limitPayload(payload({ errors: items(1, long), events: items(1, long) }));
    expect(result.shortened).toBe(2);
    expect(result.payload.errors[0].lastLogs).toEqual(
      long.lastLogs.slice(5) as unknown as string[]
    );
    expect(result.payload.events[0].lastLogs).toHaveLength(TELEMETRY_MAX_LAST_LOGS);
    expect(result.payload.errors[0].sourceContext).toEqual(numbers(TELEMETRY_MAX_SOURCE_FRAMES));
  });

  it('shortens too long process names in every list', () => {
    const name = 'n'.repeat(TELEMETRY_MAX_PROCESS_NAME_LENGTH + 1);
    const lists = LISTS.map((list) => [list, items(1, { processName: name, process_name: name })]);
    const result = limitPayload(payload(Object.fromEntries(lists)));
    expect(JSON.stringify(result.payload)).not.toContain(name);
    expect(JSON.stringify(result.payload)).toContain(name.slice(1));
    expect(result.shortened).toBe(5);
  });
});

describe('TelemetryReporter request limits', () => {
  let emitter: EventEmitter;
  let evaluator: AlertEvaluator;
  let reporter: TelemetryReporter;
  let processes: number;
  let bodies: TelemetryPayload[];
  let respond: () => Promise<unknown>;
  let warn: ReturnType<typeof vi.spyOn>;

  const tick = () => vi.advanceTimersByTimeAsync(10_000);
  const limitWarnings = () =>
    warn.mock.calls.filter(([msg]) => String(msg).startsWith('Telemetry limits reached'));

  function listProcesses(): ProcessInfo[] {
    return Array.from({ length: processes }, (_, id) => ({
      id,
      name: 'app',
      execMode: 'fork',
      status: 'online',
      workers: [],
    })) as unknown as ProcessInfo[];
  }

  function emitBurst(count: number): void {
    for (let i = 0; i < count; i++) {
      emitter.emit('process:start', { processName: 'app', processId: i });
      emitter.emit('worker:error:captured', {
        processName: 'app',
        workerId: 0,
        error: { errorType: 'uncaughtException', message: `e${i}` },
      });
      emitter.emit('log', { processName: 'app', workerId: i % 500, type: 'out', data: `l${i}` });
    }
    evaluator.restoreAlerts(items(count));
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    processes = 0;
    bodies = [];
    respond = async () => ({ ok: true });
    vi.stubGlobal('fetch', (_url: string, init: { body: string }) => {
      bodies.push(JSON.parse(init.body));
      return respond();
    });

    emitter = new EventEmitter();
    const orchestrator = Object.assign(emitter, {
      list: listProcesses,
      getDaemonStatus: () => ({ pid: 1, uptime: 1 }),
    }) as unknown as Orchestrator;
    evaluator = new AlertEvaluator(new ConfigStore());
    const config = { apiKey: 'k', apiHost: 'https://test.api.com' };
    reporter = new TelemetryReporter(config, orchestrator, null, evaluator);
    reporter.start();
  });

  afterEach(async () => {
    respond = async () => ({ ok: true });
    await reporter.shutdown();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function expectWithinLimits(): void {
    expect(bodies.length).toBeGreaterThan(0);
    for (const body of bodies) {
      for (const list of LISTS) {
        expect(body[list]?.length ?? 0).toBeLessThanOrEqual(MAX[list]);
      }
    }
  }

  it('no request exceeds a limit during a burst with sends in flight and failing', async () => {
    processes = 1500;
    let failSends = () => {};
    const gate = new Promise<void>((resolve) => (failSends = resolve));
    respond = async () => {
      await gate;
      throw new Error('offline');
    };
    emitBurst(3000);
    await tick(); // everything above is in flight now
    emitBurst(3000);
    failSends();
    await tick();
    emitBurst(3000);
    respond = async () => ({ ok: true });
    await tick();
    await tick();

    expectWithinLimits();
    // The newest error of the last burst arrived
    const messages = bodies.flatMap((b) => b.errors.map((e) => e.message));
    expect(messages.filter((m) => m === 'e2999').length).toBeGreaterThanOrEqual(3);
  });

  it('caps every list even if the buffers themselves got too long', async () => {
    const buffers = reporter as unknown as Record<string, unknown[]>;
    const count = MAX.errors + 50;
    buffers.errors = items(count);
    buffers.events = items(MAX.events + 50);
    buffers.metrics = items(MAX.metrics + 50);
    evaluator.restoreAlerts(items(MAX.alerts + 50));
    await tick();

    expectWithinLimits();
    expect(bodies[0].errors).toHaveLength(MAX.errors);
    expect(bodies[0].errors.at(-1)?.timestamp).toBe(count - 1);
    // 50 alerts had no room in their buffer; the rest waits for the next flush
    expect(limitWarnings()).toHaveLength(1);
    expect(limitWarnings()[0][0]).toContain('dropped the 50 oldest');

    await tick();
    expect(bodies[1].errors.map((e) => e.timestamp)).toEqual(Array.from(Array(50).keys()));
    expect(bodies[1].events).toHaveLength(50);
    expect(bodies[1].metrics).toHaveLength(50);
  });

  it('sends overflow later even if the batch is rejected or fails', async () => {
    const buffers = reporter as unknown as Record<string, unknown[]>;
    const rejected = { ok: false, status: 413, statusText: 'Too Large', text: async () => '' };
    buffers.errors = items(MAX.errors + 50);
    respond = async () => rejected;
    await tick();
    respond = async () => {
      throw new Error('offline');
    };
    await tick();
    respond = async () => ({ ok: true });
    await tick();
    expect(bodies[2].errors.map((e) => e.timestamp)).toEqual(Array.from(Array(50).keys()));
  });

  it('restores overflow before newer unsent items, so the oldest are dropped', async () => {
    const buffers = reporter as unknown as Record<string, unknown[]>;
    const total = MAX.errors + 50;
    buffers.errors = items(total);
    respond = async () => {
      throw new Error('offline');
    };
    await tick();
    respond = async () => ({ ok: true });
    await tick();
    const kept = TELEMETRY_MAX_BATCH_SIZE * 2;
    expect(bodies[1].errors).toHaveLength(kept);
    expect(bodies[1].errors[0].timestamp).toBe(total - kept);
    expect(bodies[1].errors.at(-1)?.timestamp).toBe(total - 1);
  });

  it('warns once per streak and again after a flush that lost nothing', async () => {
    const overflowAlerts = () => evaluator.restoreAlerts(items(MAX.alerts + 1));
    overflowAlerts();
    await tick();
    overflowAlerts();
    await tick();
    expect(limitWarnings()).toHaveLength(1);

    evaluator.restoreAlerts(items(1));
    await tick();
    overflowAlerts();
    await tick();
    expect(limitWarnings()).toHaveLength(2);
  });

  it('the payload_trimmed event does not push a full events list over its limit', async () => {
    const buffers = reporter as unknown as Record<string, unknown[]>;
    buffers.events = items(MAX.events);
    buffers.logFlushBuffer = items(20, { message: 'x'.repeat(50_000) });
    await tick();
    expect(bodies[0].events).toHaveLength(MAX.events);
    await tick();
    expect(bodies[1].events.map((e) => e.type)).toEqual(['telemetry:payload_trimmed']);
  });
});
