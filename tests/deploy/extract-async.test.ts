import type * as ChildProcess from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Stands in for `tar`: writes a file into the release, then does what the test wants. */
const { tar, limits } = vi.hoisted(() => ({
  tar: { script: '', pid: undefined as number | undefined },
  limits: { extract: 0 },
}));
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof ChildProcess>();
  const stub = (args: string[]) => ['-e', `${WRITE_PART}${tar.script}`, '--', ...args];
  const WRITE_PART =
    'require("fs").writeFileSync(require("path").join(process.argv.at(-1), "part"), "x");';
  return {
    ...real,
    spawn: (cmd: string, args: string[], options: ChildProcess.SpawnOptions) => {
      if (cmd !== 'tar') return real.spawn(cmd, args, options);
      const child = real.spawn(process.execPath, stub(args), options);
      tar.pid = child.pid;
      return child;
    },
    execFileSync: (cmd: string, args: string[], options: object) =>
      cmd === 'tar'
        ? real.execFileSync(process.execPath, stub(args), options)
        : real.execFileSync(cmd, args, options),
  };
});
vi.mock('../../src/constants.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  get DEPLOY_EXTRACT_TIMEOUT() {
    return limits.extract;
  },
}));

const { DeployExecutor } = await import('../../src/deploy/DeployExecutor.js');

describe('extracting', () => {
  let root: string;
  let deploysDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'orkify-extract-'));
    deploysDir = join(root, 'deploys');
    writeFileSync(join(root, 'a.tar.gz'), '');
    tar.pid = undefined;
    limits.extract = 60_000;
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  const deploy = () =>
    new DeployExecutor(
      null as never,
      null as never,
      null as never,
      {
        type: 'deploy',
        deployId: 'd',
        targetId: 't',
        artifactId: 'a',
        version: 1,
        sha256: '',
        sizeBytes: 0,
        downloadToken: '',
        downloadUrl: '',
        deployConfig: { install: 'exit 3' }, // ends the deploy after the extraction
      },
      { localTarball: join(root, 'a.tar.gz'), secrets: {}, skipTelemetry: true, deploysDir }
    ).execute();
  const releases = () => readdirSync(join(deploysDir, 'releases'));

  it('does not block the daemon', async () => {
    tar.script = 'setTimeout(() => {}, 1000);';
    let ticks = 0;
    const timer = setInterval(() => ticks++, 20);
    const result = await deploy();
    clearInterval(timer);
    expect(result.error).toContain('exited with code 3'); // extracted, went on to the install
    // 50 without any load. A blocked event loop has a handful, before and after.
    expect(ticks).toBeGreaterThan(20);
  });

  it('fails the deploy and cleans up when it takes too long', async () => {
    limits.extract = 700;
    tar.script = 'setTimeout(() => {}, 8000);';
    const started = Date.now();
    const result = await deploy();
    expect(result).toEqual({
      success: false,
      error: 'Could not extract the artifact: not complete after 0.7 s',
    });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(releases()).toEqual([]);
    expect(() => process.kill(tar.pid as number, 0)).toThrow(); // stopped, not abandoned
  });

  it('fails the deploy with the reason and cleans up when tar fails', async () => {
    tar.script = 'console.error("tar: \\x1b[2Junexpected end of file"); process.exit(2);';
    expect(await deploy()).toEqual({
      success: false,
      error: 'Could not extract the artifact: tar: \\x1b[2Junexpected end of file',
    });
    expect(releases()).toEqual([]);
  });

  it('keeps a release that was there before', async () => {
    // Deploying an artifact again extracts it over its release, which can be the running one
    const release = join(deploysDir, 'releases', 'local-1');
    mkdirSync(release, { recursive: true });
    writeFileSync(join(release, 'running.js'), '');
    tar.script = 'process.exit(2);';
    expect((await deploy()).success).toBe(false);
    expect(existsSync(join(release, 'running.js'))).toBe(true);
  });
});
