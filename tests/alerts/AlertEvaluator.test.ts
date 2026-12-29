import { describe, expect, it } from 'vitest';
import type { TelemetryAlertEvent, TelemetryMetricsSnapshot } from '../../src/types/index.js';
import { AlertEvaluator } from '../../src/alerts/AlertEvaluator.js';
import { ConfigStore } from '../../src/config/ConfigStore.js';
import { TELEMETRY_MAX_ALERTS } from '../../src/constants.js';

function newEvaluator(): AlertEvaluator {
  const store = new ConfigStore();
  const rule = {
    id: 'r1',
    name: 'CPU',
    condition: { metric: 'cpu', operator: 'gt', threshold: 50, duration: 1 },
    is_enabled: true,
  };
  store.update({ alert_rules: [rule] } as unknown as Parameters<ConfigStore['update']>[0], 'h');
  return new AlertEvaluator(store);
}

/** One process with `workers` workers, all at the given CPU usage */
function snapshot(workers: number, cpu: number): TelemetryMetricsSnapshot[] {
  const list = Array.from({ length: workers }, (_, id) => ({ id, cpu, memory: 0 }));
  return [{ processName: 'app', workers: list }] as unknown as TelemetryMetricsSnapshot[];
}

const alert = (i: number) => ({ worker_id: i }) as TelemetryAlertEvent;
const alerts = (from: number, count: number) =>
  Array.from({ length: count }, (_, i) => alert(from + i));

describe('AlertEvaluator buffer', () => {
  it('returns alerts unchanged below the cap', () => {
    const evaluator = newEvaluator();
    evaluator.evaluate(snapshot(3, 90));
    const drained = evaluator.drainAlerts();
    expect(drained.map((a) => [a.type, a.worker_id])).toEqual([
      ['alert:triggered', 0],
      ['alert:triggered', 1],
      ['alert:triggered', 2],
    ]);
    evaluator.restoreAlerts(drained);
    expect(evaluator.drainAlerts()).toEqual(drained);
    expect(evaluator.drainAlerts()).toEqual([]);
    expect(evaluator.takeDroppedCount()).toBe(0);
  });

  it('keeps only the newest alerts when nothing drains the buffer', () => {
    const evaluator = newEvaluator();
    const workers = TELEMETRY_MAX_ALERTS - 100;
    evaluator.evaluate(snapshot(workers, 90)); // triggered
    evaluator.evaluate(snapshot(workers, 10)); // resolved

    expect(evaluator.takeDroppedCount()).toBe(workers * 2 - TELEMETRY_MAX_ALERTS);
    expect(evaluator.takeDroppedCount()).toBe(0);
    const drained = evaluator.drainAlerts();
    expect(drained).toHaveLength(TELEMETRY_MAX_ALERTS);
    expect(drained.slice(-workers).every((a) => a.type === 'alert:resolved')).toBe(true);
  });

  it('stays bounded over repeated restores and drops the oldest', () => {
    const evaluator = newEvaluator();
    evaluator.restoreAlerts(alerts(2000, 600)); // newest
    evaluator.restoreAlerts(alerts(1000, 600)); // older, goes in front
    evaluator.restoreAlerts(alerts(0, 600)); // oldest

    const ids = evaluator.drainAlerts().map((a) => a.worker_id);
    expect(ids).toHaveLength(TELEMETRY_MAX_ALERTS);
    expect(ids[0]).toBe(1200);
    expect(ids.at(-1)).toBe(2599);
    expect(evaluator.takeDroppedCount()).toBe(800);
  });
});
