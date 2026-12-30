import type { AddressInfo } from 'node:net';
import { writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { TelemetryPayload } from '../../src/types/index.js';
import { freePort, IsolatedHome } from './isolated-home.js';
import { IS_WINDOWS } from './setup.js';
import { eventually } from './test-utils.js';

/** Checks numbers as the dashboard does: some of them make it fail, others it rejects. */
function statusFor(payload: TelemetryPayload): number {
  for (const error of payload.errors) {
    if (error.message === 'never accepted') return 500;
    if (Math.abs(error.timestamp) > 8.64e15) return 500; // no valid date
    if (error.topFrame && !Number.isSafeInteger(error.topFrame.line)) return 400;
  }
  return 200;
}

describe.skipIf(IS_WINDOWS)('reports from a public error route', () => {
  const home = IS_WINDOWS ? (null as never) : new IsolatedHome();
  const accepted: TelemetryPayload[] = [];
  let commandPolls = 0;
  let dashboard: Server;
  let app: string;

  const errors = () => accepted.flatMap((p) => p.errors);

  beforeAll(async () => {
    dashboard = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url?.startsWith('/api/v1/deploy/commands')) {
          commandPolls++;
          res.end(JSON.stringify({ commands: [] }));
          return;
        }
        const payload = JSON.parse(body) as TelemetryPayload;
        res.statusCode = statusFor(payload);
        if (res.statusCode === 200) accepted.push(payload);
        res.end(JSON.stringify({ ok: true, has_commands: true }));
      });
    });
    await new Promise<void>((done) => dashboard.listen(0, '127.0.0.1', done));

    const port = await freePort();
    app = `http://127.0.0.1:${port}`;
    const handler = pathToFileURL(resolve('packages/next/dist/error-handler.js')).href;
    const script = join(home.path, 'app.mjs');
    writeFileSync(
      script,
      `import { createServer } from 'node:http';
       import { POST } from ${JSON.stringify(handler)};
       createServer((req, res) => {
         if (req.url === '/crash') process.exit(3);
         // An app can also send errors to the daemon itself
         if (req.url === '/direct') {
           const data = { errorType: 'uncaughtException', name: 'Error', message: 'never accepted' };
           process.send({ __orkify: true, type: 'error', data });
           return res.end();
         }
         const chunks = [];
         req.on('data', (chunk) => chunks.push(chunk));
         req.on('end', async () => {
           const { method, headers } = req;
           const body = method === 'POST' ? Buffer.concat(chunks) : undefined;
           const answer = await POST(new Request('${app}' + req.url, { method, headers, body }));
           res.statusCode = answer.status;
           res.end();
         });
       }).listen(${port}, '127.0.0.1');`
    );
    home.run(['up', script, '-n', 'app', '--cwd', home.path], {
      ORKIFY_API_KEY: 'orkify_test',
      ORKIFY_API_HOST: `http://127.0.0.1:${(dashboard.address() as AddressInfo).port}`,
    });
    await eventually(() => fetch(`${app}/direct-check`, { method: 'POST' }));
  });

  afterAll(() => {
    home.remove();
    dashboard.closeAllConnections();
    dashboard.close();
  });

  async function report(message: string, fields: object): Promise<void> {
    const response = await fetch(`${app}/errors`, {
      method: 'POST',
      headers: { origin: app, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Error',
        message,
        stack: '',
        errorType: 'browser:error',
        url: `${app}/`,
        userAgent: 'test',
        timestamp: Date.now(),
        ...fields,
      }),
    });
    expect(response.status).toBe(200);
  }

  // Telemetry is sent every 10 seconds
  it('arrive with values the dashboard can read', { timeout: 60_000 }, async () => {
    const stack = `Error: m\n    at f (${app}/x.js:999999999999999999999:1)`;
    await report('time', { timestamp: 9e15 });
    await report('position', { stack });
    await eventually(() => {
      const messages = errors().map((e) => e.message);
      expect(messages).toEqual(expect.arrayContaining(['time', 'position']));
    }, 40_000);
    expect(errors().every((e) => Math.abs(e.timestamp - Date.now()) < 60_000)).toBe(true);
    // The daemon asks for commands after the answer to the telemetry, so a moment later
    await eventually(() => expect(commandPolls).toBeGreaterThan(0), 15_000);
  });

  it(
    'that fail anyway hold up neither crash events nor commands',
    { timeout: 120_000 },
    async () => {
      const pollsBefore = commandPolls;
      await fetch(`${app}/direct`);
      await fetch(`${app}/crash`).catch(() => {});
      await eventually(() => {
        const crash = accepted.flatMap((p) => p.events).find((e) => e.type === 'worker:crash');
        expect(crash?.exitCode).toBe(3);
        expect(commandPolls).toBeGreaterThan(pollsBefore);
      }, 60_000);
      expect(errors().some((e) => e.message === 'never accepted')).toBe(false);
    }
  );
});
