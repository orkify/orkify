/** How a worker ended. `expected` is set when orkify itself was stopping it. */
export interface WorkerExit {
  code: null | number;
  expected?: boolean;
  signal: null | string;
}

/**
 * Signals that ask a process to end: Ctrl-C, a closed terminal, a service manager.
 * They often reach the whole process group, workers included, before orkify has
 * handled its own copy, so they say nothing about the health of the worker.
 */
const STOP_SIGNALS = new Set(['SIGHUP', 'SIGINT', 'SIGTERM']);

/**
 * Whether a worker crashed: it failed with an exit code, or something other than
 * orkify ended it with a signal (out-of-memory kill, segmentation fault, abort).
 */
export function isCrash({ code, expected, signal }: WorkerExit): boolean {
  if (code !== null) return code !== 0;
  return signal !== null && !expected && !STOP_SIGNALS.has(signal);
}
