/**
 * Host and Origin checks for the HTTP transport. A web page can make a browser
 * send requests to a local server (DNS rebinding); the MCP specification requires
 * servers to validate `Origin` and answer 403 when it is not allowed.
 */

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '::1'];
const WILDCARD_BINDS = ['0.0.0.0', '::'];

export interface RequestSourcePolicy {
  /** Address the server is bound to. */
  bind: string;
  /** The `--cors` value: "*" or comma-separated origins. */
  cors?: string;
  /** Extra host names clients may use to reach the server. */
  allowedHosts?: string[];
  /** Extra browser origins that may call the server. */
  allowedOrigins?: string[];
}

function parseUrl(url: string): null | URL {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}

/** Host name of a `Host` header or config entry: no port, brackets or trailing dot. */
function parseHost(value: string): null | string {
  if (/[\s/\\?#@]/.test(value)) return null;
  // A bare IPv6 address has no brackets
  const url = parseUrl(`http://${value}`) ?? parseUrl(`http://[${value}]`);
  return url ? cleanHostname(url) : null;
}

/** Host name of a URL, without brackets or trailing dot. */
export function cleanHostname(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
}

export function isLoopback(host: string): boolean {
  return LOOPBACK_HOSTS.includes(host) || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/**
 * Returns why a request must be refused, or null if it may proceed.
 * Requests without an `Origin` header (anything but a browser) pass the origin check.
 */
export function checkRequestSource(
  headers: { host?: string; origin?: string },
  policy: RequestSourcePolicy
): null | string {
  const bind = parseHost(policy.bind) ?? policy.bind;
  const configuredHosts = policy.allowedHosts ?? [];
  const hosts = new Set<null | string>([...LOOPBACK_HOSTS, ...configuredHosts.map(parseHost)]);
  hosts.delete(null);
  if (!WILDCARD_BINDS.includes(bind)) hosts.add(bind);

  // A server on a network address is reached under names orkify cannot know, so
  // there the host is only checked once allowedHosts is configured
  if (isLoopback(bind) || configuredHosts.length > 0) {
    const host = parseHost(headers.host ?? '');
    if (!host || !hosts.has(host)) {
      return 'Host not allowed. Add it to allowedHosts in mcp.yml.';
    }
  }

  if (headers.origin === undefined || policy.cors === '*') return null;

  const origin = parseUrl(headers.origin);
  if (origin) {
    const origins = [...(policy.cors?.split(',') ?? []), ...(policy.allowedOrigins ?? [])];
    // Compared as host and scheme: URL.origin is "null" for custom schemes
    const key = (url: URL) => `${url.protocol}//${url.host}`;
    if (origins.some((o) => parseUrl(o.trim())?.host && key(new URL(o.trim())) === key(origin))) {
      return null;
    }
    if (/^https?:$/.test(origin.protocol) && hosts.has(cleanHostname(origin))) return null;
  }
  return 'Origin not allowed. Add it to allowedOrigins in mcp.yml.';
}
