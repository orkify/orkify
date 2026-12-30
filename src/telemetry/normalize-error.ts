import { z } from 'zod';
import type { TelemetryErrorEvent } from '../types/index.js';
import { truncate } from '../truncate.js';

/** Reports arrive right after the error. A larger difference is a wrong clock or a made-up time. */
const MAX_CLOCK_DIFFERENCE = 60 * 60 * 1000;
/** Largest line or column of a frame. No source file comes near it. */
const MAX_POSITION = 10_000_000;
const MAX_PATH = 4096;
const MAX_CONTEXT_LINES = 20;
const MAX_LOAD_AVERAGES = 16;
const MAX_RESOURCES = 1000;

export type NormalizedError = Pick<
  TelemetryErrorEvent,
  | 'diagnostics'
  | 'errorType'
  | 'message'
  | 'name'
  | 'nodeVersion'
  | 'pid'
  | 'sourceContext'
  | 'stack'
  | 'timestamp'
  | 'topFrame'
  | 'url'
  | 'userAgent'
>;

const errorTypeSchema = z.enum([
  'browser:error',
  'browser:unhandledRejection',
  'uncaughtException',
  'unhandledRejection',
]);

const text = (max: number) => z.string().transform((value) => truncate(value, max));
const lines = z
  .array(z.unknown())
  .catch([])
  .transform((values) => values.filter((v) => typeof v === 'string').slice(0, MAX_CONTEXT_LINES));

const position = z.number().int().min(0).max(MAX_POSITION);
const frameSchema = z.object({ file: text(MAX_PATH), line: position, column: position });
const contextFrameSchema = frameSchema.extend({
  pre: lines,
  target: z.string().catch(''),
  post: lines,
});

const diagnosticsSchema = z.object({
  memoryUsage: z.object({
    rss: z.number(),
    heapTotal: z.number(),
    heapUsed: z.number(),
    external: z.number(),
    arrayBuffers: z.number(),
  }),
  processUptime: z.number(),
  heapStatistics: z.object({
    totalHeapSize: z.number(),
    usedHeapSize: z.number(),
    heapSizeLimit: z.number(),
    totalAvailableSize: z.number(),
    totalPhysicalSize: z.number(),
  }),
  osFreeMemory: z.number(),
  osLoadAvg: z.array(z.number()).max(MAX_LOAD_AVERAGES),
  activeResources: z
    .array(text(100))
    .catch([])
    .transform((names) => names.slice(0, MAX_RESOURCES)),
});

/** The value in the form of the schema, or null. */
function parse<T>(schema: z.ZodType<T>, value: unknown): null | T {
  const result = schema.safeParse(value);
  return result.success ? result.data : null;
}

function normalizeTime(value: unknown, now: number): number {
  if (typeof value !== 'number' || !(Math.abs(value - now) <= MAX_CLOCK_DIFFERENCE)) return now;
  return Math.trunc(value);
}

/**
 * Bring an error report into the form the server accepts. Its fields come from the
 * app, or from a browser in between, and the server rejects a whole batch for one
 * value it does not understand. Null if it is no error report at all.
 */
export function normalizeError(
  error: Record<string, unknown>,
  now = Date.now()
): NormalizedError | null {
  const errorType = parse(errorTypeSchema, error.errorType);
  if (!errorType) return null;

  const context = Array.isArray(error.sourceContext)
    ? error.sourceContext.flatMap((frame) => parse(contextFrameSchema, frame) ?? [])
    : [];

  return {
    errorType,
    timestamp: normalizeTime(error.timestamp, now),
    name: parse(text(256), error.name) || 'Error',
    message: parse(text(16 * 1024), error.message) ?? '',
    stack: parse(text(64 * 1024), error.stack) ?? '',
    sourceContext: context.length > 0 ? context : null,
    topFrame: parse(frameSchema, error.topFrame),
    diagnostics: parse(diagnosticsSchema, error.diagnostics),
    nodeVersion: parse(text(64), error.nodeVersion) ?? '',
    pid: parse(z.number().int(), error.pid) ?? 0,
    url: parse(text(2048), error.url) || undefined,
    userAgent: parse(text(512), error.userAgent) || undefined,
  };
}
