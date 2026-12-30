import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { checkHealth, localHosts } from '../src/health-check.js';
import { freePort } from './integration/isolated-home.js';

const hasIPv6 = await new Promise<boolean>((resolve) => {
  const server = createServer();
  server.once('error', () => resolve(false));
  server.listen(0, '::1', () => server.close(() => resolve(true)));
});

describe('localHosts', () => {
  it.each([
    ['127.0.0.1', ['127.0.0.1']],
    ['::1', ['::1']],
    ['192.168.1.5', ['192.168.1.5']],
    ['0.0.0.0', ['127.0.0.1']],
    // All addresses of IPv6, which may or may not include IPv4
    ['::', ['127.0.0.1', '::1']],
    [undefined, ['127.0.0.1', '::1']],
    [null, ['127.0.0.1', '::1']],
  ])('%s is asked at %j', (address, hosts) => {
    expect(localHosts(address)).toEqual(hosts);
  });
});

describe.runIf(hasIPv6)('checkHealth with two servers on one port', () => {
  const servers: Server[] = [];
  const requests = new Map<string, number>();

  afterEach(async () => {
    await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
    servers.length = 0;
    requests.clear();
  });

  function listen(host: string, port: number, status: number): Promise<void> {
    const server = createServer((_req, res) => {
      requests.set(host, (requests.get(host) ?? 0) + 1);
      res.statusCode = status;
      res.setHeader('Connection', 'close');
      res.end();
    });
    servers.push(server);
    return new Promise((resolve) => server.listen(port, host, resolve));
  }

  const BOTH = ['127.0.0.1', '::1'];

  it('takes the answer of the app, not of whoever listens on the other address', async () => {
    const port = await freePort();
    await listen('127.0.0.1', port, 200);
    await listen('::1', port, 500);
    await checkHealth(BOTH, port, '/health');
    expect(requests.get('::1')).toBeUndefined();
  });

  it('does not let the other address vouch for an app that is not healthy', async () => {
    const port = await freePort();
    await listen('127.0.0.1', port, 500);
    await listen('::1', port, 200);
    await expect(checkHealth(BOTH, port, '/health')).rejects.toThrow(
      `Health check failed: http://127.0.0.1:${port}/health`
    );
    expect(requests.get('::1')).toBeUndefined();
    expect(requests.get('127.0.0.1')).toBe(3);
  });

  it('finds an app that only listens on the second address', async () => {
    const port = await freePort();
    await listen('::1', port, 200);
    await checkHealth(BOTH, port, '/health');
    expect(requests.get('::1')).toBe(1);
  });

  it('fails when nobody listens', async () => {
    const port = await freePort();
    await expect(checkHealth(BOTH, port, '/health')).rejects.toThrow('Health check failed');
  });
});
