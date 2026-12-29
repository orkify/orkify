import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, unlinkSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IPCMessage, IPCRequest, IPCResponse } from '../types/index.js';
import {
  DAEMON_LOCK_FILE,
  DAEMON_LOG_FILE,
  DAEMON_PID_FILE,
  DAEMON_STARTUP_TIMEOUT,
  IPC_CONNECT_TIMEOUT,
  IPC_RESPONSE_TIMEOUT,
  IPCMessageType,
  ORKIFY_HOME,
  SOCKET_PATH,
  TELEMETRY_DEFAULT_API_HOST,
} from '../constants.js';
import { createPidFile } from '../pid-file.js';
import { mkdirPrivate, PRIVATE_FILE_MODE } from '../private-files.js';
import {
  createMessageParser,
  createRequest,
  MAX_MESSAGE_LENGTH,
  MESSAGE_TOO_LONG,
  serialize,
} from './protocol.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export class DaemonClient {
  private socket: null | Socket = null;
  private messageParser = createMessageParser();
  private pendingRequests = new Map<
    string,
    {
      resolve: (response: IPCResponse) => void;
      reject: (error: Error) => void;
      timeout: NodeJS.Timeout;
    }
  >();
  private streamHandlers = new Map<string, (data: unknown) => void>();
  private progressHandlers = new Map<string, (data: unknown) => void>();
  private spawnEnv: Record<string, string> = {};
  private closedResolve: (() => void) | null = null;
  private closedPromise: null | Promise<void> = null;

  async connect(): Promise<void> {
    if (this.socket) {
      return;
    }

    // Check if daemon is running
    const daemonAlreadyRunning = this.isDaemonRunning();
    if (!daemonAlreadyRunning) {
      await this.startDaemon();
    }

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.socket?.destroy();
        this.cleanup();
        reject(new Error('Connection timeout'));
      }, IPC_CONNECT_TIMEOUT);

      this.closedPromise = new Promise<void>((r) => {
        this.closedResolve = r;
      });

      this.socket = connect(SOCKET_PATH);

      this.socket.on('connect', () => {
        clearTimeout(timeout);
        resolve();
      });

      this.socket.on('data', (chunk) => {
        let messages: IPCMessage[];
        try {
          messages = this.messageParser(chunk);
        } catch (err) {
          this.socket?.destroy();
          this.cleanup(err as Error);
          return;
        }
        for (const message of messages) {
          this.handleMessage(message);
        }
      });

      this.socket.on('error', (err) => {
        clearTimeout(timeout);
        this.cleanup();
        reject(err);
      });

      this.socket.on('close', () => {
        this.cleanup();
        this.closedResolve?.();
        this.closedResolve = null;
      });
    });

    // If we connected to an already-running daemon and the CLI has
    // ORKIFY_API_KEY, push the telemetry config so the daemon can
    // enable telemetry even if it started without it.
    if (daemonAlreadyRunning && process.env.ORKIFY_API_KEY) {
      this.configureTelemetry();
    }
  }

  private configureTelemetry(): void {
    if (!this.socket) return;
    const req = createRequest(IPCMessageType.CONFIGURE_TELEMETRY, {
      apiKey: process.env.ORKIFY_API_KEY as string,
      apiHost: process.env.ORKIFY_API_HOST || TELEMETRY_DEFAULT_API_HOST,
      sourceContext: process.env.ORKIFY_SOURCE_CONTEXT,
    });
    // Fire-and-forget — don't block the caller waiting for a response
    this.socket.write(serialize(req));
  }

  private isDaemonRunning(): boolean {
    if (!existsSync(SOCKET_PATH)) {
      return false;
    }

    if (existsSync(DAEMON_PID_FILE)) {
      try {
        const pid = parseInt(readFileSync(DAEMON_PID_FILE, 'utf-8').trim(), 10);
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    }

    return false;
  }

  /**
   * Attempt to acquire an exclusive lock for daemon startup.
   * Uses O_EXCL for atomic create-if-not-exists.
   * Returns true if lock acquired, false if another process holds it.
   */
  private acquireLock(): boolean {
    try {
      closeSync(createPidFile(DAEMON_LOCK_FILE));
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err; // e.g. ENOSPC — surface it
      // Lock file exists — check if holder is still alive
      try {
        const holderPid = parseInt(readFileSync(DAEMON_LOCK_FILE, 'utf-8').trim(), 10);
        process.kill(holderPid, 0); // throws if dead
        return false; // holder is alive
      } catch {
        // Holder is dead — take over stale lock
        try {
          unlinkSync(DAEMON_LOCK_FILE);
          closeSync(createPidFile(DAEMON_LOCK_FILE));
          return true;
        } catch {
          return false; // race with another takeover
        }
      }
    }
  }

  private releaseLock(): void {
    try {
      unlinkSync(DAEMON_LOCK_FILE);
    } catch {
      // Ignore — may already be cleaned up
    }
  }

  private async startDaemon(): Promise<void> {
    mkdirPrivate(ORKIFY_HOME);

    if (!this.acquireLock()) {
      // Another process is spawning the daemon — wait for socket instead
      const startTime = Date.now();
      while (Date.now() - startTime < DAEMON_STARTUP_TIMEOUT) {
        if (existsSync(SOCKET_PATH)) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error('Daemon failed to start (waited for lock holder)');
    }

    try {
      const daemonScript = join(__dirname, '..', 'daemon', 'index.js');
      const logFd = openSync(DAEMON_LOG_FILE, 'a', PRIVATE_FILE_MODE);

      const child = spawn(process.execPath, [daemonScript], {
        detached: true,
        stdio: ['ignore', logFd, logFd],
        env: { ...process.env, ...this.spawnEnv },
      });
      this.spawnEnv = {};

      child.unref();

      // Wait for socket to be available
      const startTime = Date.now();
      while (Date.now() - startTime < DAEMON_STARTUP_TIMEOUT) {
        if (existsSync(SOCKET_PATH)) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }

      throw new Error('Daemon failed to start');
    } finally {
      this.releaseLock();
    }
  }

  private handleMessage(message: IPCMessage): void {
    const response = message as IPCResponse;

    // Deploy progress — emit to handler without resolving the pending request
    if (message.type === IPCMessageType.DEPLOY_PROGRESS) {
      const handler = this.progressHandlers.get(response.id);
      handler?.(response.data);
      return;
    }

    const pending = this.pendingRequests.get(response.id);

    if (pending) {
      clearTimeout(pending.timeout);
      this.pendingRequests.delete(response.id);
      this.progressHandlers.delete(response.id);
      pending.resolve(response);
      return;
    }

    // Check for stream handlers (for logs)
    const streamHandler = this.streamHandlers.get(response.id);
    if (streamHandler && message.type === IPCMessageType.LOG_DATA) {
      streamHandler(response.data);
    }
  }

  async send(request: IPCRequest, timeoutMs?: number): Promise<IPCResponse> {
    const socket = this.socket;
    if (!socket) {
      throw new Error('Not connected to daemon');
    }

    const line = serialize(request);
    if (line.length > MAX_MESSAGE_LENGTH) throw new Error(MESSAGE_TOO_LONG);

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingRequests.delete(request.id);
        reject(new Error('Request timeout'));
      }, timeoutMs ?? IPC_RESPONSE_TIMEOUT);

      this.pendingRequests.set(request.id, { resolve, reject, timeout });
      socket.write(line);
    });
  }

  async request(
    type: (typeof IPCMessageType)[keyof typeof IPCMessageType],
    payload?: IPCRequest['payload'],
    timeoutMs?: number
  ): Promise<IPCResponse> {
    await this.connect();
    const request = createRequest(type, payload);
    return this.send(request, timeoutMs);
  }

  async requestWithProgress(
    type: (typeof IPCMessageType)[keyof typeof IPCMessageType],
    payload: IPCRequest['payload'],
    onProgress: (data: unknown) => void,
    timeoutMs?: number
  ): Promise<IPCResponse> {
    await this.connect();
    const request = createRequest(type, payload);
    this.progressHandlers.set(request.id, onProgress);
    return this.send(request, timeoutMs);
  }

  async streamLogs(
    target: number | string | undefined,
    onData: (data: unknown) => void
  ): Promise<() => void> {
    await this.connect();

    const socket = this.socket;
    if (!socket) {
      throw new Error('Not connected to daemon');
    }

    const request = createRequest(IPCMessageType.LOGS, { target, follow: true });
    this.streamHandlers.set(request.id, onData);

    socket.write(serialize(request));

    return () => {
      this.streamHandlers.delete(request.id);
    };
  }

  private cleanup(reason = new Error('Connection closed')): void {
    for (const pending of this.pendingRequests.values()) {
      clearTimeout(pending.timeout);
      pending.reject(reason);
    }
    this.pendingRequests.clear();
    this.streamHandlers.clear();
    this.socket = null;
  }

  /**
   * Wait for the daemon to close the IPC connection.
   * Resolves when the socket emits 'close' (daemon shut down).
   * If the socket is already closed (or was never connected), resolves immediately.
   */
  waitForClose(timeoutMs: number): Promise<void> {
    const closed = this.closedPromise;
    if (!closed) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('Timed out waiting for daemon to close connection')),
        timeoutMs
      );
      closed.then(
        () => {
          clearTimeout(timer);
          resolve();
        },
        () => {
          clearTimeout(timer);
          resolve();
        }
      );
    });
  }

  setSpawnEnv(env: Record<string, string>): void {
    this.spawnEnv = env;
  }

  disconnect(): void {
    if (this.socket) {
      this.socket.end();
      this.cleanup();
    }
    // Resolve any pending waitForClose so callers don't hang
    this.closedResolve?.();
    this.closedResolve = null;
    this.closedPromise = null;
  }
}

export const daemonClient = new DaemonClient();
