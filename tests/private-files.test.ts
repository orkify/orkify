import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ensurePrivateDir,
  makeHomePrivate,
  mkdirPrivate,
  withPrivateUmask,
} from '../src/private-files.js';

const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);

describe.skipIf(process.platform === 'win32')('private files', () => {
  let dir: string;
  let home: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'orkify-private-'));
    home = join(dir, '.orkify');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function create(path: string, fileMode: number, isDir = false): string {
    if (isDir) mkdirSync(path);
    else writeFileSync(path, 'content');
    chmodSync(path, fileMode);
    return path;
  }

  it('tightens an existing home with everything orkify put there', () => {
    create(home, 0o775, true);
    const files = ['snapshot.yml', 'daemon.log', 'agent-name'].map((name) =>
      create(join(home, name), 0o664)
    );
    const logs = create(join(home, 'logs'), 0o775, true);
    files.push(create(join(logs, 'app.stdout.log'), 0o644));
    const cache = create(join(home, 'cache'), 0o755, true);

    expect(makeHomePrivate(false, home)).toBe(true);

    for (const path of [home, logs, cache]) expect(mode(path)).toBe('700');
    for (const path of files) expect(mode(path)).toBe('600');
  });

  it('keeps stricter modes of the owner', () => {
    create(home, 0o755, true);
    const file = create(join(home, 'read-only'), 0o444);
    makeHomePrivate(false, home);
    expect(mode(file)).toBe('400');
  });

  it('checks the content of a private home only when asked to', () => {
    create(home, 0o700, true);
    const file = create(join(home, 'daemon.log'), 0o644);
    makeHomePrivate(false, home);
    expect(mode(file)).toBe('644');
    makeHomePrivate(true, home);
    expect(mode(file)).toBe('600');
  });

  it('does not change what a link points to', () => {
    create(home, 0o755, true);
    const target = create(join(dir, 'elsewhere'), 0o755, true);
    const file = create(join(target, 'app.stdout.log'), 0o644);
    symlinkSync(target, join(home, 'logs'));
    makeHomePrivate(false, home);
    expect(mode(target)).toBe('755');
    expect(mode(file)).toBe('644');
  });

  it('accepts that there is no home yet', () => {
    expect(makeHomePrivate(true, home)).toBe(true);
  });

  it('closes a directory that an older version left open, and keeps what is in it', () => {
    const releases = join(dir, 'releases');
    mkdirSync(releases);
    chmodSync(releases, 0o775);
    writeFileSync(join(releases, 'app.js'), '');
    chmodSync(join(releases, 'app.js'), 0o644);

    ensurePrivateDir(releases);
    expect(mode(releases)).toBe('700');
    expect(mode(join(releases, 'app.js'))).toBe('644');

    ensurePrivateDir(join(dir, 'new', 'releases'));
    expect(mode(join(dir, 'new', 'releases'))).toBe('700');
  });

  it('creates private directories and restores the umask', () => {
    const before = process.umask();
    mkdirPrivate(join(home, 'logs'));
    expect(mode(home)).toBe('700');
    expect(mode(join(home, 'logs'))).toBe('700');

    withPrivateUmask(() => writeFileSync(join(home, 'file'), ''));
    expect(mode(join(home, 'file'))).toBe('600');
    expect(() =>
      withPrivateUmask(() => {
        throw new Error('failed');
      })
    ).toThrow('failed');
    expect(process.umask()).toBe(before);
  });
});
