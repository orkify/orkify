import {
  existsSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { DEPLOY_META_FILE, LAST_DEPLOYED_FILE } from '../constants.js';
import { PRIVATE_FILE_MODE } from '../private-files.js';
import { getOrkifyConfig } from './config.js';

export interface DeployMeta {
  version: number;
  artifactId: string;
  nextDeploymentId?: string;
  /** False until the deploy succeeded. Missing in releases of CLI 1.2.2 and older. */
  deployed?: boolean;
  /** Whether the release was started with secrets. Names and values are not stored. */
  hasSecrets?: boolean;
}

export interface Release {
  dir: string;
  meta: DeployMeta;
}

function readJson<T>(file: string): null | T {
  try {
    return JSON.parse(readFileSync(file, 'utf-8')) as T;
  } catch {
    return null;
  }
}

function writeJson(file: string, data: unknown): void {
  // Names the release and its artifact, like the snapshot: for the owner only
  writeFileSync(`${file}.tmp`, JSON.stringify(data), {
    encoding: 'utf-8',
    mode: PRIVATE_FILE_MODE,
  });
  renameSync(`${file}.tmp`, file);
}

export function readDeployMeta(releaseDir: string): DeployMeta | null {
  return readJson<DeployMeta>(join(releaseDir, DEPLOY_META_FILE));
}

export function writeDeployMeta(releaseDir: string, meta: DeployMeta): void {
  writeJson(join(releaseDir, DEPLOY_META_FILE), meta);
}

/** Remember which release `orkify restore` has to bring back. */
export function recordLastDeployed(deploysDir: string, releaseDir: string): void {
  const meta = readDeployMeta(releaseDir);
  if (!meta || meta.deployed === false) return;
  const { version, artifactId } = meta;
  writeJson(join(deploysDir, LAST_DEPLOYED_FILE), {
    release: basename(releaseDir),
    version,
    artifactId,
  });
}

/**
 * The release that was deployed last with success, and its artifact ID. Usually
 * `current`. It differs when the daemon died in the middle of a deploy: then
 * `current` can already point to the new release. `release` is null when its
 * files are missing or incomplete.
 */
export function findLastDeployed(deploysDir: string): {
  artifactId?: string;
  release: null | Release;
} {
  let currentDir = '';
  try {
    currentDir = realpathSync(join(deploysDir, 'current'));
  } catch {
    // Never deployed, or the release is gone
  }
  const current = currentDir ? readDeployMeta(currentDir) : null;
  if (current && current.deployed !== false) {
    return { artifactId: current.artifactId, release: usable(currentDir, current) };
  }

  const last = readJson<{ artifactId: string; release: string }>(
    join(deploysDir, LAST_DEPLOYED_FILE)
  );
  if (!last) return { release: null };
  const dir = join(deploysDir, 'releases', basename(last.release));
  return { artifactId: last.artifactId, release: usable(dir, readDeployMeta(dir)) };
}

function usable(dir: string, meta: DeployMeta | null): null | Release {
  const processes = getOrkifyConfig(dir)?.processes;
  if (!meta || !processes?.length) return null;
  return processes.every((p) => existsSync(join(dir, p.script))) ? { dir, meta } : null;
}

export function isCurrentRelease(deploysDir: string, releaseDir: string): boolean {
  try {
    return realpathSync(join(deploysDir, 'current')) === realpathSync(releaseDir);
  } catch {
    return false;
  }
}

export function readCurrentLink(linkPath: string): null | string {
  try {
    // Windows adds a backslash to the end, and the path is compared with others
    return resolve(readlinkSync(linkPath));
  } catch {
    return null; // Missing, or not a symlink
  }
}

export function swapSymlink(linkPath: string, targetPath: string): void {
  if (process.platform === 'win32') {
    if (existsSync(linkPath)) rmSync(linkPath, { recursive: true });
    symlinkSync(targetPath, linkPath, 'junction');
  } else {
    const tmpLink = linkPath + '.tmp';
    if (existsSync(tmpLink)) unlinkSync(tmpLink);
    symlinkSync(targetPath, tmpLink);
    renameSync(tmpLink, linkPath);
  }
}

/** Environment a release runs with, on deploy, on rollback and on restore. */
export function releaseEnv(
  releaseDir: string,
  secrets: Record<string, string>
): Record<string, string> {
  // Default NODE_ENV=production for runtime processes.
  // Users can override this via secrets/env vars on the dashboard.
  const env: Record<string, string> = { NODE_ENV: 'production', ...secrets };

  // Pass NEXT_DEPLOYMENT_ID to runtime for version skew protection
  const deploymentId = readDeployMeta(releaseDir)?.nextDeploymentId;
  if (deploymentId && !env.NEXT_DEPLOYMENT_ID) env.NEXT_DEPLOYMENT_ID = deploymentId;
  return env;
}
