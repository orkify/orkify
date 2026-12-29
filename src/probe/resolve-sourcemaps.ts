import { extractContext } from '@orkify/next/utils';
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { type RawSourceMap, SourceMapConsumer } from 'source-map-js';
import type { SourceContextFrame } from '../types/index.js';
import { TELEMETRY_MAX_SOURCE_FRAMES } from '../constants.js';
import { PRIVATE_SOURCEMAP_DIR } from '../deploy/sourcemaps.js';

interface TopFrame {
  file: string;
  line: number;
  column: number;
}

interface ResolveResult {
  sourceContext: null | SourceContextFrame[];
  topFrame: null | TopFrame;
  resolvedFunctionName: null | string;
  resolved: boolean;
}

const SOURCEMAP_URL_RE = /\/[/*]#\s*sourceMappingURL=(\S+)\s*(?:\*\/)?$/;

/**
 * Protocol prefixes used by bundlers in source map `sources` entries.
 * Turbopack (Next 16 default) writes `turbopack:///[project]/src/app/page.tsx`
 * for app code — strip through `[project]/` so the path is project-relative.
 */
const SOURCE_PROTOCOL_RE =
  /^(?:webpack:\/\/\/|webpack-internal:\/\/\/|webpack:\/\/[^/]*\/|vite-[\w-]+:\/\/|turbopack:\/\/\/(?:\[project\]\/)?)/;

/** Max bytes to read from the tail of a file to find sourceMappingURL. */
const TAIL_BYTES = 512;

// Reading and parsing a map blocks the daemon, and errors can arrive in bursts. So
// parsed maps are kept, and there are limits for the size of a file and for the time
// spent on one error.
export const MAX_FILE_BYTES = 32 * 1024 * 1024;
export const MAX_CACHED_MAPS = 16;
/** Estimated memory of all cached maps. A larger map is parsed for each error. */
export const MAX_CACHED_BYTES = 160 * 1024 * 1024;
/** Heap used per character of `mappings` once decoded; measured 14 to 18. */
export const BYTES_PER_MAPPING_CHAR = 16;
const MAX_CACHED_REFERENCES = 256;
/** Once an error took this long, no more files are loaded for it. Cached maps still apply. */
const LOAD_BUDGET_MS = 250;
/** Free the memory when errors stop. */
const CACHE_IDLE_MS = 10 * 60 * 1000;

/** Cached values belong to one version of a file: a deploy can replace it under the same path. */
interface CacheEntry<T> {
  bytes: number;
  value: T;
  version: string;
}

/** Results of reading a file. Least recently used first. */
class FileCache<T> {
  private entries = new Map<string, CacheEntry<T>>();
  private bytes = 0;

  constructor(
    private maxEntries: number,
    private maxBytes = Infinity,
    private extraBytes: (value: T) => number = () => 0
  ) {}

  /** The cached value for `file`, or what `load` returns. `undefined` if it is too large or too late. */
  get(file: string, deadline: number, load: () => T): T | undefined {
    const stats = statSync(file);
    const version = `${stats.ino}:${stats.mtimeMs}:${stats.size}`;
    let entry = this.entries.get(file);
    if (entry) this.remove(file, entry);

    if (entry?.version !== version) {
      const loadable = stats.isFile() && stats.size <= MAX_FILE_BYTES;
      if (!loadable || performance.now() > deadline) return undefined;
      const value = load();
      entry = { bytes: stats.size + this.extraBytes(value), value, version };
    }

    this.entries.set(file, entry);
    this.bytes += entry.bytes;
    for (const [oldest, oldEntry] of this.entries) {
      if (this.entries.size <= this.maxEntries && this.bytes <= this.maxBytes) break;
      this.remove(oldest, oldEntry);
    }
    return entry.value;
  }

  clear(): void {
    this.entries.clear();
    this.bytes = 0;
  }

  private remove(file: string, entry: CacheEntry<T>): void {
    this.entries.delete(file);
    this.bytes -= entry.bytes;
  }
}

interface ParsedMap {
  consumer: SourceMapConsumer;
  mappingChars: number;
}

/** Length of the encoded mappings, also of a map that consists of sections. */
function countMappingChars(map: { mappings?: string; sections?: { map: RawSourceMap }[] }): number {
  if (!map.sections) return map.mappings?.length ?? 0;
  return map.sections.reduce((sum, section) => sum + (section.map.mappings?.length ?? 0), 0);
}

type MapReference = 'inline' | { path: string };

/** File with the map (a `.map`, or a bundle with an inline map) → parsed map, null if it is broken. */
const mapCache = new FileCache<null | ParsedMap>(
  MAX_CACHED_MAPS,
  MAX_CACHED_BYTES,
  (map) => (map?.mappingChars ?? 0) * BYTES_PER_MAPPING_CHAR
);
/** Bundle that had to be read completely to look for its map → where the map is. */
const referenceCache = new FileCache<MapReference | null>(MAX_CACHED_REFERENCES);
let idleTimer: NodeJS.Timeout | undefined;

function keepCacheAlive(): void {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(clearSourceMapCache, CACHE_IDLE_MS);
  idleTimer.unref();
}

export function clearSourceMapCache(): void {
  mapCache.clear();
  referenceCache.clear();
}

/** Parse the map in `file`. `read` returns its JSON. */
function loadConsumer(
  file: string,
  deadline: number,
  read: () => null | RawSourceMap
): null | SourceMapConsumer {
  const load = () => {
    try {
      const map = read();
      if (!map) return null;
      const consumer = new SourceMapConsumer(map);
      // Decodes the mappings now, so that it counts towards the budget
      consumer.originalPositionFor({ line: 1, column: 0 });
      return { consumer, mappingChars: countMappingChars(map) };
    } catch {
      return null; // remembered, so a broken map is not parsed again
    }
  };
  return mapCache.get(file, deadline, load)?.consumer ?? null;
}

function readInlineSourceMap(file: string): null | RawSourceMap {
  const url = scanForSourceMapUrl(readFileSync(file, 'utf8'));
  return url ? parseInlineSourceMap(url) : null;
}

/**
 * Parse a base64-encoded inline source map from a data: URL.
 * Returns the parsed JSON object, or null if parsing fails.
 */
function parseInlineSourceMap(dataUrl: string): null | RawSourceMap {
  try {
    const base64Idx = dataUrl.indexOf('base64,');
    if (base64Idx === -1) return null;
    const raw = Buffer.from(dataUrl.slice(base64Idx + 7), 'base64').toString('utf8');
    return JSON.parse(raw) as RawSourceMap;
  } catch {
    return null;
  }
}

/**
 * Scan lines (newest-first) for a sourceMappingURL comment.
 * Returns the URL string or null.
 */
function scanForSourceMapUrl(content: string): null | string {
  const lines = content.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const match = lines[i].match(SOURCEMAP_URL_RE);
    if (match) return match[1];
  }
  return null;
}

