import { open } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import { z } from 'zod';
import { extractContext, parseBrowserFrames, type StackFrame } from './utils.js';

// ── Rate Limiter ────────────────────────────────────────────────────────

const MAX_ERRORS_PER_WINDOW = 10; // per client
const MAX_TOTAL_ERRORS_PER_WINDOW = 100; // all clients together
const WINDOW_MS = 10_000;

interface RateBucket {
  count: number;
  resetAt: number;
}

const rateLimits = new Map<string, RateBucket>();
let total: RateBucket = { count: 0, resetAt: 0 };

/** Periodic cleanup to prevent unbounded Map growth. */
let cleanupTimer: null | ReturnType<typeof setInterval> = null;

function ensureCleanupTimer(): void {
  if (cleanupTimer) return;
  cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, bucket] of rateLimits) {
      if (bucket.resetAt <= now) rateLimits.delete(key);
    }
    if (rateLimits.size === 0 && cleanupTimer) {
      clearInterval(cleanupTimer);
      cleanupTimer = null;
    }
  }, 30_000);
  cleanupTimer.unref();
}

/**
 * The client may be able to choose its own name (see getClientName), so there is
 * also a limit for all clients together. Only accepted requests count towards it:
 * one page that reports errors in a loop does not use it up for everyone.
 */
function isRateLimited(client: string): boolean {
  const now = Date.now();
  if (total.resetAt <= now) total = { count: 0, resetAt: now + WINDOW_MS };
  if (total.count >= MAX_TOTAL_ERRORS_PER_WINDOW) return true;

  let bucket = rateLimits.get(client);
  if (!bucket || bucket.resetAt <= now) {
    bucket = { count: 0, resetAt: now + WINDOW_MS };
    rateLimits.set(client, bucket);
    ensureCleanupTimer();
  }
  if (bucket.count >= MAX_ERRORS_PER_WINDOW) return true;

  bucket.count++;
  total.count++;
  return false;
}

// ── Validation ──────────────────────────────────────────────────────────

const MAX_BODY_SIZE = 65_536; // 64 KB
const MAX_STACK_LINES = 100;
/** Reports are sent right away. A larger difference means the clock of the client is wrong. */
const MAX_CLOCK_DIFFERENCE = 60 * 60 * 1000;

const browserErrorSchema = z.object({
  name: z.string().max(256),
  message: z.string().max(4096),
  stack: z.string().max(32_768),
  errorType: z.enum(['browser:error', 'browser:unhandledRejection']),
  url: z.string().max(2048),
  userAgent: z.string().max(512),
  timestamp: z.number().transform((time) => {
    const now = Date.now();
    return Math.abs(time - now) <= MAX_CLOCK_DIFFERENCE ? Math.trunc(time) : now;
  }),
});

// ── Request Body ────────────────────────────────────────────────────────

