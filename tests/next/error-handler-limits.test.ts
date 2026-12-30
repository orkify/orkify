/** The browser error route is public: what one client can make the app do has to be bounded. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Handler = (request: Request) => Promise<Response>;
interface Relayed {
  data: {
    sourceContext: null | { file: string; line: number; post: string[]; target: string }[];
    timestamp: number;
    topFrame: null | { file: string; line: number };
  };
}

const originalSend = process.send;
const send = vi.fn();
let appDir: string;
let module: typeof import('../../packages/next/src/error-handler.js');

beforeEach(async () => {
  vi.resetModules(); // fresh rate limits
  module = await import('../../packages/next/src/error-handler.js');
  appDir = mkdtempSync(join(tmpdir(), 'orkify-eh-limits-'));
  mkdirSync(join(appDir, '.next', 'static'), { recursive: true });
  vi.spyOn(process, 'cwd').mockReturnValue(appDir);
  send.mockClear();
  process.send = send;
});

afterEach(() => {
  process.send = originalSend;
  vi.useRealTimers();
  vi.restoreAllMocks();
  rmSync(appDir, { recursive: true, force: true });
});

const payload = (overrides?: object) =>
  JSON.stringify({
    name: 'Error',
    message: 'm',
    stack: '',
    errorType: 'browser:error',
    url: 'https://app.test/',
    userAgent: 'test',
    timestamp: 1,
    ...overrides,
  });

function makeRequest(
  headers: Record<string, string> = {},
  body: BodyInit = payload(),
  url = 'http://app.test/orkify/errors'
): Request {
  const init = {
    method: 'POST',
    headers: { origin: 'https://app.test', host: 'app.test', ...headers },
    body,
    duplex: 'half',
  };
  return new Request(url, init as RequestInit);
}

/** How many of `count` requests are accepted. */
async function accepted(
  handler: Handler,
  count: number,
  headers: (i: number) => Record<string, string>
): Promise<number> {
  let ok = 0;
  for (let i = 0; i < count; i++) {
    const { status } = await handler(makeRequest(headers(i)));
    if (status === 200) ok++;
    else expect(status).toBe(429);
  }
  return ok;
}

describe('rate limit', () => {
  it.each([
    ['cf-connecting-ip', (i: number) => `10.0.${i}.1`],
    ['x-forwarded-for', (i: number) => `10.0.${i}.1, 192.0.2.1`],
    ['x-real-ip', (i: number) => `10.0.${i}.1`],
  ])('changing %s does not get around it', async (header, value) => {
    expect(await accepted(module.POST, 300, (i) => ({ [header]: value(i) }))).toBe(100);
    expect(send).toHaveBeenCalledTimes(100);
  });

  it('starts over after the window', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const headers = (i: number) => ({ 'x-real-ip': `10.1.${i}.1` });
    expect(await accepted(module.POST, 150, headers)).toBe(100);
    vi.setSystemTime(Date.now() + 10_001);
    expect(await accepted(module.POST, 150, headers)).toBe(100);
  });

  it('a client over its own limit leaves room for the others', async () => {
    expect(await accepted(module.POST, 500, () => ({ 'x-real-ip': '192.0.2.1' }))).toBe(10);
    expect(await accepted(module.POST, 5, () => ({ 'x-real-ip': '192.0.2.2' }))).toBe(5);
  });

  it('clientIpHeader: only that header counts', async () => {
    const handler = module.createErrorHandler({ clientIpHeader: 'x-real-ip' });
    const spoofed = (i: number) => ({
      'cf-connecting-ip': `10.2.${i}.1`,
      'x-forwarded-for': `10.2.${i}.1`,
      'x-real-ip': '192.0.2.1',
    });
    expect(await accepted(handler, 50, spoofed)).toBe(10);
    expect(await accepted(handler, 5, () => ({ 'x-real-ip': '192.0.2.2' }))).toBe(5);
  });

  it('clientIpHeader: x-forwarded-for counts from the entry the proxy added', async () => {
    const handler = module.createErrorHandler({ clientIpHeader: 'x-forwarded-for' });
    const spoofed = (i: number) => ({ 'x-forwarded-for': `10.3.${i}.1, 192.0.2.1` });
    expect(await accepted(handler, 50, spoofed)).toBe(10);
  });

  it('clientIpHeader: requests without the header share one limit', async () => {
    const handler = module.createErrorHandler({ clientIpHeader: 'x-real-ip' });
    const spoofed = (i: number) => ({ 'x-forwarded-for': `10.4.${i}.1` });
    expect(await accepted(handler, 50, spoofed)).toBe(10);
  });
});

