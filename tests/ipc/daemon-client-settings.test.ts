import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import { generateKeys } from '../../src/deploy/signing.js';

// Short, because the length of a socket path is limited. Set before the paths are computed.
const { home } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const home = mkdtempSync(process.platform === 'win32' ? 'ozC' : '/tmp/ozC.');
  vi.stubEnv('HOME', home);
  return { home };
});
const spawned = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (original) => ({
  ...(await original<typeof import('node:child_process')>()),
  spawn: spawned,
}));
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
    spawned.mockReset();
    received = '';
    server = createServer((socket) => socket.on('data', (data) => (received += data)));
    vi.stubEnv('ORKIFY_API_KEY', undefined);
    vi.stubEnv('ORKIFY_ALLOW_SECRET_ENV', undefined);
    vi.stubEnv('ORKIFY_REMOTE_DEPLOYS', 'off');
    vi.stubEnv('ORKIFY_DEPLOY_VERIFY_KEYS', undefined);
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

  it('include the keys for signed deploys, without an API key, and save them', async () => {
    const { verifyKey } = generateKeys('web');
    vi.stubEnv('ORKIFY_REMOTE_DEPLOYS', undefined);
    vi.stubEnv('ORKIFY_DEPLOY_VERIFY_KEYS', verifyKey);
    await listen();
    await client.connect();
    await vi.waitFor(() => expect(received).toContain(`"deployVerifyKeys":"${verifyKey}"`));
    const file = join(ORKIFY_HOME, 'deploy-verify-keys');
    expect(readFileSync(file, 'utf-8').trim()).toBe(verifyKey);
  });

  it('say so when the daemon keeps other keys for signed deploys', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    mkdirSync(ORKIFY_HOME, { recursive: true });
    writeFileSync(join(ORKIFY_HOME, 'deploy-verify-keys'), 'old-key');
    vi.stubEnv('ORKIFY_DEPLOY_VERIFY_KEYS', 'new-key');
    await listen();
    await client.connect();
    expect(error.mock.calls.flat().join()).toContain('keeps the keys it has');
    client.disconnect();
    error.mockClear();
    // With `orkify kill`, it does not keep them for long
    client = new DaemonClient();
    client.expectStop();
    await client.connect();
    expect(error).not.toHaveBeenCalled();
    error.mockRestore();
  });

  describe('when a command starts the daemon', () => {
    const file = join(ORKIFY_HOME, 'deploy-verify-keys');
    let error: MockInstance;
    let savedAtStart: string | undefined;
    beforeEach(() => {
      error = vi.spyOn(console, 'error').mockImplementation(() => {});
      writeFileSync(file, 'saved-key\n');
    });
    afterEach(() => error.mockRestore());

    /** The keys that the new daemon gets. */
    const keysOf = async (setting: string | undefined) => {
      vi.stubEnv('ORKIFY_DEPLOY_VERIFY_KEYS', setting);
      spawned.mockImplementation(() => {
        savedAtStart = existsSync(file) ? readFileSync(file, 'utf-8') : undefined;
        void listen();
        return { unref: () => {} };
      });
      await client.connect();
      expect(spawned).toHaveBeenCalledOnce();
      return spawned.mock.calls[0][2].env.ORKIFY_DEPLOY_VERIFY_KEYS;
    };
    const said = () => error.mock.calls.flat().join('\n');

    // This shell can be older than the setting of the service
    it('it keeps the saved keys, and says so', async () => {
      const setting = 'old-key';
      expect(await keysOf(setting)).toBe('');
      expect(said()).toContain('is not applied');
      expect(said()).toContain('orkify restore');
      expect(readFileSync(file, 'utf-8')).toBe('saved-key\n');
    });

    it('restore can change them, and says so', async () => {
      const setting = 'new-key';
      client.allowKeyChange();
      expect(await keysOf(setting)).toBe(setting);
      expect(said()).toContain('ORKIFY_DEPLOY_VERIFY_KEYS replaces the keys');
    });

    it.each([undefined, '', 'saved-key'])('says nothing for %j', async (setting) => {
      expect(await keysOf(setting)).toBe(setting);
      expect(said()).toBe('');
    });

    it('the keys of the daemon before count, not those of the shell', async () => {
      client.setSpawnEnv({ ORKIFY_DEPLOY_VERIFY_KEYS: 'saved-key' });
      expect(await keysOf('old-key')).toBe('saved-key');
    });

    it('new keys count where there are none yet', async () => {
      rmSync(file);
      expect(await keysOf('first-key')).toBe('first-key');
      // In this case because it is no key
      expect(error).toHaveBeenCalledOnce();
      expect(said()).toContain('are refused');
    });

    it('the first keys are saved before the daemon starts, and said once', async () => {
      rmSync(file);
      const { verifyKey } = generateKeys('web');
      expect(await keysOf(verifyKey)).toBe(verifyKey);
      expect(savedAtStart).toBe(`${verifyKey}\n`);
      client.disconnect();
      await client.connect();
      expect(error).toHaveBeenCalledOnce();
      expect(said()).toContain('now need a signature of: web');
    });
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
