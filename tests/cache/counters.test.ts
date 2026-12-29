/**
 * Counters (incr) must survive set() traffic everywhere they live: standalone,
 * in the cluster primary, in the worker mirrors, and across restarts.
 */
import type { Worker } from 'node:cluster';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CacheConfig, CacheWorkerMessage } from '../../packages/cache/src/types.js';
import { CacheClient } from '../../packages/cache/src/CacheClient.js';
import { CacheFileStore } from '../../packages/cache/src/CacheFileStore.js';
import { CachePrimary } from '../../packages/cache/src/CachePrimary.js';
import { CacheStore } from '../../packages/cache/src/CacheStore.js';
import { CACHE_DEFAULT_MAX_ENTRIES } from '../../packages/cache/src/constants.js';

const home = vi.hoisted(() => ({ dir: '' }));

vi.mock('../../packages/cache/src/constants.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  get CACHE_DIR() {
    return join(home.dir, '.orkify', 'cache');
  },
}));

const FLOOD = CACHE_DEFAULT_MAX_ENTRIES + 200;
const originalEnv = { HOME: process.env.HOME, MODE: process.env.ORKIFY_CLUSTER_MODE };
const originalSend = process.send;
const cleanups: Array<() => void> = [];

beforeEach(() => {
  vi.useFakeTimers();
  home.dir = mkdtempSync(join(tmpdir(), 'orkify-counters-'));
  process.env.HOME = home.dir;
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.useRealTimers();
  process.env.HOME = originalEnv.HOME;
  if (originalEnv.MODE === undefined) delete process.env.ORKIFY_CLUSTER_MODE;
  else process.env.ORKIFY_CLUSTER_MODE = originalEnv.MODE;
  process.send = originalSend;
  rmSync(home.dir, { recursive: true, force: true, maxRetries: 5 });
});

function track<T extends { destroy(): void }>(target: T): T {
  cleanups.push(() => target.destroy());
  return target;
}

const newStore = (config?: CacheConfig) => track(new CacheStore(config));
const newFileStore = (config?: CacheConfig) => track(new CacheFileStore('app', config));
const newPrimary = (config?: CacheConfig) => track(new CachePrimary('app', config));

type Message = Record<string, unknown> & { type: string };

/** A worker as the primary sees it. Records what it is sent. */
function newWorker(onMessage?: (msg: Message) => void) {
  const received: Message[] = [];
  const worker = {
    isConnected: () => true,
    send: (msg: Message) => {
      const copy = structuredClone(msg); // like the real IPC channel
      received.push(copy);
      onMessage?.(copy);
    },
  } as unknown as Worker;
  return { worker, workers: new Map([[1, { worker }]]), received };
}

/** A cluster-mode client. `deliver` feeds it a message from the primary. */
function newClusterClient(config?: CacheConfig, onSend: (msg: Message) => void = () => {}) {
  process.env.ORKIFY_CLUSTER_MODE = 'true';
  process.send = ((msg: Message) => {
    onSend(structuredClone(msg));
    return true;
  }) as typeof process.send;
  const before = new Set(process.listeners('message'));
  const client = track(new CacheClient(config));
  const handler = process.listeners('message').find((l) => !before.has(l));
  return { client, deliver: (msg: unknown) => handler?.(msg, undefined) };
}

/** What a 1.0.0 – 1.2.2 client sends for incr() */
function oldIncrMessage(key: string, requestId: number, ttlIfNew?: number): CacheWorkerMessage {
  return {
    __orkify: true,
    type: 'cache:incr',
    key,
    delta: 1,
    ttlIfNew,
    idempotencyKey: `idem-${requestId}`,
    originatorPid: 4242,
    requestId,
  };
}

/** What a 1.0.0 – 1.2.2 primary broadcasts after an incr() */
function oldIncrResult(key: string, value: number, extra: object = {}) {
  return {
    __orkify: true,
    type: 'cache:incr-result',
    key,
    value,
    expiresAt: undefined,
    tags: undefined,
    originatorPid: 4242,
    requestId: 1,
    idempotencyKey: 'idem-1',
    ...extra,
  };
}

