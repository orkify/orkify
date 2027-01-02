<h1><img src="assets/icon.png" alt="" width="36" align="center" /> orkify</h1>

[![CI](https://github.com/orkify/orkify/actions/workflows/ci.yml/badge.svg)](https://github.com/orkify/orkify/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@orkify/cli)](https://www.npmjs.com/package/@orkify/cli)
[![Node](https://img.shields.io/node/v/@orkify/cli)](https://nodejs.org/)
[![License](https://img.shields.io/npm/l/@orkify/cli)](https://github.com/orkify/orkify/blob/main/LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-%E2%89%A55.9-blue?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)

Modern JS process orchestration and deployment for your own infrastructure.

## Table of Contents

- [Features](#features)
- [Installation](#installation)
- [Quick Start](#quick-start)
- [Commands](#commands)
- [Options for `up` and `run`](#options-for-up-and-run)
- [Cluster Mode](#cluster-mode)
- [Zero-Downtime Reload](#zero-downtime-reload)
- [Worker Readiness](#worker-readiness)
- [Graceful Shutdown](#graceful-shutdown)
- [Environment Variables](#environment-variables)
- [Worker IPC (Broadcasting)](#worker-ipc-broadcasting)
- [Shared Cluster Cache](#shared-cluster-cache)
- [Next.js](#nextjs)
- [Socket.IO / WebSocket Support](#socketio--websocket-support)
- [Log Rotation](#log-rotation)
- [Environment Files](#environment-files)
- [Snapshot File](#snapshot-file)
- [Boot Persistence](#boot-persistence)
- [Container Mode](#container-mode)
- [Deployment](#deployment)
- [SaaS Platform](#saas-platform)
- [Source Map Support](#source-map-support)
- [Cron Scheduler](#cron-scheduler)
- [MCP Integration](#mcp-integration)
- [Architecture](#architecture)
- [Requirements](#requirements)
- [License](#license)

## Features

- **Cluster Mode** - Run multiple workers sharing the same port using Node's cluster module
- **Cross-Platform Load Balancing** - True round-robin distribution across all workers on Linux, macOS, and Windows
- **Zero-Downtime Reload** - Rolling restarts that replace workers one-by-one with no dropped requests
- **WebSocket Sticky Sessions** - Built-in session affinity for Socket.IO and WebSocket connections
- **Process Persistence** - Save running processes and restore them after reboot
- **Auto-Restart** - Automatically restart crashed processes with configurable limits
- **File Watching** - Reload on file changes during development
- **Log Rotation** - Automatic log rotation with gzip compression and configurable retention
- **Deployment** - Local and remote deploy with automatic rollback
- **Cron Scheduler** - Built-in cron that dispatches HTTP requests to managed processes on a schedule
- **Native TypeScript** - Run `.ts` files directly with no build step (Node.js 22.18+)
- **Shared Cluster Cache** - Built-in in-memory cache with zero-config cross-worker sync via IPC
- **Next.js** - Auto-detection, `'use cache'` and ISR cache handlers, Server Actions encryption key, security header stripping (CVE-2025-29927), version skew protection, ISR request coalescing
- **Modern Stack** - Pure ESM, TypeScript, Node.js 22.18+
- **MCP Integration** - Built-in Model Context Protocol server for AI tool integration
- **[orkify.com](https://orkify.com)** - Optional SaaS dashboard with deploy management, real-time metrics, log streaming, and remote control

## Installation

```bash
npm install -g @orkify/cli
```

Or run directly with npx:

```bash
npx @orkify/cli up app.js
```

## Quick Start

```bash
# Start a single process (daemon mode)
orkify up app.js

# TypeScript works out of the box — no build step
orkify up app.ts

# Start with one worker per CPU core
orkify up app.js -w 0

# Start with 4 clustered workers
orkify up app.js -w 4

# Start with a custom name
orkify up app.js -n my-api -w 4

# Enable file watching for development
orkify up app.js --watch

# Enable sticky sessions for Socket.IO
orkify up server.js -w 4 --sticky --port 3000

# Run in foreground (for containers like Docker/Kubernetes)
orkify run app.js -w 4
```

## Commands

| Command                          | Description                                                      |
| -------------------------------- | ---------------------------------------------------------------- |
| `orkify up <script>`             | Start a process (daemon mode)                                    |
| `orkify down <name\|id\|all>`    | Stop process(es)                                                 |
| `orkify run <script>`            | Run in foreground (for containers)                               |
| `orkify restart <name\|id\|all>` | Hard restart (stop + start)                                      |
| `orkify reload <name\|id\|all>`  | Zero-downtime rolling reload                                     |
| `orkify list`                    | List all processes with status                                   |
| `orkify list -f, --follow`       | Live monitoring — auto-refreshing process table (Ctrl+C to stop) |
| `orkify list -v, --verbose`      | Verbose list (includes PIDs)                                     |
| `orkify list --all-users`        | List processes from all users (requires sudo)                    |
| `orkify logs [name]`             | View logs (-f to follow, -n lines, --err/--out)                  |
| `orkify delete <name\|id\|all>`  | Stop and remove from process list                                |
| `orkify flush [name\|id\|all]`   | Truncate logs and remove rotated archives                        |
| `orkify snap [file] [--no-env]`  | Snapshot current process list                                    |
| `orkify restore [file]`          | Restore previously saved processes (--no-remote)                 |
| `orkify kill [--force]`          | Stop the daemon (--force skips graceful shutdown)                |
| `orkify daemon-reload`           | Reload daemon code (snap → kill → restore)                       |
| `orkify autostart`               | Set up [boot persistence](#boot-persistence)                     |
| `orkify deploy pack [dir]`       | Create a [deploy](#deployment) tarball                           |
| `orkify deploy local <tarball>`  | [Deploy](#deployment) from a local tarball                       |
| `orkify deploy upload [dir]`     | Upload a build artifact for [deployment](#deployment)            |
| `orkify sourcemaps [dir]`        | Move Next.js browser source maps off the public path             |
| `orkify mcp`                     | Start [MCP](#mcp-integration) server for AI tools (stdio)        |
| `orkify mcp --simple-http`       | Start [MCP](#mcp-integration) HTTP server (runs inside daemon)   |
| `orkify mcp stop`                | Stop the [MCP](#mcp-integration) HTTP server                     |
| `orkify mcp status`              | Show [MCP](#mcp-integration) HTTP server status                  |
| `orkify mcp keygen`              | Generate a new [MCP](#mcp-integration) API key                   |

## Options for `up` and `run`

```
-n, --name <name>         Process name
-w, --workers <number>  Number of workers (0 = CPU cores, -1 = CPUs-1)
--watch                   Watch for file changes and reload (up only)
--watch-paths <paths...>  Specific paths to watch, relative to --cwd (up only)
--cwd <path>              Working directory
--node-args="<args>"      Arguments passed to Node.js (quoted)
--args="<args>"           Arguments passed to your script (quoted)
--kill-timeout <ms>       Graceful shutdown timeout (default: 5000)
--max-restarts <count>    Max restart attempts in a row (default: 10); 60s without a crash reset the count
--min-uptime <ms>         Min uptime before restart counts (default: 1000)
--restart-delay <ms>      Delay between restarts (default: 100)
--sticky                  Enable sticky sessions for WebSocket/Socket.IO
--port <port>             Port for sticky routing (defaults to PORT env)
--host <address>          IP address for sticky routing (default: 127.0.0.1)
--reload-retries <count>  Retries per worker slot during reload (0-3, default: 3)
--health-check <path>     Health check endpoint (e.g. /health, requires --port)
--log-max-size <size>     Max log file size before rotation (default: 100M)
--log-max-files <count>   Rotated log files to keep (default: 90, 0 = no rotation)
--log-max-age <days>      Delete rotated logs older than N days (default: 90, 0 = no limit)
--cron <spec>             Cron job (repeatable) — see Cron Scheduler
```

[`--restart-on-mem <size>`](#memory-threshold-restart) — Restart when a worker's RSS exceeds threshold (e.g. `512M`, `1G`)

## Cluster Mode

When you specify `-w <workers>` with more than 1 worker, ORKIFY runs your app in cluster mode:

```bash
orkify up server.js -w 4
```

This spawns a primary process that manages 4 worker processes. All workers share the same port - Node's cluster module handles the load balancing automatically.

```
┌──────┬──────────┬─────────┬───┬───┬────────┬──────┬──────────┬────────┐
│ id   │ name     │ mode    │ ↺ │ ✘ │ status │ cpu  │ mem      │ uptime │
├──────┼──────────┼─────────┼───┼───┼────────┼──────┼──────────┼────────┤
│ 0    │ server   │ cluster │ 0 │ 0 │ online │ 0.0% │ 192.1 MB │ -      │
│ │    ├──────────┼─────────┼───┼───┼────────┼──────┼──────────┼────────┤
│ ├─ 0 │ worker 0 │         │ 0 │ 0 │ online │ 0.0% │ 48.2 MB  │ 5m     │
│ │    ├──────────┼─────────┼───┼───┼────────┼──────┼──────────┼────────┤
│ ├─ 1 │ worker 1 │         │ 0 │ 0 │ online │ 0.0% │ 47.9 MB  │ 5m     │
│ │    ├──────────┼─────────┼───┼───┼────────┼──────┼──────────┼────────┤
│ ├─ 2 │ worker 2 │         │ 0 │ 0 │ online │ 0.0% │ 48.1 MB  │ 5m     │
│ │    ├──────────┼─────────┼───┼───┼────────┼──────┼──────────┼────────┤
│ └─ 3 │ worker 3 │         │ 0 │ 0 │ online │ 0.0% │ 48.0 MB  │ 5m     │
└──────┴──────────┴─────────┴───┴───┴────────┴──────┴──────────┴────────┘
```

## Zero-Downtime Reload

The `reload` command performs a rolling restart:

1. Spawn a new worker
2. Wait for it to signal ready
3. Gracefully stop the old worker
4. Repeat for each worker

```bash
orkify reload my-api
```

During reload, there's always at least one worker handling requests - no downtime.

### Reload Failure Handling

Each worker slot gets up to N retries during reload (default 3, max 3, configurable with `--reload-retries`):

```bash
# Disable retries (immediate failure on first timeout)
orkify up app.js -w 4 --reload-retries 0

# Use 1 retry per slot
orkify up app.js -w 4 --reload-retries 1
```

If a new worker fails to become ready after all retries:

- The **old worker is kept alive** (no process loss)
- The worker is marked as **stale** — shown as `online (stale)` in `orkify list`
- Remaining worker slots are **aborted** to prevent cascading failures

Fix the issue and reload again — a successful reload clears all stale flags.

## Memory Threshold Restart

Automatically restart workers when their RSS memory exceeds a threshold — a safety net for memory-leaking apps:

```bash
orkify up server.js -w 4 --restart-on-mem 512M
```

**How it works:**

- Checked every 1 second (piggybacks on the existing stats collection interval)
- **Per-worker**: each worker is checked individually against the threshold, not the aggregate cluster total
- **Cluster mode**: zero-downtime — a replacement worker is spawned and must become ready before the old one is stopped
- **Fork mode**: the process is stopped then restarted (brief downtime is unavoidable with a single process)
- **30-second cooldown** per worker after each memory restart to let the new process stabilize
- Counts as a restart (visible in `orkify list`) but **not** a crash — does not count toward `--max-restarts`

## Worker Readiness

orkify auto-detects when your app starts listening on a port — no extra code needed. If your app calls `server.listen()`, workers are automatically marked as `online`. This works in both fork mode and cluster mode.

For background workers or queue consumers that **don't bind a port**, signal ready manually:

```javascript
// Only needed for apps that don't call server.listen()
if (process.send) {
  process.send('ready');
}
```

Both signals are equivalent — whichever arrives first marks the worker as `online`. If neither arrives within 30 seconds, the worker is marked as `errored`.

### Health Check Readiness

When `--health-check` is set (e.g. `--health-check /health`), orkify performs an HTTP readiness check **after** a worker signals ready but **before** declaring it online:

```bash
orkify up server.js -w 4 --port 3000 --health-check /health
```

The flow:

1. Worker signals ready (listening event or `process.send('ready')`)
2. orkify requests `{healthCheck}` on the address your app listens on (e.g. `http://127.0.0.1:{port}{healthCheck}`), not on `localhost` — retries up to 3 times with 1s delay. If the address is not known, it asks `127.0.0.1` and, only if nothing listens there, `::1`
3. If 2xx response → worker is declared online (old worker can be stopped during reload)
4. If all retries fail → worker is treated as failed

This applies to **all cluster reloads**, not just deploys.

A **deploy** also checks every app after starting or restarting it, in fork mode too: once all workers are ready, the endpoint has to answer with 2xx within the same 3 attempts. Otherwise the deploy fails and the previous release is rolled back.

If `--health-check` is set but `--port` is not, reloads and deploys skip the health check.

## Graceful Shutdown

Handle SIGTERM to gracefully drain connections:

```javascript
process.on('SIGTERM', () => {
  server.close(() => {
    process.exit(0);
  });
});
```

## Environment Variables

orkify sets these environment variables on every managed process:

| Variable              | Description                                                  |
| --------------------- | ------------------------------------------------------------ |
| `ORKIFY_PROCESS_ID`   | Process ID in orkify                                         |
| `ORKIFY_PROCESS_NAME` | Process name (from `-n` flag)                                |
| `ORKIFY_WORKER_ID`    | Worker index: `0` in fork mode, `0` to `N-1` in cluster mode |
| `ORKIFY_CLUSTER_MODE` | `"true"` in cluster mode, unset in fork mode                 |
| `ORKIFY_WORKERS`      | Total number of workers                                      |
| `ORKIFY_EXEC_MODE`    | `"fork"` or `"cluster"`                                      |

### Detecting the Primary Worker

Worker IDs are stable — `ORKIFY_WORKER_ID=0` survives crashes, restarts, and zero-downtime reloads. Use it to elect a primary worker for singletons (database connections, WebSocket clients, cron-like tasks):

```javascript
const isPrimary = !process.env.ORKIFY_WORKER_ID || process.env.ORKIFY_WORKER_ID === '0';

if (isPrimary) {
  // Only worker 0 connects to Discord, runs scheduled jobs, etc.
  startSingletonService();
}
```

## Worker IPC (Broadcasting)

In cluster mode, workers can send messages to all other workers via the primary process. Send a message with `type: 'broadcast'` and orkify relays it to every sibling:

```javascript
// Worker 1: send a cache-invalidation signal
process.send?.({
  __orkify: true,
  type: 'broadcast',
  channel: 'cache:invalidate',
  data: { key: 'users:123' },
});

// All other workers receive it:
process.on('message', (msg) => {
  if (msg?.__orkify && msg.type === 'broadcast' && msg.channel === 'cache:invalidate') {
    cache.delete(msg.data.key);
  }
});
```

Messages must have `__orkify: true` and `type: 'broadcast'`. The `channel` and `data` fields are yours to define. The sending worker does **not** receive its own broadcast — only siblings do.

**Request/response pattern**: To route a request to a specific worker (e.g., worker 0 for singletons), broadcast the request. Worker 0 picks it up via `isPrimary`, processes it, and broadcasts the response. Other workers ignore both messages since they don't match any pending request ID.

## Shared Cluster Cache

orkify ships a built-in shared cache that works across cluster workers with zero external dependencies. Reads are synchronous Map lookups — faster than localhost Redis with no network round trip, no serialization, and no async overhead.

```typescript
import { cache } from '@orkify/cache';

cache.set('user:123', userData, { ttl: 300 }); // write + broadcast
cache.set('key', value, { ttl: 300, tags: ['group'] }); // with tags
cache.get<User>('user:123'); // sync — in-memory only
await cache.getAsync<User>('user:123'); // async — memory first, then disk
await cache.incr('rl:user:42', 1, { ttlIfNew: 60 }); // atomic counter / rate limit
cache.invalidateTag('group'); // bulk invalidation across workers
cache.stats(); // { size, hits, misses, hitRate, totalBytes, diskSize }
```

- LRU eviction (entry-count and byte-based) with two-tier architecture (memory + disk)
- TTL expiration and tag-based group invalidation with timestamps
- Cluster-safe: automatic IPC synchronization, snapshots for new workers
- Atomic `incr()` for counters and rate limits — see below
- V8 serialization (Map, Set, Date, RegExp, Error, ArrayBuffer, TypedArray)
- File-backed persistence — evicted entries spill to disk, survive restarts

Works standalone (`npm run dev`), in fork mode, and in cluster mode with zero code changes. The API is identical in every mode.

**`cache.incr(key, delta?, { ttlIfNew? })`** atomically bumps an integer entry and returns the new value. In cluster mode the increment runs on the primary, so concurrent calls from many workers never lose updates. `ttlIfNew` applies **only on creation** — subsequent increments don't reset the timer. That makes it a one-line rate-limit bucket without the classic Redis `INCR` + `EXPIRE` race:

```typescript
const count = await cache.incr(`rl:${apiKey}:${minute}`, 1, { ttlIfNew: 120 });
if (count > limitPerMinute) return res.status(429).end();
```

[![@orkify/cache](https://img.shields.io/npm/v/@orkify/cache?label=%40orkify%2Fcache)](https://www.npmjs.com/package/@orkify/cache) **[Full documentation](packages/cache/#readme)**

## Next.js

orkify auto-detects Next.js apps (via `package.json` or `next.config`) and applies production hardening automatically: encryption key management, security header stripping, and version skew protection.

For the full setup — standalone builds, static file handling, cache handlers, and error tracking — install the companion package and follow the [build & deploy guide](packages/next/#build--deploy):

```bash
npm install @orkify/next
```

- **Build & deploy** — requires `output: 'standalone'` in your Next.js config and copying `public/` + `.next/static/` into the standalone directory after building.
- **Cache handlers** — drop-in replacements for Next.js 16 `'use cache'` and ISR cache, backed by `@orkify/cache`. Tag invalidation propagates across all cluster workers. ISR request coalescing prevents duplicate revalidations.
- **Browser error tracking** — captures `window.onerror` and unhandled rejections, normalizes cross-browser stacks to V8 format, and relays them through the regular telemetry pipeline. Zero additional API calls.
- **Server Actions encryption** — auto-generates a stable `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` consistent across workers and reloads.
- **Security header stripping** — blocks CVE-2025-29927 (middleware bypass) and CVE-2024-46982 (cache poisoning) by stripping headers that only Next.js itself may set, also behind a reverse proxy on the same host.
- **Version skew protection** — auto-sets `NEXT_DEPLOYMENT_ID` during deploys so old/new workers coexist safely.

[![@orkify/next](https://img.shields.io/npm/v/@orkify/next?label=%40orkify%2Fnext)](https://www.npmjs.com/package/@orkify/next) **[Full documentation](packages/next/#readme)** | [Example project](examples/nextjs/)

## Socket.IO / WebSocket Support

For WebSocket applications, use the `--sticky` flag to ensure connections from the same client always route to the same worker:

```bash
orkify up socket-server.js -w 4 --sticky --port 3000
```

This extracts session IDs from Socket.IO handshakes and consistently routes connections to the same worker based on a hash of the session ID.

With `--sticky`, orkify itself opens the port and passes the connections on to the workers. By default it listens on `127.0.0.1`, so the port is reachable from the same machine only, for example by a reverse proxy such as nginx. The host your app passes to `listen()` has no effect on this. To accept connections from other machines, or inside a container, set the address with `--host`:

```bash
orkify up socket-server.js -w 4 --sticky --port 3000 --host 0.0.0.0
```

`--host` takes an IP address: `0.0.0.0` for all IPv4 interfaces, `::` for all interfaces, or the address of one interface.

## Log Rotation

orkify automatically rotates process logs to prevent unbounded disk growth. Logs are written to `~/.orkify/logs/` and rotated when a file exceeds the size threshold or on the first write of a new day.

### How It Works

1. When a log file exceeds `--log-max-size` (default: 100 MB) or a new calendar day starts, orkify rotates the file
2. The rotated file is compressed with gzip in the background (typically ~90% compression)
3. Archives older than `--log-max-age` days are deleted
4. If the archive count still exceeds `--log-max-files`, the oldest are pruned

### Defaults

| Setting           | Default | Description                               |
| ----------------- | ------- | ----------------------------------------- |
| `--log-max-size`  | `100M`  | Rotate when file exceeds 100 MB           |
| `--log-max-files` | `90`    | Keep up to 90 rotated archives per stream |
| `--log-max-age`   | `90`    | Delete archives older than 90 days        |

With defaults, each process uses at most ~1 GB of log storage: one 100 MB active file + up to 90 compressed archives (~10 MB each at ~90% compression).

### File Layout

```
~/.orkify/logs/
  myapp.stdout.log                            # active (current writes)
  myapp.stdout.log-20260215T091200.123.gz     # rotated + compressed
  myapp.stdout.log-20260216T143052.456.gz
  myapp.stderr.log                            # active stderr
  myapp.stderr.log-20260217T080000.789.gz
```

Files are named after the process, so the name of a new process must not contain `/` or `\`. Existing processes with such a name keep running.

### Configuration

```bash
# Custom rotation settings
orkify up app.js --log-max-size 50M --log-max-files 30 --log-max-age 30

# Disable rotation (logs grow unbounded)
orkify up app.js --log-max-files 0

# Size accepts K, M, G suffixes
orkify up app.js --log-max-size 500K
orkify up app.js --log-max-size 1G
```

### Viewing Logs

```bash
# View last 100 lines (default)
orkify logs my-api

# View last 500 lines
orkify logs my-api -n 500

# Follow log output (stream new logs)
orkify logs my-api -f

# Show only stdout or stderr
orkify logs my-api --out
orkify logs my-api --err
```

Colors in log lines are kept. Other terminal escape sequences and control characters are removed, so an app cannot change your terminal through its logs. The log files in `~/.orkify/logs` are not changed.

### Flushing Logs

Truncate active log files and remove all rotated archives:

```bash
# Flush logs for all processes
orkify flush

# Flush logs for a specific process
orkify flush my-api
```

## Environment Files

ORKIFY supports loading environment variables from `.env` files using Node.js native `--env-file` flag (Node 20.6+). Pass it via `--node-args`:

```bash
# Daemon mode
orkify up app.js -w 4 --node-args="--env-file=.env"

# Foreground mode
orkify run app.js -w 4 --node-args="--env-file=.env"

# Multiple node args
orkify up app.js --node-args="--env-file=.env --max-old-space-size=4096"
```

The env file format:

```bash
# .env
DATABASE_URL=postgres://localhost:5432/mydb
API_KEY=secret-key-123
NODE_ENV=production
```

Environment variables are passed to both the primary process and all workers in cluster mode.

### Keeping Secrets Out of State

By default `orkify snap` persists the full process environment (including `process.env` inherited values like `PATH`, `HOME`, API keys, etc.) into `~/.orkify/snapshot.yml`. Use `--no-env` to omit environment variables from the snapshot:

```bash
# Start with env loaded from .env file
orkify up app.js -n my-api -w 4 --node-args="--env-file=.env"

# Save without baking env vars into snapshot.yml
orkify snap --no-env

# Snap to a custom file for use as a declarative config
orkify snap config/processes.yml
```

Processes restored via `orkify restore` after a `--no-env` snap will inherit the daemon's own environment. Combined with `--node-args "--env-file .env"`, secrets stay in your `.env` file and are never duplicated into the snapshot.

## Snapshot File

`orkify snap` writes a YAML file to `~/.orkify/snapshot.yml` by default. `orkify restore` reads from the same path.

```bash
# Save and restore — most common usage
orkify snap
orkify restore

# Custom file paths
orkify snap config/processes.yml
orkify restore config/processes.yml
```

### File format

```yaml
version: 1
processes:
  - name: 'api'
    script: '/app/server.js'
    cwd: '/app'
    workerCount: 4
    execMode: 'cluster'
    watch: false
    env:
      NODE_ENV: 'production'
      PORT: '3000'
    nodeArgs: []
    args: []
    killTimeout: 5000
    maxRestarts: 10
    minUptime: 1000
    restartDelay: 100
    sticky: false
mcp:
  transport: 'simple-http'
  port: 8787
  bind: '127.0.0.1'
  cors: '*'
```

The `mcp` section is only present when the MCP HTTP server is running at snapshot time, or set up with `--advanced-http`. It is also used when `orkify restore` starts a deployed release. With `--advanced-http` the server listens again once the dashboard has sent its config; keys are never part of the snapshot. Old snapshots without `mcp` are loaded normally — `orkify restore` skips MCP startup in that case.

### Restore behavior

`orkify restore` brings back what was running. It never moves to another version — that takes a deploy.

1. **With `ORKIFY_API_KEY` + a deploy from the dashboard** — orkify starts the release that was last deployed with success on this server. The files come from disk, the secrets from the dashboard. If the files are gone, exactly that artifact is downloaded again, if it is [signed](#signed-deploys) with a key of the server. If the dashboard cannot be reached, orkify falls back to the local snapshot file, and without a snapshot it starts the release only if it was deployed without secrets.
2. **Without API key or deploy, or after `orkify deploy local`** — orkify goes straight to the local snapshot file (`~/.orkify/snapshot.yml`).
3. **`--no-remote`** — skips the dashboard entirely, always uses the local snapshot.

Every successful deploy brings an existing `~/.orkify/snapshot.yml` up to date, so the snapshot never starts a new release with the settings of an older one. It is saved the way you saved it: a snapshot made with `--no-env` stays without environment variables, and its `mcp` section is kept. Without a snapshot none is created, and snapshots in other files are left alone.

On a new server with neither a deploy nor a snapshot, orkify asks the dashboard for the last successful deployment of this agent and installs it. An artifact that was only uploaded is not installed. The server needs its [public key](#signed-deploys) first, like for any deploy from the dashboard.

```bash
# Restore the last deployed release (if any), otherwise the snapshot
orkify restore

# Always use local snapshot, ignore remote deploy
orkify restore --no-remote
```

The file is plain YAML so you can hand-edit it and use it as a declarative config. Here's what it looks like:

```yaml
version: 1
processes:
  - name: 'my-api'
    script: '/app/dist/server.js'
    cwd: '/app'
    workerCount: 4
    execMode: 'cluster'
    watch: false
    env:
      NODE_ENV: 'production'
    nodeArgs:
      - '--max-old-space-size=4096'
    args: []
    killTimeout: 5000
    maxRestarts: 10
    minUptime: 1000
    restartDelay: 100
    sticky: false
    port: 3000
```

**Required fields:**

| Field       | Description                                               |
| ----------- | --------------------------------------------------------- |
| `processes` | Array of process configs                                  |
| `script`    | Path to the entry script (absolute, or relative to `cwd`) |

**Optional fields:**

| Field           | Default            | Description                                              |
| --------------- | ------------------ | -------------------------------------------------------- |
| `version`       | `1`                | Schema version                                           |
| `name`          | basename of script | Process name                                             |
| `cwd`           | daemon working dir | Working directory                                        |
| `workerCount`   | `1`                | Number of workers (1 = fork mode, >1 = cluster)          |
| `execMode`      | from `workerCount` | `"fork"` or `"cluster"`                                  |
| `watch`         | `false`            | Watch for file changes                                   |
| `watchPaths`    | —                  | Specific paths to watch                                  |
| `env`           | —                  | Environment variables                                    |
| `nodeArgs`      | —                  | Node.js CLI flags (e.g. `["--inspect"]`)                 |
| `args`          | —                  | Script arguments                                         |
| `killTimeout`   | `5000`             | Graceful shutdown timeout in ms                          |
| `maxRestarts`   | `10`               | Max restarts in a row; reset after 60s without a crash   |
| `minUptime`     | `1000`             | Min uptime before a restart counts toward the limit (ms) |
| `restartDelay`  | `100`              | Delay between restarts in ms                             |
| `sticky`        | `false`            | Enable sticky sessions for WebSocket/Socket.IO           |
| `port`          | —                  | Port for sticky session routing                          |
| `host`          | `127.0.0.1`        | IP address the sticky balancer listens on                |
| `reloadRetries` | `3`                | Retries per worker slot during reload (0-3)              |
| `healthCheck`   | —                  | Health check endpoint path (e.g. `/health`)              |
| `cron`          | —                  | [Cron jobs](#cron-scheduler) (array of schedule + path)  |
| `logMaxSize`    | `104857600`        | Max log file size in bytes before rotation (100 MB)      |
| `logMaxFiles`   | `90`               | Max rotated log files to keep (0 = no rotation)          |
| `logMaxAge`     | `7776000000`       | Max age of rotated logs in ms (90 days, 0 = no limit)    |

A minimal config:

```yaml
version: 1
processes:
  - script: /app/dist/server.js
```

All string values are double-quoted in the generated file to prevent YAML type coercion (e.g. `"3000"` stays a string, not an integer). If you hand-edit the file, unquoted env values like `PORT: 3000` or `DEBUG: true` are automatically coerced back to strings when loaded. Quoting is still recommended to avoid surprises (e.g. `1.0` parses as `1`).

## Boot Persistence

To automatically restore processes after a server reboot, use the provided systemd service template.

```bash
# Find your orkify binary path
which orkify

# Copy the template unit (shipped with the npm package)
sudo cp $(npm root -g)/@orkify/cli/boot/systemd/orkify@.service /etc/systemd/system/

# If your orkify binary is not at /usr/local/bin/orkify, edit the unit file:
#   sudo systemctl edit orkify@  →  override ExecStart/ExecStop paths

# Enable for your user
sudo systemctl daemon-reload
sudo systemctl enable orkify@$(whoami)
```

The `@` template runs as the user you specify after the `@`. Replace `$(whoami)` with any username:

```bash
# Run as the "deploy" user
sudo systemctl enable orkify@deploy

# Run as "app"
sudo systemctl enable orkify@app
```

On boot the service calls `orkify restore` to bring back all snapshotted processes, and `orkify kill` on stop. Each user has their own isolated process list under `~/.orkify/`.

Make sure to snapshot your processes so there is something to restore:

```bash
orkify snap
```

### Environment Variables (optional)

To inject environment variables (API keys, database credentials, etc.) into your managed processes, create an env file:

```bash
sudo mkdir -p /etc/orkify
sudo touch /etc/orkify/env
sudo chmod 600 /etc/orkify/env
```

The service template looks for `/etc/orkify/env` and loads it if present. Variables defined there are available to all orkify-managed processes. If orkify runs for several users, put what is only for one of them into `/etc/orkify/<user>.env`, created in the same way with `chmod 600`; units installed before version 1.4.0 need the line `EnvironmentFile=-/etc/orkify/%i.env` for that. The file is read by systemd as root before dropping privileges, so `chmod 600` keeps your secrets safe while still injecting them into the process environment.

`ORKIFY_API_KEY`, `ORKIFY_API_HOST` and the [deploy settings](#securing-deploys-on-the-server) are the exception: only the orkify daemon uses them. Managed processes and deploy commands do not see them. Install and build commands get other variables only [if you list them](#secrets-during-install-and-build).

### File Permissions

Snapshots, logs and the daemon socket contain or give access to the environment of your apps. orkify therefore keeps `~/.orkify` private: directories are created with mode `0700`, files and the socket with `0600`, and an existing directory from an older version is tightened the first time you run orkify after the update. `sudo orkify list --all-users` keeps working, because root is not affected by these modes.

If another user, such as the one your web server runs as, reads files directly from a release in `~/.orkify/deploys`, let the app serve them through the proxy or copy them to a public directory during the build.

Your apps keep the umask orkify was started with. Do not set `UMask=` in the unit to protect orkify's own files: it is not needed and would apply to everything your apps create.

### Starting

To start immediately without rebooting:

```bash
sudo systemctl start orkify@$(whoami)
```

## Container Mode

Use `orkify run` for Docker, Kubernetes, or any container environment where you need the process in the foreground.

### Why `run` instead of `up`?

| Mode          | Command      | Use Case                                    |
| ------------- | ------------ | ------------------------------------------- |
| **Daemon**    | `orkify up`  | Development, servers, long-running services |
| **Container** | `orkify run` | Docker, Kubernetes, any PID 1 scenario      |

In containers, processes run as PID 1 and must handle signals directly. The `run` command:

- Runs in the foreground (no daemon)
- Properly forwards SIGTERM/SIGINT to child processes
- Exits with correct exit codes for orchestrators
- Supports graceful shutdown with configurable timeout

### Single Instance (Fork Mode)

Best for most containers where the orchestrator handles scaling:

```dockerfile
FROM node:22-alpine
WORKDIR /app
COPY . .
RUN npm install && npm run build

CMD ["orkify", "run", "app.js", "--silent"]
```

```yaml
# docker-compose.yml
services:
  api:
    build: .
    deploy:
      replicas: 4 # Let Docker/K8s handle scaling
```

### Cluster Mode (Multi-Core Containers)

For containers with multiple CPUs where you want in-process clustering:

```dockerfile
CMD ["orkify", "run", "app.js", "-w", "4", "--silent"]
```

```yaml
# kubernetes deployment
spec:
  containers:
    - name: api
      command: ['orkify', 'run', 'app.js', '-w', '4', '--silent']
      resources:
        limits:
          cpu: '4' # Match -w count to CPU limit
```

### Socket.IO in Containers

```dockerfile
CMD ["orkify", "run", "server.js", "-w", "4", "--sticky", "--port", "3000", "--host", "0.0.0.0", "--silent"]
```

### Container Options

The `run` command supports the same core options as `up`:

```
-n, --name <name>         Process name
-w, --workers <number>    Number of workers (cluster mode)
--cwd <path>              Working directory
--node-args="<args>"      Arguments passed to Node.js (quoted)
--args="<args>"           Arguments passed to your script (quoted)
--sticky                  Enable sticky sessions for Socket.IO
--port <port>             Port for sticky session routing
--host <address>          IP address for sticky session routing (default: 127.0.0.1)
--kill-timeout <ms>       Graceful shutdown timeout (default: 5000)
--reload-retries <count>  Retries per worker slot during reload (0-3, default: 3)
--silent                  Suppress startup messages (cleaner container logs)
```

### Signal Handling

The `run` command properly handles container signals:

```
Container Orchestrator
        │
        │ SIGTERM (graceful stop)
        ▼
┌─────────────────┐
│   orkify run    │
│                 │──► Forwards SIGTERM to child
│  kill-timeout   │──► Waits up to --kill-timeout ms
│                 │──► SIGKILL if timeout exceeded
└────────┬────────┘
         │
         ▼
   Exit code 0 (graceful) or 143 (SIGTERM) or 137 (SIGKILL)
```

1. **SIGTERM/SIGINT/SIGHUP** → Forwarded to child process(es)
2. **Graceful shutdown** → Waits for `--kill-timeout` ms (default: 5000)
3. **SIGKILL fallback** → Force kills if child doesn't exit in time
4. **Exit codes** → Preserves child exit code (or 128 + signal number)

### Quick Reference

| Scenario               | Command                                                               |
| ---------------------- | --------------------------------------------------------------------- |
| Simple container       | `orkify run app.js --silent`                                          |
| Multi-core container   | `orkify run app.js -w 4 --silent`                                     |
| Socket.IO in container | `orkify run app.js -w 4 --sticky --port 3000 --host 0.0.0.0 --silent` |
| Development (verbose)  | `orkify run app.js`                                                   |
| Long graceful shutdown | `orkify run app.js --kill-timeout 30000 --silent`                     |

## Deployment

orkify includes built-in deployment with automatic rollback. Create a tarball of your project, deploy it locally or through [orkify.com](https://orkify.com), and orkify handles extract → install → build → symlink → reconcile → monitor.

### How It Works

1. **Pack** — `orkify deploy pack` creates a tarball of your project
2. **Deploy** — Deploy locally with `orkify deploy local`, or upload to [orkify.com](https://orkify.com) with `orkify deploy upload` and trigger from the dashboard
3. **Execute** — orkify extracts the artifact, runs install/build, and starts your app
4. **Monitor** — orkify watches for crashes after deploy and automatically rolls back if workers fail

### Deploy Quick Start

Servers only run signed artifacts from the dashboard. Create a key pair once per project, and put the public key on your servers ([how to](#signed-deploys)):

```bash
orkify deploy keygen my-app
export ORKIFY_DEPLOY_SIGNING_KEY="$(cat ~/.orkify/signing-keys/my-app.key)"
```

Then upload:

```bash
# First time: configure deploy settings (saved to orkify.yml)
orkify deploy upload --interactive

# Upload an artifact (defaults to current directory)
orkify deploy upload

# Upload from a specific directory
orkify deploy upload ./myapp

# Bump package.json patch version and upload (e.g. 1.0.0 → 1.0.1)
orkify deploy upload --npm-version-patch

# Explicit API key (alternative to ORKIFY_API_KEY env var)
orkify deploy upload --api-key orkify_xxx
```

#### Files that are left out

`deploy upload` and `deploy pack` skip everything in `.gitignore`, `node_modules`, and files that can hold credentials:

- `.env` and `.env.*` (except `.env.example`, `.env.sample` and `.env.template`)
- `.git-credentials`, `.netrc`, `.pypirc`, `*.p12`, `*.pfx` and SSH keys (`id_rsa`, …)
- `*.pem` and `*.key` files with a private key. Certificates and public keys are included
- `.npmrc`, `.yarnrc` and `.yarnrc.yml` with a token written into them. `${NPM_TOKEN}` is fine

The command lists the files it left out for this reason. To ship one anyway, name it in `orkify.yml`:

```yaml
deploy:
  install: npm ci
  include:
    - .env.production
```

#### Upload Options

| Flag                        | Description                                                                                          |
| --------------------------- | ---------------------------------------------------------------------------------------------------- |
| `--interactive`             | Prompt for deploy settings (saved to orkify.yml)                                                     |
| `--npm-version-patch`       | Bump package.json patch version before upload. Runs no `version` scripts                             |
| `--api-key <key>`           | API key (alternative to `ORKIFY_API_KEY` env var)                                                    |
| `--api-host <url>`          | Override API host URL                                                                                |
| `--signing-key-file <path>` | [Sign](#signed-deploys) with the key in this file (required, or `ORKIFY_DEPLOY_SIGNING_KEY` env var) |

### Local Deploy

Deploy from a local tarball — useful for self-managed servers, air-gapped environments, and custom CI/CD pipelines.

```bash
# Create a deploy artifact
orkify deploy pack ./myapp --output myapp.tar.gz

# Copy to server and deploy
scp myapp.tar.gz server:~/
ssh server orkify deploy local myapp.tar.gz

# With environment variables
orkify deploy local myapp.tar.gz --env-file .env.production
```

### Deploy Configuration

Deploy configuration is stored in `orkify.yml` at your project root:

```yaml
version: 1

deploy:
  install: npm ci
  build: npm run build
  crashWindow: 30
  buildEnv:
    NEXT_PUBLIC_API_URL: 'https://api.example.com'
    NEXT_PUBLIC_SITE_NAME: 'My App'

processes:
  - name: api
    script: dist/server.js
    workerCount: 4
    sticky: true
    port: 3000
    healthCheck: /health
  - name: worker
    script: dist/worker.js
    workerCount: 2
```

The `deploy` section configures build/install steps. The `processes` section defines what gets started — the same format used by `orkify snap`.

### Deploy Options

| Field              | Description                                                                                                  |
| ------------------ | ------------------------------------------------------------------------------------------------------------ |
| `install`          | Install command (auto-detected: npm, yarn, pnpm, bun)                                                        |
| `build`            | Build command (optional, runs after install)                                                                 |
| `buildEnv`         | Build-time-only env vars (e.g. `NEXT_PUBLIC_*`). Not passed to runtime processes                             |
| `installSecrets`   | Names of the secrets the install command gets ([details](#secrets-during-install-and-build))                 |
| `buildSecrets`     | Names of the secrets the build command gets                                                                  |
| `include`          | Credential-like files to ship anyway, as `.gitignore` patterns ([details](#files-that-are-left-out))         |
| `crashWindow`      | Seconds to monitor for crashes after deploy (default: 30)                                                    |
| `sourcemaps`       | `false` excludes `.map` files from the artifact                                                              |
| `publicSourceMaps` | Next.js: `true` keeps browser source maps public in `.next/static` (default: moved to `.orkify/sourcemaps/`) |

### Secrets During Install and Build

Your app gets all project secrets when it runs. The install and build commands do not: they run code of every dependency, so they only get the ones you list.

```yaml
deploy:
  install: npm ci
  build: npm run build
  installSecrets:
    - NPM_TOKEN
  buildSecrets:
    - DATABASE_URL
```

- The same goes for variables of the server (e.g. from `/etc/orkify/env`) and for `--env-file` of `orkify deploy local`. What tools need to work is always passed: `PATH`, `HOME`, proxy and locale settings, `npm_config_*` and the like, but no registry tokens: list those in `installSecrets`, as well as `SSH_AUTH_SOCK` if you install from private Git repositories with an SSH agent. The address of a proxy or registry is passed as it is, including a password in it.
- Values that frameworks put into browser files anyway need no listing: `NEXT_PUBLIC_*`, `NUXT_PUBLIC_*`, `EXPO_PUBLIC_*`, `PUBLIC_*`, `VITE_*`, `REACT_APP_*`, `VUE_APP_*` and `GATSBY_*`.
- The build log names the project secrets that were left out. For server variables it only says how many, and `~/.orkify/daemon.log` names them. `NODE_ENV` is left out without a note, because npm would skip devDependencies.
- Check that note after your first deploy: a build can succeed without a value and still be wrong, e.g. when a page is rendered without its URL.
- For Next.js, `NEXT_SERVER_ACTIONS_ENCRYPTION_KEY` and `NEXT_DEPLOYMENT_ID` are passed to the build, which needs them.
- If a build only checks that a variable exists, put a placeholder into `buildEnv` instead of listing the real secret.

This keeps secrets away from scripts that read their environment. It is not a sandbox: the commands run as the same user as your apps and orkify, so a script that looks for them can still find secrets, for example in `~/.orkify/snapshot.yml`.

### Securing Deploys on the Server

Three settings limit what the dashboard can do on a server. Set them where the daemon gets its environment, e.g. in `/etc/orkify/env`, and restart the service (`systemctl restart`). The dashboard cannot change them.

| Variable                    | Description                                                                                                                                               |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ORKIFY_REMOTE_DEPLOYS`     | `off` refuses every deploy from the dashboard. Metrics, logs, alerts and `orkify deploy local` keep working                                               |
| `ORKIFY_ALLOW_SECRET_ENV`   | Names of blocked project secrets to allow, separated by commas, e.g. `NODE_OPTIONS`                                                                       |
| `ORKIFY_DEPLOY_VERIFY_KEYS` | Public keys, separated by commas. Deploys from the dashboard need a signature of one of them. Without a key, all are refused ([details](#signed-deploys)) |

Remote deploys stay off, also for a daemon that is started later without the setting, until you set `ORKIFY_REMOTE_DEPLOYS=on` and restart the service (without a service: run `orkify kill`, then start again with `on`). Removing the variable or `orkify daemon-reload` is not enough. A remote deploy that is running when you turn them off stops, unless it already went live. Any value other than `on`, `1`, `true` or `yes` counts as `off`.

With `ORKIFY_REMOTE_DEPLOYS=off`, `orkify restore` still starts a release that is on disk, with the project secrets from the dashboard, but never downloads one. It does not cover an MCP server started with `--advanced-http`, whose keys are managed in the dashboard: a key with access to `up` can start scripts.

**Blocked secrets.** Some environment variables decide which code a program runs or whom it trusts, such as `NODE_OPTIONS`, `NODE_PATH`, `LD_PRELOAD`, `BASH_ENV`, `PATH`, `GIT_SSH_COMMAND`, `npm_config_*`, `AWS_CONFIG_FILE` and `NODE_TLS_REJECT_UNAUTHORIZED`. As project secrets they are blocked: a deploy fails before anything changes and names them, and `orkify restore` starts the app without them and prints a warning. The same happens to names and values that no environment can hold. The list covers the known names; it cannot cover every program and library. You can still set them on the server or in `orkify.yml`. For more memory, for example, use `nodeArgs: ['--max-old-space-size=4096']`.

### Signed Deploys

Your servers only run artifacts from the dashboard that you signed: not even a dashboard that was taken over can bring its own code to them. This cannot be turned off. A server without a key refuses every deploy from the dashboard.

```bash
orkify deploy keygen my-app
```

This creates two keys, named after the project:

1. **The private key signs.** It is in `~/.orkify/signing-keys/my-app.key`. Store its content as the secret `ORKIFY_DEPLOY_SIGNING_KEY` in your CI, and `orkify deploy upload` signs every artifact. Without a key it uploads nothing. It never packs the key: a `*.key` or `*.pem` file with it is left out like other private keys, and with the key in any other file the upload stops. Keep it away from your servers and from the dashboard.
2. **The public key checks.** Put the line that the command prints into the environment of orkify on each server, e.g. `/etc/orkify/env`, and restart the service. If orkify runs for several users, give each one only the key of its own project, in `/etc/orkify/<user>.env`. A unit installed before version 1.4.0 ignores that file until you add the line `EnvironmentFile=-/etc/orkify/%i.env` next to the one for `/etc/orkify/env`:

```bash
ORKIFY_DEPLOY_VERIFY_KEYS=orkify-verify:my-app:...
```

3. **Check that it is on.** `~/.orkify/daemon.log` on the server says `Deploys from the dashboard need a signature of: my-app (SHA256:...)`, with the fingerprint that `keygen` printed.

Take the public key from there or from your own notes, never from the dashboard, which shows the public keys of a project as well: one that was taken over would show you its own.

For every deploy from the dashboard and before anything is unpacked, the server checks that

- the signature is by one of its keys, and for the name of that key
- the file is the one that was signed
- the artifact is newer than the newest one that ran on this server, or ran there before. So you can roll back, but nobody can bring in an old version that this server skipped. To deploy one, upload it again. Each server only knows its own past: on one that was added or rebuilt later, a rollback to an older version is refused until you upload that version again. A server that ran none yet accepts any that was ever signed

The commands, processes and all other deploy settings come from the signed `orkify.yml`, never from the dashboard. Project secrets still do: a secret with the name of a variable in `env` replaces it. If a check fails, the running version stays and the dashboard shows the reason.

**In CI**, sign in a job of its own, without the dependencies of your project: code that runs next to the key can steal it, or change the files before they are signed. `orkify deploy upload` needs only the source. On GitHub, put the key into an environment with required reviewers.

**To replace a key**, add the new public key on the servers next to the old one, switch the secret in your CI, upload and deploy, then remove the old public key. From then on, you cannot roll back to artifacts that were signed with the old key: upload that version again. If a private key was stolen, remove its public key first.

- The keys stay in effect, also for a daemon that is started later without the setting, until you set other ones and restart the service (without a service: run `orkify kill`, then `orkify restore` with the new setting). `orkify run` applies its setting as well, also for later daemons of the same user. Any command can bring the first keys. Later, only `orkify restore` changes them, which is what the service runs. Other commands can come from a shell with an old setting; they print a warning. `orkify daemon-reload` is not enough. `~/.orkify/daemon.log` shows the fingerprints of the keys at every start, and a deployment in the dashboard says **Signature verified** for each server that checked it. With no key, or a value that is none, the server refuses all deploys from the dashboard.
- A signature does not say what an artifact is meant for. Use one key pair per project, and another one for staging: whatever is signed with the key of production can be deployed there. Sign only what may go live.
- `orkify deploy local` needs no signature: whoever can run it has access to the server already. It does not count as the newest version either: a signed artifact that was uploaded before it can still be deployed.
- Releases that are on the server already are started without a check, for example by `orkify restore`.
- The dashboard still supplies the project secrets, apart from the blocked ones, and can restart or stop your processes. An MCP server started with `--advanced-http` has its keys managed there as well, and a key with access to `up` can start scripts.
- **Upgrading from a version before 1.4.0:** those versions run unsigned artifacts. First update the CLI where you upload, for example in your CI, and give it the private key. Then put the public key on the server, and upgrade the server last. Releases that are on the server keep running and come back after a restart, but nothing new can be deployed from the dashboard until the key is set. To go back to an unsigned version, upload it again.

### Deploy Lifecycle

```
Pack → [Upload] → Extract → Install → Build → Reconcile → Monitor → Success
                                                                  │
                                                 Crash detected?  │
                                                                  ▼
                                                      Auto-rollback
```

On deploy (both local and remote), orkify **reconciles** running processes against the `processes` in `orkify.yml`:

- **New processes** are started
- **Unchanged processes** get a zero-downtime reload in cluster mode, with the new release's environment variables and secrets. In fork mode (one worker) and on Windows they are restarted
- **Changed processes** (different script, worker count, port, etc.) are replaced, as are cluster processes that never report that they are ready
- **Removed processes** are stopped

If the project secrets cannot be fetched from the dashboard, the deploy fails before anything changes, and the running version stays.

The daemon keeps the previous release on disk. If the new version does not start, or workers crash within the monitoring window, orkify automatically rolls back to the previous version. Another deploy, such as a rollback that you start yourself, does not wait for that window: it replaces the version at once, and the one before counts as failed.

## SaaS Platform

[orkify.com](https://orkify.com) is an optional paid companion that provides:

- **Deploy management** — Upload artifacts, trigger deploys, track rollout status
- **Real-time metrics** — CPU, memory, and event loop monitoring with historical data
- **Log streaming** — Centralized log aggregation from all your servers
- **Crash detection** — Automatic error capture with stack traces and context
- **Remote control** — Start, stop, restart, and reload processes from the dashboard
- **Secrets management** — Encrypted environment variables injected at deploy time
- **Multi-server** — Manage processes across all your servers from one dashboard
- **Support chat** — Embeddable widget that routes visitor messages to Discord — [![@orkify/chat](https://img.shields.io/npm/v/@orkify/chat?label=%40orkify%2Fchat)](https://www.npmjs.com/package/@orkify/chat)

The CLI works standalone without orkify.com. Connect it by setting an API key:

```bash
ORKIFY_API_KEY=orkify_xxx orkify up app.js
```

## Source Map Support

When your application uses a bundler (webpack, esbuild, turbopack, rollup, vite), errors from minified or bundled code are automatically resolved to their original source locations using source maps.

The daemon reads `.map` files from disk at runtime and resolves every frame in the error's stack trace back to the original file, line, and column. The dashboard then shows the original source code instead of minified output. Resolution happens on your server: the source maps themselves are never uploaded, and there is no build-time upload step.

If the process is connected to the dashboard (`ORKIFY_API_KEY`), the resolved result is part of each error report, and that includes a small piece of your source code:

- **Sent**: for each stack frame of your own code (up to 10 per error, not `node_modules` or Node.js internals), the file path, line, column, and up to 11 lines of source: the line itself, 5 before and 5 after. Without a source map, the same lines of the bundled file. Also the error's name, message and stack, the last log lines of the worker, and process diagnostics such as memory usage.
- **Not sent**: source maps, whole files, and any code that is not next to a frame of a reported error.

Without an API key nothing is sent. For browser errors you can turn the source lines off with `createErrorHandler({ sourceContext: false })`, see [`@orkify/next`](packages/next/README.md#source-code-in-error-reports). Keep secrets out of source code in any case: a hardcoded key next to a line that throws would be in the report.

To send no source lines at all, for errors on the server as well as in the browser, set `ORKIFY_SOURCE_CONTEXT=off` (or `0` or `false`):

```bash
ORKIFY_SOURCE_CONTEXT=off ORKIFY_API_KEY=orkify_xxx orkify up app.js
```

Source maps are still applied: the dashboard shows the original file, line and column of each frame, but no code. Message, stack and log lines are sent as before, so code that your app or Node.js prints there is not removed. Like the API key, this is a setting of the orkify daemon and applies to all its processes. If the daemon is already connected to the dashboard, apply it with `ORKIFY_SOURCE_CONTEXT=off orkify daemon-reload`. If orkify starts at boot, add it to the [environment file](#environment-variables-optional), or it is back on after the next boot.

This works automatically when `.map` files are present alongside the bundled output. All major bundlers include `sourcesContent` in their source maps by default, so resolution works even when original source files aren't on disk.

### Next.js

Next.js does not emit server-side source maps by default. To enable them, add the following to your `next.config.ts`:

```ts
const nextConfig: NextConfig = {
  experimental: {
    serverSourceMaps: true,
  },
};
```

This applies to both webpack and turbopack modes. With this option enabled, errors from API routes and server components will resolve to the original TypeScript source. Browser errors captured via [Frontend Error Tracking](#frontend-error-tracking) go through the same source map resolution pipeline, so minified client-side stacks are mapped back to original source locations.

### Deploy Artifacts

Source maps are available on the deploy target as long as your bundler generates them. In most setups, the build output directory (`.next/`, `dist/`) is gitignored and excluded from the tarball — the deploy `build` step regenerates everything including `.map` files on the target.

If your build output is committed and you want to exclude `.map` files from the artifact (smaller uploads), set `sourcemaps: false` in your `orkify.yml`:

```yaml
deploy:
  install: npm ci
  build: npm run build
  sourcemaps: false
```

Or use the `--no-sourcemaps` flag:

```bash
orkify deploy upload --no-sourcemaps
orkify deploy pack --no-sourcemaps
```

### Error Grouping

Errors are grouped on the dashboard by a fingerprint computed from the error type, message, file, and function name:

- **Function name over line number.** When a function name is available (from the stack trace or source map), the fingerprint uses `file + function name` instead of `file + line number`. This means errors stay grouped even when lines shift between deploys.
- **Error type included.** A `TypeError` and a `ReferenceError` at the same location produce different groups.
- **Message normalization.** Dynamic values (UUIDs, numbers, IP addresses, hex strings) are stripped from the message before hashing, so `"User 123 not found"` and `"User 456 not found"` group together.
- **Fallback.** When no function name is available (anonymous functions, top-level code), the fingerprint falls back to `file + line number`.

If you upgrade from a version without this algorithm, existing error groups will re-fingerprint once. This is expected — the new groups are more stable.

## Cron Scheduler

The daemon includes a built-in cron scheduler that dispatches HTTP requests to managed processes on a schedule. This lets you trigger periodic tasks (health checks, cleanup jobs, cache warming) without external cron infrastructure.

### Usage

```bash
# Run a cron job every 2 minutes
orkify up app.js --cron "*/2 * * * * /api/cron/heartbeat-check"

# Multiple cron jobs
orkify up app.js \
  --cron "*/2 * * * * /api/cron/heartbeat-check" \
  --cron "0 * * * * /api/cron/cleanup"
```

The `--cron` format is `"<schedule> <path>"` — the last whitespace-delimited token is the HTTP path, everything before it is the cron expression.

### Ecosystem Config

```yaml
# orkify.yml
processes:
  - name: web
    script: server.js
    workers: 4
    cron:
      - schedule: '*/2 * * * *'
        path: /api/cron/heartbeat-check
      - schedule: '0 * * * *'
        path: /api/cron/cleanup
        method: POST # default: GET
        timeout: 60000 # ms, default: 30000
```

### How It Works

1. When a job is due, the scheduler looks up the process port via the orchestrator
2. It makes an HTTP request to the address your app listens on (e.g. `http://127.0.0.1:{port}{path}`) with the cron secret as `Authorization: Bearer <secret>`. The `Host` header is that address, not `localhost`. If orkify cannot detect the address, because a child process of your app opens the port, it uses `127.0.0.1`
3. In cluster mode, the OS routes each request to a single worker — no duplication across workers
4. The port is auto-detected when your app calls `server.listen()` — works in both fork and cluster mode

### Limits

| Limit            | Value    | Reason                                                                      |
| ---------------- | -------- | --------------------------------------------------------------------------- |
| Minimum interval | 1 minute | Cron has minute granularity; jobs fire within seconds of their target time  |
| Maximum interval | 24 hours | Cron jobs running less frequently than daily should use external scheduling |

Sub-minute schedules (e.g. 6-field expressions with seconds like `*/30 * * * * *`) are rejected at registration time with a clear error.

### Overlap Prevention

Each job tracks a `running` flag. If a previous invocation is still in-flight when the next tick fires, the job is skipped. This prevents slow handlers from stacking up.

### Cron Secret

When cron jobs are configured, orkify generates a random secret per process and:

1. Sets `ORKIFY_CRON_SECRET` in the child process environment
2. Sends it as `Authorization: Bearer <secret>` on every cron request

Your route should validate the header to ensure only the daemon can trigger it:

```ts
export async function GET(request: NextRequest) {
  const secret = process.env.ORKIFY_CRON_SECRET;
  const authHeader = request.headers.get('authorization');
  // Without the first check, "Bearer undefined" would pass when the variable is not set
  if (!secret || authHeader !== `Bearer ${secret}`) {
    return new Response('Unauthorized', { status: 401 });
  }
  // ... handle cron job
}
```

The variable is only set for a process that has cron jobs, so always check that it is there before comparing. The secret is created once per process and kept across restarts and reloads; a process that is deleted and started again gets a new one. No config needed. You can also check `process.env.ORKIFY_CRON_SECRET` to detect whether orkify cron is active (e.g. to skip internal timers).

### Persistence and Recovery

Cron jobs are part of the process config and persisted in snapshots. They survive:

- **`orkify snap` / `orkify restore`** — cron config is saved and restored with the snapshot
- **`orkify daemon-reload`** — the daemon captures running configs (including cron), starts a new daemon, and restores them
- **Daemon crash** — crash recovery spawns a new daemon and restores all process configs including cron jobs

In all cases, cron jobs are re-registered automatically when the process is restored. The first tick after recovery evaluates the cron expression from the current time, so no "catch-up" runs are fired for ticks missed while the daemon was down.

### Edge Cases

| Scenario                             | Behavior                                                                    |
| ------------------------------------ | --------------------------------------------------------------------------- |
| Process has no detected port         | Job logs "no port detected, skipping" and advances to next run              |
| Process is down or restarting        | Job logs "process is not up, skipping" and advances to next run             |
| Process is stopped (`orkify down`)   | Cron jobs are unregistered immediately                                      |
| Process is deleted (`orkify delete`) | Cron jobs are unregistered immediately                                      |
| HTTP request fails or times out      | Error is logged, job advances to next run                                   |
| Daemon crashes mid-tick              | Crash recovery restores all configs; in-flight requests are lost (no retry) |
| Invalid cron expression              | Rejected at registration with an error message                              |
| Deploy reconcile                     | New cron config from `orkify.yml` is registered after reconcile completes   |

## MCP Integration

orkify includes a built-in [Model Context Protocol](https://modelcontextprotocol.io/) server, enabling AI assistants like Claude Code to manage your processes directly. It supports two transports:

- **Stdio** (default) — for local AI tools running on the same machine. No auth needed.
- **HTTP** — for remote AI agents over the network. Authenticated via bearer tokens.

### Stdio Mode (Local)

Stdio is the default transport. The MCP client spawns orkify as a subprocess — same user, same machine, no network involved. No authentication is required.

There are three ways to register the MCP server with your AI tools:

#### Option A — `add-mcp` (multi-tool)

[`add-mcp`](https://github.com/nicepkg/add-mcp) auto-detects installed AI tools (Claude Code, Cursor, VS Code, Windsurf, etc.) and writes the correct config for each one.

```bash
# Install once (global)
npm install -g add-mcp

# Auto-detect tools and register orkify (interactive)
npx add-mcp "orkify mcp"

# Register globally (user-level, all projects)
npx add-mcp "orkify mcp" -g

# Target a specific tool
npx add-mcp "orkify mcp" -a claude-code
npx add-mcp "orkify mcp" -a cursor
npx add-mcp "orkify mcp" -a vscode
```

#### Option B — Claude Code CLI

If you only use Claude Code:

```bash
claude mcp add orkify -- orkify mcp
```

#### Option C — Manual JSON

Add to your Claude Code MCP settings (`~/.claude/settings.json`):

```json
{
  "mcpServers": {
    "orkify": {
      "command": "orkify",
      "args": ["mcp"]
    }
  }
}
```

For Cursor, VS Code, and other tools, consult their docs for the equivalent MCP config location.

### HTTP Mode (Remote)

HTTP mode starts an authenticated HTTP server inside the daemon that remote AI agents can connect to. Because it runs in-process with the daemon, the MCP server is automatically managed by `orkify kill`, `orkify snap`/`orkify restore`, `orkify daemon-reload`, and crash recovery.

#### 1. Generate a key

```bash
# Full access (all tools)
orkify mcp keygen --name "my-agent"

# Read-only (list and logs only)
orkify mcp keygen --name "monitor" --tools list,logs

# Ops access (specific tools)
orkify mcp keygen --name "ops" --tools list,logs,restart,reload,down

# Restrict to specific IPs (individual or CIDR)
orkify mcp keygen --name "ci-agent" --allowed-ips "10.0.0.0/8,192.168.1.50"
```

The command prints the token to stdout and adds it to `~/.orkify/mcp.yml`.

#### 2. Start the HTTP server

```bash
# Default: localhost:8787
orkify mcp --simple-http

# Custom port and bind address
orkify mcp --simple-http --port 9090 --bind 0.0.0.0
```

#### 3. Manage the HTTP server

```bash
# Check if the MCP HTTP server is running
orkify mcp status

# Stop the MCP HTTP server
orkify mcp stop
```

#### 4. Connect a client

MCP clients authenticate with `Authorization: Bearer <token>`:

```bash
curl -X POST http://localhost:8787/mcp \
  -H "Authorization: Bearer orkify_mcp_..." \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"test","version":"1.0.0"}}}'
```

#### 5. Register with AI tools

**`add-mcp`:**

```bash
npx add-mcp "http://your-server:8787/mcp" \
  --header "Authorization: Bearer orkify_mcp_..." \
  -n orkify
```

**Claude Code CLI:**

```bash
claude mcp add --transport http \
  --header "Authorization: Bearer orkify_mcp_..." \
  orkify http://your-server:8787/mcp
```

#### HTTP Options

```
--simple-http              Use HTTP transport with local key auth
--port <port>          HTTP port (default: 8787)
--bind <address>       HTTP bind address (default: 127.0.0.1)
--cors <origin>        Enable CORS ("*", a specific URL, or comma-separated URLs)
```

#### CORS (Browser Clients)

By default, browser-based MCP clients are blocked by CORS policy. Enable CORS with the `--cors` flag:

```bash
# Allow any origin
orkify mcp --simple-http --cors "*"

# Allow a specific origin
orkify mcp --simple-http --cors "https://dashboard.example.com"
```

When a specific origin is set (not `*`), the server includes a `Vary: Origin` header for correct HTTP caching. OPTIONS preflight requests are handled automatically and cached for 24 hours.

With CORS enabled for an origin, that origin also passes the `Origin` check below. `--cors "*"` turns the `Origin` check off.

#### Host and Origin Checks

To protect local servers from requests made by web pages (DNS rebinding), the server answers `403` in these cases:

- **`Origin`**: the request has an `Origin` header, and it is neither `localhost`, the bind address, a host in `allowedHosts`, nor an origin in `--cors` or `allowedOrigins`. Clients other than browsers do not send this header and are not affected.
- **`Host`**: the server is bound to a loopback address (the default, `127.0.0.1`), and the client used a host name other than `localhost`, a loopback address or one in `allowedHosts`. On other bind addresses, the host is only checked if `allowedHosts` is set.

If a reverse proxy in front of the server passes on the public host name (`proxy_set_header Host $host` in nginx), or a web app calls the server, add them to `~/.orkify/mcp.yml`. This applies to `--simple-http` and `--advanced-http`:

```yaml
allowedHosts:
  - mcp.example.com
allowedOrigins:
  - https://dashboard.example.com
keys:
  # ...
```

### Key Management

Keys are stored in `~/.orkify/mcp.yml` (created with `0600` permissions):

```yaml
keys:
  - name: my-agent
    token: orkify_mcp_a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6
    tools:
      - '*'

  - name: monitor
    token: orkify_mcp_f6e5d4c3b2a1f6e5d4c3b2a1f6e5d4c3b2a1f6e5d4c3b2a1
    tools:
      - list
      - logs

  - name: ci-agent
    token: orkify_mcp_9876543210ab9876543210ab9876543210ab9876543210ab
    tools:
      - list
      - logs
      - restart
      - reload
      - down
    allowedIps:
      - 10.0.0.0/8
      - 192.168.1.50
```

Each key has:

| Field        | Description                                                      |
| ------------ | ---------------------------------------------------------------- |
| `name`       | Unique identifier for logging and error messages                 |
| `token`      | Bearer token (`orkify_mcp_` + 48 hex chars)                      |
| `tools`      | Allowed MCP tools — `["*"]` for all, or explicit list            |
| `allowedIps` | Optional IP allowlist — individual IPs or CIDRs (all if omitted) |

#### Keygen Options

```
orkify mcp keygen [--name <name>] [--tools <tool,...>] [--allowed-ips <ips>]

--name <name>           Key name for identification, must be unique (default: "default")
--tools <tools>         Comma-separated list of allowed tools (default: all)
--allowed-ips <ips>     Comma-separated IPs or CIDRs (default: all)
```

#### Editing Keys

The config file is plain YAML — you can hand-edit it to rename keys, change tool permissions, or remove keys. The server reloads the config on `SIGHUP` or file change (polled every 2 seconds), so changes take effect without restarting, also for clients that are already connected.

The rules of a request always come from the token it presents:

- `keygen` refuses to write if `mcp.yml` cannot be read, for example after a typo, so no key gets lost.
- `keygen` refuses a name that is already in use. If an existing file has several keys with the same name, they all keep working, each with its own `tools` and `allowedIps`, and orkify logs a warning. Rename them to tell them apart.
- If the same `token` is listed more than once with different `tools` or `allowedIps`, it is refused (401) until only one entry is left.
- `allowedIps` is compared with the address of the TCP connection. `X-Forwarded-For` and similar headers are ignored, so behind a reverse proxy every client has the address of the proxy: restrict client addresses in the proxy instead. Entries that are not an IP address or CIDR range match nothing.

### Tool Scoping

When a key has a restricted `tools` list, any call to a tool not in the list returns a `FORBIDDEN` error. This lets you create read-only keys for monitoring dashboards or limited-access keys for specific teams.

Valid tool names: `list`, `logs`, `snap`, `listAllUsers`, `up`, `down`, `restart`, `reload`, `delete`, `restore`, `kill`.

What a scope allows:

| Scope                                         | Allows                                                                                                                                                                      |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `list`, `logs`, `listAllUsers`                | Read-only. Logs often contain sensitive data, so give out `logs` with care                                                                                                  |
| `down`, `restart`, `reload`, `delete`, `kill` | Interrupt processes that already exist. `restart` and `reload` run their script again as it is on disk now                                                                  |
| `snap`                                        | Overwrite the saved process list (`~/.orkify/snapshot.yml`), which `restore` and autostart use. Includes environment variables unless `noEnv` is set; they are not returned |
| `restore`                                     | Start every process in the saved snapshot                                                                                                                                   |
| `up`                                          | Start any script with any Node.js arguments                                                                                                                                 |

> **Tools that start processes are equivalent to shell access.** A key with `up`, `restore` or `*` can run code as the user the daemon runs as. Only give such a key to someone you would give a shell to. The same goes for anything else that starts processes, such as deploy access.

`snap` and `restore` only work on the snapshot of the daemon. They take no file path over MCP and answer with an error if a client sends `file`; use `orkify snap <file>` and `orkify restore <file>` on the command line instead.

### Untrusted Content in Results

Log lines, process names and error messages are written by your applications, and often by their users. They can contain text that tries to give instructions to an AI assistant. orkify helps the assistant tell the difference:

- The first content item of a result is the data. If it can contain such text, a second item says that it is untrusted, and the result has `"com.orkify/untrusted": true` in `_meta`.
- Escape sequences, control characters and invisible Unicode characters are removed.
- `logs` returns at most 2,000 lines per file and 200,000 characters in total, keeping the newest. Other values are cut at 8,192 characters.

This lowers the risk but cannot rule it out. Keep a confirmation step for tools that change something, and prefer read-only keys.

### Available MCP Tools

| Tool           | Description                                     |
| -------------- | ----------------------------------------------- |
| `up`           | Start a new process with optional configuration |
| `down`         | Stop process(es) by name, ID, or "all"          |
| `restart`      | Hard restart (stop + start)                     |
| `reload`       | Zero-downtime rolling reload                    |
| `delete`       | Stop and remove from process list               |
| `list`         | List all processes with status and metrics      |
| `listAllUsers` | List processes from all users (requires sudo)   |
| `logs`         | Get recent log lines from a process             |
| `snap`         | Snapshot process list for later restoration     |
| `restore`      | Restore previously saved processes              |
| `kill`         | Stop the ORKIFY daemon                          |

### Example Usage

Once configured, you can ask Claude to manage your processes:

- "Start my API server with 4 workers"
- "List all running processes"
- "Reload the web app with zero downtime"
- "Show me the logs for the worker process"
- "Stop all processes"

## Architecture

### Daemon Mode (`orkify up`)

```
┌─────────────────────────────────────────────────────────────┐
│                       CLI (orkify up)                       │
└─────────────────────────────┬───────────────────────────────┘
                              │ IPC (Unix Socket / Named Pipe)
┌─────────────────────────────▼───────────────────────────────┐
│                          Daemon                             │
│  ┌───────────────────────────────────────────────────────┐  │
│  │                      Orchestrator                     │  │
│  └───────────────────────────┬───────────────────────────┘  │
│                              │                              │
│  ┌───────────────────────────▼───────────────────────────┐  │
│  │                    ManagedProcess                     │  │
│  │                                                       │  │
│  │  Fork Mode (-w 1):        Cluster Mode (-w N):        │  │
│  │  ┌─────────────┐          ┌─────────────────────┐     │  │
│  │  │   Child     │          │   ClusterWrapper    │     │  │
│  │  │   Process   │          │      (Primary)      │     │  │
│  │  └─────────────┘          │  ┌─────┐ ┌─────┐    │     │  │
│  │                           │  │ W1  │ │ W2  │    │     │  │
│  │                           │  └─────┘ └─────┘    │     │  │
│  │                           │  ┌─────┐ ┌─────┐    │     │  │
│  │                           │  │ W3  │ │ W4  │    │     │  │
│  │                           │  └─────┘ └─────┘    │     │  │
│  │                           └─────────────────────┘     │  │
│  └───────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────┘
```

### Container Mode (`orkify run`)

```
┌─────────────────────────────────────────────────────────────┐
│                    Container (PID 1)                        │
│  ┌───────────────────────────────────────────────────────┐  │
│  │                   orkify run                          │  │
│  │                                                       │  │
│  │  Fork Mode (-w 1):        Cluster Mode (-w N):        │  │
│  │  ┌─────────────┐          ┌─────────────────────┐     │  │
│  │  │   Child     │◄─SIGTERM │   ClusterWrapper    │     │  │
│  │  │   Process   │          │      (Primary)      │     │  │
│  │  └─────────────┘          │  ┌─────┐ ┌─────┐    │     │  │
│  │                           │  │ W1  │ │ W2  │◄─SIGTERM │  │
│  │                           │  └─────┘ └─────┘    │     │  │
│  │                           └─────────────────────┘     │  │
│  └───────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────┘
```

## Requirements

- Node.js 22.18.0 or higher
- **Cross-platform:** macOS, Linux, Windows (uses Unix sockets on macOS/Linux, Named Pipes on Windows)

## License

Apache License 2.0 - see [LICENSE](LICENSE) for details.
