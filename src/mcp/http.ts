import type { OAuthTokenVerifier } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import express, { type NextFunction, type Request, type Response } from 'express';
import { randomUUID } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { MCP_MAX_SESSIONS, MCP_MAX_SESSIONS_PER_KEY } from '../constants.js';
import {
  isIpAllowed,
  loadMcpConfig,
  LocalConfigVerifier,
  type McpConfig,
  startConfigWatcher,
} from './auth.js';
import { checkRequestSource } from './request-source.js';
import { createMcpServer } from './server.js';

export interface HttpOptions {
  port: number;
  bind: string;
  /** Enable CORS — "*" for any origin, a specific origin URL, or comma-separated origins. */
  cors?: string;
  /** Skip registering SIGTERM/SIGINT handlers (used when running inside the daemon). */
  skipSignalHandlers?: boolean;
  /** Custom token verifier — when provided, skips LocalConfigVerifier and local config watcher. */
  tokenVerifier?: OAuthTokenVerifier;
}

export interface McpHttpServer {
  /** Gracefully close all sessions and stop the HTTP server. */
  shutdown(): Promise<void>;
  /** The underlying Node.js HTTP server (for testing). */
  server: Server;
}

// How long a session can be idle before it's reaped (30 minutes)
const SESSION_TTL_MS = 30 * 60 * 1000;
// How often to check for expired sessions (5 minutes)
const SWEEP_INTERVAL_MS = 5 * 60 * 1000;

// The server runs in the daemon. Connections must not use up its file descriptors.
const MAX_CONNECTIONS = 100;
/** Time for the headers of a request, also for the first one on a new connection. */
const HEADERS_TIMEOUT_MS = 10_000;
/** Time for a whole request. Responses, such as an open event stream, can take longer. */
const REQUEST_TIMEOUT_MS = 30_000;
const KEEP_ALIVE_TIMEOUT_MS = 5000;
const TIMEOUT_CHECK_INTERVAL_MS = 2000;
/** Time for running requests when the server stops. */
const SHUTDOWN_GRACE_MS = 2000;
const ERROR_LOG_INTERVAL_MS = 60_000;

