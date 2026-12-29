import { chmodSync, lstatSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { LOGS_DIR, ORKIFY_HOME } from './constants.js';

/**
 * Modes for everything orkify stores: snapshots, logs and the socket hold or give
 * access to the environment of the apps, so only the owner may use them.
 * Windows ignores these modes; there the user profile is private by default.
 *
 * The daemon does not set a umask instead, because the apps would inherit it and
 * could no longer create files for others (uploads or a socket for a web server).
 */
export const PRIVATE_DIR_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;

export function mkdirPrivate(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
}

/** Create the directory if it is missing, and close one that is open to others (created by an older version). */
export function ensurePrivateDir(dir: string): void {
  mkdirPrivate(dir);
  if (process.platform !== 'win32') makePrivate(dir, statSync(dir).mode);
}

/** Run `create` so that what it creates is private, for APIs that take no mode. */
export function withPrivateUmask<T>(create: () => T): T {
  if (process.platform === 'win32') return create();
  const previous = process.umask(0o077);
  try {
    return create();
  } finally {
    process.umask(previous);
  }
}

/** Take away all access of group and others. */
function makePrivate(path: string, mode: number): void {
  if ((mode & 0o077) !== 0) chmodSync(path, mode & 0o700);
}

function makeEntriesPrivate(dir: string): void {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    try {
      const stats = lstatSync(path);
      // The target of a link is outside our home and not ours to change
      if (!stats.isSymbolicLink()) makePrivate(path, stats.mode);
    } catch {
      // Removed meanwhile (log rotation), or owned by somebody else
    }
  }
}

/**
 * Make an existing orkify home private. Versions up to 1.2.2 created it with the
 * default modes. Nobody else can pass a private home directory, so its content is
 * only checked if the directory was open, or with `thorough`.
 * Returns false if the home directory is still open to others.
 */
export function makeHomePrivate(thorough = false, home = ORKIFY_HOME): boolean {
  if (process.platform === 'win32') return true;

  try {
    const { mode } = statSync(home);
    if ((mode & 0o077) === 0 && !thorough) return true;
    makePrivate(home, mode);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT';
  }

  try {
    makeEntriesPrivate(home);
    const logsDir = join(home, basename(LOGS_DIR));
    if (lstatSync(logsDir).isDirectory()) makeEntriesPrivate(logsDir);
  } catch {
    // No logs yet
  }
  return true;
}
