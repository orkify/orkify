/** What the orchestrator reports and cleans up when processes come and go. */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UpPayload } from '../../src/types/index.js';
import { Orchestrator } from '../../src/daemon/Orchestrator.js';
import { allAppsReady, eventually } from './wait-for.js';

describe('Orchestrator lifecycle', () => {
  let tempDir: string;
  let orkify: Orchestrator;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'orkify-orch-life-'));
    writeFileSync(
      join(tempDir, 'app.js'),
      `require('http').createServer().listen(0);
       process.on('SIGTERM', () => setTimeout(() => process.exit(0), 200));`
    );
    writeFileSync(join(tempDir, 'finished.js'), 'process.exit(0);');
    orkify = new Orchestrator();
  });

  afterEach(async () => {
    await orkify.shutdown();
    rmSync(tempDir, { recursive: true, force: true });
  });

  const payload = (overrides?: Partial<UpPayload>): UpPayload => ({
    script: 'app.js',
    name: 'api',
    cwd: tempDir,
    ...overrides,
  });

  describe('starting over a process that has ended', () => {
    async function finished(overrides?: Partial<UpPayload>) {
      await orkify.up(payload({ script: 'finished.js', ...overrides }));
      const container = orkify.getProcessByName('api');
      await eventually(() => expect(container?.getInfo().status).toBe('stopped'));
      return container as unknown as { statsInterval: unknown; watcher: unknown };
    }

    it('ends the timer and the file watcher of the old one', async () => {
      const old = await finished({ watch: true });
      expect(old.statsInterval).not.toBeNull();
      expect(old.watcher).not.toBeNull();

      await orkify.up(payload());
      expect(old.statsInterval).toBeNull();
      expect(old.watcher).toBeNull();
      expect(orkify.list()).toEqual([expect.objectContaining({ name: 'api', status: 'online' })]);
    });

    it('still accepts only one of two processes with that name', async () => {
      await finished();
      const results = await Promise.allSettled([orkify.up(payload()), orkify.up(payload())]);
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
      expect(orkify.list()).toHaveLength(1);
    });
  });

  it('a restart does not bring back a process that is being deleted', async () => {
    await orkify.up(payload());
    await allAppsReady(orkify);
    const container = orkify.getProcessByName('api');
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const deleted = orkify.delete('api');
    expect(await orkify.restart('api')).toEqual([]);
    await deleted;

    expect(orkify.list()).toEqual([]);
    expect(container?.getInfo().status).toBe('stopped');
    vi.restoreAllMocks();
  });

  // The telemetry reporter turns these into the events that the dashboard shows
  describe('reports every start and stop once', () => {
    let events: string[];

    beforeEach(async () => {
      events = [];
      for (const event of ['process:start', 'process:stop', 'reload:start', 'reload:complete']) {
        orkify.on(event, ({ processName, processId }) => {
          expect(processId).toBeTypeOf('number');
          events.push(`${event} ${processName}`);
        });
      }
      await orkify.up(payload());
      await allAppsReady(orkify);
      expect(events.splice(0)).toEqual(['process:start api']);
    });

    it('for a restart', async () => {
      await orkify.restart('api');
      expect(events).toEqual(['process:stop api', 'process:start api']);
    });

    it('for a restart of a stopped process', async () => {
      await orkify.down('api');
      await orkify.restart('api');
      expect(events).toEqual(['process:stop api', 'process:start api']);
    });

    it('for a delete', async () => {
      await orkify.delete('api');
      expect(events).toEqual(['process:stop api']);
    });

    it('for a delete of a stopped process', async () => {
      await orkify.down('api');
      await orkify.delete('api');
      expect(events).toEqual(['process:stop api']);
    });

    it('for a reload, which is an event of its own', async () => {
      await orkify.reload('api');
      expect(events).toEqual(['reload:start api', 'reload:complete api']);
    });

    it('for a deploy that removes a process and restarts another', async () => {
      const config = {
        ...payload({ name: 'web' }),
        workerCount: 1,
        script: join(tempDir, 'app.js'),
      };
      await orkify.reconcile([config as never]);
      expect(events.splice(0)).toEqual(['process:stop api', 'process:start web']);
      await orkify.reconcile([{ ...config, killTimeout: 1234 } as never]);
      expect(events).toEqual(['process:stop web', 'process:start web']);
    });
  });
});
