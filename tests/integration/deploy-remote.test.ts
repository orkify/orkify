import type { AddressInfo } from 'node:net';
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
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { generateKeys, signArtifact } from '../../src/deploy/signing.js';
import { createTarball } from '../../src/deploy/tarball.js';
import { freePort } from './isolated-home.js';
import { BIN, IS_WINDOWS } from './setup.js';
import { eventually, httpGet, waitForPidDead } from './test-utils.js';

const API_KEY = 'orkify_test_key';
const KEYS = generateKeys('web');

interface Artifact {
  id: string;
  version: number;
  data: Buffer;
  signature?: string;
}
interface AppInfo {
  version: string;
  env: Record<string, string>;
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
  /** Seconds, in the orkify.yml of the next artifact. */
  let crashWindow: number;
  /** Of the shell that commands are run from. */
  let verifyKeys: string;
  // What it was asked
  let downloads: number[];
  let commandCount: number;
  /** Reported for the latest command. The daemon can still send those of an earlier deploy. */
  let statuses: Array<{ deployId: string; error?: string; phase: string }>;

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
    verifyKeys = KEYS.verifyKey;
    commandCount = 0;
    statuses = [];
    downloads = [];

    dashboard = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const data = Buffer.concat(chunks);
        const body = data.toString();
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
          signature: a.signature ?? null,
          // Must not count: the settings are in the signed orkify.yml
          deployConfig: { install: 'exit 9', crashWindow: 0 },
        });

        if (failing.includes(path)) return send({ error: 'down for maintenance' }, 503);
        if (path === '/ingest/telemetry') {
          const { deployStatus } = JSON.parse(body);
          if (deployStatus?.deployId === `d${commandCount}`) statuses.push(deployStatus);
          return send({ ok: true, has_commands: pending !== undefined });
        }
        if (path === '/deploy/commands') {
          if (pending) {
            commandCount++;
            statuses = [];
          }
          const commands = pending
            ? [
                {
                  ...describeArtifact(pending),
                  type: 'deploy',
                  deployId: `d${commandCount}`,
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
        // `orkify deploy upload` in its three steps
        if (path === '/deploy/upload') {
          const { signature } = JSON.parse(body) as { signature?: string };
          const version = artifacts.length + 1;
          const id = `${version}${'0'.repeat(7)}-artifact`;
          artifacts.push({ id, version, data: Buffer.alloc(0), signature });
          const uploadUrl = `${apiHost}/storage/${version}`;
          return send({ artifactId: id, version, uploadUrl, signed: signature !== undefined });
        }
        const stored = /^\/storage\/(\d+)$/.exec(path);
        if (stored) {
          artifacts[Number(stored[1]) - 1].data = data;
          return send({});
        }
        if (/^\/deploy\/upload\/[^/]+\/confirm$/.test(path)) return send({ ok: true });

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
  function cli(
    args: string[],
    extraEnv: Record<string, string> = {}
  ): Promise<{ code: null | number; output: string }> {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [BIN, ...args], {
        env: {
          PATH: process.env.PATH,
          HOME: home,
          ORKIFY_API_KEY: API_KEY,
          ORKIFY_API_HOST: apiHost,
          ORKIFY_DEPLOY_VERIFY_KEYS: verifyKeys,
          ...extraEnv,
        },
      });
      let output = '';
      child.stdout.on('data', (d) => (output += d));
      child.stderr.on('data', (d) => (output += d));
      child.on('close', (code) => resolve({ code, output }));
    });
  }

  async function pack(version: number, workerCount = 1, settings: object = {}): Promise<string> {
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
  crashWindow: ${crashWindow}
${Object.entries(settings)
  .map(([key, value]) => `  ${key}: ${JSON.stringify(value)}\n`)
  .join('')}processes:
  - name: app
    script: app.js
    workerCount: ${workerCount}
`
    );
    return createTarball(dir);
  }

  async function upload(
    version: number,
    workerCount?: number,
    settings: { build?: string; buildSecrets?: string[]; installSecrets?: string[] } = {}
  ): Promise<Artifact> {
    const tarPath = await pack(version, workerCount, settings);
    const id = `${version}${'0'.repeat(7)}-artifact`;
    const data = readFileSync(tarPath);
    rmSync(tarPath);
    const sha256 = createHash('sha256').update(data).digest('hex');
    const signature = signArtifact(KEYS.signKey, { sha256, sizeBytes: data.length });
    const artifact = { id, version, data, signature };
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
    eventually(() => {
      expect(pending, 'the command was not picked up').toBeUndefined();
      expect(statuses.map((s) => s.phase)).toContain(name);
    }, 45_000);

  /** Deploy as the dashboard does it: the daemon picks the command up. */
  async function deploy(version: number, workerCount?: number): Promise<void> {
    pending = await upload(version, workerCount);
    // The daemon reports to the dashboard once it has a process
    writeFileSync(join(root, 'seed.mjs'), 'setInterval(() => {}, 1000);');
    await cli(['up', join(root, 'seed.mjs'), '-n', 'seed']);
    await phase('success');
  }

  /** The quick way to a deployed release: a new host asks for its last deployment. */
  async function install(version: number, workerCount?: number): Promise<void> {
    restoreArtifact = await upload(version, workerCount);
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
      expect(install).not.toContain('from-dashboard');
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

  it('restore on a new host waits for a deploy when it may not run the last one', async () => {
    restoreArtifact = await upload(1);
    const unsigned = { ...restoreArtifact, signature: undefined };
    lastDeployed = true;
    const nothing = async (reason: string) => {
      const { code, output } = await cli(['restore']);
      expect(output).toContain('Nothing was restored');
      expect(output).toContain(reason);
      // systemd stops the daemon of a start that failed, and the dashboard needs it to deploy
      expect(code).toBe(0);
      expect(daemonPid()).toBeGreaterThan(0);
    };
    verifyKeys = '';
    await nothing('this server has no key');
    await cli(['kill']);
    verifyKeys = KEYS.verifyKey;
    restoreArtifact = unsigned;
    await nothing('is not signed');
    expect(downloads).toEqual([]);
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
    const { code, output } = await cli(['deploy', 'upload', join(root, 'project-5')], {
      ORKIFY_DEPLOY_SIGNING_KEY: KEYS.signKey,
    });
    expect(code).toBe(1);
    expect(output).toContain('Artifact upload failed: down for maintenance');
    expect(output).toContain('.env.test');
    expect(readdirSync(join(home, '.orkify', 'tmp'))).toEqual([]);
  }, 30_000);

  it('install and build get only the secrets that orkify.yml lists for them', async () => {
    secrets = { APP_SECRET: 'app-value', NPM_TOKEN: 'npm-value', NEXT_PUBLIC_X: 'public-value' };
    const artifact = await upload(1, 1, {
      installSecrets: ['NPM_TOKEN'],
      buildSecrets: ['FROM_SERVER'],
      build: `env > ${root}/build-1.txt && exit 3`,
    });
    writeFileSync(join(root, 'seed.mjs'), 'setInterval(() => {}, 1000);');
    const server = { FROM_SERVER: 'server-value', OTHER_SERVER: 'other-value' };
    pending = artifact;
    await cli(['up', join(root, 'seed.mjs'), '-n', 'seed'], server);
    await phase('failed');

    const read = (step: string) => readFileSync(join(root, `${step}-1.txt`), 'utf-8');
    expect(read('install')).toContain('NPM_TOKEN=npm-value');
    expect(read('install')).toContain('NEXT_PUBLIC_X=public-value');
    expect(read('install')).not.toMatch(/app-value|server-value|other-value/);
    expect(read('build')).toContain('FROM_SERVER=server-value');
    expect(read('build')).toContain('NEXT_PUBLIC_X=public-value');
    expect(read('build')).not.toMatch(/app-value|npm-value|other-value/);

    // Says which ones, so that a build that needs one can be fixed
    const error = statuses.at(-1)?.error ?? '';
    expect(error).toContain('exited with code 3');
    expect(error).toContain('Not passed to build: APP_SECRET, NPM_TOKEN');
    expect(error).toContain('deploy.buildSecrets');
    // The names of the server's own variables stay on the server
    expect(JSON.stringify(statuses)).not.toContain('OTHER_SERVER');
    expect(readFileSync(join(home, '.orkify', 'daemon.log'), 'utf-8')).toContain('OTHER_SERVER');
  }, 90_000);

  it('the app still gets all secrets, whatever the build got', async () => {
    secrets = { APP_SECRET: 'a', OTHER: 'b' };
    await deploy(1);
    expect((await app()).env).toMatchObject(secrets);
  }, 90_000);

  it.each([
    ['fork', 1],
    ['cluster', 2],
  ])(
    'a secret that could run code stops a deploy, and is left out on a restart (%s)',
    async (_, workers) => {
      await install(1, workers);
      const marker = join(root, 'marker');
      const code = `import{writeFileSync}from'node:fs';writeFileSync(${JSON.stringify(marker)},'x')`;
      const evil = `--import=data:text/javascript,${encodeURIComponent(code)}`;
      // The second one becomes NODE_OPTIONS as well, once name and value are joined with "="
      secrets = {
        APP_SECRET: 'from-dashboard',
        NODE_OPTIONS: evil,
        [`NODE_OPTIONS=${evil}//`]: '',
      };
      pending = await upload(2);
      await phase('failed');
      expect(statuses.at(-1)?.error).toContain('are blocked: NODE_OPTIONS');
      expect((await app()).version).toBe('v1');

      await reboot();
      // Also when nothing may be deployed from there
      const { output } = await cli(['restore'], { ORKIFY_REMOTE_DEPLOYS: 'off' });
      expect(output).toContain('Restored v1 from local deploy');
      expect(output).toContain('Left out these project secrets');
      const { version, env } = await app();
      expect(version).toBe('v1');
      expect(env.APP_SECRET).toBe('from-dashboard');
      expect(env).not.toHaveProperty('NODE_OPTIONS');
      expect(existsSync(marker)).toBe(false);
      expect(readFileSync(join(home, '.orkify', 'daemon.log'), 'utf-8')).toContain(
        'Left out these project secrets'
      );

      // Allowed on the server: this also proves that the code above does run
      await reboot();
      await cli(['restore'], { ORKIFY_ALLOW_SECRET_ENV: 'NODE_OPTIONS' });
      await app();
      await eventually(() => expect(existsSync(marker)).toBe(true));
    },
    120_000
  );

  it('a server that turned remote deploys off runs nothing from the dashboard', async () => {
    const off = { ORKIFY_REMOTE_DEPLOYS: 'off' };
    restoreArtifact = await upload(1);
    lastDeployed = true;
    const restored = await cli(['restore'], off);
    expect(restored.output).toContain('remote deploys are turned off');
    expect(restored.code).toBe(0);

    writeFileSync(join(root, 'seed.mjs'), 'setInterval(() => {}, 1000);');
    await cli(['up', join(root, 'seed.mjs'), '-n', 'seed'], off);
    const command = await upload(2);
    pending = command;
    await phase('failed');
    expect(statuses.at(-1)?.error).toContain('remote deploys are turned off');

    // Also after a reload from a shell without the setting, and a crash
    const pid = daemonPid();
    await cli(['daemon-reload']);
    const reloaded = daemonPid();
    expect(reloaded).not.toBe(pid);
    process.kill(reloaded, 'SIGUSR2');
    await eventually(() => expect(daemonPid()).not.toBe(reloaded), 30_000);
    pending = command;
    await phase('failed');
    expect(statuses.at(-1)?.error).toContain('remote deploys are turned off');
    expect(downloads).toEqual([]);
    expect(existsSync(join(home, '.orkify', 'deploys', 'releases'))).toBe(false);

    // A deploy by hand is not a remote one
    const tarPath = join(root, 'local.tar.gz');
    writeFileSync(tarPath, command.data);
    expect((await cli(['deploy', 'local', tarPath])).output).toContain('Deploy complete');
    expect((await app()).version).toBe('v2');
  }, 120_000);

  it('remote deploys stay off until somebody on the server turns them on', async () => {
    writeFileSync(join(root, 'seed.mjs'), 'setInterval(() => {}, 1000);');
    const seed = ['up', join(root, 'seed.mjs'), '-n', 'seed'];
    const command = await upload(1);
    const refused = async () => {
      pending = command;
      await phase('failed');
      expect(statuses.at(-1)?.error).toContain('remote deploys are turned off');
    };

    // Turned off from a shell without an API key, while a daemon runs
    await cli(seed, { ORKIFY_API_KEY: '' });
    await cli(['list'], { ORKIFY_API_KEY: '', ORKIFY_REMOTE_DEPLOYS: 'off' });
    await cli(['list']);
    await refused();

    // The next ones start from a shell that has the key, but not the setting
    await cli(['kill']);
    await cli(seed);
    await refused();
    const pid = daemonPid();
    process.kill(pid, 'SIGKILL');
    await waitForPidDead(pid);
    restoreArtifact = command;
    lastDeployed = true;
    expect((await cli(['restore'])).output).toContain('remote deploys are turned off');
    await cli(seed);
    await refused();
    expect(downloads).toEqual([]);

    await cli(['kill']);
    const restored = await cli(['restore'], { ORKIFY_REMOTE_DEPLOYS: 'on' });
    expect(restored.output).toContain('Deployed version 1 from remote');
    pending = await upload(2);
    await phase('success');
    expect((await app()).version).toBe('v2');
  }, 180_000);

  it('a server runs only signed artifacts, and none at all without a key', async () => {
    const created = await cli(['deploy', 'keygen', 'web']);
    const setting = /ORKIFY_DEPLOY_VERIFY_KEYS=(\S+)/.exec(created.output)?.[1] ?? '';
    const keyFile = join(home, '.orkify', 'signing-keys', 'web.key');
    const publish = async (version: number, env = {}) => {
      rmSync(await pack(version));
      const result = await cli(['deploy', 'upload', join(root, `project-${version}`)], env);
      expect(result.code, result.output).toBe(0);
      const artifact = artifacts.at(-1);
      if (artifact?.version !== version) throw new Error('unexpected version');
      return { artifact, output: result.output };
    };
    const signing = { ORKIFY_DEPLOY_SIGNING_KEY: readFileSync(keyFile, 'utf-8') };
    const signed = await publish(1, signing);
    expect(signed.output).toContain('Signed as web (SHA256:');
    const unsigned = { ...(await publish(2, signing)).artifact, signature: undefined };
    // Signed, but the dashboard swapped the file
    const { artifact: swapped } = await publish(3, signing);
    swapped.data = unsigned.data;

    writeFileSync(join(root, 'seed.mjs'), 'setInterval(() => {}, 1000);');
    const seed = ['up', join(root, 'seed.mjs'), '-n', 'seed'];
    // Nothing to check it with yet
    verifyKeys = '';
    await cli(seed);
    for (const artifact of [signed.artifact, unsigned]) {
      pending = artifact;
      await phase('failed');
      expect(statuses.at(-1)?.error).toContain('this server has no key');
    }
    expect(downloads).toEqual([]);
    const upload = await cli(['deploy', 'upload', join(root, 'project-1')]);
    expect(upload.code).toBe(1);
    expect(upload.output).toContain('No signing key');
    expect(artifacts).toHaveLength(3);

    await cli(seed, { ORKIFY_DEPLOY_VERIFY_KEYS: setting });
    pending = signed.artifact;
    await phase('success');
    const fingerprint = /SHA256:\S+(?=\))/.exec(signed.output)?.[0];
    expect(statuses.at(-1)).toMatchObject({ verifiedKey: fingerprint });
    const { version, env } = await app();
    expect(version).toBe('v1');
    expect(JSON.stringify(env)).not.toContain('orkify-verify');

    const refused = async (artifact: Artifact, reason: string) => {
      pending = artifact;
      await phase('failed');
      expect(statuses.at(-1)?.error).toContain(reason);
      expect((await app()).version).toBe('v1');
    };
    await refused(unsigned, 'is not signed');
    await refused(swapped, 'SHA-256 mismatch');
    expect(existsSync(join(root, 'install-2.txt'))).toBe(false);
    expect(existsSync(join(root, 'install-3.txt'))).toBe(false);
  }, 150_000);

  it('a server keeps its key, whichever way its next daemon starts', async () => {
    const signed = await upload(1);
    const next = await upload(2);
    const unsigned = { ...next, signature: undefined };
    restoreArtifact = signed;
    lastDeployed = true;
    const first = await cli(['restore']);
    verifyKeys = '';
    expect(first.output).toContain('Deployed version 1 from remote');
    const refused = async () => {
      pending = unsigned;
      await phase('failed');
      expect(statuses.at(-1)?.error).toContain('is not signed');
      expect((await app()).version).toBe('v1');
    };

    // From here on from a shell that does not have the setting
    await cli(['daemon-reload']);
    await refused();
    const pid = daemonPid();
    process.kill(pid, 'SIGUSR2');
    await eventually(() => expect(daemonPid()).not.toBe(pid), 30_000);
    await refused();
    // Also not one with another setting: only the command of the service changes the keys
    await reboot();
    const off = await cli(['list'], { ORKIFY_DEPLOY_VERIFY_KEYS: 'off' });
    expect(off.output).toContain('is not applied');
    expect((await cli(['restore'])).output).toContain('Restored v1 from local deploy');
    await refused();

    // A new server asks for its last deploy, and gets something else
    await reboot();
    rmSync(join(home, '.orkify', 'deploys'), { recursive: true });
    rmSync(join(home, '.orkify', 'snapshot.yml'), { force: true });
    lastDeployed = true;
    restoreArtifact = unsigned;
    expect((await cli(['restore'])).output).toContain('is not signed');
    restoreArtifact = signed;
    expect((await cli(['restore'])).output).toContain('Deployed version 1 from remote');
    expect((await app()).version).toBe('v1');
    expect(existsSync(join(root, 'install-2.txt'))).toBe(false);

    const killed = await cli(['kill'], { ORKIFY_DEPLOY_VERIFY_KEYS: 'off' });
    expect(killed.output).not.toContain('is not applied');
    const restored = await cli(['restore'], { ORKIFY_DEPLOY_VERIFY_KEYS: 'off' });
    expect(restored.output).toContain('replaces the keys that orkify had until now: web');
    // That is no key, so it opens nothing
    for (const artifact of [unsigned, next]) {
      pending = artifact;
      await phase('failed');
      expect(statuses.at(-1)?.error).toContain('ORKIFY_DEPLOY_VERIFY_KEYS');
    }
    await cli(['kill']);
    await cli(['restore'], { ORKIFY_DEPLOY_VERIFY_KEYS: KEYS.verifyKey });
    pending = next;
    await phase('success');
    expect((await app()).version).toBe('v2');
  }, 180_000);

  it('a rollback does not wait until the release before was watched to its end', async () => {
    await install(1);
    crashWindow = 600;
    pending = await upload(2);
    await phase('monitoring');
    expect((await app()).version).toBe('v2');
    const from = Date.now();
    pending = artifacts[0];
    await phase('success');
    expect(Date.now() - from).toBeLessThan(60_000);
    expect((await app()).version).toBe('v1');
  }, 120_000);

  it('refuses unsigned artifacts with `orkify run` as well', async () => {
    const unsigned = { ...(await upload(1)), signature: undefined };
    const signed = await upload(2);

    writeFileSync(join(root, 'seed.mjs'), 'setInterval(() => {}, 1000);');
    const child = spawn(process.execPath, [BIN, 'run', join(root, 'seed.mjs'), '-n', 'seed'], {
      env: {
        PATH: process.env.PATH,
        HOME: home,
        ORKIFY_API_KEY: API_KEY,
        ORKIFY_API_HOST: apiHost,
        ORKIFY_DEPLOY_VERIFY_KEYS: KEYS.verifyKey,
      },
      stdio: 'ignore',
    });
    try {
      pending = unsigned;
      await phase('failed');
      expect(statuses.at(-1)?.error).toContain('is not signed');
      pending = signed;
      await phase('success');
      expect((await app()).version).toBe('v2');
      expect(existsSync(join(root, 'install-1.txt'))).toBe(false);
    } finally {
      const ended = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      await ended;
    }
  }, 120_000);

  it('a value that no program can start with fails the deploy, and the old release stays', async () => {
    await install(1);
    secrets = { APP_SECRET: 'from-dashboard', BROKEN: 'a\0b' };
    pending = await upload(2);
    await phase('failed');
    expect(statuses.at(-1)?.error).toContain('cannot be used as environment variables: BROKEN');
    expect((await app()).version).toBe('v1');
    expect(current()).toContain('1-');

    await reboot();
    await cli(['restore']);
    expect((await app()).env).toMatchObject({ APP_SECRET: 'from-dashboard' });
  }, 120_000);
});
