/** One item the server cannot handle must not hold up the other telemetry, commands or config sync. */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Orchestrator } from '../../src/daemon/Orchestrator.js';
import type { DeployStatus, ProcessInfo, TelemetryPayload } from '../../src/types/index.js';
import { ConfigStore } from '../../src/config/ConfigStore.js';
import { TELEMETRY_MAX_BATCH_SIZE } from '../../src/constants.js';
import { TelemetryReporter } from '../../src/telemetry/TelemetryReporter.js';

const TICK = 10_000;
const BAD = 'not accepted';

let orchestrator: EventEmitter;
let reporter: TelemetryReporter;
let configStore: ConfigStore;
let commands: number;
/** What the server accepted. */
let accepted: TelemetryPayload[];
let requests: number;
let warnings: string[];
/** Decides on a request. A string is a network error. */
let respond: (payload: TelemetryPayload) => number | string;

const app = (): ProcessInfo =>
  ({
    id: 0,
    name: 'app',
    status: 'online',
    execMode: 'fork',
    workers: [],
  }) as unknown as ProcessInfo;

beforeEach(() => {
  vi.useFakeTimers();
  orchestrator = Object.assign(new EventEmitter(), {
    list: vi.fn(() => [app()]),
    getDaemonStatus: vi.fn(() => ({ pid: 1, uptime: 1, processCount: 1, workerCount: 0 })),
  });
  configStore = new ConfigStore();
  reporter = new TelemetryReporter(
    { apiKey: 'k', apiHost: 'https://test.api.com' },
    orchestrator as unknown as Orchestrator,
    configStore
  );
  commands = 0;
  reporter.on('commands:pending', () => commands++);
  accepted = [];
  requests = 0;
  warnings = [];
  const log = (...args: unknown[]) => void warnings.push(args.join(' '));
  vi.spyOn(console, 'warn').mockImplementation(log);
  vi.spyOn(console, 'error').mockImplementation(log);

  vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
    requests++;
    const payload = JSON.parse(init.body) as TelemetryPayload;
    const status = respond(payload);
    if (typeof status === 'string') throw new TypeError(status);
    if (status !== 200) return Response.json({ error: 'x' }, { status });
    accepted.push(payload);
    return Response.json({
      ok: true,
      has_commands: true,
      config: { alert_rules: [], mcp: { enabled: true, keys: [] } },
      config_hash: `hash-${accepted.length}`,
    });
  });
  reporter.start();
});