function toReference(filePath: string, url: null | string): MapReference | null {
  if (!url) return null;
  if (url.startsWith('data:')) return 'inline';
  // External .map file
  return { path: isAbsolute(url) ? url : join(dirname(filePath), url) };
}

function findSourceMap(filePath: string, deadline: number): MapReference | null {
  try {
    const stat = statSync(filePath);
    const size = stat.size;
    if (size === 0) return null;

    // Read only the tail of the file first (sourceMappingURL is always at the end).
    // This is enough for external .map references (~40 chars).
    const readSize = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(readSize);
    const fd = openSync(filePath, 'r');
    try {
      readSync(fd, buf, 0, readSize, size - readSize);
    } finally {
      closeSync(fd);
    }

    const url = scanForSourceMapUrl(buf.toString('utf8'));
    if (url || readSize === size) return toReference(filePath, url);

    // If no match in the tail but we didn't read the whole file, the comment
    // might be a long inline data: URL whose "//# sourceMappingURL=" prefix
    // falls outside our 512-byte window. Fall back to full read.
    const load = () => toReference(filePath, scanForSourceMapUrl(readFileSync(filePath, 'utf8')));
    return referenceCache.get(filePath, deadline, load) ?? null;
  } catch {
    return null;
  }
}

const NEXT_STATIC_SEGMENT = `${sep}.next${sep}static${sep}`;
const STANDALONE_SUFFIX = `${sep}.next${sep}standalone`;

