import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ORKIFY_CONFIG_FILE } from '../../src/constants.js';
import { createTarball } from '../../src/deploy/tarball.js';
import { freePort } from './isolated-home.js';
import { BIN, IS_WINDOWS } from './setup.js';
import { eventually, orkify, sleep } from './test-utils.js';

/**
 * A deploy that only changes the cron jobs of an app. The daemon runs them, not
 * the app: the release has to roll out like any other, and the jobs of the new
 * release have to run afterwards.
 */
const APP_NAME = 'cron-change-test';

interface Info {
  version: string;
  pid: number;
  cronSecret: null | string;
}

interface CronJob {
  schedule: string;
  path: string;
}

/** Answers with its version; writes down every cron request it gets. */
function appJs(version: string): string {
  return `
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
createServer((req, res) => {
  res.setHeader('Connection', 'close');
  if (req.url.startsWith('/api/cron/')) {
    appendFileSync(process.env.CRON_FILE, '${version} ' + req.url + ' ' + req.headers.authorization + '\\n');
    return res.end('ok');
  }
  res.end(JSON.stringify({
    version: '${version}',
    pid: process.pid,
    cronSecret: process.env.ORKIFY_CRON_SECRET ?? null,
  }));
}).listen(Number(process.env.PORT));
process.on('SIGTERM', () => {});
process.on('disconnect', () => {});
`;
}

function orkifyYml(cron: CronJob[]): string {
  const jobs = cron.map(
    (job) => `      - schedule: '${job.schedule}'\n        path: ${job.path}\n`
  );
  return `version: 1
deploy:
  install: echo ok
  crashWindow: 3
processes:
  - name: ${APP_NAME}
    script: app.js
    workerCount: 2
    killTimeout: 700
${cron.length ? `    cron:\n${jobs.join('')}` : ''}`;
}

