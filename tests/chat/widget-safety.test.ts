/**
 * The widget runs in other people's websites. Nothing that the chat API, the GIF
 * search or the page configuration delivers may run code there.
 */
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseAnimation, safeColor, safeUrl } from '../../packages/chat/src/widget/safety.js';
import { BUNDLE, openWidget } from './fake-page.js';

const HOSTILE = [
  'javascript:alert(1)',
  'JaVaScRiPt:alert(1)',
  ' javascript:alert(1)',
  'java\nscript:alert(1)',
  '\u0001javascript:alert(1)',
  'javascript://https.test/%0Aalert(1)',
  'vbscript:msgbox(1)',
  'data:text/html,<script>alert(1)</script>',
  'data:text/html;base64,PHNjcmlwdD4=',
  'data:image/svg+xml,<svg onload="alert(1)"/>',
  'file:///etc/passwd',
  'filesystem:https://shop.test/x',
  'http://plain.test/a.png',
  'http://localhost:8080/a.png',
  '//evil.test/a.png',
  '/logout',
  '#x',
  '',
];
const SAFE = 'https://cdn.discordapp.com/attachments/1/a.png?ex=1&is=2';

const message = (overrides: object) => ({
  content: '',
  author: 'Ann',
  timestamp: '2026-01-01T00:00:00Z',
  isBot: true,
  ...overrides,
});
const attachment = (url: unknown, contentType: string) => ({
  url,
  contentType,
  filename: 'file.bin',
  size: 3,
});

type Widget = Awaited<ReturnType<typeof openWidget>>;

/** Every URL the widget has handed to the browser. */
function usedUrls({ elements, opened, requests }: Widget): string[] {
  const urls = elements.flatMap(({ src, href, attributes }) => [
    src,
    href,
    attributes.src,
    attributes.href,
  ]);
  return [...urls, ...opened.map(([url]) => url), ...requests.map(({ url }) => url)]
    .filter((url) => url !== undefined && url !== '')
    .map(String);
}

function expectOnlySafeUrls(widget: Widget): void {
  for (const url of usedUrls(widget)) expect(url).toMatch(/^(?:https|blob):/);
}

describe('safeUrl', () => {
  it.each(HOSTILE)('rejects %j', (url) => {
    expect(safeUrl(url, 'shop.test')).toBeNull();
  });

  it('rejects anything but a string', () => {
    for (const value of [undefined, null, 1, {}, ['https://a.test'], { toString: () => SAFE }]) {
      expect(safeUrl(value, 'shop.test')).toBeNull();
    }
  });

  it('accepts https and the previews of picked files', () => {
    expect(safeUrl(SAFE, 'shop.test')).toBe(SAFE);
    expect(safeUrl('blob:https://shop.test/1', 'shop.test')).toBe('blob:https://shop.test/1');
  });

  it('accepts http only between local addresses', () => {
    expect(safeUrl('http://localhost:2020/a.png', 'localhost')).toBe('http://localhost:2020/a.png');
    expect(safeUrl('http://127.0.0.1/a.png', 'localhost')).toBe('http://127.0.0.1/a.png');
    expect(safeUrl('http://localhost.evil.test/', 'localhost')).toBeNull();
    expect(safeUrl('http://plain.test/', 'localhost')).toBeNull();
  });
});

describe('safeColor', () => {
  it.each([
    'red;} * { background: url(https://evil.test) }',
    '#fff;color:red',
    'url(https://evil.test/x)',
    'rgb(0,0,0);}',
    'var(--x)',
    '#fff/**/',
    '</style><script>',
    '',
    undefined,
    7,
  ])('replaces %j', (color) => {
    expect(safeColor(color)).toBe('#6366f1');
  });

  it.each([
    '#fff',
    '#6366F1',
    '#6366f180',
    'rebeccapurple',
    'rgb(1, 2, 3)',
    'hsl(224 71% 4% / 50%)',
  ])('keeps %s', (color) => expect(safeColor(color)).toBe(color));
});

