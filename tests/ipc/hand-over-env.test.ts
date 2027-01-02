import { describe, expect, it, vi } from 'vitest';
import type { DaemonClient } from '../../src/ipc/DaemonClient.js';
import { handOverEnv, restoreDaemon } from '../../src/ipc/restoreDaemon.js';

describe('handOverEnv', () => {
  const old = {
    ORKIFY_API_KEY: 'k',
    ORKIFY_REMOTE_DEPLOYS: 'on',
    ORKIFY_ALLOW_SECRET_ENV: 'NODE_PATH',
  };

  it('keeps the settings of the old daemon for a shell that has none', () => {
    expect(handOverEnv(old, {})).toEqual(old);
    const off = { ORKIFY_REMOTE_DEPLOYS: 'off' };
    expect(handOverEnv(off, { ORKIFY_REMOTE_DEPLOYS: 'on' })).toEqual(off);
  });

  it('takes keys for signed deploys only if the old daemon had none', () => {
    const own = { ORKIFY_DEPLOY_VERIFY_KEYS: 'own' };
    expect(handOverEnv(old, own)).toEqual({ ...old, ...own });
    const previous = { ORKIFY_DEPLOY_VERIFY_KEYS: 'previous' };
    expect(handOverEnv(previous, own)).toEqual(previous);
    expect(handOverEnv(previous, {})).toEqual(previous);
    expect(handOverEnv({}, { ORKIFY_DEPLOY_VERIFY_KEYS: '' })).toEqual({});
  });

  it('takes stricter or newer settings of the caller', () => {
    const own = { ORKIFY_REMOTE_DEPLOYS: 'off', ORKIFY_ALLOW_SECRET_ENV: '' };
    expect(handOverEnv(old, own)).toEqual({ ...old, ...own });
  });
});

// Without this, the new daemon takes the saved keys, not those of this process
it.each([
  ['keys of the old daemon', { ORKIFY_DEPLOY_VERIFY_KEYS: 'k' }, true],
  ['the environment of the old daemon, after a crash', undefined, true],
  ['an old daemon without keys', {}, false],
])('restoreDaemon with %s: may replace the saved keys: %j, %s', async (_, env, allowed) => {
  const client = { allowKeyChange: vi.fn(), setSpawnEnv: vi.fn(), request: vi.fn() };
  await restoreDaemon(client as unknown as DaemonClient, [], env);
  expect(client.allowKeyChange).toHaveBeenCalledTimes(allowed ? 1 : 0);
});
