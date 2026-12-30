import { existsSync } from 'node:fs';
import type { IPCResponse, ProcessConfig } from '../types/index.js';
import { DAEMON_PID_FILE, IPCMessageType } from '../constants.js';
import { remoteDeploysOff } from '../deploy/remote-deploys.js';
import { DaemonClient } from './DaemonClient.js';

/**
 * Settings of the old daemon for the new one. Those of the caller win where they are
 * newer (allowed secrets) or stricter (remote deploys).
 */
export function handOverEnv(
  previous: Record<string, string>,
  own: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  const env = { ...previous };
  const { ORKIFY_REMOTE_DEPLOYS: deploys, ORKIFY_ALLOW_SECRET_ENV: allowed } = own;
  if (deploys && remoteDeploysOff(deploys)) env.ORKIFY_REMOTE_DEPLOYS = deploys;
  if (allowed !== undefined) env.ORKIFY_ALLOW_SECRET_ENV = allowed;
  return env;
}

/**
 * Wait for old daemon to exit, start a new one, and restore processes.
 * Shared by daemon-reload command and crash-recovery script.
 */
export async function restoreDaemon(
  client: DaemonClient,
  configs: ProcessConfig[],
  daemonEnv?: Record<string, string>
): Promise<IPCResponse> {
  if (daemonEnv) client.setSpawnEnv(handOverEnv(daemonEnv));

  // Wait for old daemon to fully exit
  const deadline = Date.now() + 10_000;
  while (existsSync(DAEMON_PID_FILE) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }

  // Start new daemon (auto-start on connect) and restore configs
  const response = await client.request(IPCMessageType.RESTORE_CONFIGS, configs);
  return response;
}
