import { normalize, sep } from 'node:path';

export const CACHE_DIR_MODE = 0o700; // cached values can be user data: nobody else may read them
export const CACHE_FILE_MODE = 0o600;

/** The process name as a path below the cache directory. Encodes a name that would lead out of it. */
export function cacheFileName(processName: string): string {
  const path = normalize(processName);
  const isInside = path !== '.' && path !== '..' && !path.startsWith('..' + sep);
  if (isInside) return processName;
  return encodeURIComponent(processName).replaceAll('.', '%2E') || 'default';
}
