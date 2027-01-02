import {
  createReadStream,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { extract } from 'tar-stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bundleFileDeps } from '../../src/deploy/tarball.js';

// Mock ORKIFY_HOME so createTarball writes to a temp dir
let tempDir: string;
let orkifyHome: string;

vi.mock('../../src/constants.js', () => ({
  get ORKIFY_HOME() {
    return orkifyHome;
  },
}));

/** Extract all entries from a tar.gz file into a map of path → content. */
async function extractTarball(tarPath: string): Promise<Map<string, string>> {
  const entries = new Map<string, string>();
  const ex = extract();

  ex.on('entry', (header, stream, next) => {
    const chunks: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.on('end', () => {
      entries.set(header.name, Buffer.concat(chunks).toString('utf-8'));
      next();
    });
    stream.resume();
  });

  await pipeline(createReadStream(tarPath), createGunzip(), ex);
  return entries;
}

describe('tarball', () => {
  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'orkify-tarball-test-'));
    orkifyHome = join(tempDir, '.orkify');
    mkdirSync(orkifyHome, { recursive: true });
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe('bundleFileDeps', () => {
    it('returns null when no package.json exists', () => {
      const projectDir = join(tempDir, 'no-pkg');
      mkdirSync(projectDir);
      expect(bundleFileDeps(projectDir)).toBeNull();
    });

    it('returns null when no file: deps exist', () => {
      const projectDir = join(tempDir, 'no-file-deps');
      mkdirSync(projectDir);
      writeFileSync(
        join(projectDir, 'package.json'),
        JSON.stringify({ dependencies: { express: '^4.0.0' } })
      );
      expect(bundleFileDeps(projectDir)).toBeNull();
    });

    it('collects file: deps and rewrites package.json', () => {
      // Create the file: dep
      const depDir = join(tempDir, 'my-lib');
      mkdirSync(depDir);
      writeFileSync(join(depDir, 'package.json'), JSON.stringify({ name: 'my-lib' }));
      writeFileSync(join(depDir, 'index.js'), 'module.exports = {}');

      // Create the project
      const projectDir = join(tempDir, 'project');
      mkdirSync(projectDir);
      writeFileSync(
        join(projectDir, 'package.json'),
        JSON.stringify({
          dependencies: { 'my-lib': `file:${depDir}` },
        })
      );

      const result = bundleFileDeps(projectDir);
      expect(result).not.toBeNull();
      if (!result) return;

      // Package.json should be rewritten
      const rewritten = JSON.parse(result.rewrittenPkg);
      expect(rewritten.dependencies['my-lib']).toBe('file:.file-deps/my-lib');

      // Files should be collected
      expect(result.fileDeps.has('my-lib')).toBe(true);
      const dep = result.fileDeps.get('my-lib');
      expect(dep).toBeDefined();
      if (!dep) return;
      expect(dep.files.length).toBeGreaterThanOrEqual(2);
      expect(dep.files.some((f) => f.endsWith('index.js'))).toBe(true);
      expect(dep.files.some((f) => f.endsWith('package.json'))).toBe(true);
    });

    it('handles file: deps in both dependencies and devDependencies', () => {
      const depA = join(tempDir, 'dep-a');
      mkdirSync(depA);
      writeFileSync(join(depA, 'a.js'), 'a');

      const depB = join(tempDir, 'dep-b');
      mkdirSync(depB);
      writeFileSync(join(depB, 'b.js'), 'b');

      const projectDir = join(tempDir, 'project');
      mkdirSync(projectDir);
      writeFileSync(
        join(projectDir, 'package.json'),
        JSON.stringify({
          dependencies: { 'dep-a': `file:${depA}` },
          devDependencies: { 'dep-b': `file:${depB}` },
        })
      );

      const result = bundleFileDeps(projectDir);
      expect(result).not.toBeNull();
      if (!result) return;
      expect(result.fileDeps.size).toBe(2);

      const rewritten = JSON.parse(result.rewrittenPkg);
      expect(rewritten.dependencies['dep-a']).toBe('file:.file-deps/dep-a');
      expect(rewritten.devDependencies['dep-b']).toBe('file:.file-deps/dep-b');
    });

    it('excludes node_modules from file: deps', () => {
      const depDir = join(tempDir, 'with-nm');
      mkdirSync(depDir);
      writeFileSync(join(depDir, 'index.js'), 'x');
      mkdirSync(join(depDir, 'node_modules', 'foo'), { recursive: true });
      writeFileSync(join(depDir, 'node_modules', 'foo', 'bar.js'), 'should be excluded');

      const projectDir = join(tempDir, 'project');
      mkdirSync(projectDir);
      writeFileSync(
        join(projectDir, 'package.json'),
        JSON.stringify({ dependencies: { 'with-nm': `file:${depDir}` } })
      );

      const result = bundleFileDeps(projectDir);
      expect(result).not.toBeNull();
      if (!result) return;
      const dep = result.fileDeps.get('with-nm');
      expect(dep).toBeDefined();
      if (!dep) return;
      expect(dep.files.some((f) => f.includes('node_modules'))).toBe(false);
    });

    it('rewrites package-lock.json when file: deps exist', () => {
      // Use relative paths like real npm does
      const projectDir = join(tempDir, 'project');
      mkdirSync(projectDir);
      const libDir = join(projectDir, 'libs', 'my-lib');
      mkdirSync(libDir, { recursive: true });
      writeFileSync(join(libDir, 'index.js'), 'x');
      writeFileSync(
        join(libDir, 'package.json'),
        JSON.stringify({ name: 'my-lib', version: '1.0.0' })
      );

      writeFileSync(
        join(projectDir, 'package.json'),
        JSON.stringify({
          dependencies: { 'my-lib': 'file:./libs/my-lib' },
        })
      );
      writeFileSync(
        join(projectDir, 'package-lock.json'),
        JSON.stringify({
          lockfileVersion: 3,
          packages: {
            '': { dependencies: { 'my-lib': 'file:libs/my-lib' } },
            'libs/my-lib': { name: 'my-lib', version: '1.0.0' },
            'node_modules/my-lib': { resolved: 'libs/my-lib', link: true },
          },
        })
      );

      const result = bundleFileDeps(projectDir);
      expect(result).not.toBeNull();
      if (!result) return;

      expect(result.rewrittenLock).toBeTruthy();
      const lock = JSON.parse(result.rewrittenLock as string);

      // Old package key should be replaced
      expect(lock.packages['libs/my-lib']).toBeUndefined();
      expect(lock.packages['.file-deps/my-lib']).toBeDefined();

      // node_modules link should point to new path
      expect(lock.packages['node_modules/my-lib'].resolved).toBe('.file-deps/my-lib');
    });

    it('rewrites nested file: specifiers in lock file dependencies', () => {
      const projectDir = join(tempDir, 'project');
      mkdirSync(projectDir);
      const libDir = join(projectDir, 'libs', 'my-lib');
      mkdirSync(libDir, { recursive: true });
      writeFileSync(join(libDir, 'index.js'), 'x');

      writeFileSync(
        join(projectDir, 'package.json'),
        JSON.stringify({ dependencies: { 'my-lib': 'file:./libs/my-lib' } })
      );
      writeFileSync(
        join(projectDir, 'package-lock.json'),
        JSON.stringify({
          lockfileVersion: 3,
          packages: {
            '': { dependencies: { 'my-lib': 'file:libs/my-lib' } },
            'libs/my-lib': { name: 'my-lib', version: '1.0.0' },
            'node_modules/other': {
              dependencies: { 'my-lib': 'file:libs/my-lib' },
            },
          },
        })
      );

      const result = bundleFileDeps(projectDir);
      expect(result).not.toBeNull();
      if (!result) return;

      expect(result.rewrittenLock).toBeTruthy();
      const lock = JSON.parse(result.rewrittenLock as string);
      expect(lock.packages['node_modules/other'].dependencies['my-lib']).toBe(
        'file:.file-deps/my-lib'
      );
    });

    it('returns null rewrittenLock when no package-lock.json exists', () => {
      const projectDir = join(tempDir, 'project');
      mkdirSync(projectDir);
      const libDir = join(projectDir, 'libs', 'my-lib');
      mkdirSync(libDir, { recursive: true });
      writeFileSync(join(libDir, 'index.js'), 'x');

      writeFileSync(
        join(projectDir, 'package.json'),
        JSON.stringify({ dependencies: { 'my-lib': 'file:./libs/my-lib' } })
      );

      const result = bundleFileDeps(projectDir);
      expect(result).not.toBeNull();
      if (!result) return;
      expect(result.rewrittenLock).toBeNull();
    });

    it('throws when file: dep path does not exist', () => {
      const projectDir = join(tempDir, 'project');
      mkdirSync(projectDir);
      writeFileSync(
        join(projectDir, 'package.json'),
        JSON.stringify({ dependencies: { ghost: 'file:../does-not-exist' } })
      );

      expect(() => bundleFileDeps(projectDir)).toThrow('does not exist');
    });

    it('preserves non-file: deps unchanged', () => {
      const depDir = join(tempDir, 'my-lib');
      mkdirSync(depDir);
      writeFileSync(join(depDir, 'index.js'), 'x');

      const projectDir = join(tempDir, 'project');
      mkdirSync(projectDir);
      writeFileSync(
        join(projectDir, 'package.json'),
        JSON.stringify({
          dependencies: {
            express: '^4.0.0',
            'my-lib': `file:${depDir}`,
          },
        })
      );

      const result = bundleFileDeps(projectDir);
      expect(result).toBeDefined();
      if (!result) return;
      const rewritten = JSON.parse(result.rewrittenPkg);
      expect(rewritten.dependencies.express).toBe('^4.0.0');
    });
  });

  describe('createTarball', () => {
    it('bundles file: deps into .file-deps/ and rewrites package.json', async () => {
      // Dynamic import to ensure mock is applied
      const { createTarball } = await import('../../src/deploy/tarball.js');

      // Create file: dep
      const depDir = join(tempDir, 'orkify');
      mkdirSync(depDir);
      writeFileSync(join(depDir, 'package.json'), JSON.stringify({ name: 'orkify' }));
      mkdirSync(join(depDir, 'dist'), { recursive: true });
      writeFileSync(join(depDir, 'dist', 'index.js'), 'export const cache = {}');

      // Create project
      const projectDir = join(tempDir, 'myapp');
      mkdirSync(projectDir);
      writeFileSync(
        join(projectDir, 'package.json'),
        JSON.stringify({
          name: 'myapp',
          dependencies: { orkify: `file:${depDir}` },
        })
      );
      writeFileSync(join(projectDir, 'server.js'), 'console.log("hi")');

      const tarPath = await createTarball(projectDir);
      const entries = await extractTarball(tarPath);

      // Project files should be present
      expect(entries.has('server.js')).toBe(true);

      // package.json should be rewritten
      expect(entries.has('package.json')).toBe(true);
      const pkg = JSON.parse(entries.get('package.json') ?? '{}');
      expect(pkg.dependencies.orkify).toBe('file:.file-deps/orkify');

      // File dep contents should be under .file-deps/
      expect(entries.has('.file-deps/orkify/package.json')).toBe(true);
      expect(entries.has('.file-deps/orkify/dist/index.js')).toBe(true);
    });

    it('leaves package.json unchanged when no file: deps', async () => {
      const { createTarball } = await import('../../src/deploy/tarball.js');

      const projectDir = join(tempDir, 'plain');
      mkdirSync(projectDir);
      const originalPkg = JSON.stringify({ name: 'plain', dependencies: { express: '^4.0.0' } });
      writeFileSync(join(projectDir, 'package.json'), originalPkg);
      writeFileSync(join(projectDir, 'index.js'), 'x');

      const tarPath = await createTarball(projectDir);
      const entries = await extractTarball(tarPath);

      // package.json should be the original content
      expect(entries.has('package.json')).toBe(true);
      const pkg = JSON.parse(entries.get('package.json') ?? '{}');
      expect(pkg.dependencies.express).toBe('^4.0.0');

      // No .file-deps/ directory
      const fileDepsEntries = [...entries.keys()].filter((k) => k.startsWith('.file-deps/'));
      expect(fileDepsEntries).toHaveLength(0);
    });

    describe('credential files', () => {
      const PRIVATE_KEY = '-----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY-----\n';

      async function packFiles(files: Record<string, Buffer | string>, include?: string[]) {
        const { createTarball } = await import('../../src/deploy/tarball.js');
        const projectDir = join(tempDir, 'app');
        mkdirSync(join(projectDir, 'certs'), { recursive: true });
        for (const [name, content] of Object.entries(files)) {
          writeFileSync(join(projectDir, name), content);
        }
        const excluded: string[] = [];
        const tarPath = await createTarball(projectDir, {
          include,
          onExclude: (file) => excluded.push(basename(file)),
        });
        const packed = [...(await extractTarball(tarPath)).keys()].sort();
        return { excluded: excluded.sort(), packed, tarPath };
      }

      it('leaves out a private key for signed deploys', async () => {
        const { generateKeys } = await import('../../src/deploy/signing.js');
        const { signKey, verifyKey } = generateKeys('web');
        const { excluded, packed } = await packFiles({ 'web.key': signKey, 'pub.key': verifyKey });
        expect(excluded).toEqual(['web.key']);
        expect(packed).toContain('pub.key');
      });

      it('packs no private key for signed deploys, whatever its file is called', async () => {
        const { generateKeys } = await import('../../src/deploy/signing.js');
        const { signKey } = generateKeys('web');
        const [, , secret] = signKey.split(':');
        for (const [name, content] of [
          ['signing-key', signKey],
          ['certs/key.txt', `orkify-sign: is a prefix\nKEY="${signKey}"\n`],
          ['.env.ci', signKey],
        ]) {
          const error = await packFiles({ [name]: content }, ['.env.ci']).catch((err) => err);
          expect(error, name).toBeInstanceOf(Error);
          expect(error.message).toContain(name);
          expect(error.message).toContain('private key for signed deploys');
          expect(error.message).not.toContain(secret);
          rmSync(join(tempDir, 'app', name));
        }
        // Nor one in a package that is packed along
        mkdirSync(join(tempDir, 'lib'));
        writeFileSync(join(tempDir, 'lib', 'key'), signKey);
        const dependencies = { lib: 'file:../lib' };
        const packing = packFiles({ 'package.json': JSON.stringify({ dependencies }) });
        await expect(packing).rejects.toThrow('lib/key');
        // package.json was rewritten then, which is another way into the artifact
        rmSync(join(tempDir, 'lib', 'key'));
        const withKey = JSON.stringify({ dependencies, config: { key: signKey } });
        await expect(packFiles({ 'package.json': withKey })).rejects.toThrow('package.json');
        const lock = JSON.stringify({ packages: {}, key: signKey });
        const files = { 'package.json': JSON.stringify({ dependencies }) };
        const locked = packFiles({ ...files, 'package-lock.json': lock });
        await expect(locked).rejects.toThrow('package-lock.json');
      });

      it('leaves no half-written artifact behind', async () => {
        const { generateKeys } = await import('../../src/deploy/signing.js');
        const { ORKIFY_HOME } = await import('../../src/constants.js');
        const dir = join(ORKIFY_HOME, 'tmp');
        const { tarPath } = await packFiles({ 'a.js': 'x' });
        rmSync(tarPath);
        const before = readdirSync(dir);
        await expect(packFiles({ 'z-key': generateKeys('web').signKey })).rejects.toThrow('z-key');
        expect(readdirSync(dir)).toEqual(before);
      });

      it('packs text about such keys', async () => {
        const text = 'orkify-sign:<name>:... or orkify-sign:web:short, orkify-sign:';
        expect((await packFiles({ 'README.md': text })).packed).toContain('README.md');
      });

      it('leaves them out and reports each one', async () => {
        const names = [
          '.env',
          '.env.development',
          '.env.production',
          '.env.production.local',
          '.env.test',
          '.git-credentials',
          '.netrc',
          'id_ed25519',
          'store.p12',
        ];
        const files = Object.fromEntries(names.map((name) => [name, 'x']));
        const { excluded, packed } = await packFiles({ ...files, 'app.js': 'x' });
        expect(packed).toEqual(['app.js']);
        expect(excluded).toEqual([...names].sort());
      });

      it('leaves out private keys but ships certificates and public keys', async () => {
        const { excluded, packed } = await packFiles({
          'certs/ca.pem': '-----BEGIN CERTIFICATE-----\nx',
          'certs/jwt-public.key': '-----BEGIN PUBLIC KEY-----\nx',
          'certs/server.key': PRIVATE_KEY,
          'certs/server.pem': PRIVATE_KEY,
          'certs/binary.key': Buffer.from([0x30, 0x82, 0x01]),
        });
        expect(packed).toEqual(['certs/ca.pem', 'certs/jwt-public.key']);
        expect(excluded).toEqual(['binary.key', 'server.key', 'server.pem']);
      });

      it.each([
        ['.npmrc', '//registry.npmjs.org/:_authToken=npm_abc'],
        ['.npmrc', 'legacy-peer-deps=true\n_auth = "YWJj"'],
        ['.yarnrc', '"//registry.npmjs.org/:_authToken" abc'],
        ['.yarnrc.yml', 'npmScopes:\n  a:\n    npmAuthToken: "abc"'],
      ])('leaves out %s with a token in it', async (name, content) => {
        expect((await packFiles({ [name]: content })).excluded).toEqual([name]);
      });

      it.each([
        ['.npmrc', '//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n@a:registry=https://a.test/'],
        ['.npmrc', '# _authToken=abc\nlegacy-peer-deps=true'],
        ['.npmrc', '//registry.npmjs.org/:_authToken = ${NPM_TOKEN}'],
        ['.npmrc', '//registry.npmjs.org/:_authToken=\nlegacy-peer-deps=true'],
        ['.yarnrc.yml', 'npmAuthToken: "${NPM_TOKEN}"\nnodeLinker: node-modules'],
        ['.env.example', 'DB_URL='],
      ])('ships %s without a token in it', async (name, content) => {
        expect((await packFiles({ [name]: content })).packed).toEqual([name]);
      });

      it('ships what deploy.include names', async () => {
        const { excluded, packed } = await packFiles({ '.env.production': 'A=1', '.env': 'B=1' }, [
          '.env.production',
        ]);
        expect(packed).toEqual(['.env.production']);
        expect(excluded).toEqual(['.env']);
      });

      it('leaves them out of bundled file: dependencies', async () => {
        const dep = join(tempDir, 'dep');
        mkdirSync(dep);
        writeFileSync(join(dep, 'package.json'), '{}');
        writeFileSync(join(dep, '.env.test'), 'x');
        const { excluded, packed } = await packFiles({
          'package.json': JSON.stringify({ dependencies: { dep: `file:${dep}` } }),
        });
        expect(packed).toEqual(['.file-deps/dep/package.json', 'package.json']);
        expect(excluded).toEqual(['.env.test']);
      });

      it.skipIf(process.platform === 'win32')('only the owner can read the artifact', async () => {
        mkdirSync(join(orkifyHome, 'tmp'), { mode: 0o755 });
        const { tarPath } = await packFiles({ 'app.js': 'x' });
        expect(statSync(tarPath).mode & 0o777).toBe(0o600);
        expect(statSync(join(orkifyHome, 'tmp')).mode & 0o777).toBe(0o700);
      });

      it('removes the unfinished artifact when packing fails', async () => {
        await expect(
          packFiles({ 'package.json': '{"dependencies":{"a":"file:./missing"}}' })
        ).rejects.toThrow('does not exist');
        expect(readdirSync(join(orkifyHome, 'tmp'))).toEqual([]);
      });
    });
  });
});
