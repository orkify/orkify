import { type FSWatcher, watch } from 'chokidar';
import { type ChildProcess, fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ProcessConfig, ProcessInfo, ReloadUpdate, WorkerInfo } from '../types/index.js';
import { childEnv } from '../child-env.js';
import { stickyHost, stickyLocalHost, urlHost } from '../cluster/sticky-host.js';
import {
  CACHE_FLUSH_TIMEOUT,
  CLUSTER_STOP_MARGIN,
  ExecMode,
  LAUNCH_TIMEOUT,
  MEMORY_RESTART_COOLDOWN,
  METRICS_PROBE_IMPORT,
  ProcessStatus,
  STABLE_UPTIME,
} from '../constants.js';
import { logFile } from '../log-files.js';
import { getProcessStats } from './process-stats.js';
import { RotatingWriter } from './RotatingWriter.js';
import { isCrash, type WorkerExit } from './worker-exit.js';

/** How long a stop still waits for the exit after SIGKILL. */
const SIGKILL_EXIT_WAIT = 5000;

/** Dot files and dependencies do not trigger a reload. */
const NOT_WATCHED = /(^|[/\\])\.|node_modules/;

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

interface WorkerState {
  id: number;
  pid: number;
  status: (typeof ProcessStatus)[keyof typeof ProcessStatus];
  ready: boolean;
  stale: boolean;
  restarts: number;
  crashes: number;
  createdAt: number;
  memory: number;
  cpu: number;
  heapUsed: number;
  heapTotal: number;
  external: number;
  arrayBuffers: number;
  eventLoopLag: number;
  eventLoopLagP95: number;
  activeHandles: number;
  cacheSize?: number;
  cacheTotalBytes?: number;
  cacheHits?: number;
  cacheMisses?: number;
  cacheHitRate?: number;
}

export class ManagedProcess extends EventEmitter {
  readonly id: number;
  readonly config: ProcessConfig;

  // For fork mode: single child process
  private forkProcess: ChildProcess | null = null;

  // For cluster mode: primary process that manages workers
  private clusterPrimary: ChildProcess | null = null;
  private clusterWorkers = new Map<number, WorkerState>();
  private slotRestarts = new Map<number, number>();
  private slotCrashes = new Map<number, number>();

  private launchTimers = new Map<number, NodeJS.Timeout>();
  private outWriter: null | RotatingWriter = null;
  private errWriter: null | RotatingWriter = null;
  private watcher: FSWatcher | null = null;
  private isShuttingDown = false;
  /** Counts stops and restarts. The latest one decides whether the process runs. */
  private transition = 0;
  private stopRequested = false;
  /** Deleted or replaced: nothing may start it again. */
  private removed = false;
  private isReloading = false;
  /** A worker of the current primary has listened or sent 'ready'. */
  private hasReadyWorkers = false;
  private statsInterval: NodeJS.Timeout | null = null;
  private forkRestarts = 0;
  private forkCrashes = 0;
  private forkCreatedAt = 0;
  private forkReady = false;
  private forkLaunchTimer: NodeJS.Timeout | null = null;
  private detectedPort: number | undefined;
  /** New workers start, and may listen on another port than the ones before. */
  private portOutdated = false;
  /** IP address the detected port is bound to. */
  private detectedAddress: string | undefined;
  private cronSecretValue: string | undefined;
  private primaryCreatedAt = Date.now();
  /**
   * Restarts after crashes that count towards `maxRestarts`: since the last manual
   * restart or stable run. `forkRestarts` counts all of them, for display.
   */
  private crashRestarts = 0;
  private restartTimer: NodeJS.Timeout | null = null;
  private lastMemoryRestart = 0;
  private workerMemoryCooldowns = new Map<number, number>();
  private memoryRestartingWorkers = new Set<number>();
  // Ring buffer of recent stderr lines for crash diagnostics
  private recentStderr: string[] = [];
  private static readonly STDERR_BUFFER_SIZE = 10;

  private forkStats: {
    memory: number;
    cpu: number;
    heapUsed: number;
    heapTotal: number;
    external: number;
    arrayBuffers: number;
    eventLoopLag: number;
    eventLoopLagP95: number;
    activeHandles: number;
    cacheSize?: number;
    cacheTotalBytes?: number;
    cacheHits?: number;
    cacheMisses?: number;
    cacheHitRate?: number;
  } = {
    memory: 0,
    cpu: 0,
    heapUsed: 0,
    heapTotal: 0,
    external: 0,
    arrayBuffers: 0,
    eventLoopLag: 0,
    eventLoopLagP95: 0,
    activeHandles: 0,
  };

  /** Sent with every cron request, so the app can tell them from other requests. */
  get cronSecret(): string | undefined {
    return this.cronSecretValue;
  }

  constructor(id: number, config: ProcessConfig) {
    super();
    this.id = id;
    this.config = { ...config, env: childEnv(config.env) };
    if (config.cron?.length) {
      this.cronSecretValue = randomBytes(32).toString('hex');
    }
    this.setupLogStreams();
  }

  private setupLogStreams(): void {
    const outPath = logFile(this.config.name, 'stdout');
    const errPath = logFile(this.config.name, 'stderr');

    this.outWriter = new RotatingWriter(
      outPath,
      this.config.logMaxSize,
      this.config.logMaxFiles,
      this.config.logMaxAge
    );
    this.errWriter = new RotatingWriter(
      errPath,
      this.config.logMaxSize,
      this.config.logMaxFiles,
      this.config.logMaxAge
    );
  }

  async start(): Promise<void> {
    if (this.isShuttingDown) {
      return;
    }

    const { transition } = this;
    if (this.config.execMode === ExecMode.CLUSTER) {
      await this.startCluster();
    } else {
      await this.startFork();
    }
    // Stopped or restarted in the meantime
    if (transition !== this.transition) return;

    if (this.config.watch) {
      this.setupWatcher();
    }

    this.startStatsCollection();
  }

