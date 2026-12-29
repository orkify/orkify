/**
 * The disk layer of the cache must stay within its limits, whatever the traffic,
 * across restarts and between CLI and app versions, and must keep the cached
 * data to the user it belongs to.
 */
import type { Worker } from 'node:cluster';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CacheConfig, CacheWorkerMessage } from '../../packages/cache/src/types.js';
import { CacheClient } from '../../packages/cache/src/CacheClient.js';
import { CacheFileStore } from '../../packages/cache/src/CacheFileStore.js';
import { CachePrimary } from '../../packages/cache/src/CachePrimary.js';

interface IndexEntry {
  expiresAt?: number;
  file: string;
  size?: number;
  tags?: string[];
  timestamp: number;
}

const NAME = 'disk-limit';
const WAIT = { interval: 10, timeout: 10_000 };
const originalSend = process.send;
let home: string;
let cacheDir: string;
let entriesDir: string;
let cleanups: Array<() => void>;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'orkify-disk-limit-'));
  cacheDir = join(home, '.orkify', 'cache', NAME);
  entriesDir = join(cacheDir, 'entries');
  vi.stubEnv('HOME', home);
  cleanups = [];
});

afterEach(() => {
  for (const cleanup of cleanups) cleanup();
  process.send = originalSend;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

function track<T extends { destroy(): void }>(target: T): T {
  cleanups.push(() => target.destroy());
  return target;
}

const open = (config?: CacheConfig, options?: { readOnly?: boolean }) =>
  track(new CacheFileStore(NAME, config, options));

const fileOf = (key: string) => createHash('sha256').update(key).digest('hex') + '.json';
const entryFiles = () => (existsSync(entriesDir) ? readdirSync(entriesDir) : []);
const totalSize = () =>
  entryFiles().reduce((sum, file) => sum + statSync(join(entriesDir, file)).size, 0);
const readIndex = (): Record<string, IndexEntry> =>
  JSON.parse(readFileSync(join(cacheDir, 'index.json'), 'utf-8')).entries;

/** Wait until the saved index has these keys, and exactly their files are on disk. */
async function expectOnDisk(keys: string[]): Promise<void> {
  await vi.waitFor(() => {
    expect(Object.keys(readIndex()).sort()).toEqual([...keys].sort());
    expect(entryFiles().sort()).toEqual(keys.map(fileOf).sort());
  }, WAIT);
}

/** An index and entry files as versions before the limits left them. */
function writeOldSession(entries: Record<string, { expiresAt?: number; timestamp: number }>): void {
  mkdirSync(entriesDir, { recursive: true });
  const index: Record<string, IndexEntry> = {};
  for (const [key, { expiresAt, timestamp }] of Object.entries(entries)) {
    const value = { data: JSON.stringify(`value of ${key}`), encoding: 'json' };
    writeFileSync(
      join(entriesDir, fileOf(key)),
      JSON.stringify({ key, value, expiresAt, timestamp })
    );
    index[key] = { file: fileOf(key), expiresAt, timestamp };
  }
  const data = JSON.stringify({ entries: index, tagTimestamps: [] });
  writeFileSync(join(cacheDir, 'index.json'), data);
}

/** Pretend a file was last written long ago. */
function age(file: string): void {
  const old = new Date(Date.now() - 3_600_000);
  utimesSync(join(entriesDir, file), old, old);
}

const range = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => `k${from + i}`);

describe('limits while running', () => {
  it('maxDiskEntries keeps the newest entries of a flood of writes', async () => {
    const store = open({ maxEntries: 100, maxDiskEntries: 200 });
    for (let i = 0; i < 3000; i++) store.set(`k${i}`, i);

    expect(store.stats().diskSize).toBe(200);
    await expectOnDisk(range(2700, 2900)); // k2900 and later are in memory
    expect(await store.getAsync('k2700')).toBe(2700);
    expect(await store.getAsync('k2699')).toBeUndefined();
  });

  it('maxDiskSize bounds the bytes on disk', async () => {
    const maxDiskSize = 50_000;
    const store = open({ maxEntries: 10, maxDiskSize });
    for (let i = 0; i < 500; i++) store.set(`k${i}`, 'x'.repeat(1000));

    await vi.waitFor(() => {
      expect(entryFiles()).toHaveLength(Object.keys(readIndex()).length);
      expect(totalSize()).toBeLessThanOrEqual(maxDiskSize);
      expect(totalSize()).toBeGreaterThan(maxDiskSize * 0.9);
    }, WAIT);
  });

  it('counts bytes, not characters', async () => {
    const store = open({ maxEntries: 1, maxDiskSize: 5000 });
    for (let i = 0; i < 20; i++) store.set(`k${i}`, '\u{1F680}'.repeat(250)); // 1000 bytes each

    await vi.waitFor(() => expect(entryFiles()).toHaveLength(4), WAIT);
    expect(totalSize()).toBeLessThanOrEqual(5000);
  });

  it('removes expired entries before older ones that are still valid', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const store = open({ maxEntries: 1, maxDiskEntries: 3 });
    store.set('oldest', 1);
    store.set('expired-1', 1, Date.now() + 1000);
    store.set('expired-2', 1, Date.now() + 1000);
    store.set('valid', 1); // disk: oldest, expired-1, expired-2
    vi.setSystemTime(Date.now() + 2000);
    store.set('last', 1); // spills 'valid', one more than allowed

    await expectOnDisk(['oldest', 'valid']);

    store.set('a', 1);
    store.set('b', 1);
    await expectOnDisk(['valid', 'last', 'a']); // nothing is expired now: the oldest goes
  });

  it('writing a key again makes it the newest', async () => {
    const store = open({ maxEntries: 1, maxDiskEntries: 2 });
    for (const key of ['a', 'b', 'a', 'c', 'd']) store.set(key, key);
    await expectOnDisk(['a', 'c']);
  });

  it('does not push out other entries for one that can never fit', async () => {
    const store = open({ maxEntries: 1, maxDiskSize: 2000 });
    store.set('small', 1);
    store.set('huge', 'x'.repeat(5000));
    store.set('last', 1);
    await expectOnDisk(['small']);
  });

  it('a limit of 0 keeps entries off the disk', async () => {
    for (const config of [{ maxDiskSize: 0 }, { maxDiskEntries: 0 }]) {
      const store = open({ ...config, maxEntries: 1 });
      store.set('a', 1);
      store.set('b', 1);
      await store.flush();
      expect(entryFiles()).toEqual([]);
    }
  });

  it('a file read back into memory no longer takes up space', async () => {
    const store = open({ maxEntries: 5, maxDiskEntries: 100 });
    for (let i = 0; i < 6; i++) store.set(`k${i}`, i);
    await expectOnDisk(['k0']);
    store.delete('k5');

    expect(await store.getAsync('k0')).toBe(0);
    await expectOnDisk([]);
    expect(store.get('k0')).toBe(0);
  });

  it('index, files and values agree after any mix of operations', async () => {
    const store = open({ maxEntries: 5, maxDiskEntries: 12 });
    const expected = new Map<string, number>();
    let seed = 42;
    const random = (max: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % max;

    for (let i = 0; i < 2000; i++) {
      const key = `k${random(40)}`;
      const action = random(10);
      if (action < 6) {
        store.set(key, i, undefined, [`tag${random(3)}`]);
        expected.set(key, i);
      } else if (action < 8) {
        const value = await store.getAsync(key);
        // An evicted entry may be gone, but never an outdated or deleted one returned
        if (value !== undefined) expect(value).toBe(expected.get(key));
      } else {
        store.delete(key);
        expected.delete(key);
      }
      expect(store.stats().diskSize).toBeLessThanOrEqual(12);
    }

    await vi.waitFor(() => {
      const index = readIndex();
      expect(Object.keys(index)).toHaveLength(store.stats().diskSize ?? -1);
      expect(entryFiles().sort()).toEqual(
        Object.values(index)
          .map((meta) => meta.file)
          .sort()
      );
      for (const { file, size } of Object.values(index)) {
        expect(statSync(join(entriesDir, file)).size).toBe(size);
      }
    }, WAIT);
    for (const key of Object.keys(readIndex())) {
      expect(await store.getAsync(key)).toBe(expected.get(key));
    }
  });

  it('evicting a key right after its old file was removed keeps the new file', async () => {
    const store = open({ maxEntries: 1 });
    for (let round = 0; round < 50; round++) {
      store.set('k', round); // removes the file of the previous round
      store.set('other', round); // evicts it again
    }
    await expectOnDisk(['k']);
    expect(await store.getAsync('k')).toBe(49);
  });

  it('has defaults that grow with the memory limits', () => {
    const limits = (config?: CacheConfig) => {
      const { maxDiskEntries, maxDiskSize } = open(config) as unknown as Required<CacheConfig>;
      return { maxDiskEntries, maxDiskSize };
    };
    const defaults = { maxDiskEntries: 50_000, maxDiskSize: 512 * 1024 * 1024 };
    expect(limits()).toEqual(defaults);
    expect(limits({ maxEntries: 100, maxMemorySize: 1000 })).toEqual(defaults);
    expect(limits({ maxEntries: 100_000, maxMemorySize: 2 ** 30 })).toEqual({
      maxDiskEntries: 500_000,
      maxDiskSize: 2 ** 33,
    });
  });
});

describe('limits across restarts', () => {
  it.each(['flush', 'flushSync'] as const)('%s keeps the newest entries', async (method) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = open({ maxEntries: 50, maxDiskEntries: 20 });
    for (let i = 0; i < 60; i++) store.set(`k${i}`, i);
    await expectOnDisk(range(0, 10));

    await store[method]();
    await expectOnDisk(range(40, 60));
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('30 of 50'));

    // The next session knows which of them are the oldest
    const next = open({ maxDiskEntries: 5 });
    await next.loadIndex();
    await expectOnDisk(range(55, 60));
  });

  it('trims what an older version left, oldest first', async () => {
    const now = Date.now();
    writeOldSession({
      // Integer-like keys come first in a JSON object, whatever their age
      7: { timestamp: now - 1000 },
      old: { timestamp: now - 9000 },
      older: { timestamp: now - 10_000 },
      recent: { timestamp: now - 2000 },
    });
    const store = open({ maxDiskEntries: 2 });
    await store.loadIndex();

    await expectOnDisk(['7', 'recent']);
    expect(await store.getAsync('recent')).toBe('value of recent');
  });

  it('counts the bytes of files whose size an older version did not record', async () => {
    const now = Date.now();
    writeOldSession(
      Object.fromEntries(range(0, 100).map((key, i) => [key, { timestamp: now - 1000 + i }]))
    );
    const size = statSync(join(entriesDir, fileOf('k10'))).size;
    await open({ maxDiskSize: size * 10 }).loadIndex();
    await expectOnDisk(range(90, 100));
  });

  it('writes an index that older versions can read', async () => {
    const store = open({ maxEntries: 1 });
    const expiresAt = Date.now() + 60_000;
    store.set('a', 1, expiresAt, ['t']);
    store.set('b', 1);
    await expectOnDisk(['a']);
    expect(readIndex().a).toMatchObject({
      file: fileOf('a'),
      expiresAt,
      tags: ['t'],
      timestamp: expect.any(Number),
    });
  });

  it('removes files that no index mentions, and nothing else', async () => {
    const hour = 3_600_000;
    writeOldSession({
      kept: { timestamp: Date.now() },
      expired: { timestamp: Date.now() - hour, expiresAt: Date.now() - 1000 },
    });
    age(fileOf('expired'));
    const old = [fileOf('crashed'), fileOf('half-written') + '.tmp', 'notes.txt', 'data.json'];
    for (const file of [...old, fileOf('just now')]) writeFileSync(join(entriesDir, file), '{}');
    for (const file of old) age(file);

    await open().loadIndex();
    await vi.waitFor(() => {
      expect(entryFiles().sort()).toEqual(
        [fileOf('kept'), fileOf('just now'), 'notes.txt', 'data.json'].sort()
      );
    }, WAIT);
  });

  it('cleans up after a corrupted index', async () => {
    writeOldSession({ a: { timestamp: Date.now() } });
    age(fileOf('a'));
    writeFileSync(join(cacheDir, 'index.json'), '{ nope');
    const store = open();
    await store.loadIndex();
    expect(store.stats().diskSize).toBe(0);
    await vi.waitFor(() => expect(entryFiles()).toEqual([]), WAIT);
  });

  it('entries evicted while the index loads are kept, and win over the old ones', async () => {
    writeOldSession({ a: { timestamp: 1 }, b: { timestamp: 2 } });
    const store = open({ maxEntries: 1 });
    store.set('a', 'new'); // before the index is loaded
    store.set('c', 'new');
    await store.loadIndex();
    await expectOnDisk(['a', 'b']);
    expect(await store.getAsync('a')).toBe('new');
    expect(await store.getAsync('b')).toBe('value of b');
  });
});

