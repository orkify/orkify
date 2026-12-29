import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { IsolatedHome } from './isolated-home.js';
import { EXAMPLES, IS_WINDOWS } from './setup.js';
import {
  eventually,
  orkify,
  waitForDaemonReady,
  waitForPidDead,
  waitForProcessOnline,
} from './test-utils.js';

describe('daemon-crash-recovery', () => {
  const APP_NAME = 'test-crash-recover';
  const DAEMON_PID_FILE = join(homedir(), '.orkify', 'daemon.pid');

  afterAll(() => {
    // Clean up — kill any remaining daemon/processes
    try {
      orkify('down all');
    } catch {
      /* cleanup */
    }
    try {
      orkify('delete all');
    } catch {
      /* cleanup */
    }
    try {
      orkify('kill');
    } catch {
      /* cleanup */
    }
  });

  it.skipIf(IS_WINDOWS)(
    'recovers processes after daemon crash (SIGUSR2)',
    async () => {
      // Start a process
      orkify(`up ${join(EXAMPLES, 'basic', 'app.js')} -n ${APP_NAME}`);
      await waitForProcessOnline(APP_NAME);

      // Read daemon PID
      const daemonPid = parseInt(readFileSync(DAEMON_PID_FILE, 'utf-8').trim(), 10);
      expect(daemonPid).toBeGreaterThan(0);

      // Send SIGUSR2 to trigger an uncaught exception in the daemon
      // (the daemon registers a SIGUSR2 handler that throws for crash testing)
      process.kill(daemonPid, 'SIGUSR2');

      // Wait for the old daemon process to actually die (PID-based, not socket-based,
      // because the recovery daemon recreates the socket almost immediately)
      await waitForPidDead(daemonPid, 10000);

      // Wait for the recovery daemon to come up
      await waitForDaemonReady(15000);

      // Verify process is back online
      await waitForProcessOnline(APP_NAME, 20000);

      const list = orkify('list');
      expect(list).toContain(APP_NAME);
      expect(list).toContain('online');

      // Kill daemon so next test gets a fresh one without ORKIFY_CRASH_RECOVERY set.
      // Read the recovery daemon's PID and wait for it to actually die.
      const recoveryPid = parseInt(readFileSync(DAEMON_PID_FILE, 'utf-8').trim(), 10);
      orkify('kill');
      await waitForPidDead(recoveryPid, 10000);
    },
    60000
  );

  it('recovers processes after daemon crash (IPC)', async () => {
    // Start a process
    orkify(`up ${join(EXAMPLES, 'basic', 'app.js')} -n ${APP_NAME}`);
    await waitForProcessOnline(APP_NAME);

    // Read daemon PID before crash
    const daemonPid = parseInt(readFileSync(DAEMON_PID_FILE, 'utf-8').trim(), 10);

    // Send CRASH_TEST IPC message to trigger an uncaught exception in the daemon.
    // The handler throws via setTimeout, which exercises the
    // crashRecovery → gracefulShutdown → exit path on all platforms.
    orkify('_crash-test');

    // Wait for old daemon to die
    await waitForPidDead(daemonPid, 10000);

    // Wait for the recovery daemon to come up
    await waitForDaemonReady(15000);

    // Verify process is back online (Windows daemon recovery is slower)
    await waitForProcessOnline(APP_NAME, 30000);

    const list = orkify('list');
    expect(list).toContain(APP_NAME);
    expect(list).toContain('online');
  }, 60000);
});

describe.skipIf(IS_WINDOWS)('state passed on by crash recovery', () => {
  const CLEAN = 'clean';
  const WITH_SECRET = 'with-secret';
  let home: IsolatedHome;
  let script: string;

  beforeEach(() => {
    home = new IsolatedHome();
    script = join(home.path, 'app.mjs');
    writeFileSync(
      script,
      `import { writeFileSync } from 'node:fs';
       const { ORKIFY_PROCESS_NAME: name } = process.env;
       writeFileSync(name + '.json', JSON.stringify({ pid: process.pid, env: process.env }));
       setInterval(() => {}, 1000);`
    );
  });

  afterEach(() => home.remove());

  /** What an app wrote when it started, once that is a different process than before. */
  function appStarted(name: string, previousPid?: number) {
    return eventually(() => {
      const app = JSON.parse(home.read(`../${name}.json`));
      expect(app.pid).not.toBe(previousPid);
      return app as { pid: number; env: Record<string, string> };
    }, 30_000);
  }

  async function startApps() {
    // The first command also starts the daemon, whose environment every app inherits
    home.run(['up', script, '-n', CLEAN, '--cwd', home.path]);
    home.run(['up', script, '-n', WITH_SECRET, '--cwd', home.path], { MY_SECRET: 'secret-value' });
    return { clean: await appStarted(CLEAN), secret: await appStarted(WITH_SECRET) };
  }

  it('restores every app with its own environment only', async () => {
    const before = await startApps();
    expect(JSON.stringify(before.clean.env)).not.toContain('secret-value');

    process.kill(home.daemonPid(), 'SIGUSR2');

    const secret = await appStarted(WITH_SECRET, before.secret.pid);
    expect(secret.env.MY_SECRET).toBe('secret-value');
    const clean = await appStarted(CLEAN, before.clean.pid);
    expect(JSON.stringify(clean.env)).not.toContain('secret-value');
    expect(Object.keys(clean.env)).not.toContain('ORKIFY_CRASH_RECOVERY');
  }, 60_000);

  it('restores apps whose environment is larger than an environment variable can be', async () => {
    const large = 'x'.repeat(120_000);
    const names = ['one', 'two', 'three', 'four', 'five'];
    for (const name of names) {
      home.run(['up', script, '-n', name, '--cwd', home.path], { LARGE_A: large, LARGE_B: large });
    }
    const before = await Promise.all(names.map((name) => appStarted(name)));

    process.kill(home.daemonPid(), 'SIGUSR2');

    const after = await Promise.all(names.map((name, i) => appStarted(name, before[i].pid)));
    for (const { env } of after) expect(env.LARGE_B).toBe(large);
  }, 90_000);

  it('accepts the state from a daemon of version 1.2.3 or older', async () => {
    const config = {
      ...{ name: CLEAN, script, cwd: home.path, workerCount: 1, execMode: 'fork', watch: false },
      ...{ env: { MY_SECRET: 'secret-value' }, nodeArgs: [], args: [], killTimeout: 5000 },
      ...{ maxRestarts: 1, minUptime: 1000, restartDelay: 100, sticky: false },
      ...{ logMaxSize: 1e6, logMaxFiles: 1, logMaxAge: 0 },
    };
    const payload = JSON.stringify({ env: {}, configs: [config] });
    execFileSync(process.execPath, [join(process.cwd(), 'dist', 'cli', 'crash-recovery.js')], {
      env: home.env({ ORKIFY_CRASH_RECOVERY: payload }),
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
    });

    const app = await appStarted(CLEAN);
    expect(app.env.MY_SECRET).toBe('secret-value');
    expect(Object.keys(app.env)).not.toContain('ORKIFY_CRASH_RECOVERY');
  }, 60_000);
});
