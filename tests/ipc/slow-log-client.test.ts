import { mkdtempSync, rmSync } from 'node:fs';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IPCResponse } from '../../src/types/index.js';
import { ClientConnection, DaemonServer } from '../../src/ipc/DaemonServer.js';
import { createMessageParser } from '../../src/ipc/protocol.js';

const MB = 1024 * 1024;

interface LogData {
  data: string;
  processName: string;
  type: string;
  workerId: number;
}

describe.skipIf(process.platform === 'win32')('a client that follows logs', () => {
  let dir: string;
  let listener: Server;
  let serverSide: Socket;
  let client: Socket;
  let daemon: DaemonServer;
  let received: LogData[];

  beforeEach(async () => {
    dir = mkdtempSync('/tmp/orkify-slow-');
    const path = join(dir, 's');
    listener = createServer();
    await new Promise<void>((resolve) => listener.listen(path, resolve));
    const accepted = new Promise<Socket>((resolve) => listener.once('connection', resolve));
    client = connect(path);
    serverSide = await accepted;
    daemon = new DaemonServer();
    daemon.subscribeToLogs('all', new ClientConnection(serverSide), 'follow');
    received = [];
  });

  afterEach(() => {
    client.destroy();
    serverSide.destroy();
    listener.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function read(): void {
    const parse = createMessageParser();
    client.on('data', (chunk) => {
      for (const message of parse(chunk) as IPCResponse[]) {
        expect(message).toMatchObject({ id: 'follow', type: 'log_data', success: true });
        received.push(message.data as LogData);
      }
    });
  }

  const log = (data: string) =>
    daemon.broadcastLog('app', { type: 'out', workerId: 3, data: `${data}\n` });
  const lines = () => received.map(({ data }) => data.trimEnd());
  const waitForLine = (line: string) =>
    vi.waitFor(() => expect(lines()).toContain(line), { timeout: 10_000 });

  it('and does not read does not make the daemon keep everything', async () => {
    const before = process.memoryUsage();
    const count = 3000; // 192 MB
    for (let i = 0; i < count; i++) log(`${i} ${'x'.repeat(64 * 1024)}`);
    log('newest');
    expect(serverSide.writableLength).toBeLessThan(2 * MB);
    const after = process.memoryUsage();
    const growth = after.external + after.heapUsed - before.external - before.heapUsed;
    expect(growth).toBeLessThan(100 * MB);

    // Once it reads, it gets the newest lines, and is told that others are missing
    read();
    await waitForLine('newest');
    log('later');
    await waitForLine('later');
    const marker = received.findIndex(({ data }) => data.includes('dropped'));
    const dropped = Number(/(\d+) log/.exec(received[marker].data)?.[1]);
    expect(dropped).toBeGreaterThan(count / 2);
    expect(received).toHaveLength(count + 2 - dropped + 1);
    expect(received[marker]).toMatchObject({ processName: 'app', type: 'out', workerId: 3 });

    const numbers = lines()
      .filter((line) => /^\d+ x/.test(line))
      .map((line) => parseInt(line, 10));
    expect(numbers).toEqual([...numbers].sort((a, b) => a - b));
    expect(numbers.at(-1)).toBe(count - 1);
  });

  it('and reads gets every line in order', async () => {
    read();
    for (let i = 0; i < 200; i++) {
      log(`${i} ${'x'.repeat(100 * 1024)}`);
      if (i % 5 === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    }
    log('newest');
    await waitForLine('newest');
    expect(received).toHaveLength(201);
  });
});
