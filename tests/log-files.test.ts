import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { LOGS_DIR } from '../src/constants.js';
import { isLogTarget, logFile } from '../src/log-files.js';

vi.mock('../src/constants.js', async (importOriginal) => {
  const logs = join(mkdtempSync(join(tmpdir(), 'orkify-log-files-')), 'logs');
  return { ...(await importOriginal<object>()), LOGS_DIR: logs };
});

afterAll(() => rmSync(dirname(LOGS_DIR), { recursive: true, force: true }));

const HOSTILE = [
  '../x',
  '../../x',
  'a/../../x',
  '/etc/x',
  '..\\..\\x',
  '../..\0',
  '../%2F',
  `${'../'.repeat(20)}tmp/x`,
];

describe('logFile', () => {
  it.each(['app', '@scope app', '中文', '..', '.', 'a..b', '100%', 'old\x1b[31m'])(
    'names the file like the process: %j',
    (name) => {
      expect(logFile(name, 'stdout')).toBe(LOGS_DIR + sep + name + '.stdout.log');
      expect(logFile(name, 'stderr')).toBe(LOGS_DIR + sep + name + '.stderr.log');
    }
  );

  it.skipIf(process.platform === 'win32')('keeps the place of existing files', () => {
    expect(logFile('@scope/app', 'stdout')).toBe(join(LOGS_DIR, '@scope', 'app.stdout.log'));
  });

  it.each(HOSTILE)('stays inside the log directory: %j', (name) => {
    const file = logFile(name, 'stdout');
    expect(resolve(file).startsWith(LOGS_DIR + sep)).toBe(true);
    expect(file).not.toContain('\0');
  });

  it('gives different names different files', () => {
    const names = ['x', ...HOSTILE];
    expect(new Set(names.map((name) => logFile(name, 'stdout'))).size).toBe(names.length);
  });
});

describe('isLogTarget', () => {
  it('accepts a name that leads elsewhere only if a process has logged with it', () => {
    expect(isLogTarget('app')).toBe(true);
    expect(isLogTarget('../../x')).toBe(false);

    mkdirSync(LOGS_DIR, { recursive: true });
    writeFileSync(logFile('../../x', 'stdout'), '');
    expect(isLogTarget('../../x')).toBe(true);
  });
});
