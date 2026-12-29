import type * as Fs from 'node:fs';
import type * as FsPromises from 'node:fs/promises';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CacheFileStore } from '../../packages/cache/src/CacheFileStore.js';

/** Files written by the store, in order, and a hook that runs on each write. */
const disk = vi.hoisted(() => ({ onWrite: (_path: string): void => {}, writes: [] as string[] }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof FsPromises>();
  const writeFile = async (path: string, data: string): Promise<void> => {
    disk.writes.push(path);
    disk.onWrite(path);
    await real.writeFile(path, data);
  };
  return { ...real, writeFile };
});
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof Fs>();
  const writeFileSync = (path: string, data: string): void => {
    disk.writes.push(path);
    disk.onWrite(path);
    real.writeFileSync(path, data);
  };
  return { ...real, writeFileSync };
});

const NAME = 'flush-test';

describe('CacheFileStore flush', () => {
  let home: string;
  let cacheDir: string;
  let stores: CacheFileStore[];

  const open = (maxEntries = 100_000): CacheFileStore => {
    const store = new CacheFileStore(NAME, { maxEntries });
    stores.push(store);
    return store;
  };
  const fill = (store: CacheFileStore, count: number): void => {
    for (let i = 0; i < count; i++) store.set(`key-${i}`, `value-${i}`);
  };
  const indexWrites = (): number => disk.writes.filter((p) => p.includes('index.json')).length;
  const savedKeys = (): string[] =>
    Object.keys(JSON.parse(readFileSync(join(cacheDir, 'index.json'), 'utf-8')).entries);

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'orkify-flush-'));
    cacheDir = join(home, '.orkify', 'cache', NAME);
    vi.stubEnv('HOME', home);
    stores = [];
    disk.writes = [];
    disk.onWrite = () => {};
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    for (const store of stores) store.destroy();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });

  it.each(['flush', 'flushSync'] as const)(
    '%s writes the index once, whatever the number of entries',
    async (method) => {
      const store = open();
      fill(store, 500);

      await store[method]();

      expect(indexWrites()).toBe(1);
      expect(readdirSync(join(cacheDir, 'entries'))).toHaveLength(500);
      const next = open();
      expect(await next.getAsync('key-0')).toBe('value-0');
      expect(await next.getAsync('key-499')).toBe('value-499');
    }
  );

  it('does not rewrite the index for each evicted entry', async () => {
    const store = open(10);
    fill(store, 500); // evicts 490 entries

    await store.flush();

    expect(savedKeys()).toHaveLength(500);
    expect(indexWrites()).toBeLessThan(50);
  });

  it.each(['flush', 'flushSync'] as const)(
    '%s keeps counters and the newest entries when the time is up, and says so',
    async (method) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const store = open();
      store.incr('visits');
      fill(store, 100);

      // Each entry takes 10 ms to write
      vi.useFakeTimers({ toFake: ['Date'] });
      disk.onWrite = (path) => {
        if (path.includes('entries')) vi.setSystemTime(Date.now() + 10);
      };
      await store[method](100);

      expect(disk.writes[0]).toContain('counters.json');
      expect(savedKeys().sort()).toEqual(Array.from({ length: 10 }, (_, i) => `key-${90 + i}`));
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        expect.stringContaining('90 of 100 cache entries were not saved')
      );
      expect(open().get('visits')).toBe(1);
    }
  );

  it.each(['flush', 'flushSync'] as const)(
    '%s saves the other entries when one cannot be written',
    async (method) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const store = open();
      fill(store, 5);
      let failed = false;
      disk.onWrite = (path) => {
        if (failed || !path.includes('entries')) return;
        failed = true;
        throw new Error('disk full');
      };

      await store[method]();

      expect(savedKeys().sort()).toEqual(['key-0', 'key-1', 'key-2', 'key-3']);
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('1 of 5'));
    }
  );

  it('a store destroyed during an index write leaves the saved index alone', async () => {
    const store = open();
    fill(store, 3);
    disk.onWrite = (path) => {
      if (!path.includes('index.json')) return;
      disk.onWrite = () => {};
      store.delete('key-0'); // marks the index as changed once more
      store.destroy();
    };

    await store.flush();

    expect(savedKeys()).toHaveLength(3);
    expect(existsSync(join(cacheDir, 'index.json.tmp'))).toBe(false);
  });
});
