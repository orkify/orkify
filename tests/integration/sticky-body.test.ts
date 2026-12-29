import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { freePort } from './isolated-home.js';
import { httpGet, orkify, sleep, waitForClusterReady } from './test-utils.js';

/**
 * Answers with the length and hash of the request body. Each new connection
 * blocks the worker for a moment: the primary then has to wait before it can pass
 * on the next one, and the rest of the request arrives during the transfer.
 */
const APP = `
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
const server = createServer((req, res) => {
  const hash = createHash('sha256');
  let length = 0;
  req.on('data', (data) => { length += data.length; hash.update(data); });
  req.on('end', () => res.end(length + ' ' + hash.digest('hex')));
});
process.on('message', (message) => {
  if (message?.type !== 'sticky:connection') return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
});
const require = createRequire(${JSON.stringify(import.meta.url)});
const { Server } = require('socket.io');
require('@socket.io/sticky').setupWorker(new Server(server));
server.listen(0, '127.0.0.1');
`;

const CONNECTIONS = 100;

describe('request bodies in sticky mode', () => {
  const appName = 'test-sticky-body';
  let tempDir: string;
  let port: number;

  /** Send the parts one after the other on a connection of their own; resolves with the response body. */
  function send(parts: Buffer[], pause: number): Promise<string> {
    return new Promise((resolve) => {
      const socket = connect(port, '127.0.0.1');
      let response = '';
      socket.setNoDelay(true);
      socket.setTimeout(10_000, () => socket.destroy());
      socket.on('error', () => {});
      socket.on('data', (data) => (response += data));
      socket.on('close', () => resolve(response.split('\r\n\r\n')[1] ?? 'no response'));
      socket.on('connect', async () => {
        for (const part of parts) {
          socket.write(part);
          await sleep(pause);
        }
      });
    });
  }

  const head = (length: number) =>
    Buffer.from(
      `POST / HTTP/1.1\r\nHost: x\r\nConnection: close\r\nContent-Length: ${length}\r\n\r\n`
    );
  const summary = (body: Buffer) =>
    `${body.length} ${createHash('sha256').update(body).digest('hex')}`;

  /** Send many requests at once and check that each one is answered correctly. */
  async function check(split: (body: Buffer) => Buffer[], body: () => Buffer): Promise<void> {
    const results = await Promise.all(
      Array.from({ length: CONNECTIONS }, async () => {
        const content = body();
        return (await send(split(content), 2)) === summary(content);
      })
    );
    expect(results.filter(Boolean)).toHaveLength(CONNECTIONS);
  }

  beforeAll(async () => {
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), 'orkify-sticky-body-')));
    port = await freePort();
    const script = join(tempDir, 'app.mjs');
    writeFileSync(script, APP);
    orkify(`up ${script} -n ${appName} -w 2 --sticky --port ${port}`);
    await waitForClusterReady(2, port);
    expect((await httpGet(`http://127.0.0.1:${port}/`)).status).toBe(200);
  });

  afterAll(() => {
    orkify(`delete ${appName}`);
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('keeps a body that is sent after the headers', async () => {
    await check(
      (body) => [head(body.length), body],
      () => Buffer.from(randomBytes(500).toString('hex'))
    );
  });

  it('keeps a body that is sent in several parts', async () => {
    await check(
      (body) => [
        Buffer.concat([head(body.length), body.subarray(0, 100)]),
        ...[100, 1000, 20_000, 60_000].map((start, i, all) => body.subarray(start, all[i + 1])),
      ],
      () => randomBytes(100_000)
    );
  });

  it('keeps binary data that is sent together with the headers', async () => {
    await check(
      (body) => [Buffer.concat([head(body.length), body])],
      () => randomBytes(1000)
    );
  });
});
