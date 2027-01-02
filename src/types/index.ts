import type { ExecModeType, IPCMessageTypeType, ProcessStatusType } from '../constants.js';

export interface CronJob {
  schedule: string; // cron expression, e.g. "*/2 * * * *"
  path: string; // HTTP path, e.g. "/api/cron/heartbeat-check"
  method?: string; // default "GET"
  timeout?: number; // ms, default 30000
}

export interface ProcessConfig {
  name: string;
  script: string;
  cwd: string;
  workerCount: number;
  execMode: ExecModeType;
  watch: boolean;
  watchPaths?: string[];
  env: Record<string, string>;
  nodeArgs: string[];
  args: string[];
  killTimeout: number;
  maxRestarts: number;
  minUptime: number;
  restartDelay: number;
  sticky: boolean;
  port?: number;
  /** IP address the sticky balancer listens on. Without it: this machine only. */
  host?: string;
  reloadRetries?: number;
  healthCheck?: string;
  logMaxSize: number;
  logMaxFiles: number;
  logMaxAge: number;
  restartOnMemory?: number;
  cron?: CronJob[];
  framework?: string;
}

export interface WorkerInfo {
  id: number;
  pid: number;
  status: ProcessStatusType;
  restarts: number;
  crashes: number;
  uptime: number;
  memory: number;
  cpu: number;
  createdAt: number;
  stale?: boolean;
  heapUsed?: number;
  heapTotal?: number;
  external?: number;
  arrayBuffers?: number;
  eventLoopLag?: number;
  eventLoopLagP95?: number;
  activeHandles?: number;
  cacheSize?: number;
  cacheTotalBytes?: number;
  cacheHits?: number;
  cacheMisses?: number;
  cacheHitRate?: number;
}

export interface ProcessInfo {
  id: number;
  name: string;
  script: string;
  cwd: string;
  execMode: ExecModeType;
  workerCount: number;
  status: ProcessStatusType;
  workers: WorkerInfo[];
  pid?: number;
  createdAt: number;
  restartedAt?: number;
  watch: boolean;
  sticky: boolean;
  port?: number;
  /** Address of the sticky balancer; only with `sticky`. */
  host?: string;
}

export interface IPCMessage {
  type: IPCMessageTypeType;
  id: string;
  payload?: unknown;
}

export interface IPCRequest extends IPCMessage {
  payload?:
    | DeployRestorePayload
    | KillPayload
    | LogsPayload
    | McpStartPayload
    | ProcessConfig[]
    | RestorePayload
    | SnapPayload
    | TargetPayload
    | TelemetryConfigPayload
    | UpPayload;
}

export interface IPCResponse extends IPCMessage {
  success: boolean;
  data?: unknown;
  error?: string;
}

export interface UpPayload {
  script: string;
  name?: string;
  workers?: number;
  watch?: boolean;
  watchPaths?: string[];
  cwd?: string;
  env?: Record<string, string>;
  nodeArgs?: string[];
  args?: string[];
  killTimeout?: number;
  maxRestarts?: number;
  minUptime?: number;
  restartDelay?: number;
  sticky?: boolean;
  port?: number;
  host?: string;
  reloadRetries?: number;
  healthCheck?: string;
  logMaxSize?: number;
  logMaxFiles?: number;
  logMaxAge?: number;
  restartOnMemory?: number;
  cron?: CronJob[];
  framework?: string;
}

export interface KillPayload {
  force?: boolean;
}

export interface TargetPayload {
  target: 'all' | number | string;
}

export interface LogsPayload {
  target?: number | string;
  lines?: number;
  follow?: boolean;
}

export interface SnapPayload {
  noEnv?: boolean;
  file?: string;
}

export interface RestorePayload {
  file?: string;
}

export interface DeployRestorePayload {
  secrets: Record<string, string>;
  downloadUrl: string;
  sha256: string;
  version: number;
  artifactId: string;
  sizeBytes: number;
  deployConfig: DeploySettings;
  signature?: null | string;
  /** The artifact is the last one deployed with success on this host, not just an upload. */
  lastDeployed?: boolean;
}

