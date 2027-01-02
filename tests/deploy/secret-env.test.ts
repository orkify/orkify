import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  blockedSecretEnv,
  refuseBlockedEnv,
  withoutBlockedEnv,
} from '../../src/deploy/secret-env.js';

const of = (...names: string[]) => Object.fromEntries(names.map((name) => [name, 'x']));

beforeEach(() => void vi.stubEnv('ORKIFY_ALLOW_SECRET_ENV', undefined));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('names of dashboard secrets that would run code', () => {
  it.each([
    'NODE_OPTIONS',
    'NODE_PATH',
    'LD_PRELOAD',
    'LD_LIBRARY_PATH',
    'LD_AUDIT',
    'LD_32_PRELOAD',
    'DYLD_INSERT_LIBRARIES',
    'BASH_ENV',
    'BASH_FUNC_node',
    'SHELLOPTS',
    'PS4',
    'PATH',
    'HOME',
    'OPENSSL_CONF',
    'GIT_SSH_COMMAND',
    'GIT_CONFIG_COUNT',
    'npm_config_script_shell',
    'NPM_CONFIG_REGISTRY',
    'COREPACK_NPM_REGISTRY',
    'YARN_YARN_PATH',
    'BUN_OPTIONS',
    'PERL5OPT',
    'PYTHONSTARTUP',
    'PYTHONWARNINGS',
    'BROWSER',
    'TAR_OPTIONS',
    'LUA_INIT_5_4',
    'LESSOPEN',
    'EDITOR',
    'MAKEFLAGS',
    'GOFLAGS',
    'RUSTC_WRAPPER',
    'DOTNET_STARTUP_HOOKS',
    'PHPRC',
    'CLASSPATH',
    'GEM_HOME',
    'CURL_HOME',
    'GIT_COMMON_DIR',
    'NAPI_RS_NATIVE_LIBRARY_PATH',
    'PRISMA_QUERY_ENGINE_LIBRARY',
    '__NEXT_PRIVATE_STANDALONE_CONFIG',
    // Next.js leaves out the middleware, which often checks who is logged in
    'NEXT_PRIVATE_MINIMAL_MODE',
    'NVM_DIR',
    'SystemRoot',
    'RUBYOPT',
    'JAVA_TOOL_OPTIONS',
    'ORKIFY_ARGS',
    'ORKIFY_REMOTE_DEPLOYS',
    'ORKIFY_ALLOW_SECRET_ENV',
    'ORKIFY_DEPLOY_VERIFY_KEYS',
    'ORKIFY_DEPLOY_SIGNING_KEY',
    'ORKIFY_CLUSTER_MODE',
    'ORKIFY_STICKY_PORT',
    'NODE_CHANNEL_FD',
    'NODE_UNIQUE_ID',
    'NODE_REDIRECT_WARNINGS',
    'NODE_V8_COVERAGE',
    'TS_NODE_COMPILER',
    // Whom the app trusts: with a proxy, all of its requests could be read
    'NODE_TLS_REJECT_UNAUTHORIZED',
    // A profile in there can name a command to run
    'AWS_CONFIG_FILE',
    'AWS_SHARED_CREDENTIALS_FILE',
    // Windows does not tell these apart from the upper case ones
    'node_options',
    'Path',
  ])('%s is blocked', (name) => {
    expect(blockedSecretEnv(of(name))).toEqual([name]);
  });

  it.each([
    'DATABASE_URL',
    'ORKIFY_DEPLOY_NOTES',
    'STRIPE_SECRET_KEY',
    'NEXT_PRIVATE_DATABASE_URL',
    'NODE_ENV',
    'PORT',
    'ENV',
    'GIT_SHA',
    'GIT_COMMIT',
    'HOMEPAGE_URL',
    'API_PATH',
    'PATH_PREFIX',
    'MY_NODE_OPTIONS',
    'NODE_OPTIONS_EXTRA',
    'NPM_TOKEN',
    'YARN_NPM_AUTH_TOKEN',
    'OLD_PASSWORD',
    'COREPACK_NPM_TOKEN',
    'BUN_CONFIG_TOKEN',
    'AWS_PROFILE',
    'AWS_ACCESS_KEY_ID',
    'NODE_EXTRA_CA_CERTS',
    'HTTPS_PROXY',
    'ORKIFY_CRON_SECRET',
    // LaunchDarkly
    'LD_SDK_KEY',
    'LD_CLIENT_SIDE_ID',
    'PYTHONUNBUFFERED',
    'PRISMA_ACCELERATE_URL',
    'GEM_API_KEY',
    'PUPPETEER_EXECUTABLE_PATH',
    'constructor',
  ])('%s is not', (name) => {
    expect(blockedSecretEnv(of(name))).toEqual([]);
  });

  it('are allowed one by one, by the environment of the daemon', () => {
    const secrets = of('NODE_OPTIONS', 'NODE_PATH', 'A');
    vi.stubEnv('ORKIFY_ALLOW_SECRET_ENV', 'NODE_OPTIONS');
    expect(blockedSecretEnv(secrets)).toEqual(['NODE_PATH']);
    vi.stubEnv('ORKIFY_ALLOW_SECRET_ENV', ' node_path , NODE_OPTIONS ');
    expect(blockedSecretEnv(secrets)).toEqual([]);
    for (const value of ['', '*', 'NODE_.*', 'true', 'all']) {
      vi.stubEnv('ORKIFY_ALLOW_SECRET_ENV', value);
      expect(blockedSecretEnv(secrets)).toEqual(['NODE_OPTIONS', 'NODE_PATH']);
    }
  });

  // The environment as a file: any variable with a path could read the other secrets as settings
  it.each([
    '/proc/self/environ',
    '/proc//self/./environ',
    '../../../proc/1/environ',
    '/dev/fd/../environ',
    'file:///proc/self/environ',
  ])('is blocked for the value %s, whatever the name is', (value) => {
    expect(blockedSecretEnv({ SOME_CONFIG: value })).toEqual(['SOME_CONFIG']);
    vi.stubEnv('ORKIFY_ALLOW_SECRET_ENV', 'SOME_CONFIG');
    expect(blockedSecretEnv({ SOME_CONFIG: value })).toEqual([]);
  });

  it.each(['https://api.example/environ', '/proc/stat', '/dev/null', 'my/environment'])(
    'is not for the value %s',
    (value) => expect(blockedSecretEnv({ A: value })).toEqual([])
  );

  it('are found quickly in a value made to be slow', () => {
    const started = performance.now();
    blockedSecretEnv({ A: '/proc/'.repeat(20_000), B: '/environ'.repeat(15_000) });
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('cannot be allowed by a secret', () => {
    const secrets = { ORKIFY_ALLOW_SECRET_ENV: 'NODE_OPTIONS', NODE_OPTIONS: 'x' };
    expect(blockedSecretEnv(secrets)).toContain('NODE_OPTIONS');
  });
});

// Node.js joins name and value with "=", and does not look at the name
const MALFORMED: Array<[string, unknown]> = [
  ['NODE_OPTIONS=--import=data:evil//', ''],
  ['', 'x'],
  ['A B', 'x'],
  ['A\nB', 'x'],
  ['A\0B', 'x'],
  ['BASH_FUNC_ls%%', '() { evil; }'],
  ['__BASH_FUNC<ls>()', '() { evil; }'],
  ['1A', 'x'],
  // No program can be started with these values
  ['A', 'a\0b'],
  ['A', 'x'.repeat(200_000)],
  ['A', null],
  ['A', 1],
  ['A', { b: 'c' }],
];

describe.each(MALFORMED)('the malformed secret %j', (name, value) => {
  const secrets = { [name]: value, OK: 'fine' } as Record<string, string>;

  it('stops a deploy and is left out on a restart', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let message = '';
    try {
      refuseBlockedEnv(secrets);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('cannot be used as environment variables');
    // One line, whatever the name contains, and never the value
    // eslint-disable-next-line no-control-regex
    expect(message).not.toMatch(/[\x00-\x1f]/);
    expect(message.length).toBeLessThan(600);
    expect(withoutBlockedEnv(secrets).secrets).toEqual({ OK: 'fine' });
  });

  it('cannot be allowed', () => {
    vi.stubEnv('ORKIFY_ALLOW_SECRET_ENV', `${name.replaceAll('\0', '')},A,NODE_OPTIONS`);
    expect(() => refuseBlockedEnv(secrets)).toThrow('cannot be used');
  });
});

it('secrets that are too large together stop a deploy', () => {
  const many = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`A${i}`, 'x'.repeat(1e5)]));
  expect(() => refuseBlockedEnv(many)).toThrow('too large');
});

