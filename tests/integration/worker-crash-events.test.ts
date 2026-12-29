import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IS_WINDOWS } from './setup.js';
import {
  eventually,
  httpGet,
  orkify,
  orkifyWithEnv,
  waitForClusterReady,
  waitForHttpReady,
} from './test-utils.js';

const APP_PORT = 4350;
const INGEST_PORT = 4351;

interface AppInfo {
  pid: number;
  ppid: number;
}
interface Event {
  exitCode?: null | number;
  lastLogs?: string[];
  processName: string;
  signal?: null | string;
  type: string;
  workerId?: number;
}

/** What the platform reports for a process that was killed from outside. */
const KILLED = IS_WINDOWS ? { exitCode: 1, signal: null } : { exitCode: null, signal: 'SIGKILL' };

/**
 * Runs the daemon with telemetry sent to a local server and checks the events
 * it reports. `orkify kill` sends what is left, so afterwards the list is complete.
 */
describe('Crash events', () => {
  let tempDir: string;
  let ingest: ChildProcess;
  let eventsFile: string;

  beforeAll(async () => {
    tempDir = realpathSync(mkdtempSync(join(tmpdir(), 'orkify-crash-events-')));
    eventsFile = join(tempDir, 'events.jsonl');

    writeFileSync(
      join(tempDir, 'app.cjs'),
      `const http = require('http');
      const server = http.createServer((req, res) => {
        res.setHeader('Connection', 'close');
        res.end(JSON.stringify({ pid: process.pid, ppid: process.ppid }));
      });
      server.listen(${APP_PORT}, () => console.log('worker is up'));
      process.on('SIGTERM', () => server.close(() => process.exit(0)));`
    );

    // A process of its own, because the orkify() helper blocks this one
    writeFileSync(
      join(tempDir, 'ingest.cjs'),
      `const fs = require('fs');
      const http = require('http');
      http.createServer((req, res) => {
        let body = '';
        req.on('data', (chunk) => (body += chunk));
        req.on('end', () => {
          if (req.url === '/api/v1/ingest/telemetry') {
            for (const event of JSON.parse(body).events) {
              fs.appendFileSync(process.argv[2], JSON.stringify(event) + '\\n');
            }
          }
          res.setHeader('Content-Type', 'application/json');
          res.end('{}');
        });
      }).listen(${INGEST_PORT}, '127.0.0.1');`
    );
    ingest = spawn(process.execPath, [join(tempDir, 'ingest.cjs'), eventsFile], {
      stdio: 'ignore',
    });
    await waitForHttpReady(`http://127.0.0.1:${INGEST_PORT}/`);
  }, 60_000);

  afterAll(() => {
    orkify('kill');
    ingest.kill();
    rmSync(tempDir, { recursive: true, force: true });
  });

  async function start(name: string, workers: number): Promise<void> {
    orkify('kill');
    writeFileSync(eventsFile, '');
    orkifyWithEnv(`up ${join(tempDir, 'app.cjs')} -n ${name} -w ${workers} --restart-delay 100`, {
      ORKIFY_API_KEY: 'orkify_test',
      ORKIFY_API_HOST: `http://127.0.0.1:${INGEST_PORT}`,
    });
    await ready(workers);
  }

  async function ready(workers: number): Promise<void> {
    if (workers > 1) await waitForClusterReady(workers, APP_PORT, 90_000, '/');
    else await waitForHttpReady(`http://localhost:${APP_PORT}/`, 60_000);
  }

  async function app(): Promise<AppInfo> {
    const { body } = await httpGet(`http://localhost:${APP_PORT}/`);
    return JSON.parse(body);
  }

  /** Wait until a process other than `old` answers. */
  function replaced(key: keyof AppInfo, old: AppInfo): Promise<void> {
    return eventually(async () => expect((await app())[key]).not.toBe(old[key]), 30_000);
  }

  function finish(): { all: Event[]; crashes: Event[] } {
    expect(orkify('kill')).toContain('daemon killed');
    const all = readFileSync(eventsFile, 'utf-8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Event);
    return { all, crashes: all.filter((event) => event.type === 'worker:crash') };
  }

  it.each([
    ['fork', 1],
    ['cluster', 2],
  ])(
    '%s mode: reports and replaces a worker killed from outside',
    async (mode, workers) => {
      const name = `killed-${mode}`;
      await start(name, workers);
      const victim = await app();

      process.kill(victim.pid, 'SIGKILL');
      await replaced('pid', victim);
      await ready(workers);

      expect(finish().crashes).toEqual([
        expect.objectContaining({
          ...KILLED,
          processName: name,
          lastLogs: expect.arrayContaining([expect.stringContaining('worker is up')]),
        }),
      ]);
    },
    180_000
  );

  it('cluster mode: reports and replaces a primary killed from outside', async () => {
    await start('killed-primary', 2);
    const victim = await app();

    process.kill(victim.ppid, 'SIGKILL');
    await replaced('ppid', victim);
    await ready(2);

    expect(finish().crashes).toEqual([
      expect.objectContaining({ ...KILLED, processName: 'killed-primary', workerId: -1 }),
    ]);
  }, 180_000);

  it.each([
    ['fork', 1],
    ['cluster', 2],
  ])(
    '%s mode: reload, restart and down are not crashes',
    async (mode, workers) => {
      const name = `stopped-${mode}`;
      await start(name, workers);

      for (const command of ['reload', 'restart']) {
        const before = await app();
        orkify(`${command} ${name}`, 60_000);
        await replaced('pid', before);
        await ready(workers);
      }
      orkify(`down ${name}`);

      const { all, crashes } = finish();
      expect(all.map((event) => event.type)).toContain('worker:exit');
      expect(crashes).toEqual([]);
    },
    180_000
  );
});
