import { isIP } from 'node:net';
import { z } from 'zod';
import {
  DEFAULT_LOG_MAX_AGE,
  DEFAULT_LOG_MAX_FILES,
  DEFAULT_LOG_MAX_SIZE,
  DEFAULT_MAX_RESTARTS,
  DEFAULT_MIN_UPTIME,
  DEFAULT_RELOAD_RETRIES,
  DEFAULT_RESTART_DELAY,
  DEFAULT_WORKERS,
  KILL_TIMEOUT,
  MIN_LOG_MAX_SIZE,
} from '../constants.js';

export const startOptionsSchema = z.object({
  name: z.string().optional(),
  workers: z.number().int().positive().default(DEFAULT_WORKERS),
  watch: z.boolean().default(false),
  watchPaths: z.array(z.string()).optional(),
  cwd: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  nodeArgs: z.array(z.string()).default([]),
  args: z.array(z.string()).default([]),
  killTimeout: z.number().int().positive().default(KILL_TIMEOUT),
  maxRestarts: z.number().int().nonnegative().default(DEFAULT_MAX_RESTARTS),
  minUptime: z.number().int().nonnegative().default(DEFAULT_MIN_UPTIME),
  restartDelay: z.number().int().nonnegative().default(DEFAULT_RESTART_DELAY),
  sticky: z.boolean().default(false),
  port: z.number().int().positive().optional(),
  host: z
    .string()
    .refine((host) => isIP(host) !== 0, 'host must be an IP address')
    .optional(),
  reloadRetries: z.number().int().min(0).max(3).default(DEFAULT_RELOAD_RETRIES),
  healthCheck: z.string().startsWith('/').optional(),
  logMaxSize: z.number().int().min(MIN_LOG_MAX_SIZE).default(DEFAULT_LOG_MAX_SIZE),
  logMaxFiles: z.number().int().min(0).max(10000).default(DEFAULT_LOG_MAX_FILES),
  logMaxAge: z.number().int().nonnegative().default(DEFAULT_LOG_MAX_AGE),
  restartOnMemory: z.number().int().nonnegative().optional(),
  framework: z.string().optional(),
});

export type StartOptions = z.infer<typeof startOptionsSchema>;

export const targetSchema = z.union([z.string(), z.number().int().nonnegative(), z.literal('all')]);

export type Target = z.infer<typeof targetSchema>;

export const logsOptionsSchema = z.object({
  lines: z.number().int().positive().default(100),
  follow: z.boolean().default(false),
});

export type LogsOptions = z.infer<typeof logsOptionsSchema>;

export function validateStartOptions(options: unknown): StartOptions {
  return startOptionsSchema.parse(options);
}

export function validateTarget(target: unknown): Target {
  return targetSchema.parse(target);
}

export function validateLogsOptions(options: unknown): LogsOptions {
  return logsOptionsSchema.parse(options);
}

// Used in folder names, so no dots or slashes. The dashboard sends UUIDs, `deploy
// local` and `restore` make up `local-<n>` and `restore-<n>`.
const deployIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);

/** What a deploy uses besides its `deployConfig`. Other fields are ignored. */
const deployCommandSchema = z
  .object({
    deployId: deployIdSchema,
    targetId: deployIdSchema,
    artifactId: deployIdSchema,
    version: z.number().int().positive(),
    // Empty for a local tarball
    sha256: z.union([z.literal(''), z.string().regex(/^[0-9a-f]{64}$/i)]),
    sizeBytes: z.number().int().nonnegative(),
    downloadUrl: z.union([z.literal(''), z.url({ protocol: /^https?$/ })]),
    signature: z.string().max(2048).nullish(),
  })
  .refine((command) => command.sha256 !== '' || command.downloadUrl === '', { path: ['sha256'] });

/** Why a deploy command cannot be used, or null. Names fields, never their values. */
export function deployCommandProblem(command: unknown): null | string {
  const result = deployCommandSchema.safeParse(command);
  if (result.success) return null;
  const fields = new Set(result.error.issues.map((issue) => String(issue.path[0] ?? '')));
  return fields.has('') ? 'not an object' : `invalid ${[...fields].sort().join(', ')}`;
}

/** Whether a value can be sent back to the dashboard as an ID of a deploy. */
export function isDeployId(value: unknown): value is string {
  return deployIdSchema.safeParse(value).success;
}

export const mcpStateSchema = z.object({
  transport: z.enum(['simple-http', 'advanced-http']),
  port: z.number().int().positive(),
  bind: z.string().min(1),
  cors: z.string().optional(),
});

export function validateMcpState(value: unknown): value is z.infer<typeof mcpStateSchema> {
  return mcpStateSchema.safeParse(value).success;
}
