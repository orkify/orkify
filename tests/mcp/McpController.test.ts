import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { HttpOptions, McpHttpServer } from '../../src/mcp/http.js';
import type { McpStartPayload, McpTransport } from '../../src/types/index.js';
import { ConfigStore } from '../../src/config/ConfigStore.js';
import { McpController } from '../../src/mcp/McpController.js';

let configStore: ConfigStore;
let controller: McpController;
let capable: boolean;
/** Servers that listen, by port. */
let listening: Map<number, HttpOptions>;
let failPort: number;
let log: string[];

const options = (transport: McpTransport, port: number, extra = {}): McpStartPayload => ({
  transport,
  port,
  bind: '127.0.0.1',
  ...extra,
});
const enable = (enabled: boolean, hash = String(Math.random())) =>
  configStore.update({ alert_rules: [], mcp: { enabled, keys: [] } }, hash);
const later = () => new Promise((resolve) => setTimeout(resolve, 5));

async function startServer(opts: HttpOptions): Promise<McpHttpServer> {
  await later();
  if (opts.port === failPort) throw new Error('port in use');
  if (listening.has(opts.port)) throw new Error('still listening');
  log.push(`start ${opts.port}`);
  listening.set(opts.port, opts);
  const shutdown = async () => {
    await later();
    listening.delete(opts.port);
    log.push(`stop ${opts.port}`);
  };
  return { shutdown } as McpHttpServer;
}

beforeEach(() => {
  configStore = new ConfigStore();
  listening = new Map();
  failPort = 0;
  log = [];
  capable = false;
  controller = new McpController(configStore, (value) => (capable = value), startServer);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

const TRANSPORTS: McpTransport[] = ['simple-http', 'advanced-http'];
const TRANSITIONS = TRANSPORTS.flatMap((from) => TRANSPORTS.map((to) => [from, to] as const));

describe.each(TRANSITIONS)('%s to %s', (from, to) => {
  it.each([1, 2])('stops the old server before the new one starts (port %i)', async (port) => {
    enable(true);
    await controller.start(options(from, 1, { cors: 'https://a.test' }));
    const result = await controller.start(options(to, port));
    expect(result).toMatchObject({ started: true, port });
    expect(log).toEqual(['start 1', 'stop 1', `start ${port}`]);
    expect([...listening.keys()]).toEqual([port]);
    // Only advanced-http uses the keys of the dashboard
    expect(!!listening.get(port)?.tokenVerifier).toBe(to === 'advanced-http');
    expect(controller.status()).toMatchObject({ running: true, transport: to, port });
    expect(capable).toBe(to === 'advanced-http');
  });

  it('goes back to the old server when the new one cannot start', async () => {
    enable(true);
    failPort = 2;
    await controller.start(options(from, 1));
    await expect(controller.start(options(to, 2))).rejects.toThrow('port in use');
    expect([...listening.keys()]).toEqual([1]);
    expect(controller.status()).toMatchObject({ running: true, transport: from, port: 1 });
    expect(capable).toBe(from === 'advanced-http');
  });
});

describe('stop', () => {
  it.each(TRANSPORTS)('ends %s', async (transport) => {
    enable(true);
    await controller.start(options(transport, 1));
    expect(await controller.stop()).toBe(true);
    expect(listening.size).toBe(0);
    expect(controller.status()).toEqual({ running: false });
    expect(controller.getOptions()).toBeNull();
    expect(capable).toBe(false);
    enable(true);
    await later();
    expect(listening.size).toBe(0);
    expect(await controller.stop()).toBe(false);
  });
});

describe('advanced-http', () => {
  it('replaces simple-http even while the dashboard has not enabled it', async () => {
    await controller.start(options('simple-http', 1));
    const result = await controller.start(options('advanced-http', 2));
    expect(result).toMatchObject({ started: false, waitingForConfig: true });
    expect(listening.size).toBe(0);
    expect(controller.status()).toMatchObject({ running: false, waitingForConfig: true });

    enable(true);
    await vi.waitFor(() => expect(controller.status().running).toBe(true));
    enable(false);
    await vi.waitFor(() => expect(controller.status().running).toBe(false));
    expect(listening.size).toBe(0);
  });

  it('a config does not touch simple-http', async () => {
    await controller.start(options('simple-http', 1));
    enable(true);
    enable(false);
    await controller.stop();
    expect(log).toEqual(['start 1', 'stop 1']);
  });
});

it('handles commands and configs that arrive at the same time one after the other', async () => {
  await Promise.all([
    controller.start(options('simple-http', 1)),
    controller.start(options('advanced-http', 1)),
    enable(true, 'a'),
    controller.start(options('simple-http', 3)),
    controller.start(options('simple-http', 3)),
    enable(false, 'b'),
    controller.start(options('simple-http', 4)),
  ]);
  expect([...listening.keys()]).toEqual([4]);
  expect(controller.status()).toMatchObject({ running: true, port: 4 });
});
