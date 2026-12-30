import { describe, expect, it } from 'vitest';
import {
  assertStickyHost,
  isStickyHost,
  STICKY_DEFAULT_HOST,
  stickyHost,
  stickyLocalHost,
  urlHost,
} from '../../src/cluster/sticky-host.js';
import { startOptionsSchema } from '../../src/config/schema.js';

describe('address of the sticky balancer', () => {
  it('is this machine only when no host is given', () => {
    expect(STICKY_DEFAULT_HOST).toBe('127.0.0.1');
    expect(stickyHost(undefined)).toBe('127.0.0.1');
    expect(stickyHost('')).toBe('127.0.0.1');
    expect(stickyHost('0.0.0.0')).toBe('0.0.0.0');
  });

  it('accepts IP addresses only', () => {
    for (const host of ['127.0.0.1', '0.0.0.0', '10.1.2.3', '::', '::1', 'fe80::1']) {
      expect(isStickyHost(host)).toBe(true);
    }
    for (const host of ['localhost', 'example.com', '', '1.2.3', '127.0.0.1:80', ' 0.0.0.0', '*']) {
      expect(isStickyHost(host)).toBe(false);
    }
    expect(() => assertStickyHost('localhost')).toThrow('--host must be an IP address');
    expect(() => assertStickyHost(undefined)).not.toThrow();
    expect(() => assertStickyHost('::1')).not.toThrow();
  });

  it('is reached on the loopback address when it listens on all interfaces', () => {
    expect(stickyLocalHost(undefined)).toBe('127.0.0.1');
    expect(stickyLocalHost('0.0.0.0')).toBe('127.0.0.1');
    expect(stickyLocalHost('::')).toBe('::1');
    expect(stickyLocalHost('0:0:0:0:0:0:0:0')).toBe('::1');
    expect(stickyLocalHost('10.1.2.3')).toBe('10.1.2.3');
    expect(stickyLocalHost('::1')).toBe('::1');
  });

  it('puts IPv6 addresses in brackets in a URL', () => {
    expect(urlHost('127.0.0.1')).toBe('127.0.0.1');
    expect(urlHost('::1')).toBe('[::1]');
  });

  it('is validated in the start options', () => {
    expect(startOptionsSchema.parse({ host: '0.0.0.0' }).host).toBe('0.0.0.0');
    expect(startOptionsSchema.parse({}).host).toBeUndefined();
    expect(() => startOptionsSchema.parse({ host: 'example.com' })).toThrow();
  });
});
