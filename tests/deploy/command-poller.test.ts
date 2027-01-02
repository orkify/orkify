import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { dirs } = vi.hoisted(() => ({ dirs: { deploys: '' } }));
vi.mock('../../src/constants.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  get ORKIFY_DEPLOYS_DIR() {
    return dirs.deploys;
  },
}));

const { CommandPoller } = await import('../../src/deploy/CommandPoller.js');
const { DeployExecutor } = await import('../../src/deploy/DeployExecutor.js');
const { generateKeys, signArtifact } = await import('../../src/deploy/signing.js');
const keys = generateKeys('web');
const file = { sha256: 'a'.repeat(64), sizeBytes: 1024 };

// As the dashboard sends it
const command = {
  type: 'deploy',
  deployId: '0b0f4c1e-7a51-4a53-9d0c-3f1f6b1f2a10',
  targetId: '5a3c7a80-52a3-4a8e-8f0e-0a7d9f0c1b22',
  artifactId: 'c2f9e1d4-1b7a-4f3e-a9d6-7e5b8c0d3f44',
  version: 12,
  ...file,
  signature: signArtifact(keys.signKey, file),
  downloadToken: 'dtok_x',
  downloadUrl: 'https://storage.example/artifact.tar.gz?X-Amz-Signature=abc',
  deployConfig: { install: 'npm ci' },
};