  private async startFork(): Promise<void> {
    const env: Record<string, string> = {
      ...childEnv({ ...process.env, ...this.config.env }),
      ORKIFY_PROCESS_ID: String(this.id),
      ORKIFY_WORKER_ID: '0',
      ORKIFY_PROCESS_NAME: this.config.name,
      ORKIFY_EXEC_MODE: 'fork',
    };

    if (this.config.healthCheck) {
      env.ORKIFY_HEALTH_CHECK = this.config.healthCheck;
    }
    if (this.config.port !== undefined) {
      env.ORKIFY_PORT = String(this.config.port);
    }
    if (this.cronSecret) {
      env.ORKIFY_CRON_SECRET = this.cronSecret;
    }

    // Prepend --import for the metrics probe so it runs inside the child
    const execArgv = [METRICS_PROBE_IMPORT, ...this.config.nodeArgs];

    // windowsHide is supported by fork() but not in TypeScript types
    // See: https://github.com/nodejs/node/issues/17370
    this.forkProcess = fork(this.config.script, this.config.args, {
      cwd: this.config.cwd,
      env,
      execArgv,
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      detached: false,
      windowsHide: true, // Hide subprocess console window on Windows
    } as Parameters<typeof fork>[2]);

    this.forkCreatedAt = Date.now();
    this.forkReady = false;
    this.portOutdated = true;
    this.recentStderr = [];
    this.setupForkHandlers(this.forkProcess);
    this.startForkLaunchTimer();
  }

  private startForkLaunchTimer(): void {
    this.clearForkLaunchTimer();
    this.forkLaunchTimer = setTimeout(() => {
      this.forkLaunchTimer = null;
      if (!this.forkReady && this.forkProcess && !this.isShuttingDown) {
        console.error(
          `[ERROR] ${this.config.name}: process failed to start — not listening and no ready signal after ${LAUNCH_TIMEOUT / 1000}s.\n` +
            `  Common causes:\n` +
            `  - Application crashed or hung during startup\n` +
            `  - Missing process.send('ready') for apps that don't bind a port`
        );
        this.emit('worker:error', {
          workerId: 0,
          error: new Error(`Fork process launch timeout after ${LAUNCH_TIMEOUT / 1000}s`),
        });
      }
    }, LAUNCH_TIMEOUT);
  }

  private clearForkLaunchTimer(): void {
    if (this.forkLaunchTimer) {
      clearTimeout(this.forkLaunchTimer);
      this.forkLaunchTimer = null;
    }
  }

  private setupForkHandlers(child: ChildProcess): void {
    child.stdout?.on('data', (data: Buffer) => {
      this.handleLog('out', 0, data);
    });

    child.stderr?.on('data', (data: Buffer) => {
      this.handleLog('err', 0, data);
    });

    child.on('message', (message: unknown) => {
      // Handle metrics probe messages from the injected MetricsProbe preload
      const msg = message as {
        __orkify?: boolean;
        type?: string;
        data?: Record<string, unknown>;
      };
      if (msg?.__orkify && msg.type === 'metrics' && msg.data) {
        const d = msg.data as Record<string, number>;
        this.forkStats.heapUsed = d.heapUsed ?? 0;
        this.forkStats.heapTotal = d.heapTotal ?? 0;
        this.forkStats.external = d.external ?? 0;
        this.forkStats.arrayBuffers = d.arrayBuffers ?? 0;
        this.forkStats.eventLoopLag = d.eventLoopLag ?? 0;
        this.forkStats.eventLoopLagP95 = d.eventLoopLagP95 ?? 0;
        this.forkStats.activeHandles = d.activeHandles ?? 0;
        if (d.cacheSize !== undefined) {
          this.forkStats.cacheSize = d.cacheSize;
          this.forkStats.cacheTotalBytes = d.cacheTotalBytes;
          this.forkStats.cacheHits = d.cacheHits;
          this.forkStats.cacheMisses = d.cacheMisses;
          this.forkStats.cacheHitRate = d.cacheHitRate;
        }
        return;
      }

      if (msg?.__orkify && msg.type === 'error' && msg.data) {
        this.emit('worker:error:captured', {
          workerId: 0,
          error: msg.data as Record<string, unknown>,
        });
        return;
      }

      // Port auto-detection from the metrics probe's net.Server.listen hook
      if (msg?.__orkify && msg.type === 'listening' && msg.data) {
        this.noteListening(msg.data);
        if (!this.forkReady) {
          this.forkReady = true;
          this.clearForkLaunchTimer();
          const effectivePort = this.config.port ?? this.detectedPort;
          if (this.config.healthCheck && effectivePort) {
            this.checkHealth(effectivePort, this.config.healthCheck)
              .then(() => this.emit('worker:ready', 0))
              .catch((err) => this.emit('worker:error', { workerId: 0, error: err }));
          } else {
            this.emit('worker:ready', 0);
          }
        }
        return;
      }

      if (message === 'ready') {
        this.forkReady = true;
        this.clearForkLaunchTimer();
        if (this.config.healthCheck && this.config.port) {
          this.checkHealth(this.config.port, this.config.healthCheck)
            .then(() => this.emit('worker:ready', 0))
            .catch((err) => this.emit('worker:error', { workerId: 0, error: err }));
        } else {
          this.emit('worker:ready', 0);
        }
      } else {
        this.emit('message', { workerId: 0, message });
      }
    });

    child.on('exit', (code, signal) => {
      this.clearForkLaunchTimer();
      this.emit('worker:exit', { workerId: 0, code, signal, expected: this.isShuttingDown });

      if (!this.isShuttingDown) {
        // Clean exit (code 0, no signal) is not a crash — don't restart or count
        if (code === 0 && !signal) {
          this.forkProcess = null;
          this.emit('process:finished', { code, signal });
          return;
        }

        const uptime = Date.now() - this.forkCreatedAt;
        this.forkCrashes++;
        this.forgetCrashesIfStable(uptime);

        if (this.crashRestarts < this.config.maxRestarts) {
          if (uptime < this.config.minUptime) {
            const stderrContext = this.recentStderr.length
              ? `\n  Last stderr:\n    ${this.recentStderr.join('\n    ')}`
              : '';
            console.error(
              `[${this.config.name}] Process crashed after ${uptime}ms (exit code ${code ?? 'null'}, signal ${signal ?? 'none'})${stderrContext}`
            );
          }

          this.forkRestarts++;
          this.crashRestarts++;
          this.restartTimer = setTimeout(() => {
            if (!this.isShuttingDown) {
              this.startFork().catch((err) => this.logRestartFailure(err));
            }
          }, this.restartBackoff());
        } else {
          const stderrContext = this.recentStderr.length
            ? `\n  Last stderr:\n    ${this.recentStderr.join('\n    ')}`
            : '';
          console.error(`[${this.config.name}] Max restarts exceeded${stderrContext}`);
          this.forkProcess = null;
          this.emit('worker:maxRestarts', 0);
          this.emit('process:finished', { code, signal });
        }
      } else {
        // Process exited during shutdown
        this.forkProcess = null;
      }
    });

    child.on('error', (err) => {
      console.error(`[${this.config.name}] Process error:`, err.message);
      this.emit('worker:error', { workerId: 0, error: err });
    });
  }

