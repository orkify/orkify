<h1><img src="../../assets/icon.png" alt="" width="36" align="center" /> @orkify/next</h1>

[![Beta](https://img.shields.io/badge/status-beta-yellow)](https://github.com/orkify/orkify)
[![CI](https://github.com/orkify/orkify/actions/workflows/ci.yml/badge.svg)](https://github.com/orkify/orkify/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@orkify/next)](https://www.npmjs.com/package/@orkify/next)
[![Node](https://img.shields.io/node/v/@orkify/next)](https://nodejs.org/)
[![License](https://img.shields.io/npm/l/@orkify/next)](https://github.com/orkify/orkify/blob/main/LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-%E2%89%A55.9-blue?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)

Next.js integration for [orkify](https://orkify.com) — cache handlers and browser error tracking.

## Table of Contents

- [Installation](#installation)
- [Cache Handlers](#cache-handlers)
- [Build & Deploy](#build--deploy)
- [Browser Error Tracking](#browser-error-tracking)
- [Server Actions Encryption Key](#server-actions-encryption-key)
- [Security Header Stripping](#security-header-stripping)
- [Version Skew Protection](#version-skew-protection)
- [Requirements](#requirements)
- [License](#license)

## Installation

```bash
npm install @orkify/next
```

[![@orkify/cache](https://img.shields.io/npm/v/@orkify/cache?label=%40orkify%2Fcache)](https://www.npmjs.com/package/@orkify/cache) is installed automatically as a dependency.

## Cache Handlers

orkify replaces Next.js's default cache with a shared in-memory cache that works across cluster workers. Both handlers use `@orkify/cache` under the hood — tag invalidation (`revalidateTag()`) propagates across all workers automatically.

### Setup

```typescript
// next.config.ts
import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  // Enable 'use cache' directives (required for Next.js 16)
  cacheComponents: true,

  // Next.js 16 'use cache' directives — backed by @orkify/cache
  cacheHandlers: {
    default: require.resolve('@orkify/next/use-cache'),
  },

  // ISR / route cache — backed by @orkify/cache
  cacheHandler: require.resolve('@orkify/next/isr-cache'),

  // Disable Next.js's built-in in-memory cache (orkify handles it)
  cacheMaxMemorySize: 0,

  // Version skew protection — auto-set by `orkify deploy`, optional for `orkify up/run`
  deploymentId: process.env.NEXT_DEPLOYMENT_ID || undefined,
};

export default nextConfig;
```

## Build & Deploy

orkify deploys require `output: 'standalone'` in your Next.js config — this produces a self-contained build with all dependencies traced and bundled:

```typescript
// next.config.ts
const nextConfig: NextConfig = {
  output: 'standalone',
  // ... rest of config
};
```

The standalone output doesn't include `public/` or `.next/static/`, so copy them after building. In your `orkify.yml`:

```yaml
deploy:
  install: npm ci
  build: >
    npm run build &&
    cp -r .next/static .next/standalone/.next/static &&
    cp -r public/. .next/standalone/public
processes:
  - name: app
    script: .next/standalone/server.js
    execMode: cluster
```

The entry point is `.next/standalone/server.js` — a minimal Node.js server that Next.js generates from the traced dependencies.

### Handler Details

- **`@orkify/next/use-cache`** — handles `'use cache'` directives. Converts between Next.js's stream-based interface and orkify's synchronous cache. Implements staleness checks (hard expiry, revalidation window, soft tags).
- **`@orkify/next/isr-cache`** — handles ISR / route cache. Simpler adapter: get, set, tag-based revalidation.

Both work standalone (`npm run dev`) and in cluster mode — the cache detects the mode automatically.

`revalidateTag()` calls in your Next.js app flow through orkify's cache, which broadcasts tag invalidations to all cluster workers via IPC:

```typescript
// app/actions.ts
'use server';
import { revalidateTag } from 'next/cache';

export async function refreshPosts() {
  revalidateTag('posts'); // invalidates across all workers
}
```

### ISR Request Coalescing

In cluster mode, multiple workers may detect the same stale cache entry simultaneously. Without coalescing, N workers trigger N parallel revalidations for the same page.

orkify uses the shared cache as a distributed lock. When a worker detects staleness, it sets a short-lived `__revalidating:{key}` flag. Other workers seeing this flag serve stale content instead of triggering their own revalidation. The lock auto-expires after 30 seconds and is cleared when the fresh entry is stored.

- Hard expiration: **not coalesced** (entry is genuinely expired, must be regenerated)
- Soft tag invalidation: **not coalesced** (explicit invalidation should always miss)
- Revalidation window: **coalesced** (stale-while-revalidate semantics)

## Browser Error Tracking

Capture browser errors and route them through orkify's error pipeline. Errors appear on the dashboard alongside server errors — no additional services needed. Errors bundle with the regular telemetry flush — zero additional API calls.

### Setup

**1. Add the capture component** to your root layout:

```tsx
// app/layout.tsx
import { OrkifyErrorCapture } from '@orkify/next/error-capture';

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html>
      <body>
        {children}
        <OrkifyErrorCapture />
      </body>
    </html>
  );
}
```

**2. Create the API route** at `app/orkify/errors/route.ts`:

```typescript
export { POST } from '@orkify/next/error-handler';
```

**3. Enable source maps** for source-mapped stacks on the dashboard:

```typescript
// next.config.ts — add to the config above
const nextConfig: NextConfig = {
  // ... cache handler config from above

  experimental: {
    serverSourceMaps: true,
  },
  // Client source maps — works with Turbopack (Next 16 default) and webpack.
  productionBrowserSourceMaps: true,
};
```

`productionBrowserSourceMaps` writes the `.map` files into `.next/static`, which Next serves publicly. **`orkify deploy` takes them off the public path** after the build: every `.map` under `.next/static` (and the standalone copy) moves to `<release>/.orkify/sourcemaps/`, where only the orkify daemon reads them to resolve minified browser stacks. The `sourceMappingURL` comments stay and simply 404 in the browser. Maps are kept per release, so a rollback resolves against its own maps. To keep the maps public instead (e.g. for browser devtools in production), set `deploy.publicSourceMaps: true` in `orkify.yml`.

Not deploying with `orkify deploy` (`orkify up` / `orkify run`)? Run the same step after your build:

```json
{
  "scripts": {
    "build": "next build && orkify sourcemaps"
  }
}
```

### Error Boundaries

Errors caught by React Error Boundaries (including Next.js `error.tsx`) don't bubble to `window.onerror`. Use `reportError()` to capture them:

```tsx
// app/error.tsx
'use client';
import { reportError } from '@orkify/next/error-capture';
import { useEffect } from 'react';

export default function ErrorPage({ error }: { error: Error }) {
  useEffect(() => {
    reportError(error);
  }, [error]);

  return <p>Something went wrong.</p>;
}
```

### What's Captured

- `window.onerror` — uncaught exceptions
- `unhandledrejection` — unhandled promise rejections
- Manual `reportError()` calls from error boundaries

Each error includes: name, message, stack trace, page URL, and browser info.

Query strings and fragments (`?token=...`, `#access_token=...`) are cut off all URLs in the report — the page URL as well as URLs in the message and the stack — because they often carry tokens or personal data. If yours are harmless and you need them:

```tsx
<OrkifyErrorCapture includeQuery />
```

Other personal data in an error message is reported as it is.

### Source Code in Error Reports

With each error, the dashboard gets the source lines around the stack frames in your browser bundle: up to 10 frames from up to 5 files, and per frame the line itself, 5 lines before and 5 after. With source maps these are lines of your original source. The source maps and the rest of your code stay on your server. To send no source lines:

```typescript
// app/orkify/errors/route.ts
import { createErrorHandler } from '@orkify/next/error-handler';

export const POST = createErrorHandler({ sourceContext: false });
```

Browser stacks then stay minified on the dashboard, because the mapping works on these lines. The option covers browser errors; errors on the server are reported by orkify itself. To send no source lines for either and still see original positions, set `ORKIFY_SOURCE_CONTEXT=off` for orkify instead, see [Source Map Support](https://github.com/orkify/orkify#source-map-support).

### Security

- **Origin validation**: Rejects cross-origin requests. Supports `X-Forwarded-Host` for reverse proxy setups.
- **Rate limiting**: Per worker, max 10 errors per 10 seconds per client and 100 for all clients together
- **Payload validation**: Zod schema, 64 KB body limit (the rest of a larger body is not read), 100 stack line cap
- **No data reflection**: Response is always `{ ok: true }` — never echoes input

A route handler only sees request headers, and a client can send any IP address in them. That is why there is a limit for all clients together: it holds even if someone uses a new address for each request, but such a client can use it up, and reports of other visitors are dropped meanwhile. If a proxy in front of your app passes on the client's address, name its header, so that one client is limited reliably:

```typescript
// app/orkify/errors/route.ts
import { createErrorHandler } from '@orkify/next/error-handler';

export const POST = createErrorHandler({
  clientIpHeader: 'cf-connecting-ip', // Cloudflare. nginx: 'x-real-ip'
});
```

The proxy has to overwrite what the client sends in this header (nginx: `proxy_set_header X-Real-IP $remote_addr;`), and the app must not be reachable around the proxy. With `x-forwarded-for`, the last entry counts, which is the one your nearest proxy added.

### Stack Normalization

Firefox and Safari stacks are automatically normalized to V8 format (`at fn (file:line:col)`) before sending, so the entire downstream pipeline handles one format.

### How It Works

```
Browser → POST /orkify/errors → API route handler → process.send() → orkify daemon → dashboard
```

Errors flow through the same IPC path as server errors and bundle with the regular telemetry flush. Zero additional API calls.

## Server Actions Encryption Key

Next.js encrypts Server Action payloads. If the key differs between cluster workers or across rolling reloads, Server Actions fail with cryptic decryption errors. orkify auto-generates a stable `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` when it detects a Next.js app:

- Generated once at process creation and stored in config
- Consistent across all cluster workers (shared via `config.env`)
- Survives reloads and daemon restarts (persisted in the snapshot file)
- Skipped if you provide your own key via `--env` or shell environment

## Security Header Stripping

orkify strips headers that only Next.js itself may set before they reach your app:

| Header                    | CVE                       | Risk                                       |
| ------------------------- | ------------------------- | ------------------------------------------ |
| `x-middleware-subrequest` | CVE-2025-29927 (CVSS 9.1) | Bypasses Next.js middleware authentication |
| `x-now-route-matches`     | CVE-2024-46982            | Cache poisoning via Vercel routing         |

The headers are removed from every request, including those from a reverse proxy on the same host. The one exception are requests that Next.js middleware sends to its own server: patched Next.js versions mark them with a secret id, and orkify keeps `x-middleware-subrequest` if that id is correct. Active in fork mode, cluster mode, and run mode with no configuration needed. This is an additional layer: still keep Next.js up to date.

## Version Skew Protection

During `orkify deploy`, old and new workers coexist briefly. If client-side bundle hashes changed, a user who loaded a page from an old worker may request assets that only exist in the new version.

orkify auto-sets `NEXT_DEPLOYMENT_ID` during deploy (format: `v{version}-{artifactSlice}-{deployTime}`), unique per deploy — even a redeploy of the same artifact gets a new id. Next.js uses this to tag asset URLs and handle version mismatches gracefully. If you set `NEXT_DEPLOYMENT_ID` in your secrets, orkify won't overwrite it.

The cache handlers scope every entry to the deployment (`next:isr:<deployment>:<key>`, `next:cache:<deployment>:<key>`), so a new deploy never serves pages rendered by the previous build (whose hashed CSS/JS chunks no longer exist). Without a deployment id (`orkify up` / `orkify run`), the scope is Next's `.next/BUILD_ID`. Entries expire after at most 7 days, so old deployments' entries age out of the file-backed cache on their own, or earlier if it reaches its [disk limit](https://github.com/orkify/orkify/tree/main/packages/cache#disk-limits). Tags are not scoped — `revalidateTag()` applies across builds.

## Requirements

- Node.js 22+
- Next.js 15+ (16+ for `use cache`)
- Must run under [![@orkify/cli](https://img.shields.io/npm/v/@orkify/cli?label=%40orkify%2Fcli)](https://www.npmjs.com/package/@orkify/cli) ([GitHub](https://github.com/orkify/orkify)) for error tracking to reach the dashboard

## License

Apache-2.0
