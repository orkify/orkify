import { type ChildProcess, spawn } from 'node:child_process';
import { connect, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { METRICS_PROBE_IMPORT } from '../../src/constants.js';

// Closes the server as soon as a connection arrives, before its request is read
const APP = `
const { createServer } = require('node:http');
const server = createServer((req, res) => res.end('answered'));
let count = 0;
server.on('connection', () => {
  count++;
  if (count === Number(process.env.CLOSE_ON)) {
    server.close(() => process.send('closed'));
    process.send('closing');
  }
});
server.listen(0, '127.0.0.1', () => process.send({ port: server.address().port }));
`;

describe('worker probe: closing idle connections', () => {
  const children: ChildProcess[] = [];
  const sockets: Socket[] = [];

  afterEach(() => {
    for (const socket of sockets.splice(0)) socket.destroy();
    for (const child of children.splice(0)) child.kill('SIGKILL');
  });

  async function startApp(closeOn: number) {
    const child = spawn(process.execPath, [METRICS_PROBE_IMPORT, '-e', APP], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      env: { ...process.env, ORKIFY_CLUSTER_MODE: 'true', CLOSE_ON: String(closeOn) },
    });
    children.push(child);
    const seen: unknown[] = [];
    let wake = () => {};
    child.on('message', (m) => {
      seen.push(m);
      wake();
    });
    const waitFor = async <T>(match: (m: unknown) => m is T): Promise<T> => {
      for (;;) {
        const found = seen.find(match);
        if (found !== undefined) return found as T;
        await new Promise<void>((resolve) => (wake = resolve));
      }
    };
    const { port } = await waitFor(
      (m): m is { port: number } => typeof m === 'object' && m !== null && 'port' in m
    );
    return { port, message: (text: string) => waitFor((m): m is string => m === text) };
  }

  function open(port: number) {
    const socket = connect(port, '127.0.0.1');
    sockets.push(socket);
    let received = '';
    socket.on('data', (d) => (received += d));
    const ended = new Promise<string>((resolve, reject) => {
      socket.on('end', () => resolve(received));
      socket.on('error', reject);
    });
    return { socket, ended };
  }

  it('answers a request that arrives on a connection accepted just before the close', async () => {
    const app = await startApp(1);
    const { socket, ended } = open(app.port);
    await app.message('closing');
    socket.write('GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
    expect(await ended).toContain('answered');
    await app.message('closed');
  });

  it('still closes idle keep-alive connections, so the server can stop', async () => {
    const app = await startApp(2);
    const idle = open(app.port);
    idle.socket.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n');
    await new Promise((resolve) => idle.socket.once('data', resolve));

    const second = open(app.port);
    await app.message('closing');
    second.socket.write('GET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n');
    expect(await second.ended).toContain('answered');
    expect(await idle.ended).toContain('answered');
    await app.message('closed');
  });
});
