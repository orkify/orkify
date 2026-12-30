import { describe, expect, it } from 'vitest';
import { normalizeError } from '../../src/telemetry/normalize-error.js';

const NOW = 1_800_000_000_000;
const report = (fields: object = {}) => ({
  errorType: 'browser:error',
  name: 'TypeError',
  message: 'x is not a function',
  stack: 'at f (/app/a.js:1:2)',
  timestamp: NOW - 1000,
  topFrame: { file: '/app/a.js', line: 1, column: 2 },
  sourceContext: [{ file: '/app/a.js', line: 1, column: 2, pre: ['a'], target: 'b', post: ['c'] }],
  diagnostics: null,
  nodeVersion: 'v22.0.0',
  pid: 12,
  url: 'https://app.test/',
  userAgent: 'test',
  ...fields,
});

const diagnostics = {
  memoryUsage: { rss: 1, heapTotal: 2, heapUsed: 3, external: 4, arrayBuffers: 5 },
  processUptime: 1.5,
  heapStatistics: {
    totalHeapSize: 1,
    usedHeapSize: 2,
    heapSizeLimit: 3,
    totalAvailableSize: 4,
    totalPhysicalSize: 5,
  },
  osFreeMemory: 6,
  osLoadAvg: [0.1, 0.2, 0.3],
  activeResources: ['Timeout'],
};

describe('normalizeError', () => {
  it('leaves a normal report unchanged', () => {
    const { ...fields } = report({ diagnostics });
    expect(normalizeError(fields, NOW)).toEqual(fields);
  });

  it.each([9e15, -5, 0, NaN, Infinity, '2026', null, undefined, {}, NOW + 7_200_000])(
    'replaces the time %s',
    (timestamp) => {
      expect(normalizeError(report({ timestamp }), NOW)?.timestamp).toBe(NOW);
    }
  );

  it.each([1e21, -1, 1.5, NaN, '1', null, undefined, 10_000_001])(
    'drops frames at line or column %s',
    (value) => {
      const good = report().sourceContext[0];
      for (const key of ['line', 'column']) {
        const bad = { ...good, [key]: value };
        const error = normalizeError(
          report({ topFrame: bad, sourceContext: [bad, good, null, 'x'] }),
          NOW
        );
        expect(error?.topFrame).toBeNull();
        expect(error?.sourceContext).toEqual([good]);
      }
    }
  );

  it.each([undefined, 'other', 7, null])('rejects the type %s', (errorType) => {
    expect(normalizeError(report({ errorType }), NOW)).toBeNull();
  });

  it('cuts long text and replaces what is not text', () => {
    const long = 'x'.repeat(200_000);
    const error = normalizeError(
      report({
        name: long,
        message: long,
        stack: long,
        nodeVersion: long,
        url: long,
        userAgent: long,
      }),
      NOW
    );
    expect(error?.name).toHaveLength(256);
    expect(error?.message).toHaveLength(16_384);
    expect(error?.stack).toHaveLength(65_536);
    expect(error?.nodeVersion).toHaveLength(64);
    expect(error?.url).toHaveLength(2048);
    expect(error?.userAgent).toHaveLength(512);

    expect(
      normalizeError(
        report({ name: 5, message: {}, stack: [], nodeVersion: 1, url: 1, pid: 1.5 }),
        NOW
      )
    ).toMatchObject({
      name: 'Error',
      message: '',
      stack: '',
      nodeVersion: '',
      url: undefined,
      pid: 0,
    });
  });

  it('repairs source context lines', () => {
    const frame = { file: '/a.js', line: 1, column: 1, pre: 'x', target: 5, post: [1, 'ok'] };
    expect(normalizeError(report({ sourceContext: [frame] }), NOW)?.sourceContext).toEqual([
      { file: '/a.js', line: 1, column: 1, pre: [], target: '', post: ['ok'] },
    ]);
    expect(normalizeError(report({ sourceContext: 'x' }), NOW)?.sourceContext).toBeNull();
  });

  it('drops diagnostics that are not complete', () => {
    const without = (change: object) =>
      normalizeError(report({ diagnostics: { ...diagnostics, ...change } }), NOW)?.diagnostics;
    expect(without({ processUptime: 'x' })).toBeNull();
    expect(without({ memoryUsage: null })).toBeNull();
    expect(without({ osLoadAvg: Array(17).fill(1) })).toBeNull();
    expect(without({})).toEqual(diagnostics);
  });
});
