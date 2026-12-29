import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  CacheConfig,
  CacheEntry,
  CacheSnapshot,
  CacheStats,
  ICacheStore,
  SerializedCacheEntry,
} from './types.js';
import { CACHE_CLEANUP_INTERVAL, CACHE_FLUSH_TIMEOUT } from './constants.js';
import { CacheStore } from './CacheStore.js';
import { deserialize, serialize, type Serialized } from './serialize.js';

/** Metadata stored in the disk index (no values — those are in individual files) */
interface DiskMeta {
  expiresAt?: number;
  file: string; // sha256.json
  tags?: string[];
  timestamp: number; // epoch ms when entry was written to disk
}

/** On-disk entry file format */
interface DiskEntry {
  expiresAt?: number;
  key: string;
  tags?: string[];
  timestamp: number; // epoch ms when entry was written to disk
  value: Serialized;
}

/** On-disk index format */
interface DiskIndex {
  entries: Record<string, DiskMeta>;
  tagTimestamps: Array<[string, number]>;
}

/** Entry files written at the same time during a flush */
const FLUSH_CONCURRENCY = 32;

/**
 * CacheStore with a disk layer for evicted entries.
 *
 * Counters never take part in the spill/promote cycle, because incr() is
 * synchronous. They stay in memory and are only written on shutdown, to one
 * file that the next start reads (synchronously, before the first incr) and removes.
 */
export class CacheFileStore implements ICacheStore {
  private cacheDir: string;
  private countersPath: string;
  private destroyed = false;
  private diskIndex = new Map<string, DiskMeta>();
  private diskSweepTimer: ReturnType<typeof setInterval> | undefined;
  private diskTagIndex = new Map<string, Set<string>>(); // tag → disk keys
  private entriesDir: string;
  private indexPath: string;
  private indexDirty = false;
  private loadIndexPromise: Promise<void> | undefined;
  private pendingSpills = new Set<Promise<void>>();
  private persistPromise: Promise<void> | undefined;
  private readOnly: boolean;
  private store: CacheStore;
  private tagTimestamps = new Map<string, number>(); // disk-only tag timestamps

  constructor(processName: string, config?: CacheConfig, options?: { readOnly?: boolean }) {
    this.readOnly = options?.readOnly ?? false;
    this.cacheDir = join(
      process.env.HOME ?? process.env.USERPROFILE ?? '.',
      '.orkify',
      'cache',
      processName
    );
    this.entriesDir = join(this.cacheDir, 'entries');
    this.indexPath = join(this.cacheDir, 'index.json');
    this.countersPath = join(this.cacheDir, 'counters.json');

    this.store = new CacheStore(
      config,
      this.readOnly
        ? undefined
        : (key, entry, reason) => {
            if (reason === 'lru') {
              // Spill evicted entry to disk (fire-and-forget)
              const spill = this.spill(key, entry).finally(() => this.pendingSpills.delete(spill));
              this.pendingSpills.add(spill);
            } else if (reason === 'expired') {
              // Clean expired entry from disk
              void this.deleteFromDisk(key);
            }
          }
    );

    if (!this.readOnly) {
      // Periodic disk sweep for expired entries
      this.diskSweepTimer = setInterval(() => void this.sweepDisk(), CACHE_CLEANUP_INTERVAL);
      this.diskSweepTimer.unref();

      this.restoreCounters();

      // Load disk index from any previous session (entries promoted lazily via getAsync).
      // Store the promise so getAsync can await it before checking the index.
      this.loadIndexPromise = this.loadIndex();
    }
  }

  // --- ICacheStore public API ---

  get<T>(key: string): T | undefined {
    return this.store.get<T>(key);
  }

