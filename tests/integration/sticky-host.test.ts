import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { freePort, IsolatedHome } from './isolated-home.js';
import { IS_WINDOWS } from './setup.js';
import { eventually, orkify, waitForPortFree, waitForWorkersOnline } from './test-utils.js';

const APP = `
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
const server = createServer((req, res) => res.end('ok'));
const require = createRequire(${JSON.stringify(import.meta.url)});
const { Server } = require('socket.io');
require('@socket.io/sticky').setupWorker(new Server(server));
server.listen(0, '127.0.0.1');
`;

// The two loopback addresses stand for two interfaces: both are always reachable
// from this machine, so only what the balancer listens on decides the outcome.
const IPV4 = '127.0.0.1';
const IPV6 = '::1';

/** Whether this machine has the IPv6 loopback address at all. */
const hasIPv6 = await new Promise<boolean>((resolve) => {
  const server = createServer();
  server.once('error', () => resolve(false));
  server.listen(0, IPV6, () => server.close(() => resolve(true)));
});

/** Whether a request to the address is answered by the app. */
function answers(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, host);
    let response = '';
    socket.setTimeout(3000, () => socket.destroy());
    socket.on('connect', () =>
      socket.write('GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')
    );
    socket.on('data', (data) => (response += data));
    socket.on('error', () => {});
    socket.on('close', () =>
      resolve(response.startsWith('HTTP/1.1 200') && response.endsWith('ok'))
    );
  });
}

describe.runIf(hasIPv6)('address of the sticky balancer', () => {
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
    await waitForPortFree(port, IPV4);
    await waitForPortFree(port, IPV6);
  });

  afterAll(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('listens on 127.0.0.1 only by default', async () => {
    await start();
    await eventually(async () => expect(await answers(IPV4, port)).toBe(true));
    expect(await answers(IPV6, port)).toBe(false);
  });

  it('listens on the given address only', async () => {
    await start(`--host ${IPV6}`);
    await eventually(async () => expect(await answers(IPV6, port)).toBe(true));
    expect(await answers(IPV4, port)).toBe(false);
  });

  it('listens on all IPv4 interfaces with --host 0.0.0.0', async () => {
    await start('--host 0.0.0.0');
    await eventually(async () => expect(await answers(IPV4, port)).toBe(true));
    expect(await answers(IPV6, port)).toBe(false);
  });

  it('listens on all interfaces with --host ::', async () => {
    await start('--host ::');
    await eventually(async () => expect(await answers(IPV6, port)).toBe(true));
    expect(await answers(IPV4, port)).toBe(true);
  });

  it('refuses a host that is not an IP address', async () => {
    port = await freePort();
    const output = orkify(
      `up ${script} -n ${appName} -w 2 --sticky --port ${port} --host example.com`
    );
    expect(output).toContain('--host must be an IP address');
    expect(orkify('list')).not.toContain(appName);
  });
});

// A daemon of its own: `restore` in the shared one would bring back the processes
// of other test files. Not on Windows, where all daemons of a user share one pipe.
describe.runIf(hasIPv6 && !IS_WINDOWS)('address of the sticky balancer after a restore', () => {
  let home: IsolatedHome;

  beforeAll(() => {
    home = new IsolatedHome();
  });
  afterAll(() => home.remove());

  it('is the one the process was started with', async () => {
    const script = join(home.path, 'app.mjs');
    writeFileSync(script, APP);
    const port = await freePort();
    const online = () =>
      eventually(async () => expect(await answers(IPV6, port)).toBe(true), 30_000);

    home.run([
      'up',
      script,
      '-n',
      'app',
      '-w',
      '2',
      '--sticky',
      '--port',
      String(port),
      '--host',
      IPV6,
    ]);
    await online();
    home.run(['snap']);
    expect(home.read('snapshot.yml')).toMatch(/"?host"?: ['"]?::1/);

    home.run(['kill', '--force']);
    await waitForPortFree(port, IPV6);
    home.run(['restore']);
    await online();
    expect(await answers(IPV4, port)).toBe(false);
  }, 90_000);
});
