import { existsSync, mkdirSync, rmSync } from 'node:fs';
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
const { startDaemon } = await import('../../src/daemon/startDaemon.js');
const { DaemonServer } = await import('../../src/ipc/DaemonServer.js');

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
});

afterEach(async () => {
  await daemon?.gracefulShutdown();
  daemon = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

afterAll(() => {
  for (const name of ['HOME', 'USERPROFILE', 'ORKIFY_API_KEY', 'ORKIFY_API_HOST']) {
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
});
