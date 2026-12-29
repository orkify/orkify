import type {
  CacheConfig,
  CacheEntry,
  CacheSnapshot,
  CacheStats,
  EvictReason,
  ICacheStore,
  SerializedCacheEntry,
} from './types.js';
import {
  CACHE_CLEANUP_INTERVAL,
  CACHE_DEFAULT_MAX_COUNTERS,
  CACHE_DEFAULT_MAX_ENTRIES,
  CACHE_DEFAULT_MAX_MEMORY_SIZE,
} from './constants.js';
import { serialize, serializedByteLength } from './serialize.js';

export type OnEvictCallback = (key: string, entry: CacheEntry, reason: EvictReason) => void;

/**
 * In-memory store with two separate maps:
 *
 * - `entries`: everything written by set(). LRU, bounded by maxEntries and maxMemorySize.
 * - `counters`: everything written by incr(). Bounded by maxCounters only, so
 *   set() traffic can never evict a counter before its TTL.
 *
 * A key lives in at most one of them, decided by the last write: set() on a
 * counter turns it into a normal entry, incr() on a normal integer entry turns
 * it into a counter (keeping its value, TTL and tags).
 */
export class CacheStore implements ICacheStore {
  private counters = new Map<string, CacheEntry>(); // insertion order = oldest counter first
  private entries = new Map<string, CacheEntry>();
  private entryBytes = 0; // bytes in `entries` only — what maxMemorySize applies to
  private hits = 0;
  private maxCounters: number;
  private maxEntries: number;
  private maxMemorySize: number;
  private misses = 0;
  /** No counter expires before this, so a full scan for expired ones can be skipped until then. */
  private nextCounterExpiry = Infinity;
  private onEvict: OnEvictCallback | undefined;
  private sweepTimer: ReturnType<typeof setInterval> | undefined;
  private tagIndex = new Map<string, Set<string>>(); // tag → keys
  private tagTimestamps = new Map<string, number>(); // tag → epoch ms of last invalidation
  totalBytes = 0;

  constructor(config?: CacheConfig, onEvict?: OnEvictCallback) {
    this.maxCounters = config?.maxCounters ?? CACHE_DEFAULT_MAX_COUNTERS;
    this.maxEntries = config?.maxEntries ?? CACHE_DEFAULT_MAX_ENTRIES;
    this.maxMemorySize = config?.maxMemorySize ?? CACHE_DEFAULT_MAX_MEMORY_SIZE;
    this.onEvict = onEvict;

    this.sweepTimer = setInterval(() => this.sweep(), CACHE_CLEANUP_INTERVAL);
    this.sweepTimer.unref();
  }

  get<T>(key: string): T | undefined {
    const entry = this.find(key);
    if (!entry) {
      this.misses++;
      return undefined;
    }
    if (entry.expiresAt !== undefined && entry.expiresAt < Date.now()) {
      this.removeEntry(key, entry);
      this.misses++;
      return undefined;
    }
    entry.lastAccessedAt = Date.now();
    this.hits++;
    return entry.value as T;
  }

  set(
    key: string,
    value: unknown,
    expiresAt?: number,
    tags?: string[],
    precomputedByteSize?: number
  ): void {
    const byteSize = precomputedByteSize ?? serializedByteLength(serialize(value));
    // Remove what is being overwritten (an entry or a counter) before making room
    this.delete(key);

    // Evict until we're under both limits
    while (this.overLimit(1, byteSize)) {
      if (!this.evictLru()) break; // nothing left to evict
    }

    this.entries.set(key, {
      byteSize,
      value,
      expiresAt,
      lastAccessedAt: Date.now(),
      tags,
    });
    this.entryBytes += byteSize;
    this.totalBytes += byteSize;
    if (tags) {
      this.addToTagIndex(key, tags);
    }
  }

  delete(key: string): boolean {
    const entry = this.find(key);
    if (!entry) return false;
    this.removeEntry(key, entry);
    return true;
  }

  incr(key: string, delta: number = 1, expiresAtIfNew?: number): number {
    if (!Number.isInteger(delta)) {
      throw new Error(`cache.incr: delta must be a finite integer, got ${delta}`);
    }

    const entry = this.find(key);
    const isExpired = entry?.expiresAt !== undefined && entry.expiresAt < Date.now();

    // Missing or expired → fresh counter with delta as the value
    if (!entry || isExpired) {
      if (entry) this.removeEntry(key, entry);
      this.applyIncr(key, delta, expiresAtIfNew);
      return delta;
    }

    // Existing live entry — must be an integer to increment
    if (typeof entry.value !== 'number') {
      throw new Error(
        `cache.incr: existing value at "${key}" is not a number (got ${typeof entry.value})`
      );
    }
    if (!Number.isInteger(entry.value)) {
      throw new Error(
        `cache.incr: existing value at "${key}" is not an integer (got ${entry.value})`
      );
    }

    const newValue = entry.value + delta;
    this.applyIncr(key, newValue, entry.expiresAt, entry.tags);
    return newValue;
  }

