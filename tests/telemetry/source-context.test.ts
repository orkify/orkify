import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Orchestrator } from '../../src/daemon/Orchestrator.js';
import type { TelemetryErrorEvent } from '../../src/types/index.js';
import { TelemetryReporter } from '../../src/telemetry/TelemetryReporter.js';

describe('ORKIFY_SOURCE_CONTEXT', () => {
  let dir: string;
  let bundled: string;
  let plain: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'orkify-source-context-'));
    bundled = join(dir, 'bundle.js');
    plain = join(dir, 'plain.js');
    writeFileSync(bundled, 'MINIFIED;\n//# sourceMappingURL=bundle.js.map');
    // Maps line 1, column 1 to line 2 of the source
    const map = {
      version: 3,
      sources: ['app.ts'],
      sourcesContent: ['ORIGINAL_BEFORE\nORIGINAL_LINE\nORIGINAL_AFTER'],
      mappings: 'AACA',
    };
    writeFileSync(`${bundled}.map`, JSON.stringify(map));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Report an error with source lines attached. Returns what is sent. */
  async function report(errorType: string, sourceContext?: unknown) {
    const orchestrator = Object.assign(new EventEmitter(), {
      getDaemonStatus: () => ({ pid: 1, uptime: 1, processCount: 0, workerCount: 0 }),
      list: () => [],
    });
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);

    const reporter = new TelemetryReporter(
      { apiKey: 'key', apiHost: 'http://127.0.0.1' },
      orchestrator as unknown as Orchestrator
    );
    reporter.start();
    orchestrator.emit('worker:error:captured', {
      processName: 'app',
      workerId: 0,
      error: {
        errorType,
        name: 'Error',
        message: 'boom',
        stack: `Error: boom\n    at handle (${bundled}:1:1)\n    at other (${plain}:7:3)`,
        topFrame: { file: bundled, line: 1, column: 1 },
        sourceContext: sourceContext ?? [
          { file: bundled, line: 1, column: 1, pre: [], target: 'MINIFIED;', post: [] },
          {
            file: plain,
            line: 7,
            column: 3,
            pre: ['PLAIN 6'],
            target: 'PLAIN 7',
            post: ['PLAIN 8'],
          },
        ],
      },
    });
    await reporter.shutdown();
    const body: string = fetchMock.mock.calls[0][1].body;
    const [error] = (JSON.parse(body) as { errors: TelemetryErrorEvent[] }).errors;
    return { body, error };
  }

  const TYPES = ['uncaughtException', 'unhandledRejection', 'browser:error'];

  describe.each(TYPES)('%s', (type) => {
    it.each([undefined, '', 'on', '1', 'true'])('source lines are sent with %j', async (value) => {
      vi.stubEnv('ORKIFY_SOURCE_CONTEXT', value);
      const { error } = await report(type);
      expect(error.sourceContext).toEqual([
        {
          ...{ file: 'app.ts', line: 2, column: 1 },
          ...{ pre: ['ORIGINAL_BEFORE'], target: 'ORIGINAL_LINE', post: ['ORIGINAL_AFTER'] },
        },
        { file: plain, line: 7, column: 3, pre: ['PLAIN 6'], target: 'PLAIN 7', post: ['PLAIN 8'] },
      ]);
    });

    it.each(['off', 'OFF', '0', 'false'])('only positions are sent with %j', async (value) => {
      const { error: before } = await report(type);
      vi.stubEnv('ORKIFY_SOURCE_CONTEXT', value);
      const { body, error } = await report(type);

      expect(body).not.toMatch(/ORIGINAL|MINIFIED|PLAIN/);
      // The empty fields are required by the server
      const noLines = { pre: [], target: '', post: [] };
      expect(error.sourceContext).toEqual([
        { file: 'app.ts', line: 2, column: 1, ...noLines },
        { file: plain, line: 7, column: 3, ...noLines },
      ]);
      expect(error).toMatchObject({
        resolved: true,
        topFrame: { file: 'app.ts', line: 2, column: 1 },
        stack: expect.stringContaining('at handle'),
        // Errors stay in the same group on the dashboard
        fingerprint: before.fingerprint,
      });
    });
  });

  it('sends nothing of a context it does not understand', async () => {
    vi.stubEnv('ORKIFY_SOURCE_CONTEXT', 'off');
    const { body, error } = await report('uncaughtException', { target: 'PLAIN' });
    expect(error.sourceContext).toBeNull();
    expect(body).not.toContain('PLAIN');
  });
});
