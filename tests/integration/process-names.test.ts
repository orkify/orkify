import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';
import { IsolatedHome } from './isolated-home.js';
import { BIN, IS_WINDOWS } from './setup.js';
import { eventually } from './test-utils.js';

const APP = `
console.log('hello from ' + process.env.ORKIFY_PROCESS_NAME);
setInterval(() => {}, 1000);
`;

describe.skipIf(IS_WINDOWS)('process names as file names', () => {
  let home: IsolatedHome;
  let script: string;

  beforeEach(() => {
    home = new IsolatedHome();
    script = join(home.path, 'app.cjs');
    writeFileSync(script, APP);
  });

  afterEach(() => home.remove());

  /** Log files outside the log directory. */
  function strayLogs(): string[] {
    const files = readdirSync(home.path, { recursive: true, encoding: 'utf-8' });
    return files.filter((f) => /\.(stdout|stderr)\.log/.test(f) && !f.startsWith('.orkify/logs/'));
  }

  it.each(['up', 'run'])(
    '"%s" refuses a new name that is not a file name',
    (command) => {
      for (const name of ['../../stray', 'a/b', 'a\\b', '..']) {
        const args = [BIN, command, script, '--name', name];
        const result = spawnSync(process.execPath, args, {
          encoding: 'utf-8',
          env: home.env(),
          timeout: 30_000,
        });
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(
          'Process name must not be "." or ".." or contain "/" or "\\"'
        );
      }
      expect(strayLogs()).toEqual([]);
    },
    60_000
  );

  it('a process from a snapshot keeps such a name and logs inside the log directory', async () => {
    const names = ['../../stray', '@scope/app', '..'];
    home.run(['up', script, '-n', 'template']);
    home.run(['snap']);
    home.run(['kill']);
    const snapshot = parse(home.read('snapshot.yml'));
    snapshot.processes = names.map((name) => ({ ...snapshot.processes[0], name }));
    writeFileSync(home.file('snapshot.yml'), stringify(snapshot));

    home.run(['restore', '--no-remote']);
    const list = home.run(['list']);
    for (const name of names) {
      expect(list).toContain(name);
      const hello = `hello from ${name}\n`;
      await eventually(() => expect(home.run(['logs', name])).toContain(hello));
      home.run(['flush', name]);
      expect(home.run(['logs', name])).not.toContain('hello');
      home.run(['restart', name]);
      await eventually(() => expect(home.run(['logs', name])).toContain(hello));
    }
    home.run(['daemon-reload']);
    expect(home.run(['list'])).toContain('../../stray');
    expect(strayLogs()).toEqual([]);
  }, 90_000);

  it('"logs" does not read files outside the log directory', () => {
    home.mkdir('.orkify/logs');
    writeFileSync(join(home.path, 'stray.stdout.log'), 'other content\n');
    expect(home.run(['logs', '../../stray'])).toContain('No logs found');
  });

  it('"mcp keygen" as the first command creates a private home', () => {
    const umask = process.umask(0o002);
    try {
      home.run(['mcp', 'keygen']);
    } finally {
      process.umask(umask);
    }
    expect(statSync(home.dir).mode & 0o777).toBe(0o700);
    expect(statSync(home.file('mcp.yml')).mode & 0o777).toBe(0o600);
    expect(existsSync(home.file('daemon.pid'))).toBe(false);
  });
});
