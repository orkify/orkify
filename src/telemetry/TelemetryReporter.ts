import { EventEmitter } from 'node:events';
import { arch, cpus, hostname, platform, totalmem } from 'node:os';
import type { AlertEvaluator } from '../alerts/AlertEvaluator.js';
import type { ConfigStore } from '../config/ConfigStore.js';
import type { Orchestrator } from '../daemon/Orchestrator.js';
import type {
  DeployStatus,
  SourceContextFrame,
  TelemetryConfig,
  TelemetryErrorEvent,
  TelemetryEvent,
  TelemetryEventType,
  TelemetryHostInfo,
  TelemetryLogEntry,
  TelemetryMetricsSnapshot,
  TelemetryPayload,
} from '../types/index.js';
import { getAgentName } from '../agent-name.js';
import { parseIngestResponse } from '../config/remote-schema.js';
import {
  TELEMETRY_FLUSH_TIMEOUT,
  TELEMETRY_LOG_FLUSH_MAX_LINES,
  TELEMETRY_LOG_MAX_LINE_LENGTH,
  TELEMETRY_LOG_RING_SIZE,
  TELEMETRY_MAX_BATCH_SIZE,
  TELEMETRY_MAX_EVENTS,
  TELEMETRY_MAX_HOSTNAME_LENGTH,
  TELEMETRY_MAX_MACHINE_ID_LENGTH,
  TELEMETRY_MAX_PAYLOAD_BYTES,
  TELEMETRY_METRICS_INTERVAL,
  TELEMETRY_REQUEST_TIMEOUT,
} from '../constants.js';
import { isCrash, type WorkerExit } from '../daemon/worker-exit.js';
import { getMachineId } from '../machine-id.js';
import { computeFingerprint, parseFunctionName } from '../probe/compute-fingerprint.js';
import { resolveSourceMaps } from '../probe/resolve-sourcemaps.js';
import { truncate, truncateStart } from '../truncate.js';
import { normalizeError } from './normalize-error.js';
import { fitPayloadToBudget } from './payload-budget.js';
import { limitPayload, type TelemetryBatch } from './payload-limits.js';
import { SuspectBatches, type SuspectItems } from './SuspectBatches.js';

interface CapturedError {
  processName: string;
  workerId: number;
  error: Record<string, unknown>;
}

/** Statuses meaning "this exact body is unacceptable" — retrying it can never succeed. */
const REJECTED_PAYLOAD_STATUSES = new Set([400, 413, 422]);
/** Statuses that say nothing about the payload: the key is not accepted, or not right now. */
const UNRELATED_STATUSES = new Set([401, 403, 429]);
/** Once sends failed for this long, the payload itself can be the reason: the third flush. */
const SUSPECT_AFTER = 1.5 * TELEMETRY_METRICS_INTERVAL;
/** Extra requests per flush to find an item the server refuses. The server has a rate limit. */
const MAX_EXTRA_REQUESTS = 3;

/**
 * - `rejected`: the server does not accept this payload
 * - `failed`: the server has an error or cannot be reached
 * - `blocked`: the server does not accept anything right now
 */
type SendResult = 'blocked' | 'failed' | 'ok' | 'rejected';

/** Keep only the positions. The fields stay, because the server expects them. */
function withoutSourceLines(frames: null | SourceContextFrame[]): null | SourceContextFrame[] {
  if (!Array.isArray(frames)) return null;
  return frames.map(({ file, line, column }) => {
    return { file, line, column, pre: [], target: '', post: [] };
  });
}

const FINAL_PHASES: Array<DeployStatus['phase']> = ['success', 'failed', 'rolled_back'];

/** The parts of a payload the server can refuse. */
function batchOf(payload: TelemetryPayload): SuspectItems {
  const { events, metrics, errors, logs, alerts = [], deployStatus } = payload;
  return {
    events,
    metrics,
    errors,
    logs,
    alerts,
    deployStatus: deployStatus ? [deployStatus] : [],
  };
}

