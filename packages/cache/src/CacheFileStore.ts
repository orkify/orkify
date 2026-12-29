import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  CacheConfig,
  CacheEntry,
  CacheSnapshot,
  CacheStats,
  ICacheStore,
  SerializedCacheEntry,
} from './types.js';
import {
  CACHE_CLEANUP_INTERVAL,
  CACHE_DEFAULT_MAX_DISK_ENTRIES,
  CACHE_DEFAULT_MAX_DISK_SIZE,
  CACHE_DEFAULT_MAX_ENTRIES,
  CACHE_DEFAULT_MAX_MEMORY_SIZE,
  CACHE_FLUSH_TIMEOUT,
} from './constants.js';
import { CacheStore } from './CacheStore.js';
import { CACHE_DIR_MODE, CACHE_FILE_MODE, cacheFileName } from './paths.js';
import { deserialize, serialize, type Serialized } from './serialize.js';

/** Metadata stored in the disk index (no values — those are in individual files) */
interface DiskMeta {
  expiresAt?: number;
  file: string; // sha256.json
  order?: number; // the entry with the lowest value is evicted first. Missing in older indexes.
  size?: number; // bytes of the entry file. Missing in older indexes.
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

/** An entry on its way to disk */
interface PreparedEntry {
  content: string;
  filePath: string;
  meta: DiskMeta & { size: number };
}

/** Entry files written at the same time during a flush */
const FLUSH_CONCURRENCY = 32;

/** Names this store gives to entry files. Nothing else in the directory is ever read or removed. */
const ENTRY_FILE_RE = /^[0-9a-f]{64}\.json$/;
const ENTRY_OR_TMP_FILE_RE = /^[0-9a-f]{64}\.json(?:\.tmp)?$/;

/** An entry file that no index mentions is left over from a crash once it is this old. */
const LEFTOVER_AGE = 60_000;

/** At the disk limit, look for expired entries at most this often: it is a full scan. */
const EXPIRED_SCAN_INTERVAL = 1000;

/** Time between two index writes, as a multiple of the time it takes to build the index. */
const INDEX_WRITE_SPACING = 20;

const OWNER_ONLY = { encoding: 'utf-8', mode: CACHE_FILE_MODE } as const;

/** Limits arrive over IPC from whatever version the app uses: ignore anything but a number. */
function limitOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && value >= 0 ? value : fallback;
}

/** False if another user owns the directory, and so decides what is in its files. */
function isOwnDirectory(dir: string): boolean {
  if (!process.getuid) return true; // Windows
  try {
    return statSync(dir).uid === process.getuid();
  } catch {
    return true; // does not exist yet
  }
}

/**
 * CacheStore with a disk layer for evicted entries, bounded by maxDiskSize and
 * maxDiskEntries. At the limit, expired entries go first, then the oldest.
 *
 * `diskIndex` always describes the intended state and changes synchronously. The
 * matching file operations run afterwards, in order for each file (see enqueue).
 * It is kept in eviction order: the first entry is the oldest.
 *
 * Counters never take part in the spill/promote cycle, because incr() is
 * synchronous. They stay in memory and are only written on shutdown, to one
 * file that the next start reads (synchronously, before the first incr) and removes.
 */
export class CacheFileStore implements ICacheStore {
  private cacheDir: string;
  private countersPath: string;
  private destroyed = false;
  /** The cache directory belongs to another user: neither read nor write it. */
  private diskBlocked: boolean;
  private diskBytes = 0; // size of all files in `diskIndex`
  private diskIndex = new Map<string, DiskMeta>();
  private diskSweepTimer: ReturnType<typeof setInterval> | undefined;
  private diskTagIndex = new Map<string, Set<string>>(); // tag → disk keys
  private entriesDir: string;
  private fileOps = new Map<string, Promise<void>>(); // entry file → its last queued operation
  private indexPath: string;
  private indexDirty = false;
  private indexTimer: ReturnType<typeof setTimeout> | undefined;
  private loadIndexPromise: Promise<void> | undefined;
  private maxDiskEntries: number;
  private maxDiskSize: number;
  private nextExpiredScan = 0;
  private nextIndexWrite = 0;
  private persistPromise: Promise<void> | undefined;
  private readOnly: boolean;
  private store: CacheStore;
  private tagTimestamps = new Map<string, number>(); // disk-only tag timestamps

