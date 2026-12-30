import { execFile } from 'node:child_process';
import pidusage from 'pidusage';

export interface ProcessStats {
  /** In bytes. */
  memory: number;
  /** Percent of one CPU core since the last call, at first since the process started. */
  cpu: number;
}

/**
 * Platforms where `pidusage` runs `ps`. When no file descriptor is left, that ends in
 * an error event nobody can handle, which would end the daemon.
 */
const RUN_PS = ['darwin', 'freebsd', 'openbsd'].includes(process.platform);
const PS_TIMEOUT = 10_000;
/** Forget processes nobody has asked about for this long. */
const MAX_AGE = 60_000;

/** CPU time a process had used at a point in time, both in ms. */
const history = new Map<number, { cpuTime: number; at: number }>();

/** `[[days-]hours:]minutes:seconds[.fraction]` in ms. */
export function parseDuration(text: string): number {
  const [clock, days = '0'] = text.split('-').reverse();
  const seconds = clock.split(':').reduce((sum, part) => sum * 60 + Number(part), 0);
  return Math.round((Number(days) * 86_400 + seconds) * 1000);
}

export function forgetProcessStats(): void {
  history.clear();
}

export async function getProcessStats(pid: number): Promise<ProcessStats> {
  if (!RUN_PS) {
    const { cpu, memory } = await pidusage(pid);
    return { cpu, memory };
  }

  const output = await new Promise<string>((resolve, reject) => {
    execFile(
      'ps',
      ['-o', 'rss=', '-o', 'etime=', '-o', 'time=', '-p', String(pid)],
      { env: { ...process.env, LC_ALL: 'C' }, timeout: PS_TIMEOUT },
      (err, stdout) => (err ? reject(err) : resolve(stdout))
    );
  });
  const [rss, elapsed, time] = output.trim().split(/\s+/);
  if (!time) throw new Error(`No process with PID ${pid}`);

  const at = performance.now();
  for (const [other, entry] of history) {
    if (at - entry.at > MAX_AGE) history.delete(other);
  }
  const cpuTime = parseDuration(time);
  let last = history.get(pid);
  // Less than before: the number belongs to another process now
  if (!last || last.cpuTime > cpuTime) last = { cpuTime: 0, at: at - parseDuration(elapsed) };
  history.set(pid, { cpuTime, at });

  const wall = at - last.at;
  return {
    memory: Number(rss) * 1024,
    cpu: wall > 0 ? ((cpuTime - last.cpuTime) / wall) * 100 : 0,
  };
}
