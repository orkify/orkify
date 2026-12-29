import { spawn as spawnChild } from 'node:child_process';
import { openSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { finished } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { DAEMON_LOG_FILE, STABLE_UPTIME } from '../constants.js';
import { PRIVATE_FILE_MODE } from '../private-files.js';
import { startDaemon } from './startDaemon.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Set when this daemon was started by crash recovery. Removed from the environment
// right away, because the apps inherit it.
let startedByRecovery = !!process.env.ORKIFY_CRASH_RECOVERY;
delete process.env.ORKIFY_CRASH_RECOVERY;

const ctx = await startDaemon({ foreground: false });
const { orchestrator, gracefulShutdown, cleanup } = ctx;

/**
 * Spawn a detached crash-recovery process that will start a new daemon
 * and restore all running process configs. Only runs once — if this daemon
 * was itself started by crash recovery, we skip to prevent infinite crash loops.
 * Resolves when the recovery process has received the state to restore.
 */
async function crashRecovery(): Promise<void> {
  if (startedByRecovery) {
    console.error('Skipping crash recovery — this daemon was started by crash recovery');
    return;
  }

  try {
    const configs = orchestrator.getRunningConfigs();
    const mcpOptions = ctx.getMcpOptions();
    if (configs.length === 0 && !mcpOptions) {
      console.error('Crash recovery: no running processes to restore');
      return;
    }

    const env: Record<string, string> = {};
    if (process.env.ORKIFY_API_KEY) env.ORKIFY_API_KEY = process.env.ORKIFY_API_KEY;
    if (process.env.ORKIFY_API_HOST) env.ORKIFY_API_HOST = process.env.ORKIFY_API_HOST;

    const payload = JSON.stringify({
      env,
      configs,
      mcpOptions: mcpOptions ?? undefined,
      daemonPid: process.pid,
    });
    const recoveryScript = join(__dirname, '..', 'cli', 'crash-recovery.js');

    // Remove PID file and socket now so the recovery script doesn't have to
    // wait for gracefulShutdown() — which may hang in a crashing process.
    cleanup();
    ctx.markSkipServerStop();

    const logFd = openSync(DAEMON_LOG_FILE, 'a', PRIVATE_FILE_MODE);

    const child = spawnChild(process.execPath, [recoveryScript], {
      detached: true,
      stdio: ['pipe', logFd, logFd],
      env: { ...process.env, ORKIFY_CRASH_RECOVERY: '1' },
    });
    child.unref();
    child.on('error', (err) => {
      console.error('Crash recovery: recovery process failed to start:', err.message);
    });

    console.error(`Crash recovery: spawned recovery process (PID: ${child.pid})`);

    // The payload contains the environment of every app. Unlike environment
    // variables, stdin is not passed on to the processes started from there, and
    // unlike a file it also works when the disk is full.
    if (child.stdin) await finished(child.stdin.end(payload));
  } catch (err) {
    console.error(
      'Crash recovery: failed to hand over to the recovery process:',
      (err as Error).message
    );
  }
}

// SIGUSR2 handler for crash testing (Unix only) — triggers an uncaught exception
// which exercises the crashRecovery → gracefulShutdown → exit path.
if (process.platform !== 'win32') {
  process.on('SIGUSR2', () => {
    throw new Error('SIGUSR2 crash trigger');
  });
}

process.on('SIGTERM', async () => {
  await gracefulShutdown();
  process.exit(0);
});

process.on('SIGINT', async () => {
  await gracefulShutdown();
  process.exit(0);
});

process.on('uncaughtException', async (err) => {
  console.error('Uncaught exception:', err);
  const handover = crashRecovery();
  await gracefulShutdown();
  await handover;
  process.exit(1);
});

process.on('unhandledRejection', async (reason) => {
  console.error('Unhandled rejection:', reason);
  const handover = crashRecovery();
  await gracefulShutdown();
  await handover;
  process.exit(1);
});

// Start the server
ctx
  .startServer()
  .then(() => {
    console.log(`ORKIFY daemon started (PID: ${process.pid})`);

    // If this daemon was started by crash recovery, re-enable crash recovery
    // after a stability window. If it crashes again within 60s it's likely
    // the same root cause — the guard in crashRecovery() prevents a loop.
    if (startedByRecovery) {
      const stabilityTimer = setTimeout(() => {
        startedByRecovery = false;
        console.log('Crash recovery re-enabled after stability window');
      }, STABLE_UPTIME);
      stabilityTimer.unref();
    }
  })
  .catch((err) => {
    console.error('Failed to start daemon:', err);
    cleanup();
    process.exit(1);
  });