  constructor(processName: string, config?: CacheConfig, options?: { readOnly?: boolean }) {
    this.maxDiskSize = limitOr(
      config?.maxDiskSize,
      Math.max(
        CACHE_DEFAULT_MAX_DISK_SIZE,
        8 * limitOr(config?.maxMemorySize, CACHE_DEFAULT_MAX_MEMORY_SIZE)
      )
    );
    this.maxDiskEntries = limitOr(
      config?.maxDiskEntries,
      Math.max(
        CACHE_DEFAULT_MAX_DISK_ENTRIES,
        5 * limitOr(config?.maxEntries, CACHE_DEFAULT_MAX_ENTRIES)
      )
    );
    this.cacheDir = join(
      process.env.HOME ?? process.env.USERPROFILE ?? '.',
      '.orkify',
      'cache',
      cacheFileName(processName)
    );
    this.entriesDir = join(this.cacheDir, 'entries');
    this.indexPath = join(this.cacheDir, 'index.json');
    this.countersPath = join(this.cacheDir, 'counters.json');

    this.diskBlocked = !isOwnDirectory(this.cacheDir);
    this.readOnly = this.diskBlocked || (options?.readOnly ?? false);
    if (this.diskBlocked && !options?.readOnly) {
      console.warn(
        `[orkify:cache] ${this.cacheDir} belongs to another user — using the memory cache only`
      );
    }

    this.store = new CacheStore(
      config,
      this.readOnly
        ? undefined
        : (key, entry, reason) => {
            if (reason === 'lru') {
              // Spill evicted entry to disk (fire-and-forget)
              void this.spill(key, entry);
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

      this.restrictAccess();
      this.restoreCounters();

      // Load disk index from any previous session (entries promoted lazily via getAsync).
      void this.loadIndex();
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
    if (this.diskBlocked) return undefined;

    // Ensure disk index is loaded from any previous session before checking it
    await this.loadIndexPromise;

    // Cold path: check disk index (populated in full mode, empty in readOnly mode)
    const meta = this.diskIndex.get(key);

    // In full mode, if not in index it's a true miss.
    // In readOnly mode, diskIndex is empty — always try file directly.
    if (!meta && !this.readOnly) return undefined;

    // Compute file path: from index if available, otherwise derive from key hash
    const fileName = meta?.file ?? createHash('sha256').update(key).digest('hex') + '.json';
    const filePath = join(this.entriesDir, fileName);

    try {
      await this.fileOps.get(fileName); // the file may still be on its way to disk
      const content = await readFile(filePath, 'utf-8');
      const disk: DiskEntry = JSON.parse(content);

      // Written while the file was being read — memory is newer than disk
      if (this.store.has(key)) return this.store.get<T>(key);
      // Deleted or replaced while the file was being read
      if (meta && this.diskIndex.get(key) !== meta) return undefined;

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

      // In full mode, remove from disk (it moves to memory). A file outside the
      // index would not count towards the disk limit.
      if (meta) void this.deleteFromDisk(key);

      // Promote to memory (may evict other entries to disk via callback in full mode;
      // in readOnly mode evictions just drop since there's no onEvict)
      this.store.set(key, value, disk.expiresAt, disk.tags);

      return value;
    } catch {
      // File read/parse failed — remove stale entry in full mode
      if (meta && this.diskIndex.get(key) === meta) void this.deleteFromDisk(key);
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
    void this.dropFromDisk([...this.diskIndex.keys()]);
    this.tagTimestamps.clear();
    this.indexDirty = true;
    this.persistIndex();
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
    if (diskKeys) void this.dropFromDisk([...diskKeys]);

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
    void this.dropFromDisk([...this.diskIndex.keys()]);
    // Merge tag timestamps from snapshot
    this.tagTimestamps.clear();
    for (const [tag, ts] of snapshot.tagTimestamps) {
      this.tagTimestamps.set(tag, ts);
    }
    this.indexDirty = true;
    this.persistIndex();
  }

  serialize(): CacheSnapshot {
    return this.store.serialize();
  }

  destroy(): void {
    if (this.diskSweepTimer) {
      clearInterval(this.diskSweepTimer);
      this.diskSweepTimer = undefined;
    }
    clearTimeout(this.indexTimer);
    this.destroyed = true;
    this.store.destroy();
    this.diskIndex.clear();
    this.diskTagIndex.clear();
    this.diskBytes = 0;
    this.tagTimestamps.clear();
  }

  // --- File-backed specific methods ---

  /** Change the disk limits of a running store. Unset limits stay as they are. */
  setDiskLimits(config: Pick<CacheConfig, 'maxDiskEntries' | 'maxDiskSize'>): void {
    this.maxDiskSize = limitOr(config.maxDiskSize, this.maxDiskSize);
    this.maxDiskEntries = limitOr(config.maxDiskEntries, this.maxDiskEntries);
    if (!this.readOnly) void this.dropFromDisk(this.keysOverDiskLimit());
  }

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
      mkdirSync(this.entriesDir, { recursive: true, mode: CACHE_DIR_MODE });
      const queue = this.prepareFlush(entries);
      let saved = 0;
      const work = async (): Promise<void> => {
        while (Date.now() < deadline) {
          const next = queue.next();
          if (next.done) return;
          const [key, prepared] = next.value;
          if (!prepared) continue;
          this.addDiskMeta(key, prepared.meta);
          void this.dropFromDisk(this.keysOverDiskLimit());
          // Not atomic: a rename per entry can take longer than the write (Windows), and
          // the time is limited. Until the file is complete, reading it is a miss.
          const write = () => writeFile(prepared.filePath, prepared.content, OWNER_ONLY);
          if (await this.writeEntry(key, prepared.meta, write)) saved++;
        }
      };
      await Promise.all(Array.from({ length: FLUSH_CONCURRENCY }, work));
      this.warnUnsaved(entries.length - saved, entries.length);
    }

    // Entries evicted just before the flush have to be on disk as well
    if (this.fileOps.size > 0) {
      const timeLimit = new Promise((resolve) => {
        setTimeout(resolve, Math.max(0, deadline - Date.now())).unref();
      });
      await Promise.race([Promise.all(this.fileOps.values()), timeLimit]);
    }
    await this.persistPromise; // may have started before the last changes
    await this.saveIndex();
  }

  /** Like flush(), for places where async I/O is unavailable (process 'exit' handlers). */
  flushSync(timeoutMs = CACHE_FLUSH_TIMEOUT): void {
    if (this.readOnly) return;
    const deadline = Date.now() + timeoutMs;
    const { entries, counters } = this.splitCounters();
    this.saveCounters(counters);
    if (entries.length === 0) return;

    mkdirSync(this.entriesDir, { recursive: true, mode: CACHE_DIR_MODE });

    const queue = this.prepareFlush(entries);
    let saved = 0;
    while (Date.now() < deadline) {
      const next = queue.next();
      if (next.done) break;
      const [key, prepared] = next.value;
      if (!prepared) continue;
      const { filePath, content, meta } = prepared;
      try {
        writeFileSync(filePath, content, OWNER_ONLY);
        this.addDiskMeta(key, meta);
        saved++;
      } catch {
        // Disk write failed — the entry is reported as not saved
        continue;
      }
      for (const oldKey of this.keysOverDiskLimit()) {
        const file = this.removeDiskMeta(oldKey);
        if (file) rmSync(join(this.entriesDir, file), { force: true });
      }
    }
    this.warnUnsaved(entries.length - saved, entries.length);

    writeFileSync(this.indexPath, this.serializeIndex(), OWNER_ONLY);
  }

  /** Load disk index on startup (values are loaded lazily on access). No-op in readOnly mode. */
  loadIndex(): Promise<void> {
    if (this.readOnly) return Promise.resolve();
    this.loadIndexPromise ??= this.readIndex();
    return this.loadIndexPromise;
  }

  // --- Private helpers ---

  private async readIndex(): Promise<void> {
    const startedAt = Date.now();
    let index: DiskIndex = { entries: {}, tagTimestamps: [] };
    if (existsSync(this.indexPath)) {
      try {
        index = JSON.parse(await readFile(this.indexPath, 'utf-8'));
      } catch {
        // Corrupted index — start fresh
      }
    }
    const files = new Set(await readdir(this.entriesDir).catch(() => []));
    const indexed = Object.entries(index.entries ?? {}).filter(
      ([, meta]) => ENTRY_FILE_RE.test(meta.file) && files.has(meta.file)
    );
    await this.addMissingSizes(indexed);
    if (this.destroyed) return;

    const now = Date.now();
    const loaded = indexed.filter(
      ([key, meta]) =>
        meta.size !== undefined &&
        (meta.expiresAt === undefined || meta.expiresAt >= now) &&
        // Written since the start: that is newer than what the last session left
        !this.diskIndex.has(key) &&
        !this.store.has(key)
    );
    for (const [, meta] of loaded) {
      // Ensure timestamp exists (older indexes may lack it)
      meta.timestamp ||= now;
      meta.order ??= meta.timestamp;
    }
    loaded.sort(([, a], [, b]) => (a.order ?? 0) - (b.order ?? 0));

    // Entries evicted since the start stay last, because they are the newest
    for (const [key, meta] of [...loaded, ...this.diskIndex]) this.addDiskMeta(key, meta);

    for (const [tag, timestamp] of index.tagTimestamps ?? []) {
      this.applyTagTimestamp(tag, Math.max(timestamp, this.getTagExpiration([tag])));
    }

    void this.dropFromDisk(this.keysOverDiskLimit());
    void this.removeLeftovers(files, new Set(indexed.map(([, meta]) => meta.file)), startedAt);
  }

  /** Older versions do not store the file size. */
  private async addMissingSizes(indexed: Array<[string, DiskMeta]>): Promise<void> {
    const queue = indexed.filter(([, meta]) => typeof meta.size !== 'number').values();
    const work = async (): Promise<void> => {
      for (const [, meta] of queue) {
        const info = await stat(join(this.entriesDir, meta.file)).catch(() => undefined);
        meta.size = info?.size;
      }
    };
    await Promise.all(Array.from({ length: FLUSH_CONCURRENCY }, work));
  }

  /**
   * Remove entry files that the index does not mention (any more): expired ones,
   * and those of a session that ended before it wrote its index.
   */
  private async removeLeftovers(
    files: Set<string>,
    indexed: Set<string>,
    startedAt: number
  ): Promise<void> {
    for (const { file } of this.diskIndex.values()) files.delete(file);
    for (const file of files) {
      if (!ENTRY_OR_TMP_FILE_RE.test(file)) continue;
      const newestAllowed = indexed.has(file) ? startedAt : startedAt - LEFTOVER_AGE;
      const path = join(this.entriesDir, file);
      // The key may be written again meanwhile, so check the file when it is its turn
      await this.enqueue(file.replace(/\.tmp$/, ''), async () => {
        try {
          if ((await stat(path)).mtimeMs < newestAllowed) await unlink(path);
        } catch {
          // File already gone or inaccessible — ok
        }
      });
    }
  }

  /** The cache may hold user data. Directories created by older versions are readable by everyone. */
  private restrictAccess(): void {
    for (const dir of [this.cacheDir, this.entriesDir]) {
      try {
        if (existsSync(dir)) chmodSync(dir, CACHE_DIR_MODE);
      } catch {
        // Not supported by the file system — ok
      }
    }
  }

  /**
   * Run file operations on one entry file one after another. Without this, the
   * removal of an old entry could hit the new file of the same key.
   * `operation` must not reject.
   */
  private enqueue(file: string, operation: () => Promise<void>): Promise<void> {
    const previous = this.fileOps.get(file);
    const current = (previous ? previous.then(operation) : operation()).finally(() => {
      if (this.fileOps.get(file) === current) this.fileOps.delete(file);
    });
    this.fileOps.set(file, current);
    return current;
  }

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
      mkdirSync(this.cacheDir, { recursive: true, mode: CACHE_DIR_MODE });
      const tmpPath = this.countersPath + '.tmp';
      writeFileSync(tmpPath, JSON.stringify(counters), OWNER_ONLY);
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
        `(time limit or disk limit reached, or write failed)`
    );
  }