describe('body size', () => {
  /** A body without Content-Length that would go on for 80 MiB. */
  function endlessBody(chunkSize: number) {
    const state = { cancelled: false, sent: 0 };
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (state.sent >= 80 * 1024 * 1024) return controller.close();
        state.sent += chunkSize;
        controller.enqueue(new Uint8Array(chunkSize).fill(32));
      },
      cancel() {
        state.cancelled = true;
      },
    });
    return { state, stream };
  }

  it('stops reading a chunked body at the limit', async () => {
    const { state, stream } = endlessBody(16 * 1024);
    const res = await module.POST(makeRequest({}, stream));
    expect(res.status).toBe(413);
    expect(state.cancelled).toBe(true);
    expect(state.sent).toBeLessThanOrEqual(65_536 + 4 * 16 * 1024);
    expect(send).not.toHaveBeenCalled();
  });

  it('does not believe a Content-Length that is too small', async () => {
    const { state, stream } = endlessBody(16 * 1024);
    const res = await module.POST(makeRequest({ 'content-length': '10' }, stream));
    expect(res.status).toBe(413);
    expect(state.cancelled).toBe(true);
  });

  it('does not read a body that announces too much', async () => {
    const { state, stream } = endlessBody(1024);
    const request = makeRequest({ 'content-length': '70000' }, stream);
    expect((await module.POST(request)).status).toBe(413);
    expect(request.bodyUsed).toBe(false);
    expect(state.sent).toBeLessThanOrEqual(4096);
  });

  it('reads characters that are split between chunks', async () => {
    const bytes = new TextEncoder().encode(payload({ message: 'schön \u{1F680}' }));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
        controller.close();
      },
    });
    expect((await module.POST(makeRequest({}, stream))).status).toBe(200);
    expect(send.mock.calls[0][0].data.message).toBe('schön \u{1F680}');
  });

  it('rejects a request without a body', async () => {
    const request = new Request('http://app.test/orkify/errors', {
      method: 'POST',
      headers: { origin: 'https://app.test', host: 'app.test' },
    });
    expect((await module.POST(request)).status).toBe(400);
  });
});

describe('numbers in a report', () => {
  const relayed = () => (send.mock.calls[0][0] as Relayed).data;

  it.each([9e15, -1, 0, 1e300, Date.now() + 7_200_000, Date.now() - 7_200_000])(
    'uses the time of the server instead of %d',
    async (timestamp) => {
      const before = Date.now();
      const response = await module.POST(makeRequest({}, payload({ timestamp })));
      expect(response.status).toBe(200);
      expect(relayed().timestamp).toBeGreaterThanOrEqual(before);
      expect(relayed().timestamp).toBeLessThanOrEqual(Date.now());
    }
  );

  it('keeps a time that is about right', async () => {
    const timestamp = Date.now() - 60_000;
    await module.POST(makeRequest({}, payload({ timestamp: timestamp + 0.5 })));
    expect(relayed().timestamp).toBe(timestamp);
  });

  it('skips frames with a position no file can have', async () => {
    const at = (position: string) => `    at f (https://app.test/_next/static/a.js:${position})`;
    const stack = ['999999999999999999999:1', '1:99999999999', `${'9'.repeat(400)}:1`, '7:3'];
    const response = await module.POST(
      makeRequest({}, payload({ stack: ['Error: m', ...stack.map(at)].join('\n') }))
    );
    expect(response.status).toBe(200);
    expect(relayed().topFrame).toMatchObject({ line: 7, column: 3 });
  });

  it('reports an error without a frame when no position is valid', async () => {
    await module.POST(
      makeRequest({}, payload({ stack: 'at f (https://app.test/x.js:999999999999999999999:1)' }))
    );
    expect(relayed().topFrame).toBeNull();
  });
});

