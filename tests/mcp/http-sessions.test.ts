import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpHttpServer } from '../../src/mcp/http.js';

const MAX_PER_KEY = 3;
const MAX_TOTAL = 5;

const { configFile, limits } = vi.hoisted(() => ({
  configFile: { path: '' },
  limits: { perKey: 0, total: 0 },
}));
vi.mock('../../src/constants.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  get MCP_MAX_SESSIONS_PER_KEY() {
    return limits.perKey;
  },
  get MCP_MAX_SESSIONS() {
    return limits.total;
  },
  get MCP_CONFIG_FILE() {
    return configFile.path;
  },
}));
configFile.path = join(mkdtempSync(join(tmpdir(), 'orkify-mcp-')), 'mcp.yml');

const real =
  await vi.importActual<typeof import('../../src/constants.js')>('../../src/constants.js');
const { startMcpHttpServer } = await import('../../src/mcp/http.js');

const [A, B, C] = ['aa', 'bb', 'cc'].map((part) => `orkify_mcp_${part.repeat(24)}`);
let mcp: McpHttpServer;
let url: string;

beforeEach(async () => {
  // Small numbers, so most tests do not need hundreds of sessions
  limits.perKey = MAX_PER_KEY;
  limits.total = MAX_TOTAL;
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const keys = [A, B, C].map((token) => ({ name: 'same name', token, tools: ['logs'] }));
  writeFileSync(configFile.path, JSON.stringify({ keys }));
  mcp = await startMcpHttpServer({ port: 0, bind: '127.0.0.1', skipSignalHandlers: true });
  url = `http://127.0.0.1:${(mcp.server.address() as AddressInfo).port}/mcp`;
});

afterEach(async () => {
  await mcp.shutdown();
  vi.restoreAllMocks();
});

afterAll(() => rmSync(dirname(configFile.path), { recursive: true, force: true }));

const send = (token: string, method: string, params: object = {}, session?: string) =>
  fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${token}`,
      ...(session && { 'Mcp-Session-Id': session }),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });

const initialize = (token: string) =>
  send(token, 'initialize', {
    protocolVersion: '2025-03-26',
    capabilities: {},
    clientInfo: { name: 'test', version: '1.0.0' },
  });

async function open(token: string): Promise<string> {
  const response = await initialize(token);
  await response.text();
  expect(response.status).toBe(200);
  return response.headers.get('mcp-session-id') as string;
}

/** Which sessions still exist. Asking counts as using them. */
async function alive(token: string, sessions: string[]): Promise<string[]> {
  const result: string[] = [];
  for (const session of sessions) {
    const response = await send(token, 'ping', {}, session);
    await response.text();
    if (response.status === 200) result.push(session);
  }
  return result;
}

describe('sessions', () => {
  it('are limited per key: the least recently used one is closed', async () => {
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now++);
    const sessions: string[] = [];
    for (let i = 0; i < MAX_PER_KEY; i++) sessions.push(await open(A));
    const [first, second, third] = sessions;
    expect(await alive(A, [first])).toEqual([first]); // now `second` is the oldest

    const fourth = await open(A);
    expect(await alive(A, [first, second, third, fourth])).toEqual([first, third, fourth]);

    // Another key is not affected
    const other = await open(B);
    expect(await alive(B, [other])).toEqual([other]);
  });

  it('are limited to 20 per key and 200 in total by default', async () => {
    expect(real.MCP_MAX_SESSIONS_PER_KEY).toBe(20);
    expect(real.MCP_MAX_SESSIONS).toBe(200);
    limits.perKey = real.MCP_MAX_SESSIONS_PER_KEY;
    limits.total = real.MCP_MAX_SESSIONS;
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now++);

    const sessions: string[] = [];
    for (let i = 0; i < 20; i++) sessions.push(await open(A));
    expect(await alive(A, sessions)).toEqual(sessions); // none closed below the limit
    sessions.push(await open(A));
    expect(await alive(A, sessions)).toEqual(sessions.slice(1));
    const other = await open(B);
    expect(await alive(B, [other])).toEqual([other]);
  });

  it('stay within the limit of a key when many are opened at once', async () => {
    const sessions = await Promise.all(Array.from({ length: 12 }, () => open(A)));
    expect(await alive(A, sessions)).toHaveLength(MAX_PER_KEY);
  });

  it('are limited in total: other keys get an error', async () => {
    const a = [await open(A), await open(A), await open(A)];
    const b = [await open(B), await open(B)];
    expect(a.length + b.length).toBe(MAX_TOTAL);

    const refused = await initialize(C);
    expect(refused.status).toBe(503);
    expect(refused.headers.get('mcp-session-id')).toBeNull();
    expect(await refused.json()).toEqual({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Too many open sessions. Try again later.' },
      id: 1,
    });
    // Nobody lost a session, and a key at its own limit can still replace one
    expect(await alive(A, a)).toEqual(a);
    expect(await alive(B, b)).toEqual(b);
    const replacement = await open(A);
    expect(await alive(A, [...a, replacement])).toHaveLength(MAX_PER_KEY);

    // A closed session makes room again
    await fetch(url, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${B}`, 'Mcp-Session-Id': b[0] },
    });
    await open(C);
  });

  it('stay within the total limit when many keys open them at once', async () => {
    const responses = await Promise.all(
      Array.from({ length: 12 }, (_, i) => initialize([A, B, C][i % 3]))
    );
    const statuses = await Promise.all(
      responses.map(async (response) => {
        await response.text();
        return response.status;
      })
    );
    expect(statuses).toContain(503);
    let count = 0;
    for (const [i, token] of [A, B, C].entries()) {
      const own = responses.filter((r, j) => j % 3 === i && r.status === 200);
      const ids = own.map((r) => r.headers.get('mcp-session-id') as string);
      count += (await alive(token, ids)).length;
    }
    expect(count).toBeGreaterThan(0);
    expect(count).toBeLessThanOrEqual(MAX_TOTAL);
  });

  it('are not kept when the first request is not a valid initialize', async () => {
    const close = vi.spyOn(StreamableHTTPServerTransport.prototype, 'close');
    const kept = [await open(A), await open(A), await open(A)];
    expect(close).not.toHaveBeenCalled();
    for (const [method, params] of [
      ['tools/list', {}],
      ['initialize', { protocolVersion: 1 }],
    ] as const) {
      close.mockClear();
      const response = await send(A, method, params);
      await response.text();
      expect(response.status).toBe(400);
      expect(response.headers.get('mcp-session-id')).toBeNull();
      expect(close).toHaveBeenCalledTimes(1);
    }
    expect(await alive(A, kept)).toEqual(kept);
  });
});
