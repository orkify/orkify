import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ORKIFY_HOME } from '../constants.js';
import { PRIVATE_FILE_MODE } from '../private-files.js';

/** Why a deploy from the dashboard is refused when they are turned off. */
export const REMOTE_DEPLOYS_OFF =
  'remote deploys are turned off on this server (ORKIFY_REMOTE_DEPLOYS)';

/**
 * Exists while remote deploys are off. Any command can start the next daemon, also
 * from a shell that does not have the setting.
 */
const OFF_FILE = join(ORKIFY_HOME, 'remote-deploys-off');

/**
 * Whether this server refuses to download and run code from the dashboard. Whoever
 * sets the variable wants to restrict something, so an unknown value counts as off.
 * Without the variable, it stays as it was.
 */
export function remoteDeploysOff(value = process.env.ORKIFY_REMOTE_DEPLOYS): boolean {
  const setting = (value ?? '').trim();
  return setting ? !/^(?:1|on|true|yes)$/i.test(setting) : existsSync(OFF_FILE);
}

function save(state: 'off' | 'on'): void {
  try {
    if (state === 'off') writeFileSync(OFF_FILE, '', { mode: PRIVATE_FILE_MODE });
    else rmSync(OFF_FILE, { force: true });
  } catch (err) {
    console.error(`Could not save that remote deploys are ${state}: ${(err as Error).message}`);
  }
}

/** Turn them off for this process and for every daemon after it. */
export function turnRemoteDeploysOff(value = 'off'): void {
  process.env.ORKIFY_REMOTE_DEPLOYS = value;
  save('off');
}

/** For the start of the daemon: apply the setting, or the one of the daemon before. */
export function applyRemoteDeploys(): void {
  const setting = process.env.ORKIFY_REMOTE_DEPLOYS?.trim();
  if (remoteDeploysOff()) {
    turnRemoteDeploysOff(setting || undefined);
    console.log(
      'Deploys from the dashboard are turned off. To turn them on, set ORKIFY_REMOTE_DEPLOYS=on ' +
        'and restart the service, or run `orkify kill` first'
    );
  } else if (setting) {
    save('on');
  }
}
