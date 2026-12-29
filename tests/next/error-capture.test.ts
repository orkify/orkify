import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeStack } from '../../packages/next/src/error-capture.js';

describe('normalizeStack', () => {
  it('passes V8 (Chrome) stacks through unchanged', () => {
    const stack = [
      'Error: boom',
      '    at handleClick (http://localhost:3000/_next/static/chunks/app/page-abc.js:42:15)',
      '    at HTMLButtonElement.callCallback (http://localhost:3000/_next/static/chunks/framework.js:100:20)',
    ].join('\n');
    expect(normalizeStack(stack)).toBe(stack);
  });

  it('converts Firefox fn@file:line:col to V8 format', () => {
    const firefox = [
      'handleClick@http://localhost:3000/_next/static/chunks/app/page-abc.js:42:15',
      'callCallback@http://localhost:3000/_next/static/chunks/framework.js:100:20',
    ].join('\n');
    const expected = [
      '    at handleClick (http://localhost:3000/_next/static/chunks/app/page-abc.js:42:15)',
      '    at callCallback (http://localhost:3000/_next/static/chunks/framework.js:100:20)',
    ].join('\n');
    expect(normalizeStack(firefox)).toBe(expected);
  });

  it('converts anonymous Firefox frames (@file:line:col)', () => {
    const firefox = '@http://localhost:3000/file.js:10:5';
    expect(normalizeStack(firefox)).toBe('    at http://localhost:3000/file.js:10:5');
  });

  it('converts Safari-style stacks (same @-based format)', () => {
    const safari = 'doSomething@http://localhost:3000/app.js:22:8';
    expect(normalizeStack(safari)).toBe('    at doSomething (http://localhost:3000/app.js:22:8)');
  });

  it('preserves error message lines', () => {
    const stack = [
      'TypeError: Cannot read properties of undefined',
      'handleClick@http://localhost:3000/app.js:42:15',
    ].join('\n');
    const result = normalizeStack(stack);
    expect(result).toContain('TypeError: Cannot read properties of undefined');
    expect(result).toContain('    at handleClick (http://localhost:3000/app.js:42:15)');
  });

  it('handles mixed Chrome and Firefox lines', () => {
    const mixed = [
      'Error: test',
      '    at foo (http://localhost:3000/a.js:1:1)',
      'bar@http://localhost:3000/b.js:2:2',
    ].join('\n');
    const result = normalizeStack(mixed);
    expect(result).toContain('    at foo (http://localhost:3000/a.js:1:1)');
    expect(result).toContain('    at bar (http://localhost:3000/b.js:2:2)');
  });

  it('handles empty stack', () => {
    expect(normalizeStack('')).toBe('');
  });
});