  async getAsync<T>(key: string): Promise<T | undefined> {
    // Hot path: sync memory lookup
    const memValue = this.store.get<T>(key);
    if (memValue !== undefined) return memValue;

    // Ensure disk index is loaded from any previous session before checking it
    if (this.loadIndexPromise) {
      await this.loadIndexPromise;
      this.loadIndexPromise = undefined;
    }

    // Cold path: check disk index (populated in full mode, empty in readOnly mode)
    const meta = this.diskIndex.get(key);

    // In full mode, if not in index it's a true miss.
    // In readOnly mode, diskIndex is empty — always try file directly.
    if (!meta && !this.readOnly) return undefined;

    // Compute file path: from index if available, otherwise derive from key hash
    const fileName = meta?.file ?? createHash('sha256').update(key).digest('hex') + '.json';
    const filePath = join(this.entriesDir, fileName);

    try {
      const content = await readFile(filePath, 'utf-8');
      const disk: DiskEntry = JSON.parse(content);

      // Written while the file was being read — memory is newer than disk
      if (this.store.has(key)) return this.store.get<T>(key);

      // Check TTL expiration
      if (disk.expiresAt !== undefined && disk.expiresAt < Date.now()) {
        if (!this.readOnly) void this.deleteFromDisk(key);
        return undefined;
      }

      // Check tag timestamps — if any tag was invalidated after the entry was written, it's stale
      if (disk.tags && disk.tags.length > 0) {
        const tagExp = this.getTagExpiration(disk.tags);
        if (tagExp > disk.timestamp) {
          if (!this.readOnly) void this.deleteFromDisk(key);
          return undefined;
        }
      }

      // Deserialize the value
      const value = deserialize(disk.value) as T;

      // Promote to memory (may evict other entries to disk via callback in full mode;
      // in readOnly mode evictions just drop since there's no onEvict)
      this.store.set(key, value, disk.expiresAt, disk.tags);

      // In full mode, remove from disk index (it's now in memory)
      if (meta && !this.readOnly) {
        this.removeDiskMeta(key);
      }

      return value;
    } catch {
      // File read/parse failed — remove stale index entry in full mode
      if (meta && !this.readOnly) {
        this.removeDiskMeta(key);
      }
      return undefined;
    }
  }

  set(
    key: string,
    value: unknown,
    expiresAt?: number,
    tags?: string[],
    precomputedByteSize?: number
  ): void {
    // Remove from disk if it exists there (we're overwriting)
    if (this.diskIndex.has(key)) {
      void this.deleteFromDisk(key);
    }
    this.store.set(key, value, expiresAt, tags, precomputedByteSize);
  }

  delete(key: string): boolean {
    const memDeleted = this.store.delete(key);
    const diskHad = this.diskIndex.has(key);
    if (diskHad) {
      void this.deleteFromDisk(key);
    }
    return memDeleted || diskHad;
  }

  getEntryMeta(key: string): { expiresAt?: number; tags?: string[] } | undefined {
    return this.store.getEntryMeta(key);
  }

  incr(key: string, delta: number = 1, expiresAtIfNew?: number): number {
    // Counters are never on disk, but an evicted set() entry with the same key can
    // be. It cannot be read synchronously, so drop it and count from memory.
    if (this.diskIndex.has(key)) {
      void this.deleteFromDisk(key);
    }
    return this.store.incr(key, delta, expiresAtIfNew);
  }

  applyIncr(key: string, value: number, expiresAt?: number, tags?: string[]): void {
    if (this.diskIndex.has(key)) {
      void this.deleteFromDisk(key);
    }
    this.store.applyIncr(key, value, expiresAt, tags);
  }

  setMaxCounters(max: number): void {
    this.store.setMaxCounters(max);
  }

  clear(): void {
    this.store.clear();
    // Clear all disk entries
    const diskKeys = [...this.diskIndex.keys()];
    for (const key of diskKeys) {
      void this.deleteFromDisk(key);
    }
    this.diskIndex.clear();
    this.diskTagIndex.clear();
    this.tagTimestamps.clear();
    this.indexDirty = true;
    void this.persistIndex();
  }

  has(key: string): boolean {
    if (this.store.has(key)) return true;
    const meta = this.diskIndex.get(key);
    if (!meta) return false;
    if (meta.expiresAt !== undefined && meta.expiresAt < Date.now()) {
      if (!this.readOnly) void this.deleteFromDisk(key);
      return false;
    }
    return true;
  }