describe('attachments, avatars and GIFs with a hostile URL', () => {
  it.each(HOSTILE)('%j reaches neither the page nor the browser', async (url) => {
    const widget = await openWidget({
      history: [
        message({
          avatar: url,
          content: url,
          attachments: [
            attachment(url, 'image/png'),
            attachment(url, 'application/pdf'),
            attachment(url, 'text/html'),
          ],
        }),
      ],
    });

    const cards = widget.findAll('.orkify-file-card');
    expect(cards).toHaveLength(3); // still listed, as text
    for (const card of cards) {
      expect(card.href).toBeUndefined();
      expect(card.textContent).toContain('file.bin');
    }
    expect(widget.findAll('.orkify-msg-image')).toHaveLength(0);
    expect(widget.findAll('.orkify-msg-avatar')).toHaveLength(0);
    for (const button of widget.findAll('.orkify-img-btn')) await button.fire('click');
    expect(widget.opened).toEqual([]);
    expectOnlySafeUrls(widget);
  });

  it('safe ones work in all places', async () => {
    const widget = await openWidget({
      history: [
        message({
          avatar: SAFE,
          attachments: [attachment(SAFE, 'image/png'), attachment(SAFE, 'application/pdf')],
        }),
      ],
      fetch: (url) => (url === SAFE ? new Response(null, { status: 200 }) : undefined),
    });
    expect(widget.find('.orkify-msg-avatar')?.src).toBe(SAFE);
    expect(widget.find('.orkify-presence-avatar')?.src).toBe(SAFE);
    expect(widget.find('.orkify-msg-image')?.src).toBe(SAFE);
    expect(widget.find('.orkify-file-card')).toMatchObject({ href: SAFE, rel: 'noopener' });
    const [expand, download] = widget.findAll('.orkify-img-btn');
    await expand.fire('click');
    expect(widget.find('.orkify-lightbox-img')?.src).toBe(SAFE);
    await download.fire('click');
    expect(widget.clicks.at(-1)).toMatchObject({
      download: 'file.bin',
      href: expect.stringMatching(/^blob:/),
    });
  });

  it('a download the browser cannot fetch opens without access to the page', async () => {
    const widget = await openWidget({
      history: [message({ attachments: [attachment(SAFE, 'image/png')] })],
      fetch: (url) => {
        if (url === SAFE) throw new TypeError('blocked');
        return undefined;
      },
    });
    await widget.findAll('.orkify-img-btn')[1].fire('click');
    expect(widget.opened).toEqual([[SAFE, '_blank', 'noopener']]);
  });

  it.each([
    ['text/html', 'application/octet-stream'],
    ['image/svg+xml', 'application/octet-stream'],
    ['image/png', 'image/png'],
  ])('a download of type %s is saved as %s', async (type, expected) => {
    const saved: string[] = [];
    const FakeURL = Object.assign(class extends URL {}, {
      createObjectURL: (blob: Blob) => {
        saved.push(blob.type);
        return 'blob:https://shop.test/1';
      },
      revokeObjectURL: () => {},
    });
    const widget = await openWidget({
      history: [message({ attachments: [attachment(SAFE, 'image/png')] })],
      fetch: (url) =>
        url === SAFE ? new Response('x', { headers: { 'content-type': type } }) : undefined,
      window: { URL: FakeURL },
    });
    await widget.findAll('.orkify-img-btn')[1].fire('click');
    expect(saved).toEqual([expected]);
  });

  it('GIF search results with a hostile URL are left out', async () => {
    const gif = (url: string, preview: string) => ({
      id: 1,
      file: { hd: { gif: { url } }, sm: { gif: { url: preview } } },
    });
    const widget = await openWidget({
      attributes: {
        'data-klipy-key': 'k',
        'data-visitor-name': 'A',
        'data-visitor-email': 'a@b.c',
      },
      storage: { 'orkify_chat_wk_x_a@b.c_thread': 'thread-1' },
      fetch: (url) =>
        new URL(url).origin === 'https://api.klipy.com'
          ? Response.json({
              data: {
                data: [...HOSTILE.flatMap((u) => [gif(u, SAFE), gif(SAFE, u)]), gif(SAFE, SAFE)],
              },
            })
          : undefined,
    });
    await widget.find('.orkify-gif-toggle')?.fire('click');
    await widget.settle();
    expect(widget.findAll('.orkify-gif-item').map((item) => item.src)).toEqual([SAFE]);
    expectOnlySafeUrls(widget);
  });
});

describe('text and configuration', () => {
  const HTML = '<img src=x onerror=alert(1)>';

  it('is never parsed as HTML', async () => {
    const widget = await openWidget({
      attributes: { 'data-visitor-name': HTML, 'data-visitor-email': `${HTML}@b.c` },
      config: { title: HTML, greeting: HTML },
      storage: { [`orkify_chat_wk_x_${HTML}@b.c_thread`]: 'thread-1' },
      history: [
        message({
          author: HTML,
          avatar: SAFE,
          content: HTML,
          attachments: [{ ...attachment(SAFE, 'text/plain'), filename: HTML }],
        }),
      ],
    });
    expect(widget.body.textContent).toContain(HTML);
    for (const element of widget.elements) expect(element.html).not.toContain('onerror');
  });

  it('a colour cannot add anything to the stylesheet', async () => {
    const color = 'red;} * { background: url(https://evil.test/x) } a {';
    const widget = await openWidget({ config: { color } });
    const css = widget.find('style')?.textContent;
    expect(css).toContain('#6366f1');
    expect(css).not.toContain('evil.test');
  });

  it('an element named "currentScript" does not take the place of the script', async () => {
    const image = {
      getAttribute: (name: string) => (name === 'data-widget-key' ? 'wk_evil' : null),
      src: 'https://evil.test/a.png',
    };
    const { requests } = await openWidget({ currentScript: image });
    expect(requests[0].url).toBe('https://orkify.test/api/chat/config?widgetKey=wk_x');
  });

  it('a thread id cannot change the address it is sent to', async () => {
    const { requests } = await openWidget({
      storage: { orkify_chat_wk_x_thread: 'a&widgetKey=b' },
    });
    const history = requests.find(({ url }) => url.includes('/history'));
    expect(history?.url).toMatch(/threadId=a%26widgetKey%3Db$/);
  });
});