describe('counters survive a flood of set() calls', () => {
  it('in standalone mode', async () => {
    delete process.env.ORKIFY_CLUSTER_MODE;
    const client = track(new CacheClient());
    await client.incr('ratelimit:a', 1, { ttlIfNew: 60 });
    await client.incr('ratelimit:a', 1, { ttlIfNew: 60 });

    for (let i = 0; i < FLOOD; i++) client.set(`k${i}`, i);

    expect(await client.incr('ratelimit:a', 1, { ttlIfNew: 60 })).toBe(3);
  });

  it('in the primary', () => {
    const primary = newPrimary();
    const { worker, workers, received } = newWorker();
    primary.handleMessage(worker, oldIncrMessage('ratelimit:a', 1, 60), workers);

    for (let i = 0; i < FLOOD; i++) {
      const msg: CacheWorkerMessage = {
        __orkify: true,
        type: 'cache:set',
        key: `k${i}`,
        value: i,
      };
      primary.handleMessage(worker, msg, workers);
    }

    primary.handleMessage(worker, oldIncrMessage('ratelimit:a', 2, 60), workers);
    expect(received.at(-1)).toMatchObject({ type: 'cache:incr-result', value: 2 });
  });

  it('in a worker mirror fed by broadcasts', () => {
    const { client, deliver } = newClusterClient();
    deliver(oldIncrResult('ratelimit:a', 7));

    for (let i = 0; i < FLOOD; i++) {
      deliver({ __orkify: true, type: 'cache:set', key: `k${i}`, value: i });
    }

    expect(client.get('ratelimit:a')).toBe(7);
  });

  it('when the flood is about bytes instead of entries', () => {
    const store = newStore({ maxMemorySize: 1000 });
    store.incr('c');
    for (let i = 0; i < 20; i++) store.set(`k${i}`, 'x'.repeat(200));
    expect(store.incr('c')).toBe(2);
  });
});

describe('counter store bounds', () => {
  it('expires counters by TTL, lazily and by the sweep', () => {
    const store = newStore();
    store.incr('lazy', 1, Date.now() + 1000);
    store.incr('swept', 1, Date.now() + 1000);
    store.incr('forever');

    vi.advanceTimersByTime(1001);
    expect(store.get('lazy')).toBeUndefined();
    expect(store.has('lazy')).toBe(false);
    expect(store.incr('lazy', 1, Date.now() + 500)).toBe(1);

    vi.advanceTimersByTime(60_000);
    expect(store.stats().size).toBe(1);
    expect(store.get('forever')).toBe(1);
  });

  it('at the cap drops expired counters first, then the oldest', () => {
    const store = newStore({ maxCounters: 3 });
    store.incr('old');
    store.incr('short', 1, Date.now() + 1000);
    store.incr('young');

    vi.advanceTimersByTime(1001);
    store.incr('n1'); // replaces the expired one
    expect(['old', 'short', 'young', 'n1'].map((k) => store.has(k))).toEqual([
      true,
      false,
      true,
      true,
    ]);

    store.incr('old'); // being busy does not make a counter younger
    store.incr('n2');
    expect(['old', 'young', 'n1', 'n2'].map((k) => store.has(k))).toEqual([
      false,
      true,
      true,
      true,
    ]);
  });

  it('a mirrored counter that restarts after its TTL counts as new', () => {
    const store = newStore({ maxCounters: 2 });
    store.applyIncr('a', 5, Date.now() + 1000);
    store.applyIncr('b', 1);
    vi.advanceTimersByTime(1001);
    store.applyIncr('a', 1, Date.now() + 1000);
    store.applyIncr('c', 1);
    expect(store.has('a')).toBe(true);
    expect(store.has('b')).toBe(false);
  });

  it('counters do not evict set() entries', () => {
    const store = newStore({ maxEntries: 2, maxCounters: 5 });
    store.set('a', 1);
    store.set('b', 2);
    for (let i = 0; i < 20; i++) store.incr(`c${i}`);
    expect(store.get('a')).toBe(1);
    expect(store.get('b')).toBe(2);
    expect(store.stats().size).toBe(7);
  });

  it('the primary enforces a cap configured by a worker, file-backed or not', () => {
    for (const fileBacked of [true, false]) {
      const primary = newPrimary();
      const { worker, workers } = newWorker();
      newClusterClient({ fileBacked, maxCounters: 2 }, (msg) =>
        primary.handleMessage(worker, msg as unknown as CacheWorkerMessage, workers)
      );
      for (let i = 1; i <= 4; i++) {
        primary.handleMessage(worker, oldIncrMessage(`c${i}`, i), workers);
      }

      const probe = newWorker();
      primary.sendSnapshot(probe.worker);
      const entries = probe.received[0].entries as Array<[string, unknown]>;
      expect(entries.map(([key]) => key)).toEqual(['c3', 'c4']);
    }
  });
});

