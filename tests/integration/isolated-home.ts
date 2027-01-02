import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { type AddressInfo, createServer } from 'node:net';
import { join } from 'node:path';
import { BIN } from './setup.js';

/**
 * A home directory with its own daemon, for tests that change the files or the
 * environment of the daemon. Not for Windows: all daemons of a user share one pipe there.
 */
export class IsolatedHome {
  // Not in tmpdir(): its path is too long for a Unix socket on macOS
  readonly path = mkdtempSync('/tmp/orkify-');
  readonly dir = join(this.path, '.orkify');

  env(extra: Record<string, string> = {}): Record<string, string> {
    return { PATH: process.env.PATH as string, CI: 'true', ...extra, HOME: this.path };
  }

  run(args: string[], extraEnv: Record<string, string> = {}): string {
    return execFileSync(process.execPath, [BIN, ...args], {
      encoding: 'utf-8',
      env: this.env(extraEnv),
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60_000,
    });
  }

  spawn(args: string[], extraEnv: Record<string, string> = {}): ChildProcess {
    return spawn(process.execPath, [BIN, ...args], { env: this.env(extraEnv), stdio: 'ignore' });
  }

  file(name: string): string {
    return join(this.dir, name);
  }

  read(name: string): string {
    return readFileSync(this.file(name), 'utf-8');
  }

  daemonPid(): number {
    return parseInt(this.read('daemon.pid'), 10);
  }

  mkdir(name: string): string {
    mkdirSync(join(this.path, name), { recursive: true });
    return join(this.path, name);
  }

  remove(): void {
    try {
      this.run(['kill', '--force']);
    } catch {
      // Not running
    }
    rmSync(this.path, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Listens for a moment and says on which port, or 0 if it was taken. */
function tryPort(port: number, host?: string): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer().once('error', () => resolve(0));
    server.listen({ port, host }, () => {
      const { port: opened } = server.address() as AddressInfo;
      server.close(() => resolve(opened));
    });
  });
}

/**
 * A port that a program can listen on, on all addresses or only on 127.0.0.1. The
 * system also hands out ports for which one of the two fails, so both are tried.
 */
export async function freePort(): Promise<number> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const port = await tryPort(0);
    if (port && (await tryPort(port)) && (await tryPort(port, '127.0.0.1'))) return port;
  }
  throw new Error('No free port found');
}
