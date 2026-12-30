import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { cpus } from 'node:os';
import { basename, resolve } from 'node:path';
import type {
  McpStartPayload,
  ProcessConfig,
  ProcessInfo,
  ReconcileResult,
  SavedState,
  UpPayload,
} from '../types/index.js';
import { textEnv } from '../child-env.js';
import { assertStickyHost } from '../cluster/sticky-host.js';
import {
  DEFAULT_LOG_MAX_AGE,
  DEFAULT_LOG_MAX_FILES,
  DEFAULT_LOG_MAX_SIZE,
  DEFAULT_MAX_RESTARTS,
  DEFAULT_MIN_UPTIME,
  DEFAULT_RELOAD_RETRIES,
  DEFAULT_RESTART_DELAY,
  DEFAULT_WORKERS,
  ExecMode,
  KILL_TIMEOUT,
} from '../constants.js';
import { detectFramework } from '../detect/framework.js';
import { printable } from '../sanitize.js';
import { StateStore } from '../state/StateStore.js';
import { GracefulManager } from './GracefulManager.js';
import { ManagedProcess } from './ManagedProcess.js';

export class Orchestrator extends EventEmitter {
  private processes = new Map<number, ManagedProcess>();
  private nameToId = new Map<string, number>();
  private nextProcessId = 0;
  /** Names of processes that are not running yet, but about to. */
  private starting = new Set<string>();
  private gracefulManager: GracefulManager;
  private stateStore: StateStore;
  private startedAt: number;

  constructor() {
    super();
    this.gracefulManager = new GracefulManager();
    this.stateStore = new StateStore();
    this.startedAt = Date.now();
  }

  /** Resolve a payload to the config a process runs with, defaults included. */
  private buildConfig(payload: UpPayload): ProcessConfig {
    const script = resolve(payload.cwd || process.cwd(), payload.script);

    if (!existsSync(script)) {
      throw new Error(`Script not found: ${script}`);
    }
    assertStickyHost(payload.host);

    const rawWorkers = payload.workers ?? DEFAULT_WORKERS;
    const workerCount = rawWorkers === 0 ? cpus().length : rawWorkers;
    const execMode = workerCount > 1 ? ExecMode.CLUSTER : ExecMode.FORK;
    const cwd = payload.cwd || process.cwd();

    return {
      name: payload.name || basename(script, '.js'),
      script,
      cwd,
      workerCount,
      execMode,
      watch: payload.watch || false,
      watchPaths: payload.watchPaths,
      env: textEnv(payload.env ?? {}),
      nodeArgs: payload.nodeArgs || [],
      args: payload.args || [],
      killTimeout: payload.killTimeout || KILL_TIMEOUT,
      maxRestarts: payload.maxRestarts ?? DEFAULT_MAX_RESTARTS,
      minUptime: payload.minUptime ?? DEFAULT_MIN_UPTIME,
      restartDelay: payload.restartDelay ?? DEFAULT_RESTART_DELAY,
      sticky: payload.sticky || false,
      port: payload.port,
      host: payload.host,
      reloadRetries: payload.reloadRetries ?? DEFAULT_RELOAD_RETRIES,
      healthCheck: payload.healthCheck,
      logMaxSize: payload.logMaxSize ?? DEFAULT_LOG_MAX_SIZE,
      logMaxFiles: payload.logMaxFiles ?? DEFAULT_LOG_MAX_FILES,
      logMaxAge: payload.logMaxAge ?? DEFAULT_LOG_MAX_AGE,
      restartOnMemory: payload.restartOnMemory,
      cron: payload.cron,
      framework: payload.framework ?? detectFramework(cwd),
    };
  }

  /** Create a process on request of a user. */
  async up(payload: UpPayload): Promise<ProcessInfo> {
    const { name } = this.buildConfig(payload);
    if (printable(name) !== name) {
      throw new Error(`Process name contains control or invisible characters: ${printable(name)}`);
    }
    // Files are named after the process. "@scope/app" gets a folder of its own
    // in the log directory; nothing in a name may lead out of that directory.
    const parts = name.split('/');
    if (name.includes('\\') || parts.some((part) => part === '' || part === '.' || part === '..')) {
      throw new Error(
        `Process name must not contain "\\", start or end with "/", or have "." or ".." as a part: ${name}`
      );
    }
    return this.start(payload);
  }

