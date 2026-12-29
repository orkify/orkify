import { describe, expect, it } from 'vitest';
import { checkRequestSource } from '../../src/mcp/request-source.js';

const local = { bind: '127.0.0.1' };
const host = '127.0.0.1:8787';

describe('Host check', () => {
  it.each([
    'localhost:8787',
    'LOCALHOST',
    '127.0.0.1:8787',
    '127.0.0.2',
    '[::1]:8787',
    'localhost.',
  ])('a local server accepts %s', (value) => {
    const bind = value === '127.0.0.2' ? '127.0.0.2' : '127.0.0.1';
    expect(checkRequestSource({ host: value }, { bind })).toBeNull();
  });

  it.each([
    'rebind.test:8787',
    'localhost.rebind.test',
    '127.0.0.1.rebind.test',
    'rebind.test@localhost',
    'localhost/rebind.test',
    '',
    undefined,
  ])('a local server refuses %s', (value) => {
    for (const bind of ['127.0.0.1', 'localhost', '::1']) {
      expect(checkRequestSource({ host: value }, { bind })).toContain('Host not allowed');
    }
  });

  it('accepts configured hosts on any port', () => {
    const policy = { ...local, allowedHosts: ['MCP.example.test', 'other.test:443'] };
    expect(checkRequestSource({ host: 'mcp.example.test' }, policy)).toBeNull();
    expect(checkRequestSource({ host: 'other.test:9000' }, policy)).toBeNull();
    expect(checkRequestSource({ host: 'rebind.test' }, policy)).toContain('Host not allowed');
  });

  it('on a network address, checks the host only once allowedHosts is set', () => {
    const headers = { host: 'server.test:8787' };
    expect(checkRequestSource(headers, { bind: '0.0.0.0' })).toBeNull();
    expect(checkRequestSource(headers, { bind: '0.0.0.0', allowedHosts: ['a.test'] })).toContain(
      'Host not allowed'
    );
  });
});

describe('Origin check', () => {
  it('accepts requests without an Origin', () => {
    expect(checkRequestSource({ host }, local)).toBeNull();
  });

  it.each(['http://localhost:3000', 'http://127.0.0.1:8787', 'http://[::1]', 'https://localhost'])(
    'accepts the local origin %s',
    (origin) => expect(checkRequestSource({ host, origin }, local)).toBeNull()
  );

  it.each([
    'https://foreign.test',
    'http://localhost.foreign.test',
    'http://foreign.test:8787',
    'null',
    '',
    'file://',
    'custom://localhost',
  ])('refuses %j', (origin) => {
    expect(checkRequestSource({ host, origin }, local)).toContain('Origin not allowed');
  });

  it('does not take a matching Host as proof of the origin', () => {
    const headers = { host: 'rebind.test:8787', origin: 'http://rebind.test:8787' };
    expect(checkRequestSource(headers, { bind: '0.0.0.0' })).toContain('Origin not allowed');
  });

  it('accepts origins from allowedOrigins, allowedHosts and --cors', () => {
    const origin = 'https://app.test';
    for (const policy of [
      { allowedOrigins: ['https://app.test/'] },
      { allowedHosts: ['app.test'] },
      { cors: 'https://other.test, https://app.test' },
      { cors: '*' },
    ]) {
      expect(checkRequestSource({ host, origin }, { ...local, ...policy })).toBeNull();
    }
  });

  it('compares scheme and port of configured origins', () => {
    const policy = { ...local, allowedOrigins: ['https://app.test', 'not a url', ''] };
    for (const origin of ['http://app.test', 'https://app.test:8443', 'null']) {
      expect(checkRequestSource({ host, origin }, policy)).toContain('Origin not allowed');
    }
  });

  it('accepts a configured origin with a custom scheme', () => {
    const policy = { ...local, allowedOrigins: ['app-client://main'] };
    expect(checkRequestSource({ host, origin: 'app-client://main' }, policy)).toBeNull();
    expect(checkRequestSource({ host, origin: 'app-client://x' }, policy)).not.toBeNull();
  });
});