  /** Store the result of an increment (also used for IPC and restores — no broadcast triggered) */
  applyIncr(key: string, value: number, expiresAt?: number, tags?: string[]): void {
    const existing = this.counters.get(key);
    if (existing && existing.expiresAt === expiresAt) {
      // Same counter: overwritten in place below, so it keeps its age
      this.removeFromTagIndex(key, existing.tags);
      this.totalBytes -= existing.byteSize;
    } else {
      this.delete(key);
      this.makeRoomForCounter();
    }

    const byteSize = serializedByteLength(serialize(value));
    this.counters.set(key, { byteSize, value, expiresAt, lastAccessedAt: Date.now(), tags });
    this.totalBytes += byteSize;
    this.nextCounterExpiry = Math.min(this.nextCounterExpiry, expiresAt ?? Infinity);
    if (tags) this.addToTagIndex(key, tags);
  }

  /** Change the counter cap. Takes effect on the next new counter. */
  setMaxCounters(max: number): void {
    this.maxCounters = max;
  }

  clear(): void {
    this.counters.clear();
    this.entries.clear();
    this.tagIndex.clear();
    this.tagTimestamps.clear();
    this.entryBytes = 0;
    this.totalBytes = 0;
  }

  has(key: string): boolean {
    const entry = this.find(key);
    if (!entry) return false;
    if (entry.expiresAt !== undefined && entry.expiresAt < Date.now()) {
      this.removeEntry(key, entry);
      return false;
    }
    return true;
  }

  getEntryMeta(key: string): { expiresAt?: number; tags?: string[] } | undefined {
    const entry = this.find(key);
    if (!entry) return undefined;
    if (entry.expiresAt !== undefined && entry.expiresAt < Date.now()) return undefined;
    return { expiresAt: entry.expiresAt, tags: entry.tags };
  }

  stats(): CacheStats {
    const total = this.hits + this.misses;
    return {
      size: this.entries.size + this.counters.size,
      hits: this.hits,
      misses: this.misses,
      hitRate: total === 0 ? 0 : this.hits / total,
      totalBytes: this.totalBytes,
    };
  }

  /** Invalidate all entries with the given tag. Returns deleted keys. */
  invalidateTag(tag: string): string[] {
    this.tagTimestamps.set(tag, Date.now());

    const keys = this.tagIndex.get(tag);
    if (!keys || keys.size === 0) return [];

    const deleted: string[] = [];
    for (const key of keys) {
      if (this.delete(key)) {
        deleted.push(key);
      }
    }
    return deleted;
  }

  /** Returns the most recent invalidation timestamp across the given tags (0 if none). */
  getTagExpiration(tags: string[]): number {
    let max = 0;
    for (const tag of tags) {
      const ts = this.tagTimestamps.get(tag);
      if (ts !== undefined && ts > max) {
        max = ts;
      }
    }
    return max;
  }

  /** Set a tag invalidation timestamp without deleting entries (for IPC replay). */
  applyTagTimestamp(tag: string, timestamp: number): void {
    this.tagTimestamps.set(tag, timestamp);
  }

  async getAsync<T>(key: string): Promise<T | undefined> {
    return this.get<T>(key);
  }

  /** Apply a set from IPC — no broadcast triggered */
  applySet(key: string, value: unknown, expiresAt?: number, tags?: string[]): void {
    this.set(key, value, expiresAt, tags);
  }

  /** Apply a delete from IPC — no broadcast triggered */
  applyDelete(key: string): void {
    this.delete(key);
  }

  /** Apply a full snapshot from primary — replaces all entries and tag timestamps */
  applySnapshot(snapshot: CacheSnapshot): void {
    this.clear();
    const now = Date.now();
    for (const [key, serialized] of snapshot.entries) {
      // Skip expired entries
      if (serialized.expiresAt !== undefined && serialized.expiresAt < now) continue;
      const tags = serialized.tags;
      if (serialized.counter) {
        this.applyIncr(key, serialized.value as number, serialized.expiresAt, tags);
        continue;
      }
      const byteSize = serializedByteLength(serialize(serialized.value));
      this.entries.set(key, {
        byteSize,
        value: serialized.value,
        expiresAt: serialized.expiresAt,
        lastAccessedAt: now,
        tags,
      });
      this.entryBytes += byteSize;
      this.totalBytes += byteSize;
      if (tags) {
        this.addToTagIndex(key, tags);
      }
    }
    for (const [tag, ts] of snapshot.tagTimestamps) {
      this.tagTimestamps.set(tag, ts);
    }
  }

