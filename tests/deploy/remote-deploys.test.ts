import { chmodSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// "Off" is saved in the home folder. Set before the paths are computed.
const { home } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'orkify-off-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  return { home };
});
const { ORKIFY_HOME } = await import('../../src/constants.js');
const { applyRemoteDeploys, remoteDeploysOff, turnRemoteDeploysOff } =
  await import('../../src/deploy/remote-deploys.js');
const file = join(ORKIFY_HOME, 'remote-deploys-off');
const setting = (value?: string) => vi.stubEnv('ORKIFY_REMOTE_DEPLOYS', value);

let errors: string[];
beforeEach(() => {
  if (!ORKIFY_HOME.startsWith(home)) throw new Error('would use the real home folder');
  rmSync(ORKIFY_HOME, { recursive: true, force: true });
  mkdirSync(ORKIFY_HOME);
  setting();
  errors = [];
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation((...args) => void errors.push(args.join(' ')));
});
afterAll(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

describe('ORKIFY_REMOTE_DEPLOYS', () => {
  it.each([undefined, '', 'on', 'ON', '1', 'true', 'yes', ' on '])('%j leaves them on', (value) => {
    expect(remoteDeploysOff(value)).toBe(false);
  });

  // Whoever sets it wants to restrict something, so a typo must not leave it open
  it.each(['off', 'OFF', '0', 'false', 'no', 'disabled', 'of'])('%j turns them off', (value) => {
    expect(remoteDeploysOff(value)).toBe(true);
  });

  it.each([undefined, '', ' '])('%j leaves them as they were saved', (value) => {
    turnRemoteDeploysOff();
    expect(remoteDeploysOff(value)).toBe(true);
    expect(remoteDeploysOff('on')).toBe(false);
  });
});

// Root can write anywhere, and Windows has no such modes
const canRefuseWrites = process.platform !== 'win32' && process.getuid?.() !== 0;
describe.skipIf(!canRefuseWrites)('when the setting cannot be saved', () => {
  it('turning off counts for this daemon, and says that it is not saved', () => {
    chmodSync(ORKIFY_HOME, 0o500);
    turnRemoteDeploysOff();
    chmodSync(ORKIFY_HOME, 0o700);
    expect(process.env.ORKIFY_REMOTE_DEPLOYS).toBe('off');
    expect(errors.join()).toContain('Could not save that remote deploys are off');
  });

  it('turning on does not keep the daemon from starting', () => {
    turnRemoteDeploysOff();
    setting('on');
    chmodSync(ORKIFY_HOME, 0o500);
    expect(() => applyRemoteDeploys()).not.toThrow();
    chmodSync(ORKIFY_HOME, 0o700);
    expect(existsSync(file)).toBe(true);
    expect(remoteDeploysOff()).toBe(false);
    expect(errors.join()).toContain('Could not save that remote deploys are on');
  });
});