  stats(): CacheStats {
    const base = this.store.stats();
    return { ...base, diskSize: this.diskIndex.size };
  }

  invalidateTag(tag: string): string[] {
    // Invalidate in memory
    const deleted = this.store.invalidateTag(tag);

    // Record tag timestamp for disk entries
    this.tagTimestamps.set(tag, Date.now());

    // Delete disk entries with this tag
    const diskKeys = this.diskTagIndex.get(tag);
    if (diskKeys && diskKeys.size > 0) {
      for (const key of [...diskKeys]) {
        void this.deleteFromDisk(key);
      }
    }

    return deleted;
  }

  getTagExpiration(tags: string[]): number {
    // Check both in-memory store and disk-level tag timestamps
    const memExp = this.store.getTagExpiration(tags);
    let diskExp = 0;
    for (const tag of tags) {
      const ts = this.tagTimestamps.get(tag);
      if (ts !== undefined && ts > diskExp) {
        diskExp = ts;
      }
    }
    return Math.max(memExp, diskExp);
  }

  applyTagTimestamp(tag: string, timestamp: number): void {
    this.store.applyTagTimestamp(tag, timestamp);
    this.tagTimestamps.set(tag, timestamp);
  }

  applySet(key: string, value: unknown, expiresAt?: number, tags?: string[]): void {
    if (this.diskIndex.has(key)) {
      void this.deleteFromDisk(key);
    }
    this.store.applySet(key, value, expiresAt, tags);
  }

  applyDelete(key: string): void {
    this.store.applyDelete(key);
    if (this.diskIndex.has(key)) {
      void this.deleteFromDisk(key);
    }
  }

  applySnapshot(snapshot: CacheSnapshot): void {
    this.store.applySnapshot(snapshot);
    // Snapshot replaces everything — clear disk too
    for (const key of [...this.diskIndex.keys()]) {
      void this.deleteFromDisk(key);
    }
    this.diskIndex.clear();
    this.diskTagIndex.clear();
    // Merge tag timestamps from snapshot
    this.tagTimestamps.clear();
    for (const [tag, ts] of snapshot.tagTimestamps) {
      this.tagTimestamps.set(tag, ts);
    }
    this.indexDirty = true;
    void this.persistIndex();
  }

  serialize(): CacheSnapshot {
    return this.store.serialize();
  }

  destroy(): void {
    if (this.diskSweepTimer) {
      clearInterval(this.diskSweepTimer);
      this.diskSweepTimer = undefined;
    }
    this.destroyed = true;
    this.store.destroy();
    this.diskIndex.clear();
    this.diskTagIndex.clear();
    this.tagTimestamps.clear();
  }

  // --- File-backed specific methods ---

  /**
   * Write all in-memory entries to disk (called on graceful shutdown). Counters go
   * first, then the newest entries, then the index, once. Entries that do not make
   * it within `timeoutMs` are given up. No-op in readOnly mode.
   */
  async flush(timeoutMs = CACHE_FLUSH_TIMEOUT): Promise<void> {
    if (this.readOnly) return;
    const deadline = Date.now() + timeoutMs;
    const { entries, counters } = this.splitCounters();
    this.saveCounters(counters);

    if (entries.length > 0) {
      mkdirSync(this.entriesDir, { recursive: true });
      const queue = entries.reverse().values();
      let saved = 0;
      const work = async (): Promise<void> => {
        while (Date.now() < deadline) {
          const next = queue.next();
          if (next.done) return;
          const { filePath, content, meta } = this.toDisk(...next.value);
          try {
            await writeFile(filePath, content, 'utf-8');
            this.addDiskMeta(next.value[0], meta);
            saved++;
          } catch {
            // Disk write failed — the entry is reported as not saved
          }
        }
      };
      await Promise.all(Array.from({ length: FLUSH_CONCURRENCY }, work));
      this.warnUnsaved(entries.length - saved, entries.length);
    }

    // Entries evicted just before the flush belong in the index as well
    if (this.pendingSpills.size > 0) {
      const timeLimit = new Promise((resolve) => {
        setTimeout(resolve, Math.max(0, deadline - Date.now())).unref();
      });
      await Promise.race([Promise.all(this.pendingSpills), timeLimit]);
    }
    this.indexDirty = true;
    await this.persistIndex();
  }

