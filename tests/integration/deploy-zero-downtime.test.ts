import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Agent, get } from 'node:http';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ORKIFY_CONFIG_FILE } from '../../src/constants.js';
import { createTarball } from '../../src/deploy/tarball.js';
import { BIN, EXAMPLES, IS_WINDOWS } from './setup.js';
import { orkify, sleep } from './test-utils.js';

const PORT = 4320;
const NEW_PORT = 4321;
const APP_NAME = 'zero-downtime-test';
const STOPPED_APP = 'zdt-stopped';

interface Info {
  version: string;
  pid: number;
  worker: string;
  cwdVersion: string;
  secret: null | string;
  onlyInFirst: null | string;
  deploymentId: null | string;
}

type AppKind = 'crash-after-ready' | 'crash-on-start' | 'good' | 'never-ready';

function appJs(version: string, kind: AppKind): string {
  if (kind === 'crash-on-start') return `process.exit(1);`;
  if (kind === 'never-ready') {
    return `
import { appendFileSync } from 'node:fs';
appendFileSync(process.env.OUT_FILE, '${version}\\n');
process.on('SIGTERM', () => process.exit(0));
setInterval(() => {}, 1000);
`;
  }
  return `
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
createServer((req, res) => {
  if (req.url === '/stream') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: open\\n\\n');
    return;
  }
  res.setHeader('Connection', 'close');
  res.end(JSON.stringify({
    version: '${version}',
    pid: process.pid,
    worker: process.env.ORKIFY_WORKER_ID,
    cwdVersion: readFileSync('version.txt', 'utf-8'),
    secret: process.env.SECRET ?? null,
    onlyInFirst: process.env.ONLY_IN_FIRST ?? null,
    deploymentId: process.env.NEXT_DEPLOYMENT_ID ?? null,
  }));
}).listen(Number(process.env.PORT));
// Like Next.js: open connections keep the worker alive until it is killed
process.on('SIGTERM', () => {});
process.on('disconnect', () => {});
${kind === 'crash-after-ready' ? 'setTimeout(() => process.exit(1), 1500);' : ''}
`;
}

/** Only the fields a user has to write; the rest comes from defaults. */
function orkifyYml(workerCount: number): string {
  return `version: 1
deploy:
  install: echo ok
  crashWindow: 3
processes:
  - name: ${APP_NAME}
    script: app.js
    workerCount: ${workerCount}
    killTimeout: 700
`;
}

