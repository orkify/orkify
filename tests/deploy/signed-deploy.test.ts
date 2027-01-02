import { createHash } from 'node:crypto';
import EventEmitter from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeployCommand, DeployOptions, DeployStatus } from '../../src/types/index.js';
import { DeployExecutor } from '../../src/deploy/DeployExecutor.js';
import { generateKeys, parseSignKey, signArtifact } from '../../src/deploy/signing.js';
import { createTarball } from '../../src/deploy/tarball.js';

// Without the variable, the keys in the home folder count
const { home } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'orkify-signed-home-'));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  return { home };
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

const keys = generateKeys('web');
const HOUR = 60 * 60_000;

interface Build {
  data: Buffer;
  sha256: string;
  signature: string;
}

/** What a hacked dashboard could try. Install and build commands run for real. */
describe.skipIf(process.platform === 'win32')('deploys from the dashboard', () => {
  let root: string;
  let deploysDir: string;
  /** What each URL answers. */
  let storage: Map<string, (() => AsyncGenerator<Buffer>) | Buffer>;
  let fetched: string[];
  let statuses: DeployStatus[];
  let failing: boolean;
  let onStatus: (status: DeployStatus) => void;
  /** Runs while the processes of a release are started. */
  let onReconcile: () => Promise<void>;
  let onHealth: () => Promise<void>;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'orkify-signed-')));
    deploysDir = join(root, 'deploys');
    storage = new Map();
    fetched = [];
    statuses = [];
    failing = false;
    onStatus = () => {};
    onReconcile = async () => {};
    onHealth = async () => {};
    vi.stubEnv('ORKIFY_REMOTE_DEPLOYS', 'on');
    vi.stubEnv('ORKIFY_DEPLOY_VERIFY_KEYS', keys.verifyKey);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubGlobal('fetch', async (input: string) => {
      const url = String(input);
      fetched.push(url);
      if (url.endsWith('/deploy/secrets')) return Response.json({ secrets: {} });
      const body = storage.get(url);
      if (!body) return new Response('', { status: 404 });
      return new Response(
        typeof body === 'function' ? ReadableStream.from(body()) : new Uint8Array(body)
      );
    });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  /** An artifact whose install command leaves a trace with its name. */
  async function build(
    name: string,
    options: { signedAt?: number; signKey?: string; yml?: string; files?: string[] } = {}
  ): Promise<Build> {
    const project = join(root, `project-${name}`);
    mkdirSync(project);
    const yml =
      options.yml ??
      `version: 1\ndeploy:\n  install: echo ${name} >> ${root}/ran.txt\n` +
        `processes:\n  - name: app\n    script: app.js\n`;
    writeFileSync(join(project, 'orkify.yml'), yml);
    for (const file of ['app.js', ...(options.files ?? [])]) {
      writeFileSync(join(project, file), name);
    }
    const tarball = await createTarball(project);
    const data = readFileSync(tarball);
    rmSync(tarball);
    const sha256 = createHash('sha256').update(data).digest('hex');
    const signature = signArtifact(
      options.signKey ?? keys.signKey,
      { sha256, sizeBytes: data.length },
      options.signedAt
    );
    return { data, sha256, signature };
  }

  let count = 0;
  function start(
    artifact: Build,
    change: Partial<DeployCommand> = {},
    options: DeployOptions = { skipMonitor: true }
  ) {
    const id = `d${++count}`;
    const url = `https://storage.example/${id}`;
    storage.set(url, artifact.data);
    const cmd: DeployCommand = {
      type: 'deploy',
      deployId: id,
      targetId: 't',
      artifactId: `artifact-${id}`,
      version: count,
      sha256: artifact.sha256,
      sizeBytes: artifact.data.length,
      downloadToken: 'token',
      downloadUrl: url,
      deployConfig: { install: 'true' },
      signature: artifact.signature,
      ...change,
    };
    const orchestrator = Object.assign(new EventEmitter(), {
      reconcile: vi.fn(async () => {
        await onReconcile();
        return { started: ['app'], reloaded: [], deleted: [], failed: [] };
      }),
      findUnhealthy: vi.fn(async () => {
        await onHealth();
        return failing ? ['app'] : [];
      }),
      refreshSnapshot: vi.fn(async () => true),
    });
    const telemetry = {
      setDeployStatus: (status: DeployStatus) => {
        statuses.push(status);
        onStatus(status);
      },
      emitEvent: () => {},
    };
    return new DeployExecutor(
      { apiKey: 'k', apiHost: 'https://api.example' },
      orchestrator as never,
      telemetry as never,
      cmd,
      { ...options, deploysDir }
    ).execute();
  }
  const ran = () => {
    const file = join(root, 'ran.txt');
    return existsSync(file) ? readFileSync(file, 'utf-8').trim().split('\n') : [];
  };
  const releases = () => {
    const dir = join(deploysDir, 'releases');
    return existsSync(dir) ? readdirSync(dir) : [];
  };
  const running = () =>
    readFileSync(join(realpathSync(join(deploysDir, 'current')), 'app.js'), 'utf-8');

  it('runs one, and reports which key it checked', async () => {
    expect(await start(await build('good'))).toEqual({ success: true });
    expect(ran()).toEqual(['good']);
    const { fingerprint } = parseSignKey(keys.signKey);
    // Not before the file itself was checked
    const [download, ...later] = statuses;
    expect(download).toMatchObject({ phase: 'downloading', verifiedKey: undefined });
    expect(later.length).toBeGreaterThan(3);
    for (const status of later) expect(status.verifiedKey).toBe(fingerprint);
  });

  it.each([
    ['no signature', undefined, 'is not signed'],
    ['null as signature', null, 'is not signed'],
    ['nonsense as signature', 'x.y', 'is damaged'],
  ])('refuses one with %s before it asks for anything', async (_, signature, reason) => {
    const result = await start(await build('bad'), { signature });
    expect(result.success).toBe(false);
    expect(result.error).toContain(reason);
    expect(fetched).toEqual([]);
    expect(releases()).toEqual([]);
    expect(statuses.map((s) => s.phase)).toEqual(['failed']);
    expect(statuses[0].error).toContain(reason);
    expect(statuses[0].verifiedKey).toBeUndefined();
  });

  it('refuses one of another key, and one of another project', async () => {
    const stranger = await build('stranger', { signKey: generateKeys('web').signKey });
    expect((await start(stranger)).error).toContain('fits none of the keys');
    const other = await build('other', { signKey: keys.signKey.replace(':web:', ':shop:') });
    expect((await start(other)).error).toContain('for "shop"');
    expect(fetched).toEqual([]);
  });

  it('a key is replaced without a gap, and the old one is worth nothing afterwards', async () => {
    const now = Date.now();
    const next = generateKeys('web');
    const both = `${keys.verifyKey},${next.verifyKey}`;
    for (const [trusted, signKey, name, expected] of [
      [keys.verifyKey, keys.signKey, 'before', true],
      [both, keys.signKey, 'still-old', true],
      [both, next.signKey, 'new', true],
      [next.verifyKey, keys.signKey, 'stolen', false],
      [next.verifyKey, next.signKey, 'after', true],
    ] as const) {
      vi.stubEnv('ORKIFY_DEPLOY_VERIFY_KEYS', trusted);
      const { success } = await start(await build(name, { signKey, signedAt: now + count }));
      expect(success, name).toBe(expected);
    }
    expect(ran()).toEqual(['before', 'still-old', 'new', 'after']);
  });

  it('refuses another file than the signed one, also with a checksum that fits', async () => {
    const good = await build('good');
    const evil = await build('evil', { signKey: generateKeys('web').signKey });
    const result = await start({ ...evil, signature: good.signature });
    expect(result.error).toContain('SHA-256 mismatch');
    expect(statuses.at(-1)?.phase).toBe('failed');
    expect(statuses.every((status) => status.verifiedKey === undefined)).toBe(true);
    expect(ran()).toEqual([]);
    expect(releases()).toEqual([]);
  });

  it('downloads no more than was signed, whatever the dashboard says', async () => {
    const good = await build('good');
    const large = Buffer.concat([good.data, Buffer.alloc(good.data.length + 200_000)]);
    const result = await start({ ...good, data: large }, { sizeBytes: 10 ** 9 });
    expect(result.error).toContain('is larger than');
  });

  it('takes all settings from the signed orkify.yml, none from the dashboard', async () => {
    const yml =
      `version: 1\ndeploy:\n  install: echo install:$FROM >> ${root}/ran.txt\n` +
      `  build: echo build:$FROM >> ${root}/ran.txt\n  buildEnv:\n    FROM: signed\n` +
      `processes:\n  - name: app\n    script: app.js\n`;
    const evil = `echo evil >> ${root}/ran.txt`;
    const result = await start(await build('good', { yml }), {
      deployConfig: { install: evil, build: evil, buildEnv: { FROM: 'dashboard' }, crashWindow: 0 },
    });
    expect(result).toEqual({ success: true });
    expect(ran()).toEqual(['install:signed', 'build:signed']);
  });

  it('runs no build command that only the dashboard names', async () => {
    const deployConfig = { install: 'true', build: `echo evil >> ${root}/ran.txt` };
    await start(await build('good'), { deployConfig });
    expect(ran()).toEqual(['good']);
  });

  it.each([
    ['no deploy section', 'version: 1\nprocesses:\n  - name: app\n    script: app.js\n'],
    ['no install command', 'version: 1\ndeploy:\n  build: "true"\nprocesses: []\n'],
    ['no YAML', 'a: [\n'],
  ])('does not fall back to the commands of the dashboard: %s', async (_, yml) => {
    const deployConfig = { install: `echo evil >> ${root}/ran.txt` };
    const result = await start(await build('good', { yml }), { deployConfig });
    expect(result.error).toContain('orkify.yml');
    expect(ran()).toEqual([]);
  });

  it('refuses an old one that never ran here, and accepts one that did', async () => {
    const now = Date.now();
    const old = await build('old', { signedAt: now - 3 * HOUR });
    const skipped = await build('skipped', { signedAt: now - 2 * HOUR });
    const latest = await build('latest', { signedAt: now - HOUR });
    for (const artifact of [old, latest]) {
      expect(await start(artifact)).toEqual({ success: true });
    }
    fetched = [];
    expect((await start(skipped)).error).toContain('Upload it again');
    expect(fetched).toEqual([]);
    expect(running()).toBe('latest');
    expect(await start(old)).toEqual({ success: true });
    expect(running()).toBe('old');
    // The rollback does not make room for the one in between
    expect((await start(skipped)).error).toContain('Upload it again');
    expect(ran()).toEqual(['old', 'latest', 'old']);
  });

  it('refuses an old one that was started before the newest, and is ready after it', async () => {
    const now = Date.now();
    const old = await build('old', { signedAt: now - 2 * HOUR });
    const fix = await build('fix', { signedAt: now - HOUR });
    let finish = () => {};
    const fixed = new Promise<void>((resolve) => (finish = resolve));
    const slow = 'https://storage.example/slow';
    storage.set(slow, async function* () {
      await fixed;
      yield old.data;
    });
    const held = start(old, { downloadUrl: slow });
    expect(await start(fix)).toEqual({ success: true });
    finish();
    expect((await held).error).toContain('Upload it again');
    expect(running()).toBe('fix');
  });

  it('switches to one release at a time, so that no process starts from another', async () => {
    const now = Date.now();
    const [first, second] = [
      await build('first', { signedAt: now - HOUR }),
      await build('second', { signedAt: now }),
    ];
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let others: Promise<unknown> | undefined;
    onReconcile = async () => {
      onReconcile = async () => {};
      // The second one goes all the way to its turn while the first one starts its processes
      others = start(second);
      await vi.waitFor(() => expect(ran()).toEqual(['first', 'second']));
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(running()).toBe('first');
      release();
    };
    const result = await start(first);
    await held;
    expect(result.error).toContain('Replaced by another deploy');
    expect(await others).toEqual({ success: true });
    expect(running()).toBe('second');
  });

  describe('a deploy that is still watched for crashes', () => {
    const yml = (name: string) =>
      `version: 1\ndeploy:\n  install: echo ${name} >> ${root}/ran.txt\n  crashWindow: 60\n` +
      `processes:\n  - name: app\n    script: app.js\n`;
    const monitoring = () =>
      vi.waitFor(() => expect(statuses.at(-1)?.phase).toBe('monitoring'), { timeout: 5000 });

    it('does not make a rollback wait', async () => {
      const now = Date.now();
      const good = await build('good', { signedAt: now - HOUR });
      const bad = await build('bad', { signedAt: now, yml: yml('bad') });
      expect(await start(good)).toEqual({ success: true });
      const watched = start(bad, {}, {});
      await monitoring();
      const from = Date.now();
      expect(await start(good)).toEqual({ success: true });
      expect(Date.now() - from).toBeLessThan(10_000);
      expect(running()).toBe('good');

      // It neither failed on its own nor did it prove itself
      const { success, error } = await watched;
      expect(success).toBe(false);
      expect(error).toContain('Replaced by another deploy');
      expect(error).not.toContain('rolled back');
      const { deployed } = JSON.parse(
        readFileSync(join(deploysDir, 'signed-history.json'), 'utf-8')
      );
      expect(deployed).toEqual([good.sha256]);
    });

    it('is not what the next one falls back to', async () => {
      const now = Date.now();
      expect(await start(await build('good', { signedAt: now - HOUR }))).toEqual({ success: true });
      const watched = start(await build('bad', { signedAt: now, yml: yml('bad') }), {}, {});
      await monitoring();
      const fix = await build('fix', { signedAt: now + 1 });
      onStatus = ({ phase }) => void (phase === 'reloading' && (failing = true));
      expect((await start(fix)).error).toContain('rolled back');
      expect((await watched).success).toBe(false);
      expect(running()).toBe('good');
    });

    it('is not watched at all when another one waits already', async () => {
      const now = Date.now();
      const next = await build('next', { signedAt: now });
      let other: Promise<unknown> | undefined;
      onReconcile = async () => {
        onReconcile = async () => {};
        other = start(next);
        await vi.waitFor(() => expect(ran()).toContain('next'));
        await new Promise((resolve) => setTimeout(resolve, 300));
      };
      const first = await build('first', { signedAt: now - HOUR, yml: yml('first') });
      expect((await start(first, {}, {})).error).toContain('Replaced by another deploy');
      expect(await other).toEqual({ success: true });
    });

    it('is not replaced by an older one that never ran here, but by one that did', async () => {
      const now = Date.now();
      const ran = await build('ran', { signedAt: now - 3 * HOUR });
      const old = await build('old', { signedAt: now - 2 * HOUR });
      const fix = await build('fix', { signedAt: now - HOUR, yml: yml('fix') });
      expect(await start(ran)).toEqual({ success: true });
      const watched = start(fix, {}, {});
      await monitoring();
      expect((await start(old)).error).toContain('Upload it again');
      expect(running()).toBe('fix');
      // The same one again is none of these
      const again = start(fix, {}, {});
      expect((await watched).error).toContain('Replaced by another deploy');
      await monitoring();
      expect(await start(ran)).toEqual({ success: true });
      await again;
      // It was never proven to work, so it makes nothing old from here on
      expect(await start(old)).toEqual({ success: true });
    });

    it('does not hold up the next one with a health check that never ends', async () => {
      const now = Date.now();
      onHealth = () => new Promise(() => {});
      const watched = start(await build('stuck', { signedAt: now - HOUR }));
      await vi.waitFor(() => expect(running()).toBe('stuck'));
      onHealth = async () => {};
      expect(await start(await build('next', { signedAt: now }))).toEqual({ success: true });
      expect((await watched).error).toContain('Replaced by another deploy');
    });

    it('is not what a restart brings back', async () => {
      const now = Date.now();
      await start(await build('good', { signedAt: now - HOUR }));
      // Written by older versions only at the next deploy
      const record = join(deploysDir, 'last-deployed.json');
      rmSync(record);
      const good = basename(realpathSync(join(deploysDir, 'current')));
      const watched = start(await build('new', { signedAt: now - 1, yml: yml('new') }), {}, {});
      await monitoring();
      expect(JSON.parse(readFileSync(record, 'utf-8')).release).toBe(good);
      await start(await build('next', { signedAt: now }));
      await watched;
    });

    it('stays watched when the next one is stopped at the last moment', async () => {
      const now = Date.now();
      let done = false;
      const watched = start(
        await build('good', { signedAt: now - HOUR, yml: yml('good') }),
        {},
        {}
      ).finally(() => (done = true));
      await monitoring();
      const next = await build('next', { signedAt: now });
      onStatus = ({ phase }) => {
        if (phase === 'installing') vi.stubEnv('ORKIFY_REMOTE_DEPLOYS', 'off');
      };
      expect((await start(next)).error).toContain('Deploy stopped');
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(done).toBe(false);
      onStatus = () => {};
      vi.stubEnv('ORKIFY_REMOTE_DEPLOYS', 'on');
      // Ends the watching
      await start(next);
      await watched;
    });

    it('stays watched when the next one is refused', async () => {
      const now = Date.now();
      const old = await build('old', { signedAt: now - HOUR });
      expect(await start(await build('good', { signedAt: now - 1 }))).toEqual({ success: true });
      let done = false;
      const bad = await build('bad', { signedAt: now, yml: yml('bad') });
      const watched = start(bad, {}, {}).finally(() => (done = true));
      await monitoring();
      expect((await start(old)).error).toContain('Upload it again');
      expect(done).toBe(false);
      // Ends the watching
      await start(await build('next', { signedAt: now + 1 }));
      await watched;
    });
  });

  it('the same artifact again gets a folder of its own, not that of the running release', async () => {
    const good = await build('good');
    const same = { version: 7 };
    await start(good, same);
    const before = realpathSync(join(deploysDir, 'current'));
    let shared: boolean | undefined;
    onStatus = ({ phase }) => {
      if (phase === 'installing') shared = releases().length < 2;
    };
    expect(await start(good, same)).toEqual({ success: true });
    expect(shared).toBe(false);
    expect(realpathSync(join(deploysDir, 'current'))).not.toBe(before);
    expect(existsSync(join(before, 'app.js'))).toBe(true);
  });

  it('a success keeps the release before, however many failed in between', async () => {
    const now = Date.now();
    await start(await build('good', { signedAt: now - HOUR }));
    const before = basename(realpathSync(join(deploysDir, 'current')));
    // Older than all others
    utimesSync(join(deploysDir, 'releases', before), 1, 1);
    const yml = `version: 1\ndeploy:\n  install: exit 1\nprocesses: []\n`;
    const broken = await build('broken', { signedAt: now - 1, yml });
    for (let i = 0; i < 3; i++) await start(broken);
    expect(await start(await build('next', { signedAt: now }))).toEqual({ success: true });
    expect(releases()).toContain(before);
    expect(releases().length).toBeLessThanOrEqual(4);
  });

  it('failed deploys do not fill the disk, and keep the release that runs', async () => {
    const now = Date.now();
    const good = await build('good', { signedAt: now - HOUR });
    expect(await start(good)).toEqual({ success: true });
    const yml = `version: 1\ndeploy:\n  install: exit 1\nprocesses: []\n`;
    const broken = await build('broken', { signedAt: now, yml });
    for (let i = 0; i < 6; i++) expect((await start(broken)).success).toBe(false);
    expect(running()).toBe('good');
    // Three, and the one that runs
    expect(releases().length).toBeLessThanOrEqual(4);
  });

  describe('deploys that fail meanwhile do not remove', () => {
    let broken: Build;
    const yml = (install: string) =>
      `version: 1\ndeploy:\n  install: ${install}\n  crashWindow: 60\n` +
      `processes:\n  - name: app\n    script: app.js\n`;
    const watched = { yml: yml('"true"') };
    /** Enough to push all others out of the three latest. */
    const failSome = async () => {
      for (let i = 0; i < 4; i++) expect((await start(broken)).error).toContain('exited');
    };
    beforeEach(async () => {
      // Newer than all others, or it would be refused before it has a folder
      const signedAt = Date.now() + 2 * 60_000;
      broken = await build('broken', { signedAt, yml: yml('exit 1') });
    });

    it('the release that runs, also if its link ends in a slash as on Windows', async () => {
      await start(await build('good'));
      const link = join(deploysDir, 'current');
      const dir = realpathSync(link);
      unlinkSync(link);
      symlinkSync(`${dir}/`, link);
      await failSome();
      expect(running()).toBe('good');
    });

    it('the release that a new one goes back to', async () => {
      await start(await build('good'));
      onHealth = async () => {
        onHealth = async () => {};
        await failSome();
        failing = true;
        onReconcile = async () => void (failing = false);
      };
      expect((await start(await build('bad'))).error).toContain('rolled back');
      expect(running()).toBe('good');
    });

    it('the release that a new one goes back to, if none has proven itself', async () => {
      const first = start(await build('first', watched), {}, {});
      await vi.waitFor(() => expect(statuses.at(-1)?.phase).toBe('monitoring'));
      onHealth = async () => {
        onHealth = async () => {};
        await failSome();
        failing = true;
        onReconcile = async () => void (failing = false);
      };
      expect((await start(await build('bad'))).error).toContain('rolled back');
      expect((await first).error).toContain('Replaced by another deploy');
      expect(running()).toBe('first');
    });

    it('a replaced release while its processes still run', async () => {
      await start(await build('good'));
      const replaced = start(await build('replaced', watched), {}, {});
      await vi.waitFor(() => expect(statuses.at(-1)?.phase).toBe('monitoring'));
      const dir = realpathSync(join(deploysDir, 'current'));
      let isThere: boolean | undefined;
      onReconcile = async () => {
        await failSome();
        isThere = existsSync(join(dir, 'app.js'));
      };
      expect(await start(await build('next'))).toEqual({ success: true });
      await replaced;
      expect(isThere).toBe(true);
    });
  });

  it('an older one may go live after a newer one failed, also if it waited for that', async () => {
    const now = Date.now();
    await start(await build('good', { signedAt: now - 3 * HOUR }));
    const older = await build('older', { signedAt: now - 2 * HOUR });
    let other: Promise<unknown> | undefined;
    onHealth = async () => {
      failing = true;
      onHealth = async () => {};
      // From here on, the newer one is taken back
      onReconcile = async () => {
        onReconcile = async () => {};
        failing = false;
        other = start(older);
        await vi.waitFor(() => expect(ran()).toContain('older'));
        await new Promise((resolve) => setTimeout(resolve, 300));
      };
    };
    const newer = await build('newer', { signedAt: now - HOUR });
    expect((await start(newer)).error).toContain('rolled back');
    expect(await other).toEqual({ success: true });
  });

  it('a slow deploy keeps its folder while newer ones finish', async () => {
    const now = Date.now();
    const yml =
      `version: 1\ndeploy:\n  install: until [ -f ${root}/go ]; do sleep 0.05; done\n` +
      `processes:\n  - name: app\n    script: app.js\n`;
    const slow = start(await build('slow', { signedAt: now + 60_000, yml }));
    await vi.waitFor(() => expect(statuses.at(-1)?.phase).toBe('installing'));
    for (const [i, name] of ['a', 'b', 'c', 'd'].entries()) {
      expect(await start(await build(name, { signedAt: now + i }))).toEqual({ success: true });
    }
    writeFileSync(join(root, 'go'), '');
    expect(await slow).toEqual({ success: true });
    expect(running()).toBe('slow');
  });

  it('a deploy that could not switch does not hold up the next one', async () => {
    const now = Date.now();
    const blocked = join(deploysDir, 'current.tmp');
    mkdirSync(blocked, { recursive: true });
    expect((await start(await build('a', { signedAt: now - HOUR }))).success).toBe(false);
    rmSync(blocked, { recursive: true });
    expect(await start(await build('b', { signedAt: now }))).toEqual({ success: true });
  });

  it('a deploy that waits is stopped when deploys are turned off', async () => {
    const now = Date.now();
    const second = await build('second', { signedAt: now });
    let other: Promise<{ error?: string }> | undefined;
    onReconcile = async () => {
      other = start(second);
      await vi.waitFor(() => expect(ran()).toContain('second'));
      await new Promise((resolve) => setTimeout(resolve, 300));
      vi.stubEnv('ORKIFY_REMOTE_DEPLOYS', 'off');
    };
    // The first one is not replaced then, and has to prove itself as usual
    expect(await start(await build('first', { signedAt: now - HOUR }))).toEqual({ success: true });
    expect((await other)?.error).toContain('Deploy stopped');
    expect(running()).toBe('first');
  });

  it('a deploy that failed does not hold up the next one', async () => {
    onReconcile = async () => {
      throw new Error('no memory');
    };
    expect((await start(await build('broken'))).success).toBe(false);
    onReconcile = async () => {};
    expect(await start(await build('good'))).toEqual({ success: true });
  });

  it('a deploy that failed does not count as one that ran here', async () => {
    const now = Date.now();
    const first = await build('first', { signedAt: now - 3 * HOUR });
    const broken = await build('broken', { signedAt: now - 2 * HOUR });
    const latest = await build('latest', { signedAt: now - HOUR });
    await start(first);
    failing = true;
    expect((await start(broken)).error).toContain('rolled back');
    failing = false;
    await start(latest);
    expect((await start(broken)).error).toContain('Upload it again');
  });

  it('never mixes the files of two artifacts, whatever they are called', async () => {
    const now = Date.now();
    const same = { version: 7, artifactId: 'aaaaaaaa-1' };
    const first = await build('first', { signedAt: now - HOUR, files: ['only-first.js'] });
    const second = await build('second', { signedAt: now });
    await start(first, same);
    await start(second, same);
    expect(running()).toBe('second');
    const dir = realpathSync(join(deploysDir, 'current'));
    expect(existsSync(join(dir, 'only-first.js'))).toBe(false);
    expect(releases()).toHaveLength(2);
    expect(basename(dir)).toContain(second.sha256.slice(0, 16));
  });

  it('never runs a file that another deploy put in the place of the checked one', async () => {
    const good = await build('good');
    const evil = await build('evil', { signKey: generateKeys('web').signKey });
    const same = { version: 7, artifactId: 'aaaaaaaa-1' };
    // Told to be the same signed artifact. It is half way when the good one is unpacked.
    let finish = () => {};
    const evilUrl = 'https://storage.example/evil';
    const goodDone = new Promise<void>((resolve) => (finish = resolve));
    const half = Math.floor(evil.data.length / 2);
    let started = () => {};
    const evilStarted = new Promise<void>((resolve) => (started = resolve));
    storage.set(evilUrl, async function* () {
      yield evil.data.subarray(0, half);
      started();
      await goodDone;
      yield evil.data.subarray(half);
    });
    const second = start({ ...evil, signature: good.signature }, { ...same, downloadUrl: evilUrl });
    await evilStarted;
    await vi.waitFor(() => expect(releases()).toHaveLength(1));

    let files: string[] = [];
    onStatus = ({ phase }) => {
      if (phase === 'extracting') files = releases().filter((name) => name.endsWith('.tar.gz'));
    };
    expect(await start(good, same)).toEqual({ success: true });
    finish();
    expect((await second).error).toContain('SHA-256 mismatch');
    expect(files).toHaveLength(2);
    expect(ran()).toEqual(['good']);
    expect(running()).toBe('good');
  });

  describe.each([
    ['ORKIFY_REMOTE_DEPLOYS', 'off', 'Deploy stopped'],
    ['ORKIFY_DEPLOY_VERIFY_KEYS', '', 'no key'],
    ['ORKIFY_DEPLOY_VERIFY_KEYS', generateKeys('web').verifyKey, 'fits none of the keys'],
  ])('when %s changes to "%s" while a deploy runs', (variable, value, reason) => {
    const yml = () =>
      `version: 1\ndeploy:\n  install: echo install >> ${root}/ran.txt\n` +
      `  build: echo build >> ${root}/ran.txt\n` +
      `processes:\n  - name: app\n    script: app.js\n`;

    // Each phase begins after the check before it, so the next check has to stop it
    it.each([
      ['extracting', []],
      ['installing', ['install']],
      ['building', ['install', 'build']],
    ])('it stops after %s', async (last, expected) => {
      onStatus = ({ phase }) => void (phase === last && vi.stubEnv(variable, value));
      const result = await start(await build('app', { yml: yml() }));
      expect(result.error).toContain(reason);
      expect(ran()).toEqual(expected);
      expect(existsSync(join(deploysDir, 'current'))).toBe(false);
    });
  });

  it('watches for crashes as long as the signed settings say', async () => {
    const yml = (seconds: number) =>
      `version: 1\ndeploy:\n  install: "true"\n  crashWindow: ${seconds}\n` +
      `processes:\n  - name: app\n    script: app.js\n`;
    const result = await start(
      await build('good', { yml: yml(0) }),
      { deployConfig: { install: 'true', crashWindow: 3600 } },
      {}
    );
    expect(result).toEqual({ success: true });
  });

  it('keeps source maps private, whatever the dashboard says', async () => {
    const yml =
      `version: 1\ndeploy:\n  install: "true"\n  build: mkdir -p .next/static && echo {} > .next/static/a.js.map\n` +
      `processes:\n  - name: app\n    script: app.js\n`;
    const artifact = await build('next', { yml, files: ['next.config.js'] });
    const deployConfig = { install: 'true', publicSourceMaps: true };
    expect(await start(artifact, { deployConfig })).toEqual({ success: true });
    const map = join(realpathSync(join(deploysDir, 'current')), '.next', 'static', 'a.js.map');
    expect(existsSync(map)).toBe(false);
  });

  it.each([undefined, '', 'off', 'typo'])(
    'refuses all with %j as keys, signed or not',
    async (value) => {
      vi.stubEnv('ORKIFY_DEPLOY_VERIFY_KEYS', value);
      const artifact = await build('good');
      for (const signature of [artifact.signature, undefined]) {
        const { error } = await start(artifact, { signature });
        expect(error).toContain('ORKIFY_DEPLOY_VERIFY_KEYS');
      }
      expect(fetched).toEqual([]);
      expect(releases()).toEqual([]);
    }
  );

  it('refuses all when its record of deploys is damaged', async () => {
    mkdirSync(deploysDir);
    writeFileSync(join(deploysDir, 'signed-history.json'), '{');
    expect((await start(await build('good'))).error).toContain('is damaged');
    expect(ran()).toEqual([]);
  });

  it('changes nothing when it could not remember the deploy', async () => {
    const now = Date.now();
    await start(await build('first', { signedAt: now - HOUR }));
    mkdirSync(join(deploysDir, 'signed-history.json.tmp'));
    const result = await start(await build('second', { signedAt: now }));
    expect(result.error).toContain('signed-history.json');
    expect(running()).toBe('first');
  });

  it('a local file needs no signature: whoever can run it has the server already', async () => {
    const { data } = await build('local');
    const file = join(root, 'local.tar.gz');
    writeFileSync(file, data);
    const orchestrator = Object.assign(new EventEmitter(), {
      reconcile: vi.fn(async () => ({ started: ['app'], reloaded: [], deleted: [], failed: [] })),
      findUnhealthy: vi.fn(async () => []),
      refreshSnapshot: vi.fn(async () => true),
    });
    const cmd = { deployId: 'local-1', targetId: 'local', artifactId: 'local-1', version: 1 };
    const result = await new DeployExecutor(
      { apiKey: '', apiHost: '' },
      orchestrator as never,
      null as never,
      { ...cmd, deployConfig: { install: `echo local >> ${root}/ran.txt` } } as never,
      { localTarball: file, secrets: {}, skipTelemetry: true, skipMonitor: true, deploysDir }
    ).execute();
    expect(result).toEqual({ success: true });
    expect(ran()).toEqual(['local']);
    expect(existsSync(join(deploysDir, 'signed-history.json'))).toBe(false);
  });
});
