import { describe, expect, it, vi } from 'vitest';
import type { DaemonClient } from '../../src/ipc/DaemonClient.js';
import type { ProcessConfig } from '../../src/types/index.js';
import {
  CACHE_FLUSH_TIMEOUT,
  CLUSTER_STOP_MARGIN,
  KILL_TIMEOUT,
  TELEMETRY_FLUSH_TIMEOUT,
} from '../../src/constants.js';
import { maxShutdownTime } from '../../src/ipc/shutdown-time.js';
import { stopDaemon } from '../../src/ipc/stopDaemon.js';

const slow = { killTimeout: 60_000 } as ProcessConfig;

function createClient(response: { data?: unknown; error?: string; success: boolean }) {
  return {
    request: vi.fn().mockResolvedValue(response),
    waitForClose: vi.fn().mockResolvedValue(undefined),
  };
}

describe('maxShutdownTime', () => {
  it('covers telemetry, the cache flush and the slowest process', () => {
    const steps = TELEMETRY_FLUSH_TIMEOUT + CACHE_FLUSH_TIMEOUT + CLUSTER_STOP_MARGIN;
    expect(maxShutdownTime([])).toBeGreaterThan(steps + KILL_TIMEOUT);
    expect(maxShutdownTime([{ killTimeout: 1 }, slow])).toBeGreaterThan(steps + 60_000);
  });
});

describe('stopDaemon', () => {
  it('waits longer than the daemon itself allows its shutdown to take', async () => {
    const client = createClient({ success: true, data: { processes: [slow] } });

    const state = await stopDaemon(client as unknown as DaemonClient);

    expect(state.processes).toEqual([slow]);
    expect(client.waitForClose.mock.calls[0][0]).toBeGreaterThan(maxShutdownTime([slow]));
  });

  it('fails when the daemon refuses', async () => {
    const client = createClient({ success: false, error: 'nope' });
    await expect(stopDaemon(client as unknown as DaemonClient)).rejects.toThrow('nope');
    expect(client.waitForClose).not.toHaveBeenCalled();
  });
});
