import type { McpStartPayload, ProcessConfig } from '../types/index.js';
import type { DaemonClient } from './DaemonClient.js';
import { IPCMessageType } from '../constants.js';
import { waitForPidDead } from '../pid-file.js';
import { maxShutdownTime } from './shutdown-time.js';

/** State the daemon hands over when it is told to stop. */
export interface DaemonState {
  env?: Record<string, string>;
  mcpOptions?: McpStartPayload;
  pid?: number;
  processes?: ProcessConfig[];
}

/** Stop the daemon and wait until it is gone. Returns its state for a later restore. */
export async function stopDaemon(client: DaemonClient, force = false): Promise<DaemonState> {
  const response = await client.request(IPCMessageType.KILL_DAEMON, { force });
  if (!response.success) throw new Error(`Failed to kill daemon: ${response.error}`);
  const state = (response.data ?? {}) as DaemonState;

  // The daemon closes the connection at the end of the shutdown, after removing
  // its PID file. Without this wait, callers like systemd could start a new
  // daemon while the old one is still shutting down.
  await client.waitForClose(maxShutdownTime(state.processes ?? []) + 5000);
  // The connection closes shortly before the process exits. A daemon from
  // before 1.2.1 does not send its PID.
  if (state.pid) await waitForPidDead(state.pid, 5000);
  return state;
}