  private async startCluster(): Promise<void> {
    const clusterWrapperPath = join(__dirname, '..', 'cluster', 'ClusterWrapper.js');

    const env = this.buildClusterEnv();
    this.hasReadyWorkers = false;
    this.portOutdated = true;

    // Spawn the cluster wrapper as the primary
    // windowsHide is supported by fork() but not in TypeScript types
    // See: https://github.com/nodejs/node/issues/17370
    this.clusterPrimary = fork(clusterWrapperPath, [], {
      cwd: this.config.cwd,
      env,
      execArgv: this.config.nodeArgs,
      stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
      detached: false,
      windowsHide: true, // Hide subprocess console window on Windows
    } as Parameters<typeof fork>[2]);

    this.primaryCreatedAt = Date.now();
    this.recentStderr = [];
    this.setupClusterHandlers(this.clusterPrimary);

    // Wait for primary to be ready
    await this.waitForPrimaryReady();
  }

  /** Environment of the cluster primary, which its workers inherit. */
  private buildClusterEnv(): Record<string, string> {
    const env: Record<string, string> = {
      ...childEnv({ ...process.env, ...this.config.env }),
      ORKIFY_SCRIPT: this.config.script,
      ORKIFY_WORKERS: String(this.config.workerCount),
      ORKIFY_PROCESS_NAME: this.config.name,
      ORKIFY_PROCESS_ID: String(this.id),
      ORKIFY_KILL_TIMEOUT: String(this.config.killTimeout),
      ORKIFY_STICKY: String(this.config.sticky),
      ORKIFY_RELOAD_RETRIES: String(this.config.reloadRetries ?? 3),
    };

    // Set sticky port for TCP-level session routing
    if (this.config.sticky && this.config.port) {
      env.ORKIFY_STICKY_PORT = String(this.config.port);
      env.ORKIFY_STICKY_HOST = stickyHost(this.config.host);
    }

    // Pass health check config to ClusterWrapper
    if (this.config.healthCheck) {
      env.ORKIFY_HEALTH_CHECK = this.config.healthCheck;
    }
    if (this.config.port !== undefined) {
      env.ORKIFY_PORT = String(this.config.port);
    }
    if (this.cronSecret) {
      env.ORKIFY_CRON_SECRET = this.cronSecret;
    }
    if (this.config.args.length > 0) {
      env.ORKIFY_ARGS = JSON.stringify(this.config.args);
    }

    return env;
  }