  private toDisk(key: string, entry: SerializedCacheEntry): PreparedEntry {
    const { expiresAt, tags } = entry;
    const file = createHash('sha256').update(key).digest('hex') + '.json';
    const timestamp = Date.now();
    const disk: DiskEntry = { key, value: serialize(entry.value), expiresAt, tags, timestamp };
    const content = JSON.stringify(disk);
    const size = Buffer.byteLength(content);
    const meta: PreparedEntry['meta'] = { file, expiresAt, order: timestamp, size, timestamp };
    if (tags && tags.length > 0) meta.tags = tags;
    return { content, filePath: join(this.entriesDir, file), meta };
  }

  /**
   * The entries to flush, newest first, as long as they fit within the disk limits.
   * Yields a key without data for each entry that does not.
   */
  private *prepareFlush(
    entries: CacheSnapshot['entries']
  ): Generator<[string, PreparedEntry | undefined], undefined> {
    const now = Date.now();
    let bytes = 0;
    let count = 0;
    let age = 0;
    for (const [key, entry] of entries.reverse()) {
      const prepared = count < this.maxDiskEntries ? this.toDisk(key, entry) : undefined;
      if (!prepared || bytes + prepared.meta.size > this.maxDiskSize) {
        yield [key, undefined];
        continue;
      }
      bytes += prepared.meta.size;
      count++;
      prepared.meta.order = now - age++; // the newest is written first, but evicted last
      yield [key, prepared];
    }
  }

