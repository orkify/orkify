/** What the docs and the React component embed is one exact, published file. */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WIDGET_INTEGRITY, WIDGET_SRC } from '../../packages/chat/src/embed.js';

const root = join(import.meta.dirname, '../..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const { version } = JSON.parse(read('packages/chat/package.json')) as { version: string };
const hash = createHash('sha384').update(read('packages/chat/orkify-chat.js')).digest('base64');

describe('documented widget snippet', () => {
  it('has the version of the package and the hash of the committed bundle', () => {
    expect(WIDGET_SRC).toBe(`https://cdn.jsdelivr.net/npm/@orkify/chat@${version}/orkify-chat.js`);
    expect(WIDGET_INTEGRITY).toBe(`sha384-${hash}`);
  });

  it.each(['README.md', 'packages/chat/README.md'])('%s only embeds that file', (path) => {
    const tags = [...read(path).matchAll(/<script\b[^>]*>/gi)].map(([tag]) => tag);
    if (path.includes('chat')) expect(tags.length).toBeGreaterThan(2);
    for (const tag of tags) {
      if (!/src="https:/.test(tag)) continue; // hosted by the website itself
      expect(tag).toContain(`src="${WIDGET_SRC}"`);
      expect(tag).toContain(`integrity="${WIDGET_INTEGRITY}"`);
      expect(tag).toContain('crossorigin="anonymous"');
    }
    expect(read(path)).not.toMatch(/npm\/@orkify\/chat\/orkify-chat\.js/);
  });

  it('the build step agrees', () => {
    const result = spawnSync('node', [join(root, 'scripts/widget-sri.js'), '--check'], {
      encoding: 'utf8',
    });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`sha384-${hash}`);
  });
});

describe('OrkifyChat', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.doUnmock('react');
    vi.resetModules();
  });

  async function render(props: object): Promise<Record<string, unknown>> {
    const scripts: Record<string, unknown>[] = [];
    vi.stubGlobal('window', {});
    vi.stubGlobal('document', {
      body: { appendChild: (script: Record<string, unknown>) => scripts.push(script) },
      createElement: () => ({ dataset: {} }),
    });
    vi.doMock('react', () => ({
      useEffect: (effect: () => void) => effect(),
      useRef: (current: unknown) => ({ current }),
    }));
    const { OrkifyChat } = await import('../../packages/chat/src/react.js');
    OrkifyChat({ widgetKey: 'wk_x', ...props });
    return scripts[0];
  }

  it('loads the pinned file by default', async () => {
    expect(await render({})).toMatchObject({
      crossOrigin: 'anonymous',
      integrity: WIDGET_INTEGRITY,
      src: WIDGET_SRC,
    });
  });

  it('leaves your own copy alone', async () => {
    const script = await render({ src: '/orkify-chat.js' });
    expect(script.src).toBe('/orkify-chat.js');
    expect(script).not.toHaveProperty('integrity');
    expect(script).not.toHaveProperty('crossOrigin');
  });

  it('checks your own copy if you pass a hash', async () => {
    const script = await render({ src: 'https://a.test/x.js', integrity: 'sha384-abc' });
    expect(script).toMatchObject({ crossOrigin: 'anonymous', integrity: 'sha384-abc' });
  });
});
