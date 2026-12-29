import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CacheStore } from '../../packages/cache/src/CacheStore.js';

describe('CacheStore', () => {
  let store: CacheStore;

  beforeEach(() => {
    vi.useFakeTimers();
    store = new CacheStore({ maxEntries: 100 });
  });

  afterEach(() => {
    store.destroy();
    vi.useRealTimers();
  });

  describe('get/set', () => {
    it('stores and retrieves a value', () => {
      store.set('key', 'value');
      expect(store.get('key')).toBe('value');
    });

    it('returns undefined for missing key', () => {
      expect(store.get('missing')).toBeUndefined();
    });

    it('stores objects', () => {
      const obj = { name: 'test', count: 42 };
      store.set('obj', obj);
      expect(store.get('obj')).toEqual(obj);
    });

    it('overwrites existing key', () => {
      store.set('key', 'first');
      store.set('key', 'second');
      expect(store.get('key')).toBe('second');
    });

    it('supports generic type parameter', () => {
      store.set('num', 42);
      const val: number | undefined = store.get<number>('num');
      expect(val).toBe(42);
    });
  });

  describe('TTL', () => {
    it('returns value before expiry', () => {
      const expiresAt = Date.now() + 60_000;
      store.set('key', 'value', expiresAt);
      expect(store.get('key')).toBe('value');
    });

    it('returns undefined after expiry', () => {
      const expiresAt = Date.now() + 1000;
      store.set('key', 'value', expiresAt);

      vi.advanceTimersByTime(1001);
      expect(store.get('key')).toBeUndefined();
    });

    it('has() returns false for expired entry', () => {
      const expiresAt = Date.now() + 1000;
      store.set('key', 'value', expiresAt);

      vi.advanceTimersByTime(1001);
      expect(store.has('key')).toBe(false);
    });

    it('stores entry without TTL indefinitely', () => {
      store.set('key', 'value');
      vi.advanceTimersByTime(3_600_000); // 1 hour
      expect(store.get('key')).toBe('value');
    });
  });

  describe('delete', () => {
    it('removes an existing key', () => {
      store.set('key', 'value');
      expect(store.delete('key')).toBe(true);
      expect(store.get('key')).toBeUndefined();
    });

    it('returns false for missing key', () => {
      expect(store.delete('missing')).toBe(false);
    });
  });

  describe('clear', () => {
    it('removes all entries', () => {
      store.set('a', 1);
      store.set('b', 2);
      store.clear();
      expect(store.get('a')).toBeUndefined();
      expect(store.get('b')).toBeUndefined();
      expect(store.stats().size).toBe(0);
    });
  });

  describe('has', () => {
    it('returns true for existing key', () => {
      store.set('key', 'value');
      expect(store.has('key')).toBe(true);
    });

    it('returns false for missing key', () => {
      expect(store.has('missing')).toBe(false);
    });
  });

  describe('stats', () => {
    it('tracks hits and misses', () => {
      store.set('key', 'value');
      store.get('key'); // hit
      store.get('key'); // hit
      store.get('missing'); // miss

      const stats = store.stats();
      expect(stats.hits).toBe(2);
      expect(stats.misses).toBe(1);
      expect(stats.hitRate).toBeCloseTo(2 / 3);
      expect(stats.size).toBe(1);
    });

    it('returns 0 hitRate when no lookups', () => {
      expect(store.stats().hitRate).toBe(0);
    });

    it('counts expired reads as misses', () => {
      store.set('key', 'value', Date.now() + 1000);
      vi.advanceTimersByTime(1001);
      store.get('key'); // miss (expired)

      expect(store.stats().misses).toBe(1);
      expect(store.stats().hits).toBe(0);
    });
  });

  describe('LRU eviction', () => {
    it('evicts oldest entry when at capacity', () => {
      const small = new CacheStore({ maxEntries: 3 });

      small.set('a', 1);
      vi.advanceTimersByTime(10);
      small.set('b', 2);
      vi.advanceTimersByTime(10);
      small.set('c', 3);
      vi.advanceTimersByTime(10);

      // At capacity, inserting new key should evict 'a' (oldest lastAccessedAt)
      small.set('d', 4);
      expect(small.get('a')).toBeUndefined();
      expect(small.get('b')).toBe(2);
      expect(small.get('c')).toBe(3);
      expect(small.get('d')).toBe(4);

      small.destroy();
    });

    it('accessing a key refreshes its LRU position', () => {
      const small = new CacheStore({ maxEntries: 3 });

      small.set('a', 1);
      vi.advanceTimersByTime(10);
      small.set('b', 2);
      vi.advanceTimersByTime(10);
      small.set('c', 3);
      vi.advanceTimersByTime(10);

      // Access 'a' to refresh it
      small.get('a');
      vi.advanceTimersByTime(10);

      // Now 'b' is the oldest — it should be evicted
      small.set('d', 4);
      expect(small.get('a')).toBe(1);
      expect(small.get('b')).toBeUndefined();

      small.destroy();
    });

    it('does not evict when overwriting existing key', () => {
      const small = new CacheStore({ maxEntries: 2 });

      small.set('a', 1);
      small.set('b', 2);
      // Overwrite 'a' — should not evict anything
      small.set('a', 10);

      expect(small.get('a')).toBe(10);
      expect(small.get('b')).toBe(2);
      expect(small.stats().size).toBe(2);

      small.destroy();
    });
  });

  describe('background sweep', () => {
    it('removes expired entries on sweep interval', () => {
      store.set('a', 1, Date.now() + 30_000);
      store.set('b', 2); // no TTL

      // Advance past the TTL
      vi.advanceTimersByTime(31_000);
      // Advance to sweep interval (60s)
      vi.advanceTimersByTime(30_000);

      // 'a' should have been swept
      expect(store.stats().size).toBe(1);
      expect(store.get('b')).toBe(2);
    });
  });

  describe('applySet', () => {
    it('applies an external set', () => {
      store.applySet('key', 'value', Date.now() + 60_000);
      expect(store.get('key')).toBe('value');
    });
  });

  describe('applyDelete', () => {
    it('applies an external delete', () => {
      store.set('key', 'value');
      store.applyDelete('key');
      expect(store.get('key')).toBeUndefined();
    });
  });

  describe('applySnapshot', () => {
    it('replaces all entries', () => {
      store.set('old', 'data');

      store.applySnapshot({
        entries: [
          ['a', { value: 1 }],
          ['b', { value: 2, expiresAt: Date.now() + 60_000 }],
        ],
        tagTimestamps: [],
      });

      expect(store.get('old')).toBeUndefined();
      expect(store.get('a')).toBe(1);
      expect(store.get('b')).toBe(2);
    });

    it('skips expired entries in snapshot', () => {
      store.applySnapshot({
        entries: [
          ['fresh', { value: 'yes' }],
          ['stale', { value: 'no', expiresAt: Date.now() - 1000 }],
        ],
        tagTimestamps: [],
      });

      expect(store.get('fresh')).toBe('yes');
      expect(store.has('stale')).toBe(false);
    });

    it('restores tag timestamps', () => {
      store.applySnapshot({
        entries: [],
        tagTimestamps: [
          ['tag-a', 1000],
          ['tag-b', 2000],
        ],
      });

      expect(store.getTagExpiration(['tag-a'])).toBe(1000);
      expect(store.getTagExpiration(['tag-b'])).toBe(2000);
      expect(store.getTagExpiration(['tag-a', 'tag-b'])).toBe(2000);
    });
  });

  describe('serialize', () => {
    it('exports all non-expired entries', () => {
      store.set('a', 1);
      store.set('b', 2, Date.now() + 60_000);
      store.set('expired', 3, Date.now() + 500);

      vi.advanceTimersByTime(501);

      const snapshot = store.serialize();
      expect(snapshot.entries).toHaveLength(2);

      const keys = snapshot.entries.map(([k]) => k);
      expect(keys).toContain('a');
      expect(keys).toContain('b');
      expect(keys).not.toContain('expired');
    });

    it('returns empty snapshot for empty store', () => {
      const snapshot = store.serialize();
      expect(snapshot.entries).toEqual([]);
      expect(snapshot.tagTimestamps).toEqual([]);
    });

    it('includes tag timestamps', () => {
      store.invalidateTag('tag-a');
      vi.advanceTimersByTime(100);
      store.invalidateTag('tag-b');

      const snapshot = store.serialize();
      const tsMap = new Map(snapshot.tagTimestamps);
      expect(tsMap.has('tag-a')).toBe(true);
      expect(tsMap.has('tag-b')).toBe(true);
      const tsA = tsMap.get('tag-a') ?? 0;
      const tsB = tsMap.get('tag-b') ?? 0;
      expect(tsB).toBeGreaterThan(tsA);
    });
  });

  describe('tags', () => {
    it('set() with tags creates tag index entries', () => {
      store.set('config:proj1:hostA', 'val1', undefined, ['project:proj1']);
      store.set('config:proj1:hostB', 'val2', undefined, ['project:proj1']);
      expect(store.get('config:proj1:hostA')).toBe('val1');
      expect(store.get('config:proj1:hostB')).toBe('val2');
    });

    it('invalidateTag() deletes all keys with that tag', () => {
      store.set('a', 1, undefined, ['group']);
      store.set('b', 2, undefined, ['group']);
      store.set('c', 3); // no tag
      store.invalidateTag('group');
      expect(store.get('a')).toBeUndefined();
      expect(store.get('b')).toBeUndefined();
      expect(store.get('c')).toBe(3);
    });

    it('invalidateTag() returns the list of deleted keys', () => {
      store.set('x', 1, undefined, ['t']);
      store.set('y', 2, undefined, ['t']);
      const deleted = store.invalidateTag('t');
      expect(deleted).toHaveLength(2);
      expect(deleted).toContain('x');
      expect(deleted).toContain('y');
    });

    it('invalidateTag() for unknown tag returns empty array', () => {
      expect(store.invalidateTag('nonexistent')).toEqual([]);
    });

    it('overwriting a key updates tag associations', () => {
      store.set('key', 1, undefined, ['old-tag']);
      store.set('key', 2, undefined, ['new-tag']);

      // Old tag should no longer have the key
      expect(store.invalidateTag('old-tag')).toEqual([]);
      // New tag should have the key
      expect(store.invalidateTag('new-tag')).toEqual(['key']);
    });

    it('delete() cleans up tag index', () => {
      store.set('key', 1, undefined, ['tag1']);
      store.delete('key');
      expect(store.invalidateTag('tag1')).toEqual([]);
    });

    it('clear() cleans up tag index', () => {
      store.set('a', 1, undefined, ['tag1']);
      store.set('b', 2, undefined, ['tag1']);
      store.clear();
      expect(store.invalidateTag('tag1')).toEqual([]);
    });

    it('serialize() / applySnapshot() round-trips tags', () => {
      store.set('a', 1, undefined, ['group']);
      store.set('b', 2, undefined, ['group', 'extra']);

      const snapshot = store.serialize();
      expect(snapshot.entries.find(([k]) => k === 'a')?.[1].tags).toEqual(['group']);
      expect(snapshot.entries.find(([k]) => k === 'b')?.[1].tags).toEqual(['group', 'extra']);

      const store2 = new CacheStore({ maxEntries: 100 });
      store2.applySnapshot(snapshot);
      expect(store2.get('a')).toBe(1);
      expect(store2.get('b')).toBe(2);

      // Tags should be functional after snapshot
      const deleted = store2.invalidateTag('group');
      expect(deleted).toHaveLength(2);
      expect(store2.get('a')).toBeUndefined();
      expect(store2.get('b')).toBeUndefined();
      store2.destroy();
    });

    it('LRU eviction cleans up tag index', () => {
      const small = new CacheStore({ maxEntries: 2 });

      small.set('a', 1, undefined, ['tag']);
      vi.advanceTimersByTime(10);
      small.set('b', 2, undefined, ['tag']);
      vi.advanceTimersByTime(10);

      // Evicts 'a' (oldest)
      small.set('c', 3);
      expect(small.get('a')).toBeUndefined();

      // Tag should only have 'b' now
      const deleted = small.invalidateTag('tag');
      expect(deleted).toEqual(['b']);
      small.destroy();
    });

    it('sweep cleans up tag index for expired entries', () => {
      store.set('expires', 1, Date.now() + 30_000, ['tag']);
      store.set('stays', 2, undefined, ['tag']);

      // Advance past TTL
      vi.advanceTimersByTime(31_000);
      // Advance to sweep interval (60s)
      vi.advanceTimersByTime(30_000);

      // Only 'stays' should remain in the tag
      const deleted = store.invalidateTag('tag');
      expect(deleted).toEqual(['stays']);
    });

    it('key with multiple tags is removed from all tag sets on delete', () => {
      store.set('key', 1, undefined, ['tag1', 'tag2', 'tag3']);
      store.delete('key');
      expect(store.invalidateTag('tag1')).toEqual([]);
      expect(store.invalidateTag('tag2')).toEqual([]);
      expect(store.invalidateTag('tag3')).toEqual([]);
    });
  });

  describe('tag timestamps', () => {
    it('invalidateTag records a timestamp', () => {
      store.invalidateTag('tag-a');
      expect(store.getTagExpiration(['tag-a'])).toBeGreaterThan(0);
    });

    it('invalidateTag records timestamp even when no entries exist for the tag', () => {
      store.invalidateTag('empty-tag');
      expect(store.getTagExpiration(['empty-tag'])).toBeGreaterThan(0);
    });

    it('getTagExpiration returns max timestamp across tags', () => {
      store.applyTagTimestamp('tag-a', 1000);
      store.applyTagTimestamp('tag-b', 2000);
      store.applyTagTimestamp('tag-c', 1500);

      expect(store.getTagExpiration(['tag-a', 'tag-b', 'tag-c'])).toBe(2000);
    });

    it('getTagExpiration returns 0 for unknown tags', () => {
      expect(store.getTagExpiration(['unknown'])).toBe(0);
    });

    it('getTagExpiration returns 0 for empty array', () => {
      expect(store.getTagExpiration([])).toBe(0);
    });

    it('applyTagTimestamp sets timestamp without deleting entries', () => {
      store.set('key', 'value', undefined, ['tag']);
      store.applyTagTimestamp('tag', 5000);

      // Entry should still exist
      expect(store.get('key')).toBe('value');
      // Timestamp should be recorded
      expect(store.getTagExpiration(['tag'])).toBe(5000);
    });

    it('clear() resets tag timestamps', () => {
      store.invalidateTag('tag-a');
      expect(store.getTagExpiration(['tag-a'])).toBeGreaterThan(0);
      store.clear();
      expect(store.getTagExpiration(['tag-a'])).toBe(0);
    });

    it('destroy() resets tag timestamps', () => {
      store.invalidateTag('tag-a');
      expect(store.getTagExpiration(['tag-a'])).toBeGreaterThan(0);
      store.destroy();
      expect(store.getTagExpiration(['tag-a'])).toBe(0);
    });
  });

  describe('destroy', () => {
    it('clears entries and stops timer', () => {
      store.set('key', 'value');
      store.destroy();
      expect(store.stats().size).toBe(0);
    });
  });

  describe('byte tracking', () => {
    it('tracks totalBytes across set/delete/clear', () => {
      store.set('a', 'hello');
      const bytesA = store.stats().totalBytes;
      expect(bytesA).toBeGreaterThan(0);

      store.set('b', 'world');
      const bytesAB = store.stats().totalBytes;
      expect(bytesAB).toBeGreaterThan(bytesA);

      store.delete('a');
      expect(store.stats().totalBytes).toBe(bytesAB - bytesA);

      store.clear();
      expect(store.stats().totalBytes).toBe(0);
    });

    it('evicts by maxMemorySize when set', () => {
      // Each entry ~5-7 bytes; set a very small maxMemorySize to force eviction
      const small = new CacheStore({ maxEntries: 100, maxMemorySize: 20 });

      small.set('a', 'hello');
      vi.advanceTimersByTime(10);
      small.set('b', 'world');
      vi.advanceTimersByTime(10);

      // Adding a third entry that pushes past 20 bytes should evict 'a'
      small.set('c', 'foo!!');
      expect(small.get('a')).toBeUndefined();
      expect(small.stats().totalBytes).toBeLessThanOrEqual(20);

      small.destroy();
    });

    it('evicts multiple entries to fit large new entry', () => {
      const small = new CacheStore({ maxEntries: 100, maxMemorySize: 50 });

      small.set('a', 'x');
      vi.advanceTimersByTime(10);
      small.set('b', 'y');
      vi.advanceTimersByTime(10);
      small.set('c', 'z');
      vi.advanceTimersByTime(10);

      // Large entry that requires evicting multiple small entries
      small.set('big', 'a'.repeat(40));
      expect(small.stats().totalBytes).toBeLessThanOrEqual(50);
      expect(small.get('big')).toBe('a'.repeat(40));

      small.destroy();
    });

    it('byte-based and entry-count limits work together', () => {
      const small = new CacheStore({ maxEntries: 3, maxMemorySize: 1000 });

      small.set('a', 'hello');
      vi.advanceTimersByTime(10);
      small.set('b', 'world');
      vi.advanceTimersByTime(10);
      small.set('c', 'third');
      vi.advanceTimersByTime(10);

      // Entry count limit (3) should trigger eviction even though byte limit is high
      small.set('d', 'four');
      expect(small.get('a')).toBeUndefined();
      expect(small.stats().size).toBe(3);

      small.destroy();
    });

    it('byteSize appears in stats()', () => {
      store.set('key', 'hello');
      const stats = store.stats();
      expect(stats.totalBytes).toBeGreaterThan(0);
      expect(typeof stats.totalBytes).toBe('number');
    });
  });

  describe('precomputedByteSize', () => {
    it('uses precomputedByteSize when provided', () => {
      store.set('key', 'hello', undefined, undefined, 42);
      // totalBytes should reflect the provided size, not the actual serialized size
      expect(store.stats().totalBytes).toBe(42);
    });

    it('falls back to serialization when precomputedByteSize not provided', () => {
      store.set('key', 'hello');
      // Should compute size from serialization — will be > 0
      expect(store.stats().totalBytes).toBeGreaterThan(0);
    });
  });

  describe('incr', () => {
    it('on missing key returns delta (default 1) and creates the entry', () => {
      expect(store.incr('counter')).toBe(1);
      expect(store.get('counter')).toBe(1);
      expect(store.has('counter')).toBe(true);
    });

    it('on missing key with explicit delta returns and stores delta', () => {
      expect(store.incr('counter', 5)).toBe(5);
      expect(store.get('counter')).toBe(5);
    });

    it('on existing numeric key returns previous + delta', () => {
      store.incr('counter');
      store.incr('counter');
      expect(store.incr('counter')).toBe(3);
      expect(store.get('counter')).toBe(3);
    });

    it('with explicit delta increments by that amount', () => {
      store.incr('counter', 10);
      expect(store.incr('counter', 5)).toBe(15);
    });

    it('with negative delta decrements', () => {
      store.incr('counter', 10);
      expect(store.incr('counter', -3)).toBe(7);
      expect(store.get('counter')).toBe(7);
    });

    it('with delta=0 returns current value without changing it', () => {
      store.incr('counter', 5);
      expect(store.incr('counter', 0)).toBe(5);
      expect(store.get('counter')).toBe(5);
    });

    it('with delta=0 on missing key creates entry at 0', () => {
      expect(store.incr('counter', 0)).toBe(0);
      expect(store.get('counter')).toBe(0);
    });

    it('throws on non-numeric existing value', () => {
      store.set('key', 'not a number');
      expect(() => store.incr('key')).toThrow(/not a number/i);
    });

    it('throws on non-integer existing value', () => {
      store.set('key', 1.5);
      expect(() => store.incr('key')).toThrow(/integer/i);
    });

    it('throws on non-integer delta', () => {
      expect(() => store.incr('key', 1.5)).toThrow(/integer/i);
    });

    it('throws on NaN delta', () => {
      expect(() => store.incr('key', NaN)).toThrow();
    });

    it('throws on Infinity delta', () => {
      expect(() => store.incr('key', Infinity)).toThrow();
    });

    it('expiresAtIfNew on missing key sets expiry', () => {
      const expiresAt = Date.now() + 60_000;
      store.incr('counter', 1, expiresAt);

      vi.advanceTimersByTime(59_000);
      expect(store.get('counter')).toBe(1);

      vi.advanceTimersByTime(2_000);
      expect(store.get('counter')).toBeUndefined();
    });

    it('expiresAtIfNew on existing key does NOT change existing expiry', () => {
      const originalExpiry = Date.now() + 30_000;
      store.set('counter', 1, originalExpiry);

      // Try to extend with a much longer ttl — should be ignored
      const longerExpiry = Date.now() + 600_000;
      store.incr('counter', 1, longerExpiry);

      // Should still expire at the original time
      vi.advanceTimersByTime(31_000);
      expect(store.get('counter')).toBeUndefined();
    });

    it('without expiresAtIfNew on missing key creates entry with no expiry', () => {
      store.incr('counter');
      vi.advanceTimersByTime(3_600_000);
      expect(store.get('counter')).toBe(1);
    });

    it('treats an expired key as missing (fresh start with delta + expiresAtIfNew)', () => {
      store.set('counter', 99, Date.now() + 1000);
      vi.advanceTimersByTime(1001);

      // Old entry is expired — incr should start fresh
      expect(store.incr('counter', 5)).toBe(5);
      expect(store.get('counter')).toBe(5);
    });

    it('preserves existing tags on subsequent incr', () => {
      store.set('counter', 1, undefined, ['rl', 'user:42']);
      store.incr('counter');
      store.incr('counter');

      // Tags should still resolve the key
      const deleted = store.invalidateTag('rl');
      expect(deleted).toEqual(['counter']);
    });

    it('turns a set() entry into a counter that no longer competes for LRU space', () => {
      const small = new CacheStore({ maxEntries: 2 });

      small.set('counter', 0);
      vi.advanceTimersByTime(10);
      small.incr('counter');
      vi.advanceTimersByTime(10);

      small.set('a', 1);
      vi.advanceTimersByTime(10);
      small.set('b', 2);
      vi.advanceTimersByTime(10);
      expect(small.get('a')).toBe(1); // counter does not use one of the two slots
      vi.advanceTimersByTime(10);

      small.set('c', 3);
      expect(small.get('b')).toBeUndefined();
      expect(small.get('counter')).toBe(1);

      small.destroy();
    });

    it('byte accounting stays bounded across many incrs (no per-incr leak)', () => {
      store.incr('counter');
      expect(store.stats().totalBytes).toBeGreaterThan(0);

      for (let i = 0; i < 100; i++) store.incr('counter');

      // One entry holding a single integer — bytes must stay bounded by a
      // small constant (V8-serialized integer), not grow per-incr.
      const after = store.stats().totalBytes;
      expect(after).toBeLessThan(32);
      expect(store.get('counter')).toBe(101);
      expect(store.stats().size).toBe(1);
    });

    it('returned value matches stored value (post-increment, not pre)', () => {
      store.incr('counter', 7);
      const returned = store.incr('counter', 3);
      expect(returned).toBe(10);
      expect(store.get('counter')).toBe(returned);
    });
  });

  describe('onEvict callback', () => {
    it('calls onEvict with lru reason on eviction', () => {
      const evicted: Array<{ key: string; reason: string }> = [];
      const small = new CacheStore({ maxEntries: 2 }, (key, _entry, reason) => {
        evicted.push({ key, reason });
      });

      small.set('a', 1);
      vi.advanceTimersByTime(10);
      small.set('b', 2);
      vi.advanceTimersByTime(10);

      // This triggers eviction of 'a'
      small.set('c', 3);
      expect(evicted).toHaveLength(1);
      expect(evicted[0]).toEqual({ key: 'a', reason: 'lru' });

      small.destroy();
    });

    it('calls onEvict with expired reason on sweep', () => {
      const evicted: Array<{ key: string; reason: string }> = [];
      const s = new CacheStore({ maxEntries: 100 }, (key, _entry, reason) => {
        evicted.push({ key, reason });
      });

      s.set('expires', 'val', Date.now() + 30_000);
      s.set('stays', 'val2');

      // Advance past TTL + sweep interval
      vi.advanceTimersByTime(61_000);

      expect(evicted).toHaveLength(1);
      expect(evicted[0]).toEqual({ key: 'expires', reason: 'expired' });

      s.destroy();
    });
  });
});