export interface SavedState {
  version?: number;
  deploy?: DeploySettings;
  processes: ProcessConfig[];
  mcp?: McpStartPayload;
  /** Saved with `--no-env`: a refresh after a deploy leaves the environment out as well */
  noEnv?: boolean;
}

export type McpTransport = 'advanced-http' | 'simple-http';

export interface McpStartPayload {
  transport: McpTransport;
  port: number;
  bind: string;
  cors?: string;
}

export interface McpStatusResponse {
  running: boolean;
  /** advanced-http is set up, but the dashboard has not enabled it (yet). */
  waitingForConfig?: boolean;
  transport?: McpTransport;
  port?: number;
  bind?: string;
  cors?: string;
}

export interface DaemonStatus {
  pid: number;
  uptime: number;
  processCount: number;
  workerCount: number;
}

// Telemetry types

export type TelemetryEventType =
  | 'error:uncaughtException'
  | 'error:unhandledRejection'
  | 'process:deploy-failed'
  | 'process:deploy-finished'
  | 'process:deploy-started'
  | 'process:reload'
  | 'process:reloaded'
  | 'process:start'
  | 'process:stop'
  | 'telemetry:payload_trimmed'
  | 'telemetry:rate_limited'
  | 'worker:crash'
  | 'worker:exit'
  | 'worker:maxRestarts'
  | 'worker:memoryRestart'
  | 'worker:ready';

export interface TelemetryEvent {
  type: TelemetryEventType;
  processName: string;
  timestamp: number;
  [key: string]: unknown;
}

export interface TelemetryMetricsSnapshot {
  processName: string;
  processId: number;
  execMode: ExecModeType;
  status: ProcessStatusType;
  workers: Array<{
    id: number;
    pid: number;
    cpu: number;
    memory: number;
    uptime: number;
    restarts: number;
    crashes: number;
    status: ProcessStatusType;
    stale?: boolean;
    heapUsed?: number;
    heapTotal?: number;
    external?: number;
    arrayBuffers?: number;
    eventLoopLag?: number;
    eventLoopLagP95?: number;
    activeHandles?: number;
    cacheSize?: number;
    cacheTotalBytes?: number;
    cacheHits?: number;
    cacheMisses?: number;
    cacheHitRate?: number;
  }>;
  timestamp: number;
}

export interface TelemetryHostInfo {
  os: string;
  arch: string;
  nodeVersion: string;
  cpuCount: number;
  totalMemory: number;
}

export interface SourceContextFrame {
  file: string;
  line: number;
  column: number;
  pre: string[];
  target: string;
  post: string[];
}

export interface CrashDiagnostics {
  memoryUsage: {
    rss: number;
    heapTotal: number;
    heapUsed: number;
    external: number;
    arrayBuffers: number;
  };
  processUptime: number;
  heapStatistics: {
    totalHeapSize: number;
    usedHeapSize: number;
    heapSizeLimit: number;
    totalAvailableSize: number;
    totalPhysicalSize: number;
  };
  osFreeMemory: number;
  osLoadAvg: number[];
  activeResources: string[];
}

export interface TelemetryErrorEvent {
  processName: string;
  workerId: number;
  timestamp: number;
  errorType:
    'browser:error' | 'browser:unhandledRejection' | 'uncaughtException' | 'unhandledRejection';
  name: string;
  message: string;
  stack: string;
  fingerprint: string;
  sourceContext: null | SourceContextFrame[];
  topFrame: null | { file: string; line: number; column: number };
  diagnostics: CrashDiagnostics | null;
  nodeVersion: string;
  pid: number;
  lastLogs: string[];
  resolved?: boolean;
  url?: string;
  userAgent?: string;
}

export interface TelemetryLogEntry {
  processName: string;
  workerId: number;
  timestamp: number;
  level: 'error' | 'info' | 'warn';
  message: string;
}

export interface DeployStatus {
  deployId: string;
  targetId: string;
  phase:
    | 'building'
    | 'downloading'
    | 'extracting'
    | 'failed'
    | 'installing'
    | 'monitoring'
    | 'reloading'
    | 'rolled_back'
    | 'success';
  buildLog?: string;
  error?: string;
  /** Fingerprint of the key that this server checked the signature with. */
  verifiedKey?: string;
}

