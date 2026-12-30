import { isIP } from 'node:net';

/**
 * Address the sticky balancer listens on when none is given: this machine only,
 * as for an app behind a reverse proxy. Listening on all interfaces is a decision
 * of the user (`--host 0.0.0.0`), not a default.
 */
export const STICKY_DEFAULT_HOST = '127.0.0.1';

/** The balancer takes an IP address only: a name such as `localhost` can stand for several. */
export function isStickyHost(host: string): boolean {
  return isIP(host) !== 0;
}

export function assertStickyHost(host: string | undefined): void {
  if (host !== undefined && !isStickyHost(host)) {
    throw new Error(`--host must be an IP address, e.g. 127.0.0.1 or 0.0.0.0`);
  }
}

/** Address the balancer listens on. */
export function stickyHost(host: string | undefined): string {
  return host || STICKY_DEFAULT_HOST;
}

/** Address under which the balancer is reached from this machine. */
export function stickyLocalHost(host: string | undefined): string {
  const address = stickyHost(host);
  if (address === '0.0.0.0') return '127.0.0.1';
  if (isIP(address) === 6 && /^[0:]+$/.test(address)) return '::1';
  return address;
}

/** Host part of a URL for an IP address. */
export function urlHost(address: string): string {
  return isIP(address) === 6 ? `[${address}]` : address;
}
