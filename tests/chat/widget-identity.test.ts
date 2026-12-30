/** The hash that proves a visitor's email goes along with that email, and no other. */
import { describe, expect, it } from 'vitest';
import { type FakeElement, openWidget } from './fake-page.js';

const HASH = 'ab'.repeat(32);
const EMAIL = 'ann@example.com';
const PRESET = {
  'data-visitor-name': 'Ann',
  'data-visitor-email': EMAIL,
  'data-visitor-hash': HASH,
};

type Widget = Awaited<ReturnType<typeof openWidget>>;
type Fields = Record<string, unknown>;

function sent(widget: Widget, path: string): Fields[] {
  return widget.requests
    .filter(({ url }) => url.includes(path))
    .map(({ body }) =>
      body instanceof FormData ? Object.fromEntries(body) : (JSON.parse(String(body)) as Fields)
    );
}

async function sendText(widget: Widget): Promise<void> {
  (widget.find('textarea') as FakeElement).value = 'hello';
  await widget.find('.orkify-send')?.fire('click');
  await widget.settle();
}

async function sendFile(widget: Widget): Promise<void> {
  const input = widget.findAll('input').find((element) => element.type === 'file');
  if (input) input.files = [new File(['x'], 'a.txt', { type: 'text/plain' })];
  await input?.fire('change');
  await widget.find('.orkify-send')?.fire('click');
  await widget.settle();
}

/** Press "Tap to retry" on the message that failed. */
async function retry(widget: Widget): Promise<void> {
  await widget.find('.orkify-msg-error')?.querySelector('button')?.fire('click');
  await widget.settle();
}

async function fillForm(widget: Widget, email: string): Promise<void> {
  const [name, emailInput] = widget.find('.orkify-form')?.querySelectorAll('input') ?? [];
  name.value = 'Ann';
  emailInput.value = email;
  await widget.find('.orkify-form-submit')?.fire('click');
}

describe('visitor hash', () => {
  it('is sent with a message, a GIF and a file', async () => {
    const gif = { url: 'https://static.klipy.com/a.gif' };
    const widget = await openWidget({
      attributes: { ...PRESET, 'data-klipy-key': 'k' },
      fetch: (url) =>
        new URL(url).origin === 'https://api.klipy.com'
          ? Response.json({ data: { data: [{ id: 1, file: { hd: { gif }, sm: { gif } } }] } })
          : undefined,
    });
    await sendText(widget);
    await widget.find('.orkify-gif-toggle')?.fire('click');
    await widget.settle();
    await widget.find('.orkify-gif-item')?.fire('click');
    await widget.settle();
    await sendFile(widget);

    const identity = { visitorName: 'Ann', visitorEmail: EMAIL, visitorHash: HASH };
    expect(sent(widget, '/api/chat/send')).toEqual([
      { widgetKey: 'wk_x', message: 'hello', threadId: 'thread-1', ...identity },
      { widgetKey: 'wk_x', message: gif.url, threadId: 'thread-1', ...identity },
    ]);
    expect(sent(widget, '/api/chat/upload')).toEqual([
      { file: expect.any(File), widgetKey: 'wk_x', threadId: 'thread-1', ...identity },
    ]);
  });

  it('is sent again when a message or a file is retried', async () => {
    let failures = 0;
    const failFirst = (path: string) => (url: string) =>
      url.includes(path) && failures++ === 0 ? new Response('', { status: 500 }) : undefined;

    for (const [path, send] of [
      ['/api/chat/send', sendText],
      ['/api/chat/upload', sendFile],
    ] as const) {
      failures = 0;
      const widget = await openWidget({ attributes: PRESET, fetch: failFirst(path) });
      await send(widget);
      await retry(widget);
      expect(sent(widget, path).map(({ visitorHash }) => visitorHash)).toEqual([HASH, HASH]);
    }
  });

  it('comes from window.__orkify_visitor as well', async () => {
    const visitor = { name: 'Ann', email: EMAIL, hash: HASH };
    const widget = await openWidget({ window: { __orkify_visitor: visitor } });
    await sendText(widget);
    expect(sent(widget, '/api/chat/send')[0].visitorHash).toBe(HASH);
  });

  it.each([
    ['another address than the preset one', { ...PRESET, 'data-visitor-name': '' }],
    ['an address where none is preset', { 'data-visitor-hash': HASH }],
  ])('is not sent when the visitor typed %s', async (_, attributes) => {
    const widget = await openWidget({ attributes });
    await fillForm(widget, 'someone@else.test');
    await sendText(widget);
    await sendFile(widget);
    for (const path of ['/api/chat/send', '/api/chat/upload']) {
      const [fields] = sent(widget, path);
      expect(fields.visitorEmail).toBe('someone@else.test');
      expect(fields).not.toHaveProperty('visitorHash');
    }
  });

  it('is left out, not empty, when the page does not set one', async () => {
    const widget = await openWidget({ attributes: { ...PRESET, 'data-visitor-hash': '' } });
    await sendText(widget);
    await sendFile(widget);
    for (const path of ['/api/chat/send', '/api/chat/upload']) {
      const [fields] = sent(widget, path);
      expect(fields.visitorEmail).toBe(EMAIL);
      expect(fields).not.toHaveProperty('visitorHash');
    }
  });
});

