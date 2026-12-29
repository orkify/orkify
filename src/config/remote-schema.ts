import { z } from 'zod';
import type { ProjectConfig } from '../types/index.js';

/**
 * What the dashboard sends back for a telemetry request. Every field is optional,
 * and unknown fields are ignored: agent and dashboard are updated independently.
 */
const ingestResponseSchema = z.object({
  has_commands: z.unknown().optional(),
  config: z.unknown().optional(),
  config_hash: z.unknown().optional(),
  subscription_inactive: z.unknown().optional(),
});

const alertRuleSchema = z.object({
  id: z.string(),
  name: z.string(),
  condition: z.object({
    metric: z.enum(['cpu', 'heartbeat', 'memory']),
    operator: z.literal('gt').default('gt'),
    threshold: z.number(),
    duration: z.number(),
  }),
  is_enabled: z.boolean(),
});

const mcpKeySchema = z.object({
  name: z.string(),
  key_hash: z.string(),
  tools: z.array(z.string()),
  // Required: without it a key would be valid from every address
  allowed_ips: z.array(z.string()),
});

const projectConfigSchema = z.object({
  alert_rules: z.array(z.unknown()).default([]),
  mcp: z
    .object({
      enabled: z.boolean().default(false),
      keys: z.array(z.unknown()).default([]),
    })
    .default({ enabled: false, keys: [] }),
});

export interface IngestResponse {
  hasCommands: boolean;
  subscriptionInactive: boolean;
  /** Present if the dashboard sent a new config that can be used. */
  update?: { config: ProjectConfig; hash: string };
  /** What had to be ignored, for the log. */
  problems: string[];
}

export function parseIngestResponse(body: unknown): IngestResponse | null {
  const parsed = ingestResponseSchema.safeParse(body);
  if (!parsed.success) return null;

  const { config, config_hash: hash, has_commands, subscription_inactive } = parsed.data;
  const response: IngestResponse = {
    hasCommands: !!has_commands,
    subscriptionInactive: !!subscription_inactive,
    problems: [],
  };
  if (!config || !hash) return response;

  const parsedConfig = projectConfigSchema.safeParse(config);
  if (!parsedConfig.success || typeof hash !== 'string') {
    response.problems.push('project config');
    return response;
  }

  const { alert_rules, mcp } = parsedConfig.data;
  response.update = {
    hash,
    config: {
      alert_rules: validItems(alertRuleSchema, alert_rules, 'alert rule', response.problems),
      mcp: {
        enabled: mcp.enabled,
        keys: validItems(mcpKeySchema, mcp.keys, 'MCP key', response.problems),
      },
    },
  };
  return response;
}

/** One entry this version does not understand must not disable all the others. */
function validItems<T>(
  schema: z.ZodType<T>,
  items: unknown[],
  label: string,
  problems: string[]
): T[] {
  const valid: T[] = [];
  for (const item of items) {
    const parsed = schema.safeParse(item);
    if (parsed.success) valid.push(parsed.data);
  }
  const skipped = items.length - valid.length;
  if (skipped > 0) problems.push(`${skipped} ${label}(s)`);
  return valid;
}
