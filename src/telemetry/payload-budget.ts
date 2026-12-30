import type { TelemetryErrorEvent, TelemetryEvent, TelemetryPayload } from '../types/index.js';
import { mapStrings } from '../sanitize.js';
import { truncate, truncateStart } from '../truncate.js';

export interface BudgetResult {
  payload: TelemetryPayload;
  /** Serialized size of `payload` in bytes. */
  bytes: number;
  droppedLogs: number;
  slimmedErrors: number;
  slimmedEvents: number;
  droppedErrors: number;
}

/** Characters to keep of the last logs, and of each text, of an event. The second only if needed. */
const EVENT_LIMITS = [8000, 500];

export function payloadBytes(payload: TelemetryPayload): number {
  return Buffer.byteLength(JSON.stringify(payload));
}

function slim(error: TelemetryErrorEvent): TelemetryErrorEvent {
  return { ...error, sourceContext: null, diagnostics: null, lastLogs: [] };
}

/** The newest lines, `max` characters in total. The end says most about a crash. */
function newestLines(lines: string[], max: number): string[] {
  const kept: string[] = [];
  let room = max;
  for (let i = lines.length - 1; i >= 0 && room > 0; i--) {
    const line = truncateStart(String(lines[i]), room);
    kept.unshift(line);
    room -= line.length + 1;
  }
  return kept;
}

function shortenEvent(event: TelemetryEvent, max: number): TelemetryEvent {
  const { lastLogs, ...rest } = event;
  const short = mapStrings(rest as TelemetryEvent, (text) => truncate(text, max));
  if (Array.isArray(lastLogs)) short.lastLogs = newestLines(lastLogs as string[], max);
  return short;
}

/**
 * Shrink a telemetry payload until it serializes within `budget` bytes, so one
 * oversized batch can never be rejected (413) forever. Cheapest data goes first:
 *   1. oldest log lines
 *   2. heavy error context (source, diagnostics, last logs) — the error itself stays
 *   3. long texts of events and of the deploy status, e.g. the last logs of a crash
 *   4. oldest errors
 * An event is never dropped. Metrics, alerts and host info are small and never trimmed.
 */
export function fitPayloadToBudget(payload: TelemetryPayload, budget: number): BudgetResult {
  let bytes = payloadBytes(payload);
  const result: BudgetResult = {
    payload,
    bytes,
    droppedLogs: 0,
    slimmedErrors: 0,
    slimmedEvents: 0,
    droppedErrors: 0,
  };
  if (bytes <= budget) return result;

  const logs = [...payload.logs];
  let errors = [...payload.errors];
  let events = payload.events;
  let deployStatus = payload.deployStatus;
  const current = (): TelemetryPayload => ({
    ...payload,
    events,
    logs,
    errors,
    ...(deployStatus && { deployStatus }),
  });

  // Per-item sizes let us subtract without re-serializing on every drop.
  // (+1 for the array comma; approximate but conservative — verified at the end.)
  const size = (v: unknown) => Buffer.byteLength(JSON.stringify(v)) + 1;

  while (logs.length > 0 && bytes > budget) {
    bytes -= size(logs.shift());
    result.droppedLogs++;
  }

  if (bytes > budget) {
    errors = errors.map((e) => {
      const s = slim(e);
      if (
        s.sourceContext !== e.sourceContext ||
        s.diagnostics !== e.diagnostics ||
        e.lastLogs.length > 0
      ) {
        bytes -= size(e) - size(s);
        result.slimmedErrors++;
      }
      return s;
    });
  }

  const slimmedEvents = new Set<number>();
  for (const max of EVENT_LIMITS) {
    if (bytes <= budget) break;
    if (deployStatus) {
      const short = mapStrings(deployStatus, (text) => truncate(text, max));
      bytes -= size(deployStatus) - size(short);
      deployStatus = short;
    }
    events = events.map((event, i) => {
      if (bytes <= budget) return event;
      const short = shortenEvent(event, max);
      const saved = size(event) - size(short);
      if (saved <= 0) return event;
      bytes -= saved;
      slimmedEvents.add(i);
      return short;
    });
  }
  result.slimmedEvents = slimmedEvents.size;

  while (errors.length > 0 && bytes > budget) {
    bytes -= size(errors.shift());
    result.droppedErrors++;
  }

  result.payload = current();
  result.bytes = payloadBytes(result.payload);
  // Exact correction for the approximation above.
  while (result.bytes > budget && (logs.length > 0 || errors.length > 0)) {
    if (logs.length > 0) {
      logs.shift();
      result.droppedLogs++;
    } else {
      errors.shift();
      result.droppedErrors++;
    }
    result.payload = current();
    result.bytes = payloadBytes(result.payload);
  }
  return result;
}
