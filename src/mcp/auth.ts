import type { OAuthTokenVerifier } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, statSync, unwatchFile, watchFile, writeFileSync } from 'node:fs';
import { BlockList, isIP, isIPv4 } from 'node:net';
import { dirname } from 'node:path';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';
import type { ConfigStore } from '../config/ConfigStore.js';
import { MCP_CONFIG_FILE, MCP_TOKEN_PREFIX } from '../constants.js';
import { mkdirPrivate, PRIVATE_FILE_MODE } from '../private-files.js';

/**
 * Valid MCP tool names — kept in sync with tools registered in server.ts.
 */
export const TOOL_NAMES = [
  'list',
  'logs',
  'snap',
  'listAllUsers',
  'up',
  'down',
  'restart',
  'reload',
  'delete',
  'restore',
  'kill',
] as const;

// Zod schemas

const mcpKeySchema = z.object({
  name: z.string().min(1),
  token: z.string().startsWith(MCP_TOKEN_PREFIX),
  tools: z.array(z.string()),
  allowedIps: z.array(z.string()).optional(),
});

const mcpConfigSchema = z.object({
  keys: z.array(mcpKeySchema).default([]),
  /** Host names clients use to reach the HTTP server, e.g. behind a reverse proxy. */
  allowedHosts: z.array(z.string()).optional(),
  /** Browser origins that may call the HTTP server, in addition to `--cors`. */
  allowedOrigins: z.array(z.string()).optional(),
});

export type McpConfig = z.infer<typeof mcpConfigSchema>;
export type McpKey = z.infer<typeof mcpKeySchema>;

// In-memory config cache
let cachedConfig: McpConfig | null = null;
/** Running HTTP servers, which need the file to be watched. */
let watchers = 0;
let handlesSighup = false;

/**
 * Load and validate the MCP config from ~/.orkify/mcp.yml.
 * Returns cached version if available; cache is invalidated on SIGHUP or file change.
 */
export function loadMcpConfig(configPath: string = MCP_CONFIG_FILE): McpConfig {
  if (cachedConfig && configPath === MCP_CONFIG_FILE) return cachedConfig;

  let raw: unknown;
  try {
    const content = readFileSync(configPath, 'utf8');
    raw = parseYaml(content) ?? {}; // an empty file has no keys
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      const empty = { keys: [] };
      if (configPath === MCP_CONFIG_FILE) cachedConfig = empty;
      return empty;
    }
    throw err;
  }

  const config = mcpConfigSchema.parse(raw);
  const names = config.keys.map((k) => k.name);
  for (const name of new Set(names.filter((n, i) => names.indexOf(n) !== i))) {
    console.error(
      `Warning: ${configPath} has more than one key named "${name}". ` +
        'Each key keeps its own tools and allowedIps; rename them to tell them apart.'
    );
  }
  if (configPath === MCP_CONFIG_FILE) cachedConfig = config;
  return config;
}

function forgetConfig(): void {
  cachedConfig = null;
}

function onSighup(): void {
  forgetConfig();
  console.error('MCP config cache cleared (SIGHUP)');
}

/**
 * Watch the config file for changes for as long as an HTTP server runs, and reload it
 * on SIGHUP. Returns a function that ends the watching and forgets the keys.
 */
export function startConfigWatcher(): () => void {
  // Stays: without a handler, the signal would end the daemon
  if (!handlesSighup) process.on('SIGHUP', onSighup);
  handlesSighup = true;

  if (watchers++ === 0) {
    // watchFile uses stat polling, so it works even if the file doesn't exist
    // yet — the callback fires when the file is created.
    watchFile(MCP_CONFIG_FILE, { interval: 2000 }, forgetConfig);
  }

  let active = true;
  return () => {
    if (!active) return;
    active = false;
    if (--watchers > 0) return;
    unwatchFile(MCP_CONFIG_FILE, forgetConfig);
    forgetConfig();
  };
}

interface KeyRules {
  name: string;
  tools: string[];
  allowedIps?: string[];
}

/**
 * Turn the keys a token matched into its auth context. Everything a request may do
 * comes from here, so it always belongs to the presented token, never to another
 * key with the same name.
 */
function authInfoForToken(token: string, matches: KeyRules[]): AuthInfo {
  if (matches.length === 0) throw new InvalidTokenError('Invalid or unknown token');

  const [key] = matches;
  const rules = ({ tools, allowedIps }: KeyRules) => JSON.stringify([tools, allowedIps ?? []]);
  if (matches.some((other) => rules(other) !== rules(key))) {
    console.error(
      `MCP key "${key.name}" refused: its token is configured more than once with different rules`
    );
    throw new InvalidTokenError('Token is configured more than once with different rules');
  }

  return {
    token,
    clientId: key.name,
    scopes: key.tools,
    // Static tokens don't expire — this satisfies the AuthInfo interface.
    expiresAt: Math.floor(Date.now() / 1000) + 365 * 24 * 3600,
    extra: { allowedIps: key.allowedIps },
  };
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

/**
 * Token verifier that reads keys from the local YAML config.
 * Implements the MCP SDK's OAuthTokenVerifier interface.
 */
export class LocalConfigVerifier implements OAuthTokenVerifier {
  private configPath: string;

  constructor(configPath: string = MCP_CONFIG_FILE) {
    this.configPath = configPath;
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const { keys } = loadMcpConfig(this.configPath);
    return authInfoForToken(
      token,
      keys.filter((key) => timingSafeStringEqual(token, key.token))
    );
  }
}

/**
 * Token verifier that reads keys from the remote ProjectConfig via ConfigStore.
 * Matches tokens by SHA-256 hash (the dashboard stores hashes, not raw tokens).
 */
export class RemoteConfigVerifier implements OAuthTokenVerifier {
  constructor(private configStore: ConfigStore) {}

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const hash = createHash('sha256').update(token).digest('hex');
    const matches = this.configStore
      .getMcpConfig()
      .keys.filter((key) => timingSafeStringEqual(hash, key.key_hash))
      .map(({ name, tools, allowed_ips }) => ({ name, tools, allowedIps: allowed_ips }));
    return authInfoForToken(token, matches);
  }
}

