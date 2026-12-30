/**
 * `up`, `run` and the MCP tool `up` each write down by hand what they send to the
 * daemon. A setting missing there is accepted and has no effect. These tests name
 * every setting, and fail when a new one is added without a decision.
 */
import type { Command } from 'commander';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UpPayload } from '../../src/types/index.js';
import { runCommand } from '../../src/cli/commands/run.js';
import { upCommand } from '../../src/cli/commands/up.js';
import { startDaemon } from '../../src/daemon/startDaemon.js';
import { DaemonClient } from '../../src/ipc/DaemonClient.js';
import { createMcpServer } from '../../src/mcp/server.js';

vi.mock('../../src/daemon/startDaemon.js', () => ({ startDaemon: vi.fn() }));

/** The settings in the source of `UpPayload`, so that a new one cannot be missed. */
function declaredSettings(): string[] {
  const source = readFileSync(join(process.cwd(), 'src/types/index.ts'), 'utf-8');
  const body = /export interface UpPayload \{([\s\S]*?)\n\}/.exec(source)?.[1] ?? '';
  return Array.from(body.matchAll(/^ {2}(\w+)\??:/gm), (match) => match[1]);
}

const DAY = 24 * 60 * 60 * 1000;

/** Every option of the command line, none at its default. */
const OPTIONS: Array<[option: string, value?: string]> = [
  ['--name', 'api'],
  ['--workers', '3'],
  ['--watch'],
  ['--watch-paths', 'src'],
  ['--cwd', '/srv/app'],
  ['--node-args', '--max-old-space-size=256 --no-warnings'],
  ['--args', '--flag value'],
  ['--kill-timeout', '1111'],
  ['--max-restarts', '7'],
  ['--min-uptime', '2222'],
  ['--restart-delay', '333'],
  ['--sticky'],
  ['--port', '4100'],
  ['--host', '0.0.0.0'],
  ['--reload-retries', '2'],
  ['--health-check', '/health'],
  ['--log-max-size', '2M'],
  ['--log-max-files', '4'],
  ['--log-max-age', '5'],
  ['--restart-on-mem', '512M'],
  ['--cron', '*/5 * * * * /api/cron/check'],
];

/** What the options above mean for the daemon. */
const EXPECTED: Record<Exclude<keyof UpPayload, 'framework'>, unknown> = {
  script: resolve('/srv/app', 'server.js'),
  name: 'api',
  workers: 3,
  watch: true,
  watchPaths: ['src'],
  cwd: '/srv/app',
  env: expect.objectContaining({ UP_PAYLOAD_TEST: 'yes' }),
  nodeArgs: ['--max-old-space-size=256', '--no-warnings'],
  args: ['--flag', 'value'],
  killTimeout: 1111,
  maxRestarts: 7,
  minUptime: 2222,
  restartDelay: 333,
  sticky: true,
  port: 4100,
  host: '0.0.0.0',
  reloadRetries: 2,
  healthCheck: '/health',
  logMaxSize: 2 * 1024 * 1024,
  logMaxFiles: 4,
  logMaxAge: 5 * DAY,
  restartOnMemory: 512 * 1024 * 1024,
  cron: [expect.objectContaining({ schedule: '*/5 * * * *', path: '/api/cron/check' })],
};

describe('settings sent to the daemon', () => {
  let request: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.stubEnv('UP_PAYLOAD_TEST', 'yes');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    // Ends the command right after the payload was sent
    vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('exit');
    });
    request = vi
      .spyOn(DaemonClient.prototype, 'request')
      .mockResolvedValue({ id: '1', type: 'up', success: false, error: 'not in a test' } as never);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  async function parse(command: Command): Promise<void> {
    const args = OPTIONS.flatMap(([option, value]) =>
      value === undefined ? [option] : [`${option}=${value}`]
    );
    await command.parseAsync(['server.js', ...args], { from: 'user' }).catch(() => {});
  }

  /** Options that are not a setting of the process. */
  const optionNames = (command: Command, except: string[] = []) =>
    command.options
      .map((option) => option.long as string)
      // An alias of --restart-on-mem
      .filter((name) => ![...except, '--restart-on-memory'].includes(name))
      .sort();
  const tested = OPTIONS.map(([option]) => option).sort();

  it('are all named here', () => {
    expect(declaredSettings().length).toBeGreaterThan(20);
    // `framework` is detected by the daemon
    expect([...Object.keys(EXPECTED), 'framework'].sort()).toEqual(declaredSettings().sort());
    expect(optionNames(upCommand)).toEqual(tested);
    const ofRun = ['--mcp-simple-http', '--mcp-port', '--mcp-bind', '--mcp-cors', '--silent'];
    expect(optionNames(runCommand, ofRun)).toEqual(tested);
  });

  it('all reach the daemon with `orkify up`', async () => {
    await parse(upCommand);
    expect(request.mock.calls[0]).toEqual(['up', EXPECTED]);
  });

  it('all reach the process with `orkify run`', async () => {
    const up = vi.fn().mockRejectedValue(new Error('not in a test'));
    vi.mocked(startDaemon).mockResolvedValue({
      orchestrator: { up },
      startServer: vi.fn(),
      gracefulShutdown: vi.fn(),
    } as never);
    await parse(runCommand);
    expect(up.mock.calls[0]).toEqual([EXPECTED]);
  });

  describe('by the MCP tool `up`', () => {
    /** Deliberately not offered; everything else has to be. */
    const NOT_OFFERED = [
      'cron',
      'env',
      'framework',
      'killTimeout',
      'logMaxAge',
      'logMaxFiles',
      'logMaxSize',
      'maxRestarts',
      'minUptime',
      'reloadRetries',
      'restartDelay',
      'restartOnMemory',
      'watchPaths',
    ];
    const offered = {
      script: 'server.js',
      name: 'api',
      workers: 3,
      watch: true,
      cwd: '/srv/app',
      sticky: true,
      port: 4100,
      host: '0.0.0.0',
      nodeArgs: ['--no-warnings'],
      args: ['--flag'],
      healthCheck: '/health',
    };

    async function connect(): Promise<Client> {
      const client = new Client({ name: 'test', version: '1.0.0' });
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await Promise.all([createMcpServer().connect(serverSide), client.connect(clientSide)]);
      return client;
    }

    it('are all offered or left out on purpose', async () => {
      const client = await connect();
      const { tools } = await client.listTools();
      const fields = Object.keys(tools.find((t) => t.name === 'up')?.inputSchema.properties ?? {});
      expect(fields.sort()).toEqual(Object.keys(offered).sort());
      expect([...fields, ...NOT_OFFERED].sort()).toEqual(declaredSettings().sort());
      await client.close();
    });

    it('all reach the daemon', async () => {
      const client = await connect();
      await client.callTool({ name: 'up', arguments: offered });
      expect(request.mock.calls[0]).toEqual([
        'up',
        { ...offered, script: resolve('/srv/app', 'server.js') },
      ]);
      await client.close();
    });
  });
});
