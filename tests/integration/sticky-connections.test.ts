import { writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freePort, IsolatedHome } from './isolated-home.js';
import { IS_WINDOWS } from './setup.js';
import { eventually } from './test-utils.js';

/** Answers with its own PID and that of the cluster primary. */
const APP = `
import { createServer } from 'node:http';
const server = createServer((req, res) => {
  if (req.url === '/null-message') process.send(null);
  res.setHeader('Connection', 'close');
  res.end(JSON.stringify({ worker: process.pid, primary: process.ppid }));
});
server.listen(0, '127.0.0.1');
process.on('message', (message, socket) => {
  if (message?.type !== 'sticky:connection' || !socket) return;
  server.emit('connection', socket);
  socket.emit('data', Buffer.from(message.data));
  socket.resume();
});
`;

describe.skipIf(IS_WINDOWS)('sticky mode with unreliable clients', () => {
  const home = IS_WINDOWS ? (null as never) : new IsolatedHome();
  let port: number;
  let primary: number;

  async function request(path = '/'): Promise<{ worker: number; primary: number }> {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      signal: AbortSignal.timeout(5000),
    });
    return (await response.json()) as { worker: number; primary: number };
  }

  /** Connect, optionally send something, and reset the connection. */
  function reset(data?: string): Promise<void> {
    return new Promise((resolve) => {
      const socket = connect(port, '127.0.0.1');
      socket.on('error', () => {});
      socket.on('close', () => resolve());
      socket.on('connect', () => {
        if (data) socket.write(data, () => socket.resetAndDestroy());
        else setImmediate(() => socket.resetAndDestroy());
      });
    });
  }

  beforeAll(async () => {
    port = await freePort();
    const script = join(home.path, 'app.mjs');
    writeFileSync(script, APP);
    home.run(
      ['up', script, '-n', 'app', '-w', '2', '--sticky', '--port', `${port}`].concat([
        '--max-restarts',
        '2',
      ])
    );
    await eventually(async () => {
      const seen = new Set([(await request()).worker, (await request()).worker]);
      expect(seen.size).toBe(2);
    }, 30_000);
    primary = (await request()).primary;
  });

  afterAll(() => home.remove());

  it('stays up when connections are reset before or while they send a request', async () => {
    for (let round = 0; round < 10; round++) {
      await Promise.all([
        ...Array.from({ length: 10 }, () => reset()),
        ...Array.from({ length: 10 }, () => reset('GET / HTTP/1.1\r\nHost: x\r\n\r\n')),
        reset('GET /'),
      ]);
      expect((await request()).primary).toBe(primary);
    }
  });

  it('still routes by id after many other ids', async () => {
    const { worker } = await request('/?sticky_id=mine');
    for (let i = 0; i < 20; i++) {
      await Promise.all(
        Array.from({ length: 20 }, (_, n) => request(`/?sticky_id=${i}-${n}${'x'.repeat(500)}`))
      );
      expect((await request('/?sticky_id=mine')).worker).toBe(worker);
    }
  });

  it('stays up when a worker sends an empty message', async () => {
    await request('/null-message');
    expect((await request()).primary).toBe(primary);
    expect((await request()).primary).toBe(primary);
  });
});