describe('limits in cluster mode, with CLI and app on different versions', () => {
  const newPrimary = () => track(new CachePrimary(NAME));
  const worker = { isConnected: () => true, send: () => true } as unknown as Worker;
  const workers = new Map([[1, { worker }]]);
  const configure = (primary: CachePrimary, config: object) =>
    // Like the real channel: JSON
    primary.handleMessage(
      worker,
      JSON.parse(JSON.stringify({ __orkify: true, type: 'cache:configure', config })),
      workers
    );
  const set = (primary: CachePrimary, key: string) =>
    primary.handleMessage(
      worker,
      { __orkify: true, type: 'cache:set', key, value: key } as CacheWorkerMessage,
      workers
    );

  it('the primary enforces the limits a worker sends', async () => {
    const primary = newPrimary();
    configure(primary, { fileBacked: true, maxEntries: 5, maxDiskEntries: 10 });
    for (const key of range(0, 100)) set(primary, key);
    await expectOnDisk(range(85, 95));
  });

  it('a worker of a new release can change them', async () => {
    const primary = newPrimary();
    configure(primary, { fileBacked: true, maxEntries: 5, maxDiskEntries: 10 });
    for (const key of range(0, 100)) set(primary, key);
    configure(primary, { fileBacked: true, maxEntries: 5, maxDiskEntries: 3 });
    await expectOnDisk(range(92, 95));

    // A worker without the setting leaves it as it is
    configure(primary, { fileBacked: true, maxEntries: 5 });
    set(primary, 'k100');
    await expectOnDisk(['k93', 'k94', 'k95']);
  });

  it('old client, new primary: the defaults apply', async () => {
    const primary = newPrimary();
    configure(primary, { fileBacked: true, maxEntries: 5 });
    for (const key of range(0, 100)) set(primary, key);
    await expectOnDisk(range(0, 95));
    const { store } = primary as unknown as { store: Required<CacheConfig> };
    expect(store.maxDiskEntries).toBe(50_000);
  });

  it('ignores limits that are not numbers', () => {
    const primary = newPrimary();
    configure(primary, { fileBacked: true, maxDiskEntries: '7', maxDiskSize: Infinity });
    const { store } = primary as unknown as { store: Required<CacheConfig> };
    expect(store.maxDiskEntries).toBe(50_000);
    expect(store.maxDiskSize).toBe(512 * 1024 * 1024);
  });

  it('new client, old primary: only the config object has new fields', () => {
    vi.stubEnv('ORKIFY_CLUSTER_MODE', 'true');
    vi.stubEnv('ORKIFY_PROCESS_NAME', NAME);
    const sent: unknown[] = [];
    process.send = ((msg: unknown) => sent.push(msg) > 0) as typeof process.send;
    track(new CacheClient({ fileBacked: true, maxDiskSize: 1000 }));
    track(new CacheClient({ fileBacked: true }));
    expect(sent).toEqual([
      { __orkify: true, type: 'cache:configure', config: { fileBacked: true, maxDiskSize: 1000 } },
      { __orkify: true, type: 'cache:configure', config: { fileBacked: true } },
    ]);
  });

  it('a worker finds the entries where the primary writes them', async () => {
    const primary = newPrimary();
    configure(primary, { fileBacked: true, maxEntries: 1 });
    set(primary, '../../etc/passwd');
    set(primary, 'last');
    await expectOnDisk(['../../etc/passwd']);
    expect(await open({}, { readOnly: true }).getAsync('../../etc/passwd')).toBe(
      '../../etc/passwd'
    );
  });
});

