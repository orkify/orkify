import type { Worker } from 'node:cluster';
import type { CacheConfig, CacheWorkerMessage, ICacheStore } from './types.js';
import { CacheFileStore } from './CacheFileStore.js';
import { CachePersistence } from './CachePersistence.js';
import { CacheStore } from './CacheStore.js';
import { IncrDedupCache } from './IncrDedupCache.js';

interface WorkerState {
  worker: Worker;
}

export class CachePrimary {
  private fileBacked: boolean;
  private incrDedup = new IncrDedupCache();
  private persistence: CachePersistence;
  private processName: string;
  private store: ICacheStore;

  constructor(processName: string, config?: CacheConfig) {
    this.processName = processName;
    this.fileBacked = config?.fileBacked === true;
    this.store = this.fileBacked ? new CacheFileStore(processName, config) : new CacheStore(config);
    this.persistence = new CachePersistence(processName);
  }

  handleMessage(
    _worker: Worker,
    msg: CacheWorkerMessage,
    allWorkers: Map<number, WorkerState>
  ): void {
    switch (msg.type) {
      case 'cache:set': {
        const expiresAt = msg.ttl ? Date.now() + msg.ttl * 1000 : undefined;
        this.store.set(msg.key, msg.value, expiresAt, msg.tags);
        // Broadcast to ALL workers (including sender) for consistency
        for (const [, state] of allWorkers) {
          if (state.worker.isConnected()) {
            state.worker.send({
              __orkify: true,
              type: 'cache:set',
              key: msg.key,
              value: msg.value,
              expiresAt,
              tags: msg.tags,
            });
          }
        }
        break;
      }
      case 'cache:delete': {
        this.store.delete(msg.key);
        for (const [, state] of allWorkers) {
          if (state.worker.isConnected()) {
            state.worker.send({
              __orkify: true,
              type: 'cache:delete',
              key: msg.key,
            });
          }
        }
        break;
      }
      case 'cache:clear': {
        this.store.clear();
        for (const [, state] of allWorkers) {
          if (state.worker.isConnected()) {
            state.worker.send({ __orkify: true, type: 'cache:clear' });
          }
        }
        break;
      }
      case 'cache:invalidate-tag': {
        this.store.invalidateTag(msg.tag);
        const tagTimestamp = this.store.getTagExpiration([msg.tag]);
        for (const [, state] of allWorkers) {
          if (state.worker.isConnected()) {
            state.worker.send({
              __orkify: true,
              type: 'cache:invalidate-tag',
              tag: msg.tag,
              tagTimestamp,
            });
          }
        }
        break;
      }
      case 'cache:update-tag-timestamp': {
        this.store.applyTagTimestamp(msg.tag, msg.tagTimestamp);
        for (const [, state] of allWorkers) {
          if (state.worker.isConnected()) {
            state.worker.send({
              __orkify: true,
              type: 'cache:update-tag-timestamp',
              tag: msg.tag,
              tagTimestamp: msg.tagTimestamp,
            });
          }
        }
        break;
      }
      case 'cache:configure': {
        this.applyConfig(msg.config, allWorkers);
        break;
      }
      case 'cache:incr': {
        // Idempotency check: if we've seen this idempotencyKey before, replay the
        // cached result to the originator only. Other workers got the original
        // broadcast and don't need a second copy.
        const cached = this.incrDedup.get(msg.idempotencyKey);
        if (cached) {
          if (_worker.isConnected()) {
            _worker.send({
              __orkify: true,
              type: 'cache:incr-result',
              key: msg.key,
              value: cached.value,
              expiresAt: cached.expiresAt,
              tags: cached.tags,
              error: cached.error,
              originatorPid: msg.originatorPid,
              requestId: msg.requestId,
              idempotencyKey: msg.idempotencyKey,
            });
          }
          break;
        }

        const expiresAtIfNew = msg.ttlIfNew ? Date.now() + msg.ttlIfNew * 1000 : undefined;
        let value: number;
        try {
          value = this.store.incr(msg.key, msg.delta, expiresAtIfNew);
        } catch (err) {
          // Reply only to the originator — non-originating workers can't act on
          // an error they didn't request, and broadcasting it is just noise.
          const errorMsg = err instanceof Error ? err.message : String(err);
          this.incrDedup.record(msg.idempotencyKey, { error: errorMsg });
          if (_worker.isConnected()) {
            _worker.send({
              __orkify: true,
              type: 'cache:incr-result',
              key: msg.key,
              originatorPid: msg.originatorPid,
              requestId: msg.requestId,
              idempotencyKey: msg.idempotencyKey,
              error: errorMsg,
            });
          }
          break;
        }

        const meta = this.store.getEntryMeta(msg.key);
        this.incrDedup.record(msg.idempotencyKey, {
          value,
          expiresAt: meta?.expiresAt,
          tags: meta?.tags,
        });
        const broadcast = {
          __orkify: true,
          type: 'cache:incr-result',
          key: msg.key,
          value,
          expiresAt: meta?.expiresAt,
          tags: meta?.tags,
          originatorPid: msg.originatorPid,
          requestId: msg.requestId,
          idempotencyKey: msg.idempotencyKey,
        };
        for (const [, state] of allWorkers) {
          if (state.worker.isConnected()) {
            state.worker.send(broadcast);
          }
        }
        break;
      }
    }
  }

