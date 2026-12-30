import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freePort, IsolatedHome } from './isolated-home.js';
import { IS_WINDOWS } from './setup.js';
import { eventually } from './test-utils.js';

const REMOTE_KEY = `orkify_mcp_${'cd'.repeat(24)}`;

describe.skipIf(IS_WINDOWS)('changing the MCP transport of a running daemon', () => {
  const home = IS_WINDOWS ? (null as never) : new IsolatedHome();
  let dashboard: Server;
  let localKey: string;
  let env: Record<string, string>;
  let mcpEnabled = true;
  let configs = 0;

  /** HTTP status for a key, or null if nothing listens there. */
  async function ask(port: number, key: string): Promise<null | number> {
    const params = { protocolVersion: '2025-06-18', capabilities: {} };
    try {
      const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${key}`,
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { ...params, clientInfo: { name: 'test', version: '1' } },
        }),
      });
      await response.body?.cancel();
      return response.status;
    } catch {
      return null;
    }
  }

  const mcp = (...args: string[]) => home.run(['mcp', ...args], env);
  const status = () => mcp('status');
  /** Let the dashboard send its config again. */
  const newConfig = () => configs++;

  beforeAll(async () => {
    dashboard = createServer((req, res) => {
      req.resume().on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        const key = {
          name: 'remote',
          key_hash: createHash('sha256').update(REMOTE_KEY).digest('hex'),
          tools: ['list'],
          allowed_ips: [],
        };
        res.end(
          JSON.stringify({
            ok: true,
            config: { alert_rules: [], mcp: { enabled: mcpEnabled, keys: [key] } },
            config_hash: `config-${configs}`,
          })
        );
      });
    });
    await new Promise<void>((resolve) => dashboard.listen(0, '127.0.0.1', resolve));
    env = {
      ORKIFY_API_KEY: 'orkify_test',
      ORKIFY_API_HOST: `http://127.0.0.1:${(dashboard.address() as AddressInfo).port}`,
    };
    const script = join(home.path, 'app.mjs');
    writeFileSync(script, 'setInterval(() => {}, 1000);');
    home.run(['up', script, '-n', 'app', '--cwd', home.path], env);
    localKey = mcp('keygen', '--name', 'local').trim();
  });

  afterAll(() => {
    home.remove();
    dashboard.closeAllConnections();
    dashboard.close();
  });

  it('always leaves exactly the new server', { timeout: 120_000 }, async () => {
    const [a, b, c, d] = await Promise.all([freePort(), freePort(), freePort(), freePort()]);
    mcp('--simple-http', '--port', `${a}`);
    expect(await ask(a, localKey)).toBe(200);

    // simple-http → simple-http
    mcp('--simple-http', '--port', `${b}`);
    expect(await ask(a, localKey)).toBeNull();
    expect(await ask(b, localKey)).toBe(200);

    // simple-http → advanced-http
    mcp('--advanced-http', '--port', `${c}`);
    expect(await ask(b, localKey)).toBeNull();
    // Telemetry is sent every 10 seconds
    await eventually(async () => expect(await ask(c, REMOTE_KEY)).toBe(200), 30_000);
    expect(await ask(c, localKey)).toBe(401);
    expect(status()).toContain(`(advanced-http) on http://127.0.0.1:${c}/mcp`);

    // advanced-http → advanced-http; the config is known already
    mcp('--advanced-http', '--port', `${d}`);
    expect(await ask(c, REMOTE_KEY)).toBeNull();
    await eventually(async () => expect(await ask(d, REMOTE_KEY)).toBe(200), 30_000);

    // advanced-http → simple-http, even on the same port
    mcp('--simple-http', '--port', `${d}`);
    expect(await ask(d, REMOTE_KEY)).toBe(401);
    expect(await ask(d, localKey)).toBe(200);
    expect(status()).toContain(`(simple-http) on http://127.0.0.1:${d}/mcp`);

    expect(mcp('stop')).toContain('stopped');
    expect(await ask(d, localKey)).toBeNull();
    expect(status()).toContain('not running');
  });

  it('stop also ends the wait for the config', { timeout: 120_000 }, async () => {
    mcpEnabled = false;
    newConfig();
    const port = await freePort();
    mcp('--advanced-http', '--port', `${port}`);
    await new Promise((resolve) => setTimeout(resolve, 11_000)); // one flush
    expect(status()).not.toContain('MCP server running');
    expect(status()).toContain('waiting');

    expect(mcp('stop')).toContain('stopped');
    mcpEnabled = true;
    newConfig();
    await new Promise((resolve) => setTimeout(resolve, 21_000)); // two flushes
    expect(await ask(port, REMOTE_KEY)).toBeNull();
    expect(status()).toContain('not running');
  });
});
