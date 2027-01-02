import { describe, expect, it } from 'vitest';
import { childEnv } from '../src/child-env.js';

describe('childEnv', () => {
  it('drops what only the daemon needs and keeps the rest', () => {
    const env = {
      ORKIFY_API_KEY: 'orkify_x',
      ORKIFY_API_HOST: 'http://127.0.0.1',
      ORKIFY_CRASH_RECOVERY: '{}',
      ORKIFY_REMOTE_DEPLOYS: 'off',
      ORKIFY_ALLOW_SECRET_ENV: 'NODE_OPTIONS',
      ORKIFY_DEPLOY_VERIFY_KEYS: 'x',
      ORKIFY_DEPLOY_SIGNING_KEY: 'x',
      ORKIFY_AGENT_NAME: 'agent',
      DB_URL: 'postgres://',
    };
    expect(childEnv(env)).toEqual({ ORKIFY_AGENT_NAME: 'agent', DB_URL: 'postgres://' });
    expect(env.ORKIFY_API_KEY).toBe('orkify_x');
  });
});