describe('Deploy that changes cron jobs', () => {
  const tempDirs: string[] = [];
  let port: number;
  let envFile: string;
  let cronFile: string;

  beforeAll(async () => {
    port = await freePort();
    const dir = mkdtempSync(join(tmpdir(), 'orkify-cron-change-env-'));
    tempDirs.push(dir);
    cronFile = join(dir, 'cron.txt');
    envFile = join(dir, 'app.env');
    writeFileSync(envFile, `PORT=${port}\nCRON_FILE=${cronFile}`);
  });

  afterAll(() => {
    orkify(`delete ${APP_NAME}`);
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  });

  function request(): Promise<Info | null> {
    return new Promise((resolve) => {
      const req = get({ port, path: '/', agent: false, timeout: 3000 }, (res) => {
        let body = '';
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve(JSON.parse(body) as Info));
        res.on('error', () => resolve(null));
      });
      req.on('timeout', () => req.destroy());
      req.on('error', () => resolve(null));
    });
  }

  /** One answer of each of the two workers. */
  async function workers(): Promise<Info[]> {
    const byPid = new Map<number, Info>();
    for (let i = 0; i < 20; i++) {
      const info = await request();
      if (info) byPid.set(info.pid, info);
      else await sleep(100);
    }
    return Array.from(byPid.values());
  }

  /** Deploy a release while requests come in; returns the output and every answer. */
  async function deploy(version: string, cron: CronJob[], traffic = true) {
    const dir = mkdtempSync(join(tmpdir(), `orkify-cron-change-${version}-`));
    tempDirs.push(dir);
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'cron-change', version: '1.0.0', type: 'module' })
    );
    writeFileSync(join(dir, 'app.js'), appJs(version));
    writeFileSync(join(dir, ORKIFY_CONFIG_FILE), orkifyYml(cron));
    const tarPath = await createTarball(dir);

    // Release names have a resolution of one second
    await sleep(1100);
    const answers: Array<Info | null> = [];
    let running = traffic;
    const loop = (async () => {
      while (running) {
        answers.push(await request());
        await sleep(5);
      }
    })();
    const output = await new Promise<string>((resolve) => {
      const child = spawn('node', [BIN, 'deploy', 'local', tarPath, '--env-file', envFile]);
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (out += d));
      child.on('close', () => resolve(out));
    });
    running = false;
    await loop;
    rmSync(tarPath);
    return { output, answers };
  }

  /** The cron requests the app got: `version path authorization`. */
  const cronRequests = () =>
    existsSync(cronFile) ? readFileSync(cronFile, 'utf-8').trim().split('\n').filter(Boolean) : [];

  /** Wait for a cron request to the path that a release got after `since` requests. */
  const cronRequest = (version: string, path: string, since = 0) =>
    eventually(() => {
      const line = cronRequests()
        .slice(since)
        .find((entry) => entry.startsWith(`${version} ${path} `));
      expect(line).toBeDefined();
      return line as string;
    }, 75_000);

  // On Windows a deploy restarts the app, so requests may fail in between
  function expectRolledOut(answers: Array<Info | null>, from: string, to: string): void {
    expect(answers.length).toBeGreaterThan(50);
    if (IS_WINDOWS) return;
    expect(answers.filter((a) => a === null)).toEqual([]);
    expect(new Set(answers.map((a) => a?.version))).toEqual(new Set([from, to]));
  }

  // A job runs at the start of a minute, so each of these waits for up to one
  const everyMinute = (path: string) => ({ schedule: '* * * * *', path });

  it('runs the cron jobs of the first release', { timeout: 150_000 }, async () => {
    const { output } = await deploy('c1', [everyMinute('/api/cron/a')], false);
    expect(output).toContain('Deploy complete');

    const [first, second] = await workers();
    expect(first.cronSecret).toMatch(/^[0-9a-f]{64}$/);
    expect(second.cronSecret).toBe(first.cronSecret);
    expect(await cronRequest('c1', '/api/cron/a')).toBe(
      `c1 /api/cron/a Bearer ${first.cronSecret}`
    );
  });

  it(
    'rolls out a release with another cron job without a failed request',
    { timeout: 150_000 },
    async () => {
      const before = cronRequests().length;
      const jobs = [everyMinute('/api/cron/a'), everyMinute('/api/cron/b')];
      const { output, answers } = await deploy('c2', jobs);
      expect(output).toContain('Deploy complete');
      expectRolledOut(answers, 'c1', 'c2');

      const [worker] = await workers();
      expect(worker.version).toBe('c2');
      const authorization = `Bearer ${worker.cronSecret}`;
      expect(await cronRequest('c2', '/api/cron/b', before)).toBe(
        `c2 /api/cron/b ${authorization}`
      );
      expect(await cronRequest('c2', '/api/cron/a', before)).toBe(
        `c2 /api/cron/a ${authorization}`
      );
    }
  );

  it('stops the cron jobs that the next release no longer has', { timeout: 200_000 }, async () => {
    const { output, answers } = await deploy('c3', [everyMinute('/api/cron/b')]);
    expect(output).toContain('Deploy complete');
    expectRolledOut(answers, 'c2', 'c3');

    const before = cronRequests().length;
    await cronRequest('c3', '/api/cron/b', before);
    // Both ran in the same minute before
    await sleep(2000);
    expect(
      cronRequests()
        .slice(before)
        .filter((entry) => entry.includes('/api/cron/a'))
    ).toEqual([]);
  });

  it('gives an app its first cron job without a failed request', { timeout: 250_000 }, async () => {
    const none = await deploy('c4', []);
    expect(none.output).toContain('Deploy complete');
    expectRolledOut(none.answers, 'c3', 'c4');
    const before = cronRequests().length;

    const { output, answers } = await deploy('c5', [everyMinute('/api/cron/first')]);
    expect(output).toContain('Deploy complete');
    expectRolledOut(answers, 'c4', 'c5');

    const [worker] = await workers();
    expect(worker.cronSecret).toMatch(/^[0-9a-f]{64}$/);
    const line = await cronRequest('c5', '/api/cron/first', before);
    expect(line).toBe(`c5 /api/cron/first Bearer ${worker.cronSecret}`);
    // Nothing of the jobs that were removed two releases ago
    expect(
      cronRequests()
        .slice(before)
        .filter((entry) => !entry.includes('/first'))
    ).toEqual([]);
  });

  it(
    'runs the cron jobs again after the app was stopped and started',
    { timeout: 200_000 },
    async () => {
      orkify(`down ${APP_NAME}`);
      await eventually(async () => expect(await request()).toBeNull());
      const before = cronRequests().length;
      orkify(`restart ${APP_NAME}`);
      await eventually(async () => expect(await request()).not.toBeNull());

      const [worker] = await workers();
      const line = await cronRequest('c5', '/api/cron/first', before);
      expect(line).toBe(`c5 /api/cron/first Bearer ${worker.cronSecret}`);
    }
  );
});
