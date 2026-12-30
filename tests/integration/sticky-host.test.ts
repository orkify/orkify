import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { freePort } from './isolated-home.js';
import { httpGet, orkify, waitForPortFree, waitForWorkersOnline } from './test-utils.js';

const APP = `
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
const server = createServer((req, res) => res.end('ok'));
const require = createRequire(${JSON.stringify(import.meta.url)});
const { Server } = require('socket.io');
require('@socket.io/sticky').setupWorker(new Server(server));
server.listen(0, '127.0.0.1');
`;

/** An IPv4 address of this machine that other machines can reach, if it has one. */
const outside = Object.values(networkInterfaces())
  .flat()
  .find((address) => address?.family === 'IPv4' && !address.internal)?.address;

/** Whether a TCP connection to the address is accepted. */
function accepts(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, host);
    socket.setTimeout(3000, () => socket.destroy());
    socket.on('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('close', () => resolve(false));
    socket.on('error', () => {});
  });
}

describe('address of the sticky balancer', () => {
  const appName = 'test-sticky-host';
  let tempDir: string;
  let script: string;
  let port: number;

  async function start(options = ''): Promise<void> {
    port = await freePort();
    orkify(`up ${script} -n ${appName} -w 2 --sticky --port ${port} ${options}`);
    await waitForWorkersOnline(appName, 2);
  }

  beforeAll(() => {
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), 'orkify-sticky-host-')));
    script = join(tempDir, 'app.mjs');
    writeFileSync(script, APP);
  });

  afterEach(async () => {
    orkify(`delete ${appName}`);
    await waitForPortFree(port);
  });

  afterAll(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it.runIf(outside)('is reachable from this machine only by default', async () => {
    await start();
    expect((await httpGet(`http://127.0.0.1:${port}/`)).status).toBe(200);
    expect(await accepts(outside as string, port)).toBe(false);
  });

  it.runIf(outside)('listens on all interfaces with --host 0.0.0.0', async () => {
    await start('--host 0.0.0.0');
    expect((await httpGet(`http://127.0.0.1:${port}/`)).status).toBe(200);
    expect((await httpGet(`http://${outside}:${port}/`)).status).toBe(200);
  });

  it.runIf(outside)('listens on the given address only', async () => {
    await start(`--host ${outside}`);
    expect((await httpGet(`http://${outside}:${port}/`)).status).toBe(200);
    expect(await accepts('127.0.0.1', port)).toBe(false);
  });

  it.runIf(outside)('keeps the address across snap and restore', async () => {
    await start('--host 0.0.0.0');
    orkify('snap');
    orkify(`delete ${appName}`);
    await waitForPortFree(port);
    orkify('restore');
    await waitForWorkersOnline(appName, 2);
    expect((await httpGet(`http://${outside}:${port}/`)).status).toBe(200);
  });

  it('refuses a host that is not an IP address', async () => {
    port = await freePort();
    const output = orkify(
      `up ${script} -n ${appName} -w 2 --sticky --port ${port} --host example.com`
    );
    expect(output).toContain('--host');
    expect(orkify('list')).not.toContain(appName);
  });
});