  /**
   * Export for snapshots and persistence. Counters come last: a client without a
   * separate counter store evicts the first entries when the snapshot exceeds its limit.
   */
  serialize(): CacheSnapshot {
    const now = Date.now();
    const entries: Array<[string, SerializedCacheEntry]> = [];
    for (const map of [this.entries, this.counters]) {
      for (const [key, entry] of map) {
        // Skip expired entries
        if (entry.expiresAt !== undefined && entry.expiresAt < now) continue;
        const serialized: SerializedCacheEntry = { value: entry.value, expiresAt: entry.expiresAt };
        if (entry.tags && entry.tags.length > 0) {
          serialized.tags = entry.tags;
        }
        if (map === this.counters) serialized.counter = true;
        entries.push([key, serialized]);
      }
    }
    return { entries, tagTimestamps: [...this.tagTimestamps] };
  }

  destroy(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    this.clear();
  }

  private find(key: string): CacheEntry | undefined {
    return this.entries.get(key) ?? this.counters.get(key);
  }

  /** Remove all expired entries */
  private sweep(): void {
    const now = Date.now();
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt !== undefined && entry.expiresAt < now) {
        this.onEvict?.(key, entry, 'expired');
        this.removeEntry(key, entry);
      }
    }
    this.removeExpiredCounters();
  }

  /** Remove expired counters. Cheap to call often: scans only once something can have expired. */
  private removeExpiredCounters(): void {
    const now = Date.now();
    if (now <= this.nextCounterExpiry) return;
    let next = Infinity;
    for (const [key, entry] of this.counters) {
      if (entry.expiresAt === undefined) continue;
      if (entry.expiresAt < now) {
        this.removeEntry(key, entry);
      } else {
        next = Math.min(next, entry.expiresAt);
      }
    }
    this.nextCounterExpiry = next;
  }

  /**
   * At the cap, drop expired counters first, then the oldest ones. Dropped
   * counters are not spilled to disk: incr() is synchronous and could not read them back.
   */
  private makeRoomForCounter(): void {
    if (this.counters.size < this.maxCounters) return;
    this.removeExpiredCounters();
    for (const [key, entry] of this.counters) {
      if (this.counters.size < this.maxCounters) return;
      this.removeEntry(key, entry);
    }
  }

  /** Check if adding pendingEntries + pendingBytes would exceed limits */
  private overLimit(pendingEntries: number, pendingBytes: number): boolean {
    if (this.entries.size + pendingEntries > this.maxEntries) return true;
    if (this.entryBytes + pendingBytes > this.maxMemorySize) return true;
    return false;
  }

  /** Evict the entry with the oldest lastAccessedAt. Returns false if nothing to evict. */
  private evictLru(): boolean {
    let oldestKey: string | undefined;
    let oldestTime = Infinity;
    for (const [key, entry] of this.entries) {
      if (entry.lastAccessedAt < oldestTime) {
        oldestTime = entry.lastAccessedAt;
        oldestKey = key;
      }
    }
    if (oldestKey === undefined) return false;
    const entry = this.entries.get(oldestKey);
    if (entry) {
      this.onEvict?.(oldestKey, entry, 'lru');
      this.removeEntry(oldestKey, entry);
    }
    return true;
  }

  /** Remove a key from the map it lives in and clean up its tag index entries */
  private removeEntry(key: string, entry: CacheEntry): void {
    this.removeFromTagIndex(key, entry.tags);
    this.totalBytes -= entry.byteSize;
    if (!this.counters.delete(key)) {
      this.entryBytes -= entry.byteSize;
      this.entries.delete(key);
    }
  }

  /** Add a key to the tag index for each of its tags */
  private addToTagIndex(key: string, tags: string[]): void {
    for (const tag of tags) {
      let keys = this.tagIndex.get(tag);
      if (!keys) {
        keys = new Set();
        this.tagIndex.set(tag, keys);
      }
      keys.add(key);
    }
  }

  /** Remove a key from the tag index */
  private removeFromTagIndex(key: string, tags?: string[]): void {
    if (!tags) return;
    for (const tag of tags) {
      const keys = this.tagIndex.get(tag);
      if (keys) {
        keys.delete(key);
        if (keys.size === 0) {
          this.tagIndex.delete(tag);
        }
      }
    }
  }
}
