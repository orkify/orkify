import {
  createWriteStream,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { type Headers, pack } from 'tar-stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DeployExecutor } from '../../src/deploy/DeployExecutor.js';

// The system `tar` does this. The test makes sure of it on every platform in CI.
describe('extracting a release', () => {
  let root: string;
  let releaseDir: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'orkify-extract-'));
    releaseDir = join(root, 'release');
    mkdirSync(releaseDir);
    writeFileSync(join(root, 'existing'), 'unchanged');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it.each<[string, (root: string) => Headers[]]>([
    ['relative paths', () => [{ name: '../outside' }]],
    ['absolute paths', (dir) => [{ name: `${dir}/outside` }]],
    [
      'symbolic links',
      (dir) => [{ name: 'l', type: 'symlink', linkname: dir }, { name: 'l/outside' }],
    ],
    ['hard links', () => [{ name: 'h', type: 'link', linkname: '../existing' }, { name: 'h' }]],
  ])('keeps entries with %s inside the release directory', async (_kind, entries) => {
    const archive = pack();
    const tarPath = join(root, 'a.tar.gz');
    const done = pipeline(archive, createGzip(), createWriteStream(tarPath));
    for (const entry of entries(root)) {
      if (entry.type) archive.entry(entry);
      else archive.entry(entry, 'changed');
    }
    archive.finalize();
    await done;

    const executor = new DeployExecutor(null as never, null as never, null as never, null as never);
    try {
      await (executor as unknown as { extract(tar: string, dir: string): Promise<void> }).extract(
        tarPath,
        releaseDir
      );
    } catch {
      // Refusing the archive is fine as well
    }
    expect(readdirSync(root).sort()).toEqual(['a.tar.gz', 'existing', 'release']);
    expect(readFileSync(join(root, 'existing'), 'utf-8')).toBe('unchanged');
  });
});
