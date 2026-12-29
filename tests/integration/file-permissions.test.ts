import { chmodSync, lstatSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { IsolatedHome } from './isolated-home.js';
import { IS_WINDOWS } from './setup.js';
import { eventually } from './test-utils.js';

/** Creates a file like an app that writes uploads. */
const APP = `
import { writeFileSync } from 'node:fs';
writeFileSync(process.env.UPLOAD, '');
console.log('started');
setInterval(() => {}, 1000);
process.send('ready');
`;

describe.skipIf(IS_WINDOWS)('file permissions', () => {
  let home: IsolatedHome;
  let script: string;
  let umask: number;

  beforeEach(() => {
    umask = process.umask();
    home = new IsolatedHome();
    script = join(home.path, 'app.mjs');
    writeFileSync(script, APP);
  });

  afterEach(() => {
    process.umask(umask);
    home.remove();
  });

  /** Everything below ~/.orkify that group or others have any access to. */
  function openPaths(): string[] {
    const paths = readdirSync(home.dir, { recursive: true, encoding: 'utf-8' });
    return ['', ...paths].filter((path) => {
      const stats = lstatSync(join(home.dir, path));
      return !stats.isSymbolicLink() && (stats.mode & 0o077) !== 0;
    });
  }

  async function startApp(): Promise<void> {
    home.run(['up', script, '-n', 'app'], { SECRET: 'x', UPLOAD: join(home.path, 'upload') });
    await eventually(() => expect(home.read('logs/app.stdout.log')).toContain('started'));
  }

  it.each([0o022, 0o002, 0o000])('all files are private with umask %i', async (value) => {
    process.umask(value);
    await startApp();
    home.run(['snap']);
    expect(home.read('snapshot.yml')).toContain('SECRET');
    expect(lstatSync(home.file('orkify.sock')).isSocket()).toBe(true);
    expect(openPaths()).toEqual([]);

    // Files of the apps are none of our business
    const upload = lstatSync(join(home.path, 'upload'));
    expect(upload.mode & 0o777).toBe(0o666 & ~value);
  });

  it('a home from an older version becomes private with the first command', async () => {
    await startApp();
    home.run(['snap']);
    home.run(['flush', 'app']);
    for (const path of ['', 'logs']) chmodSync(home.file(path), 0o775);
    for (const path of ['snapshot.yml', 'daemon.log', 'orkify.sock', 'logs/app.stdout.log']) {
      chmodSync(home.file(path), 0o664);
    }
    expect(openPaths().length).toBeGreaterThan(5);

    home.run(['list']);
    expect(openPaths()).toEqual([]);
  });

  it('a home from an older version becomes private when the daemon starts', async () => {
    mkdirSync(home.file('logs'), { recursive: true });
    writeFileSync(home.file('daemon.log'), '');
    writeFileSync(home.file('logs/app.stdout.log'), '');
    writeFileSync(home.file('snapshot.yml'), 'version: 1\nprocesses: []\n');
    for (const path of ['', 'logs']) chmodSync(home.file(path), 0o755);
    for (const path of ['daemon.log', 'logs/app.stdout.log', 'snapshot.yml']) {
      chmodSync(home.file(path), 0o644);
    }

    const run = home.spawn(['run', script, '--silent'], { UPLOAD: join(home.path, 'upload') });
    const exited = new Promise((resolve) => run.once('exit', resolve));
    try {
      await eventually(() => expect(lstatSync(home.file('orkify.sock')).isSocket()).toBe(true));
      expect(openPaths()).toEqual([]);
    } finally {
      run.kill('SIGTERM');
      await exited;
    }
  });
});
