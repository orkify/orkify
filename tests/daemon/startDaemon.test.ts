import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonContext } from '../../src/daemon/startDaemon.js';
import type { IPCRequest, IPCResponse } from '../../src/types/index.js';

// The daemon keeps its files in the home folder. Set before the paths are computed.
const { home, savedEnv } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'orkify-daemon-'));
  const savedEnv = { ...process.env };
  process.env.HOME = process.env.USERPROFILE = home;
  return { home, savedEnv };
});

const { IPCMessageType, ORKIFY_DEPLOYS_DIR, ORKIFY_HOME } = await import('../../src/constants.js');
const { remoteDeploysOff } = await import('../../src/deploy/remote-deploys.js');
const { startDaemon } = await import('../../src/daemon/startDaemon.js');
const { DaemonServer } = await import('../../src/ipc/DaemonServer.js');
const { DeployExecutor } = await import('../../src/deploy/DeployExecutor.js');
const { Orchestrator } = await import('../../src/daemon/Orchestrator.js');

type Handler = (request: IPCRequest, client: unknown) => Promise<IPCResponse>;
let handlers: Map<string, Handler>;
let daemon: DaemonContext | undefined;
let output: string[];

beforeEach(() => {
  if (!ORKIFY_HOME.startsWith(home)) throw new Error('would use the real home folder');
  mkdirSync(ORKIFY_HOME, { recursive: true });
  handlers = new Map();
  output = [];
  // The socket is never opened: requests go straight to the handlers
  vi.spyOn(DaemonServer.prototype, 'registerHandler').mockImplementation((type, handler) => {
    handlers.set(type, handler as Handler);
  });
  for (const method of ['log', 'warn', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => void output.push(args.join(' ')));
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({}))
  );
  delete process.env.ORKIFY_API_KEY;
  delete process.env.ORKIFY_API_HOST;
  delete process.env.ORKIFY_REMOTE_DEPLOYS;
  delete process.env.ORKIFY_ALLOW_SECRET_ENV;
});

