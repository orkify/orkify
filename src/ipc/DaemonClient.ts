import { spawn } from 'node:child_process';
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
} from 'node:fs';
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
import { remoteDeploysOff, turnRemoteDeploysOff } from '../deploy/remote-deploys.js';
import {
  replacedVerifyKeys,
  saveFirstVerifyKeys,
  saveNewVerifyKeys,
} from '../deploy/verify-keys.js';
import { createPidFile, isAlive } from '../pid-file.js';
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
  private mayChangeKeys = false;
  private stopping = false;
  /** What the first keys mean, if this command brought them to the daemon that it starts. */
  private firstKeys: string | undefined;
  private closedResolve: (() => void) | null = null;
  private closedPromise: null | Promise<void> = null;

  async connect(): Promise<void> {
    if (this.socket) {
      return;
    }

    // Check if daemon is running
    if (!this.isDaemonRunning()) await this.startDaemon();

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

    // Push our settings, so that a daemon can enable telemetry even if it started
    // without. Also to one that was just started: it can be that of another command.
    // Those for deploys count without a key as well, as a later command can bring one.
    const { ORKIFY_API_KEY, ORKIFY_REMOTE_DEPLOYS, ORKIFY_ALLOW_SECRET_ENV } = process.env;
    const { ORKIFY_DEPLOY_VERIFY_KEYS } = process.env;
    const keptKeys = this.firstKeys ?? saveNewVerifyKeys();
    this.firstKeys = undefined;
    if (keptKeys && !this.stopping) console.error(`Warning: ${keptKeys}`);
    if (ORKIFY_REMOTE_DEPLOYS && remoteDeploysOff(ORKIFY_REMOTE_DEPLOYS)) {
      // The daemon saves it as well, but not an older one, and nobody would see it fail
      turnRemoteDeploysOff(ORKIFY_REMOTE_DEPLOYS);
    }
    if (
      ORKIFY_API_KEY ||
      ORKIFY_REMOTE_DEPLOYS ||
      ORKIFY_DEPLOY_VERIFY_KEYS ||
      ORKIFY_ALLOW_SECRET_ENV !== undefined
    ) {
      this.configureTelemetry();
    }
  }

  private configureTelemetry(): void {
    if (!this.socket) return;
    const req = createRequest(IPCMessageType.CONFIGURE_TELEMETRY, {
      apiKey: process.env.ORKIFY_API_KEY ?? '',
      apiHost: process.env.ORKIFY_API_HOST || TELEMETRY_DEFAULT_API_HOST,
      sourceContext: process.env.ORKIFY_SOURCE_CONTEXT,
      remoteDeploys: process.env.ORKIFY_REMOTE_DEPLOYS,
      allowSecretEnv: process.env.ORKIFY_ALLOW_SECRET_ENV,
      deployVerifyKeys: process.env.ORKIFY_DEPLOY_VERIFY_KEYS,
    });
    // Fire-and-forget — don't block the caller waiting for a response
    this.socket.write(serialize(req));
  }

  private isDaemonRunning(): boolean {
    if (!existsSync(SOCKET_PATH)) {
      return false;
    }

    try {
      return isAlive(parseInt(readFileSync(DAEMON_PID_FILE, 'utf-8').trim(), 10));
    } catch {
      return false; // No PID file
    }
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
        // An old one was left behind, and its PID can belong to another process by now
        const age = Date.now() - statSync(DAEMON_LOCK_FILE).mtimeMs;
        const holderPid = parseInt(readFileSync(DAEMON_LOCK_FILE, 'utf-8').trim(), 10);
        if (isAlive(holderPid) && age < 2 * DAEMON_STARTUP_TIMEOUT) return false;
      } catch {
        // Released meanwhile, or not readable
      }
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
        if (this.isDaemonRunning()) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error('Daemon failed to start (waited for lock holder)');
    }

    try {
      // Started by another process since we looked
      if (this.isDaemonRunning()) return;
      // A daemon that was killed leaves its socket behind. The wait below would take it
      // for the new one. On Windows it is a pipe, which goes away with the daemon.
      if (process.platform !== 'win32') rmSync(SOCKET_PATH, { force: true });

      const daemonScript = join(__dirname, '..', 'daemon', 'index.js');
      const logFd = openSync(DAEMON_LOG_FILE, 'a', PRIVATE_FILE_MODE);

      const child = spawn(process.execPath, [daemonScript], {
        detached: true,
        stdio: ['ignore', logFd, logFd],
        env: this.daemonEnv(),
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

  /**
   * For the command that the service starts. Any other one can come from a shell with an
   * old ORKIFY_DEPLOY_VERIFY_KEYS, for example one of a key that was stolen since.
   */
  allowKeyChange(): void {
    this.mayChangeKeys = true;
  }

  /** The daemon will not run for long, so what it does not apply is no problem. */
  expectStop(): void {
    this.stopping = true;
  }

  private daemonEnv(): NodeJS.ProcessEnv {
    this.firstKeys = saveFirstVerifyKeys();
    const env = { ...process.env, ...this.spawnEnv };
    const replaced = replacedVerifyKeys(env.ORKIFY_DEPLOY_VERIFY_KEYS);
    if (!replaced) return env;
    // Without the setting, the daemon takes the saved keys. connect() has the warning.
    if (!this.mayChangeKeys) return { ...env, ORKIFY_DEPLOY_VERIFY_KEYS: '' };
    console.error(
      `Note: ORKIFY_DEPLOY_VERIFY_KEYS replaces the keys that orkify had until now: ${replaced}`
    );
    return env;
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