export class TelemetryReporter extends EventEmitter {
  private config: TelemetryConfig;
  private orchestrator: Orchestrator;
  private events: TelemetryEvent[] = [];
  private metrics: TelemetryMetricsSnapshot[] = [];
  private errors: TelemetryErrorEvent[] = [];
  private logRings = new Map<string, Map<number, string[]>>();
  private logFlushBuffer: TelemetryLogEntry[] = [];
  private logFlushDropped = 0;
  private timer: null | ReturnType<typeof setInterval> = null;
  private hostName: string;
  private agentName: string;
  private machineId: null | string;
  /** Whether errors are sent with the source lines around each frame. */
  private sendSourceLines: boolean;
  private hostInfo: TelemetryHostInfo;
  /** The latest status of each deploy that is not reported to its end, by target. */
  private deployStatuses = new Map<string, DeployStatus>();
  private configStore: ConfigStore | null;
  private alertEvaluator: AlertEvaluator | null;
  private mcpCapable = false;
  /** Items of payloads the server refused, see `isolate`. */
  private suspects = new SuspectBatches();
  private isolating = false;
  /** Time of the first failed send since the last one that arrived. */
  private failingSince: null | number = null;
  private rateLimitedStreak = false;
  private subscriptionInactiveStreak = false;
  private payloadRejectedStreak = false;
  private itemRefusedStreak = false;
  private limitExceededStreak = false;
  private invalidResponseStreak = false;
  /** Previous cumulative cache counters per worker — keyed by "processName:workerId" */
  private prevCacheCounters = new Map<string, { hits: number; misses: number }>();

  constructor(
    config: TelemetryConfig,
    orchestrator: Orchestrator,
    configStore?: ConfigStore | null,
    alertEvaluator?: AlertEvaluator | null
  ) {
    super();
    this.config = config;
    this.orchestrator = orchestrator;
    this.configStore = configStore ?? null;
    this.alertEvaluator = alertEvaluator ?? null;
    this.hostName = truncate(hostname(), TELEMETRY_MAX_HOSTNAME_LENGTH);
    this.agentName = getAgentName();
    const machineId = getMachineId();
    this.machineId = machineId && truncate(machineId, TELEMETRY_MAX_MACHINE_ID_LENGTH);
    this.sendSourceLines = !/^(?:0|false|off)$/i.test(process.env.ORKIFY_SOURCE_CONTEXT ?? '');
    this.hostInfo = {
      os: platform(),
      arch: arch(),
      nodeVersion: process.version,
      cpuCount: cpus().length,
      totalMemory: totalmem(),
    };
  }

  start(): void {
    this.bindEvents();
    this.timer = setInterval(() => {
      this.flush();
    }, TELEMETRY_METRICS_INTERVAL);
    this.timer.unref();
  }

  async shutdown(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }

