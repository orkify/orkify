import { closeSync, openSync, unlinkSync, writeSync } from 'node:fs';
import { PRIVATE_FILE_MODE } from './private-files.js';

/**
 * Create `path` exclusively (O_EXCL) and write our PID into it. Returns the
 * open fd. If the write fails (e.g. ENOSPC on a full disk) the half-created
 * file is removed rather than left behind empty, the fd is closed, and the
 * error propagates. Throws EEXIST when the file already exists.
 */
export function createPidFile(path: string): number {
  const fd = openSync(path, 'wx', PRIVATE_FILE_MODE);
  try {
    writeSync(fd, String(process.pid));
    return fd;
  } catch (err) {
    closeSync(fd);
    try {
      unlinkSync(path);
    } catch {
      // already gone
    }
    throw err;
  }
}

/**
 * Wait for a process to exit by polling kill(pid, 0).
 */
export async function waitForPidDead(pid: number, maxWait: number): Promise<void> {
  const deadline = Date.now() + maxWait;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch {
      return; // Process is dead
    }
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Whether a process exists. We may not be allowed to signal it, if it belongs to somebody else. */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}
