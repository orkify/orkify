import type { DeploySettings } from '../types/index.js';
import { childEnv, textEnv } from '../child-env.js';

/** What shells, package managers and compilers need from the server. Without case, for Windows. */
const SYSTEM = new RegExp(
  `^(?:${[
    'PATH|HOME|USER|LOGNAME|SHELL|PWD|HOSTNAME|TERM|COLORTERM|NO_COLOR|FORCE_COLOR|CI',
    'LANG|LANGUAGE|LC_.+|TZ|TMPDIR|TMP|TEMP|XDG_.+|SOURCE_DATE_EPOCH|DO_NOT_TRACK',
    '(?:HTTP|HTTPS|ALL|NO)_PROXY|SSL_CERT_(?:FILE|DIR)',
    'CURL_CA_BUNDLE|REQUESTS_CA_BUNDLE|GIT_SSL_CA(?:INFO|PATH)|GIT_SSH|GIT_SSH_COMMAND',
    'NODE_(?:OPTIONS|PATH|NO_WARNINGS|EXTRA_CA_CERTS|USE_SYSTEM_CA|USE_ENV_PROXY)|UV_THREADPOOL_SIZE',
    'LD_LIBRARY_PATH|DYLD_.*LIBRARY_PATH',
    // Package and version managers
    'P?NPM_CONFIG_.+|COREPACK_.+|YARN_.+|BUN_CONFIG_.+|BUN_INSTALL|PNPM_HOME|VOLTA_HOME|N_PREFIX',
    '(?:NVM|FNM|ASDF|MISE)_.+',
    // Switches of common tools. Without them, a build works but does something else
    '.+_TELEMETRY_DISABLED|HUSKY|ADBLOCK|DISABLE_OPENCOLLECTIVE|PRISMA_ENGINES_MIRROR',
    'PUPPETEER_(?:SKIP_.+|CACHE_DIR|EXECUTABLE_PATH)|PLAYWRIGHT_(?:SKIP_.+|BROWSERS_PATH)',
    'CYPRESS_(?:CACHE_FOLDER|INSTALL_BINARY)',
    // Native modules
    'PYTHON|CC|CXX|CPP|(?:C|CXX|CPP|LD|MAKE)FLAGS|JOBS|PKG_CONFIG_PATH|JAVA_HOME',
    'LIBRARY_PATH|CPATH|C(?:PLUS)?_INCLUDE_PATH|GYP_DEFINES|NIX_.+|PYTHONPATH',
    'CARGO_HOME|RUSTUP_HOME|GOPATH|GOROOT|GOCACHE',
    // Windows
    'SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PATHEXT|OS|USERNAME|USERDOMAIN|USERPROFILE|HOMEDRIVE',
    'HOMEPATH|APPDATA|LOCALAPPDATA|PROGRAMDATA|ALLUSERSPROFILE|PUBLIC|NUMBER_OF_PROCESSORS',
    'PROCESSOR_.+|(?:COMMON)?PROGRAM(?:FILES|W6432).*',
  ].join('|')})$`,
  'i'
);

/** Credentials among them, e.g. `npm_config_//registry…:_authToken`. */
const CREDENTIAL =
  /^(?!COREPACK_INTEGRITY_KEYS$).*(?:AUTH|TOKEN|PASSW|SECRET|IDENT|CREDENTIAL|_KEY)/i;

/** Frameworks put these into the files they send to browsers, so they are no secrets. */
const PUBLIC = /^(?:NEXT_PUBLIC|NUXT_PUBLIC|EXPO_PUBLIC|PUBLIC|VITE|REACT_APP|VUE_APP|GATSBY)_/;

/** Set by the shell, systemd or orkify. Not worth a mention when they are left out. */
const NOISE = /^(?:_|SHLVL|OLDPWD|INVOCATION_ID|JOURNAL_STREAM|SYSTEMD_.+|ORKIFY_.+)$/;

export interface CommandEnv {
  env: Record<string, string>;
  /** Listed in orkify.yml, but neither a secret nor set on the server. */
  missing: string[];
  /** Names of project secrets the command does not get. */
  withheldSecrets: string[];
  /** The same for variables of the server. */
  withheldServer: string[];
}

function listedNames(step: 'build' | 'install', settings: DeploySettings): string[] {
  const field = `${step}Secrets` as const;
  const list: unknown = settings[field] ?? [];
  if (!Array.isArray(list) || list.some((name) => typeof name !== 'string')) {
    throw new Error(`deploy.${field} in orkify.yml must be a list of names`);
  }
  return list as string[];
}

/**
 * Environment of the install or build command. These run code of every dependency,
 * so they get the secrets that orkify.yml lists for the step, and no others.
 *
 * This keeps secrets away from scripts that read their environment. It is no sandbox:
 * the commands run as the same user as the apps.
 */
export function commandEnv(
  step: 'build' | 'install',
  settings: DeploySettings,
  secrets: Record<string, string>,
  serverEnv: NodeJS.ProcessEnv
): CommandEnv {
  const listed = new Set(listedNames(step, settings));
  const buildEnv = textEnv(settings.buildEnv ?? {});
  const server = childEnv(serverEnv);
  const project = childEnv(secrets);

  const passed = (name: string) => listed.has(name) || PUBLIC.test(name);
  const pick = (env: Record<string, string>, test: (name: string) => boolean) =>
    Object.fromEntries(Object.entries(env).filter(([name]) => test(name)));
  const env = {
    ...pick(server, (name) => passed(name) || (SYSTEM.test(name) && !CREDENTIAL.test(name))),
    ...pick(project, passed),
    ...buildEnv,
  };

  // NODE_ENV: with "production", npm would skip the devDependencies that builds need
  const withheld = (names: string[]) =>
    names.filter((name) => !Object.hasOwn(env, name) && name !== 'NODE_ENV').sort();
  return {
    env,
    missing: [...listed].filter((name) => !Object.hasOwn(env, name)).sort(),
    withheldSecrets: withheld(Object.keys(project)),
    withheldServer: withheld(
      Object.keys(server).filter((name) => !Object.hasOwn(project, name) && !NOISE.test(name))
    ),
  };
}
