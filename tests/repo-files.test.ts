/** Statements in files that no other test runs. */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..');
const read = (file: string) => readFileSync(join(ROOT, file), 'utf-8');

describe('README', () => {
  it('copies the systemd unit from where npm installs it', () => {
    const paths = [...read('README.md').matchAll(/\$\(npm root -g\)\/(\S+)/g)].map((m) => m[1]);
    expect(paths.length).toBeGreaterThan(0);
    const { name } = JSON.parse(read('package.json')) as { name: string };
    for (const path of paths) {
      expect(path.startsWith(`${name}/`)).toBe(true);
      expect(existsSync(join(ROOT, path.slice(name.length + 1)))).toBe(true);
    }
  });
});

describe('systemd unit', () => {
  it('loads the settings of all users, and then those of its own user', () => {
    const files = [...read('boot/systemd/orkify@.service').matchAll(/^EnvironmentFile=(.*)$/gm)];
    // The dash: a missing file is no error
    expect(files.map((m) => m[1])).toEqual(['-/etc/orkify/env', '-/etc/orkify/%i.env']);
  });
});

describe('GitHub workflows', () => {
  it('use actions by commit, with the version as a comment', () => {
    const dir = '.github/workflows';
    const uses = readdirSync(join(ROOT, dir)).flatMap(
      (file) => read(join(dir, file)).match(/uses:.*/g) ?? []
    );
    expect(uses.length).toBeGreaterThan(0);
    for (const line of uses) {
      expect(line).toMatch(/^uses: [\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
    }
  });
});
