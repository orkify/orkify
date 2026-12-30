import { urlHost } from './cluster/sticky-host.js';

/** Errors that mean nobody listens on an address, as opposed to a bad or no answer */
const NOBODY_LISTENS = new Set([
  'EADDRNOTAVAIL',
  'EAFNOSUPPORT',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
]);

/**
 * Addresses of this host to ask for a port, given what the app listens on. Not
 * `localhost`: that stands for two addresses, and another user can listen on the one
 * the app does not use. Where the address is not known, IPv4 comes first.
 */
export function localHosts(address: null | string | undefined): string[] {
  if (address === '0.0.0.0') return ['127.0.0.1'];
  // All IPv6 addresses, with or without the IPv4 ones
  if (!address || address === '::') return ['127.0.0.1', '::1'];
  return [address];
}

/**
 * Resolves when the health endpoint answers with success, rejects after three tries.
 * A later address is asked only when nobody listens on the ones before it, so its
 * answer never stands in for a failing or hanging app.
 */
export async function checkHealth(hosts: string[], port: number, path: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    for (const host of hosts) {
      try {
        const resp = await fetch(`http://${urlHost(host)}:${port}${path}`, {
          signal: AbortSignal.timeout(5000),
        });
        if (resp.status >= 200 && resp.status < 300) return;
        break;
      } catch (err) {
        const code = ((err as Error).cause as NodeJS.ErrnoException | undefined)?.code;
        if (!code || !NOBODY_LISTENS.has(code)) break;
      }
    }
    // The app may still be booting
    if (attempt < 2) await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Health check failed: http://${urlHost(hosts[0])}:${port}${path}`);
}