describe('other operations on counters', () => {
  it('delete, clear, stats and tags work', () => {
    const store = newStore();
    store.incr('a');
    expect(store.delete('a')).toBe(true);
    expect(store.stats()).toMatchObject({ size: 0, totalBytes: 0 });

    store.applyIncr('b', 1, undefined, ['t', 'u']);
    expect(store.incr('b')).toBe(2);
    expect(store.invalidateTag('t')).toEqual(['b']);
    expect(store.has('b')).toBe(false);
    expect(store.invalidateTag('u')).toEqual([]);

    store.incr('c');
    store.clear();
    expect(store.stats()).toMatchObject({ size: 0, totalBytes: 0 });
  });

  it('set() on a counter replaces value, TTL and tags and makes it a normal entry', () => {
    const store = newStore({ maxEntries: 1 });
    store.incr('k', 5, Date.now() + 1000);
    store.set('k', 'text', undefined, ['t']);

    vi.advanceTimersByTime(1001);
    expect(store.get('k')).toBe('text');
    expect(() => store.incr('k')).toThrow(/not a number/);
    expect(store.stats().size).toBe(1);

    store.set('other', 1);
    expect(store.has('k')).toBe(false);
  });

  it('incr() on a normal integer entry keeps value, TTL and tags and protects it', () => {
    const store = newStore({ maxEntries: 1 });
    const expiresAt = Date.now() + 1000;
    store.set('k', 5, expiresAt, ['t']);
    expect(store.incr('k', 1, Date.now() + 99_000)).toBe(6);
    expect(store.getEntryMeta('k')).toEqual({ expiresAt, tags: ['t'] });

    store.set('x', 1);
    store.set('y', 1);
    expect(store.get('k')).toBe(6);
    vi.advanceTimersByTime(1001);
    expect(store.has('k')).toBe(false);
  });

  it('byte accounting stays exact when keys move between counter and entry', () => {
    const store = newStore({ maxMemorySize: 10 });
    for (let i = 0; i < 50; i++) {
      store.set('k', 1000);
      store.incr('k');
      store.set('k', 22);
      store.set('fill', 'x'.repeat(5)); // 7 bytes serialized, evicts nothing (2 + 7 < 10)
      expect(store.stats()).toMatchObject({ size: 2, totalBytes: 9 });
    }
  });
});

describe('snapshots and persistence', () => {
  it('a new worker gets the counters as counters', () => {
    const primary = newPrimary();
    const { worker, workers } = newWorker();
    primary.handleMessage(worker, oldIncrMessage('c', 1, 60), workers);

    const { client, deliver } = newClusterClient({ maxEntries: 2 });
    primary.sendSnapshot(newWorker(deliver).worker);
    for (let i = 0; i < 5; i++) client.set(`k${i}`, i);
    expect(client.get('c')).toBe(1);
    vi.advanceTimersByTime(60_001);
    expect(client.get('c')).toBeUndefined();
  });

  it('memory-only: counters are still counters after persist and restore', async () => {
    const { worker, workers, received } = newWorker();
    const before = newPrimary();
    before.handleMessage(worker, oldIncrMessage('c', 1, 60), workers);
    await before.persist();

    const after = newPrimary();
    await after.restore();
    for (let i = 0; i < FLOOD; i++) {
      const msg: CacheWorkerMessage = { __orkify: true, type: 'cache:set', key: `k${i}`, value: i };
      after.handleMessage(worker, msg, workers);
    }
    after.handleMessage(worker, oldIncrMessage('c', 2, 60), workers);
    expect(received.at(-1)).toMatchObject({ value: 2 });
  });

  it('file-backed: the primary continues counting after a restart and tells its workers', async () => {
    // Same sequence as the cluster wrapper: it starts memory-only and upgrades
    // when the first worker reports its config.
    const start = async (onMessage?: (msg: Message) => void) => {
      const primary = newPrimary();
      await primary.restore();
      const { worker, workers, received } = newWorker(onMessage);
      const send = (msg: unknown) =>
        primary.handleMessage(worker, msg as CacheWorkerMessage, workers);
      return { primary, send, received };
    };
    const configure = { __orkify: true, type: 'cache:configure', config: { fileBacked: true } };

    const first = await start();
    first.send(configure);
    first.send(oldIncrMessage('c', 1, 60));
    first.send(oldIncrMessage('c', 2, 60));
    await first.primary.shutdown();

    const { client, deliver } = newClusterClient();
    const second = await start(deliver);
    second.send(configure);
    expect(client.get('c')).toBe(2);
    second.send(oldIncrMessage('c', 3, 60));
    expect(second.received.at(-1)).toMatchObject({ value: 3 });
    expect(client.get('c')).toBe(3);
  });
});