afterEach(async () => {
  rmSync(join(ORKIFY_HOME, 'remote-deploys-off'), { force: true });
  await daemon?.gracefulShutdown();
  daemon = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

afterAll(() => {
  for (const name of [
    'HOME',
    'USERPROFILE',
    'ORKIFY_API_KEY',
    'ORKIFY_API_HOST',
    'ORKIFY_REMOTE_DEPLOYS',
    'ORKIFY_ALLOW_SECRET_ENV',
  ]) {
    if (savedEnv[name] === undefined) delete process.env[name];
    else process.env[name] = savedEnv[name];
  }
  rmSync(home, { recursive: true, force: true });
});

const start = async () => {
  daemon = await startDaemon({ foreground: true, skipTimestampPrefix: true });
};
const request = (type: string, payload: unknown) =>
  (handlers.get(type) as Handler)({ id: '1', type, payload } as IPCRequest, { send: () => {} });
const warnings = () => output.filter((line) => line.includes('not encrypted'));

describe('a plain http API host', () => {
  it('is warned about once at the start', async () => {
    process.env.ORKIFY_API_KEY = 'orkify_x';
    process.env.ORKIFY_API_HOST = 'http://user:pass@dashboard.example:4000';
    await start();
    expect(warnings()).toEqual([
      'ORKIFY_API_HOST uses plain http: the connection to dashboard.example:4000 is not encrypted. ' +
        'Others on the network could read the API key and secrets, or send deploys to this server. Use https.',
    ]);
  });

  it('is warned about when telemetry is set up later', async () => {
    await start();
    expect(warnings()).toEqual([]);
    await request(IPCMessageType.CONFIGURE_TELEMETRY, {
      apiKey: 'orkify_x',
      apiHost: 'http://10.0.0.5:4000',
    });
    expect(warnings()).toHaveLength(1);
  });

  it.each([undefined, 'https://dashboard.example', 'http://localhost:4000', 'http://[::1]:4000'])(
    'is not reported for %s',
    async (apiHost) => {
      process.env.ORKIFY_API_KEY = 'orkify_x';
      if (apiHost) process.env.ORKIFY_API_HOST = apiHost;
      await start();
      expect(output.join()).toContain('Telemetry enabled');
      expect(warnings()).toEqual([]);
    }
  );
});

describe('restoring a deploy from the dashboard', () => {
  it('refuses wrong values before anything is created', async () => {
    await start();
    const response = await request(IPCMessageType.DEPLOY_RESTORE, {
      secrets: {},
      downloadUrl: 'https://storage.example/a.tar.gz',
      sha256: 'a'.repeat(64),
      version: 1,
      artifactId: '../../x',
      sizeBytes: 10,
      deployConfig: { install: 'true' },
    });
    expect(existsSync(ORKIFY_DEPLOYS_DIR)).toBe(false);
    expect(response).toMatchObject({
      success: false,
      error: 'Deploy refused: invalid artifactId',
    });
    expect(existsSync(join(ORKIFY_HOME, 'x'))).toBe(false);
  });

  it('refuses a download when remote deploys are turned off', async () => {
    process.env.ORKIFY_REMOTE_DEPLOYS = 'off';
    await start();
    const response = await request(IPCMessageType.DEPLOY_RESTORE, {
      secrets: {},
      downloadUrl: 'https://storage.example/a.tar.gz',
      sha256: 'a'.repeat(64),
      version: 1,
      artifactId: 'x',
      sizeBytes: 10,
      deployConfig: { install: 'true' },
    });
    expect(response).toMatchObject({
      success: false,
      error: 'Deploy refused: remote deploys are turned off on this server (ORKIFY_REMOTE_DEPLOYS)',
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(existsSync(ORKIFY_DEPLOYS_DIR)).toBe(false);
  });
});

describe('secrets that could run code, on a restore', () => {
  it.each(['https://storage.example/a.tar.gz', ''])(
    'are left out and reported (download: %j)',
    async (downloadUrl) => {
      const execute = vi
        .spyOn(DeployExecutor.prototype, 'execute')
        .mockResolvedValue({ success: true });
      const reconcile = vi
        .spyOn(Orchestrator.prototype, 'reconcile')
        .mockResolvedValue({ started: [], reloaded: [], deleted: [], failed: [] });
      const current = join(ORKIFY_DEPLOYS_DIR, 'current');
      mkdirSync(current, { recursive: true });
      writeFileSync(
        join(current, 'orkify.yml'),
        'version: 1\nprocesses:\n  - name: a\n    script: a.js\n'
      );
      await start();
      const response = await request(IPCMessageType.DEPLOY_RESTORE, {
        secrets: { NODE_OPTIONS: 'evil', 'LD_PRELOAD=x': '', A: 'b' },
        downloadUrl,
        sha256: 'a'.repeat(64),
        version: 1,
        artifactId: 'x',
        sizeBytes: 10,
        deployConfig: { install: 'true' },
      });
      rmSync(ORKIFY_DEPLOYS_DIR, { recursive: true });
      expect(response).toMatchObject({
        success: true,
        data: { warning: expect.stringContaining('NODE_OPTIONS') },
      });
      const used = downloadUrl
        ? (execute.mock.contexts[0] as unknown as { options: { secrets: object } }).options.secrets
        : reconcile.mock.calls[0][1];
      expect(used).toMatchObject({ A: 'b' });
      expect(Object.keys(used ?? {}).join()).not.toMatch(/NODE_OPTIONS|LD_PRELOAD/);
    }
  );
});

describe('the deploy settings of the server', () => {
  const settings = { ORKIFY_REMOTE_DEPLOYS: 'off', ORKIFY_ALLOW_SECRET_ENV: 'NODE_PATH' };
  const kill = async () => {
    vi.spyOn(process, 'kill').mockReturnValue(true);
    vi.spyOn(process, 'exit').mockReturnValue(undefined as never);
    vi.useFakeTimers();
    try {
      const response = await request(IPCMessageType.KILL_DAEMON, {});
      return (response.data as { env: Record<string, string> }).env;
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  };

  it('are handed over to the next daemon', async () => {
    Object.assign(process.env, settings);
    await start();
    expect(await kill()).toEqual(settings);
  });

  it('come with the API key when telemetry is set up later', async () => {
    await start();
    await request(IPCMessageType.CONFIGURE_TELEMETRY, {
      apiKey: 'orkify_x',
      apiHost: 'https://dashboard.example',
      remoteDeploys: 'off',
      allowSecretEnv: 'NODE_PATH',
    });
    expect(await kill()).toMatchObject(settings);
  });

  it('are taken from a shell without an API key', async () => {
    await start();
    await request(IPCMessageType.CONFIGURE_TELEMETRY, {
      remoteDeploys: 'off',
      allowSecretEnv: 'NODE_PATH',
    });
    expect(await kill()).toEqual(settings);
  });

  it('allow the names that the latest command allows', async () => {
    process.env.ORKIFY_API_KEY = 'orkify_x';
    process.env.ORKIFY_ALLOW_SECRET_ENV = 'NODE_PATH,NODE_OPTIONS';
    await start();
    const configure = (allowSecretEnv?: string) =>
      request(IPCMessageType.CONFIGURE_TELEMETRY, { apiKey: 'orkify_x', allowSecretEnv });
    await configure('NODE_PATH');
    expect(process.env.ORKIFY_ALLOW_SECRET_ENV).toBe('NODE_PATH');
    await configure();
    expect(process.env.ORKIFY_ALLOW_SECRET_ENV).toBe('NODE_PATH');
    await configure('');
    expect(process.env.ORKIFY_ALLOW_SECRET_ENV).toBe('');
  });

  it.each(['at the start', 'later'])(
    'keep deploys off for a new daemon without the setting (turned off %s)',
    async (when) => {
      const next = async (value?: string) => {
        await daemon?.gracefulShutdown();
        delete process.env.ORKIFY_REMOTE_DEPLOYS;
        if (value) process.env.ORKIFY_REMOTE_DEPLOYS = value;
        await start();
        return remoteDeploysOff();
      };
      if (when === 'later') {
        await start();
        await request(IPCMessageType.CONFIGURE_TELEMETRY, { remoteDeploys: 'off' });
      } else {
        expect(await next('off')).toBe(true);
      }
      expect(await next()).toBe(true);
      expect(await next()).toBe(true);
      expect(output.join('\n')).toContain('Deploys from the dashboard are turned off');
      // Only somebody on the server who says so turns them on again
      expect(await next('on')).toBe(false);
      expect(await next()).toBe(false);
    }
  );

  it('of a running daemon can be tightened by a later command, but not loosened', async () => {
    process.env.ORKIFY_API_KEY = 'orkify_x';
    await start();
    const configure = (more: object) =>
      request(IPCMessageType.CONFIGURE_TELEMETRY, {
        apiKey: 'orkify_x',
        apiHost: 'https://dashboard.example',
        ...more,
      });
    await configure({ remoteDeploys: 'off' });
    expect(process.env.ORKIFY_REMOTE_DEPLOYS).toBe('off');
    await configure({ remoteDeploys: 'on' });
    await configure({});
    expect(process.env.ORKIFY_REMOTE_DEPLOYS).toBe('off');
  });
});
