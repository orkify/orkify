import { expect, vi } from 'vitest';
import type { ManagedProcess } from '../../src/daemon/ManagedProcess.js';
import type { Orchestrator } from '../../src/daemon/Orchestrator.js';

const OPTIONS = { timeout: 10_000, interval: 20 };

/** Poll until `check` stops throwing. */
export const eventually = <T>(check: () => Promise<T> | T): Promise<T> =>
  vi.waitFor(check, OPTIONS);

/** Wait until a fork-mode app listens or sent 'ready'; `online` only means it was spawned. */
export async function appReady(container: ManagedProcess | undefined): Promise<void> {
  await eventually(() => {
    expect((container as unknown as { forkReady: boolean }).forkReady).toBe(true);
  });
}

export async function allAppsReady(orchestrator: Orchestrator): Promise<void> {
  for (const { name } of orchestrator.list()) await appReady(orchestrator.getProcessByName(name));
}
