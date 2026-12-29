import { existsSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { LOGS_DIR } from './constants.js';

type LogStream = 'stderr' | 'stdout';

/**
 * The log file of a process. Always inside the log directory: older versions allowed
 * process names that lead out of it, so in such names the separators are encoded.
 */
export function logFile(processName: string, stream: LogStream): string {
  const suffix = `.${stream}.log`;
  const path = join(LOGS_DIR, processName + suffix);
  // join() resolves `..`, so an unchanged path has nothing that leads elsewhere
  if (path === LOGS_DIR + sep + processName + suffix && !path.includes('\0')) return path;

  const encoded = processName.replace(
    /[/\\\0%]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`
  );
  return join(LOGS_DIR, encoded + suffix);
}

/** Whether logs can be read for this target. Others are most likely an attempt to read other files. */
export function isLogTarget(target: string): boolean {
  if (resolve(LOGS_DIR, `${target}.stdout.log`).startsWith(LOGS_DIR + sep)) return true;
  // A process from an older version can have such a name
  return existsSync(logFile(target, 'stdout'));
}