    await Promise.race([
      this.collectAndFlush(),
      new Promise<void>((resolve) => setTimeout(resolve, TELEMETRY_FLUSH_TIMEOUT).unref()),
    ]);
  }

  private bindEvents(): void {
    this.orchestrator.on('process:start', (data: { processName: string; processId: number }) => {
      this.pushEvent('process:start', data.processName, { processId: data.processId });
    });

    this.orchestrator.on('process:stop', (data: { processName: string; processId: number }) => {
      this.pushEvent('process:stop', data.processName, { processId: data.processId });
    });

    this.orchestrator.on('reload:start', (data: { processName: string; processId: number }) => {
      this.pushEvent('process:reload', data.processName, { processId: data.processId });
    });

    this.orchestrator.on('reload:complete', (data: { processName: string; processId: number }) => {
      this.pushEvent('process:reloaded', data.processName, { processId: data.processId });
    });

    this.orchestrator.on('worker:ready', (data: { processName: string; workerId: number }) => {
      this.pushEvent('worker:ready', data.processName, { workerId: data.workerId });
    });

    this.orchestrator.on(
      'worker:exit',
      (data: WorkerExit & { processName: string; workerId: number }) => {
        if (isCrash(data)) {
          const lastLogs = this.getWorkerLogs(data.processName, data.workerId);
          this.pushEvent('worker:crash', data.processName, {
            workerId: data.workerId,
            exitCode: data.code,
            signal: data.signal,
            lastLogs,
          });
          this.clearWorkerLogs(data.processName, data.workerId);
        } else {
          this.pushEvent('worker:exit', data.processName, {
            workerId: data.workerId,
            exitCode: data.code,
            signal: data.signal,
          });
        }
      }
    );

    this.orchestrator.on(
      'worker:maxRestarts',
      (data: { processName: string; workerId: number }) => {
        this.pushEvent('worker:maxRestarts', data.processName, { workerId: data.workerId });
      }
    );

    this.orchestrator.on(
      'worker:memoryRestart',
      (data: { processName: string; workerId: number; memory: number; limit: number }) => {
        this.pushEvent('worker:memoryRestart', data.processName, {
          workerId: data.workerId,
          details: { memory: data.memory, limit: data.limit },
        });
      }
    );

    this.orchestrator.on(
      'log',
      (data: { processName: string; workerId: number; type: string; data: string }) => {
        // Ring buffer for crash/error context (last N lines per worker)
        let processRings = this.logRings.get(data.processName);
        if (!processRings) {
          processRings = new Map();
          this.logRings.set(data.processName, processRings);
        }
        let ring = processRings.get(data.workerId);
        if (!ring) {
          ring = [];
          processRings.set(data.workerId, ring);
        }
        ring.push(truncateStart(data.data, TELEMETRY_LOG_MAX_LINE_LENGTH));
        if (ring.length > TELEMETRY_LOG_RING_SIZE) {
          ring.shift();
        }

        // Flush buffer for log ingestion (drained each flush cycle)
        // Skip primary process logs (workerId -1) — they're internal ClusterWrapper messages
        if (data.workerId < 0) return;

        const line =
          data.data.length > TELEMETRY_LOG_MAX_LINE_LENGTH
            ? data.data.slice(0, TELEMETRY_LOG_MAX_LINE_LENGTH) + '...'
            : data.data;
        // Detect level: stderr defaults to error, but downgrade to warn if the
        // line contains warn/warning without error (e.g. console.warn output)
        let level: 'error' | 'info' | 'warn' = data.type === 'err' ? 'error' : 'info';
        if (level === 'error') {
          const prefix = line.slice(0, 80).toLowerCase();
          if (/\bwarn(ing)?\b/.test(prefix) && !/\berror\b/.test(prefix)) {
            level = 'warn';
          }
        }
        this.logFlushBuffer.push({
          processName: data.processName,
          workerId: data.workerId,
          timestamp: Date.now(),
          level,
          message: line,
        });

        // If buffer grows too large between flushes, start dropping oldest
        const maxBuffer = TELEMETRY_LOG_FLUSH_MAX_LINES * 10;
        if (this.logFlushBuffer.length > maxBuffer) {
          const excess = this.logFlushBuffer.length - maxBuffer;
          this.logFlushBuffer.splice(0, excess);
          this.logFlushDropped += excess;
        }
      }
    );

    this.orchestrator.on('worker:error:captured', (data: CapturedError) => {
      try {
        this.addError(data);
      } catch (err) {
        // The fields come from the app, or from a browser in between. Whatever is
        // wrong with them must not end the daemon.
        console.error(`Ignored an invalid error report: ${(err as Error).message}`);
      }
      if (this.errors.length >= TELEMETRY_MAX_BATCH_SIZE) this.flush();
    });
  }

  private addError(data: CapturedError): void {
    const error = normalizeError(data.error);
    if (!error) throw new Error('unknown type');
    const { message } = error;
    const errorEvent: TelemetryErrorEvent = {
      ...error,
      processName: data.processName,
      workerId: data.workerId,
      fingerprint: '',
      lastLogs: this.getWorkerLogs(data.processName, data.workerId),
    };

    // Resolve source maps for bundled/minified code
    const originalTopFrame = errorEvent.topFrame;
    const resolved = resolveSourceMaps(errorEvent.sourceContext, errorEvent.topFrame);
    errorEvent.sourceContext = this.sendSourceLines
      ? resolved.sourceContext
      : withoutSourceLines(resolved.sourceContext);
    errorEvent.topFrame = resolved.topFrame;
    errorEvent.resolved = resolved.resolved;

    // Compute stable fingerprint: prefer source map function name, fall back to raw stack
    let functionName: null | string = resolved.resolvedFunctionName;
    if (!functionName && originalTopFrame) {
      functionName = parseFunctionName(
        errorEvent.stack,
        originalTopFrame.file,
        originalTopFrame.line
      );
    }
    const effectiveTop = errorEvent.topFrame;
    errorEvent.fingerprint = computeFingerprint({
      errorName: errorEvent.name,
      message,
      file: effectiveTop?.file ?? '',
      line: effectiveTop?.line ?? 0,
      functionName,
    });

    this.errors.push(errorEvent);
  }

  /**
   * Get logs for a specific worker. In cluster mode, worker stdout/stderr flows
   * through the primary process (workerId -1), so if the worker-specific ring
   * is empty we fall back to the primary's ring.
   */
  private getWorkerLogs(processName: string, workerId: number): string[] {
    const processRings = this.logRings.get(processName);
    if (!processRings) return [];
    const workerRing = processRings.get(workerId);
    if (workerRing && workerRing.length > 0) return workerRing.slice();
    // Fallback: cluster primary ring (workerId -1) captures all worker output
    const primaryRing = processRings.get(-1);
    return primaryRing?.slice() ?? [];
  }

  private clearWorkerLogs(processName: string, workerId: number): void {
    const processRings = this.logRings.get(processName);
    if (!processRings) return;
    processRings.delete(workerId);
    // Also clear primary ring on crash — it contained this worker's logs
    if (workerId !== -1) processRings.delete(-1);
  }

  private pushEvent(
    type: TelemetryEventType,
    processName: string,
    fields?: Record<string, unknown>
  ): void {
    this.events.push({
      type,
      processName,
      timestamp: Date.now(),
      ...fields,
    });

    if (this.events.length >= TELEMETRY_MAX_BATCH_SIZE) {
      this.flush();
    }
  }

  emitEvent(type: TelemetryEventType, processName: string, fields?: Record<string, unknown>): void {
    this.pushEvent(type, processName, fields);
  }

  setDeployStatus(status: DeployStatus): void {
    this.deployStatuses.set(status.targetId, status);
  }

  /** One fits into a payload. Results go first, as each is sent only once. */
  private takeDeployStatus(): DeployStatus | undefined {
    const statuses = [...this.deployStatuses.values()];
    const result = statuses.find(({ phase }) => FINAL_PHASES.includes(phase));
    const status = result ?? statuses.at(0);
    if (!status) return undefined;
    this.deployStatuses.delete(status.targetId);
    // To the end, so that the others get their turn
    if (!result) this.deployStatuses.set(status.targetId, status);
    return status;
  }

  setMcpCapable(v: boolean): void {
    this.mcpCapable = v;
  }

  /** For callers that cannot wait: a rejection nobody handles would end the daemon. */
  private flush(): void {
    this.collectAndFlush().catch((err: Error) => {
      console.error('Telemetry flush error:', err.message);
    });
  }

  private async collectAndFlush(): Promise<void> {
    // Collect metrics snapshot
    const processList = this.orchestrator.list();
    const now = Date.now();
    const metricsSnapshots: TelemetryMetricsSnapshot[] = processList.map((p) => ({
      processName: p.name,
      processId: p.id,
      execMode: p.execMode,
      status: p.status,
      workers: p.workers.map((w) => {
        const base = {
          id: w.id,
          pid: w.pid,
          cpu: w.cpu,
          memory: w.memory,
          uptime: w.uptime,
          restarts: w.restarts,
          crashes: w.crashes,
          status: w.status,
          stale: w.stale,
          heapUsed: w.heapUsed,
          heapTotal: w.heapTotal,
          external: w.external,
          arrayBuffers: w.arrayBuffers,
          eventLoopLag: w.eventLoopLag,
          eventLoopLagP95: w.eventLoopLagP95,
          activeHandles: w.activeHandles,
        };
        if (w.cacheSize === undefined) return base;

        // Compute per-flush deltas for cumulative counters
        const key = `${p.name}:${w.id}`;
        const prev = this.prevCacheCounters.get(key);
        const curHits = w.cacheHits ?? 0;
        const curMisses = w.cacheMisses ?? 0;
        const deltaHits = prev ? Math.max(0, curHits - prev.hits) : curHits;
        const deltaMisses = prev ? Math.max(0, curMisses - prev.misses) : curMisses;
        this.prevCacheCounters.set(key, { hits: curHits, misses: curMisses });

        return {
          ...base,
          cacheSize: w.cacheSize,
          cacheTotalBytes: w.cacheTotalBytes,
          cacheHits: deltaHits,
          cacheMisses: deltaMisses,
          cacheHitRate: w.cacheHitRate,
        };
      }),
      timestamp: now,
    }));

    // Drain flush buffer — cap at TELEMETRY_LOG_FLUSH_MAX_LINES per worker
    const logsToSend = this.drainLogFlushBuffer();

    // Buffer swap
    const eventsToSend = this.events;
    const metricsToSend = [...this.metrics, ...metricsSnapshots];
    const errorsToSend = this.errors;
    this.events = [];
    this.metrics = [];
    this.errors = [];

    // Drain alert events before the emptiness check
    const alertsToSend = this.alertEvaluator?.drainAlerts() ?? [];

    if (
      eventsToSend.length === 0 &&
      metricsToSend.length === 0 &&
      errorsToSend.length === 0 &&
      logsToSend.length === 0 &&
      alertsToSend.length === 0 &&
      this.deployStatuses.size === 0 &&
      this.suspects.size === 0
    ) {
      return;
    }

    const payload: TelemetryPayload = {
      ...this.emptyPayload(),
      events: eventsToSend,
      metrics: metricsToSend,
      errors: errorsToSend,
      logs: logsToSend,
    };

    // Include alert events
    if (alertsToSend.length > 0) {
      payload.alerts = alertsToSend;
    }

    const deployStatus = this.takeDeployStatus();
    if (deployStatus) payload.deployStatus = deployStatus;

    // Stay within the server's per-request item limits. Older items that do not
    // fit wait in the buffers for the next flush.
    const { payload: limited, overflow, shortened } = limitPayload(payload);
    const droppedAlerts = this.alertEvaluator?.takeDroppedCount() ?? 0;

    // Keep the body under the ingest size limit. Without this, one oversized
    // batch (big crash context, log burst) is rejected with 413, restored, and
    // resent forever — blocking ALL telemetry, heartbeats included.
    const fitted = fitPayloadToBudget(limited, TELEMETRY_MAX_PAYLOAD_BYTES);
    const sent = fitted.payload;
    const { droppedLogs, slimmedErrors, slimmedEvents, droppedErrors } = fitted;
    const counts = { droppedLogs, slimmedErrors, slimmedEvents, droppedErrors };
    if (Object.values(counts).some((count) => count > 0)) {
      console.warn(
        `Telemetry payload exceeded ${TELEMETRY_MAX_PAYLOAD_BYTES} bytes — trimmed ` +
          `${counts.droppedLogs} log line(s), slimmed ${counts.slimmedErrors} error(s) and ` +
          `${counts.slimmedEvents} event(s), dropped ${counts.droppedErrors} error(s).`
      );
      const trimmedEvent: TelemetryEvent = {
        type: 'telemetry:payload_trimmed',
        processName: '__agent__',
        timestamp: Date.now(),
        details: counts,
      };
      if (sent.events.length < TELEMETRY_MAX_EVENTS) {
        sent.events = [...sent.events, trimmedEvent];
      } else {
        this.events.push(trimmedEvent);
      }
    }

    // As long as the server refuses an item, new ones of its kind are sent separately
    const held = this.holdBack(sent);

    const result = await this.send(sent);
    if (result === 'failed') this.failingSince ??= Date.now();
    const suspicious =
      result === 'rejected' ||
      (result === 'failed' && Date.now() - (this.failingSince ?? 0) >= SUSPECT_AFTER);

    let dropped = droppedAlerts;
    if (result === 'ok') {
      this.failingSince = null;
      this.payloadRejectedStreak = false;
      dropped += this.restoreBuffers(overflow);
    } else if (suspicious) {
      dropped += this.restoreBuffers(overflow) + this.suspects.add(batchOf(sent));
    } else {
      dropped += this.restoreBuffers(overflow, sent);
      // Unless there is a newer one by now
      if (deployStatus && sent.deployStatus && !this.deployStatuses.has(deployStatus.targetId)) {
        this.deployStatuses.set(deployStatus.targetId, sent.deployStatus);
      }
    }
    dropped += this.suspects.add(held);
    if (result === 'ok' && dropped + shortened === 0) this.limitExceededStreak = false;
    this.warnLimitExceeded(dropped, shortened);
    if (result === 'ok' || suspicious) await this.isolate(result === 'ok');
  }

  /** A payload that carries no telemetry. It is enough to get commands and config. */
  private emptyPayload(): TelemetryPayload {
    const daemonStatus = this.orchestrator.getDaemonStatus();
    const payload: TelemetryPayload = {
      daemonPid: daemonStatus.pid,
      daemonUptime: daemonStatus.uptime,
      hostname: this.hostName,
      agentName: this.agentName,
      machineId: this.machineId,
      host: this.hostInfo,
      events: [],
      metrics: [],
      errors: [],
      logs: [],
      sentAt: Date.now(),
    };

    // Include config hash for sync
    const configHash = this.configStore?.getHash();
    if (configHash !== undefined) payload.configHash = configHash;
    if (this.mcpCapable) payload.mcpCapable = true;
    return payload;
  }

  /** Take the kinds of items out of the payload of which one is known to be refused. */
  private holdBack(payload: TelemetryPayload): Partial<SuspectItems> {
    const held: Partial<SuspectItems> = {};
    for (const kind of ['events', 'metrics', 'errors', 'logs', 'alerts'] as const) {
      if (!this.suspects.isRefused(kind)) continue;
      Object.assign(held, { [kind]: payload[kind] ?? [] });
      if (kind === 'alerts') delete payload.alerts;
      else payload[kind] = [];
    }
    if (payload.deployStatus && this.suspects.isRefused('deployStatus')) {
      held.deployStatus = [payload.deployStatus];
      delete payload.deployStatus;
    }
    return held;
  }

  /**
   * Find out which items the server refuses, a few requests per flush. `healthy`: the
   * server has just accepted a payload. If not, an empty one tells whether the last
   * payload was the reason or the server is down. It also keeps commands and config
   * sync going.
   */
  private async isolate(healthy: boolean): Promise<void> {
    if (this.isolating) return;
    this.isolating = true;
    let refused = 0;
    try {
      let requests = MAX_EXTRA_REQUESTS;
      if (!healthy) {
        requests--;
        if ((await this.send(this.emptyPayload())) !== 'ok') return;
      }
      while (requests-- > 0) {
        const batch = this.suspects.take(Date.now());
        if (!batch) break;
        const items = batch.kind === 'deployStatus' ? batch.items[0] : batch.items;
        const result = await this.send({ ...this.emptyPayload(), [batch.kind]: items }, true);
        if (result === 'blocked') {
          this.suspects.putBack(batch);
          break;
        }
        if (result !== 'ok') {
          refused += this.suspects.refuse(batch, result === 'rejected', Date.now());
        }
      }
    } finally {
      this.isolating = false;
      if (refused > 0 && !this.itemRefusedStreak) {
        console.warn(
          `Dropped ${refused} telemetry item(s) the dashboard does not accept. ` +
            'Not logged again until a batch is accepted completely.'
        );
      }
      this.itemRefusedStreak = refused > 0 || (this.itemRefusedStreak && this.suspects.size > 0);
    }
  }

  /** `quiet`: it is known already that the server refuses something in it. */
  private async send(payload: TelemetryPayload, quiet = false): Promise<SendResult> {
    try {
      const response = await fetch(`${this.config.apiHost}/api/v1/ingest/telemetry`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.config.apiKey}`,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(TELEMETRY_REQUEST_TIMEOUT),
      });
      if (!response.ok) return await this.handleRefusal(response, quiet);

      this.rateLimitedStreak = false;
      // The telemetry has arrived: from here on nothing may count as a failed send
      try {
        this.applyResponse(await response.json());
      } catch (err) {
        this.warnInvalidResponse([err instanceof Error ? err.message : String(err)]);
      }
      return 'ok';
    } catch (err) {
      console.error('Telemetry flush error:', err instanceof Error ? err.message : err);
      return 'failed';
    }
  }

  private async handleRefusal(response: Response, quiet: boolean): Promise<SendResult> {
    const { status, statusText } = response;
    const body = await response.text().catch(() => '');
    if (status === 429) {
      this.warnRateLimited(response.headers.get('Retry-After') ?? 'unknown');
      return 'blocked';
    }
    if (REJECTED_PAYLOAD_STATUSES.has(status)) {
      // Resending THIS payload would wedge telemetry forever: its items are sent in
      // smaller batches (see `isolate`). Warn once per streak.
      if (!quiet && !this.payloadRejectedStreak) {
        this.payloadRejectedStreak = true;
        console.error(
          `Telemetry batch rejected (${status} ${statusText}) — sending its items separately. ${body}`
        );
      }
      return 'rejected';
    }
    if (!quiet) console.error(`Telemetry flush failed: ${status} ${statusText} ${body}`);
    return UNRELATED_STATUSES.has(status) ? 'blocked' : 'failed';
  }

  private warnRateLimited(retryAfter: string): void {
    console.warn(
      `Telemetry rate-limited by server (429). Retry-After: ${retryAfter}s. ` +
        `Buffer preserved for next tick.`
    );
    // Emit ONE event per rate-limit streak (transition healthy→limited).
    // Without this, a CLI stuck above the limit would emit one event per
    // 10s tick and flood operator notifications when the streak ends.
    if (this.rateLimitedStreak) return;
    this.rateLimitedStreak = true;
    this.events.push({
      type: 'telemetry:rate_limited',
      processName: '__agent__',
      timestamp: Date.now(),
      details: { retryAfter, status: 429 },
    });
  }

  /** Act on what the server sent back: pending commands, config sync, notices. */
  private applyResponse(body: unknown): void {
    const response = parseIngestResponse(body);
    this.warnInvalidResponse(response ? response.problems : ['response']);
    if (!response) return;

    if (response.hasCommands) {
      this.emit('commands:pending');
    }
    if (response.update) {
      this.configStore?.update(response.update.config, response.update.hash);
    }

    // The server accepts (200) but discards telemetry when the dashboard
    // subscription/trial is inactive. Warn ONCE per streak — the flush runs
    // every ~10s, so an un-deduped warning would spam the operator's logs.
    // Warn locally (not a telemetry event — that would be discarded too).
    if (response.subscriptionInactive && !this.subscriptionInactiveStreak) {
      console.warn(
        'orkify dashboard paused: your plan/trial is inactive, so new telemetry is not being stored. ' +
          'Pick a plan to resume — your existing data is safe.'
      );
    }
    this.subscriptionInactiveStreak = response.subscriptionInactive;
  }

  /** Warn once per streak; the streak ends with the first response that is fully valid. */
  private warnInvalidResponse(problems: string[]): void {
    if (problems.length > 0 && !this.invalidResponseStreak) {
      console.warn(
        `The dashboard sent data this version of orkify does not understand — ignored: ${problems.join(', ')}.`
      );
    }
    this.invalidResponseStreak = problems.length > 0;
  }

  /**
   * Drain the log flush buffer, capping at TELEMETRY_LOG_FLUSH_MAX_LINES per
   * worker. When lines are dropped, prepend a truncation marker.
   */
  private drainLogFlushBuffer(): TelemetryLogEntry[] {
    const buffer = this.logFlushBuffer;
    const dropped = this.logFlushDropped;
    this.logFlushBuffer = [];
    this.logFlushDropped = 0;

    if (buffer.length === 0) return [];

    // Group by processName:workerId, keep the last N lines per worker
    const groups = new Map<string, TelemetryLogEntry[]>();
    for (const entry of buffer) {
      const key = `${entry.processName}:${entry.workerId}`;
      let group = groups.get(key);
      if (!group) {
        group = [];
        groups.set(key, group);
      }
      group.push(entry);
    }

    const result: TelemetryLogEntry[] = [];
    for (const [, entries] of groups) {
      if (entries.length > TELEMETRY_LOG_FLUSH_MAX_LINES) {
        const excess = entries.length - TELEMETRY_LOG_FLUSH_MAX_LINES;
        const kept = entries.slice(-TELEMETRY_LOG_FLUSH_MAX_LINES);
        // Prepend truncation marker
        const first = kept[0];
        result.push({
          processName: first.processName,
          workerId: first.workerId,
          timestamp: first.timestamp - 1,
          level: 'info',
          message: `\u22EF ${excess} log lines truncated`,
        });
        result.push(...kept);
      } else {
        result.push(...entries);
      }
    }

    // If there were globally dropped lines (buffer overflow between flushes)
    if (dropped > 0 && result.length > 0) {
      const first = result[0];
      result.unshift({
        processName: first.processName,
        workerId: first.workerId,
        timestamp: first.timestamp - 1,
        level: 'info',
        message: `\u22EF ${dropped} log lines dropped (buffer overflow)`,
      });
    }

    return result;
  }

  /**
   * Put unsent items back in front of what was buffered meanwhile: first the
   * overflow of the flush, then (if the send failed) the newer items it carried.
   * Returns how many of the oldest items had to be dropped to keep the buffers bounded.
   */
  private restoreBuffers(overflow: TelemetryBatch, unsent?: Partial<TelemetryBatch>): number {
    let dropped = 0;
    function merge<T>(older: T[], newer: T[] = [], buffered: T[] = []): T[] {
      const all = [...older, ...newer, ...buffered];
      const kept = all.slice(-TELEMETRY_MAX_BATCH_SIZE * 2);
      dropped += all.length - kept.length;
      return kept;
    }

    this.events = merge(overflow.events, unsent?.events, this.events);
    this.metrics = merge(overflow.metrics, unsent?.metrics, this.metrics);
    this.errors = merge(overflow.errors, unsent?.errors, this.errors);
    this.logFlushBuffer = merge(overflow.logs, unsent?.logs, this.logFlushBuffer);

    // Alerts go back to the evaluator, which has its own cap
    const alerts = [...overflow.alerts, ...(unsent?.alerts ?? [])];
    if (alerts.length > 0 && this.alertEvaluator) {
      this.alertEvaluator.restoreAlerts(alerts);
      dropped += this.alertEvaluator.takeDroppedCount();
    }
    return dropped;
  }

  /** Warn once per streak; the streak ends with the first successful flush that lost nothing. */
  private warnLimitExceeded(dropped: number, shortened: number): void {
    if (dropped + shortened === 0 || this.limitExceededStreak) return;
    this.limitExceededStreak = true;
    console.warn(
      `Telemetry limits reached — dropped the ${dropped} oldest item(s), ` +
        `shortened ${shortened} item(s). Not logged again until a flush loses nothing.`
    );
  }
}