  /** Like `up`, but accepts any name: older versions allowed all characters. */
  private async start(payload: UpPayload): Promise<ProcessInfo> {
    const config = this.buildConfig(payload);
    const { name } = config;

    // Check if process with same name exists
    let replaced: ManagedProcess | undefined;
    if (this.nameToId.has(name)) {
      // Safe: .has() guard above guarantees a defined value
      const existingId = this.nameToId.get(name) as number;
      const existing = this.processes.get(existingId);
      // Allow re-using the name if the existing process is stopped
      if (existing && !existing.isRunning() && !this.starting.has(name)) {
        this.processes.delete(existingId);
        this.nameToId.delete(name);
        replaced = existing;
      } else {
        throw new Error(`Process "${name}" already exists`);
      }
    }

    // Auto-generate a stable encryption key for Next.js Server Actions
    if (config.framework === 'nextjs' && !config.env.NEXT_SERVER_ACTIONS_ENCRYPTION_KEY) {
      config.env.NEXT_SERVER_ACTIONS_ENCRYPTION_KEY = randomBytes(32).toString('hex');
    }

    const processId = this.nextProcessId++;
    const container = new ManagedProcess(processId, config);

    // Set up event forwarding
    container.on('log', (data) => {
      this.emit('log', { processName: name, ...data });
    });

    container.on('worker:ready', (workerId) => {
      this.emit('worker:ready', { processName: name, workerId });
    });

    container.on('worker:exit', (data) => {
      this.emit('worker:exit', { processName: name, ...data });
    });

    container.on('worker:maxRestarts', (workerId) => {
      this.emit('worker:maxRestarts', { processName: name, workerId });
    });

    container.on('worker:memoryRestart', (data) => {
      this.emit('worker:memoryRestart', { processName: name, ...data });
    });

    container.on('worker:error:captured', (data) => {
      this.emit('worker:error:captured', { processName: name, ...data });
    });

    container.on('watch:reload', () => {
      this.reload(name).catch((err) => {
        console.error(`Watch reload failed for ${name}:`, err.message);
      });
    });

    this.processes.set(processId, container);
    this.nameToId.set(name, processId);
    this.starting.add(name);

    try {
      // Its file watcher and timers can still be active, and it may still be stopping
      await replaced?.stop({ remove: true });
      await container.start();
    } catch (err) {
      // A crashed cluster primary would otherwise keep restarting unmanaged
      container.forceKill();
      this.processes.delete(processId);
      this.nameToId.delete(name);
      throw err;
    } finally {
      this.starting.delete(name);
    }

    this.emit('process:start', { processName: name, processId });
    this.emit('cron:change', { processName: name, cron: config.cron ?? [] });

    return container.getInfo();
  }

  async down(target: 'all' | number | string): Promise<ProcessInfo[]> {
    const containers = this.resolveTarget(target);
    const results: ProcessInfo[] = [];

    for (const container of containers) {
      try {
        await container.stop();
        this.emit('process:stop', { processName: container.config.name, processId: container.id });
        results.push(container.getInfo());
      } catch (err) {
        console.error(`Failed to stop process "${container.config.name}":`, (err as Error).message);
      }
    }

    return results;
  }

  async restart(target: 'all' | number | string): Promise<ProcessInfo[]> {
    const containers = this.resolveTarget(target);
    const results: ProcessInfo[] = [];

    for (const container of containers) {
      const { config, id: processId } = container;
      try {
        // A process that was down has been reported as stopped already
        if (container.isRunning()) {
          this.emit('process:stop', { processName: config.name, processId });
        }
        await container.restart();
        this.emit('process:start', { processName: config.name, processId });
        results.push(container.getInfo());
      } catch (err) {
        console.error(
          `Failed to restart process "${container.config.name}":`,
          (err as Error).message
        );
      }
    }

    return results;
  }

  async reload(target: 'all' | number | string): Promise<ProcessInfo[]> {
    const containers = this.resolveTarget(target);
    const results: ProcessInfo[] = [];

    for (const container of containers) {
      try {
        this.emit('reload:start', { processName: container.config.name, processId: container.id });
        await this.gracefulManager.reload(container);
        this.emit('reload:complete', {
          processName: container.config.name,
          processId: container.id,
        });
        results.push(container.getInfo());
      } catch (err) {
        console.error(
          `Failed to reload process "${container.config.name}":`,
          (err as Error).message
        );
      }
    }

    return results;
  }

