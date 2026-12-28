/**
 * Browser stacks come from anyone, and error messages can contain user input.
 * One regex per line used to block the process for minutes on a crafted line.
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseBrowserFrames, parseFrameLocation } from '../../packages/next/src/utils.js';
import { METRICS_PROBE_IMPORT } from '../../src/constants.js';
import { parseFunctionName } from '../../src/probe/compute-fingerprint.js';
import { parseUserFrames } from '../../src/probe/parse-frames.js';

/** The copy that runs inside managed processes, taken from the injected source. */
function loadProbeParser(): (stack: string) => unknown[] {
  const source = Buffer.from(METRICS_PROBE_IMPORT.split('base64,')[1], 'base64').toString();
  const start = source.indexOf('function _orkifyParseUserFrames');
  const end = source.indexOf('function _orkifyCaptureError');
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return new Function(
    'fileURLToPath',
    'resolvePath',
    `${source.slice(start, end)}; return _orkifyParseUserFrames;`
  )(fileURLToPath, resolve);
}

const probeParser = loadProbeParser();

const LONG = 32_000;
const CRAFTED = {
  spaces: `at ${' '.repeat(LONG)}x`,
  words: `at ${'a '.repeat(LONG / 2)}x`,
  'one long word': `at ${'a'.repeat(LONG)} x`,
  'many at': `${'at '.repeat(LONG / 3)}x`,
  positions: `at x${':1'.repeat(LONG / 2)}x`,
  digits: `at x:${'1'.repeat(LONG)}`,
  brackets: `at ${' ('.repeat(LONG / 2)}x`,
  'spaces before the file': `at a${' '.repeat(LONG)}/a/b.js:1:`,
};

describe('crafted stack lines', () => {
  const parsers: Record<string, (stack: string) => unknown> = {
    'browser reports': (s) => parseBrowserFrames(s, '/app'),
    daemon: (s) => parseUserFrames(s, '/app'),
    'function names': (s) => parseFunctionName(s, '/a/b.js', 1),
    'managed processes': probeParser,
  };
  for (const [parser, parse] of Object.entries(parsers)) {
    it.each(Object.entries(CRAFTED))(`${parser}: stays fast on %s`, (_name, line) => {
      const start = performance.now();
      parse(`Error: x\n${line}`);
      expect(performance.now() - start).toBeLessThan(1000);
    });
  }
});

describe('parseFrameLocation', () => {
  it.each([
    ['    at fn (/a/b.js:1:2)', '/a/b.js'],
    ['    at /a/b.js:1:2', '/a/b.js'],
    ['    at new Foo (/a/b.js:1:2)', 'Foo (/a/b.js'],
    ['    at fn (C:\\x\\y.js:1:2)', 'C:\\x\\y.js'],
    ['    at fn (webpack-internal:///(rsc)/./a.ts:1:2)', 'webpack-internal:///(rsc)/./a.ts'],
    ['    at fn (/a/b.js:7:1:2)', '/a/b.js:7'],
  ])('%s', (line, file) => {
    expect(parseFrameLocation(line)).toEqual({ file, line: 1, column: 2 });
  });

  it.each(['Error: x', '    at fn (/a/b.js)', '/a/b.js:1:2', 'at :1:2', ''])(
    'finds nothing in "%s"',
    (line) => expect(parseFrameLocation(line)).toBeNull()
  );
});

it('the copy in managed processes finds the same frames as the daemon', () => {
  const stack = [
    'Error: x',
    '    at fn (/app/src/a.ts:1:2)',
    '    at /app/src/b.ts:3:4',
    '    at run (file:///app/src/c.mjs:5:6)',
    '    at page (webpack-internal:///(rsc)/./src/d.ts:7:8)',
    '    at skipped (https://cdn.example.com/lib.js:1:1)',
    '    at skipped (node:internal/timers:1:1)',
    '    at skipped (/app/node_modules/x/a.js:1:1)',
  ].join('\n');
  const frames = parseUserFrames(stack);
  expect(frames).toHaveLength(4);
  expect(probeParser(stack)).toEqual(frames);
});