  /** Like flush(), for places where async I/O is unavailable (process 'exit' handlers). */
  flushSync(timeoutMs = CACHE_FLUSH_TIMEOUT): void {
    if (this.readOnly) return;
    const deadline = Date.now() + timeoutMs;
    const { entries, counters } = this.splitCounters();
    this.saveCounters(counters);
    if (entries.length === 0) return;

    mkdirSync(this.entriesDir, { recursive: true });

    let saved = 0;
    for (const [key, entry] of entries.reverse()) {
      if (Date.now() >= deadline) break;
      const { filePath, content, meta } = this.toDisk(key, entry);
      try {
        writeFileSync(filePath, content, 'utf-8');
        this.addDiskMeta(key, meta);
        saved++;
      } catch {
        // Disk write failed — the entry is reported as not saved
      }
    }
    this.warnUnsaved(entries.length - saved, entries.length);

    writeFileSync(this.indexPath, this.serializeIndex(), 'utf-8');
  }

  /** Load disk index on startup (values are loaded lazily on access). No-op in readOnly mode. */
  async loadIndex(): Promise<void> {
    if (this.readOnly) return;
    if (!existsSync(this.indexPath)) return;

    try {
      const content = await readFile(this.indexPath, 'utf-8');
      const data: DiskIndex = JSON.parse(content);

      this.diskIndex.clear();
      this.diskTagIndex.clear();

      const now = Date.now();
      for (const [key, meta] of Object.entries(data.entries)) {
        // Skip expired entries
        if (meta.expiresAt !== undefined && meta.expiresAt < now) continue;
        // Ensure timestamp exists (older indexes may lack it)
        if (!meta.timestamp) meta.timestamp = now;
        this.addDiskMeta(key, meta);
      }

      // Restore tag timestamps
      if (data.tagTimestamps) {
        for (const [tag, ts] of data.tagTimestamps) {
          this.tagTimestamps.set(tag, ts);
          this.store.applyTagTimestamp(tag, ts);
        }
      }
    } catch {
      // Corrupted index — start fresh
      this.diskIndex.clear();
      this.diskTagIndex.clear();
    }
  }

  // --- Private helpers ---

  private splitCounters(): Record<'counters' | 'entries', CacheSnapshot['entries']> {
    const all = this.store.serialize().entries;
    return {
      counters: all.filter(([, entry]) => entry.counter),
      entries: all.filter(([, entry]) => !entry.counter),
    };
  }

  /** Synchronous because it also runs in process 'exit' handlers. */
  private saveCounters(counters: CacheSnapshot['entries']): void {
    if (counters.length === 0) return;
    try {
      mkdirSync(this.cacheDir, { recursive: true });
      const tmpPath = this.countersPath + '.tmp';
      writeFileSync(tmpPath, JSON.stringify(counters), 'utf-8');
      renameSync(tmpPath, this.countersPath);
    } catch {
      // Disk write failed — counters start over, the other entries are still flushed
    }
  }

  /** Load the counters of the previous session. The file is removed so it can never be read twice. */
  private restoreCounters(): void {
    if (!existsSync(this.countersPath)) return;
    try {
      const counters = JSON.parse(readFileSync(this.countersPath, 'utf-8')) as Array<
        [string, SerializedCacheEntry]
      >;
      this.store.applySnapshot({ entries: counters, tagTimestamps: [] });
    } catch {
      // Corrupted file — start fresh
    }
    rmSync(this.countersPath, { force: true });
  }

  private warnUnsaved(unsaved: number, total: number): void {
    if (unsaved === 0) return;
    console.warn(
      `[orkify:cache] ${unsaved} of ${total} cache entries were not saved to disk ` +
        `(time limit reached or write failed)`
    );
  }

