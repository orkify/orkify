import type { AddressInfo } from 'node:net';
import { writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IsolatedHome } from './isolated-home.js';
import { IS_WINDOWS } from './setup.js';
import { eventually } from './test-utils.js';

const rule = {
  id: 'r',
  name: 'CPU',
  condition: { metric: 'cpu', operator: 'gt', threshold: 99, duration: 5 },
  is_enabled: true,
};

/** Sent one after the other, the last one from then on. */
const RESPONSES: unknown[] = [
  { ok: true, config_hash: 'no-mcp', config: { alert_rules: [rule] } },
  {
    ok: true,
    config_hash: 'broken-items',
    config: { alert_rules: [{}, null], mcp: { keys: [1] } },
  },
  { ok: true, config_hash: 'broken', config: { alert_rules: 5, mcp: 'x' } },
  null,
  { ok: true, has_commands: true },
  { ok: true },
];

describe.skipIf(IS_WINDOWS)('unusual dashboard responses', () => {
  const home = IS_WINDOWS ? (null as never) : new IsolatedHome();
  const hashes: unknown[] = [];
  const commandPolls: string[] = [];
  let dashboard: Server;
  let host: string;

  beforeAll(async () => {
    dashboard = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      req.on('end', () => {
        res.setHeader('Content-Type', 'application/json');
        if (req.url?.startsWith('/api/v1/deploy/commands')) {
          commandPolls.push(req.url);
          res.end(JSON.stringify({ commands: [null] }));
          return;
        }
        const response = RESPONSES[Math.min(hashes.length, RESPONSES.length - 1)];
        hashes.push(JSON.parse(body).configHash);
        res.end(JSON.stringify(response));
      });
    });
    await new Promise<void>((resolve) => dashboard.listen(0, '127.0.0.1', resolve));
    host = `http://127.0.0.1:${(dashboard.address() as AddressInfo).port}`;
  });

  afterAll(() => {
    home.remove();
    dashboard.closeAllConnections();
    dashboard.close();
  });

  // Telemetry is sent every 10 seconds
  it('daemon and apps keep running', { timeout: 120_000 }, async () => {
    const script = join(home.path, 'app.mjs');
    writeFileSync(
      script,
      `import { writeFileSync } from 'node:fs';
       writeFileSync('app.pid', String(process.pid), { flag: 'a' });
       setInterval(() => {}, 1000);`
    );
    home.run(['up', script, '-n', 'app', '--cwd', home.path], {
      ORKIFY_API_KEY: 'orkify_test',
      ORKIFY_API_HOST: host,
    });
    const daemonPid = home.daemonPid();
    const appPid = await eventually(() => {
      const pid = home.read('../app.pid');
      expect(pid).not.toBe('');
      return pid;
    });

    await eventually(() => expect(hashes.length).toBeGreaterThan(RESPONSES.length), 100_000);

    expect(home.daemonPid()).toBe(daemonPid);
    // A second start would have added a second PID
    expect(home.read('../app.pid')).toBe(appPid);
    expect(() => process.kill(Number(appPid), 0)).not.toThrow();

    // The hash tells which configs were applied
    expect(hashes.slice(0, 7)).toEqual([
      null,
      'no-mcp',
      'broken-items',
      'broken-items',
      'broken-items',
      'broken-items',
      'broken-items',
    ]);
    expect(commandPolls).toHaveLength(1);

    const warnings = home
      .read('daemon.log')
      .split('\n')
      .filter((line) => line.includes('does not understand'));
    expect(warnings).toHaveLength(1);
    expect(home.read('daemon.log')).not.toMatch(/Unhandled|Uncaught/);
  });
});
