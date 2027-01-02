import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseSignKey, parseVerifyKeys } from '../../src/deploy/signing.js';

// Keys are stored in the home folder. Set before the paths are computed.
const { home } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'orkify-keygen-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  return { home };
});
const { ORKIFY_HOME } = await import('../../src/constants.js');
const { deployCommand } = await import('../../src/cli/commands/deploy.js');

let output: string[];
const keygen = async (...args: string[]) => {
  try {
    await deployCommand.parseAsync(['keygen', ...args], { from: 'user' });
  } catch (err) {
    if ((err as Error).message !== 'exit 1') throw err;
    output.push('exit 1');
  }
  return output.join('\n');
};

describe('orkify deploy keygen', () => {
  beforeEach(() => {
    if (!ORKIFY_HOME.startsWith(home)) throw new Error('would use the real home folder');
    rmSync(ORKIFY_HOME, { recursive: true, force: true });
    output = [];
    for (const method of ['log', 'error'] as const) {
      vi.spyOn(console, method).mockImplementation((...args) => void output.push(args.join(' ')));
    }
    vi.spyOn(process, 'exit').mockImplementation(((code: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
  });
  afterAll(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(home, { recursive: true, force: true });
  });
  const file = join(ORKIFY_HOME, 'signing-keys', 'web.key');

  it('stores the private key for the owner only, and prints the public one', async () => {
    const text = await keygen('web');
    const signKey = readFileSync(file, 'utf-8').trim();
    const verifyKey = /orkify-verify:\S+/.exec(text)?.[0] ?? '';
    expect(parseVerifyKeys(verifyKey)[0].fingerprint).toBe(parseSignKey(signKey).fingerprint);
    expect(text).toContain(`ORKIFY_DEPLOY_VERIFY_KEYS=${verifyKey}`);
    expect(text).toContain(parseSignKey(signKey).fingerprint);
    expect(text).toContain(file);
    expect(text).toContain('EnvironmentFile=-/etc/orkify/%i.env');
    // What the daemon writes to its log, see verify-keys.test.ts
    expect(text).toContain('need a signature of');
    expect(text).not.toContain(signKey.split(':')[2]);
    if (process.platform !== 'win32') {
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(statSync(join(ORKIFY_HOME, 'signing-keys')).mode & 0o777).toBe(0o700);
    }
  });

  it('never replaces a key', async () => {
    await keygen('web');
    const before = readFileSync(file, 'utf-8');
    expect(await keygen('web')).toContain('exists already');
    expect(output).toContain('exit 1');
    expect(readFileSync(file, 'utf-8')).toBe(before);
  });

  it.each(['../web', 'We b', '.'])('refuses the name %j', async (name) => {
    expect(await keygen(name)).toContain('The name of a key');
    expect(output).toContain('exit 1');
    expect(existsSync(join(ORKIFY_HOME, 'signing-keys'))).toBe(false);
  });
});