function request(port = PORT): Promise<Info | null> {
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

/** Ask until every worker has answered (requests are spread round-robin). */
async function allWorkers(count: number, port = PORT): Promise<Info[]> {
  const byPid = new Map<number, Info>();
  for (let i = 0; i < count * 10; i++) {
    const info = await request(port);
    if (info) byPid.set(info.pid, info);
    else await sleep(100);
  }
  return Array.from(byPid.values()).sort((a, b) => Number(a.worker) - Number(b.worker));
}

/** Send requests without a break; returns every answer, `null` for a failed one. */
function startTraffic(): () => Promise<Array<Info | null>> {
  const answers: Array<Info | null> = [];
  let running = true;
  const loop = (async () => {
    while (running) {
      answers.push(await request());
      await sleep(5);
    }
  })();
  return async () => {
    running = false;
    await loop;
    return answers;
  };
}

// On Windows a deploy restarts the app, so requests may fail in between
const expectNoFailedRequests = (answers: Array<Info | null>) => {
  if (!IS_WINDOWS) expect(answers.filter((a) => a === null)).toEqual([]);
};

describe('Deploy without downtime', () => {
  const tempDirs: string[] = [];
  const sockets: Agent[] = [];
  const followers: ChildProcess[] = [];
  let envDir: string;

  beforeAll(() => {
    envDir = mkdtempSync(join(tmpdir(), 'orkify-zdt-env-'));
    tempDirs.push(envDir);
  });

  afterEach(() => {
    for (const agent of sockets.splice(0)) agent.destroy();
    for (const child of followers.splice(0)) child.kill();
  });

  afterAll(() => {
    orkify(`delete ${APP_NAME}`);
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  });

  async function deploy(
    version: string,
    env: Record<string, string>,
    { kind = 'good', workers = 2 }: { kind?: AppKind; workers?: number } = {}
  ): Promise<string> {
    const dir = mkdtempSync(join(tmpdir(), `orkify-zdt-${version}-`));
    tempDirs.push(dir);
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'zdt', version: '1.0.0', type: 'module' })
    );
    writeFileSync(join(dir, 'next.config.js'), 'export default {};');
    writeFileSync(join(dir, 'version.txt'), version);
    writeFileSync(join(dir, 'app.js'), appJs(version, kind));
    writeFileSync(join(dir, ORKIFY_CONFIG_FILE), orkifyYml(workers));
    const tarPath = await createTarball(dir);
    const envFile = join(envDir, `${version}.env`);
    writeFileSync(
      envFile,
      Object.entries({ PORT: String(PORT), ...env })
        .map(([k, v]) => `${k}=${v}`)
        .join('\n')
    );

    // Release names have a resolution of one second
    await sleep(1100);
    const output = await new Promise<string>((resolve) => {
      const child = spawn('node', [BIN, 'deploy', 'local', tarPath, '--env-file', envFile]);
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (out += d));
      child.on('close', () => resolve(out));
    });
    rmSync(tarPath);
    return output;
  }

  /** Keep a streaming connection open, as a dashboard tab does. */
  function openStream(): Promise<void> {
    const agent = new Agent({ keepAlive: true });
    sockets.push(agent);
    return new Promise((resolve, reject) => {
      const req = get({ port: PORT, path: '/stream', agent }, (res) => {
        res.once('data', () => resolve());
        res.on('error', () => {});
      });
      req.on('error', reject);
    });
  }

  /** Keep `orkify logs -f` running, and with it a connection to the daemon. */
  function followLogs(name: string): Promise<void> {
    const child = spawn('node', [BIN, 'logs', name, '--follow']);
    followers.push(child);
    return new Promise((resolve) => child.stdout.once('data', () => resolve()));
  }

  let v1: Info[];
  let v2: Info[];

  it('starts the first release and removes a stopped app', async () => {
    // Deleting a stopped app must not close connections the daemon opened since.
    // With `orkify logs -f` running, the deploy's connection gets the file
    // descriptor number that belonged to a log file of the stopped app.
    orkify(`up ${join(EXAMPLES, 'basic', 'app.js')} -n ${STOPPED_APP}`);
    orkify(`down ${STOPPED_APP}`);
    await followLogs(STOPPED_APP);

    const output = await deploy('v1', { SECRET: 'one', ONLY_IN_FIRST: 'yes' });
    expect(output).toContain('Deploy complete');
    v1 = await allWorkers(2);
    expect(v1.map((w) => [w.worker, w.version, w.secret, w.onlyInFirst])).toEqual([
      ['0', 'v1', 'one', 'yes'],
      ['1', 'v1', 'one', 'yes'],
    ]);
    expect(orkify('list')).not.toContain(STOPPED_APP);
  }, 60000);

  it('answers every request while a new release rolls out', async () => {
    await openStream();
    await openStream();
    const stop = startTraffic();
    const output = await deploy('v2', { SECRET: 'two' });
    const answers = await stop();

    expect(output).toContain('Deploy complete');
    expect(answers.length).toBeGreaterThan(50);
    expectNoFailedRequests(answers);
    expect(new Set(answers.flatMap((a) => a?.version ?? []))).toEqual(new Set(['v1', 'v2']));
  }, 60000);

  it('runs the new release with its own folder, secrets and deployment id', async () => {
    v2 = await allWorkers(2);
    // Exactly one worker per slot, also after old workers had to be killed
    expect(v2.map((w) => w.worker)).toEqual(['0', '1']);
    for (const worker of v2) {
      expect(worker).toMatchObject({
        version: 'v2',
        cwdVersion: 'v2',
        secret: 'two',
        onlyInFirst: null,
      });
      expect(v1.map((w) => w.pid)).not.toContain(worker.pid);
      expect(worker.deploymentId).toMatch(/^v\d+-/);
      expect(worker.deploymentId).not.toBe(v1[0].deploymentId);
    }
  }, 30000);

  it('rolls back without downtime when the new release does not start', async () => {
    const stop = startTraffic();
    const output = await deploy('v3', { SECRET: 'three' }, { kind: 'crash-on-start' });
    const answers = await stop();

    expect(output).not.toContain('Deploy complete');
    expect(output).toContain(
      IS_WINDOWS ? 'Workers crashed within monitoring window' : 'New version failed to start'
    );
    expect(output).toContain('rolled back');
    expectNoFailedRequests(answers);

    const workers = await allWorkers(2);
    expect(workers.map((w) => [w.worker, w.version, w.cwdVersion])).toEqual([
      ['0', 'v2', 'v2'],
      ['1', 'v2', 'v2'],
    ]);
    // The old release gets its own id back, not the one of the failed deploy
    expect(workers.map((w) => w.deploymentId)).toEqual(v2.map((w) => w.deploymentId));
  }, 90000);

  it('rolls back with all workers when the new release crashes after startup', async () => {
    const output = await deploy('v4', { SECRET: 'four' }, { kind: 'crash-after-ready' });
    expect(output).toContain('Workers crashed within monitoring window, rolled back');

    const workers = await allWorkers(2);
    expect(workers.map((w) => [w.worker, w.version])).toEqual([
      ['0', 'v2'],
      ['1', 'v2'],
    ]);
  }, 90000);

  it('does a full restart when the port changes', async () => {
    const output = await deploy('v5', { SECRET: 'five', PORT: String(NEW_PORT) });
    expect(output).toContain('Deploy complete');
    const workers = await allWorkers(2, NEW_PORT);
    expect(workers.map((w) => w.version)).toEqual(['v5', 'v5']);
    expect(await request(PORT)).toBeNull();
  }, 60000);

  it.skipIf(cpus().length < 2)(
    'answers every request with workerCount 0 (one per CPU core)',
    async () => {
      expect(await deploy('v6', { SECRET: 'six' }, { workers: 0 })).toContain('Deploy complete');
      await allWorkers(cpus().length);
      const stop = startTraffic();
      const output = await deploy('v7', { SECRET: 'seven' }, { workers: 0 });
      const answers = await stop();

      expect(output).toContain('Deploy complete');
      expectNoFailedRequests(answers);
      const workers = await allWorkers(cpus().length);
      expect(workers).toHaveLength(cpus().length);
      expect(new Set(workers.map((w) => w.version))).toEqual(new Set(['v7']));
    },
    120000
  );

  it('still deploys cluster apps that never report ready', async () => {
    const outFile = join(envDir, 'never-ready.txt');
    writeFileSync(outFile, '');
    for (const version of ['n1', 'n2']) {
      const output = await deploy(version, { OUT_FILE: outFile }, { kind: 'never-ready' });
      expect(output).toContain('Deploy complete');
    }
    expect(readFileSync(outFile, 'utf-8').trim().split('\n')).toEqual(['n1', 'n1', 'n2', 'n2']);
  }, 90000);
});
