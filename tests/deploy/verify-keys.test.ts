import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateKeys, parseVerifyKeys } from '../../src/deploy/signing.js';

// The keys are saved in the home folder. Set before the paths are computed.
const { home } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'orkify-keys-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.resetModules();
  return { home };
});
const { ORKIFY_HOME } = await import('../../src/constants.js');
const { adoptVerifyKeys, applyVerifyKeys, saveNewVerifyKeys, trustedKeys } =
  await import('../../src/deploy/verify-keys.js');
const file = join(ORKIFY_HOME, 'deploy-verify-keys');
const setting = (value?: string) => vi.stubEnv('ORKIFY_DEPLOY_VERIFY_KEYS', value);
const [first, second] = [generateKeys('web').verifyKey, generateKeys('web').verifyKey];
const [id, otherId] = parseVerifyKeys(`${first},${second}`).map((key) => key.fingerprint);
const trusted = () => trustedKeys().map((key) => key.fingerprint);

let output: string[];
beforeEach(() => {
  if (!ORKIFY_HOME.startsWith(home)) throw new Error('would use the real home folder');
  rmSync(ORKIFY_HOME, { recursive: true, force: true });
  mkdirSync(ORKIFY_HOME);
  setting();
  output = [];
  for (const method of ['log', 'error'] as const) {
    vi.spyOn(console, method).mockImplementation((...args) => void output.push(args.join(' ')));
  }
});
afterAll(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

describe('ORKIFY_DEPLOY_VERIFY_KEYS', () => {
  it.each([undefined, '', ' '])('%j refuses all deploys, and says what to do', (value) => {
    setting(value);
    expect(() => trustedKeys()).toThrow('orkify deploy keygen');
    applyVerifyKeys();
    expect(() => trustedKeys()).toThrow('ORKIFY_DEPLOY_VERIFY_KEYS');
    expect(existsSync(file)).toBe(false);
  });

  it('removing the saved keys opens nothing', () => {
    setting(first);
    applyVerifyKeys();
    setting();
    rmSync(file);
    expect(() => trustedKeys()).toThrow('no key');
  });

  // Nothing turns the check off
  it.each(['off', 'OFF', 'on', 'none', 'false', '0', 'offf', `${first}x`, `off,${first}`])(
    '%j refuses all deploys, and says so at the start',
    (value) => {
      setting(value);
      expect(() => trustedKeys()).toThrow('cannot be used');
      applyVerifyKeys();
      expect(output.join()).toContain('Deploys from the dashboard are refused');
      // Also in the next daemon. No key was replaced, so the right one can follow at any time.
      expect(existsSync(file)).toBe(false);
      setting();
      expect(() => trustedKeys()).toThrow('no key');
    }
  );

  it.each(['off', 'typo'])(
    'does not go back to the keys before with %j, as one can be stolen',
    (value) => {
      setting(first);
      applyVerifyKeys();
      setting(value);
      applyVerifyKeys();
      setting();
      expect(() => trustedKeys()).toThrow('cannot be used');
      adoptVerifyKeys(first);
      expect(() => trustedKeys()).toThrow('cannot be used');
    }
  );

  it('counts for the next daemon as well, which does not have the variable', () => {
    setting(first);
    applyVerifyKeys();
    expect(output.join()).toContain(`need a signature of: web (${id})`);
    setting();
    expect(trusted()).toEqual([id]);
    // And is handed over from there, e.g. by daemon-reload
    applyVerifyKeys();
    expect(process.env.ORKIFY_DEPLOY_VERIFY_KEYS).toBe(first);
  });

  it('replaces the saved keys at the start of a daemon', () => {
    for (const [value, expected] of [
      [first, [id]],
      [`${first},${second}`, [id, otherId]],
      [second, [otherId]],
    ] as const) {
      setting(value);
      applyVerifyKeys();
      setting();
      expect(trusted()).toEqual(expected);
    }
  });

  it.each(['', '\n', 'x', 'off'])('a damaged file (%j) refuses all deploys', (text) => {
    writeFileSync(file, text);
    expect(() => trustedKeys()).toThrow('~/.orkify/deploy-verify-keys cannot be used');
    // Neither the start nor a command makes a variable of it that nobody set
    applyVerifyKeys();
    adoptVerifyKeys(first);
    expect(() => trustedKeys()).toThrow('~/.orkify/deploy-verify-keys cannot be used');
  });

  it('a file that cannot be read refuses all deploys, until it can be read again', () => {
    mkdirSync(file);
    expect(() => trustedKeys()).toThrow('~/.orkify/deploy-verify-keys cannot be used');
    applyVerifyKeys();
    expect(output.join()).toContain('Deploys from the dashboard are refused');
    adoptVerifyKeys(second);
    // The error is no setting: a daemon-reload would hand it over and save it
    expect(process.env.ORKIFY_DEPLOY_VERIFY_KEYS).toBeUndefined();
    rmSync(file, { recursive: true });
    writeFileSync(file, first);
    expect(trusted()).toEqual([id]);
  });

  it('says what a start changed about the saved keys', () => {
    const startWith = (value?: string) => {
      output = [];
      setting(value);
      applyVerifyKeys();
      return output.join('\n');
    };
    expect(startWith(first)).not.toContain('before');
    expect(startWith(first)).not.toContain('before');
    expect(startWith(second)).toContain(`before: web (${id})`);
    expect(startWith()).not.toContain('before');
  });

  it('warns about keys of several projects', () => {
    setting(`${first} ${generateKeys('shop').verifyKey}`);
    applyVerifyKeys();
    expect(output.join()).toContain('artifacts of web, shop');
    output = [];
    setting(`${first} ${second}`);
    applyVerifyKeys();
    expect(output.join()).not.toContain('artifacts of');
  });

  it.skipIf(process.platform === 'win32')('are saved for the owner only', () => {
    setting(first);
    applyVerifyKeys();
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'counts for this daemon when it cannot be saved, and says so',
    () => {
      setting(first);
      chmodSync(ORKIFY_HOME, 0o500);
      applyVerifyKeys();
      chmodSync(ORKIFY_HOME, 0o700);
      expect(trusted()).toEqual([id]);
      expect(output.join()).toContain('Could not save ORKIFY_DEPLOY_VERIFY_KEYS');
    }
  );
});

describe('a command, while a daemon runs', () => {
  it('can bring the first keys', () => {
    adoptVerifyKeys(first);
    expect(trusted()).toEqual([id]);
    expect(readFileSync(file, 'utf-8').trim()).toBe(first);
  });

  // The command saves them before the daemon hears of them
  it('can bring them, and the daemon then has the keys itself', () => {
    setting(first);
    saveNewVerifyKeys();
    setting();
    adoptVerifyKeys(first);
    expect(process.env.ORKIFY_DEPLOY_VERIFY_KEYS).toBe(first);
    expect(output.join()).toContain(`need a signature of: web (${id})`);
    output = [];
    adoptVerifyKeys(first);
    expect(output).toEqual([]);
  });

  it('can correct a typo in the first keys', () => {
    for (const start of [undefined, `${first}x`]) {
      rmSync(file, { force: true });
      setting(start);
      applyVerifyKeys();
      // The daemon and the command share a process here, but not their variables
      for (const value of [`${first}y`, first]) {
        setting(value);
        expect(saveNewVerifyKeys()).toBeDefined();
        setting(start);
        adoptVerifyKeys(value);
        if (value !== first) expect(() => trustedKeys()).toThrow('ORKIFY_DEPLOY_VERIFY_KEYS');
      }
      expect(trusted()).toEqual([id]);
    }
  });

  it.each([undefined, '', 'off', second, 'nonsense'])('can not change it to %j', (value) => {
    setting(first);
    applyVerifyKeys();
    adoptVerifyKeys(value);
    expect(trusted()).toEqual([id]);
    setting();
    expect(trusted()).toEqual([id]);
  });

  it('saves the keys itself, but not over others', () => {
    setting(first);
    saveNewVerifyKeys();
    setting(second);
    saveNewVerifyKeys();
    setting();
    expect(trusted()).toEqual([id]);
  });

  it('is told when a typo blocks all deploys', () => {
    setting(`${first}x`);
    const problem = saveNewVerifyKeys();
    expect(problem).toContain('are refused');
    expect(problem).toContain('key 1 is not a public key');
    expect(problem).not.toContain(first);
  });

  it('is told when the daemon keeps other keys', () => {
    setting(first);
    expect(saveNewVerifyKeys()).toContain(`now need a signature of: web (${id})`);
    expect(saveNewVerifyKeys()).toBeUndefined();
    for (const value of [second, 'off', 'nonsense', `${first},${second}`]) {
      setting(value);
      const problem = saveNewVerifyKeys();
      expect(problem).toContain(`keeps the keys it has: web (${id})`);
      expect(problem).toContain('orkify kill');
      expect(problem).not.toContain('nonsense');
    }
    // The same keys, written in another way
    setting(`${second},${first}`);
    applyVerifyKeys();
    setting(` ${first}\n${second} `);
    expect(saveNewVerifyKeys()).toBeUndefined();
    setting();
    expect(saveNewVerifyKeys()).toBeUndefined();
  });

  it.each([undefined, '', ' '])('saves nothing for %j', (value) => {
    setting(value);
    saveNewVerifyKeys();
    expect(existsSync(file)).toBe(false);
  });
});
