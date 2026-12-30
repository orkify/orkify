import { describe, expect, it } from 'vitest';
import { handOverEnv } from '../../src/ipc/restoreDaemon.js';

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

  it('takes stricter or newer settings of the caller', () => {
    const own = { ORKIFY_REMOTE_DEPLOYS: 'off', ORKIFY_ALLOW_SECRET_ENV: '' };
    expect(handOverEnv(old, own)).toEqual({ ...old, ...own });
  });
});
