import { createHash } from 'node:crypto';
import EventEmitter from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeployCommand, DeploySettings } from '../../src/types/index.js';
import { DeployExecutor } from '../../src/deploy/DeployExecutor.js';
import { generateKeys, signArtifact } from '../../src/deploy/signing.js';
import { createTarball } from '../../src/deploy/tarball.js';

/** Runs install and build commands for real. Nothing is started. */
describe.skipIf(process.platform === 'win32')('secrets during install and build', () => {
  let root: string;
  let logs: string[];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'orkify-secrets-'));
    logs = [];
    // Whatever this machine has set or saved
    vi.stubEnv('ORKIFY_REMOTE_DEPLOYS', 'on');
    vi.spyOn(console, 'log').mockImplementation((...args) => void logs.push(args.join(' ')));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  async function deploy(options: {
    fromDashboard?: Partial<DeploySettings>;
    files?: Record<string, string>;
    install?: string;
    build?: string;
    secrets: Record<string, string>;
    yml?: string;
    /** As if it came from the dashboard. */
    remote?: boolean;
  }) {
    const project = join(root, 'project');
    mkdirSync(project);
    // The commands of a remote deploy come from the signed file
    const steps = options.remote
      ? `  install: env > ${root}/install.txt\n  build: env > ${root}/build.txt\n`
      : `  install: 'true'\n`;
    const files = {
      'app.js': '',
      'orkify.yml':
        `version: 1\ndeploy:\n${steps}${options.yml ?? ''}` +
        `processes:\n  - name: app\n    script: app.js\n`,
      ...options.files,
    };
    for (const [name, text] of Object.entries(files)) writeFileSync(join(project, name), text);
    const output: string[] = [];
    const id = 'local-1';
    const cmd: DeployCommand = {
      type: 'deploy',
      deployId: id,
      targetId: 'local',
      artifactId: id,
      version: 1,
      sha256: '',
      sizeBytes: 0,
      downloadToken: '',
      downloadUrl: '',
      deployConfig: {
        install: options.install ?? `env > ${root}/install.txt`,
        build: options.build ?? `env > ${root}/build.txt`,
        ...options.fromDashboard,
      },
    };
    const orchestrator = Object.assign(new EventEmitter(), {
      reconcile: vi.fn(async () => ({ started: ['app'], reloaded: [], deleted: [], failed: [] })),
      findUnhealthy: vi.fn(async () => []),
      refreshSnapshot: vi.fn(async () => true),
    });
    const tarball = await createTarball(project);
    const data = readFileSync(tarball);
    if (options.remote) {
      vi.stubGlobal('fetch', async () => new Response(data));
      cmd.sizeBytes = data.length;
      cmd.sha256 = createHash('sha256').update(data).digest('hex');
      cmd.downloadUrl = 'https://storage.example/a.tar.gz';
      const keys = generateKeys('web');
      vi.stubEnv('ORKIFY_DEPLOY_VERIFY_KEYS', keys.verifyKey);
      cmd.signature = signArtifact(keys.signKey, cmd);
    }
    const executor = new DeployExecutor(
      { apiKey: '', apiHost: '' },
      orchestrator as never,
      null as never,
      cmd,
      {
        localTarball: options.remote ? undefined : tarball,
        secrets: options.secrets,
        skipTelemetry: true,
        skipMonitor: true,
        deploysDir: join(root, 'deploys'),
      }
    );
    executor.setOutputCallback((line) => output.push(line));
    const result = await executor.execute();
    const read = (step: string) => {
      const file = join(root, `${step}.txt`);
      return existsSync(file) ? readFileSync(file, 'utf-8') : '';
    };
    const runtime = (orchestrator.reconcile.mock.calls as unknown as object[][])[0]?.[1];
    return { result, output, install: read('install'), build: read('build'), runtime };
  }

  it('cannot be widened by an install script that rewrites orkify.yml', async () => {
    const { result, build } = await deploy({
      secrets: { DATABASE_URL: 'db-value', LISTED: 'listed-value' },
      yml: '  buildSecrets: [LISTED]\n',
      install: `sed -i.bak 's/LISTED/LISTED, DATABASE_URL/' orkify.yml && grep -q DATABASE_URL orkify.yml`,
    });
    expect(result).toEqual({ success: true });
    expect(build).toContain('LISTED=listed-value');
    expect(build).not.toContain('db-value');
  });

  it('cannot be widened by what the dashboard sends', async () => {
    const all = { installSecrets: ['DATABASE_URL'], buildSecrets: ['DATABASE_URL'] };
    const { install, build } = await deploy({
      secrets: { DATABASE_URL: 'db-value' },
      fromDashboard: all,
      remote: true,
    });
    expect(install).toContain('PATH=');
    expect(install + build).not.toContain('db-value');
  });

  it('says at the end of a build that worked what it did not get', async () => {
    vi.stubEnv('SOME_SERVER_VALUE', 'x');
    const { result, output, build } = await deploy({
      secrets: { SITE_URL: 'site-value' },
      build: `env > ${root}/build.txt; echo built`,
    });
    expect(result.success).toBe(true);
    expect(build).toContain('PATH=');
    expect(build).not.toMatch(/SOME_SERVER_VALUE|SITE_URL/);
    const after = output.slice(output.indexOf('built') + 1);
    expect(after[0]).toContain('[orkify] Not passed to build: SITE_URL');
    // A count only: this log goes to the dashboard
    expect(after[1]).toMatch(/^\[orkify\] \d+ variables? of the server not passed to build/);
    expect(output.join('\n')).not.toMatch(/SOME_SERVER_VALUE|site-value/);
    expect(logs.join('\n')).toContain('SOME_SERVER_VALUE');
  });

  it('gives the key for Server Actions to the build of a Next.js app', async () => {
    const { install, build, output } = await deploy({
      files: { 'next.config.js': '' },
      secrets: { NEXT_SERVER_ACTIONS_ENCRYPTION_KEY: 'actions-value' },
    });
    expect(install).not.toContain('actions-value');
    expect(build).toContain('NEXT_SERVER_ACTIONS_ENCRYPTION_KEY=actions-value');
    expect(output.join()).not.toContain('Not passed to build');
  });

  it('the build gets a key for Server Actions that is set on the server', async () => {
    vi.stubEnv('NEXT_SERVER_ACTIONS_ENCRYPTION_KEY', 'server-value');
    const { build } = await deploy({ files: { 'next.config.js': '' }, secrets: {} });
    expect(build).toContain('NEXT_SERVER_ACTIONS_ENCRYPTION_KEY=server-value');
  });

  it('a deployment ID in buildEnv stays', async () => {
    const { build } = await deploy({
      files: { 'next.config.js': '' },
      secrets: { NEXT_DEPLOYMENT_ID: 'from-secret' },
      fromDashboard: { buildEnv: { NEXT_DEPLOYMENT_ID: 'from-build-env' } },
    });
    expect(build).toContain('NEXT_DEPLOYMENT_ID=from-build-env');
  });

  it.each<[string, Record<string, string>, string]>([
    ['the server', {}, ''],
    ['the server, listed', {}, '  buildSecrets: [NEXT_DEPLOYMENT_ID]\n'],
    ['a secret', { NEXT_DEPLOYMENT_ID: 'from-secret' }, ''],
  ])('build and app get the same deployment ID (one set by %s)', async (_, secrets, yml) => {
    vi.stubEnv('NEXT_DEPLOYMENT_ID', 'from-server');
    const { build, runtime } = await deploy({ files: { 'next.config.js': '' }, secrets, yml });
    const id = /^NEXT_DEPLOYMENT_ID=(.*)$/m.exec(build)?.[1];
    expect(id).toMatch(secrets.NEXT_DEPLOYMENT_ID ? /^from-secret$/ : /^v1-/);
    expect(runtime).toMatchObject({ NEXT_DEPLOYMENT_ID: id });
  });

  it.each([
    ['downloading', { install: false, build: false }],
    ['installing', { install: true, build: false }],
    ['building', { install: true, build: true }],
  ])('a remote deploy ends when they are turned off while %s', async (phase, ran) => {
    vi.spyOn(console, 'log').mockImplementation((line: string) => {
      if (line.endsWith(phase)) vi.stubEnv('ORKIFY_REMOTE_DEPLOYS', 'off');
    });
    const { result, install, build, runtime } = await deploy({ secrets: {}, remote: true });
    expect(result.error).toContain('remote deploys are turned off');
    expect({ install: install !== '', build: build !== '' }).toEqual(ran);
    expect(runtime).toBeUndefined();
    expect(existsSync(join(root, 'deploys', 'current'))).toBe(false);
  });

  it('a deploy by hand works while remote deploys are off', async () => {
    vi.stubEnv('ORKIFY_REMOTE_DEPLOYS', 'off');
    expect((await deploy({ secrets: {} })).result).toEqual({ success: true });
  });

  it('refuses a list that is not one before anything runs', async () => {
    const { result, install } = await deploy({
      secrets: {},
      yml: '  buildSecrets: DATABASE_URL\n',
    });
    expect(result.error).toContain('deploy.buildSecrets in orkify.yml must be a list of names');
    expect(install).toBe('');
  });
});
