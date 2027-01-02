import { printable } from '../sanitize.js';

/**
 * Environment variables that decide which code a program runs, or whom it trusts. In the dashboard,
 * editing secrets takes less permission than starting a deploy, so a secret must not
 * be able to bring code with it. The server itself and orkify.yml can still set them.
 *
 * These are the known names. No list of them can be complete.
 * Compared without case, as Windows and npm (`npm_config_*`) do.
 */
const BLOCKED = new RegExp(
  `^(?:${[
    // Node.js and its frameworks
    'NODE_OPTIONS|NODE_PATH|NODE_REPL_EXTERNAL_MODULE|NODE_COMPILE_CACHE|__NEXT_PRIVATE_.+|NEXT_PRIVATE_MINIMAL_MODE',
    'NODE_CHANNEL_.+|NODE_UNIQUE_ID|NODE_REDIRECT_WARNINGS|NODE_V8_COVERAGE|TS_NODE_.+',
    'NODE_TLS_REJECT_UNAUTHORIZED|NAPI_RS_NATIVE_LIBRARY_PATH|ESBUILD_BINARY_PATH',
    'PRISMA_(?:QUERY|SCHEMA|MIGRATION|INTROSPECTION|FMT)_(?:ENGINE_)?(?:BINARY|LIBRARY)',
    // Libraries loaded into every program. Not all of LD_*: LD_SDK_KEY is LaunchDarkly
    'LD_(?:PRELOAD|LIBRARY_PATH|AUDIT|DEBUG|DEBUG_OUTPUT|PROFILE|PROFILE_OUTPUT|ORIGIN_PATH)',
    'LD_(?:BIND_NOW|BIND_NOT|DYNAMIC_WEAK|HWCAP_MASK|ASSUME_KERNEL|USE_LOAD_BIAS|SHOW_AUXV)',
    'LD_(?:TRACE_LOADED_OBJECTS|VERBOSE|WARN|PREFER_MAP_32BIT_EXEC|ELF_HINTS_PATH)',
    'LD_(?:LIBMAP|32_).*|DYLD_.+|GCONV_PATH|GLIBC_TUNABLES|OPENSSL_(?:CONF|ENGINES|MODULES)',
    // Where programs and their settings are found
    'PATH|PATHEXT|COMSPEC|SHELL|HOME|USERPROFILE|XDG_.+|CURL_HOME|WGETRC',
    'SYSTEMROOT|WINDIR|PSMODULEPATH|APPDATA|LOCALAPPDATA',
    '(?:NVM|FNM|ASDF|MISE|VOLTA)_.+|PNPM_HOME|N_PREFIX|BUN_INSTALL',
    // Shells, and commands that other programs run
    'BASH_ENV|BASH_FUNC_.+|SHELLOPTS|BASHOPTS|PS4|ZDOTDIR|BROWSER|EDITOR|VISUAL|PAGER|MANPAGER',
    'LESSOPEN|LESSCLOSE|TAR_OPTIONS|RSYNC_RSH|SSH_ASKPASS',
    'GIT_(?:ALLOW_PROTOCOL|ASKPASS|COMMON_DIR|CONFIG.*|DIR|EDITOR|EXEC_PATH|EXTERNAL_DIFF)',
    'GIT_(?:PAGER|PROXY_COMMAND|SEQUENCE_EDITOR|SSH|SSH_COMMAND|TEMPLATE_DIR|WORK_TREE)',
    // Package managers and compilers
    'P?NPM_CONFIG_.+|COREPACK_(?!NPM_(?:TOKEN|USERNAME|PASSWORD)$).+',
    'YARN_(?!NPM_AUTH_).+|BUN_OPTIONS|BUN_CONFIG_(?!TOKEN$).+|BUN_INSPECT.*',
    'MAKEFLAGS|MAKEFILES|GOFLAGS|RUSTC|(?:CARGO_BUILD_)?RUSTC_(?:WORKSPACE_)?WRAPPER|CC|CXX',
    // Other languages
    'PYTHON(?!(?:UNBUFFERED|DONTWRITEBYTECODE|HASHSEED|IOENCODING|UTF8)$).+',
    'PERL5(?:DB|LIB|OPT)|PERLLIB|RUBY(?:LIB|OPT)|GEM_(?:HOME|PATH)|BUNDLE_GEMFILE|LUA_INIT.*',
    '_?JAVA_(?:TOOL_)?OPTIONS|JDK_JAVA_OPTIONS|CLASSPATH|PHPRC|PHP_INI_SCAN_DIR',
    'DOTNET_STARTUP_HOOKS|CORECLR_.+',
    // Settings files that can name a command to run
    'AWS_CONFIG_FILE|AWS_SHARED_CREDENTIALS_FILE',
    // How orkify starts the app
    'ORKIFY_(?:ARGS|SCRIPT|CLUSTER_MODE|STICKY.*)',
  ].join('|')})$`,
  'i'
);

