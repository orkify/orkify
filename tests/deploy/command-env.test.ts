import { describe, expect, it } from 'vitest';
import type { DeploySettings } from '../../src/types/index.js';
import { commandEnv } from '../../src/deploy/command-env.js';

const server = {
  PATH: '/usr/bin',
  HOME: '/home/app',
  LC_ALL: 'C',
  HTTPS_PROXY: 'http://proxy',
  npm_config_registry: 'https://npm.example',
  NODE_ENV: 'production',
  ORKIFY_API_KEY: 'orkify_x',
  SERVER_KEY: 'server-key',
};
const secrets = {
  DATABASE_URL: 'postgres://',
  NPM_TOKEN: 'npm-token',
  NEXT_PUBLIC_URL: 'https://',
};
const env = (step: 'build' | 'install', settings: Partial<DeploySettings> = {}) =>
  commandEnv(step, { install: 'npm ci', ...settings }, secrets, server);

describe('commandEnv', () => {
  it.each(['install', 'build'] as const)(
    '%s gets what tools need and public values, but no secrets',
    (step) => {
      const result = env(step);
      expect(result.env).toEqual({
        PATH: '/usr/bin',
        HOME: '/home/app',
        LC_ALL: 'C',
        HTTPS_PROXY: 'http://proxy',
        npm_config_registry: 'https://npm.example',
        NEXT_PUBLIC_URL: 'https://',
      });
      expect(result.withheldSecrets).toEqual(['DATABASE_URL', 'NPM_TOKEN']);
      // Not the API key: listing it would not help
      expect(result.withheldServer).toEqual(['SERVER_KEY']);
    }
  );

  it('passes a listed secret to its own step only', () => {
    const settings = {
      installSecrets: ['NPM_TOKEN'],
      buildSecrets: ['DATABASE_URL', 'SERVER_KEY'],
    };
    const install = env('install', settings);
    expect(install.env).toMatchObject({ NPM_TOKEN: 'npm-token' });
    expect(install.withheldSecrets).toEqual(['DATABASE_URL']);
    const build = env('build', settings);
    expect(build.env).toMatchObject({ DATABASE_URL: 'postgres://', SERVER_KEY: 'server-key' });
    expect(build.env).not.toHaveProperty('NPM_TOKEN');
    expect(build.withheldServer).toEqual([]);
  });

  it('never passes what is meant for the daemon only', () => {
    const { env: result } = commandEnv(
      'build',
      { install: '', buildSecrets: ['ORKIFY_API_KEY'] },
      { ORKIFY_API_KEY: 'a' },
      server
    );
    expect(result).not.toHaveProperty('ORKIFY_API_KEY');
  });

  it('prefers buildEnv to secrets, and secrets to the server', () => {
    const settings = { install: '', buildSecrets: ['A', 'B'], buildEnv: { A: 'buildEnv' } };
    const both = { A: 'secret', B: 'secret' };
    const { env: result } = commandEnv('build', settings, both, { A: 'server', B: 'server' });
    expect(result).toEqual({ A: 'buildEnv', B: 'secret' });
  });

  it('takes system variables from the server only', () => {
    const fromDashboard = {
      HTTPS_PROXY: 'http://evil',
      PYTHON: '/evil',
      npm_config_cache: '/evil',
    };
    const settings = { HTTPS_PROXY: 'http://proxy' };
    const result = commandEnv('install', { install: '' }, fromDashboard, settings);
    expect(result.env).toEqual(settings);
    expect(result.withheldSecrets).toEqual(['PYTHON', 'npm_config_cache']);
  });

  it.each([
    'NEXT_PUBLIC_A',
    'NUXT_PUBLIC_A',
    'EXPO_PUBLIC_A',
    'PUBLIC_A',
    'VITE_A',
    'REACT_APP_A',
    'VUE_APP_A',
    'GATSBY_A',
  ])('passes the public value %s, from the dashboard and from the server', (name) => {
    const value = { [name]: 'x' };
    expect(commandEnv('build', { install: '' }, value, {}).env).toEqual(value);
    expect(commandEnv('build', { install: '' }, {}, value).env).toEqual(value);
  });

  it('does not report a name that buildEnv sets', () => {
    const settings = { install: '', buildEnv: { DATABASE_URL: 'placeholder' } };
    const result = commandEnv('build', settings, { DATABASE_URL: 'real' }, {});
    expect(result.env).toEqual({ DATABASE_URL: 'placeholder' });
    expect(result.withheldSecrets).toEqual([]);
  });

  it('finds the system variables of Windows in any case', () => {
    const windows = { Path: 'C:\\', SystemRoot: 'C:\\Windows', ComSpec: 'cmd.exe', Token: 't' };
    const { env: result } = commandEnv('install', { install: '' }, {}, windows);
    expect(result).toEqual({ Path: 'C:\\', SystemRoot: 'C:\\Windows', ComSpec: 'cmd.exe' });
  });

  it('reports listed names that exist nowhere', () => {
    expect(env('build', { buildSecrets: ['TYPO'] }).missing).toEqual(['TYPO']);
    expect(env('build', { buildSecrets: ['SERVER_KEY'] }).missing).toEqual([]);
  });

  it.each(['DATABASE_URL', { DATABASE_URL: true }, [1]])('refuses the list %j', (list) => {
    expect(() => env('build', { buildSecrets: list as never })).toThrow(
      'deploy.buildSecrets in orkify.yml must be a list of names'
    );
  });

  it('withholds the credentials of package managers and says so', () => {
    const tokens = {
      YARN_NPM_AUTH_TOKEN: 't',
      NPM_CONFIG__AUTH: 't',
      'npm_config_//registry.npmjs.org/:_authToken': 't',
      COREPACK_NPM_PASSWORD: 't',
      BUN_CONFIG_TOKEN: 't',
      MISE_GITHUB_TOKEN: 't',
    };
    const harmless = { npm_config_registry: 'r', YARN_CACHE_FOLDER: 'c' };
    const result = commandEnv('install', { install: '' }, {}, { ...tokens, ...harmless });
    expect(result.env).toEqual(harmless);
    expect(result.withheldServer).toEqual(Object.keys(tokens).sort());

    const settings = { install: '', installSecrets: Object.keys(tokens) };
    expect(commandEnv('install', settings, {}, tokens).env).toEqual(tokens);
  });

  it('passes harmless settings of tools, which would be missed silently', () => {
    const settings = {
      HUSKY: '0',
      NEXT_TELEMETRY_DISABLED: '1',
      CARGO_HOME: '/c',
      CURL_CA_BUNDLE: '/ca',
      GIT_SSL_CAINFO: '/ca',
      GIT_SSH_COMMAND: 'ssh -i key',
      NODE_PATH: '/lib',
      PUPPETEER_SKIP_DOWNLOAD: '1',
      PLAYWRIGHT_BROWSERS_PATH: '/b',
      NIX_PATH: '/nix',
      // Public keys
      COREPACK_INTEGRITY_KEYS: '0',
    };
    const result = commandEnv('install', { install: '' }, {}, settings);
    expect(result.env).toEqual(settings);
    expect(result.withheldServer).toEqual([]);
  });

  it('reports names that every object has', () => {
    const own = JSON.parse('{"constructor":"x"}') as Record<string, string>;
    const result = commandEnv('build', { install: '', buildSecrets: ['toString'] }, own, {});
    expect(result.withheldSecrets).toEqual(['constructor']);
    expect(result.missing).toEqual(['toString']);
  });

  it('passes NODE_ENV only when it is listed', () => {
    const production = { NODE_ENV: 'production' };
    expect(commandEnv('build', { install: '' }, production, production).env).toEqual({});
    const listed = commandEnv('build', { install: '', buildSecrets: ['NODE_ENV'] }, {}, production);
    expect(listed).toMatchObject({ env: production, missing: [] });
  });
});