describe('animated stickers', () => {
  const sticker = (data: object) =>
    message({
      attachments: [
        attachment(
          `data:application/json;base64,${Buffer.from(JSON.stringify(data)).toString('base64')}`,
          'application/json+lottie'
        ),
      ],
    });

  async function play(data: object, pageLottie?: object) {
    const widget = await openWidget({
      history: [sticker(data)],
      window: pageLottie ? { lottie: pageLottie } : {},
    });
    const script = widget.head.querySelector('script');
    const played: { animationData: unknown }[] = [];
    widget.window.lottie = {
      loadAnimation: (params: { animationData: unknown }) => played.push(params),
    };
    (script?.onload as () => void)();
    await widget.settle();
    return { played, script, widget };
  }

  it('are played by the build that has no expressions, pinned by its hash', async () => {
    const { played, script } = await play({ v: '5', layers: [] });
    expect(script).toMatchObject({
      crossOrigin: 'anonymous',
      integrity: expect.stringMatching(/^sha512-[\w+/]{86}==$/),
      src: expect.stringMatching(/^https:\/\/cdnjs\.cloudflare\.com\/.*\/lottie_light\.min\.js$/),
    });
    expect(played[0].animationData).toEqual({ v: '5', layers: [] });
  });

  it("do not replace the website's own lottie", async () => {
    const own = { loadAnimation: () => {} };
    const { played, widget } = await play({ layers: [] }, own);
    expect(played).toHaveLength(1);
    expect(widget.window.lottie).toBe(own);
  });

  it('cannot load anything into the page', () => {
    const raster = 'data:image/png;base64,iVBORw0KGgo=';
    const layers = [{ ty: 4 }];
    const animation = parseAnimation(
      JSON.stringify({
        segments: [{ time: 1 }],
        fonts: {
          list: [
            { fName: 'a', fFamily: 'A B', fOrigin: 'g', fPath: 'https://evil.test/a.css' },
            { fName: 'b', fFamily: "x; src: url('//evil.test/')}", fOrigin: 'p', fPath: "'x" },
          ],
        },
        assets: [
          { id: 'comp', layers },
          { id: 'raster', p: raster },
          { id: 'remote', u: 'https://evil.test/', p: 'a.png' },
          { id: 'svg', e: 1, p: 'data:image/svg+xml;base64,PHN2Zz4=' },
          { id: 'none' },
        ],
      })
    );
    expect(JSON.stringify(animation)).not.toMatch(/https?:|fPath|segments|svg\+xml|url\(/);
    expect(animation.fonts?.list?.[0].fFamily).toBe('A B');
    expect(animation.assets?.[0]).toEqual({ id: 'comp', layers });
    expect(animation.assets?.[1]).toMatchObject({ e: 1, u: '', p: raster });
    for (const { p } of animation.assets?.slice(2) ?? []) {
      expect(p).toMatch(/^data:image\/gif;base64,/);
    }
  });
});

describe('the committed bundle', () => {
  const bundle = readFileSync(BUNDLE, 'utf8');

  it('is what the source builds to', async () => {
    const root = join(import.meta.dirname, '../..');
    const result = await build({
      absWorkingDir: root,
      entryPoints: ['packages/chat/src/widget/index.ts'],
      bundle: true,
      minify: true,
      format: 'iife',
      write: false,
    });
    expect(result.outputFiles[0].text === bundle, 'run: npm run build:widget').toBe(true);
  });

  it('contains nothing that turns text into code or markup', () => {
    expect(bundle).not.toMatch(/\beval\b|\bFunction\s*\(|\.constructor\b|import\(/);
    expect(bundle).not.toMatch(/insertAdjacentHTML|outerHTML|document\.write|srcdoc|DOMParser/);
    expect(bundle).not.toMatch(/set(?:Timeout|Interval)\(\s*["'`]/);
    expect(bundle).not.toContain('/lottie.min.js');
  });

  it('assigns only fixed markup to innerHTML', () => {
    const source = readFileSync(
      join(import.meta.dirname, '../../packages/chat/src/widget/index.ts'),
      'utf8'
    );
    const values = [...source.matchAll(/\.innerHTML\s*=\s*([^;]*);/g)].map((match) => match[1]);
    expect(values.length).toBeGreaterThan(10);
    for (const value of values) {
      const names = value
        .replace(/`[^`$]*`|'[^']*'/g, '')
        .split(/[\s+?:()]+/)
        .filter(Boolean);
      for (const name of names) expect(name).toMatch(/^(?:ICON_[A-Z]+|icon[A-Z]\w+|maximized)$/);
    }
  });
});
