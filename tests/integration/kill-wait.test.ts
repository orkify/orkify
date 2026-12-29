import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ORKIFY_HOME } from './setup.js';
import {
  httpGet,
  orkify,
  orkifyWithEnv,
  waitForClusterReady,
  waitForProcessOnline,
} from './test-utils.js';

/**
 * Tests that `orkify kill` blocks until the daemon process is fully dead.
 * Without this guarantee, `systemctl restart` (ExecStop + ExecStart) races:
 * the new daemon fails to acquire the PID lock or connects to a dying socket.
 */
describe('kill waits for daemon exit', () => {
  let tempDir: string;
  let scriptPath: string;
  const APP_NAME = 'test-kill-wait';

  beforeAll(() => {
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), 'orkify-kill-wait-')));
    scriptPath = join(tempDir, 'app.js');

    // App with a slow graceful shutdown — widens the race window
    writeFileSync(
      scriptPath,
      `
      const http = require('http');
      const server = http.createServer((req, res) => {
        res.writeHead(200);
        res.end('ok');
      });
      server.listen(0, () => {});
      process.on('SIGTERM', () => {
        setTimeout(() => server.close(() => process.exit(0)), 1000);
      });
    `
    );

    // Daemon that needs half a second to exit after it closed its connections
    writeFileSync(
      join(tempDir, 'slow-exit.cjs'),
      `if (/daemon[\\\\/]index\\.js$/.test(process.argv[1] ?? '')) {
        process.on('exit', () => {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
        });
      }`
    );
    orkify('kill');
  });

  afterAll(() => {
    orkify('kill');
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('daemon is dead when orkify kill returns', async () => {
    // Start a process and snapshot it
    const slowExit = join(tempDir, 'slow-exit.cjs').replaceAll('\\', '/');
    orkifyWithEnv(`up ${scriptPath} -n ${APP_NAME}`, { NODE_OPTIONS: `--require ${slowExit}` });
    await waitForProcessOnline(APP_NAME);
    orkify('snap');

    // Read the daemon PID before killing
    const pidFile = join(ORKIFY_HOME, 'daemon.pid');
    const daemonPid = parseInt(readFileSync(pidFile, 'utf-8').trim(), 10);
    expect(daemonPid).toBeGreaterThan(0);

    // Kill — should block until daemon is fully dead
    orkify('kill');

    // Immediately after kill returns: PID file must be gone
    expect(existsSync(pidFile)).toBe(false);

    // The process must be dead (kill -0 should throw)
    expect(() => process.kill(daemonPid, 0)).toThrow();
  }, 30000);

  it('orkify restore works immediately after orkify kill', async () => {
    // Precondition: previous test left a snapshot file
    const snapshotFile = join(ORKIFY_HOME, 'snapshot.yml');
    expect(existsSync(snapshotFile)).toBe(true);

    // Start fresh, save, kill, restore — no waitForDaemonKilled in between
    orkify(`up ${scriptPath} -n ${APP_NAME}`);
    await waitForProcessOnline(APP_NAME);
    orkify('snap');

    const output = orkify('kill') + '\n' + orkify('restore');

    expect(output).toContain('daemon killed');
    expect(output).toContain('Restored');
    expect(output).toContain(APP_NAME);

    await waitForProcessOnline(APP_NAME);
  }, 30000);

  it('kill --force also waits for daemon exit', async () => {
    const pidFile = join(ORKIFY_HOME, 'daemon.pid');
    // Daemon should be running from previous test
    const daemonPid = parseInt(readFileSync(pidFile, 'utf-8').trim(), 10);

    orkify('kill --force');

    expect(existsSync(pidFile)).toBe(false);
    expect(() => process.kill(daemonPid, 0)).toThrow();
  }, 30000);
});

describe('kill with a large file-backed cache', () => {
  const APP_NAME = 'test-kill-cache';
  const PORT = 4352;
  const ENTRIES = 12_000;
  let tempDir: string;

  beforeAll(() => {
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), 'orkify-kill-cache-')));
    const cacheModule = join(process.cwd(), 'packages', 'cache', 'dist', 'index.js');
    writeFileSync(
      join(tempDir, 'app.mjs'),
      `import { createServer } from 'node:http';
      import { cache } from '${pathToFileURL(cacheModule).href}';

      cache.configure({ maxEntries: ${ENTRIES * 2} });
      const server = createServer(async (req, res) => {
        const { pathname, searchParams } = new URL(req.url, 'http://localhost');
        let body = 'ok';
        if (pathname === '/fill') {
          for (let i = 0; i < ${ENTRIES}; i++) cache.set('key-' + i, 'value-' + i);
          // Sent after the sets, so the primary has them all when it answers
          await cache.incr('fills', 1, { timeoutMs: 25_000, maxAttempts: 1 });
        } else if (pathname === '/get') {
          body = String(await cache.getAsync(searchParams.get('key')));
        }
        res.end(body);
      });
      server.listen(${PORT});
      process.on('SIGTERM', () => server.close(() => process.exit(0)));`
    );
    orkify('kill');
  });

  afterAll(() => {
    orkify(`delete ${APP_NAME}`);
    orkify('kill');
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('stops the daemon and keeps the cache', async () => {
    const start = async () => {
      orkify(`up ${join(tempDir, 'app.mjs')} -n ${APP_NAME} -w 2`);
      await waitForClusterReady(2, PORT, 90_000);
    };
    const read = async (key: string) =>
      (await httpGet(`http://localhost:${PORT}/get?key=${key}`)).body;

    await start();
    expect((await httpGet(`http://localhost:${PORT}/fill`)).status).toBe(200);
    const daemonPid = parseInt(readFileSync(join(ORKIFY_HOME, 'daemon.pid'), 'utf-8').trim(), 10);

    expect(orkify('kill', 60_000)).toContain('daemon killed');
    expect(() => process.kill(daemonPid, 0)).toThrow();

    await start();
    expect(await read('key-0')).toBe('value-0');
    expect(await read(`key-${ENTRIES - 1}`)).toBe(`value-${ENTRIES - 1}`);
    expect(await read('fills')).toBe('1');
  }, 240_000);
});
