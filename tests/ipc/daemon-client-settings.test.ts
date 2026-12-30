import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Short, because the length of a socket path is limited. Set before the paths are computed.
const { home } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const home = mkdtempSync(process.platform === 'win32' ? 'ozC' : '/tmp/ozC.');
  vi.stubEnv('HOME', home);
  return { home };
});
const { DAEMON_LOCK_FILE, DAEMON_PID_FILE, ORKIFY_HOME, SOCKET_PATH } =
  await import('../../src/constants.js');
const { DaemonClient } = await import('../../src/ipc/DaemonClient.js');

describe.skipIf(process.platform === 'win32')('settings of a command', () => {
  let server: Server;
  let received: string;
  let client: InstanceType<typeof DaemonClient>;
  const listen = () => {
    writeFileSync(DAEMON_PID_FILE, String(process.pid));
    return new Promise<void>((resolve) => server.listen(SOCKET_PATH, resolve));
  };

  beforeEach(() => {
    if (!ORKIFY_HOME.startsWith(home)) throw new Error('would use the real home folder');
    mkdirSync(ORKIFY_HOME, { recursive: true });
    client = new DaemonClient();
    received = '';
    server = createServer((socket) => socket.on('data', (data) => (received += data)));
    vi.stubEnv('ORKIFY_API_KEY', undefined);
    vi.stubEnv('ORKIFY_ALLOW_SECRET_ENV', undefined);
    vi.stubEnv('ORKIFY_REMOTE_DEPLOYS', 'off');
  });
  afterEach(async () => {
    client.disconnect();
    await new Promise((resolve) => server.close(resolve));
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('reach a daemon that is running, without an API key', async () => {
    await listen();
    await client.connect();
    await vi.waitFor(() => expect(received).toContain('"remoteDeploys":"off"'));
  });

  it('reach a daemon that another command started at the same time', async () => {
    writeFileSync(DAEMON_LOCK_FILE, String(process.pid));
    const connected = client.connect();
    await listen();
    await connected;
    await vi.waitFor(() => expect(received).toContain('"remoteDeploys":"off"'));
  });

  it('are saved by the command itself, as an older daemon ignores them', async () => {
    await listen();
    await client.connect();
    expect(existsSync(join(ORKIFY_HOME, 'remote-deploys-off'))).toBe(true);
  });

  it.each([undefined, 'on'])('do not turn deploys off with %j', async (value) => {
    vi.stubEnv('ORKIFY_REMOTE_DEPLOYS', value);
    await listen();
    await client.connect();
    expect(existsSync(join(ORKIFY_HOME, 'remote-deploys-off'))).toBe(false);
  });

  // Started with sudo, for example. The process exists, but we may not signal it.
  it('do not remove the socket of a daemon that belongs to somebody else', async () => {
    await listen();
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
    });
    await client.connect();
    vi.restoreAllMocks();
    expect(existsSync(SOCKET_PATH)).toBe(true);
    await vi.waitFor(() => expect(received).toContain('"remoteDeploys":"off"'));
  });

  it.each([undefined, 'on'])('do not turn them on again with %j', async (value) => {
    vi.stubEnv('ORKIFY_REMOTE_DEPLOYS', value);
    writeFileSync(join(ORKIFY_HOME, 'remote-deploys-off'), '');
    await listen();
    await client.connect();
    expect(existsSync(join(ORKIFY_HOME, 'remote-deploys-off'))).toBe(true);
  });

  it('wait for the new daemon when a killed one left its socket behind', async () => {
    writeFileSync(SOCKET_PATH, '');
    writeFileSync(DAEMON_LOCK_FILE, String(process.pid));
    let connected = false;
    const connecting = client.connect().then(() => (connected = true));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(connected).toBe(false);
    rmSync(SOCKET_PATH);
    await listen();
    await connecting;
    await vi.waitFor(() => expect(received).toContain('"remoteDeploys":"off"'));
  });

  it('go to a daemon that was started between the check and the lock', async () => {
    const lock = vi.spyOn(client as never, 'acquireLock');
    lock.mockImplementation((() => true) as never);
    const running = vi.spyOn(client as never, 'isDaemonRunning');
    running.mockReturnValueOnce(false as never);
    await listen();
    await client.connect();
    expect(existsSync(SOCKET_PATH)).toBe(true);
    await vi.waitFor(() => expect(received).toContain('"remoteDeploys":"off"'));
  });

  it.each(['NODE_OPTIONS', ''])('include the allowed secrets, also %j', async (allowed) => {
    vi.stubEnv('ORKIFY_REMOTE_DEPLOYS', undefined);
    vi.stubEnv('ORKIFY_ALLOW_SECRET_ENV', allowed);
    await listen();
    await client.connect();
    await vi.waitFor(() => expect(received).toContain(`"allowSecretEnv":"${allowed}"`));
  });
});

// After a power loss, for example. By then the PID can belong to any other process.
it.skipIf(process.platform === 'win32').each([
  ['of this moment', 0, false],
  ['older than any start takes', 60, true],
])('a start lock %s is taken over: %s s, %s', (_, age, expected) => {
  mkdirSync(ORKIFY_HOME, { recursive: true });
  writeFileSync(DAEMON_LOCK_FILE, String(process.pid));
  const then = Date.now() / 1000 - age;
  utimesSync(DAEMON_LOCK_FILE, then, then);
  const client = new DaemonClient() as unknown as { acquireLock: () => boolean };
  expect(client.acquireLock()).toBe(expected);
  rmSync(home, { recursive: true, force: true });
});