  async delete(target: 'all' | number | string): Promise<ProcessInfo[]> {
    const containers = this.resolveTarget(target);
    const results: ProcessInfo[] = [];

    for (const container of containers) {
      const wasRunning = container.isRunning();
      try {
        await container.stop({ remove: true });
      } catch (err) {
        console.error(
          `Failed to stop process "${container.config.name}" during delete:`,
          (err as Error).message
        );
      }
      results.push(container.getInfo());

      this.processes.delete(container.id);
      this.nameToId.delete(container.config.name);
      if (wasRunning) {
        this.emit('process:stop', { processName: container.config.name, processId: container.id });
      }
      this.emit('cron:change', { processName: container.config.name, cron: [] });
    }

    return results;
  }

  async flushLogs(target: 'all' | number | string): Promise<void> {
    const containers = this.resolveTarget(target);
    await Promise.all(containers.map((c) => c.flushLogs()));
  }

  list(): ProcessInfo[] {
    return Array.from(this.processes.values()).map((p) => p.getInfo());
  }

  getRunningConfigs(): ProcessConfig[] {
    return Array.from(this.processes.values())
      .filter((p) => p.isRunning())
      .map((p) => p.config);
  }

  async snap(options?: {
    noEnv?: boolean;
    file?: string;
    mcpOptions?: McpStartPayload;
  }): Promise<void> {
    let configs = this.getRunningConfigs();
    if (options?.noEnv) {
      configs = configs.map((c) => ({ ...c, env: {} }));
    }
    const store = options?.file ? new StateStore(options.file) : this.stateStore;
    await store.save(configs, options?.mcpOptions, options?.noEnv);
  }

  /**
   * After a deploy: an existing default snapshot would start the new release with
   * the settings of the old one. Saves it again the way it was saved before, with
   * or without environment, and with its MCP section.
   */
  async refreshSnapshot(): Promise<boolean> {
    if (!(await this.stateStore.exists())) return false;
    const saved = await this.stateStore.read();
    let noEnv = saved?.noEnv;
    if (saved && noEnv === undefined && saved.processes.length > 0) {
      // Snapshots of older versions do not say how they were saved
      const withEnv = saved.processes.filter((c) => Object.keys(c.env ?? {}).length > 0).length;
      if (withEnv === 0) noEnv = true;
      if (withEnv === saved.processes.length) noEnv = false;
    }
    if (!saved || noEnv === undefined) {
      // Writing the environment could put secrets into a file that was meant to
      // have none, leaving it out could lose them
      console.warn(
        '[deploy] The snapshot was not updated, because it is not clear whether it was saved ' +
          'with environment variables. Run "orkify snap" or "orkify snap --no-env" once.'
      );
      return false;
    }
    await this.snap({ noEnv, mcpOptions: saved.mcp });
    return true;
  }

  async restoreFromMemory(configs: ProcessConfig[]): Promise<ProcessInfo[]> {
    const results: ProcessInfo[] = [];

    for (const config of configs) {
      if (this.nameToId.has(config.name)) {
        continue;
      }

      try {
        const info = await this.start({
          script: config.script,
          name: config.name,
          workers: config.workerCount,
          watch: config.watch,
          watchPaths: config.watchPaths,
          cwd: config.cwd,
          env: config.env,
          nodeArgs: config.nodeArgs,
          args: config.args,
          killTimeout: config.killTimeout,
          maxRestarts: config.maxRestarts,
          minUptime: config.minUptime,
          restartDelay: config.restartDelay,
          sticky: config.sticky,
          port: config.port,
          host: config.host,
          reloadRetries: config.reloadRetries,
          healthCheck: config.healthCheck,
          logMaxSize: config.logMaxSize,
          logMaxFiles: config.logMaxFiles,
          logMaxAge: config.logMaxAge,
          restartOnMemory: config.restartOnMemory,
          cron: config.cron,
          framework: config.framework,
        });

        results.push(info);
      } catch (err) {
        console.error(`Failed to restore process "${config.name}":`, (err as Error).message);
      }
    }

    return results;
  }