afterEach(async () => {
  respond = () => 200;
  await reporter.shutdown();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const ticks = (count: number) => vi.advanceTimersByTimeAsync(count * TICK);

function reportError(message: string, fields: object = {}): void {
  orchestrator.emit('worker:error:captured', {
    processName: 'app',
    workerId: 0,
    error: { errorType: 'browser:error', name: 'Error', message, stack: '', ...fields },
  });
}

function crash(code = 1): void {
  orchestrator.emit('worker:exit', { processName: 'app', workerId: 0, code, signal: null });
}

const errorMessages = () => accepted.flatMap((p) => p.errors.map((e) => e.message));
const crashes = () =>
  accepted.flatMap((p) => p.events.filter((e) => e.type === 'worker:crash').map((e) => e.exitCode));
const hasBad = (payload: TelemetryPayload) => payload.errors.some((e) => e.message === BAD);

describe('fields of an error report', () => {
  it('are brought into the range the server accepts', async () => {
    respond = () => 200;
    const frame = { file: '/a.js', line: 1e21, column: 1, pre: [], target: '', post: [] };
    reportError('odd', { timestamp: 9e15, topFrame: frame, sourceContext: [frame], pid: 0.5 });
    await ticks(1);

    const [error] = accepted[0].errors;
    expect(Math.abs(error.timestamp - Date.now())).toBeLessThan(60_000);
    expect(error.topFrame).toBeNull();
    expect(error.sourceContext).toBeNull();
    expect(error.pid).toBe(0);
  });

  it('are not sent when the type is unknown', async () => {
    respond = () => 200;
    reportError('odd', { errorType: 'something' });
    await ticks(1);
    expect(accepted[0].errors).toEqual([]);
  });
});

describe.each([400, 404, 413, 422, 500, 502])('an item the server answers with %i', (status) => {
  beforeEach(() => {
    respond = (payload) => (hasBad(payload) ? status : 200);
  });

  it('does not take a crash event or other errors with it', async () => {
    for (let i = 0; i < 30; i++) reportError(`good ${i}`);
    reportError(BAD);
    crash(42);
    await ticks(3);
    expect(crashes()).toEqual([42]);

    await ticks(15);
    expect(crashes()).toEqual([42]); // not twice
    expect(errorMessages().sort()).toEqual(
      Array.from({ length: 30 }, (_, i) => `good ${i}`).sort()
    );

    // The item is given up, and that is logged
    await ticks(60);
    expect(warnings.join('\n')).toMatch(/dropped 1 telemetry item/i);
    requests = 0;
    await ticks(3);
    expect(requests).toBe(3);
  });

  it('does not stop commands, config sync, metrics or crash events when it comes again and again', async () => {
    for (let i = 0; i < 6; i++) {
      reportError(BAD);
      crash(i + 1);
      await ticks(1);
    }
    await ticks(3);
    expect(commands).toBeGreaterThanOrEqual(3);
    expect(configStore.getHash()).toMatch(/^hash-/);
    expect(crashes().sort()).toEqual([1, 2, 3, 4, 5, 6]);
    expect(accepted.filter((p) => p.metrics.length > 0).length).toBeGreaterThanOrEqual(3);
  });
});

it('metrics the server never accepts do not stop anything else', async () => {
  respond = (payload) => (payload.metrics.length > 0 ? 400 : 200);
  crash(7);
  reportError('good');
  await ticks(5);
  expect(commands).toBeGreaterThanOrEqual(5);
  expect(crashes()).toEqual([7]);
  expect(errorMessages()).toEqual(['good']);
});

it('sends the last status of a deploy although the batch is rejected', async () => {
  respond = (payload) => (hasBad(payload) ? 400 : 200);
  reportError(BAD);
  reporter.setDeployStatus({ deployId: 'd', targetId: 't', phase: 'success' });
  await ticks(4);
  expect(accepted.filter((p) => p.deployStatus?.phase === 'success')).toHaveLength(1);
});

it('sends the latest status of every deploy after an outage', async () => {
  respond = () => 503;
  const status = (id: string, phase: DeployStatus['phase']) =>
    reporter.setDeployStatus({ deployId: id, targetId: id, phase });
  status('a', 'monitoring');
  await ticks(4);
  status('a', 'failed');
  status('b', 'success');
  await ticks(4);
  respond = () => 200;
  accepted.length = 0;
  await ticks(6);
  const sent = accepted.flatMap(({ deployStatus: s }) => (s ? [`${s.deployId}:${s.phase}`] : []));
  expect(sent.sort()).toEqual(['a:failed', 'b:success']);
});

it.each([500, 503, 'connection refused'])(
  'keeps everything during an outage (%s)',
  async (down) => {
    respond = () => down;
    for (let i = 0; i < 12; i++) {
      crash(i + 1);
      reportError(`error ${i}`);
      requests = 0;
      await ticks(1);
      expect(requests).toBeLessThanOrEqual(2);
    }
    respond = () => 200;
    await ticks(4);
    expect(crashes().sort((a, b) => Number(a) - Number(b))).toEqual(
      Array.from({ length: 12 }, (_, i) => i + 1)
    );
    expect(errorMessages()).toHaveLength(12);
    expect(warnings.join('\n')).not.toMatch(/dropped \d+ telemetry item/i);
  }
);

it.each([401, 403, 429])(
  'sends the same batch again after %i, without splitting it',
  async (status) => {
    respond = () => status;
    crash(5);
    for (let i = 0; i < 6; i++) {
      requests = 0;
      await ticks(1);
      expect(requests).toBe(1);
    }
    respond = () => 200;
    await ticks(1);
    expect(crashes()).toEqual([5]);
  }
);

it('sends a limited number of requests and keeps a limited number of items', async () => {
  // Every error is bad, as many as can be reported
  respond = (payload) => (payload.errors.length > 0 ? 400 : 200);
  for (let tick = 0; tick < 30; tick++) {
    for (let i = 0; i < TELEMETRY_MAX_BATCH_SIZE - 1; i++) reportError(BAD);
    requests = 0;
    await ticks(1);
    // The server allows 30 requests per minute and host
    expect(requests).toBeLessThanOrEqual(4);
  }
  const { suspects } = reporter as unknown as { suspects: { size: number } };
  expect(suspects.size).toBeLessThanOrEqual(TELEMETRY_MAX_BATCH_SIZE * 2 * 5);
});
