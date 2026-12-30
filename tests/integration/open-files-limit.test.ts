import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { freePort, IsolatedHome } from './isolated-home.js';
import { BIN, IS_WINDOWS } from './setup.js';
import { eventually } from './test-utils.js';

const LIMIT = 256;

describe.skipIf(IS_WINDOWS)('a daemon with a low limit for open files', () => {
  const home = IS_WINDOWS ? (null as never) : new IsolatedHome();
  const sockets: Socket[] = [];

  afterAll(() => {
    for (const socket of sockets) socket.destroy();
    home.remove();
  });

  async function connectMany(port: number, count: number): Promise<void> {
    for (let i = 0; i < count; i++) {
      const socket = connect(port, '127.0.0.1');
      socket.on('error', () => {});
      sockets.push(socket);
      await new Promise((resolve) => socket.once('connect', resolve).once('close', resolve));
    }
  }

  it('survives many connections to the MCP server', { timeout: 60_000 }, async () => {
    const script = join(home.path, 'app.mjs');
    writeFileSync(script, 'setInterval(() => {}, 1000);');
    const run = (...args: string[]) =>
      execFileSync(
        'sh',
        ['-c', `ulimit -n ${LIMIT}; exec "$@"`, 'sh', process.execPath, BIN, ...args],
        {
          encoding: 'utf-8',
          env: home.env(),
        }
      );
    run('up', script, '-n', 'app', '--cwd', home.path);
    const pid = home.daemonPid();
    const port = await freePort();
    run('mcp', '--simple-http', '--port', `${port}`);

    await connectMany(port, LIMIT + 50);
    // The daemon looks at its processes every second
    await new Promise((resolve) => setTimeout(resolve, 4000));

    expect(home.read('daemon.log')).not.toMatch(/Uncaught/);
    expect(home.daemonPid()).toBe(pid);
    await eventually(() => expect(home.run(['list'])).toContain('online'));
  });

  it('reports the missing file descriptor instead of throwing', async () => {
    // Uses up all file descriptors, then asks for the CPU and memory of a process
    const code = `
      import { closeSync, openSync } from 'node:fs';
      import { getProcessStats } from ${JSON.stringify(new URL('../../dist/daemon/process-stats.js', import.meta.url).href)};
      await getProcessStats(process.pid);
      const files = [];
      try { for (;;) files.push(openSync('/dev/null')); } catch {}
      await getProcessStats(process.pid).then(() => 'ok', () => 'error');
      await new Promise((resolve) => setTimeout(resolve, 200));
      files.forEach((file) => closeSync(file));
      process.stdout.write('still running');`;
    const node = [process.execPath, '--input-type=module', '-e', code];
    const output = execFileSync('sh', ['-c', `ulimit -n 64; exec "$@"`, 'sh', ...node], {
      encoding: 'utf-8',
    });
    expect(output).toBe('still running');
  });
});