/**
 * Generate a new MCP token: prefix + 48 hex chars (24 random bytes).
 */
export function generateToken(): string {
  return MCP_TOKEN_PREFIX + randomBytes(24).toString('hex');
}

/**
 * Append a new key to the MCP config file.
 * Creates the file with 0o600 permissions if it doesn't exist.
 * Throws if a key with the same name exists, or if the existing file cannot be read.
 */
export function appendKeyToConfig(key: McpKey, configPath: string = MCP_CONFIG_FILE): void {
  mkdirPrivate(dirname(configPath));

  let config: McpConfig;
  try {
    config = loadMcpConfig(configPath);
  } catch (err) {
    // Writing the file now would lose the keys that are in it. Only the first line of
    // the YAML error: the lines after it quote the file, which contains tokens.
    const reason =
      err instanceof z.ZodError ? z.prettifyError(err) : (err as Error).message.split('\n')[0];
    throw new Error(
      `${configPath} cannot be read and was not changed. Repair it or move it away, then try again.\n${reason}`,
      { cause: err }
    );
  }

  if (config.keys.some((k) => k.name === key.name)) {
    throw new Error(`A key named "${key.name}" already exists. Choose another name with --name.`);
  }
  config.keys.push(key);

  const yaml = stringifyYaml(config);

  if (!existsSync(configPath)) {
    // Create with restrictive permissions (owner-only)
    writeFileSync(configPath, yaml, { mode: PRIVATE_FILE_MODE });
  } else {
    writeFileSync(configPath, yaml);
  }

  // Invalidate cache so next load picks up the new key
  if (configPath === MCP_CONFIG_FILE) {
    cachedConfig = null;
  }
}

/**
 * Warn to stderr if the MCP config file has permissions more open than 0600.
 * Skipped on Windows where Unix mode bits don't apply.
 */
export function warnIfConfigInsecure(configPath: string = MCP_CONFIG_FILE): void {
  if (process.platform === 'win32') return;
  try {
    const mode = statSync(configPath).mode & 0o777;
    if (mode !== 0o600) {
      console.error(
        `Warning: ${configPath} has mode 0${mode.toString(8)} — expected 0600. ` +
          'Other users may be able to read your MCP tokens.'
      );
    }
  } catch {
    // File doesn't exist or can't stat — nothing to warn about
  }
}

/**
 * Strip the `::ffff:` prefix from IPv4-mapped IPv6 addresses.
 * Express may report `::ffff:127.0.0.1` for IPv4 clients.
 */
export function normalizeIp(ip: string): string {
  if (ip.startsWith('::ffff:')) {
    const v4 = ip.slice(7);
    if (isIPv4(v4)) return v4;
  }
  return ip;
}

/** Split an allowlist entry (an IP address or a CIDR range). Null if it is neither. */
export function parseIpEntry(entry: string): null | { address: string; prefix?: number } {
  const [address, bits, ...rest] = entry.split('/');
  const family = isIP(address);
  if (!family || rest.length > 0) return null;
  if (bits === undefined) return { address };

  const prefix = Number(bits);
  if (!/^\d+$/.test(bits) || prefix > (family === 4 ? 32 : 128)) return null;
  return { address, prefix };
}

/**
 * Check if a client IP is allowed by the key's `allowedIps` list.
 * Returns `true` if `allowedIps` is absent or empty (all IPs allowed).
 * Entries that are not an IP or CIDR range match nothing.
 * Uses Node.js `BlockList` as an allowlist — `check()` returns `true` for listed IPs.
 */
export function isIpAllowed(clientIp: string, allowedIps?: string[]): boolean {
  if (!allowedIps || allowedIps.length === 0) return true;

  const normalized = normalizeIp(clientIp);
  const list = new BlockList();

  for (const entry of allowedIps) {
    const parsed = parseIpEntry(entry);
    if (!parsed) continue;
    const type = isIPv4(parsed.address) ? 'ipv4' : 'ipv6';
    if (parsed.prefix === undefined) list.addAddress(parsed.address, type);
    else list.addSubnet(parsed.address, parsed.prefix, type);
  }

  const type = isIPv4(normalized) ? 'ipv4' : 'ipv6';
  return list.check(normalized, type);
}