export async function startMcpHttpServer(options: HttpOptions): Promise<McpHttpServer> {
  const verifier = options.tokenVerifier ?? new LocalConfigVerifier();
  const app = express();

  // Host and Origin check — first, so a refused page learns nothing else
  app.use('/mcp', (req, res, next) => {
    let config: Partial<McpConfig> = {};
    try {
      config = loadMcpConfig();
    } catch (err) {
      console.error('Failed to load MCP config:', (err as Error).message);
    }
    const refused = checkRequestSource(
      { host: req.headers.host, origin: req.headers.origin },
      {
        bind: options.bind,
        cors: options.cors,
        allowedHosts: config.allowedHosts,
        allowedOrigins: config.allowedOrigins,
      }
    );
    if (refused) {
      res.status(403).json({ jsonrpc: '2.0', error: { code: -32000, message: refused } });
      return;
    }
    next();
  });

  // CORS middleware — must run before auth so OPTIONS preflights aren't rejected with 401
  if (options.cors) {
    const raw = options.cors;
    const isWildcard = raw === '*';
    const origins = isWildcard ? [] : raw.split(',').map((o) => o.trim());
    const isMulti = origins.length > 1;

    app.use('/mcp', (req, res, next) => {
      if (isWildcard) {
        res.header('Access-Control-Allow-Origin', '*');
      } else if (isMulti) {
        const reqOrigin = req.headers.origin;
        if (reqOrigin && origins.includes(reqOrigin)) {
          res.header('Access-Control-Allow-Origin', reqOrigin);
        }
        res.header('Vary', 'Origin');
      } else {
        // Single origin — always echo (backward compat)
        res.header('Access-Control-Allow-Origin', origins[0]);
        res.header('Vary', 'Origin');
      }

      res.header('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
      res.header(
        'Access-Control-Allow-Headers',
        'Content-Type, Authorization, Mcp-Session-Id, Accept'
      );
      res.header('Access-Control-Expose-Headers', 'Mcp-Session-Id');

      if (req.method === 'OPTIONS') {
        res.header('Access-Control-Max-Age', '86400');
        res.status(204).end();
        return;
      }
      next();
    });
  }

  // Auth middleware on the /mcp endpoint
  app.use('/mcp', requireBearerAuth({ verifier }));

  // IP allowlist middleware — runs after auth, before route handlers. The address is
  // the one of the connection; forwarding headers are not trusted.
  app.use('/mcp', (req, res, next) => {
    const allowedIps = req.auth?.extra?.allowedIps as string[] | undefined;
    if (!isIpAllowed(req.socket.remoteAddress ?? '', allowedIps)) {
      res.status(403).json({ error: 'IP address not allowed for this key' });
      return;
    }
    next();
  });

  app.use('/mcp', express.json());

  // Session management
  const transports = new Map<string, StreamableHTTPServerTransport>();
  const lastActivity = new Map<string, number>();
  // Maps session ID → token that created it (key names are not unique).
  // Prevents a different key from hijacking another key's session.
  const sessionOwners = new Map<string, string>();

  function touchSession(sessionId: string): void {
    lastActivity.set(sessionId, Date.now());
  }

  function removeSession(sessionId: string): void {
    transports.delete(sessionId);
    lastActivity.delete(sessionId);
    sessionOwners.delete(sessionId);
  }

  // Requests that may still become a session. They count towards the total limit.
  let opening = 0;

  const ownSessions = (token: string) =>
    [...sessionOwners].filter(([, owner]) => owner === token).map(([sessionId]) => sessionId);

  /** Close the least recently used sessions of a key until it can have one more. */
  function makeRoom(token: string): void {
    const sessions = ownSessions(token).sort(
      (a, b) => (lastActivity.get(a) ?? 0) - (lastActivity.get(b) ?? 0)
    );
    const excess = Math.max(0, sessions.length - MCP_MAX_SESSIONS_PER_KEY + 1);
    for (const sessionId of sessions.slice(0, excess)) {
      const transport = transports.get(sessionId);
      removeSession(sessionId);
      transport?.close().catch(() => {});
    }
  }

  const stopConfigWatcher = startConfigWatcher();

  // Periodic sweep of idle sessions
  const sweepTimer = setInterval(() => {
    const cutoff = Date.now() - SESSION_TTL_MS;
    for (const [sessionId, ts] of lastActivity) {
      if (ts < cutoff) {
        const transport = transports.get(sessionId);
        if (transport) transport.close().catch(() => {});
        removeSession(sessionId);
      }
    }
  }, SWEEP_INTERVAL_MS);
  sweepTimer.unref();

  // POST /mcp — initialize new sessions and handle messages
  app.post('/mcp', async (req, res) => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;

    if (sessionId) {
      const existing = transports.get(sessionId);
      if (existing) {
        const owner = sessionOwners.get(sessionId);
        if (owner && req.auth?.token !== owner) {
          res.status(403).json({ error: 'Session belongs to a different key' });
          return;
        }
        touchSession(sessionId);
        await existing.handleRequest(req, res, req.body);
        return;
      }
    }

    // A key at its own limit replaces one of its sessions, so the total stays the same
    const token = req.auth?.token ?? '';
    if (
      transports.size + opening >= MCP_MAX_SESSIONS &&
      ownSessions(token).length < MCP_MAX_SESSIONS_PER_KEY
    ) {
      const id: unknown = req.body?.id;
      res.status(503).json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Too many open sessions. Try again later.' },
        id: typeof id === 'string' || typeof id === 'number' ? id : null,
      });
      return;
    }

    // New session: create transport + server
    opening++;
    let isOpening = true;
    const opened = () => {
      if (isOpening) opening--;
      isOpening = false;
    };
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      // Only called for a valid `initialize`. Nothing here waits, so requests that
      // arrive at the same time cannot exceed the limits.
      onsessioninitialized: (sessionId) => {
        opened();
        makeRoom(token);
        transports.set(sessionId, transport);
        sessionOwners.set(sessionId, token);
        touchSession(sessionId);
      },
    });

    const server = createMcpServer({ authInfo: req.auth });

    transport.onclose = () => {
      if (transport.sessionId) removeSession(transport.sessionId);
    };

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } finally {
      opened();
      // The first request was not a valid `initialize`: nobody can use this one
      if (!transport.sessionId) await transport.close();
    }
  });

  // GET /mcp — SSE stream for server-initiated messages
  app.get('/mcp', async (req, res) => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    if (!sessionId) {
      res.status(400).json({ error: 'Missing Mcp-Session-Id header' });
      return;
    }

    const transport = transports.get(sessionId);
    if (!transport) {
      res.status(404).json({ error: 'Unknown session' });
      return;
    }

    const owner = sessionOwners.get(sessionId);
    if (owner && req.auth?.token !== owner) {
      res.status(403).json({ error: 'Session belongs to a different key' });
      return;
    }

    touchSession(sessionId);
    await transport.handleRequest(req, res);
  });

  // DELETE /mcp — session termination
  app.delete('/mcp', async (req, res) => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    if (sessionId) {
      const owner = sessionOwners.get(sessionId);
      if (owner && req.auth?.token !== owner) {
        res.status(403).json({ error: 'Session belongs to a different key' });
        return;
      }
      const transport = transports.get(sessionId);
      if (transport) {
        await transport.close();
        removeSession(sessionId);
      }
    }
    res.status(200).end();
  });

  // Express would answer with a page that shows the stack trace
  app.use((err: Error & { status?: number }, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const status = err.status && err.status >= 400 && err.status < 500 ? err.status : 500;
    if (status === 500) console.error('MCP request failed:', err.message);
    const error =
      status === 400
        ? { code: -32700, message: 'Parse error' }
        : { code: -32603, message: status === 413 ? 'Request too large' : 'Internal error' };
    res.status(status).json({ jsonrpc: '2.0', error, id: null });
  });

  const httpServer = createServer(
    {
      headersTimeout: HEADERS_TIMEOUT_MS,
      requestTimeout: REQUEST_TIMEOUT_MS,
      keepAliveTimeout: KEEP_ALIVE_TIMEOUT_MS,
      connectionsCheckingInterval: TIMEOUT_CHECK_INTERVAL_MS,
    },
    app
  );
  httpServer.maxConnections = MAX_CONNECTIONS;

  // Wait for the server to actually be listening (surfaces bind errors like port conflicts)
  try {
    await new Promise<void>((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(options.port, options.bind, () => {
        httpServer.removeListener('error', reject);
        console.error(`MCP HTTP server listening on http://${options.bind}:${options.port}/mcp`);
        resolve();
      });
    });
  } catch (err) {
    clearInterval(sweepTimer);
    stopConfigWatcher();
    throw err;
  }

  // From here on, an error means that a connection could not be accepted, e.g.
  // because of too many open files. Without a listener it would end the daemon.
  let lastErrorLog = 0;
  httpServer.on('error', (err) => {
    if (Date.now() - lastErrorLog < ERROR_LOG_INTERVAL_MS) return;
    lastErrorLog = Date.now();
    console.error('MCP HTTP server error:', err.message);
  });

  async function shutdown(): Promise<void> {
    clearInterval(sweepTimer);

    // Close all active transports
    const closePromises: Promise<void>[] = [];
    for (const [, transport] of transports) {
      closePromises.push(transport.close().catch(() => {}));
    }
    await Promise.all(closePromises);
    transports.clear();
    lastActivity.clear();
    sessionOwners.clear();

    // Stop accepting new connections and close the server
    await new Promise<void>((resolve) => {
      const force = setTimeout(() => httpServer.closeAllConnections(), SHUTDOWN_GRACE_MS);
      httpServer.close(() => {
        clearTimeout(force);
        resolve();
      });
    });
    stopConfigWatcher();
  }

  // Graceful shutdown on signals (skip when running inside the daemon)
  if (!options.skipSignalHandlers) {
    const onSignal = async () => {
      await shutdown();
      process.exit(0);
    };
    process.once('SIGTERM', onSignal);
    process.once('SIGINT', onSignal);
  }

  return { shutdown, server: httpServer };
}
