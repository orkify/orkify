/**
 * The widget runs inside other people's websites. What the chat API, the GIF
 * search and the embedding page hand it is data, and must not be able to run
 * code in that website. Text goes through textContent; everything else that ends
 * up in the page goes through one of these functions.
 */

const LOCAL_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost']);

/**
 * The URL if it is safe to link to, load or open, otherwise null. Allowed are
 * https:, blob: (previews of files the visitor picked) and, on a local
 * development page, http: to the same machine.
 */
export function safeUrl(value: unknown, pageHost: string = location.hostname): null | string {
  if (typeof value !== 'string') return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol === 'https:' || url.protocol === 'blob:') return url.href;
  if (url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname) && LOCAL_HOSTS.has(pageHost)) {
    return url.href;
  }
  return null;
}

const DEFAULT_COLOR = '#6366f1';

/** The colour ends up in a stylesheet, so it must not contain anything else. */
export function safeColor(value: unknown): string {
  const color = typeof value === 'string' ? value.trim() : '';
  return /^(?:#[\da-f]{3,8}|[a-z]{3,30}|(?:rgb|hsl)a?\([\d\s.,%/]{5,60}\))$/i.test(color)
    ? color
    : DEFAULT_COLOR;
}

const RASTER_DATA_URL = /^data:image\/(?:png|jpeg|gif|webp);base64,[\w+/=]+$/;
const EMPTY_IMAGE =
  'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

interface Animation {
  assets?: Record<string, unknown>[];
  fonts?: { list?: Record<string, unknown>[] };
  segments?: unknown;
}

/**
 * Parse Lottie JSON from the API. The player adds stylesheets for the fonts it
 * names and loads the images and segments it refers to: into the embedding page,
 * from any address. Stickers are self-contained and need none of that.
 */
export function parseAnimation(json: string): Animation {
  const animation = JSON.parse(json) as Animation;
  delete animation.segments;
  for (const font of animation.fonts?.list ?? []) {
    delete font.fPath;
    font.fFamily = String(font.fFamily).replace(/[^\w -]/g, '');
  }
  for (const asset of animation.assets ?? []) {
    if (Array.isArray(asset.layers)) continue; // shapes to reuse, not a file
    asset.e = 1; // embedded: use `p` as it is
    asset.u = '';
    if (!RASTER_DATA_URL.test(String(asset.p))) asset.p = EMPTY_IMAGE;
  }
  return animation;
}