/**
 * On Linux, the environment can be read as a file. A variable with the path of a
 * settings file would then read settings from the values of the other secrets.
 */
const isEnvironFile = (value: string) =>
  /\/(?:proc|dev)\//.test(value) && /\/environ\b/.test(value);

// Name and value are joined with "=" for the new program, so a name that contains
// one would set another variable than the one that was checked
const VALID_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** What a server accepts from the dashboard, or a CI key. Never for the dashboard to know or set. */
const OWN_SETTINGS =
  /^ORKIFY_(?:REMOTE_DEPLOYS|ALLOW_SECRET_ENV|DEPLOY_VERIFY_KEYS|DEPLOY_SIGNING_KEY)$/i;
/** Linux starts no program with a longer variable, or with far more than this in total. */
const MAX_VARIABLE = 128 * 1024 - 1;
const MAX_TOTAL = 1024 * 1024;

const sizeOf = (name: string, value: string) => Buffer.byteLength(name) + Buffer.byteLength(value);

function isUsable(name: string, value: unknown): boolean {
  if (typeof value !== 'string' || !VALID_NAME.test(name)) return false;
  return !value.includes('\0') && sizeOf(name, value) + 1 < MAX_VARIABLE;
}

/** Names for a message: on one line, and not too many. */
function quote(names: string[]): string {
  const shown = names.slice(0, 5).map((name) => {
    const text = printable(name.slice(0, 40)).replaceAll(/\s/g, ' ');
    return name.length > 40 ? `${text}…` : text || '(empty)';
  });
  const more = names.length - shown.length;
  return shown.join(', ') + (more > 0 ? ` and ${more} more` : '');
}

/** Names of project secrets that are blocked and not allowed by the server. */
export function blockedSecretEnv(secrets: Record<string, string>): string[] {
  const allowed = new Set(
    (process.env.ORKIFY_ALLOW_SECRET_ENV ?? '').split(/[\s,]+/).map((name) => name.toUpperCase())
  );
  return Object.keys(secrets).filter(
    (name) =>
      OWN_SETTINGS.test(name) ||
      ((BLOCKED.test(name) || isEnvironFile(String(secrets[name]))) &&
        !allowed.has(name.toUpperCase()))
  );
}

/** Which secrets cannot be passed on, and a sentence for each reason. */
function findProblems(secrets: Record<string, string>): { names: string[]; reasons: string[] } {
  const unusable = Object.keys(secrets).filter((name) => !isUsable(name, secrets[name]));
  const blocked = blockedSecretEnv(secrets).filter((name) => !unusable.includes(name));
  const reasons: string[] = [];
  if (unusable.length > 0) {
    reasons.push(
      `These project secrets cannot be used as environment variables: ${quote(unusable)}`
    );
  }
  const own = blocked.filter((name) => OWN_SETTINGS.test(name));
  if (own.length > 0) {
    reasons.push(
      `These are settings of orkify and no project secrets: ${quote(own)}. Remove them from the dashboard`
    );
  }
  const others = blocked.filter((name) => !own.includes(name));
  if (others.length > 0) {
    reasons.push(
      `These project secrets can change how programs run and are blocked: ${quote(others)}. ` +
        `Remove them from the dashboard, or add their names to ORKIFY_ALLOW_SECRET_ENV on the server`
    );
  }
  return { names: [...unusable, ...blocked], reasons };
}

/** For a deploy: throws, so that the running version stays and the reason is seen. */
export function refuseBlockedEnv(secrets: Record<string, string>): void {
  const { reasons } = findProblems(secrets);
  if (reasons.length > 0) throw new Error(reasons.join('. '));
  const total = Object.entries(secrets).reduce((sum, [k, v]) => sum + sizeOf(k, v), 0);
  if (total > MAX_TOTAL) {
    throw new Error('The project secrets are too large together to start a program with them');
  }
}

/** For a restart: refusing would take the site down, so the app starts without them. */
export function withoutBlockedEnv(secrets: Record<string, string> = {}): {
  secrets: Record<string, string>;
  warning?: string;
} {
  const { names, reasons } = findProblems(secrets);
  if (names.length === 0) return { secrets };
  const warning = `Left out these project secrets. ${reasons.join('. ')}`;
  console.warn(`[deploy] ${warning}`);
  const left = new Set(names);
  return {
    secrets: Object.fromEntries(Object.entries(secrets).filter(([name]) => !left.has(name))),
    warning,
  };
}
