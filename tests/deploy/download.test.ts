import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeployCommand } from '../../src/types/index.js';

const MB = 1024 * 1024;

vi.mock('../../src/constants.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  DEPLOY_MAX_ARTIFACT_BYTES: 8 * 1024 * 1024,
  DEPLOY_DOWNLOAD_STALL_TIMEOUT: 300,
  DEPLOY_DOWNLOAD_TIMEOUT: 1500,
}));
const { DeployExecutor } = await import('../../src/deploy/DeployExecutor.js');

describe('artifact download', () => {
  let dir: string;
  let file: string;
  let server: Server;
  let respond: (res: ServerResponse) => void;
  let sent: number;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'orkify-download-'));
    file = join(dir, 'v1.tar.gz');
    sent = 0;
    server = createServer((_req, res) => respond(res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  afterEach(() => {
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function download(sizeBytes: unknown): Promise<void> {
    const executor = new DeployExecutor(
      { apiKey: '', apiHost: '' },
      null as never,
      null as never,
      { sizeBytes } as DeployCommand
    );
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    return (executor as unknown as { download(url: string, path: string): Promise<void> }).download(
      url,
      file
    );
  }

  /** Write `bytes` in small chunks, `delay` ms apart. */
  async function stream(res: ServerResponse, bytes: number, delay = 0): Promise<void> {
    const chunk = Buffer.alloc(64 * 1024, 1);
    for (let left = bytes; left > 0 && !res.destroyed; left -= chunk.length) {
      sent += chunk.length;
      res.write(chunk.subarray(0, left));
      do await new Promise((resolve) => setTimeout(resolve, delay));
      while (res.writableNeedDrain && !res.destroyed);
    }
    res.end();
  }

  it.each([
    ['the announced size', 3 * MB],
    ['no announced size', 0],
    ['an odd size', '3145728'],
  ])('saves the file with %s', async (_name, size) => {
    respond = (res) => void stream(res, 3 * MB);
    await download(size);
    expect(readFileSync(file)).toHaveLength(3 * MB);
  });

  it.each([
    ['more than announced', 1 * MB],
    ['more than the limit, without an announced size', 0],
    ['more than the limit, announced', 1000 * MB],
  ])('stops at %s and removes the file', async (_name, size) => {
    respond = (res) => void stream(res, 60 * MB);
    await expect(download(size)).rejects.toThrow(/larger than/);
    expect(existsSync(file)).toBe(false);
    await vi.waitFor(() => expect(sent).toBeLessThan(40 * MB));
  });

  it('does not start when the server announces too much', async () => {
    respond = (res) => void res.writeHead(200, { 'content-length': 100 * MB }).flushHeaders();
    await expect(download(1 * MB)).rejects.toThrow(/larger than/);
    expect(existsSync(file)).toBe(false);
  });

  it.each([
    ['the answer', () => {}],
    ['the rest of the file', (res: ServerResponse) => void res.write(Buffer.alloc(1000))],
  ])('gives up when %s does not arrive', async (_name, answer) => {
    respond = answer;
    await expect(download(1 * MB)).rejects.toThrow(/no data for 0.3 s/);
    expect(existsSync(file)).toBe(false);
  });

  it('gives up when it takes too long in total', async () => {
    respond = (res) => void stream(res, 6 * MB, 100);
    await expect(download(6 * MB)).rejects.toThrow(/not complete after 1.5 s/);
    expect(existsSync(file)).toBe(false);
  });

  it('reports an error of the server', async () => {
    respond = (res) => void res.writeHead(404).end();
    await expect(download(1)).rejects.toThrow('Download failed: 404');
  });
});