  private addDiskMeta(key: string, meta: DiskMeta): void {
    this.removeDiskMeta(key);
    this.diskIndex.set(key, meta);
    this.diskBytes += meta.size ?? 0;
    this.indexDirty = true;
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
    let prepared: PreparedEntry;
    try {
      prepared = this.toDisk(key, entry);
    } catch {
      return; // not serializable — the evicted entry is lost
    }
    // Would push out everything else and still not fit
    if (prepared.meta.size > this.maxDiskSize || this.maxDiskEntries < 1) return;

    this.addDiskMeta(key, prepared.meta);
    void this.dropFromDisk(this.keysOverDiskLimit());
    await this.writeEntry(key, prepared.meta, () =>
      this.writeAtomic(prepared.filePath, prepared.content)
    );
    this.persistIndex();
  }

  /** Write the file of an entry that is already in the index. False if it could not be saved. */
  private async writeEntry(
    key: string,
    meta: DiskMeta,
    write: () => Promise<void>
  ): Promise<boolean> {
    let saved = false;
    await this.enqueue(meta.file, async () => {
      if (this.diskIndex.get(key) !== meta) return; // removed or replaced meanwhile
      try {
        await write();
        saved = true;
      } catch {
        // Disk write failed — the entry is lost
        if (this.diskIndex.get(key) === meta) this.removeDiskMeta(key);
      }
    });
    return saved;
  }

