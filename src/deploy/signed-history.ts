import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SignedArtifact } from './signing.js';
import { PRIVATE_FILE_MODE } from '../private-files.js';

/**
 * Which artifacts ran on this server. An old one keeps its valid signature, so without
 * this the dashboard could bring back any that was ever signed, also one with a security
 * hole. Those that ran here before may come back: that is a rollback.
 */
const HISTORY_FILE = 'signed-history.json';
const MAX_ENTRIES = 500;
/**
 * How far the clock of the machine that signs may be ahead. As long as it is, uploads of
 * machines with the right time count as old.
 */
const MAX_AHEAD = 5 * 60_000;

interface History {
  /** The newest signed artifact that was deployed with success. */
  newest: number;
  /** Checksums, the latest deploy last. */
  deployed: string[];
}

function read(deploysDir: string): History {
  let text: string;
  try {
    text = readFileSync(join(deploysDir, HISTORY_FILE), 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { newest: 0, deployed: [] };
    throw err;
  }
  try {
    const { newest, deployed } = JSON.parse(text) as History;
    if (Number.isFinite(newest) && Array.isArray(deployed)) return { newest, deployed };
  } catch {
    // Damaged
  }
  throw new Error(
    `${join(deploysDir, HISTORY_FILE)} is damaged. Remove it to accept any signed artifact once`
  );
}

function write(deploysDir: string, history: History): void {
  const file = join(deploysDir, HISTORY_FILE);
  // With `flush`, a power loss does not leave an empty file, which would refuse all deploys
  const options = { mode: PRIVATE_FILE_MODE, flush: true };
  writeFileSync(`${file}.tmp`, JSON.stringify(history), options);
  renameSync(`${file}.tmp`, file);
}

const time = (ms: number) => {
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? 'an impossible time' : date.toISOString();
};

/** Throws if the artifact is an old one that never ran here. `atLeast`: for one that is not recorded yet. */
export function refuseOldArtifact(
  deploysDir: string,
  { sha256, signedAt }: Pick<SignedArtifact, 'sha256' | 'signedAt'>,
  atLeast = 0,
  now = Date.now()
): void {
  if (signedAt > now + MAX_AHEAD) {
    throw new Error(
      `Refused: the artifact was signed in the future, at ${time(signedAt)}. Check the clocks of this server and of the machine that signed it`
    );
  }
  const history = read(deploysDir);
  const { deployed } = history;
  const newest = Math.max(atLeast, history.newest);
  if (signedAt > newest || deployed.includes(sha256)) return;
  throw new Error(
    `Refused: the artifact was signed at ${time(signedAt)}, the newest one that ran on this server at ${time(newest)}. ` +
      'An older one is only accepted if it ran here before. Upload it again to deploy it'
  );
}

/** Throws if a deploy could not be recorded. Better before than after it is live. */
export function touchHistory(deploysDir: string): void {
  write(deploysDir, read(deploysDir));
}

/** After a success. */
export function recordDeploy(
  deploysDir: string,
  { sha256, signedAt }: Pick<SignedArtifact, 'sha256' | 'signedAt'>
): void {
  const { newest, deployed } = read(deploysDir);
  write(deploysDir, {
    newest: Math.max(newest, signedAt),
    deployed: [...deployed.filter((sha) => sha !== sha256), sha256].slice(-MAX_ENTRIES),
  });
}
