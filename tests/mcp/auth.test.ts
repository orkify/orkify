import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { createHash } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { stringify as stringifyYaml } from 'yaml';
import type { ConfigStore } from '../../src/config/ConfigStore.js';
import { MCP_TOKEN_PREFIX } from '../../src/constants.js';
import {
  appendKeyToConfig,
  generateToken,
  isIpAllowed,
  loadMcpConfig,
  LocalConfigVerifier,
  normalizeIp,
  parseIpEntry,
  RemoteConfigVerifier,
  TOOL_NAMES,
  warnIfConfigInsecure,
} from '../../src/mcp/auth.js';
import { checkToolAccess } from '../../src/mcp/server.js';

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'orkify-mcp-test-'));
});

afterAll(() => {
  // Clean up all temp dirs created during tests
  try {
    rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

// ---------------------------------------------------------------------------
// Config loading
// ---------------------------------------------------------------------------
describe('loadMcpConfig', () => {
  it('parses a valid YAML config', () => {
    const configPath = join(tmpDir, 'mcp.yml');
    const yaml = stringifyYaml({
      keys: [
        {
          name: 'test-key',
          token: `${MCP_TOKEN_PREFIX}${'ab'.repeat(24)}`,
          tools: ['list', 'logs'],
        },
      ],
    });
    writeFileSync(configPath, yaml);

    const config = loadMcpConfig(configPath);
    expect(config.keys).toHaveLength(1);
    expect(config.keys[0].name).toBe('test-key');
    expect(config.keys[0].tools).toEqual(['list', 'logs']);
  });

  it('returns empty keys array when file is missing', () => {
    const configPath = join(tmpDir, 'nonexistent.yml');
    const config = loadMcpConfig(configPath);
    expect(config.keys).toEqual([]);
  });

  it('rejects token without the required prefix', () => {
    const configPath = join(tmpDir, 'bad-prefix.yml');
    writeFileSync(
      configPath,
      stringifyYaml({
        keys: [{ name: 'bad', token: 'wrong_prefix_abc123', tools: ['*'] }],
      })
    );

    expect(() => loadMcpConfig(configPath)).toThrow();
  });

  it('handles empty keys array', () => {
    const configPath = join(tmpDir, 'empty.yml');
    writeFileSync(configPath, stringifyYaml({ keys: [] }));
    const config = loadMcpConfig(configPath);
    expect(config.keys).toEqual([]);
  });

  it('handles empty YAML file (defaults to empty keys)', () => {
    const configPath = join(tmpDir, 'empty-file.yml');
    writeFileSync(configPath, '{}\n');
    const config = loadMcpConfig(configPath);
    expect(config.keys).toEqual([]);
  });

  it('rejects key with empty name', () => {
    const configPath = join(tmpDir, 'empty-name.yml');
    writeFileSync(
      configPath,
      stringifyYaml({
        keys: [{ name: '', token: `${MCP_TOKEN_PREFIX}${'ab'.repeat(24)}`, tools: ['*'] }],
      })
    );

    expect(() => loadMcpConfig(configPath)).toThrow();
  });
});

// ---------------------------------------------------------------------------
// LocalConfigVerifier
// ---------------------------------------------------------------------------
describe('LocalConfigVerifier', () => {
  function writeConfig(keys: Array<{ name: string; token: string; tools: string[] }>): string {
    const configPath = join(
      tmpDir,
      `config-${Date.now()}-${Math.random().toString(36).slice(2)}.yml`
    );
    writeFileSync(configPath, stringifyYaml({ keys }));
    return configPath;
  }

  it('accepts a matching token and returns correct AuthInfo', async () => {
    const token = `${MCP_TOKEN_PREFIX}${'cd'.repeat(24)}`;
    const configPath = writeConfig([{ name: 'my-key', token, tools: ['list', 'logs'] }]);

    const verifier = new LocalConfigVerifier(configPath);
    const info = await verifier.verifyAccessToken(token);

    expect(info.clientId).toBe('my-key');
    expect(info.scopes).toEqual(['list', 'logs']);
    expect(info.token).toBe(token);
    expect(info.expiresAt).toBeGreaterThan(Math.floor(Date.now() / 1000));
  });

  it('rejects a non-matching token', async () => {
    const token = `${MCP_TOKEN_PREFIX}${'aa'.repeat(24)}`;
    const configPath = writeConfig([{ name: 'key', token, tools: ['*'] }]);

    const verifier = new LocalConfigVerifier(configPath);
    await expect(
      verifier.verifyAccessToken(`${MCP_TOKEN_PREFIX}${'bb'.repeat(24)}`)
    ).rejects.toThrow(InvalidTokenError);
  });

  it('rejects an empty token', async () => {
    const token = `${MCP_TOKEN_PREFIX}${'cc'.repeat(24)}`;
    const configPath = writeConfig([{ name: 'key', token, tools: ['*'] }]);

    const verifier = new LocalConfigVerifier(configPath);
    await expect(verifier.verifyAccessToken('')).rejects.toThrow(InvalidTokenError);
  });

  it('handles multiple keys and matches the correct one', async () => {
    const token1 = `${MCP_TOKEN_PREFIX}${'11'.repeat(24)}`;
    const token2 = `${MCP_TOKEN_PREFIX}${'22'.repeat(24)}`;
    const configPath = writeConfig([
      { name: 'key-one', token: token1, tools: ['list'] },
      { name: 'key-two', token: token2, tools: ['*'] },
    ]);

    const verifier = new LocalConfigVerifier(configPath);
    const info = await verifier.verifyAccessToken(token2);
    expect(info.clientId).toBe('key-two');
    expect(info.scopes).toEqual(['*']);
  });

  it('rejects token with wrong length (timing-safe)', async () => {
    const token = `${MCP_TOKEN_PREFIX}${'dd'.repeat(24)}`;
    const configPath = writeConfig([{ name: 'key', token, tools: ['*'] }]);

    const verifier = new LocalConfigVerifier(configPath);
    // Shorter token
    await expect(verifier.verifyAccessToken(`${MCP_TOKEN_PREFIX}short`)).rejects.toThrow(
      InvalidTokenError
    );
  });
});

// ---------------------------------------------------------------------------
// checkToolAccess
// ---------------------------------------------------------------------------
describe('checkToolAccess', () => {
  it('allows all tools when no authInfo (stdio mode)', () => {
    const result = checkToolAccess('list');
    expect(result.allowed).toBe(true);
  });

  it('allows all tools when scopes include "*"', () => {
    const authInfo: AuthInfo = {
      token: 'test',
      clientId: 'admin',
      scopes: ['*'],
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    };
    expect(checkToolAccess('list', authInfo).allowed).toBe(true);
    expect(checkToolAccess('up', authInfo).allowed).toBe(true);
    expect(checkToolAccess('delete', authInfo).allowed).toBe(true);
  });

  it('allows tools in the scopes list', () => {
    const authInfo: AuthInfo = {
      token: 'test',
      clientId: 'reader',
      scopes: ['list', 'logs'],
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    };
    expect(checkToolAccess('list', authInfo).allowed).toBe(true);
    expect(checkToolAccess('logs', authInfo).allowed).toBe(true);
  });

  it('blocks tools not in the scopes list', () => {
    const authInfo: AuthInfo = {
      token: 'test',
      clientId: 'reader',
      scopes: ['list', 'logs'],
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    };

    const result = checkToolAccess('up', authInfo);
    expect(result.allowed).toBe(false);
    if (!result.allowed) {
      expect(result.error.isError).toBe(true);
      const text = result.error.content[0].text;
      expect(text).toContain('FORBIDDEN');
      expect(text).toContain('reader');
      expect(text).toContain('up');
    }
  });

  it('blocks delete, kill, restart for read-only key', () => {
    const authInfo: AuthInfo = {
      token: 'test',
      clientId: 'monitor',
      scopes: ['list', 'logs'],
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    };
    expect(checkToolAccess('delete', authInfo).allowed).toBe(false);
    expect(checkToolAccess('kill', authInfo).allowed).toBe(false);
    expect(checkToolAccess('restart', authInfo).allowed).toBe(false);
    expect(checkToolAccess('up', authInfo).allowed).toBe(false);
    expect(checkToolAccess('down', authInfo).allowed).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Token generation
// ---------------------------------------------------------------------------
describe('generateToken', () => {
  it('has the correct prefix', () => {
    const token = generateToken();
    expect(token.startsWith(MCP_TOKEN_PREFIX)).toBe(true);
  });

  it('is the correct length (prefix + 48 hex chars)', () => {
    const token = generateToken();
    expect(token.length).toBe(MCP_TOKEN_PREFIX.length + 48);
  });

  it('produces unique tokens on each call', () => {
    const tokens = new Set(Array.from({ length: 20 }, () => generateToken()));
    expect(tokens.size).toBe(20);
  });

  it('contains only hex characters after the prefix', () => {
    const token = generateToken();
    const hex = token.slice(MCP_TOKEN_PREFIX.length);
    expect(hex).toMatch(/^[0-9a-f]+$/);
  });
});

// ---------------------------------------------------------------------------
// TOOL_NAMES
// ---------------------------------------------------------------------------
describe('TOOL_NAMES', () => {
  it('contains all expected tool names', () => {
    expect(TOOL_NAMES).toContain('list');
    expect(TOOL_NAMES).toContain('logs');
    expect(TOOL_NAMES).toContain('up');
    expect(TOOL_NAMES).toContain('down');
    expect(TOOL_NAMES).toContain('restart');
    expect(TOOL_NAMES).toContain('reload');
    expect(TOOL_NAMES).toContain('delete');
    expect(TOOL_NAMES).toContain('restore');
    expect(TOOL_NAMES).toContain('snap');
    expect(TOOL_NAMES).toContain('listAllUsers');
    expect(TOOL_NAMES).toContain('kill');
    expect(TOOL_NAMES).toHaveLength(11);
  });
});

// ---------------------------------------------------------------------------
// appendKeyToConfig
// ---------------------------------------------------------------------------
describe('appendKeyToConfig', () => {
  it('creates config file if missing', () => {
    const configPath = join(tmpDir, 'new-config.yml');
    const token = generateToken();
    appendKeyToConfig({ name: 'new-key', token, tools: ['*'] }, configPath);

    const config = loadMcpConfig(configPath);
    expect(config.keys).toHaveLength(1);
    expect(config.keys[0].name).toBe('new-key');
  });

  it('appends to existing config', () => {
    const configPath = join(tmpDir, 'append.yml');
    const token1 = generateToken();
    const token2 = generateToken();

    appendKeyToConfig({ name: 'key-1', token: token1, tools: ['list'] }, configPath);
    appendKeyToConfig({ name: 'key-2', token: token2, tools: ['*'] }, configPath);

    const config = loadMcpConfig(configPath);
    expect(config.keys).toHaveLength(2);
    expect(config.keys[0].name).toBe('key-1');
    expect(config.keys[1].name).toBe('key-2');
  });

  it('refuses a name that is already in use and leaves the file alone', () => {
    const configPath = join(tmpDir, 'duplicate.yml');
    appendKeyToConfig({ name: 'default', token: generateToken(), tools: ['list'] }, configPath);
    const before = readFileSync(configPath, 'utf8');

    expect(() =>
      appendKeyToConfig({ name: 'default', token: generateToken(), tools: ['*'] }, configPath)
    ).toThrow('already exists');
    expect(readFileSync(configPath, 'utf8')).toBe(before);
  });

  it.skipIf(process.platform === 'win32')('creates a private directory and file', () => {
    const dir = join(tmpDir, 'home', '.orkify');
    const configPath = join(dir, 'mcp.yml');
    const umask = process.umask(0o002);
    try {
      appendKeyToConfig({ name: 'first', token: generateToken(), tools: ['*'] }, configPath);
    } finally {
      process.umask(umask);
    }
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(configPath).mode & 0o777).toBe(0o600);
  });

  it.each([
    ['is not YAML', (yaml: string) => `${yaml}  broken: [\n`],
    ['has a mistake in a key', (yaml: string) => yaml.replace('tools:', 'tool:')],
    ['is something else', (yaml: string) => JSON.stringify(yaml)],
  ])('refuses a file that %s and leaves it alone', (_, damage) => {
    const configPath = join(tmpDir, 'damaged.yml');
    const token = generateToken();
    const damaged = damage(stringifyYaml({ keys: [{ name: 'old', token, tools: ['list'] }] }));
    writeFileSync(configPath, damaged);

    let message = '';
    try {
      appendKeyToConfig({ name: 'new', token: generateToken(), tools: ['*'] }, configPath);
    } catch (err) {
      ({ message } = err as Error);
    }
    expect(message).toContain(`${configPath} cannot be read and was not changed`);
    expect(message).not.toContain(token);
    expect(readFileSync(configPath, 'utf8')).toBe(damaged);
  });

  it.each(['', '# no keys yet\n'])('accepts a file without content: %j', (content) => {
    const configPath = join(tmpDir, 'empty.yml');
    writeFileSync(configPath, content);
    appendKeyToConfig({ name: 'first', token: generateToken(), tools: ['*'] }, configPath);
    expect(loadMcpConfig(configPath).keys.map((k) => k.name)).toEqual(['first']);
  });

  it('keeps the host and origin settings of the file', () => {
    const configPath = join(tmpDir, 'settings.yml');
    const settings = { allowedHosts: ['mcp.test'], allowedOrigins: ['https://app.test'] };
    writeFileSync(configPath, stringifyYaml({ ...settings, keys: [] }));
    appendKeyToConfig({ name: 'key', token: generateToken(), tools: ['*'] }, configPath);

    expect(loadMcpConfig(configPath)).toMatchObject(settings);
  });
});

// ---------------------------------------------------------------------------
// Rules belong to the token
// ---------------------------------------------------------------------------
describe('keys with the same name', () => {
  const open = { name: 'default', token: `${MCP_TOKEN_PREFIX}${'0a'.repeat(24)}`, tools: ['*'] };
  const restricted = {
    name: 'default',
    token: `${MCP_TOKEN_PREFIX}${'0b'.repeat(24)}`,
    tools: ['list'],
    allowedIps: ['10.99.0.0/16'],
  };

  /** Both verifiers, loaded with the same keys. */
  function verifiers(keys: Array<typeof open & { allowedIps?: string[] }>) {
    const configPath = join(tmpDir, 'same-name.yml');
    writeFileSync(configPath, stringifyYaml({ keys }));
    const remoteKeys = keys.map((key) => ({
      name: key.name,
      key_hash: createHash('sha256').update(key.token).digest('hex'),
      tools: key.tools,
      allowed_ips: key.allowedIps ?? [],
    }));
    const store = { getMcpConfig: () => ({ enabled: true, keys: remoteKeys }) };
    return [
      new LocalConfigVerifier(configPath),
      new RemoteConfigVerifier(store as unknown as ConfigStore),
    ];
  }

  it.each([
    ['open key first', [open, restricted]],
    ['restricted key first', [restricted, open]],
  ])('each token keeps its own rules (%s)', async (_order, keys) => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const verifier of verifiers(keys)) {
      const openInfo = await verifier.verifyAccessToken(open.token);
      expect(openInfo.scopes).toEqual(['*']);
      expect(isIpAllowed('127.0.0.1', openInfo.extra?.allowedIps as string[])).toBe(true);

      const info = await verifier.verifyAccessToken(restricted.token);
      expect(info.scopes).toEqual(['list']);
      expect(info.extra?.allowedIps).toEqual(['10.99.0.0/16']);
    }
    expect(spy.mock.calls.flat().join()).toContain('more than one key named "default"');
    spy.mockRestore();
  });

  it('refuses a token that is listed twice with different rules', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const verifier of verifiers([open, { ...restricted, token: open.token }])) {
      await expect(verifier.verifyAccessToken(open.token)).rejects.toThrow('more than once');
    }
    for (const verifier of verifiers([open, { ...open }])) {
      expect((await verifier.verifyAccessToken(open.token)).scopes).toEqual(['*']);
    }
    spy.mockRestore();
  });
});

describe('parseIpEntry', () => {
  it('accepts addresses and CIDR ranges', () => {
    expect(parseIpEntry('10.0.0.1')).toEqual({ address: '10.0.0.1' });
    expect(parseIpEntry('10.0.0.0/8')).toEqual({ address: '10.0.0.0', prefix: 8 });
    expect(parseIpEntry('fd00::/8')).toEqual({ address: 'fd00::', prefix: 8 });
  });

  it.each(['', 'example.test', '10.0.0.0/', '10.0.0.0/33', '10.0.0.0/x', '10.0.0.0/8/8', '::/129'])(
    'refuses %j, which then matches no address',
    (entry) => {
      expect(parseIpEntry(entry)).toBeNull();
      expect(isIpAllowed('127.0.0.1', [entry])).toBe(false);
    }
  );
});

// ---------------------------------------------------------------------------
// warnIfConfigInsecure
// ---------------------------------------------------------------------------
describe('warnIfConfigInsecure', () => {
  it.skipIf(process.platform === 'win32')('warns when permissions are too open', () => {
    const configPath = join(tmpDir, 'insecure.yml');
    writeFileSync(configPath, stringifyYaml({ keys: [] }), { mode: 0o644 });

    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    warnIfConfigInsecure(configPath);

    expect(spy).toHaveBeenCalledOnce();
    expect(spy.mock.calls[0][0]).toContain('mode 0644');
    expect(spy.mock.calls[0][0]).toContain('expected 0600');
    spy.mockRestore();
  });

  it.skipIf(process.platform === 'win32')('does not warn when permissions are correct', () => {
    const configPath = join(tmpDir, 'secure.yml');
    writeFileSync(configPath, stringifyYaml({ keys: [] }), { mode: 0o600 });

    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    warnIfConfigInsecure(configPath);

    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('does not warn when file does not exist', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    warnIfConfigInsecure(join(tmpDir, 'nonexistent.yml'));

    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it.skipIf(process.platform === 'win32')('warns for world-readable file (0o644)', () => {
    const configPath = join(tmpDir, 'world-readable.yml');
    writeFileSync(configPath, stringifyYaml({ keys: [] }), { mode: 0o600 });
    chmodSync(configPath, 0o644);

    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    warnIfConfigInsecure(configPath);

    expect(spy).toHaveBeenCalledOnce();
    expect(spy.mock.calls[0][0]).toContain('Other users may be able to read');
    spy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// normalizeIp
// ---------------------------------------------------------------------------
describe('normalizeIp', () => {
  it('strips ::ffff: prefix from IPv4-mapped IPv6', () => {
    expect(normalizeIp('::ffff:127.0.0.1')).toBe('127.0.0.1');
  });

  it('leaves plain IPv4 unchanged', () => {
    expect(normalizeIp('192.168.1.1')).toBe('192.168.1.1');
  });

  it('leaves plain IPv6 unchanged', () => {
    expect(normalizeIp('::1')).toBe('::1');
  });

  it('strips ::ffff: prefix from other IPv4-mapped addresses', () => {
    expect(normalizeIp('::ffff:10.0.0.1')).toBe('10.0.0.1');
  });
});

// ---------------------------------------------------------------------------
// isIpAllowed
// ---------------------------------------------------------------------------
describe('isIpAllowed', () => {
  it('returns true when allowedIps is undefined', () => {
    expect(isIpAllowed('1.2.3.4', undefined)).toBe(true);
  });

  it('returns true when allowedIps is empty', () => {
    expect(isIpAllowed('1.2.3.4', [])).toBe(true);
  });

  it('allows exact IPv4 match', () => {
    expect(isIpAllowed('192.168.1.50', ['192.168.1.50'])).toBe(true);
  });

  it('rejects non-matching IPv4', () => {
    expect(isIpAllowed('10.0.0.1', ['192.168.1.50'])).toBe(false);
  });

  it('allows IPv4 within CIDR range', () => {
    expect(isIpAllowed('10.0.5.99', ['10.0.0.0/8'])).toBe(true);
  });

  it('rejects IPv4 outside CIDR range', () => {
    expect(isIpAllowed('192.168.1.1', ['10.0.0.0/8'])).toBe(false);
  });

  it('normalizes IPv4-mapped IPv6 and matches against IPv4 entry', () => {
    expect(isIpAllowed('::ffff:192.168.1.50', ['192.168.1.50'])).toBe(true);
  });

  it('normalizes IPv4-mapped IPv6 and matches against CIDR', () => {
    expect(isIpAllowed('::ffff:10.0.0.5', ['10.0.0.0/8'])).toBe(true);
  });

  it('allows with multiple entries when one matches', () => {
    expect(isIpAllowed('203.0.113.50', ['10.0.0.0/8', '192.168.1.0/24', '203.0.113.50'])).toBe(
      true
    );
  });

  it('rejects with multiple entries when none match', () => {
    expect(isIpAllowed('8.8.8.8', ['10.0.0.0/8', '192.168.1.0/24', '203.0.113.50'])).toBe(false);
  });

  it('allows exact IPv6 match', () => {
    expect(isIpAllowed('::1', ['::1'])).toBe(true);
  });

  it('rejects non-matching IPv6', () => {
    expect(isIpAllowed('::2', ['::1'])).toBe(false);
  });

  it('allows IPv6 within CIDR range', () => {
    expect(isIpAllowed('fd00::1', ['fd00::/8'])).toBe(true);
  });

  it('rejects IPv6 outside CIDR range', () => {
    expect(isIpAllowed('2001:db8::1', ['fd00::/8'])).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Schema with allowedIps
// ---------------------------------------------------------------------------
describe('mcpKeySchema with allowedIps', () => {
  it('parses config with allowedIps', () => {
    const configPath = join(tmpDir, 'allowed-ips.yml');
    writeFileSync(
      configPath,
      stringifyYaml({
        keys: [
          {
            name: 'restricted',
            token: `${MCP_TOKEN_PREFIX}${'ab'.repeat(24)}`,
            tools: ['*'],
            allowedIps: ['10.0.0.0/8', '192.168.1.50'],
          },
        ],
      })
    );

    const config = loadMcpConfig(configPath);
    expect(config.keys[0].allowedIps).toEqual(['10.0.0.0/8', '192.168.1.50']);
  });

  it('parses config without allowedIps (backward compat)', () => {
    const configPath = join(tmpDir, 'no-allowed-ips.yml');
    writeFileSync(
      configPath,
      stringifyYaml({
        keys: [
          {
            name: 'open',
            token: `${MCP_TOKEN_PREFIX}${'cd'.repeat(24)}`,
            tools: ['*'],
          },
        ],
      })
    );

    const config = loadMcpConfig(configPath);
    expect(config.keys[0].allowedIps).toBeUndefined();
  });
});