/** Finding the thread of a signed-in visitor in a browser that does not know it yet. */
describe('thread lookup', () => {
  const lookups = (widget: Widget) =>
    widget.requests.filter(({ url }) => url.includes('/api/chat/thread'));
  const stored = (widget: Widget, key: string) =>
    (widget.window.localStorage as { getItem(key: string): null | string }).getItem(key);

  it('sends the address and the hash in the body of a POST request', async () => {
    const widget = await openWidget({ attributes: PRESET });
    const [lookup, ...more] = lookups(widget);
    expect(more).toEqual([]);
    expect(lookup.method).toBe('POST');
    expect(lookup.url).toBe('https://orkify.test/api/chat/thread?widgetKey=wk_x');
    expect(lookup.headers).toEqual({ 'Content-Type': 'application/json' });
    expect(JSON.parse(String(lookup.body))).toEqual({
      widgetKey: 'wk_x',
      visitorEmail: EMAIL,
      visitorHash: HASH,
    });
  });

  it('never puts the address or the hash into a URL', async () => {
    const special = { ...PRESET, 'data-visitor-email': 'ann+shop@example.com' };
    const widget = await openWidget({ attributes: special });
    await sendText(widget);
    await sendFile(widget);
    expect(widget.requests.length).toBeGreaterThan(3);
    for (const { url } of widget.requests) {
      const text = decodeURIComponent(url);
      expect(text).not.toContain('ann+shop@example.com');
      expect(text).not.toContain('example.com');
      expect(text).not.toContain(HASH);
      expect(text).not.toMatch(/visitor(Email|Hash|Name)/);
    }
  });

  it('uses the thread it was given', async () => {
    const widget = await openWidget({
      attributes: PRESET,
      fetch: (url) =>
        url.includes('/api/chat/thread') ? Response.json({ threadId: 'restored' }) : undefined,
    });
    expect(stored(widget, `orkify_chat_wk_x_${EMAIL}_thread`)).toBe('restored');
    await sendText(widget);
    expect(sent(widget, '/api/chat/send')[0].threadId).toBe('restored');
  });

  it.each([
    ['there is none', () => Response.json({ threadId: null })],
    ['the server refuses', () => Response.json({ error: 'Forbidden' }, { status: 403 })],
    ['the server does not know POST yet', () => new Response('', { status: 405 })],
    ['the answer is not JSON', () => new Response('<html>', { status: 200 })],
  ])('starts without a thread when %s', async (_label, answer) => {
    const widget = await openWidget({
      attributes: PRESET,
      fetch: (url) => (url.includes('/api/chat/thread') ? answer() : undefined),
    });
    expect(stored(widget, `orkify_chat_wk_x_${EMAIL}_thread`)).toBeNull();
    expect(widget.find('.orkify-launcher')).toBeTruthy();
    await sendText(widget);
    expect(sent(widget, '/api/chat/send')[0].threadId).toBeNull();
  });

  it('is skipped when the browser already knows the thread', async () => {
    const widget = await openWidget({
      attributes: PRESET,
      storage: { [`orkify_chat_wk_x_${EMAIL}_thread`]: 'known' },
    });
    expect(lookups(widget)).toEqual([]);
  });

  it.each([
    ['no hash', { 'data-visitor-name': 'Ann', 'data-visitor-email': EMAIL }],
    ['no address', { 'data-visitor-hash': HASH }],
    ['no visitor', {}],
  ])('is skipped with %s', async (_label, attributes) => {
    const widget = await openWidget({ attributes, storage: { orkify_chat_wk_x_thread: '' } });
    expect(lookups(widget)).toEqual([]);
  });
});
