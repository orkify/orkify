import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import { type AddressInfo, createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createTarball } from '../../src/deploy/tarball.js';
import { BIN, IS_WINDOWS } from './setup.js';
import { eventually, httpGet, waitForPidDead } from './test-utils.js';

const API_KEY = 'orkify_test_key';

interface Artifact {
  id: string;
  version: number;
  data: Buffer;
}
interface AppInfo {
  version: string;
  env: Record<string, string>;
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createNetServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

/**
 * A dashboard in this process and an own home directory, and with it an own
 * daemon, per test. On Windows all daemons of a user share one pipe.
 */
describe.skipIf(IS_WINDOWS)('Deploys from the dashboard', () => {
  let root: string;
  let home: string;
  let appPort: number;
  let dashboard: Server;
  let apiHost: string;

  // What the dashboard answers
  let artifacts: Artifact[];
  let pending: Artifact | undefined;
  let restoreArtifact: Artifact | undefined;
  let lastDeployed: boolean | undefined;
  let secrets: Record<string, string>;
  let failing: string[];
  let crashWindow: number;
  // What it was asked
  let downloads: number[];
  let statuses: Array<{ error?: string; phase: string }>;

  beforeEach(async () => {
    // Short, because the length of a socket path is limited
    root = realpathSync(mkdtempSync(join(IS_WINDOWS ? tmpdir() : '/tmp', 'ozR.')));
    home = join(root, 'h');
    mkdirSync(home);
    appPort = await freePort();
    artifacts = [];
    pending = restoreArtifact = lastDeployed = undefined;
    secrets = { APP_SECRET: 'from-dashboard' };
    failing = [];
    crashWindow = 1;
    downloads = [];
    statuses = [];

    dashboard = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        const url = new URL(req.url ?? '/', apiHost);
        const path = url.pathname.replace('/api/v1', '');
        const send = (data: unknown, status = 200) => {
          res.writeHead(status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(data));
        };
        const describeArtifact = (a: Artifact) => ({
          artifactId: a.id,
          version: a.version,
          sizeBytes: a.data.length,
          sha256: createHash('sha256').update(a.data).digest('hex'),
          downloadUrl: `${apiHost}/download/${a.version}`,
          deployConfig: { install: `env > ${root}/install-${a.version}.txt`, crashWindow },
        });

        if (failing.includes(path)) return send({ error: 'down for maintenance' }, 503);
        if (path === '/ingest/telemetry') {
          const { deployStatus } = JSON.parse(body);
          if (deployStatus) statuses.push(deployStatus);
          return send({ ok: true, has_commands: pending !== undefined });
        }
        if (path === '/deploy/commands') {
          const commands = pending
            ? [
                {
                  ...describeArtifact(pending),
                  type: 'deploy',
                  deployId: 'd',
                  targetId: 't',
                  downloadToken: 'token',
                },
              ]
            : [];
          pending = undefined;
          return send({ commands });
        }
        if (path === '/deploy/secrets') return send({ secrets });
        if (path === '/deploy/restore') {
          const asked = url.searchParams.get('artifactId');
          if (!restoreArtifact) return send({ secrets, downloadUrl: '', artifactId: '' });
          const answer = describeArtifact(restoreArtifact);
          if (asked === restoreArtifact.id) answer.downloadUrl = '';
          return send({ secrets, ...answer, lastDeployed });
        }
        const download = /^\/download\/(\d+)$/.exec(path);
        const artifact = artifacts.find((a) => a.version === Number(download?.[1]));
        if (!artifact) return send({ error: 'not found' }, 404);
        downloads.push(artifact.version);
        res.end(artifact.data);
      });
    });
    await new Promise<void>((resolve) => dashboard.listen(0, '127.0.0.1', resolve));
    apiHost = `http://127.0.0.1:${(dashboard.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await cli(['kill', '--force']);
    dashboard.closeAllConnections();
    await new Promise((resolve) => dashboard.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });

  /** Runs asynchronously: the dashboard has to answer in the meantime. */
  function cli(args: string[]): Promise<{ code: null | number; output: string }> {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [BIN, ...args], {
        env: {
          PATH: process.env.PATH,
          HOME: home,
          ORKIFY_API_KEY: API_KEY,
          ORKIFY_API_HOST: apiHost,
        },
      });
      let output = '';
      child.stdout.on('data', (d) => (output += d));
      child.stderr.on('data', (d) => (output += d));
      child.on('close', (code) => resolve({ code, output }));
    });
  }

  async function pack(version: number, workerCount = 1): Promise<string> {
    const dir = join(root, `project-${version}`);
    mkdirSync(dir);
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', type: 'module' }));
    writeFileSync(
      join(dir, 'app.js'),
      `import { createServer } from 'node:http';
      createServer((req, res) => {
        res.setHeader('Connection', 'close');
        res.end(JSON.stringify({ version: 'v${version}', env: process.env }));
      }).listen(${appPort});`
    );
    writeFileSync(
      join(dir, 'orkify.yml'),
      `version: 1
deploy:
  install: env > ${root}/install-${version}.txt
  crashWindow: 1
processes:
  - name: app
    script: app.js
    workerCount: ${workerCount}
`
    );
    return createTarball(dir);
  }

  async function upload(version: number, workerCount?: number): Promise<Artifact> {
    const tarPath = await pack(version, workerCount);
    const id = `${version}${'0'.repeat(7)}-artifact`;
    const artifact = { id, version, data: readFileSync(tarPath) };
    rmSync(tarPath);
    artifacts.push(artifact);
    return artifact;
  }

  const app = () =>
    eventually(async () => {
      const { status, body } = await httpGet(`http://localhost:${appPort}/`);
      expect(status).toBe(200);
      return JSON.parse(body) as AppInfo;
    });
  const current = () => basename(readlinkSync(join(home, '.orkify', 'deploys', 'current')));
  const phase = (name: string) =>
    eventually(() => expect(statuses.map((s) => s.phase)).toContain(name), 45_000);

  /** Deploy as the dashboard does it: the daemon picks the command up. */
  async function deploy(version: number, workerCount?: number): Promise<void> {
    pending = await upload(version, workerCount);
    statuses = [];
    // The daemon reports to the dashboard once it has a process
    writeFileSync(join(root, 'seed.mjs'), 'setInterval(() => {}, 1000);');
    await cli(['up', join(root, 'seed.mjs'), '-n', 'seed']);
    await phase('success');
  }

  /** The quick way to a deployed release: a new host asks for its last deployment. */
  async function install(version: number): Promise<void> {
    restoreArtifact = await upload(version);
    lastDeployed = true;
    expect((await cli(['restore'])).output).toContain(`Deployed version ${version} from remote`);
    restoreArtifact = lastDeployed = undefined;
  }

  /** The running daemon. Throws if there is none. */
  function daemonPid(): number {
    const pid = Number(readFileSync(join(home, '.orkify', 'daemon.pid'), 'utf-8'));
    process.kill(pid, 0);
    return pid;
  }

  async function reboot(): Promise<void> {
    const pid = Number(readFileSync(join(home, '.orkify', 'daemon.pid'), 'utf-8'));
    await cli(['kill', '--force']);
    await waitForPidDead(pid);
  }

  it.each([1, 2])(
    'keeps the API key out of apps and install scripts (%i workers)',
    async (n) => {
      await deploy(1, n);
      const { env } = await app();
      const install = readFileSync(join(root, 'install-1.txt'), 'utf-8');

      expect(env).toMatchObject({ APP_SECRET: 'from-dashboard', NODE_ENV: 'production' });
      expect(install).toContain('APP_SECRET=from-dashboard');
      for (const text of [JSON.stringify(env), install]) {
        expect(text).not.toContain(API_KEY);
        expect(text).not.toContain('ORKIFY_API_');
      }
    },
    90_000
  );

  it('keeps the API key out of processes started with `up`, and out of the snapshot', async () => {
    const script = join(root, 'own.mjs');
    writeFileSync(
      script,
      `import { createServer } from 'node:http';
      createServer((q, r) => r.end(JSON.stringify(process.env))).listen(${appPort});`
    );
    await cli(['up', script, '-n', 'own']);
    const { body } = await eventually(async () => {
      const answer = await httpGet(`http://localhost:${appPort}/`);
      expect(answer.status).toBe(200);
      return answer;
    });
    expect(body).toContain('ORKIFY_PROCESS_NAME');
    expect(body).not.toContain(API_KEY);

    await cli(['snap']);
    const files = ['snapshot.yml', 'daemon.log'].map((f) => join(home, '.orkify', f));
    for (const file of files) expect(readFileSync(file, 'utf-8')).not.toContain(API_KEY);
    // The daemon still has it
    expect(readFileSync(files[1], 'utf-8')).toContain('Telemetry enabled');
  }, 60_000);

  it('restore starts the deployed release, not a newer upload', async () => {
    await install(1);
    restoreArtifact = await upload(2);
    await reboot();

    const { code, output } = await cli(['restore']);
    expect(output).toContain('Restored v1 from local deploy');
    expect(code).toBe(0);
    const { version, env } = await app();
    expect(version).toBe('v1');
    expect(env).toMatchObject({ APP_SECRET: 'from-dashboard', NODE_ENV: 'production' });
    expect(downloads).toEqual([1]);
  }, 90_000);

  it('restore brings back the MCP server together with the deployed release', async () => {
    await install(1);
    const mcpPort = await freePort();
    await cli(['mcp', 'keygen']);
    await cli(['mcp', '--simple-http', '--port', String(mcpPort)]);
    await cli(['snap']);
    await reboot();

    expect((await cli(['restore'])).output).toContain('Restored v1 from local deploy');
    expect((await app()).version).toBe('v1');
    expect((await cli(['mcp', 'status'])).output).toContain(
      `(simple-http) on http://127.0.0.1:${mcpPort}/mcp`
    );
  }, 90_000);

  it('restore brings back an MCP server that the dashboard controls', async () => {
    await install(1);
    const mcpPort = await freePort();
    await cli(['mcp', '--advanced-http', '--port', String(mcpPort)]);
    await cli(['snap']);
    await reboot();

    for (const args of [['restore'], ['restore', '--no-remote']]) {
      await cli(args);
      // This dashboard does not enable it, so it waits like before the restart
      expect((await cli(['mcp', 'status'])).output).toContain('not listening (advanced-http)');
      await reboot();
    }
  }, 120_000);

  it('restore uses the previous release after an interrupted deploy', async () => {
    await install(1);
    crashWindow = 60;
    pending = await upload(2);
    await eventually(() => expect(current()).toContain('2-'), 45_000);

    // While the deploy still runs, restore leaves it alone
    expect((await cli(['restore'])).output).toContain('A deploy is in progress');
    expect(current()).toContain('2-');
    await reboot();

    expect((await cli(['restore'])).output).toContain('The last deploy did not complete, using v1');
    expect((await app()).version).toBe('v1');
    expect(current()).toContain('1-');
  }, 120_000);

  it('restore downloads a damaged release again, but no other version', async () => {
    await install(1);
    const newer = await upload(2);
    await reboot();
    rmSync(join(home, '.orkify', 'deploys', 'releases'), { recursive: true });

    restoreArtifact = newer;
    const refused = await cli(['restore']);
    expect(refused.output).toContain('the files of the last deployed release are missing');
    expect(refused.output).toContain('Nothing was restored');
    // systemd stops the daemon of a start that failed, and the dashboard needs it to deploy
    expect(refused.code).toBe(0);
    expect(daemonPid()).toBeGreaterThan(0);
    expect(downloads).toEqual([1]);

    restoreArtifact = artifacts[0];
    expect((await cli(['restore'])).output).toContain('Deployed version 1 from remote');
    expect((await app()).version).toBe('v1');
  }, 90_000);

  it('restore on a new host installs only a confirmed deployment', async () => {
    restoreArtifact = await upload(3);
    const unconfirmed = await cli(['restore']);
    expect(unconfirmed.output).toContain('does not confirm that it was deployed');
    expect(unconfirmed.code).toBe(0);
    expect(downloads).toEqual([]);

    lastDeployed = true;
    expect((await cli(['restore'])).output).toContain('Deployed version 3 from remote');
    expect((await app()).version).toBe('v3');
  }, 60_000);

  describe('while the dashboard is down', () => {
    beforeEach(() => {
      secrets = {};
    });

    it('restore starts a release that has no secrets', async () => {
      await install(1);
      await reboot();
      failing = ['/deploy/restore'];
      const { code, output } = await cli(['restore']);
      expect(output).toContain('HTTP 503 (down for maintenance)');
      expect(output).toContain('Restored v1 from local deploy');
      expect(code).toBe(0);
      expect((await app()).version).toBe('v1');
    }, 90_000);

    it('restore uses the snapshot, or starts nothing, for a release that has secrets', async () => {
      secrets = { APP_SECRET: 'x' };
      await install(1);
      await reboot();
      failing = ['/deploy/restore'];
      const failed = await cli(['restore']);
      expect(failed.output).toContain('its secrets are not available');
      expect(failed.code).toBe(0);
      expect(daemonPid()).toBeGreaterThan(0);

      failing = [];
      await cli(['restore']);
      await app();
      await cli(['snap']);
      await reboot();
      failing = ['/deploy/restore'];
      expect((await cli(['restore'])).output).toContain('Restored 1 process(es)');
      expect((await app()).env.APP_SECRET).toBe('x');
    }, 120_000);
  });

  it('a deploy fails when the secrets cannot be fetched, and the old release stays', async () => {
    await install(1);
    failing = ['/deploy/secrets'];
    pending = await upload(2);
    statuses = [];
    await phase('failed');

    expect(statuses.at(-1)?.error).toBe(
      'Could not fetch the project secrets: HTTP 503 (down for maintenance)'
    );
    const { version, env } = await app();
    expect(version).toBe('v1');
    expect(env.APP_SECRET).toBe('from-dashboard');
    expect(existsSync(join(root, 'install-2.txt'))).toBe(false);
    expect(readdirSync(join(home, '.orkify', 'deploys', 'releases'))).toEqual([current()]);
  }, 90_000);

  it('deploys a local file whatever its name is', async () => {
    const dir = join(root, 'a "b" $(touch marker) `c`; \'d\'');
    mkdirSync(dir);
    const tarPath = join(dir, 'art$HOME";ifact.tar.gz');
    writeFileSync(tarPath, (await upload(4)).data);

    expect((await cli(['deploy', 'local', tarPath])).output).toContain('Deploy complete');
    expect((await app()).version).toBe('v4');
  }, 60_000);

  it('a failed upload leaves no artifact behind', async () => {
    rmSync(await pack(5));
    failing = ['/deploy/upload'];
    writeFileSync(join(root, 'project-5', '.env.test'), 'A=1');
    const { code, output } = await cli(['deploy', 'upload', join(root, 'project-5')]);
    expect(code).toBe(1);
    expect(output).toContain('Artifact upload failed: down for maintenance');
    expect(output).toContain('.env.test');
    expect(readdirSync(join(home, '.orkify', 'tmp'))).toEqual([]);
  }, 30_000);
});
