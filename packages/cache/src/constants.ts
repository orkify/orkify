import { homedir } from 'node:os';
import { join } from 'node:path';

const ORKIFY_HOME = join(homedir(), '.orkify');

export const CACHE_DIR = join(ORKIFY_HOME, 'cache');
export const CACHE_DEFAULT_MAX_ENTRIES = 10_000;
export const CACHE_DEFAULT_MAX_COUNTERS = 10_000; // incr() entries, separate from max entries
export const CACHE_DEFAULT_MAX_MEMORY_SIZE = 64 * 1024 * 1024; // 64 MB
// Lower limits of the disk defaults, which grow with maxEntries and maxMemorySize
export const CACHE_DEFAULT_MAX_DISK_ENTRIES = 50_000;
export const CACHE_DEFAULT_MAX_DISK_SIZE = 512 * 1024 * 1024; // 512 MB
export const CACHE_DEFAULT_MAX_VALUE_SIZE = 1024 * 1024; // 1 MB
export const CACHE_FLUSH_TIMEOUT = 10_000; // time limit for writing the cache to disk on shutdown
export const CACHE_CLEANUP_INTERVAL = 60_000; // 60s
