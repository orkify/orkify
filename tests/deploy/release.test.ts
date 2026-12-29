import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type DeployMeta,
  findLastDeployed,
  recordLastDeployed,
  releaseEnv,
  swapSymlink,
  writeDeployMeta,
} from '../../src/deploy/release.js';

describe('last deployed release', () => {
  let deploysDir: string;

  beforeEach(() => {
    deploysDir = mkdtempSync(join(tmpdir(), 'orkify-release-'));
  });
  afterEach(() => rmSync(deploysDir, { recursive: true, force: true }));

  function addRelease(version: number, meta: Partial<DeployMeta> = {}): string {
    const dir = join(deploysDir, 'releases', `${version}-artifact`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'app.js'), '');
    writeFileSync(join(dir, 'orkify.yml'), 'processes:\n  - name: app\n    script: app.js\n');
    writeDeployMeta(dir, { version, artifactId: `artifact-${version}`, ...meta });
    return dir;
  }
  const setCurrent = (dir: string) => swapSymlink(join(deploysDir, 'current'), dir);

  it('is nothing on a host without deploys', () => {
    expect(findLastDeployed(deploysDir)).toEqual({ release: null });
  });

  it('is the current release, also one of an older CLI', () => {
    setCurrent(addRelease(1));
    expect(findLastDeployed(deploysDir).release?.meta.version).toBe(1);
    setCurrent(addRelease(2, { deployed: true }));
    expect(findLastDeployed(deploysDir).release?.meta.version).toBe(2);
  });

  it('is the previous release while the current one has not succeeded', () => {
    const previous = addRelease(1);
    recordLastDeployed(deploysDir, previous);
    setCurrent(addRelease(2, { deployed: false }));
    expect(findLastDeployed(deploysDir)).toMatchObject({
      artifactId: 'artifact-1',
      release: { dir: previous },
    });
  });

  it.skipIf(process.platform === 'win32')('is recorded in a file for the owner only', () => {
    const previous = process.umask(0o022);
    try {
      const dir = addRelease(1);
      recordLastDeployed(deploysDir, dir);
      for (const file of [
        join(deploysDir, 'last-deployed.json'),
        join(dir, 'orkify-deploy-meta.json'),
      ]) {
        expect(statSync(file).mode & 0o777).toBe(0o600);
      }
    } finally {
      process.umask(previous);
    }
  });

  it('does not record a release that has not succeeded', () => {
    const dir = addRelease(1, { deployed: false });
    recordLastDeployed(deploysDir, dir);
    setCurrent(dir);
    expect(findLastDeployed(deploysDir)).toEqual({ release: null });
  });

  it('keeps the artifact ID when files of the release are missing', () => {
    const dir = addRelease(1, { deployed: true });
    recordLastDeployed(deploysDir, dir);
    setCurrent(dir);
    rmSync(join(dir, 'app.js'));
    expect(findLastDeployed(deploysDir)).toEqual({ artifactId: 'artifact-1', release: null });
    rmSync(dir, { recursive: true });
    expect(findLastDeployed(deploysDir)).toEqual({ artifactId: 'artifact-1', release: null });
  });

  it('runs with NODE_ENV, its secrets and its deployment ID', () => {
    const dir = addRelease(1, { nextDeploymentId: 'v1-x' });
    expect(releaseEnv(dir, { A: '1' })).toEqual({
      NODE_ENV: 'production',
      A: '1',
      NEXT_DEPLOYMENT_ID: 'v1-x',
    });
    expect(releaseEnv(dir, { NODE_ENV: 'staging', NEXT_DEPLOYMENT_ID: 'own' })).toEqual({
      NODE_ENV: 'staging',
      NEXT_DEPLOYMENT_ID: 'own',
    });
  });
});