describe('file-backed store', () => {
  it.each(['flush', 'flushSync'] as const)('%s keeps counters for one restart', async (method) => {
    const first = newFileStore();
    first.incr('c', 5, Date.now() + 60_000);
    first.incr('gone', 1, Date.now() + 1000);
    await first[method]();
    vi.advanceTimersByTime(1001);

    const second = newFileStore();
    expect(second.has('gone')).toBe(false);
    expect(second.incr('c')).toBe(6);

    // No graceful shutdown of `second`: its counters are lost, but the older
    // value of the first session must not come back either.
    const third = newFileStore();
    expect(await third.getAsync('c')).toBeUndefined();
    expect(third.incr('c')).toBe(1);
  });

  it('starts fresh from a corrupted counters file', async () => {
    const first = newFileStore();
    first.incr('c');
    first.flushSync();
    const dir = join(home.dir, '.orkify', 'cache', 'app');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(dir, 'counters.json'), '{ nope');

    expect(newFileStore().incr('c')).toBe(1);
    expect(existsSync(join(dir, 'counters.json'))).toBe(false);
  });

  it('counters do not spill to disk under set() traffic', async () => {
    vi.useRealTimers();
    const store = newFileStore({ maxEntries: 2 });
    store.incr('c');
    for (let i = 0; i < 6; i++) store.set(`k${i}`, i);

    const entriesDir = join(home.dir, '.orkify', 'cache', 'app', 'entries');
    await vi.waitFor(() => {
      const files = existsSync(entriesDir) ? readdirSync(entriesDir) : [];
      expect(files.filter((f) => f.endsWith('.json'))).toHaveLength(4);
      expect(store.stats().diskSize).toBe(4); // k0..k3
    });
    expect(store.incr('c')).toBe(2);
  });

  it('a disk read that finishes late does not overwrite a newer counter', async () => {
    vi.useRealTimers();
    const first = newFileStore();
    first.set('k', 50);
    first.flushSync();

    const second = newFileStore();
    await second.loadIndex();
    const read = second.getAsync('k');
    second.incr('k');
    await read;
    expect(second.get('k')).toBe(1);
  });
});

describe('mixed versions', () => {
  it('old client, new primary: replies keep the exact shape', () => {
    const primary = newPrimary();
    const { worker, workers, received } = newWorker();
    primary.handleMessage(worker, oldIncrMessage('c', 1, 60), workers);

    expect(received).toEqual([
      {
        __orkify: true,
        type: 'cache:incr-result',
        key: 'c',
        value: 1,
        expiresAt: Date.now() + 60_000,
        tags: undefined,
        originatorPid: 4242,
        requestId: 1,
        idempotencyKey: 'idem-1',
      },
    ]);
  });

  it('old client, new primary: the snapshot only gains an optional field', () => {
    const primary = newPrimary();
    const { worker, workers } = newWorker();
    primary.handleMessage(worker, oldIncrMessage('c', 1), workers);
    primary.handleMessage(
      worker,
      { __orkify: true, type: 'cache:set', key: 'k', value: 'v', tags: ['t'] },
      workers
    );

    const probe = newWorker();
    primary.sendSnapshot(probe.worker);
    expect(probe.received).toEqual([
      {
        __orkify: true,
        type: 'cache:snapshot',
        entries: [
          ['k', { value: 'v', expiresAt: undefined, tags: ['t'] }],
          ['c', { value: 1, expiresAt: undefined, counter: true }],
        ],
        tagTimestamps: [],
      },
    ]);
  });

  it('new client, old primary: incr resolves and an unmarked snapshot is accepted', async () => {
    const sent: Message[] = [];
    const { client, deliver } = newClusterClient({ fileBacked: false }, (msg) => sent.push(msg));
    expect(sent).toEqual([]); // nothing an old primary does not know

    deliver({
      __orkify: true,
      type: 'cache:snapshot',
      entries: [['c', { value: 4, expiresAt: Date.now() + 60_000 }]],
      tagTimestamps: [],
    });
    expect(client.get('c')).toBe(4);

    const result = client.incr('c', 1, { ttlIfNew: 60 });
    expect(sent).toEqual([
      {
        __orkify: true,
        type: 'cache:incr',
        key: 'c',
        delta: 1,
        ttlIfNew: 60,
        idempotencyKey: expect.any(String),
        originatorPid: process.pid,
        requestId: 1,
      },
    ]);
    const { idempotencyKey } = sent[0];
    deliver(oldIncrResult('c', 5, { originatorPid: process.pid, idempotencyKey }));
    expect(await result).toBe(5);
    expect(client.get('c')).toBe(5);

    // An old primary can lose the counter and start over; the client follows it
    deliver(oldIncrResult('c', 1));
    expect(client.get('c')).toBe(1);
  });
});