  private async writeAtomic(filePath: string, content: string): Promise<void> {
    const tmpPath = filePath + '.tmp';
    try {
      await writeFile(tmpPath, content, OWNER_ONLY);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      await mkdir(this.entriesDir, { recursive: true, mode: CACHE_DIR_MODE });
      await writeFile(tmpPath, content, OWNER_ONLY);
    }
    await rename(tmpPath, filePath);
  }

  private deleteFromDisk(key: string): Promise<void> {
    return this.dropFromDisk([key]);
  }

  /** Remove entries from the index right away, then their files. */
  private async dropFromDisk(keys: string[]): Promise<void> {
    const files = keys.map((key) => this.removeDiskMeta(key)).filter((file) => file !== undefined);
    if (files.length === 0) return;
    await Promise.all(
      files.map((file) =>
        this.enqueue(file, async () => {
          try {
            await unlink(join(this.entriesDir, file));
          } catch {
            // File already gone or inaccessible — ok
          }
        })
      )
    );
    this.persistIndex();
  }

  /** Remove a key from the index. Returns the name of its file. */
  private removeDiskMeta(key: string): string | undefined {
    const meta = this.diskIndex.get(key);
    if (!meta) return undefined;

    // Remove from disk tag index
    for (const tag of meta.tags ?? []) {
      const keys = this.diskTagIndex.get(tag);
      keys?.delete(key);
      if (keys?.size === 0) this.diskTagIndex.delete(tag);
    }

    this.diskIndex.delete(key);
    this.diskBytes -= meta.size ?? 0;
    this.indexDirty = true;
    return meta.file;
  }