describe('files on disk', () => {
  const mode = (path: string) => statSync(path).mode & 0o777;

  it.skipIf(process.platform === 'win32')('are readable by their owner only', async () => {
    const umask = process.umask(0);
    cleanups.push(() => process.umask(umask));
    mkdirSync(entriesDir, { recursive: true, mode: 0o755 }); // as older versions created it
    chmodSync(cacheDir, 0o755);

    const store = open({ maxEntries: 1 });
    store.set('a', 1);
    store.set('b', 1);
    store.incr('c');
    await expectOnDisk(['a']);
    await store.flush();

    expect(mode(cacheDir)).toBe(0o700);
    expect(mode(entriesDir)).toBe(0o700);
    for (const name of ['index.json', 'counters.json']) {
      expect(mode(join(cacheDir, name)), name).toBe(0o600);
    }
    for (const file of entryFiles()) expect(mode(join(entriesDir, file))).toBe(0o600);
  });

  it.skipIf(!process.getuid)('of another user are neither read nor changed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    writeOldSession({ a: { timestamp: Date.now() } });
    writeFileSync(join(cacheDir, 'counters.json'), '[["c",{"value":5,"counter":true}]]');
    const uid = process.getuid?.() ?? 0;
    vi.spyOn(process as Required<typeof process>, 'getuid').mockReturnValue(uid + 1);

    const store = open({ maxEntries: 1 });
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('another user'));
    expect(await store.getAsync('a')).toBeUndefined();
    expect(await open({}, { readOnly: true }).getAsync('a')).toBeUndefined();
    expect(store.incr('c')).toBe(1);
    store.set('b', 1);
    store.set('d', 1);
    await store.flush();
    store.flushSync();
    expect(store.get('d')).toBe(1); // still works as a memory cache
    expect(entryFiles()).toEqual([fileOf('a')]);
    expect(existsSync(join(cacheDir, 'counters.json'))).toBe(true);
  });

  it('an index cannot point outside the entries directory', async () => {
    writeOldSession({ a: { timestamp: 1 }, b: { timestamp: 2 } });
    const outside = join(cacheDir, 'outside.json');
    const value = { data: '"outside"', encoding: 'json' };
    writeFileSync(outside, JSON.stringify({ key: 'a', value, timestamp: 1 }));
    const index = JSON.parse(readFileSync(join(cacheDir, 'index.json'), 'utf-8'));
    index.entries.a.file = '../outside.json';
    writeFileSync(join(cacheDir, 'index.json'), JSON.stringify(index));

    const store = open();
    expect(await store.getAsync('a')).toBeUndefined();
    store.clear();
    await expectOnDiskKeepsOutside(outside);
  });

  async function expectOnDiskKeepsOutside(path: string): Promise<void> {
    await vi.waitFor(() => expect(Object.keys(readIndex())).toEqual([]), WAIT);
    expect(existsSync(path)).toBe(true);
  }

  it.each(['..', '.', '', '../..', 'a/../../..'])(
    'a process named "%s" stays inside the cache directory',
    (name) => {
      const store = track(new CacheFileStore(name));
      store.set('a', 1);
      store.flushSync();
      const root = join(home, '.orkify', 'cache');
      expect(readdirSync(join(home, '.orkify'))).toEqual(['cache']);
      expect(readdirSync(home)).toEqual(['.orkify']);
      expect(readdirSync(root)).toEqual([expect.stringMatching(/^[\w%]+$/)]);
    }
  );

  it('keeps the directory of an ordinary process name', () => {
    for (const name of ['my-app', 'app.v2', '@scope/app', '..app']) {
      const store = track(new CacheFileStore(name));
      store.set('a', 1);
      store.flushSync();
      expect(existsSync(join(home, '.orkify', 'cache', name, 'index.json')), name).toBe(true);
    }
  });
});