  async restoreFromSnapshot(
    file?: string
  ): Promise<{ processes: ProcessInfo[]; configs: ProcessConfig[]; mcpState?: McpStartPayload }> {
    const store = file ? new StateStore(file) : this.stateStore;
    const state: SavedState = await store.loadFull();
    const processes = await this.restoreFromMemory(state.processes);
    return { processes, configs: state.processes, mcpState: state.mcp };
  }

  /** The MCP server that ran when the default snapshot was saved. */
  async getSavedMcp(): Promise<McpStartPayload | undefined> {
    return (await this.stateStore.loadFull()).mcp;
  }

  /** Names of the processes that do not pass their health check. */
  async findUnhealthy(): Promise<string[]> {
    const containers = Array.from(this.processes.values());
    const healthy = await Promise.all(containers.map((container) => container.isHealthy()));
    return containers.filter((_, i) => !healthy[i]).map((container) => container.config.name);
  }

  async shutdown(opts?: { persistCache?: boolean }): Promise<void> {
    // Stop all processes in parallel for faster shutdown
    await Promise.all(
      Array.from(this.processes.values()).map((container) =>
        container.stop({ persistCache: opts?.persistCache }).catch((err) => {
          console.error(
            `Failed to stop process "${container.config.name}" during shutdown:`,
            (err as Error).message
          );
        })
      )
    );

    this.processes.clear();
    this.nameToId.clear();
  }

  /**
   * Immediately SIGKILL all child processes without waiting for graceful shutdown.
   */
  forceShutdown(): void {
    for (const container of this.processes.values()) {
      container.forceKill();
    }
    this.processes.clear();
    this.nameToId.clear();
  }

  async reconcile(
    configs: ProcessConfig[],
    env?: Record<string, string>
  ): Promise<ReconcileResult> {
    const result: ReconcileResult = { started: [], reloaded: [], deleted: [], failed: [] };

    // Build name→config maps
    const targetByName = new Map<string, ProcessConfig>();
    for (const config of configs) {
      targetByName.set(config.name, config);
    }

    const runningNames = new Set<string>(this.nameToId.keys());

    // Delete processes not in target configs
    for (const name of runningNames) {
      if (!targetByName.has(name)) {
        await this.delete(name);
        result.deleted.push(name);
      }
    }

    // Start new, reload unchanged, replace changed
    for (const config of configs) {
      const existing = this.getProcessByName(config.name);
      const mergedEnv: Record<string, string> = { ...config.env, ...env };
      // Generated in start(), so it is not part of the target config. Open pages
      // were built with it, whether the new release is a reload or a restart.
      const actionsKey = existing?.config.env.NEXT_SERVER_ACTIONS_ENCRYPTION_KEY;
      if (actionsKey && (config.framework ?? detectFramework(config.cwd)) === 'nextjs') {
        mergedEnv.NEXT_SERVER_ACTIONS_ENCRYPTION_KEY ||= actionsKey;
      }
      const payload: UpPayload = {
        script: config.script,
        name: config.name,
        workers: config.workerCount,
        watch: config.watch,
        watchPaths: config.watchPaths,
        cwd: config.cwd,
        env: mergedEnv,
        nodeArgs: config.nodeArgs,
        args: config.args,
        killTimeout: config.killTimeout,
        maxRestarts: config.maxRestarts,
        minUptime: config.minUptime,
        restartDelay: config.restartDelay,
        sticky: config.sticky,
        port: config.port,
        host: config.host,
        reloadRetries: config.reloadRetries,
        healthCheck: config.healthCheck,
        logMaxSize: config.logMaxSize,
        logMaxFiles: config.logMaxFiles,
        logMaxAge: config.logMaxAge,
        restartOnMemory: config.restartOnMemory,
        cron: config.cron,
        framework: config.framework,
      };

      if (!existing) {
        // New process
        await this.start(payload);
        result.started.push(config.name);
        continue;
      }

      // Compare what would run, not what the file says: `workerCount: 0` and
      // omitted fields only match the running process once they are resolved.
      const target = this.buildConfig(payload);
      if (this.needsRestart(existing, target)) {
        await this.delete(config.name);
        await this.start(payload);
        result.started.push(config.name);
      } else if (await this.reloadInto(existing, target)) {
        result.reloaded.push(config.name);
      } else {
        result.failed.push(config.name);
      }
    }

    return result;
  }