  private setupClusterHandlers(primary: ChildProcess): void {
    // With silent: true, per-worker output arrives via IPC (worker:output).
    // Primary stdout still carries the ClusterWrapper's own log() lines — capture as primary (-1).
    primary.stdout?.on('data', (data: Buffer) => {
      this.handleLog('out', -1, data);
    });

    primary.stderr?.on('data', (data: Buffer) => {
      this.handleLog('err', -1, data);
    });

    primary.on('message', (message: unknown) => {
      const msg = message as { type: string; [key: string]: unknown };

      switch (msg.type) {
        case 'primary:ready':
          this.emit('primary:ready');
          break;

        case 'worker:ready': {
          const readyWorkerId = msg.workerId as number;
          this.hasReadyWorkers = true;
          this.clearLaunchTimer(readyWorkerId);
          this.updateWorkerState(readyWorkerId, { ready: true, status: ProcessStatus.ONLINE });
          this.emit('worker:ready', readyWorkerId);
          break;
        }

        case 'worker:listening': {
          const listeningWorkerId = msg.workerId as number;
          this.noteListening(msg.address);
          this.hasReadyWorkers = true;
          this.clearLaunchTimer(listeningWorkerId);
          this.updateWorkerState(listeningWorkerId, { ready: true, status: ProcessStatus.ONLINE });
          this.emit('worker:ready', listeningWorkerId);
          break;
        }

        case 'worker:online': {
          const onlineWorkerId = msg.workerId as number;
          const onlinePid = msg.pid as number;
          this.updateWorkerState(onlineWorkerId, {
            pid: onlinePid,
            status: ProcessStatus.LAUNCHING,
            ready: false,
            createdAt: Date.now(),
          });
          this.startLaunchTimer(onlineWorkerId);
          break;
        }

        case 'worker:exit': {
          const exitedWorkerId = msg.workerId as number;
          const exitedPid = msg.pid as number;
          this.clearLaunchTimer(exitedWorkerId);
          const existing = this.clusterWorkers.get(exitedWorkerId);
          if (existing) {
            const newRestarts = (existing.restarts ?? 0) + 1;
            this.slotRestarts.set(exitedWorkerId, newRestarts);
            // Only delete if PID matches — during reload, a new worker already holds this slot
            if (!exitedPid || existing.pid === exitedPid) {
              // Tracked worker exited — count as error if not a deliberate shutdown, reload, or memory restart
              if (
                !this.isShuttingDown &&
                !this.isReloading &&
                !this.memoryRestartingWorkers.has(exitedWorkerId)
              ) {
                const newCrashes = (existing.crashes ?? 0) + 1;
                this.slotCrashes.set(exitedWorkerId, newCrashes);
              }
              this.memoryRestartingWorkers.delete(exitedWorkerId);
              this.clusterWorkers.delete(exitedWorkerId);
            } else {
              // PID mismatch: new worker already holds slot — carry the counter forward
              existing.restarts = newRestarts;
            }
          }
          this.emit('worker:exit', {
            workerId: exitedWorkerId,
            code: msg.code as null | number,
            signal: msg.signal as null | string,
            expected: this.isShuttingDown || msg.expected === true,
          });
          break;
        }

        case 'worker:metrics': {
          const metricsWorkerId = msg.workerId as number;
          const metricsData = msg.data as Record<string, number>;
          const worker = this.clusterWorkers.get(metricsWorkerId);
          if (worker && metricsData) {
            worker.heapUsed = metricsData.heapUsed ?? 0;
            worker.heapTotal = metricsData.heapTotal ?? 0;
            worker.external = metricsData.external ?? 0;
            worker.arrayBuffers = metricsData.arrayBuffers ?? 0;
            worker.eventLoopLag = metricsData.eventLoopLag ?? 0;
            worker.eventLoopLagP95 = metricsData.eventLoopLagP95 ?? 0;
            worker.activeHandles = metricsData.activeHandles ?? 0;
            if (metricsData.cacheSize !== undefined) {
              worker.cacheSize = metricsData.cacheSize;
              worker.cacheTotalBytes = metricsData.cacheTotalBytes;
              worker.cacheHits = metricsData.cacheHits;
              worker.cacheMisses = metricsData.cacheMisses;
              worker.cacheHitRate = metricsData.cacheHitRate;
            }

            // Recover from launch timeout: if a worker is sending metrics,
            // it's alive and its event loop is responsive. The 30s launch
            // timeout already fired but the process didn't crash — it just
            // took longer than expected to start (e.g. Next.js compilation).
            if (worker.status === ProcessStatus.ERRORED) {
              worker.status = ProcessStatus.ONLINE;
              worker.ready = true;
            }
          }
          break;
        }

        case 'worker:output': {
          const outputWorkerId = msg.workerId as number;
          const outputStream = msg.stream as 'err' | 'out';
          const outputData = msg.data as string;
          this.handleLog(outputStream, outputWorkerId, Buffer.from(outputData));
          break;
        }

        case 'worker:error:captured': {
          this.emit('worker:error:captured', {
            workerId: msg.workerId as number,
            error: msg.data as Record<string, unknown>,
          });
          break;
        }

        case 'reload:complete': {
          // Update stale flags from per-slot results
          const results = (msg.results ?? []) as Array<{
            slotId: number;
            status: string;
          }>;
          for (const result of results) {
            if (result.status === 'stale') {
              const worker = this.clusterWorkers.get(result.slotId);
              if (worker) {
                worker.stale = true;
              }
            }
          }
          // Clear stale flags if all slots succeeded
          if (results.length > 0 && results.every((r) => r.status === 'success')) {
            for (const worker of this.clusterWorkers.values()) {
              worker.stale = false;
            }
          }
          this.emit('reload:complete', { results });
          break;
        }

        case 'restart-worker-failed': {
          this.memoryRestartingWorkers.delete(msg.workerId as number);
          break;
        }

        default:
          this.emit('message', { workerId: -1, message: msg });
      }
    });

    primary.on('exit', (code, signal) => {
      this.clusterWorkers.clear();
      this.emit('primary:exit', { code, signal });
      const exit = { code, signal, expected: this.isShuttingDown };
      if (!this.isShuttingDown && isCrash(exit)) {
        this.emit('worker:exit', { workerId: -1, ...exit });
      }

      if (!this.isShuttingDown) {
        this.forgetCrashesIfStable(Date.now() - this.primaryCreatedAt);
        if (this.crashRestarts < this.config.maxRestarts) {
          this.crashRestarts++;
          const stderrContext = this.recentStderr.length
            ? `\n  Last stderr:\n    ${this.recentStderr.join('\n    ')}`
            : '';
          console.error(
            `[${this.config.name}] Cluster primary exited unexpectedly (exit code ${code ?? 'null'}, signal ${signal ?? 'none'}), restarting... (${this.crashRestarts}/${this.config.maxRestarts})${stderrContext}`
          );
          this.restartTimer = setTimeout(() => {
            if (!this.isShuttingDown) {
              this.startCluster().catch((err) => this.logRestartFailure(err));
            }
          }, this.restartBackoff());
        } else {
          const stderrContext = this.recentStderr.length
            ? `\n  Last stderr:\n    ${this.recentStderr.join('\n    ')}`
            : '';
          console.error(
            `[${this.config.name}] Cluster primary max restarts exceeded${stderrContext}`
          );
          this.clusterPrimary = null;
          this.emit('worker:maxRestarts', -1);
          this.emit('process:finished', { code, signal });
        }
      }
    });

    primary.on('error', (err) => {
      console.error(`[${this.config.name}] Cluster primary error:`, err.message);
    });
  }

  /** Crashes that are far apart are separate incidents, not a crash loop. */
  private forgetCrashesIfStable(uptime: number): void {
    if (uptime >= Math.max(STABLE_UPTIME, this.config.minUptime)) this.crashRestarts = 0;
  }

  /** Exponential backoff: delay * 2^(restarts-1), capped at 15s */
  private restartBackoff(): number {
    return Math.min(this.config.restartDelay * Math.pow(2, this.crashRestarts - 1), 15000);
  }

  /** A restart runs from a timer: a rejection nobody handles would stop the daemon. */
  private logRestartFailure(err: unknown): void {
    if (this.isShuttingDown) return;
    console.error(`[${this.config.name}] Restart failed:`, (err as Error).message);
  }