export interface DeploySettings {
  install: string;
  build?: string;
  buildEnv?: Record<string, string>;
  /** Names of secrets the install command gets. By default it gets none. */
  installSecrets?: string[];
  /** Names of secrets the build command gets. By default it gets none. */
  buildSecrets?: string[];
  crashWindow?: number;
  /** `false` excludes .map files from the uploaded artifact. */
  sourcemaps?: boolean;
  /**
   * Next.js only: `true` leaves browser source maps in the public
   * `.next/static`. By default the deploy moves them to `.orkify/sourcemaps/`.
   */
  publicSourceMaps?: boolean;
  /** Patterns of credential-like files to ship although they are left out by default. */
  include?: string[];
}

/** @deprecated Use DeploySettings instead */
export type DeployConfig = DeploySettings;

export interface DeployCommand {
  type: 'deploy';
  deployId: string;
  targetId: string;
  artifactId: string;
  version: number;
  sha256: string;
  sizeBytes: number;
  downloadToken: string;
  downloadUrl: string;
  deployConfig: DeploySettings;
  /** Made by whoever built the artifact. The server checks it with keys of its own. */
  signature?: null | string;
}

export interface DeployLocalPayload {
  tarballPath: string;
  deployConfig: DeploySettings;
  env?: Record<string, string>;
}

export interface DeployOptions {
  localTarball?: string;
  secrets?: Record<string, string>;
  skipInstall?: boolean;
  skipBuild?: boolean;
  skipMonitor?: boolean;
  skipTelemetry?: boolean;
  deploysDir?: string;
}

export interface ReconcileResult {
  started: string[];
  reloaded: string[];
  deleted: string[];
  /** Reload failed: at least one worker still runs the previous code. */
  failed: string[];
}

/** Settings that can change on a running process without a full restart. */
export interface ReloadUpdate {
  env: Record<string, string>;
  cwd: string;
  framework?: ProcessConfig['framework'];
  /** The daemon runs the cron jobs, so the app does not have to restart for other ones. */
  cron?: ProcessConfig['cron'];
}

export interface TelemetryPayload {
  daemonPid: number;
  daemonUptime: number;
  hostname: string;
  agentName?: string;
  machineId?: null | string;
  host: TelemetryHostInfo;
  events: TelemetryEvent[];
  metrics: TelemetryMetricsSnapshot[];
  errors: TelemetryErrorEvent[];
  logs: TelemetryLogEntry[];
  alerts?: TelemetryAlertEvent[];
  configHash?: null | string;
  mcpCapable?: boolean;
  deployStatus?: DeployStatus;
  sentAt: number;
}

export interface TelemetryConfig {
  apiKey: string;
  apiHost: string;
}

export interface TelemetryConfigPayload extends TelemetryConfig {
  /** ORKIFY_SOURCE_CONTEXT of the caller, if set. */
  sourceContext?: string;
  /** ORKIFY_REMOTE_DEPLOYS of the caller, if set. */
  remoteDeploys?: string;
  /** ORKIFY_ALLOW_SECRET_ENV of the caller, if set. */
  allowSecretEnv?: string;
  /** ORKIFY_DEPLOY_VERIFY_KEYS of the caller, if set. */
  deployVerifyKeys?: string;
}

// Alert types

export interface AlertRuleCondition {
  metric: 'cpu' | 'heartbeat' | 'memory';
  operator: 'gt';
  threshold: number;
  duration: number; // seconds of sustained violation
}

export interface AlertRuleConfig {
  id: string;
  name: string;
  condition: AlertRuleCondition;
  is_enabled: boolean;
}

export interface McpRemoteKeyConfig {
  name: string;
  key_hash: string;
  tools: string[];
  allowed_ips: string[];
}

export interface McpRemoteConfig {
  enabled: boolean;
  keys: McpRemoteKeyConfig[];
}

export interface ProjectConfig {
  alert_rules: AlertRuleConfig[];
  mcp: McpRemoteConfig;
}

export interface TelemetryAlertEvent {
  type: 'alert:resolved' | 'alert:triggered';
  rule_id: string;
  rule_name: string;
  metric: 'cpu' | 'heartbeat' | 'memory';
  value: number;
  threshold: number;
  process_name: string;
  worker_id: number;
  hostname: string;
  timestamp: number;
}