describe('deploy commands from the dashboard', () => {
  let root: string;
  let commands: unknown;
  let secrets: Record<string, string>;
  let errors: string[];
  const telemetry = { on: vi.fn(), emitEvent: vi.fn(), setDeployStatus: vi.fn() };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'orkify-poller-'));
    dirs.deploys = join(root, 'a', 'b', 'deploys');
    errors = [];
    secrets = {};
    // Whatever this machine has set or saved
    vi.stubEnv('ORKIFY_REMOTE_DEPLOYS', 'on');
    vi.stubEnv('ORKIFY_ALLOW_SECRET_ENV', undefined);
    vi.stubEnv('ORKIFY_DEPLOY_VERIFY_KEYS', keys.verifyKey);
    vi.clearAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation((...args) => {
      errors.push(args.join(' '));
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.includes('/deploy/commands')) return Response.json({ commands });
        if (url.includes('/deploy/secrets')) return Response.json({ secrets });
        return new Response('not a tarball');
      })
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  /** Poll once, and wait until every deploy it started is over. */
  async function poll(): Promise<number> {
    const execute = vi.spyOn(DeployExecutor.prototype, 'execute');
    const config = { apiKey: 'k', apiHost: 'https://api.example' };
    await new CommandPoller(config, null as never, telemetry as never).fetchAndExecute();
    await Promise.all(execute.mock.results.map((result) => result.value));
    return execute.mock.calls.length;
  }

  describe('that the dashboard sends again', () => {
    const FINAL = ['failed', 'rolled_back', 'success'];
    const results = () =>
      telemetry.setDeployStatus.mock.calls.map(([s]) => s).filter((s) => FINAL.includes(s.phase));

    it('run once, and their result is reported again', async () => {
      const config = { apiKey: 'k', apiHost: 'https://api.example' };
      const poller = new CommandPoller(config, null as never, telemetry as never);
      let finish = (_: { success: boolean }) => {};
      const execute = vi
        .spyOn(DeployExecutor.prototype, 'execute')
        .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
      commands = [command, command];
      await poller.fetchAndExecute();
      await poller.fetchAndExecute();
      expect(execute).toHaveBeenCalledOnce();
      expect(telemetry.setDeployStatus).not.toHaveBeenCalled();
      finish({ success: true });

      // Another host or deployment is another command. This one fails, as it is no tarball.
      const second = { ...command, deployId: command.targetId };
      commands = [second];
      await poller.fetchAndExecute();
      await Promise.all(execute.mock.results.map((result) => result.value));
      expect(execute).toHaveBeenCalledTimes(2);
      expect(results()).toHaveLength(1);
      await poller.fetchAndExecute();
      expect(execute).toHaveBeenCalledTimes(2);
      expect(results()).toHaveLength(2);
      expect(results()[1]).toEqual(results()[0]);
      expect(results()[1]).toMatchObject({ deployId: second.deployId, phase: 'failed' });
      // Whatever changed since, it ended as it did
      vi.stubEnv('ORKIFY_REMOTE_DEPLOYS', 'off');
      await poller.fetchAndExecute();
      expect(results()[2]).toEqual(results()[0]);
    });
  });

  it('with a path as artifactId are refused before anything is created', async () => {
    commands = [{ ...command, artifactId: '../../x' }];
    const started = await poll();
    expect(readdirSync(root)).toEqual([]);
    expect(started).toBe(0);
    expect(errors).toEqual(['Deploy command refused: invalid artifactId']);
  });

  it('are reported as failed when refused, so the dashboard does not send them forever', async () => {
    commands = [{ ...command, version: '1/../..' }];
    await poll();
    expect(telemetry.setDeployStatus).toHaveBeenCalledExactlyOnceWith({
      deployId: command.deployId,
      targetId: command.targetId,
      phase: 'failed',
      error: 'Deploy command refused: invalid version',
    });

    // There is nothing to report it for when the ids cannot be used either
    vi.clearAllMocks();
    commands = [{ ...command, deployId: '\x1b[2J' }];
    await poll();
    expect(telemetry.setDeployStatus).not.toHaveBeenCalled();
    expect(errors.at(-1)).toBe('Deploy command refused: invalid deployId');
  });

  it('do not stop the valid ones after them', async () => {
    commands = [null, 'text', { type: 'future' }, { ...command, sizeBytes: -1 }, command];
    expect(await poll()).toBe(1);
    expect(existsSync(join(dirs.deploys, 'releases'))).toBe(true);
    expect(errors).toContain('Deploy command refused: invalid sizeBytes');
  });

  it('are refused and reported when remote deploys are turned off', async () => {
    vi.stubEnv('ORKIFY_REMOTE_DEPLOYS', 'off');
    commands = [command];
    expect(await poll()).toBe(0);
    expect(readdirSync(root)).toEqual([]);
    const urls = vi.mocked(fetch).mock.calls.map(([url]) => String(url));
    // Not even the one-time token is used, or anything downloaded
    expect(urls).toEqual([expect.stringContaining('/deploy/commands')]);
    expect(telemetry.setDeployStatus).toHaveBeenCalledExactlyOnceWith({
      deployId: command.deployId,
      targetId: command.targetId,
      phase: 'failed',
      error:
        'Deploy command refused: remote deploys are turned off on this server (ORKIFY_REMOTE_DEPLOYS)',
    });
  });

  it('fail before anything is created when a secret could run code', async () => {
    secrets = { NODE_OPTIONS: '--import=data:evil', A: 'b' };
    commands = [command];
    expect(await poll()).toBe(1);
    expect(readdirSync(join(dirs.deploys, 'releases'))).toEqual([]);
    const { phase, error } = telemetry.setDeployStatus.mock.calls.at(-1)?.[0] ?? {};
    expect(phase).toBe('failed');
    expect(error).toContain('are blocked: NODE_OPTIONS');
    expect(error).not.toContain('evil');
    const urls = vi.mocked(fetch).mock.calls.map(([url]) => String(url));
    expect(urls.some((url) => url.includes('storage.example'))).toBe(false);

    vi.stubEnv('ORKIFY_ALLOW_SECRET_ENV', 'NODE_OPTIONS');
    await poll();
    // Got further than before: the artifact was downloaded
    const later = vi.mocked(fetch).mock.calls.map(([url]) => String(url));
    expect(later.some((url) => url.includes('storage.example'))).toBe(true);
    expect(telemetry.setDeployStatus.mock.calls.at(-1)?.[0].error).not.toContain('are blocked');
  });
});