  /**
   * Upgrade from CacheStore to CacheFileStore when a worker reports fileBacked config.
   * Migrates existing in-memory entries and loads the disk index from any previous session.
   */
  private applyConfig(config: CacheConfig, allWorkers: Map<number, WorkerState>): void {
    if (config.maxCounters !== undefined) this.store.setMaxCounters(config.maxCounters);
    if (!config.fileBacked) return;
    if (this.fileBacked) {
      // A worker of a new release can bring new limits
      (this.store as CacheFileStore).setDiskLimits(config);
      return;
    }

    const snapshot = this.store.serialize();
    const newStore = new CacheFileStore(this.processName, config);
    this.store.destroy();
    this.store = newStore;
    const hasRestoredCounters = newStore.stats().size > 0;

    // Migrate existing in-memory entries (from CachePersistence restore or earlier sets)
    for (const [key, entry] of snapshot.entries) {
      if (entry.counter) {
        this.store.applyIncr(key, entry.value as number, entry.expiresAt, entry.tags);
      } else {
        this.store.set(key, entry.value, entry.expiresAt, entry.tags);
      }
    }
    for (const [tag, ts] of snapshot.tagTimestamps) {
      this.store.applyTagTimestamp(tag, ts);
    }
    this.fileBacked = true;

    // Load disk index from previous file-backed sessions (async, entries promoted lazily)
    void (this.store as CacheFileStore).loadIndex();

    // Workers spawned before this point got their snapshot without the counters
    // that the new store just restored from disk.
    if (hasRestoredCounters) {
      for (const [, state] of allWorkers) {
        if (state.worker.isConnected()) this.sendSnapshot(state.worker);
      }
    }
  }

  sendSnapshot(worker: Worker): void {
    const snapshot = this.store.serialize();
    if (snapshot.entries.length === 0 && snapshot.tagTimestamps.length === 0) return;
    worker.send({
      __orkify: true,
      type: 'cache:snapshot',
      entries: snapshot.entries,
      tagTimestamps: snapshot.tagTimestamps,
    });
  }

  /** `timeoutMs` limits how long writing a file-backed cache may take. */
  async persist(timeoutMs?: number): Promise<void> {
    if (this.fileBacked) {
      await (this.store as CacheFileStore).flush(timeoutMs);
      // Clear CachePersistence so stale snapshot data isn't loaded on next restart
      await this.persistence.clear();
    } else {
      const snapshot = this.store.serialize();
      await this.persistence.save(snapshot);
    }
  }

  async restore(): Promise<void> {
    if (this.fileBacked) {
      await (this.store as CacheFileStore).loadIndex();
    } else {
      const snapshot = await this.persistence.load();
      if (snapshot.entries.length > 0 || snapshot.tagTimestamps.length > 0) {
        this.store.applySnapshot(snapshot);
      }
    }
  }

  destroy(): void {
    this.incrDedup.destroy();
    this.store.destroy();
  }

  async shutdown(timeoutMs?: number): Promise<void> {
    await this.persist(timeoutMs);
    this.store.destroy();
  }
}
