import type { ProcessConfig } from '../types/index.js';
import {
  CACHE_FLUSH_TIMEOUT,
  CLUSTER_STOP_MARGIN,
  KILL_TIMEOUT,
  TELEMETRY_FLUSH_TIMEOUT,
} from '../constants.js';

/**
 * Longest time a daemon with these processes may need for a graceful shutdown:
 * send telemetry, write the caches, stop the workers (processes stop in parallel).
 * The daemon forces its exit after this time, and the CLI waits a little longer.
 */
export function maxShutdownTime(configs: Array<Pick<ProcessConfig, 'killTimeout'>>): number {
  const killTimeout = Math.max(KILL_TIMEOUT, ...configs.map((c) => c.killTimeout));
  return TELEMETRY_FLUSH_TIMEOUT + CACHE_FLUSH_TIMEOUT + killTimeout + CLUSTER_STOP_MARGIN + 5000;
}
