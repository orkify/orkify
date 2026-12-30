import { type ChildProcess, fork } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { freePort } from './isolated-home.js';
import { eventually } from './test-utils.js';

const PRIMARY = join(process.cwd(), 'dist', 'cluster', 'ClusterWrapper.js');

interface Message {
  type: string;
  workerId?: number;
  address?: { port: number };
  results?: Array<{ slotId: number; status: string }>;
}

/**
 * The primary of a cluster without a daemon: the test sends the messages that the
 * daemon would send, at the moment that matters.
 */
describe('Cluster primary', () => {
  let dir: string;
  let primary: ChildProcess;
  let messages: Message[];
  const file = (name: string) => join(dir, name);

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'orkify-primary-'));
    writeFileSync(file('port'), String(await freePort()));
    // A worker writes down that it exists, and listens once it is allowed to
    writeFileSync(
      file('app.js'),
      `const { appendFileSync, existsSync, readFileSync } = require('fs');
       const { join } = require('path');
       appendFileSync(join(__dirname, 'workers'), process.pid + ' ' + process.env.ORKIFY_WORKER_ID + '\\n');
       const timer = setInterval(() => {
         if (existsSync(join(__dirname, 'hold'))) return;
         clearInterval(timer);
         require('http').createServer().listen(Number(readFileSync(join(__dirname, 'port'), 'utf-8')));
       }, 20);
       process.on('SIGTERM', () => process.exit(0));`
    );
    messages = [];
    primary = fork(PRIMARY, [], {
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        ORKIFY_SCRIPT: file('app.js'),
        ORKIFY_WORKERS: '2',
        ORKIFY_KILL_TIMEOUT: '3000',
      },
      silent: true,
    });
    primary.on('message', (message: Message) => messages.push(message));
    await eventually(() => expect(ports()).toHaveLength(2));
  });

  afterEach(async () => {
    const exited = new Promise((resolve) => primary.once('exit', resolve));
    primary.send({ type: 'shutdown' });
    await exited;
    rmSync(dir, { recursive: true, force: true });
  });

  /** Ports in the order in which the workers were reported as listening. */
  const ports = () =>
    messages.filter((m) => m.type === 'worker:listening').map((m) => m.address?.port);

  /** Every worker that was ever started: its process and its slot. */
  const started = () =>
    existsSync(file('workers'))
      ? readFileSync(file('workers'), 'utf-8')
          .trim()
          .split('\n')
          .map((line) => line.split(' ').map(Number))
      : [];

  const runningSlots = () =>
    started()
      .filter(([pid]) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      })
      .map(([, slot]) => slot)
      .sort();

  const reloaded = () =>
    eventually(() => {
      const message = messages.find((m) => m.type === 'reload:complete');
      expect(message).toBeDefined();
      return message as Message;
    }, 60_000);

  it('reports the port of the workers that a reload starts', async () => {
    const before = Number(readFileSync(file('port'), 'utf-8'));
    const after = await freePort();
    expect(ports()).toEqual([before, before]);
    writeFileSync(file('port'), String(after));

    primary.send({ type: 'reload' });
    await reloaded();
    expect(ports().slice(2)).toEqual([after, after]);
  }, 60_000);

  it('keeps one worker per slot when a reload arrives during a restart because of memory', async () => {
    writeFileSync(file('hold'), '');
    primary.send({ type: 'restart-worker', workerId: 0 });
    await eventually(() => expect(started()).toHaveLength(3));

    primary.send({ type: 'reload' });
    // Messages arrive in order: once this one had an effect, the reload has begun
    primary.send({ type: 'restart-worker', workerId: 1 });
    rmSync(file('hold'));

    const { results } = await reloaded();
    // Stopped workers may still be about to exit
    await eventually(() => expect(runningSlots()).toEqual([0, 1]));
    expect(results?.map((r) => [r.slotId, r.status]).sort()).toEqual([
      [0, 'success'],
      [1, 'success'],
    ]);
  }, 90_000);
});