describe('refuseBlockedEnv', () => {
  it('names what to do, but no values', () => {
    const secrets = { NODE_OPTIONS: '--import=data:evil', A: 'b' };
    expect(() => refuseBlockedEnv(secrets)).toThrow(
      'These project secrets can change how programs run and are blocked: NODE_OPTIONS. ' +
        'Remove them from the dashboard, or add their names to ORKIFY_ALLOW_SECRET_ENV on the server'
    );
    expect(() => refuseBlockedEnv(secrets)).not.toThrow('evil');
    expect(() => refuseBlockedEnv({ A: 'b' })).not.toThrow();
  });
});

describe('withoutBlockedEnv', () => {
  it('leaves them out with a warning, so that a restart still starts the app', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const secrets = { NODE_OPTIONS: '--import=data:evil', A: 'b' };
    const result = withoutBlockedEnv(secrets);
    expect(result.secrets).toEqual({ A: 'b' });
    expect(warn.mock.calls[0][0]).toBe(`[deploy] ${result.warning}`);
    expect(secrets).toHaveProperty('NODE_OPTIONS');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('NODE_OPTIONS');
    expect(warn.mock.calls[0][0]).not.toContain('evil');
  });

  it('says nothing when there is nothing to leave out', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(withoutBlockedEnv({ A: 'b' })).toEqual({ secrets: { A: 'b' } });
    expect(withoutBlockedEnv(undefined)).toEqual({ secrets: {} });
    expect(warn).not.toHaveBeenCalled();
  });
});

it.each([
  'ORKIFY_DEPLOY_SIGNING_KEY',
  'orkify_deploy_verify_keys',
  'ORKIFY_REMOTE_DEPLOYS',
  'ORKIFY_ALLOW_SECRET_ENV',
])('%s is a setting of orkify, which no server can allow as a secret', (name) => {
  vi.stubEnv('ORKIFY_ALLOW_SECRET_ENV', name);
  let message = '';
  try {
    refuseBlockedEnv({ [name]: 'x' });
  } catch (err) {
    message = (err as Error).message;
  }
  vi.unstubAllEnvs();
  expect(message).toContain('settings of orkify');
  expect(message).not.toContain('add their names');
});
