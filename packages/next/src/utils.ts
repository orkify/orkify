/**
 * Browser stack frame parsing — extracted from probe/parse-frames.ts.
 * Only the browser-specific logic needed by the error handler.
 */

import { resolve } from 'node:path';

export interface StackFrame {
  file: string;
  line: number;
  column: number;
}

/** Largest line or column of a frame. No source file comes near it. */
const MAX_POSITION = 10_000_000;

/**
 * Read `file:line:column` from a V8 stack line such as `at fn (file:1:2)`.
 * Takes the line apart step by step: anyone can send a stack, and one regex for
 * the whole line needs minutes for a line with many spaces.
 */
export function parseFrameLocation(line: string): null | StackFrame {
  const position = /:(\d+):(\d+)\)?$/.exec(line);
  if (!position) return null;
  const head = line.slice(0, position.index);
  const at = head.search(/at\s/);
  if (at === -1) return null;

  // The file follows the first word, if there is one, and an optional "("
  const rest = head.slice(at + 2).trimStart();
  const gap = rest.search(/\s/);
  const location = (gap === -1 ? '' : rest.slice(gap).trimStart()) || rest;
  const file = location.replace(/^\(/, '');
  if (!file) return null;
  const lineNumber = parseInt(position[1], 10);
  const column = parseInt(position[2], 10);
  if (lineNumber > MAX_POSITION || column > MAX_POSITION) return null;
  return { file, line: lineNumber, column };
}

/** URL schemes that indicate browser internals (skipped). */
const BROWSER_INTERNAL_RE =
  /^(?:chrome-extension|moz-extension|safari-extension|about|blob|data):/i;

/**
 * Map a browser URL to a local file path.
 * Strips the origin, maps Next.js `/_next/static/` to `.next/static/`,
 * and resolves the path against the working directory.
 * Returns null for unmappable URLs.
 */
export function mapBrowserUrlToPath(url: string, cwd: string): null | string {
  if (BROWSER_INTERNAL_RE.test(url)) return null;

  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return null;
  }

  // Next.js: /_next/static/ → .next/static/
  if (pathname.startsWith('/_next/')) {
    return resolve(cwd, '.next' + pathname.slice(6));
  }

  // Generic: resolve pathname against cwd
  const relative = pathname.slice(1);
  if (!relative) return null;
  return resolve(cwd, relative);
}

/**
 * Parse stack frames from a browser Error.stack string.
 * Expects V8 format (Chrome stacks or pre-normalized Firefox/Safari stacks).
 * Maps http/https URLs to local file paths using Next.js conventions.
 */
export function parseBrowserFrames(stack: string, cwd: string): StackFrame[] {
  const frames: StackFrame[] = [];
  if (!stack) return frames;

  for (const line of stack.split('\n')) {
    const location = parseFrameLocation(line);
    if (!location) continue;

    const rawFile = location.file;

    // Handle http/https URLs (browser stack traces)
    if (rawFile.startsWith('http://') || rawFile.startsWith('https://')) {
      const file = mapBrowserUrlToPath(rawFile, cwd);
      if (!file) continue;
      if (file.includes('node_modules')) continue;
      frames.push({ ...location, file });
      if (frames.length >= 10) break;
      continue;
    }

    // Skip browser internals and other URL schemes
    if (BROWSER_INTERNAL_RE.test(rawFile)) continue;
    if (rawFile.startsWith('node:') || rawFile.includes('node_modules')) continue;

    frames.push(location);
    if (frames.length >= 10) break;
  }

  return frames;
}

/**
 * Extract source context lines around a target line number.
 * Returns 5 lines before, the target line, and 5 lines after.
 */
export function extractContext(
  source: string,
  line: number
): null | { pre: string[]; target: string; post: string[] } {
  const lines = source.split('\n');
  if (line < 1 || line > lines.length) return null;

  const start = Math.max(0, line - 6);
  const end = Math.min(lines.length, line + 5);

  return {
    pre: lines.slice(start, line - 1),
    target: lines[line - 1] || '',
    post: lines.slice(line, end),
  };
}