  /** What has to go to get within the disk limits: expired entries, then the oldest ones. */
  private keysOverDiskLimit(): string[] {
    let bytes = this.diskBytes;
    let count = this.diskIndex.size;
    const isOver = (): boolean => bytes > this.maxDiskSize || count > this.maxDiskEntries;
    if (!isOver()) return [];

    const drop = new Set<string>();
    if (Date.now() >= this.nextExpiredScan) {
      this.nextExpiredScan = Date.now() + EXPIRED_SCAN_INTERVAL;
      for (const key of this.expiredDiskKeys()) {
        drop.add(key);
        bytes -= this.diskIndex.get(key)?.size ?? 0;
        count--;
      }
    }
    for (const [key, meta] of this.diskIndex) {
      if (!isOver()) break;
      if (drop.has(key)) continue;
      drop.add(key);
      bytes -= meta.size ?? 0;
      count--;
    }
    return [...drop];
  }

  private expiredDiskKeys(): string[] {
    const now = Date.now();
    return [...this.diskIndex]
      .filter(([, meta]) => meta.expiresAt !== undefined && meta.expiresAt < now)
      .map(([key]) => key);
  }

  private async sweepDisk(): Promise<void> {
    await this.dropFromDisk(this.expiredDiskKeys());
  }

  /**
   * Write the index soon, if it changed. The file holds all entries, so for a large
   * index the writes are spaced out to take at most a small share of the time.
   */
  private persistIndex(): void {
    if (this.readOnly || this.destroyed || !this.indexDirty) return;
    if (this.persistPromise || this.indexTimer) return; // both look for changes at the end
    const wait = this.nextIndexWrite - performance.now();
    if (wait <= 0) {
      void this.saveIndex();
      return;
    }
    this.indexTimer = setTimeout(() => {
      this.indexTimer = undefined;
      this.persistIndex();
    }, wait);
    this.indexTimer.unref();
  }

  /** Write the index now. Only one write runs at a time. */
  private saveIndex(): Promise<void> {
    this.persistPromise ??= this.writeIndex().then((written) => {
      this.persistPromise = undefined;
      if (written) this.persistIndex(); // covers all changes made meanwhile
    });
    return this.persistPromise;
  }

  private async writeIndex(): Promise<boolean> {
    try {
      await mkdir(this.cacheDir, { recursive: true, mode: CACHE_DIR_MODE });
      // A destroyed store has an empty index, which must not replace the saved one
      if (this.destroyed) return false;
      this.indexDirty = false;
      const startedAt = performance.now();
      const content = this.serializeIndex();
      const cost = performance.now() - startedAt;
      if (cost > 1) this.nextIndexWrite = startedAt + cost * INDEX_WRITE_SPACING;
      const tmpPath = this.indexPath + '.tmp';
      await writeFile(tmpPath, content, OWNER_ONLY);
      await rename(tmpPath, this.indexPath);
      return true;
    } catch {
      // Index write failed — will retry on next change
      this.indexDirty = true;
      return false;
    }
  }
}
