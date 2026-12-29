import type {
  TelemetryAlertEvent,
  TelemetryErrorEvent,
  TelemetryEvent,
  TelemetryLogEntry,
  TelemetryMetricsSnapshot,
  TelemetryPayload,
} from '../types/index.js';
import {
  TELEMETRY_MAX_ALERTS,
  TELEMETRY_MAX_ERRORS,
  TELEMETRY_MAX_EVENTS,
  TELEMETRY_MAX_LAST_LOGS,
  TELEMETRY_MAX_LOGS,
  TELEMETRY_MAX_METRICS,
  TELEMETRY_MAX_PROCESS_NAME_LENGTH,
  TELEMETRY_MAX_SOURCE_FRAMES,
} from '../constants.js';
import { truncate } from '../truncate.js';

/** The list parts of a payload — what goes back into the buffers when it was not sent. */
export interface TelemetryBatch {
  alerts: TelemetryAlertEvent[];
  errors: TelemetryErrorEvent[];
  events: TelemetryEvent[];
  logs: TelemetryLogEntry[];
  metrics: TelemetryMetricsSnapshot[];
}

export interface LimitResult {
  payload: TelemetryPayload;
  /** Older items that did not fit. */
  overflow: TelemetryBatch;
  /** Items sent with a shortened process name, last logs or source context. */
  shortened: number;
}

/** Cap every list in the payload to the newest items the server accepts per request. */
export function limitPayload(payload: TelemetryPayload): LimitResult {
  let shortened = 0;

  function limit<T extends object>(items: T[], max: number): { kept: T[]; rest: T[] } {
    const split = Math.max(0, items.length - max);
    const kept = items.slice(split).map((item) => {
      const limited = limitItem(item);
      if (limited !== item) shortened++;
      return limited;
    });
    return { kept, rest: items.slice(0, split) };
  }

  const events = limit(payload.events, TELEMETRY_MAX_EVENTS);
  const metrics = limit(payload.metrics, TELEMETRY_MAX_METRICS);
  const errors = limit(payload.errors, TELEMETRY_MAX_ERRORS);
  const logs = limit(payload.logs, TELEMETRY_MAX_LOGS);
  const alerts = limit(payload.alerts ?? [], TELEMETRY_MAX_ALERTS);

  return {
    payload: {
      ...payload,
      events: events.kept,
      metrics: metrics.kept,
      errors: errors.kept,
      logs: logs.kept,
      ...(payload.alerts && { alerts: alerts.kept }),
    },
    overflow: {
      events: events.rest,
      metrics: metrics.rest,
      errors: errors.rest,
      logs: logs.rest,
      alerts: alerts.rest,
    },
    shortened,
  };
}

/** Shorten the fields of one item that have a limit. Returns the same object if nothing is too long. */
function limitItem<T extends object>(item: T): T {
  const { processName, process_name, lastLogs, sourceContext } = item as Record<string, unknown>;
  const changes: Record<string, unknown> = {};

  if (isLonger(processName, TELEMETRY_MAX_PROCESS_NAME_LENGTH)) {
    changes.processName = truncate(processName as string, TELEMETRY_MAX_PROCESS_NAME_LENGTH);
  }
  // Alerts use snake_case fields
  if (isLonger(process_name, TELEMETRY_MAX_PROCESS_NAME_LENGTH)) {
    changes.process_name = truncate(process_name as string, TELEMETRY_MAX_PROCESS_NAME_LENGTH);
  }
  if (isLonger(lastLogs, TELEMETRY_MAX_LAST_LOGS)) {
    changes.lastLogs = (lastLogs as string[]).slice(-TELEMETRY_MAX_LAST_LOGS);
  }
  // Frames are ordered from the throw site outwards, so the first ones matter most
  if (isLonger(sourceContext, TELEMETRY_MAX_SOURCE_FRAMES)) {
    changes.sourceContext = (sourceContext as unknown[]).slice(0, TELEMETRY_MAX_SOURCE_FRAMES);
  }

  return Object.keys(changes).length > 0 ? { ...item, ...changes } : item;
}

function isLonger(value: unknown, max: number): boolean {
  return (typeof value === 'string' || Array.isArray(value)) && value.length > max;
}
