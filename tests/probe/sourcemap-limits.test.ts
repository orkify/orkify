import type * as fs from 'node:fs';
import {
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SourceMapConsumer } from 'source-map-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SourceContextFrame } from '../../src/types/index.js';
import {
  BYTES_PER_MAPPING_CHAR,
  clearSourceMapCache,
  MAX_CACHED_BYTES,
  MAX_CACHED_MAPS,
  MAX_FILE_BYTES,
  resolveSourceMaps,
} from '../../src/probe/resolve-sourcemaps.js';

// Count what is read and parsed
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});
vi.mock('source-map-js', async (importOriginal) => {
  const actual = await importOriginal<{ SourceMapConsumer: new (map: unknown) => object }>();
  return {
    ...actual,
    SourceMapConsumer: vi.fn(function (map: unknown) {
      return new actual.SourceMapConsumer(map);
    }),
  };
});

const parse = vi.mocked(SourceMapConsumer);
const readFile = vi.mocked(readFileSync);

describe('limits of source map resolution', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'orkify-map-limits-'));
    clearSourceMapCache();
    parse.mockClear();
    readFile.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    clearSourceMapCache();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Maps line 1, column 1 of the bundle to line 2 of `source`. */
  function mapFor(source: string, moreMappings = ''): string {
    const map = {
      version: 3,
      sources: [source],
      sourcesContent: [`// first\nthrow ${source};\n// last`],
      mappings: `AACA;${moreMappings}`,
    };
    return JSON.stringify(map);
  }

  function bundle(name: string, map = mapFor(`${name}.ts`)): string {
    const file = join(dir, `${name}.js`);
    writeFileSync(file, `minified();\n//# sourceMappingURL=${name}.js.map`);
    writeFileSync(`${file}.map`, map);
    return file;
  }

  function frame(file: string): SourceContextFrame {
    return { file, line: 1, column: 1, pre: [], target: 'minified();', post: [] };
  }

  /** The source line of each frame after resolution. */
  function resolveTargets(...files: string[]): string[] {
    const { sourceContext } = resolveSourceMaps(files.map(frame), null);
    return (sourceContext ?? []).map((f) => f.target);
  }

  it('parses a map once for several errors', () => {
    const file = bundle('a');
    for (let i = 0; i < 3; i++)
      expect(resolveTargets(file, file)).toEqual(Array(2).fill('throw a.ts;'));
    expect(parse).toHaveBeenCalledTimes(1);
    expect(readFile).toHaveBeenCalledTimes(1);
  });

  it('reads a bundle with an inline map once for several errors', () => {
    const file = join(dir, 'inline.js');
    const url = `data:application/json;base64,${Buffer.from(mapFor('i.ts', ';'.repeat(2000))).toString('base64')}`;
    writeFileSync(file, `minified();\n//# sourceMappingURL=${url}`);

    expect(resolveTargets(file)).toEqual(['throw i.ts;']);
    readFile.mockClear();
    for (let i = 0; i < 3; i++)
      expect(resolveTargets(file, file)).toEqual(Array(2).fill('throw i.ts;'));
    expect(parse).toHaveBeenCalledTimes(1);
    expect(readFile).not.toHaveBeenCalled();
  });

  it('reads a bundle without a map once for several errors', () => {
    const file = join(dir, 'plain.js');
    writeFileSync(file, 'x'.repeat(5000));
    for (let i = 0; i < 3; i++)
      expect(resolveTargets(file, file)).toEqual(['minified();', 'minified();']);
    expect(readFile).toHaveBeenCalledTimes(1);
  });

  it('parses a broken map only once', () => {
    const file = bundle('broken', '{ not json');
    for (let i = 0; i < 3; i++) expect(resolveTargets(file)).toEqual(['minified();']);
    expect(readFile).toHaveBeenCalledTimes(1);
  });

  it('reads a map again after it has changed', () => {
    const file = bundle('app', mapFor('old1.ts'));
    expect(resolveTargets(file)).toEqual(['throw old1.ts;']);

    // Same size, other time
    writeFileSync(`${file}.map`, mapFor('new1.ts'));
    utimesSync(`${file}.map`, 1000, 1000);
    expect(resolveTargets(file)).toEqual(['throw new1.ts;']);

    // Another file with the same size and time, like in a release with fixed timestamps
    writeFileSync(join(dir, 'next.map'), mapFor('new2.ts'));
    utimesSync(join(dir, 'next.map'), 1000, 1000);
    expect(statSync(join(dir, 'next.map')).size).toBe(statSync(`${file}.map`).size);
    renameSync(join(dir, 'next.map'), `${file}.map`);
    expect(resolveTargets(file)).toEqual(['throw new2.ts;']);
  });

  it('skips a map that is too large without reading it', () => {
    const large = bundle('large');
    truncateSync(`${large}.map`, MAX_FILE_BYTES + 1);
    const small = bundle('small');

    expect(resolveTargets(large, small)).toEqual(['minified();', 'throw small.ts;']);
    expect(readFile.mock.calls.map(([path]) => path)).toEqual([`${small}.map`]);
  });

  it('skips a bundle that is too large to look for an inline map', () => {
    const file = join(dir, 'large.js');
    writeFileSync(file, '');
    truncateSync(file, MAX_FILE_BYTES + 1);
    expect(resolveTargets(file)).toEqual(['minified();']);
    expect(readFile).not.toHaveBeenCalled();
  });

  it('keeps the remaining frames unresolved when loading takes too long', () => {
    // Each time a map is read, 200 ms pass
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const names = ['a', 'b', 'c', 'd'];
    const files = names.map((name) => bundle(name));
    const read = readFile.getMockImplementation() as typeof readFileSync;
    readFile.mockImplementation(((...args: Parameters<typeof readFileSync>) => {
      now += 200;
      return read(...args);
    }) as typeof readFileSync);

    try {
      // `a` is cached by the time the budget is used up, so its second frame is resolved
      const first = resolveSourceMaps([...files, files[0]].map(frame), null);
      expect(first.resolved).toBe(true);
      expect(first.topFrame?.file).toBe('a.ts');
      expect(first.sourceContext?.map((f) => f.target)).toEqual([
        'throw a.ts;',
        'throw b.ts;',
        'minified();',
        'minified();',
        'throw a.ts;',
      ]);
      expect(first.sourceContext?.[2]).toEqual(frame(files[2]));

      // The next error continues where this one stopped
      expect(resolveTargets(...files)).toEqual(names.map((name) => `throw ${name}.ts;`));
    } finally {
      readFile.mockImplementation(read);
    }
  });

  it('forgets the least recently used map when there are too many', () => {
    const files = Array.from({ length: MAX_CACHED_MAPS + 1 }, (_, i) => bundle(`n${i}`));
    for (const file of files.slice(0, -1)) resolveTargets(file);
    resolveTargets(files[0]); // now `files[1]` is the oldest
    resolveTargets(files[MAX_CACHED_MAPS]);

    parse.mockClear();
    resolveTargets(files[0]);
    expect(parse).not.toHaveBeenCalled();
    resolveTargets(files[1]);
    expect(parse).toHaveBeenCalledTimes(1);
  });

  /** The same map as the only section of an indexed map. */
  function inSection(map: string): string {
    return `{"version":3,"sections":[{"offset":{"line":0,"column":0},"map":${map}}]}`;
  }

  it.each([
    ['plain', (map: string) => map],
    ['indexed', inSection],
  ])(
    'forgets the least recently used of %s maps that need too much memory',
    (_, wrap) => {
      // Together with the file size, each needs a bit less than half of the limit
      const more = ';'.repeat(MAX_CACHED_BYTES / 2 / (BYTES_PER_MAPPING_CHAR + 1) - 200);
      const [a, b] = ['a', 'b'].map((name) => bundle(name, wrap(mapFor(`${name}.ts`, more))));
      const small = bundle('small', mapFor('small.ts', ';'.repeat(1000)));
      for (const file of [a, b]) resolveTargets(file);

      parse.mockClear();
      for (const file of [a, b]) resolveTargets(file);
      expect(parse).not.toHaveBeenCalled();

      resolveTargets(small); // does not fit next to `a` and `b`
      parse.mockClear();
      resolveTargets(b);
      resolveTargets(small);
      expect(parse).not.toHaveBeenCalled();
      resolveTargets(a);
      expect(parse).toHaveBeenCalledTimes(1);
    },
    60_000
  );

  it('frees the maps when no errors arrive for a while', () => {
    vi.useFakeTimers();
    try {
      const file = bundle('a');
      resolveTargets(file);
      vi.advanceTimersByTime(9 * 60_000);
      resolveTargets(file);
      vi.advanceTimersByTime(9 * 60_000);
      resolveTargets(file);
      expect(parse).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(11 * 60_000);
      resolveTargets(file);
      expect(parse).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('handles errors with many frames in large maps quickly', () => {
    // 50,000 mappings in each of 10 maps
    const line = `AAAA${',CAAC'.repeat(999)}`;
    const files = Array.from({ length: 10 }, (_, i) => {
      return bundle(`f${i}`, mapFor(`f${i}.ts`, `${line};`.repeat(50)));
    });
    // 20 errors, each with a frame in every map
    const start = process.cpuUsage();
    for (let i = 0; i < 20; i++) resolveTargets(...files, ...files);
    const { system, user } = process.cpuUsage(start);

    expect(parse).toHaveBeenCalledTimes(10);
    expect((system + user) / 1000).toBeLessThan(20_000);
  }, 60_000);
});