/**
 * Look a Next.js browser chunk's map up in the release's private source map
 * directory (populated by `orkify deploy`, see deploy/sourcemaps.ts):
 * `<root>/.next/static/chunks/x.js` → `<root>/.orkify/sourcemaps/chunks/x.js.map`.
 * For the standalone server, `<root>` is `.next/standalone` and the maps live
 * in the release root two levels up.
 */
function findPrivateSourceMap(filePath: string): null | string {
  const file = resolve(filePath);
  const idx = file.lastIndexOf(NEXT_STATIC_SEGMENT);
  if (idx === -1) return null;

  const appRoot = file.slice(0, idx);
  const rel = file.slice(idx + NEXT_STATIC_SEGMENT.length) + '.map';
  const roots = [appRoot];
  if (appRoot.endsWith(STANDALONE_SUFFIX)) roots.push(appRoot.slice(0, -STANDALONE_SUFFIX.length));

  for (const root of roots) {
    const candidate = join(root, PRIVATE_SOURCEMAP_DIR, rel);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Strip bundler protocol prefixes from source paths.
 * e.g. "webpack:///src/app.ts" → "src/app.ts"
 *      "webpack-internal:///./src/app.ts" → "./src/app.ts"
 *      "vite-node:///src/app.ts" → "src/app.ts"
 */
function stripSourceProtocol(source: string): string {
  return source.replace(SOURCE_PROTOCOL_RE, '');
}

/**
 * Resolve a source file path for display.
 *
 * For standalone bundler output (webpack/vite), `join(mapDir, source)` typically
 * points to the real file. For Next.js, the source is relative to the project
 * root (e.g. "src/app/page.tsx") but the .map lives deep inside .next/, so the
 * naive join produces a wrong path. We walk up from the map directory looking
 * for a package.json (project root marker) and resolve relative to that.
 */
function resolveDisplayPath(cleanSource: string, mapDir: string): string {
  if (isAbsolute(cleanSource)) return cleanSource;

  // Fast path: source exists relative to the map directory (standalone bundles)
  const naiveJoin = join(mapDir, cleanSource);
  if (existsSync(naiveJoin)) return naiveJoin;

  // Walk up to find the project root (package.json), then resolve relative to it
  let dir = mapDir;
  const root = dirname(dir) === dir ? dir : '/'; // filesystem root
  while (dir !== root) {
    if (existsSync(join(dir, 'package.json'))) {
      const candidate = join(dir, cleanSource);
      if (existsSync(candidate)) return candidate;
    }
    dir = dirname(dir);
  }

  // Fallback: return the clean relative source as-is (still readable)
  return cleanSource;
}

/**
 * Try to resolve a single frame using its source map.
 * Returns the resolved frame or null if resolution fails.
 */
function resolveFrame(
  frame: SourceContextFrame,
  deadline: number
): null | { frame: SourceContextFrame; functionName: null | string } {
  // Find the source map: the release's private map dir first (maps taken off
  // the public path at deploy), then the file's own reference / inline map.
  const privateMap = findPrivateSourceMap(frame.file);
  const reference = privateMap ? { path: privateMap } : findSourceMap(frame.file, deadline);
  let consumer: null | SourceMapConsumer = null;
  let mapDir = dirname(frame.file);

  if (reference === 'inline') {
    consumer = loadConsumer(frame.file, deadline, () => readInlineSourceMap(frame.file));
  }
  if (!consumer) {
    // External .map file, or as a fallback <file>.map
    const path = reference && reference !== 'inline' ? reference.path : frame.file + '.map';
    if (!existsSync(path)) return null;
    mapDir = dirname(path);
    consumer = loadConsumer(path, deadline, () => JSON.parse(readFileSync(path, 'utf8')));
  }
  if (!consumer) return null;

  // Resolve the original position
  const pos = consumer.originalPositionFor({
    line: frame.line,
    column: Math.max(0, (frame.column || 1) - 1),
  });

  if (!pos.source || !pos.line) return null;

  // Strip bundler protocol prefixes (webpack:///, vite-node://, etc.)
  const cleanSource = stripSourceProtocol(pos.source);

  // Get source content — prefer sourcesContent from the map, fall back to disk
  let sourceContent: null | string = null;
  try {
    sourceContent = consumer.sourceContentFor(pos.source);
  } catch {
    // Not available in sourcesContent
  }

  if (!sourceContent) {
    // Try reading from disk using the cleaned source path
    const displayPath = resolveDisplayPath(cleanSource, mapDir);
    try {
      if (statSync(displayPath).size > MAX_FILE_BYTES) return null;
      sourceContent = readFileSync(displayPath, 'utf8');
    } catch {
      return null;
    }
  }

  const context = extractContext(sourceContent, pos.line);
  if (!context) return null;

  // Resolve the display file path from the cleaned source
  const file = resolveDisplayPath(cleanSource, mapDir);

  return {
    frame: {
      file,
      line: pos.line,
      column: (pos.column ?? 0) + 1,
      pre: context.pre,
      target: context.target,
      post: context.post,
    },
    functionName: pos.name || null,
  };
}

/**
 * Resolve source maps for all frames in an error's source context.
 *
 * For each frame, attempts to find and parse the corresponding .map file,
 * then replaces the minified location with the original source location.
 * Frames that can't be resolved are kept as-is, and so are frames whose map is
 * too large or could not be loaded in time. The next error finds more maps cached.
 *
 * Returns the resolved function name from the source map (if available)
 * so the caller can use it for fingerprinting.
 */
export function resolveSourceMaps(
  sourceContext: null | SourceContextFrame[],
  topFrame: null | TopFrame
): ResolveResult {
  if (!sourceContext || sourceContext.length === 0) {
    return { sourceContext, topFrame, resolvedFunctionName: null, resolved: false };
  }

  try {
    keepCacheAlive();
    const deadline = performance.now() + LOAD_BUDGET_MS;
    const resolvedFrames: SourceContextFrame[] = [];
    let anyResolved = false;
    let resolvedTopFrame: null | TopFrame = null;
    let resolvedFunctionName: null | string = null;

    for (const [i, frame] of sourceContext.entries()) {
      try {
        // Frames beyond the limit are not sent
        const result = i < TELEMETRY_MAX_SOURCE_FRAMES ? resolveFrame(frame, deadline) : null;
        if (result) {
          resolvedFrames.push(result.frame);
          anyResolved = true;
          if (!resolvedTopFrame) {
            resolvedTopFrame = {
              file: result.frame.file,
              line: result.frame.line,
              column: result.frame.column,
            };
            resolvedFunctionName = result.functionName;
          }
        } else {
          resolvedFrames.push(frame);
        }
      } catch {
        // Per-frame try/catch: one bad frame doesn't block others
        resolvedFrames.push(frame);
      }
    }

    if (!anyResolved) {
      return { sourceContext, topFrame, resolvedFunctionName: null, resolved: false };
    }

    return {
      sourceContext: resolvedFrames,
      topFrame: resolvedTopFrame ?? topFrame,
      resolvedFunctionName,
      resolved: true,
    };
  } catch {
    // Never crash the daemon — return original data
    return { sourceContext, topFrame, resolvedFunctionName: null, resolved: false };
  }
}
