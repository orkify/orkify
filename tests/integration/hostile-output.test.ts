import { execFile, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IPCRequest } from '../../src/types/index.js';
import { IPCMessageType } from '../../src/constants.js';
import { createMessageParser, createResponse, serialize } from '../../src/ipc/protocol.js';
import { BIN, IS_WINDOWS } from './setup.js';
import { eventually } from './test-utils.js';

const NAME = 'web\x1b[2J\x1b]0;title\x07\r\nforged\x9b1A';
const LOG = 'line\x1b[2J\x1b]52;c;ZGF0YQ==\x07 \x1b[31mred\x1b[0m\n';

function processInfo(workerCount: number) {
  const worker = {
    pid: 1,
    status: 'online',
    restarts: 0,
    crashes: 0,
    uptime: 1,
    memory: 1,
    cpu: 1,
  };
  return {
    id: 0,
    name: NAME,
    execMode: workerCount > 1 ? 'cluster' : 'fork',
    workerCount,
    status: 'online',
    workers: Array.from({ length: workerCount }, (_, id) => ({ ...worker, id })),
  };
}

// The CLI talks to a stand-in daemon that puts escape sequences into every answer.
// Windows uses one named pipe per user, which cannot be isolated.
describe.skipIf(IS_WINDOWS)('terminal output of hostile process data', () => {
  let home: string;
  let daemon: Server;
  let mode: 'error' | 'success' = 'success';
  let workers = 1;
  const sockets = new Set<Socket>();

  beforeAll(async () => {
    home = mkdtempSync('/tmp/orkify-out-');
    const dir = join(home, '.orkify');
    mkdirSync(join(dir, 'logs'), { recursive: true });
    writeFileSync(join(dir, 'daemon.pid'), String(process.pid));
    writeFileSync(join(dir, 'logs', 'web.stdout.log'), LOG);

    daemon = createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => {});
      const parse = createMessageParser();
      socket.on('data', (chunk) => {
        for (const message of parse(chunk)) answer(socket, message as IPCRequest);
      });
    });
    await new Promise<void>((resolve) => daemon.listen(join(dir, 'orkify.sock'), resolve));
  });

  afterAll(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => daemon.close(resolve));
    rmSync(home, { recursive: true, force: true });
  });

  function answer(socket: Socket, { id, type }: IPCRequest) {
    if (mode === 'error') {
      socket.write(serialize(createResponse(id, false, undefined, `failed: ${NAME}`)));
      return;
    }
    const info = processInfo(workers);
    socket.write(serialize(createResponse(id, true, type === IPCMessageType.UP ? info : [info])));
    if (type === IPCMessageType.LOGS) {
      const data = { type: 'out', workerId: 0, processName: NAME, data: LOG };
      const log = { ...createResponse(id, true, data), type: IPCMessageType.LOG_DATA };
      socket.write(serialize(log));
    }
  }

  const env = () => ({ PATH: process.env.PATH, HOME: home });

  function run(...args: string[]): Promise<string> {
    return new Promise((resolve) => {
      execFile('node', [BIN, ...args], { env: env() }, (_err, stdout, stderr) =>
        resolve(stdout + stderr)
      );
    });
  }

  function expectClean(output: string) {
    // eslint-disable-next-line no-control-regex
    expect(output).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
  }

  const commands = [
    ['up', BIN],
    ['list'],
    ['list', '--verbose'],
    ['restart', 'all'],
    ['reload', 'all'],
    ['down', 'all'],
    ['delete', 'all'],
  ];

  it.each(commands)('orkify %s %s', async (...args) => {
    mode = 'success';
    for (workers of [1, 2]) {
      const output = await run(...args.filter(Boolean));
      expect(output).toContain('web\\x1b[2J');
      expect(output).not.toMatch(/^forged/m);
      expectClean(output);
    }
  });

  it.each([...commands, ['flush'], ['snap'], ['mcp', 'status'], ['mcp', 'stop'], ['kill']])(
    'error of orkify %s %s',
    async (...args) => {
      mode = 'error';
      const output = await run(...args.filter(Boolean));
      expect(output).toContain('web\\x1b[2J');
      expectClean(output);
    }
  );

  it('orkify logs keeps colors only', async () => {
    const output = await run('logs', 'web');
    expect(output).toBe('line \x1b[31mred\x1b[0m\x1b[0m\n');
  });

  it('orkify logs --follow keeps colors only', async () => {
    mode = 'success';
    const child = spawn('node', [BIN, 'logs', 'web', '--follow'], { env: env() });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    try {
      await eventually(() => expect(output).toContain('red'));
      expect(output).toContain('[web\\x1b[2J');
      expect(output).toContain('line \x1b[31mred\x1b[0m\x1b[0m\n');
      // eslint-disable-next-line no-control-regex
      expectClean(output.replace(/\x1b\[\d+m/g, ''));
    } finally {
      child.kill('SIGKILL');
    }
  });
});