describe('source context', () => {
  const chunk = (name: string, content: string) =>
    writeFileSync(join(appDir, '.next', 'static', `${name}.js`), content);
  const frame = (name: string, line: number, column = 1) =>
    `    at f (https://app.test/_next/static/${name}.js:${line}:${column})`;
  const lines = (count: number) =>
    Array.from({ length: count }, (_, i) => `line ${i + 1}`).join('\n');

  async function relay(stack: string[], handler: Handler = module.POST) {
    const res = await handler(makeRequest({}, payload({ stack: stack.join('\n') })));
    expect(res.status).toBe(200);
    return (send.mock.lastCall?.[0] as Relayed).data;
  }

  it('covers a limited number of files per report', async () => {
    for (let i = 0; i < 10; i++) chunk(`c${i}`, lines(20));
    const stack = Array.from({ length: 100 }, (_, i) => frame(`c${i % 10}`, i + 1));
    const { sourceContext } = await relay(stack);
    expect(sourceContext).toHaveLength(5);
  });

  it('keeps the frame order when a file occurs more than once', async () => {
    chunk('a', lines(20));
    chunk('b', lines(20));
    const { sourceContext } = await relay([frame('a', 3), frame('b', 4), frame('a', 5)]);
    expect(sourceContext?.map((context) => context.target)).toEqual(['line 3', 'line 4', 'line 5']);
  });

  it('sends the part around the column of a minified line, not the whole file', async () => {
    const code = 'a'.repeat(500_000) + 'BOOM' + 'b'.repeat(500_000);
    for (let i = 0; i < 5; i++) chunk(`c${i}`, `${code}\n${code}`);
    const stack = Array.from({ length: 10 }, (_, i) => frame(`c${i % 5}`, 1, 500_001));
    const { sourceContext } = await relay(stack);
    expect(sourceContext).toHaveLength(10);
    for (const context of sourceContext ?? []) {
      expect(context.target).toContain('aaBOOMbb');
      expect(context.target).toHaveLength(1000);
    }
    expect(JSON.stringify(send.mock.lastCall).length).toBeLessThan(50_000);
  });

  it('skips a file that is too large, but keeps the frame', async () => {
    chunk('large', 'x\n'.repeat(3 * 1024 * 1024));
    chunk('small', lines(5));
    const { sourceContext, topFrame } = await relay([frame('large', 1), frame('small', 1)]);
    expect(sourceContext?.map((context) => context.target)).toEqual(['line 1']);
    expect(topFrame?.file).toMatch(/large\.js$/);
  });

  it('can be turned off', async () => {
    chunk('a', lines(20));
    const handler = module.createErrorHandler({ sourceContext: false });
    const { sourceContext, topFrame } = await relay([frame('a', 3)], handler);
    expect(sourceContext).toBeNull();
    expect(topFrame?.file).toMatch(/a\.js$/);
  });
});

describe('origin', () => {
  it.each([
    ['null', 'app.test'],
    ['', 'app.test'],
    ['https://evil.test', 'app.test'],
    ['https://sub.app.test', 'app.test'],
    ['https://app.test.evil.test', 'app.test'],
    ['https://evilapp.test', 'app.test'],
    ['https://app.test:8443', 'app.test'],
    ['https://app.test', 'app.test:8443'],
    ['http://app.test', 'app.test:443'],
    ['chrome-extension://app.test', 'app.test'],
    ['https://app.test', 'x@app.test'],
    ['https://app.test', 'app.test/x'],
    ['https://app.test', 'other.test, app.test'],
  ])('%s is rejected for host %s', async (origin, host) => {
    expect((await module.POST(makeRequest({ origin, host }))).status).toBe(403);
  });

  it.each([
    ['https://app.test', 'APP.test'],
    ['https://app.test', 'app.test:443'],
    ['http://app.test', 'app.test:80'],
    ['http://localhost:3000', 'localhost:3000'],
    ['http://[::1]:3000', '[::1]:3000'],
    ['http://my_app:3000', 'my_app:3000'],
  ])('%s is accepted for host %s', async (origin, host) => {
    expect((await module.POST(makeRequest({ origin, host }))).status).toBe(200);
  });

  it('is compared with the URL when there is no Host header', async () => {
    const post = (origin: string) => {
      const request = makeRequest({ origin }, payload(), 'https://app.test/orkify/errors');
      request.headers.delete('host');
      return module.POST(request);
    };
    expect((await post('https://evil.test')).status).toBe(403);
    expect((await post('https://app.test')).status).toBe(200);
  });
});
