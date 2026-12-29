import type { AddressInfo } from 'node:net';
import { realpathSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TelemetryErrorEvent } from '../../src/types/index.js';
import { IsolatedHome } from './isolated-home.js';
import { IS_WINDOWS } from './setup.js';
import { eventually } from './test-utils.js';

/** Keeps reporting an error of the server and one that came from a browser. */
const APP = `
const sourceContext = [{ file: 'page.js', line: 9, column: 4, pre: ['MARKER'], target: 'MARKER', post: ['MARKER'] }];
setInterval(() => {
  Promise.reject(new Error('server')); // MARKER
  process.send({ __orkify: true, type: 'error', data: {
    errorType: 'browser:error', name: 'Error', message: 'browser', stack: '', sourceContext,
    topFrame: { file: 'page.js', line: 9, column: 4 }, timestamp: Date.now(),
  } });
}, 1000);
`;

describe.skipIf(IS_WINDOWS)('ORKIFY_SOURCE_CONTEXT=off', () => {
  const home = IS_WINDOWS ? (null as never) : new IsolatedHome();
  let bodies: string[] = [];
  let dashboard: Server;

  beforeAll(async () => {
    dashboard = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        if (req.url?.endsWith('/ingest/telemetry')) bodies.push(body);
        res.setHeader('Content-Type', 'application/json').end('{"ok":true}');
      });
    });
    await new Promise<void>((resolve) => dashboard.listen(0, '127.0.0.1', resolve));
  });

  afterAll(() => {
    home.remove();
    dashboard.closeAllConnections();
    dashboard.close();
  });

  async function expectPositionsOnly() {
    const errors = await eventually(() => {
      const all = bodies.flatMap((body) => JSON.parse(body).errors as TelemetryErrorEvent[]);
      for (const message of ['server', 'browser']) {
        expect(all.map((e) => e.message)).toContain(message);
      }
      return all;
    }, 60_000);
    const noLines = { pre: [], target: '', post: [] };
    const find = (message: string) => errors.find((e) => e.message === message);
    expect(find('server')?.sourceContext).toEqual([
      { file: join(realpathSync(home.path), 'app.cjs'), line: 4, column: 18, ...noLines },
    ]);
    expect(find('browser')?.sourceContext).toEqual([
      { file: 'page.js', line: 9, column: 4, ...noLines },
    ]);
    expect(bodies.join()).not.toContain('MARKER');
  }

  it('applies to cluster workers, a running daemon and after daemon-reload', async () => {
    const script = join(home.path, 'app.cjs');
    writeFileSync(script, APP);
    const { port } = dashboard.address() as AddressInfo;
    home.run(['up', script, '-n', 'app', '-w', '2']);
    // The daemon is running already and gets the settings with this command
    home.run(['list'], {
      ORKIFY_API_KEY: 'orkify_test',
      ORKIFY_API_HOST: `http://127.0.0.1:${port}`,
      ORKIFY_SOURCE_CONTEXT: 'off',
    });
    await expectPositionsOnly();

    home.run(['daemon-reload']);
    bodies = [];
    await expectPositionsOnly();
  }, 180_000);
});