/** Read the body as text. Stops at `limit` bytes and returns null if there is more. */
async function readBody(request: Request, limit: number): Promise<null | string> {
  if (!request.body) return '';
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    bytes += value.byteLength;
    if (bytes > limit) {
      reader.cancel().catch(() => {}); // the rest is never read
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

// ── Source Context Builder ──────────────────────────────────────────────

interface SourceContextFrame {
  file: string;
  line: number;
  column: number;
  pre: string[];
  target: string;
  post: string[];
}

// The daemon loads a source map for each file it gets context for, so a report
// must not be able to name every chunk of the app.
const MAX_CONTEXT_FILES = 5;
const MAX_CONTEXT_FILE_SIZE = 5 * 1024 * 1024;
/** Minified code can have the whole file in one line */
const MAX_CONTEXT_LINE_LENGTH = 1000;

/** Shorten a line to the part around `column`. */
function clipLine(line: string, column = 1): string {
  if (line.length <= MAX_CONTEXT_LINE_LENGTH) return line;
  const middle = Math.min(column, line.length) - MAX_CONTEXT_LINE_LENGTH / 2;
  const start = Math.max(0, middle);
  return line.slice(start, start + MAX_CONTEXT_LINE_LENGTH);
}

async function readSource(file: string): Promise<null | string> {
  try {
    const handle = await open(file, 'r');
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > MAX_CONTEXT_FILE_SIZE) return null;
      return await handle.readFile('utf8');
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

/**
 * Build source context for frames — ONLY from files under `.next/static`.
 * Stack frames come from an unauthenticated browser report, so a forged stack
 * could otherwise pull lines of any server file into the dashboard. Browser
 * code is always served from `/_next/static/`, so nothing legitimate is lost.
 */
async function buildSourceContext(
  frames: StackFrame[],
  cwd: string
): Promise<SourceContextFrame[]> {
  const staticRoot = resolve(cwd, '.next', 'static') + sep;
  const framesByFile = new Map<string, StackFrame[]>();
  for (const frame of frames) {
    if (!resolve(frame.file).startsWith(staticRoot)) continue;
    const others = framesByFile.get(frame.file);
    if (others) others.push(frame);
    else if (framesByFile.size < MAX_CONTEXT_FILES) framesByFile.set(frame.file, [frame]);
  }

  const contexts = new Map<StackFrame, SourceContextFrame>();
  // One file at a time, so that other requests get their turn in between
  for (const [file, fileFrames] of framesByFile) {
    const source = await readSource(file);
    if (source === null) continue;
    for (const frame of fileFrames) {
      const context = extractContext(source, frame.line);
      if (!context) continue;
      contexts.set(frame, {
        file,
        line: frame.line,
        column: frame.column,
        pre: context.pre.map((line) => clipLine(line)),
        target: clipLine(context.target, frame.column),
        post: context.post.map((line) => clipLine(line)),
      });
    }
  }
  return frames.flatMap((frame) => contexts.get(frame) ?? []);
}

// ── Request Handler ─────────────────────────────────────────────────────

export interface ErrorHandlerOptions {
  /**
   * Request header in which your own proxy passes on the client's IP address,
   * e.g. `cf-connecting-ip` (Cloudflare) or `x-real-ip` (nginx). The proxy has to
   * overwrite what the client sends. Of `x-forwarded-for`, the last entry counts:
   * the one that the proxy in front of the app added.
   */
  clientIpHeader?: string;
  /**
   * Send the source lines around each stack frame to the dashboard. Default: true.
   * Without them, minified browser stacks are not mapped back to the original source.
   */
  sourceContext?: boolean;
}

/**
 * The name to limit requests by. A route handler does not see the socket, only
 * headers. Unless the app names a header it can rely on, this is what the client
 * claims: enough to keep honest clients apart, but no protection on its own.
 */
function getClientName(headers: Headers, trustedHeader?: string): string {
  const header = (name: string, entry: number) => headers.get(name)?.split(',').at(entry)?.trim();
  const name = trustedHeader
    ? header(trustedHeader, -1)
    : header('cf-connecting-ip', 0) || header('x-forwarded-for', 0) || header('x-real-ip', 0);
  return (name || 'unknown').slice(0, 64);
}

/**
 * Browsers always send Origin on POST requests, so this blocks other sites and
 * non-browser clients (curl/bots). Behind reverse proxies (nginx, Cloudflare),
 * Host may be internal while Origin is public. X-Forwarded-Host carries the
 * original Host; a page of another site cannot set it without a CORS preflight.
 */
function isSameOrigin(request: Request): boolean {
  const host =
    request.headers.get('x-forwarded-host') ||
    request.headers.get('host') ||
    new URL(request.url).host;
  try {
    // Fails for a missing origin and for "null" (sandboxed frames, file://)
    const origin = new URL(request.headers.get('origin') ?? '');
    if (origin.protocol !== 'http:' && origin.protocol !== 'https:') return false;
    // Host may name the default port or use capital letters, an origin never does
    if (!/^[\w.:[\]-]+$/.test(host)) return false;
    return new URL(`${origin.protocol}//${host}`).host === origin.host;
  } catch {
    return false;
  }
}

/**
 * Next.js API route handler for browser error reporting.
 *
 * Create `app/orkify/errors/route.ts`:
 * ```ts
 * export { POST } from '@orkify/next/error-handler';
 * ```
 *
 * With options:
 * ```ts
 * import { createErrorHandler } from '@orkify/next/error-handler';
 *
 * export const POST = createErrorHandler({ clientIpHeader: 'cf-connecting-ip' });
 * ```
 */
export function createErrorHandler(
  options: ErrorHandlerOptions = {}
): (request: Request) => Promise<Response> {
  return (request) => handleRequest(request, options);
}

export const POST = createErrorHandler();

async function handleRequest(request: Request, options: ErrorHandlerOptions): Promise<Response> {
  try {
    // 1. Validate origin
    if (!isSameOrigin(request)) {
      return Response.json({ ok: false }, { status: 403 });
    }

    // 2. Check content length
    const contentLength = request.headers.get('content-length');
    if (contentLength && parseInt(contentLength, 10) > MAX_BODY_SIZE) {
      return Response.json({ ok: false }, { status: 413 });
    }

    // 3. Rate limit
    if (isRateLimited(getClientName(request.headers, options.clientIpHeader))) {
      return Response.json({ ok: false }, { status: 429 });
    }

    // 4. Parse and validate body. Content-Length can be missing or wrong.
    const raw = await readBody(request, MAX_BODY_SIZE);
    if (raw === null) {
      return Response.json({ ok: false }, { status: 413 });
    }

    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return Response.json({ ok: false }, { status: 400 });
    }

    const parsed = browserErrorSchema.safeParse(body);
    if (!parsed.success) {
      return Response.json({ ok: false }, { status: 400 });
    }

    const data = parsed.data;
    if (typeof process.send !== 'function') return Response.json({ ok: true });

    // 5. Truncate stack to max lines
    const stackLines = data.stack.split('\n');
    const truncatedStack =
      stackLines.length > MAX_STACK_LINES
        ? stackLines.slice(0, MAX_STACK_LINES).join('\n')
        : data.stack;

    // 6. Parse browser stack → frames, map URLs to file paths
    const cwd = process.cwd();
    const frames = parseBrowserFrames(truncatedStack, cwd);

    // 7. Build source context from bundled files on disk
    const sourceContext =
      options.sourceContext === false ? [] : await buildSourceContext(frames, cwd);
    const topFrame = frames[0] ?? null;

    // 8. Relay to daemon via IPC
    process.send({
      __orkify: true,
      type: 'error',
      data: {
        errorType: data.errorType,
        name: data.name,
        message: data.message,
        stack: truncatedStack,
        fingerprint: '', // Daemon recomputes this
        sourceContext: sourceContext.length > 0 ? sourceContext : null,
        topFrame,
        diagnostics: null,
        timestamp: data.timestamp,
        nodeVersion: '',
        pid: 0,
        url: data.url,
        userAgent: data.userAgent,
      },
    });

    return Response.json({ ok: true });
  } catch {
    // Never crash the app for error reporting
    return Response.json({ ok: true });
  }
}
