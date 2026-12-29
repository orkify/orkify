import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { AGENT_NAME_FILE, ORKIFY_HOME, TELEMETRY_MAX_AGENT_NAME_LENGTH } from './constants.js';
import { mkdirPrivate, PRIVATE_FILE_MODE } from './private-files.js';
import { truncate } from './truncate.js';

let cached: string | undefined;

/** Shorten here, not at the telemetry call site, so every API call uses the same name. */
function limitLength(name: string): string {
  if (name.length <= TELEMETRY_MAX_AGENT_NAME_LENGTH) return name;
  console.warn(
    `Agent name is longer than ${TELEMETRY_MAX_AGENT_NAME_LENGTH} characters — using a shortened name.`
  );
  return truncate(name, TELEMETRY_MAX_AGENT_NAME_LENGTH);
}

export function getAgentName(): string {
  if (cached) return cached;

  // 1. Env var override (containers)
  const envName = process.env.ORKIFY_AGENT_NAME;
  if (envName) {
    cached = limitLength(envName);
    return cached;
  }

  // 2. Read persisted file
  try {
    const name = readFileSync(AGENT_NAME_FILE, 'utf8').trim();
    if (name) {
      cached = limitLength(name);
      return cached;
    }
  } catch {
    // File doesn't exist yet — generate below
  }

  // 3. Generate: hostname-6hex
  const name = `${hostname()}-${randomBytes(3).toString('hex')}`;
  try {
    mkdirPrivate(ORKIFY_HOME);
    writeFileSync(AGENT_NAME_FILE, name + '\n', { encoding: 'utf8', mode: PRIVATE_FILE_MODE });
  } catch {
    // Best-effort persist — don't crash if write fails
  }
  cached = name;
  return cached;
}

/** Reset cached value — for testing only */
export function _resetAgentNameCache(): void {
  cached = undefined;
}
