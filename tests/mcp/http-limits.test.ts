import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { type AddressInfo, connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { McpHttpServer } from '../../src/mcp/http.js';

const { configFile } = vi.hoisted(() => ({ configFile: { path: '' } }));
vi.mock('../../src/constants.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  get MCP_CONFIG_FILE() {
    return configFile.path;
  },
}));
configFile.path = join(mkdtempSync(join(tmpdir(), 'orkify-mcp-')), 'mcp.yml');

const { loadMcpConfig } = await import('../../src/mcp/auth.js');
const { startMcpHttpServer } = await import('../../src/mcp/http.js');

let mcp: McpHttpServer;
let port: number;
let sockets: Socket[];

beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  sockets = [];
  mcp = await startMcpHttpServer({ port: 0, bind: '127.0.0.1', skipSignalHandlers: true });
  port = (mcp.server.address() as AddressInfo).port;
});

afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  await mcp.shutdown();
  vi.restoreAllMocks();
});

afterAll(() => rmSync(dirname(configFile.path), { recursive: true, force: true }));

/** Connections the server has not closed. */
const open = () => sockets.filter((socket) => !socket.closed).length;

async function connectMany(count: number, send = ''): Promise<void> {
  for (let i = 0; i < count; i++) {
    const socket = connect(port, '127.0.0.1');
    socket.on('error', () => {});
    socket.resume();
    if (send) socket.write(send);
    sockets.push(socket);
    await new Promise((resolve) => socket.once('connect', resolve).once('close', resolve));
  }
  await new Promise((resolve) => setTimeout(resolve, 100));
}

describe('connections', () => {
  it('are limited', async () => {
    await connectMany(180);
    expect(open()).toBeLessThanOrEqual(100);
    expect(open()).toBeGreaterThan(50);
  });

  it('are closed when no request arrives', { timeout: 30_000 }, async () => {
    await connectMany(3);
    await connectMany(3, 'POST /mcp HTTP/1.1\r\nHost: localhost\r\n');
    expect(open()).toBe(6);
    await vi.waitFor(() => expect(open()).toBe(0), { timeout: 20_000, interval: 200 });
  });

  it('that cannot be accepted do not end the daemon', () => {
    const error = Object.assign(new Error('accept EMFILE'), { code: 'EMFILE' });
    expect(() => mcp.server.emit('error', error)).not.toThrow();
    mcp.server.emit('error', error);
    const logged = vi
      .mocked(console.error)
      .mock.calls.filter((args) => args.join(' ').includes('EMFILE'));
    expect(logged).toHaveLength(1); // they come in large numbers
  });
});

it('answers malformed JSON without details of the server', async () => {
  const token = `orkify_mcp_${'cd'.repeat(24)}`;
  const key = { name: 'a', token, tools: ['*'] };
  writeFileSync(configFile.path, JSON.stringify({ keys: [key] }));
  await mcp.shutdown(); // forgets the file it has read
  mcp = await startMcpHttpServer({ port: 0, bind: '127.0.0.1', skipSignalHandlers: true });
  port = (mcp.server.address() as AddressInfo).port;

  const send = (body: string) =>
    fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body,
    });
  const malformed = await send('{');
  expect(malformed.status).toBe(400);
  expect(await malformed.json()).toEqual({
    jsonrpc: '2.0',
    error: { code: -32700, message: 'Parse error' },
    id: null,
  });
  const tooLarge = await send(JSON.stringify('x'.repeat(200_000)));
  expect(tooLarge.status).toBe(413);
  expect(await tooLarge.text()).not.toMatch(/node_modules|\bat /);
});

describe('shutdown', () => {
  it(
    'does not wait for a client that never finishes its request',
    { timeout: 20_000 },
    async () => {
      const head = 'POST /mcp HTTP/1.1\r\nHost: localhost\r\nContent-Length: 10\r\n\r\n';
      await connectMany(1, `${head.replace('Content-Length: 10', 'Expect: x')}`);
      await connectMany(2, head.slice(0, -2));
      const result = await Promise.race([
        mcp.shutdown().then(() => 'done'),
        new Promise((resolve) => setTimeout(() => resolve('still waiting'), 8000)),
      ]);
      expect(result).toBe('done');
      await vi.waitFor(() => expect(open()).toBe(0));
    }
  );

  it('forgets the local keys', async () => {
    const token = `orkify_mcp_${'ab'.repeat(24)}`;
    const config = (name: string) => JSON.stringify({ keys: [{ name, token, tools: ['*'] }] });
    writeFileSync(configFile.path, config('one'));
    expect(loadMcpConfig().keys[0].name).toBe('one');
    writeFileSync(configFile.path, config('two'));
    expect(loadMcpConfig().keys[0].name).toBe('one'); // read again only after a change is noticed
    await mcp.shutdown();
    expect(loadMcpConfig().keys[0].name).toBe('two');
  });
});