  private waitForPrimaryReady(): Promise<void> {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.off('primary:ready', onReady);
        reject(new Error(`Cluster primary failed to start within 10s`));
      }, 10000);

      const onReady = () => {
        clearTimeout(timeout);
        this.off('primary:ready', onReady);
        resolve();
      };

      this.on('primary:ready', onReady);
    });
  }

  private updateWorkerState(workerId: number, updates: Partial<WorkerState>): void {
    let state = this.clusterWorkers.get(workerId);
    if (!state) {
      state = {
        id: workerId,
        pid: 0,
        status: ProcessStatus.LAUNCHING,
        ready: false,
        stale: false,
        restarts: this.slotRestarts.get(workerId) ?? 0,
        crashes: this.slotCrashes.get(workerId) ?? 0,
        createdAt: Date.now(),
        memory: 0,
        cpu: 0,
        heapUsed: 0,
        heapTotal: 0,
        external: 0,
        arrayBuffers: 0,
        eventLoopLag: 0,
        eventLoopLagP95: 0,
        activeHandles: 0,
      };
      this.clusterWorkers.set(workerId, state);
    }
    Object.assign(state, updates);
  }

  private startLaunchTimer(workerId: number): void {
    this.clearLaunchTimer(workerId);
    const timer = setTimeout(() => {
      this.launchTimers.delete(workerId);
      const worker = this.clusterWorkers.get(workerId);
      if (worker && !worker.ready) {
        worker.status = ProcessStatus.ERRORED;
        console.error(
          `[ERROR] ${this.config.name}: worker ${workerId} failed to start — not listening and no ready signal after ${LAUNCH_TIMEOUT / 1000}s.\n` +
            `  Common causes:\n` +
            `  - Application crashed or hung during startup\n` +
            `  - Running a dev server in cluster mode (e.g., Next.js dev with -w 0)\n` +
            `  - Missing process.send('ready') for apps that don't bind a port`
        );
        this.emit('worker:error', {
          workerId,
          error: new Error(`Worker ${workerId} launch timeout after ${LAUNCH_TIMEOUT / 1000}s`),
        });
      }
    }, LAUNCH_TIMEOUT);
    this.launchTimers.set(workerId, timer);
  }

  private clearLaunchTimer(workerId: number): void {
    const timer = this.launchTimers.get(workerId);
    if (timer) {
      clearTimeout(timer);
      this.launchTimers.delete(workerId);
    }
  }

  private clearRestartTimer(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
  }

  private clearAllLaunchTimers(): void {
    for (const timer of this.launchTimers.values()) {
      clearTimeout(timer);
    }
    this.launchTimers.clear();
  }

  /**
   * Whether the app answers its health check once all its workers are ready. True
   * without a health check, false as soon as a worker crashes.
   */
  async isHealthy(): Promise<boolean> {
    const { healthCheck, port } = this.config;
    if (!healthCheck || !port) return true;

    let crashed = false;
    const onExit = (exit: WorkerExit) => {
      if (isCrash(exit)) crashed = true;
    };
    this.on('worker:exit', onExit);
    try {
      // Not every app reports that it is ready, e.g. when a child process binds the
      // port. After the time limit the health check alone decides.
      const deadline = Date.now() + LAUNCH_TIMEOUT;
      while (!this.allWorkersReady() && Date.now() < deadline) {
        if (crashed || !this.isRunning()) return false;
        await new Promise((r) => setTimeout(r, 100));
      }
      await this.checkHealth(port, healthCheck);
      return !crashed;
    } catch (err) {
      console.error(`[${this.config.name}] ${(err as Error).message}`);
      return false;
    } finally {
      this.off('worker:exit', onExit);
    }
  }

  private allWorkersReady(): boolean {
    if (this.config.execMode === ExecMode.FORK) return this.forkReady;
    const workers = Array.from(this.clusterWorkers.values());
    return workers.length >= this.config.workerCount && workers.every((w) => w.ready);
  }

  private async checkHealth(port: number, path: string): Promise<void> {
    // With sticky sessions the port belongs to the balancer, which has one address
    const balanced = this.config.sticky && this.config.execMode === ExecMode.CLUSTER;
    const host = balanced ? urlHost(stickyLocalHost(this.config.host)) : 'localhost';
    const url = `http://${host}:${port}${path}`;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const resp = await fetch(url, { signal: AbortSignal.timeout(5000) });
        if (resp.status >= 200 && resp.status < 300) return;
      } catch {
        // Retry — app may still be booting
      }
      if (attempt < 2) await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error(`Health check failed: ${url}`);
  }

  private handleLog(type: 'err' | 'out', workerId: number, data: Buffer): void {
    const line = data.toString();
    const timestamp = new Date().toISOString();
    const workerLabel = workerId === -1 ? 'primary' : workerId;
    const logLine = `[${timestamp}] [${this.config.name}:${workerLabel}] ${line}`;

    if (type === 'out') {
      this.outWriter?.write(logLine);
    } else {
      this.errWriter?.write(logLine);
      // Buffer recent stderr for crash diagnostics
      const trimmed = line.trimEnd();
      if (trimmed) {
        this.recentStderr.push(trimmed);
        if (this.recentStderr.length > ManagedProcess.STDERR_BUFFER_SIZE) {
          this.recentStderr.shift();
        }
      }
    }

    this.emit('log', { type, workerId, data: line });
  }

  private setupWatcher(): void {
    const { cwd, watchPaths } = this.config;
    // Relative to the app: the working directory of the daemon is unrelated
    const paths = watchPaths?.map((path) => resolve(cwd, path)) ?? [cwd];

    this.watcher = watch(paths, {
      ignored: (path) => {
        // For paths someone chose, the folders above the app do not matter
        const inApp = watchPaths ? relative(cwd, path) : path;
        return NOT_WATCHED.test(inApp.startsWith('..') ? path : inApp);
      },
      persistent: true,
      ignoreInitial: true,
    });

    let reloadTimeout: NodeJS.Timeout | null = null;

    this.watcher.on('change', (path) => {
      this.emit('watch:change', path);

      if (reloadTimeout) {
        clearTimeout(reloadTimeout);
      }

      reloadTimeout = setTimeout(() => {
        this.emit('watch:reload');
      }, 300);
    });
  }

  private startStatsCollection(): void {
    this.statsInterval = setInterval(async () => {
      await this.collectStats();
    }, 1000);
  }

  private async collectStats(): Promise<void> {
    if (this.config.execMode === ExecMode.FORK && this.forkProcess?.pid) {
      try {
        const stats = await getProcessStats(this.forkProcess.pid);
        // Store stats for getInfo() — preserve probe metrics
        this.forkStats.memory = stats.memory;
        this.forkStats.cpu = stats.cpu;
      } catch {
        // Process might have exited
      }
    } else if (this.config.execMode === ExecMode.CLUSTER) {
      // Collect stats for each worker
      for (const [_workerId, state] of this.clusterWorkers) {
        if (state.pid) {
          try {
            const stats = await getProcessStats(state.pid);
            state.memory = stats.memory;
            state.cpu = stats.cpu;
          } catch {
            // Worker might have exited
          }
        }
      }
    }

    this.checkMemoryThreshold();
  }

  private checkMemoryThreshold(): void {
    const limit = this.config.restartOnMemory;
    if (!limit) return;
    if (this.isShuttingDown) return;

    if (this.config.execMode === ExecMode.FORK) {
      // Cooldown: skip checks for 30s after a memory-triggered restart
      if (Date.now() - this.lastMemoryRestart < MEMORY_RESTART_COOLDOWN) return;

      if (this.forkStats.memory > limit) {
        console.log(
          `[${this.config.name}] RSS ${formatBytes(this.forkStats.memory)} exceeds ${formatBytes(limit)}, restarting`
        );
        this.lastMemoryRestart = Date.now();
        this.forkRestarts++;
        this.emit('worker:memoryRestart', {
          workerId: 0,
          memory: this.forkStats.memory,
          limit,
        });
        this.memoryRestartFork().catch((err) => {
          console.error(
            `[${this.config.name}] Memory-triggered restart failed:`,
            (err as Error).message
          );
        });
      }
    } else {
      // Cluster: check each worker individually
      for (const [workerId, state] of this.clusterWorkers) {
        const lastRestart = this.workerMemoryCooldowns.get(workerId) ?? 0;
        if (Date.now() - lastRestart < MEMORY_RESTART_COOLDOWN) continue;

        if (state.memory > limit) {
          console.log(
            `[${this.config.name}] Worker ${workerId} RSS ${formatBytes(state.memory)} exceeds ${formatBytes(limit)}, restarting worker`
          );
          this.workerMemoryCooldowns.set(workerId, Date.now());
          this.emit('worker:memoryRestart', {
            workerId,
            memory: state.memory,
            limit,
          });
          this.memoryRestartWorker(workerId);
        }
      }
    }
  }

  private async memoryRestartFork(): Promise<void> {
    if (!(await this.stopForRestart())) return;
    this.forkReady = false;
    this.setupLogStreams();
    await this.start();
  }

  private memoryRestartWorker(workerId: number): void {
    if (this.isReloading || !this.clusterPrimary?.connected) return;
    this.memoryRestartingWorkers.add(workerId);
    this.clusterPrimary.send({ type: 'restart-worker', workerId });
  }

  /** `remove`: for good, so that a restart that arrives in the meantime has no effect. */
  async stop(opts?: { persistCache?: boolean; remove?: boolean }): Promise<void> {
    this.transition++;
    this.stopRequested = true;
    if (opts?.remove) this.removed = true;
    await this.halt(opts);
  }

  /**
   * Stop the process to start it again. Returns false if it must not be started,
   * because a stop or another restart came in while it was stopping.
   */
  private async stopForRestart(): Promise<boolean> {
    if (this.removed) return false;
    const transition = ++this.transition;
    this.stopRequested = false;
    await this.halt();
    if (transition !== this.transition) return false;
    this.isShuttingDown = false;
    return true;
  }

  private async halt(opts?: { persistCache?: boolean }): Promise<void> {
    this.isShuttingDown = true;
    this.clearForkLaunchTimer();
    this.clearAllLaunchTimers();
    this.clearRestartTimer();

    if (this.statsInterval) {
      clearInterval(this.statsInterval);
      this.statsInterval = null;
    }

    if (this.watcher) {
      await this.watcher.close();
      this.watcher = null;
    }

    if (this.config.execMode === ExecMode.FORK) {
      await this.stopFork(opts);
    } else {
      await this.stopCluster(opts);
    }

    this.outWriter?.end();
    this.errWriter?.end();
  }

  async flushLogs(): Promise<void> {
    await Promise.all([this.outWriter?.flush(), this.errWriter?.flush()]);
  }

  /**
   * Immediately SIGKILL all child processes without waiting for graceful shutdown.
   */
  forceKill(): void {
    this.transition++;
    this.stopRequested = true;
    this.isShuttingDown = true;
    this.clearForkLaunchTimer();
    this.clearAllLaunchTimers();
    this.clearRestartTimer();

    if (this.statsInterval) {
      clearInterval(this.statsInterval);
      this.statsInterval = null;
    }

    if (this.config.execMode === ExecMode.FORK) {
      if (this.forkProcess) {
        this.forkProcess.kill('SIGKILL');
        this.forkProcess = null;
      }
    } else {
      if (this.clusterPrimary) {
        this.clusterPrimary.kill('SIGKILL');
        this.clusterPrimary = null;
        this.clusterWorkers.clear();
      }
    }

    this.outWriter?.end();
    this.errWriter?.end();
  }

  private async stopFork(opts?: { persistCache?: boolean }): Promise<void> {
    const child = this.forkProcess;
    if (!child || hasExited(child)) {
      this.forkProcess = null;
      return;
    }

    // An app that uses the cache reports its size with the metrics. Only that
    // one gets time to write it to disk; the others would not answer anyway.
    const usesCache = this.forkStats.cacheSize !== undefined;
    const flushTimeout = usesCache ? CACHE_FLUSH_TIMEOUT : 1000;
    const flushWait = usesCache ? CACHE_FLUSH_TIMEOUT + 2000 : 2000;
    const extraTime = opts?.persistCache && usesCache ? flushWait : 0;

    return new Promise((resolve) => {
      // Resolve on exit: until then the process still counts as being stopped.
      // SIGKILL cannot be refused, but a process stuck in the kernel can outlive
      // it for a while, and a stop must not wait for that forever.
      const timeout = setTimeout(() => {
        child.kill('SIGKILL');
        setTimeout(resolve, SIGKILL_EXIT_WAIT).unref();
      }, this.config.killTimeout + extraTime);

      child.once('exit', () => {
        clearTimeout(timeout);
        this.forkProcess = null;
        resolve();
      });

      if (opts?.persistCache && child.connected) {
        const flushTimer = setTimeout(() => child.kill('SIGTERM'), flushWait);

        child.once('message', (msg: unknown) => {
          const m = msg as { __orkify?: boolean; type?: string };
          if (m?.__orkify && m.type === 'cache:flushed') {
            clearTimeout(flushTimer);
          }
        });

        try {
          child.send({ __orkify: true, type: 'cache:flush', timeoutMs: flushTimeout });
        } catch {
          clearTimeout(flushTimer);
          child.kill('SIGTERM');
        }
      } else {
        child.kill('SIGTERM');
      }
    });
  }

  private async stopCluster(opts?: { persistCache?: boolean }): Promise<void> {
    const primary = this.clusterPrimary;
    if (!primary || hasExited(primary)) {
      this.clusterPrimary = null;
      return;
    }

    const flushTime = opts?.persistCache ? CACHE_FLUSH_TIMEOUT : 0;

    return new Promise((resolve) => {
      // Resolve on exit: until then the primary still counts as being stopped
      // (see stopFork for why there is a limit after SIGKILL)
      const timeout = setTimeout(
        () => {
          primary.kill('SIGKILL');
          setTimeout(resolve, SIGKILL_EXIT_WAIT).unref();
        },
        this.config.killTimeout + CLUSTER_STOP_MARGIN + flushTime
      );

      primary.once('exit', () => {
        clearTimeout(timeout);
        this.clusterPrimary = null;
        this.clusterWorkers.clear();
        resolve();
      });

      // Send shutdown command to cluster primary
      if (primary.connected) {
        primary.send({ type: 'shutdown', persistCache: opts?.persistCache });
      } else {
        primary.kill('SIGTERM');
      }
    });
  }

  async restart(): Promise<void> {
    if (!(await this.stopForRestart())) {
      if (this.removed || this.stopRequested) {
        throw new Error(`Process "${this.config.name}" was stopped during its restart`);
      }
      return; // The other restart starts it
    }
    this.forkRestarts = 0;
    this.forkCrashes = 0;
    this.forkReady = false;
    this.crashRestarts = 0;
    this.lastMemoryRestart = 0;
    this.workerMemoryCooldowns.clear();
    this.memoryRestartingWorkers.clear();
    this.clusterWorkers.clear();
    this.slotRestarts.clear();
    this.slotCrashes.clear();
    // Re-create log writers since stop() closed them
    this.setupLogStreams();
    await this.start();
  }

  /**
   * Whether a reload can replace the workers. A cluster whose workers never
   * signal readiness can only be restarted: a rolling reload waits for that
   * signal before it retires an old worker.
   */
  canReload(): boolean {
    if (!this.isRunning()) return false;
    if (this.config.execMode === ExecMode.FORK) return true;
    return !!this.clusterPrimary?.connected && this.hasReadyWorkers;
  }

  /**
   * Replace the workers, optionally with the environment and working directory
   * of a new release. Returns false if any worker still runs the old code.
   */
  async reload(update?: ReloadUpdate): Promise<boolean> {
    if (update) Object.assign(this.config, update);
    // First cron jobs of a process that had none: the new workers get the secret
    if (this.config.cron?.length) this.cronSecretValue ??= randomBytes(32).toString('hex');

    if (this.config.execMode === ExecMode.FORK) {
      // For fork mode, just restart
      await this.restart();
      return true;
    }

    // For cluster mode, send reload command to primary
    const primary = this.clusterPrimary;
    if (!primary?.connected) {
      throw new Error('Cluster primary not connected');
    }

    this.isReloading = true;
    this.portOutdated = true;

    // Compute a timeout that accommodates the worst-case reload duration:
    // - Success path: each worker waits up to LAUNCH_TIMEOUT to become ready + KILL_TIMEOUT to stop old
    // - Failure path: one slot retries (reloadRetries+1) × LAUNCH_TIMEOUT before aborting
    const retries = this.config.reloadRetries ?? 3;
    const perSlotSuccess = LAUNCH_TIMEOUT + this.config.killTimeout;
    const failurePath = (retries + 1) * LAUNCH_TIMEOUT + this.config.killTimeout;
    // The primary first finishes the restarts because of memory that are under way
    const memoryRestarts = this.memoryRestartingWorkers.size > 0 ? perSlotSuccess : 0;
    const reloadTimeout =
      memoryRestarts + Math.max(this.config.workerCount * perSlotSuccess, failurePath) + 5000;

    return new Promise((resolve, reject) => {
      const finish = () => {
        clearTimeout(timeout);
        this.off('reload:complete', onComplete);
        this.off('primary:exit', onPrimaryExit);
        this.isReloading = false;
      };

      const timeout = setTimeout(() => {
        finish();
        reject(new Error('Reload timeout'));
      }, reloadTimeout);

      const onComplete = ({ results }: { results: Array<{ status: string }> }) => {
        finish();
        resolve(results.length > 0 && results.every((r) => r.status === 'success'));
      };

      const onPrimaryExit = () => {
        finish();
        reject(new Error('Cluster primary exited during reload'));
      };

      this.on('reload:complete', onComplete);
      this.on('primary:exit', onPrimaryExit);
      primary.send({
        type: 'reload',
        ...(update && { env: this.buildClusterEnv(), cwd: this.config.cwd }),
      });
    });
  }

  getInfo(): ProcessInfo {
    const workers: WorkerInfo[] = [];

    if (this.config.execMode === ExecMode.FORK) {
      const stats = this.forkStats;
      if (this.forkProcess) {
        workers.push({
          id: 0,
          pid: this.forkProcess.pid || 0,
          status: this.isShuttingDown ? ProcessStatus.STOPPING : ProcessStatus.ONLINE,
          restarts: this.forkRestarts,
          crashes: this.forkCrashes,
          uptime: Date.now() - this.forkCreatedAt,
          memory: stats.memory,
          cpu: stats.cpu,
          createdAt: this.forkCreatedAt,
          heapUsed: stats.heapUsed,
          heapTotal: stats.heapTotal,
          external: stats.external,
          arrayBuffers: stats.arrayBuffers,
          eventLoopLag: stats.eventLoopLag,
          eventLoopLagP95: stats.eventLoopLagP95,
          activeHandles: stats.activeHandles,
          ...(stats.cacheSize !== undefined && {
            cacheSize: stats.cacheSize,
            cacheTotalBytes: stats.cacheTotalBytes,
            cacheHits: stats.cacheHits,
            cacheMisses: stats.cacheMisses,
            cacheHitRate: stats.cacheHitRate,
          }),
        });
      } else {
        // Process has stopped - still show worker entry for restart count
        workers.push({
          id: 0,
          pid: 0,
          status: ProcessStatus.STOPPED,
          restarts: this.forkRestarts,
          crashes: this.forkCrashes,
          uptime: 0,
          memory: 0,
          cpu: 0,
          createdAt: this.forkCreatedAt,
        });
      }
    } else {
      for (const state of this.clusterWorkers.values()) {
        workers.push({
          id: state.id,
          pid: state.pid,
          status: state.status,
          restarts: state.restarts,
          crashes: state.crashes,
          uptime: Date.now() - state.createdAt,
          memory: state.memory,
          cpu: state.cpu,
          createdAt: state.createdAt,
          stale: state.stale || undefined,
          heapUsed: state.heapUsed,
          heapTotal: state.heapTotal,
          external: state.external,
          arrayBuffers: state.arrayBuffers,
          eventLoopLag: state.eventLoopLag,
          eventLoopLagP95: state.eventLoopLagP95,
          activeHandles: state.activeHandles,
          ...(state.cacheSize !== undefined && {
            cacheSize: state.cacheSize,
            cacheTotalBytes: state.cacheTotalBytes,
            cacheHits: state.cacheHits,
            cacheMisses: state.cacheMisses,
            cacheHitRate: state.cacheHitRate,
          }),
        });
      }
      workers.sort((a, b) => a.id - b.id);
    }

    return {
      id: this.id,
      name: this.config.name,
      script: this.config.script,
      cwd: this.config.cwd,
      execMode: this.config.execMode,
      workerCount: this.config.workerCount,
      status: this.getStatus(),
      workers,
      pid: this.forkProcess?.pid || this.clusterPrimary?.pid,
      createdAt: workers[0]?.createdAt || Date.now(),
      watch: this.config.watch,
      sticky: this.config.sticky,
      port: this.config.port ?? this.detectedPort,
      host: this.config.sticky ? stickyHost(this.config.host) : undefined,
    };
  }

  private getStatus(): (typeof ProcessStatus)[keyof typeof ProcessStatus] {
    if (this.config.execMode === ExecMode.FORK) {
      // Check if process exists first - if null, it's stopped regardless of flags
      if (!this.forkProcess) {
        return ProcessStatus.STOPPED;
      }
      if (this.isShuttingDown) {
        return ProcessStatus.STOPPING;
      }
      return ProcessStatus.ONLINE;
    }

    // Cluster mode - check if primary exists first
    if (!this.clusterPrimary) {
      return ProcessStatus.STOPPED;
    }

    if (this.isShuttingDown) {
      return ProcessStatus.STOPPING;
    }

    if (this.clusterWorkers.size === 0) {
      return ProcessStatus.LAUNCHING;
    }

    const statuses = Array.from(this.clusterWorkers.values()).map((w) => w.status);

    if (statuses.every((s) => s === ProcessStatus.ONLINE)) {
      return ProcessStatus.ONLINE;
    }

    if (statuses.some((s) => s === ProcessStatus.ERRORED)) {
      return ProcessStatus.ERRORED;
    }

    return ProcessStatus.LAUNCHING;
  }

  getWorkerCount(): number {
    if (this.config.execMode === ExecMode.FORK) {
      return this.forkProcess ? 1 : 0;
    }
    return this.clusterWorkers.size;
  }

  /**
   * Whether the port of this process belongs to it right now. While the process is
   * down, another program can take the port.
   */
  isServing(): boolean {
    const child = this.forkProcess ?? this.clusterPrimary;
    if (!child || hasExited(child) || !this.isRunning()) return false;
    // Not every process reports its port (it can be bound by a child process), but
    // one that did before will do so again after a restart.
    if (this.detectedPort === undefined) return true;
    if (this.config.execMode === ExecMode.FORK) return this.forkReady;
    return Array.from(this.clusterWorkers.values()).some((worker) => worker.ready);
  }

  private noteListening(where: unknown): void {
    const { port, address } = (where ?? {}) as { port?: number; address?: null | string };
    if (!port) return;
    // The first one, if an app listens on several
    if (this.portOutdated || this.detectedPort === undefined) this.detectedPort = port;
    this.portOutdated = false;
    if (port === this.detectedPort) this.detectedAddress = address ?? undefined;
  }

  /**
   * IP address for requests from this host to the port of the process. Not `localhost`:
   * that stands for two addresses, and another user can listen on the one the app
   * does not use.
   */
  getLocalHost(): string {
    // With sticky sessions the port belongs to the balancer, not to the workers
    if (this.config.sticky && this.config.execMode === ExecMode.CLUSTER) {
      return stickyLocalHost(this.config.host);
    }
    const port = this.config.port ?? this.detectedPort;
    const address = port === this.detectedPort ? this.detectedAddress : undefined;
    return !address || address === '0.0.0.0' || address === '::' ? '127.0.0.1' : address;
  }

  isRunning(): boolean {
    if (this.config.execMode === ExecMode.FORK) {
      return !!this.forkProcess && !this.isShuttingDown;
    }
    return !!this.clusterPrimary && !this.isShuttingDown;
  }
}

/** During the backoff before a restart, the reference still points at the dead process. */
function hasExited(child: ChildProcess): boolean {
  return typeof child.exitCode === 'number' || typeof child.signalCode === 'string';
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  }
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${bytes} B`;
}