  /** Zero-downtime reload into a new release. Returns false if it failed. */
  private async reloadInto(container: ManagedProcess, target: ProcessConfig): Promise<boolean> {
    const processName = container.config.name;
    const processId = container.id;

    this.emit('reload:start', { processName, processId });
    try {
      const complete = await this.gracefulManager.reload(container, {
        env: target.env,
        cwd: target.cwd,
        framework: target.framework,
        cron: target.cron,
      });
      if (complete) {
        this.emit('reload:complete', { processName, processId });
        this.emit('cron:change', { processName, cron: target.cron ?? [] });
      }
      return complete;
    } catch (err) {
      console.error(`Failed to reload process "${processName}":`, (err as Error).message);
      return false;
    }
  }

  private needsRestart(container: ManagedProcess, target: ProcessConfig): boolean {
    const running = container.config;
    return (
      !container.canReload() ||
      // Rolling into a new release is not reliable on Windows: the reload fails
      // and the deploy is rolled back. A full restart works.
      (process.platform === 'win32' && target.execMode === ExecMode.CLUSTER) ||
      // The port is bound by the primary and cached for cron and health checks
      running.env.PORT !== target.env.PORT ||
      // The file watcher is tied to the old release directory
      (target.watch && target.execMode === ExecMode.CLUSTER) ||
      this.configChanged(running, target)
    );
  }

  private configChanged(running: ProcessConfig, target: ProcessConfig): boolean {
    // Compare config fields that matter (env and cwd vary between deploys
    // and are applied by the reload)
    const keys: (keyof ProcessConfig)[] = [
      'script',
      'workerCount',
      'nodeArgs',
      'args',
      'sticky',
      'port',
      'host',
      'healthCheck',
      'reloadRetries',
      'watch',
      'watchPaths',
      'killTimeout',
      'maxRestarts',
      'minUptime',
      'restartDelay',
      'restartOnMemory',
      'logMaxSize',
      'logMaxFiles',
      'logMaxAge',
    ];

    for (const key of keys) {
      // A key left empty in YAML is null
      const a = running[key] ?? undefined;
      const b = target[key] ?? undefined;
      if (Array.isArray(a) && Array.isArray(b)) {
        if (a.length !== b.length || a.some((v, i) => v !== b[i])) return true;
      } else if (a !== b) {
        return true;
      }
    }

    // Not `cron`: the daemon runs the jobs, and a reload hands the secret to new workers
    return false;
  }

  private resolveTarget(target: 'all' | number | string): ManagedProcess[] {
    if (target === 'all') {
      return Array.from(this.processes.values());
    }

    if (typeof target === 'number') {
      const container = this.processes.get(target);
      if (!container) {
        throw new Error(`Process with id ${target} not found`);
      }
      return [container];
    }

    // Try by name first
    const id = this.nameToId.get(target);
    if (id !== undefined) {
      const container = this.processes.get(id);
      if (container) {
        return [container];
      }
    }

    // Then as an id. "3d-app" is a name, not process 3.
    if (/^\d+$/.test(target)) {
      const container = this.processes.get(Number(target));
      if (container) {
        return [container];
      }
    }

    throw new Error(`Process "${target}" not found`);
  }

  getProcess(target: number | string): ManagedProcess | undefined {
    const containers = this.resolveTarget(target);
    return containers[0];
  }

  getCronSecret(name: string): string | undefined {
    return this.getProcessByName(name)?.cronSecret;
  }

  /** IP address at which this host reaches the port of the process. */
  getLocalHost(name: string): string {
    return this.getProcessByName(name)?.getLocalHost() ?? '127.0.0.1';
  }

  /** Whether requests to the port of this process currently reach the process. */
  isServing(name: string): boolean {
    return this.getProcessByName(name)?.isServing() ?? false;
  }

  getProcessByName(name: string): ManagedProcess | undefined {
    const id = this.nameToId.get(name);
    if (id === undefined) return undefined;
    return this.processes.get(id);
  }

  getDaemonStatus() {
    return {
      pid: process.pid,
      uptime: Date.now() - this.startedAt,
      processCount: this.processes.size,
      workerCount: Array.from(this.processes.values()).reduce(
        (sum, p) => sum + p.getWorkerCount(),
        0
      ),
    };
  }
}
