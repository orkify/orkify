import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { ORKIFY_HOME } from '../constants.js';
import { PRIVATE_FILE_MODE } from '../private-files.js';
import { parseVerifyKeys, type VerifyKey } from './signing.js';

/**
 * ORKIFY_DEPLOY_VERIFY_KEYS: this server runs only artifacts from the dashboard that are
 * signed with one of these keys. Without a key it runs none, and nothing turns that off:
 * otherwise, whoever can remove a file or a variable could let everything in.
 * Kept in a file as well, because any command can start the next daemon, also from a shell
 * that does not have the setting.
 */
const KEYS_FILE = join(ORKIFY_HOME, 'deploy-verify-keys');

const given = () => (process.env.ORKIFY_DEPLOY_VERIFY_KEYS ?? '').trim();

function isUsable(setting: string): boolean {
  try {
    return parseVerifyKeys(setting).length > 0;
  } catch {
    return false;
  }
}

/** The saved keys, or '' if there are none. Throws if that is not certain. */
function readSaved(): string {
  let text: string;
  try {
    text = readFileSync(KEYS_FILE, 'utf-8').trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw err;
  }
  // A damaged file, not one that asks for nothing
  if (!text) throw new Error('it is empty');
  return text;
}

/** The keys that artifacts have to be signed with. Throws if there are none that can be used. */
export function trustedKeys(): VerifyKey[] {
  const setting = given();
  let text: string;
  try {
    text = setting || readSaved();
    if (text) return parseVerifyKeys(text);
  } catch (err) {
    const source = setting
      ? 'ORKIFY_DEPLOY_VERIFY_KEYS on this server'
      : `~/.orkify/${basename(KEYS_FILE)}`;
    throw new Error(`${source} cannot be used: ${(err as Error).message}`, { cause: err });
  }
  throw new Error(
    'Refused: this server has no key to check signatures with. Create a key pair on your own computer with "orkify deploy keygen", ' +
      'set ORKIFY_DEPLOY_VERIFY_KEYS on the server and restart the service of orkify'
  );
}

const describeKeys = (keys: VerifyKey[]) =>
  keys.map((key) => `${key.name} (${key.fingerprint})`).join(', ');

/** The saved keys for a message, or '' if there are none. */
function describeSaved(): string {
  try {
    const text = readSaved();
    return text && describeKeys(parseVerifyKeys(text));
  } catch {
    return 'some that cannot be read';
  }
}

function save(setting: string): void {
  try {
    writeFileSync(KEYS_FILE, `${setting}\n`, { mode: PRIVATE_FILE_MODE });
  } catch (err) {
    console.error(`Could not save ORKIFY_DEPLOY_VERIFY_KEYS: ${(err as Error).message}`);
  }
}

/** For the start of the daemon: apply the setting, or the one of the daemon before. */
export function applyVerifyKeys(): void {
  const setting = given();
  const before = describeSaved();
  if (setting) {
    // What replaces keys is saved even if it is none: one of those before can be stolen.
    // A typo in the first ones is not, so that any command can correct it.
    if (isUsable(setting) || existsSync(KEYS_FILE)) save(setting);
  } else {
    // For the next daemon. An error is no setting, it can be gone by then.
    try {
      const saved = readSaved();
      if (isUsable(saved)) process.env.ORKIFY_DEPLOY_VERIFY_KEYS = saved;
    } catch {
      // trustedKeys() below has the reason
    }
  }
  try {
    const keys = trustedKeys();
    const now = describeKeys(keys);
    // Any command can start a daemon, also from a shell with an old setting
    const change = before && before !== now ? `, before: ${before}` : '';
    console.log(`Deploys from the dashboard need a signature of: ${now}${change}`);
    const names = [...new Set(keys.map((key) => key.name))];
    if (names.length > 1) {
      console.log(
        `This orkify accepts artifacts of ${names.join(', ')}. If it runs only one of them, ` +
          'remove the other keys from ORKIFY_DEPLOY_VERIFY_KEYS'
      );
    }
  } catch {
    // Without keys, this only matters to those who have a dashboard
    if (given() || existsSync(KEYS_FILE) || process.env.ORKIFY_API_KEY) reportMissingKeys();
  }
}

/** Says that all deploys are refused, if they are. */
export function reportMissingKeys(): void {
  try {
    trustedKeys();
  } catch (err) {
    const reason = (err as Error).message.replace(/^Refused: /, 'Reason: ');
    console.error(`Deploys from the dashboard are refused. ${reason}`);
  }
}

/**
 * For a running daemon: a later command can bring the first keys, but not other ones. Its
 * shell can still have a key that was replaced.
 */
export function adoptVerifyKeys(value: string | undefined): void {
  const setting = (value ?? '').trim();
  if (!setting || isUsable(given())) return;
  let keys: string;
  try {
    // The command has saved them already. They still have to be applied: the next daemon
    // gets those that this one has itself.
    keys = readSaved() || setting;
  } catch {
    return;
  }
  if (!isUsable(keys)) return;
  process.env.ORKIFY_DEPLOY_VERIFY_KEYS = keys;
  applyVerifyKeys();
}

const sorted = (text: string) =>
  text
    .split(/[\s,]+/)
    .filter(Boolean)
    .sort()
    .join();

/** Describes the saved keys if the setting would change them. */
export function replacedVerifyKeys(value: string | undefined): string | undefined {
  const setting = (value ?? '').trim();
  if (!setting || !existsSync(KEYS_FILE)) return;
  try {
    if (sorted(readSaved()) === sorted(setting)) return;
  } catch {
    // Not the same for sure
  }
  return describeSaved();
}

/** For a command that brings the first keys. Returns what that means, as any command can do it. */
export function saveFirstVerifyKeys(): string | undefined {
  const setting = given();
  if (!setting || existsSync(KEYS_FILE)) return;
  try {
    const keys = describeKeys(parseVerifyKeys(setting));
    save(setting);
    return `Deploys from the dashboard now need a signature of: ${keys}`;
  } catch (err) {
    return `Deploys from the dashboard are refused, as ORKIFY_DEPLOY_VERIFY_KEYS cannot be used: ${(err as Error).message}`;
  }
}

/**
 * For a command: an older daemon ignores the setting, but the next one must have it.
 * Returns a warning if this changed something, or if the running daemon keeps other keys.
 */
export function saveNewVerifyKeys(): string | undefined {
  const setting = given();
  const first = saveFirstVerifyKeys();
  if (first) return first;
  const saved = replacedVerifyKeys(setting);
  if (!saved) return;
  return (
    `ORKIFY_DEPLOY_VERIFY_KEYS is not applied: the running orkify keeps the keys it has: ${saved}. ` +
    'Only "orkify restore" changes them: restart the service that runs it, or run "orkify kill" and then "orkify restore"'
  );
}