// Test the client-side behavior: sendError, reportError, dedup, maxErrors.
// These require mocking browser globals (window, fetch, location, navigator).
describe('browser error capture', () => {
  const fetchSpy = vi.fn(() => Promise.resolve(new Response('ok')));

  beforeEach(async () => {
    // Reset module state by re-importing with a fresh module registry
    vi.resetModules();

    // Set up browser-like globals
    vi.stubGlobal('fetch', fetchSpy);
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    });
    vi.stubGlobal('location', { href: 'http://localhost:3000/test' });
    vi.stubGlobal('navigator', { userAgent: 'TestBrowser/1.0' });

    fetchSpy.mockClear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reportError sends correct payload shape', async () => {
    const { reportError } = await import('../../packages/next/src/error-capture.js');

    const err = new Error('test error');
    err.name = 'TypeError';
    err.stack = '    at foo (http://localhost:3000/app.js:1:1)';

    reportError(err);

    expect(fetchSpy).toHaveBeenCalledOnce();
    const [url, opts] = fetchSpy.mock.calls[0];
    expect(url).toBe('/orkify/errors');
    expect(opts.method).toBe('POST');
    expect(opts.keepalive).toBe(true);

    const body = JSON.parse(opts.body);
    expect(body).toMatchObject({
      name: 'TypeError',
      message: 'test error',
      stack: '    at foo (http://localhost:3000/app.js:1:1)',
      errorType: 'browser:error',
      url: 'http://localhost:3000/test',
      userAgent: 'TestBrowser/1.0',
    });
    expect(typeof body.timestamp).toBe('number');
  });

  it('reportError ignores non-Error values', async () => {
    const { reportError } = await import('../../packages/next/src/error-capture.js');
    reportError('string error');
    reportError(42);
    reportError(null);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('deduplicates errors with same stack within 5s', async () => {
    const { reportError } = await import('../../packages/next/src/error-capture.js');

    const err = new Error('dup test');
    err.stack = '    at dup (http://localhost:3000/x.js:1:1)';

    reportError(err);
    reportError(err); // same stack — should be deduped
    reportError(err); // same stack — should be deduped

    expect(fetchSpy).toHaveBeenCalledOnce();
  });

  it('respects maxErrors cap (default 10)', async () => {
    const { reportError } = await import('../../packages/next/src/error-capture.js');

    for (let i = 0; i < 15; i++) {
      const err = new Error(`error-${i}`);
      err.stack = `    at fn${i} (http://localhost:3000/f.js:${i}:1)`;
      reportError(err);
    }

    // Default max is 10
    expect(fetchSpy).toHaveBeenCalledTimes(10);
  });

  describe('query strings and fragments', () => {
    const secret = 's3cret';
    /** Mount the component like React would, and report one error. */
    async function report(props: object): Promise<{ all: string; body: Record<string, string> }> {
      vi.stubGlobal('location', {
        href: `https://app.test/reset?token=${secret}&x=1#access_token=${secret}`,
      });
      vi.doMock('react', () => ({ useEffect: (effect: () => void) => effect() }));
      const mod = await import('../../packages/next/src/error-capture.js');
      vi.doUnmock('react');
      mod.OrkifyErrorCapture(props);
      const err = new Error(`GET https://api.test/me?key=${secret} failed`);
      err.stack = [
        `Error: GET https://api.test/me?key=${secret} failed`,
        `    at inline (https://app.test/reset?token=${secret}:10:5)`,
        `load@https://app.test/_next/static/a.js?dpl=${secret}:3:7`,
      ].join('\n');
      mod.reportError(err);
      const all = fetchSpy.mock.calls[0][1].body;
      return { all, body: JSON.parse(all) };
    }

    it('are not reported by default', async () => {
      const { all, body } = await report({});
      expect(all).not.toContain(secret);
      expect(body.url).toBe('https://app.test/reset');
      expect(body.message).toBe('GET https://api.test/me failed');
      expect(body.stack.split('\n').slice(1)).toEqual([
        '    at inline (https://app.test/reset:10:5)',
        '    at load (https://app.test/_next/static/a.js:3:7)',
      ]);
    });

    it('are reported with includeQuery', async () => {
      const { body } = await report({ includeQuery: true });
      expect(body.url).toBe(`https://app.test/reset?token=${secret}&x=1#access_token=${secret}`);
      expect(body.message).toContain(`?key=${secret}`);
      expect(body.stack).toContain(`?token=${secret}:10:5`);
    });
  });

  it.each([
    ['no URL? None # at all', 'no URL? None # at all'],
    ['https://a.test/x:1:2', 'https://a.test/x:1:2'],
    ['(https://a.test/x?q=1:20:30)', '(https://a.test/x:20:30)'],
    ['see https://a.test/?a=1 and http://b.test/#b', 'see https://a.test/ and http://b.test/'],
    ['"https://a.test/x?q=1"', '"https://a.test/x"'],
  ])('stripUrlQueries(%j)', async (text, expected) => {
    const { stripUrlQueries } = await import('../../packages/next/src/error-capture.js');
    expect(stripUrlQueries(text)).toBe(expected);
  });

  it('exports OrkifyErrorCapture, reportError, and normalizeStack', async () => {
    const mod = await import('../../packages/next/src/error-capture.js');
    expect(typeof mod.OrkifyErrorCapture).toBe('function');
    expect(typeof mod.reportError).toBe('function');
    expect(typeof mod.normalizeStack).toBe('function');
  });
});