  private toDisk(
    key: string,
    entry: SerializedCacheEntry
  ): { content: string; filePath: string; meta: DiskMeta } {
    const { expiresAt, tags } = entry;
    const file = createHash('sha256').update(key).digest('hex') + '.json';
    const timestamp = Date.now();
    const disk: DiskEntry = { key, value: serialize(entry.value), expiresAt, tags, timestamp };
    const meta: DiskMeta = { file, expiresAt, timestamp };
    if (tags && tags.length > 0) meta.tags = tags;
    return { content: JSON.stringify(disk), filePath: join(this.entriesDir, file), meta };
  }

  private addDiskMeta(key: string, meta: DiskMeta): void {
    this.diskIndex.set(key, meta);
    for (const tag of meta.tags ?? []) {
      let keys = this.diskTagIndex.get(tag);
      if (!keys) {
        keys = new Set();
        this.diskTagIndex.set(tag, keys);
      }
      keys.add(key);
    }
  }

  private serializeIndex(): string {
    const data: DiskIndex = {
      entries: Object.fromEntries(this.diskIndex),
      tagTimestamps: [...this.tagTimestamps],
    };
    return JSON.stringify(data);
  }

  /** Move an evicted entry to disk. */
  private async spill(key: string, entry: CacheEntry): Promise<void> {
    try {
      await mkdir(this.entriesDir, { recursive: true });
      const { filePath, content, meta } = this.toDisk(key, entry);

      // Atomic write
      const tmpPath = filePath + '.tmp';
      await writeFile(tmpPath, content, 'utf-8');
      await rename(tmpPath, filePath);

      this.addDiskMeta(key, meta);
      this.indexDirty = true;
      void this.persistIndex();
    } catch {
      // Disk write failed — the evicted entry is lost
    }
  }

  private async deleteFromDisk(key: string): Promise<void> {
    const meta = this.diskIndex.get(key);
    if (!meta) return;

    this.removeDiskMeta(key);

    try {
      const filePath = join(this.entriesDir, meta.file);
      if (existsSync(filePath)) {
        await unlink(filePath);
      }
    } catch {
      // File already gone or inaccessible — ok
    }

    this.indexDirty = true;
    void this.persistIndex();
  }

  private removeDiskMeta(key: string): void {
    const meta = this.diskIndex.get(key);
    if (!meta) return;

    // Remove from disk tag index
    if (meta.tags) {
      for (const tag of meta.tags) {
        const keys = this.diskTagIndex.get(tag);
        if (keys) {
          keys.delete(key);
          if (keys.size === 0) {
            this.diskTagIndex.delete(tag);
          }
        }
      }
    }

    this.diskIndex.delete(key);
    this.indexDirty = true;
  }

  private async sweepDisk(): Promise<void> {
    const now = Date.now();
    for (const [key, meta] of [...this.diskIndex]) {
      if (meta.expiresAt !== undefined && meta.expiresAt < now) {
        await this.deleteFromDisk(key);
      }
    }
  }

  /**
   * Write the index if it changed. Only one write runs at a time: changes made
   * meanwhile, however many, are covered by a single further write.
   */
  private persistIndex(): Promise<void> {
    if (this.readOnly || (!this.indexDirty && !this.persistPromise)) return Promise.resolve();
    this.persistPromise ??= this.writeIndex();
    return this.persistPromise;
  }

  private async writeIndex(): Promise<void> {
    try {
      await mkdir(this.cacheDir, { recursive: true });
      // A destroyed store has an empty index, which must not replace the saved one
      while (this.indexDirty && !this.destroyed) {
        this.indexDirty = false;
        const tmpPath = this.indexPath + '.tmp';
        await writeFile(tmpPath, this.serializeIndex(), 'utf-8');
        await rename(tmpPath, this.indexPath);
      }
    } catch {
      // Index write failed — will retry on next change
      this.indexDirty = true;
    } finally {
      this.persistPromise = undefined;
    }
  }
}
