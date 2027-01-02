import ig, { type Ignore } from 'ignore';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { type Header, pack } from 'tar-stream';
import { ORKIFY_HOME } from '../constants.js';
import { containsSignKey } from './signing.js';

// Always exclude these patterns
const ALWAYS_EXCLUDE = ['node_modules', '.git', '.gitignore', '.orkify'];

// Files that usually hold credentials. `deploy.include` in orkify.yml can bring
// single ones back.
const CREDENTIAL_FILES = ig().add([
  '.env',
  '.env.*',
  '!.env.example',
  '!.env.sample',
  '!.env.template',
  '.git-credentials',
  '.netrc',
  '_netrc',
  '.pypirc',
  '*.p12',
  '*.pfx',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
]);

const PACKAGE_MANAGER_CONFIGS = ['.npmrc', '.yarnrc', '.yarnrc.yml'];
// A token written into the file. `${NPM_TOKEN}` only names a variable, and a
// key without a value holds nothing. The value is on the same line as the key.
const PACKAGE_MANAGER_TOKEN =
  /^[^#;\n]*(?:_authToken|_auth|_password|npmAuthToken|npmAuthIdent)["']?(?:[ \t]*[:=][ \t]*|[ \t]+)["']?[^\s"'$:=]/im;

/**
 * Whether a file holds a credential. `.npmrc`, `*.pem` and `*.key` are often
 * harmless and needed (registry settings, CA certificates), so their content decides.
 */
function isCredentialFile(absPath: string, relPath: string): boolean {
  if (CREDENTIAL_FILES.ignores(relPath)) return true;
  const name = basename(absPath);
  if (PACKAGE_MANAGER_CONFIGS.includes(name)) {
    return PACKAGE_MANAGER_TOKEN.test(readFileSync(absPath, 'utf-8'));
  }
  if (!/\.(key|pem)$/i.test(name)) return false;
  const content = readFileSync(absPath);
  if (containsSignKey(content)) return true;
  // 0x30 starts a binary (DER) key
  return content.includes('PRIVATE KEY-----') || (/\.key$/i.test(name) && content[0] === 0x30);
}

interface WalkOptions {
  builtinIgnore: Ignore;
  /** Credential files to pack anyway. */
  include: Ignore;
  /** Receives the path of every credential file that was left out. */
  onExclude?: (absPath: string) => void;
}

interface IgnoreFilter {
  dir: string;
  ig: Ignore;
}

/** Walk up from startDir looking for a .git directory. */
function findGitRoot(startDir: string): null | string {
  let dir = startDir;
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** Parse a .gitignore file into an array of patterns. */
function readGitignorePatterns(filePath: string): string[] {
  if (!existsSync(filePath)) return [];
  return readFileSync(filePath, 'utf-8')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
}

/**
 * Collect .gitignore filters from ancestor directories (gitRoot up to,
 * but not including, projectDir). The projectDir's own .gitignore is
 * handled during the walk so it isn't double-loaded.
 */
function collectAncestorFilters(projectDir: string): IgnoreFilter[] {
  const filters: IgnoreFilter[] = [];
  const gitRoot = findGitRoot(projectDir);
  if (!gitRoot) return filters;

  const relPath = relative(gitRoot, projectDir);
  if (!relPath) return filters; // projectDir IS the git root

  const parts = relPath.split(sep);
  let current = gitRoot;

  // Git root .gitignore
  const rootPatterns = readGitignorePatterns(join(current, '.gitignore'));
  if (rootPatterns.length > 0) {
    filters.push({ dir: current, ig: ig().add(rootPatterns) });
  }

  // Intermediate directories (not including projectDir itself)
  for (let i = 0; i < parts.length - 1; i++) {
    current = join(current, parts[i]);
    const patterns = readGitignorePatterns(join(current, '.gitignore'));
    if (patterns.length > 0) {
      filters.push({ dir: current, ig: ig().add(patterns) });
    }
  }

  return filters;
}

/** Check whether absPath is ignored by any of the gitignore filters. */
function isIgnoredByFilters(absPath: string, isDir: boolean, filters: IgnoreFilter[]): boolean {
  for (const filter of filters) {
    const rel = relative(filter.dir, absPath);
    if (rel.startsWith('..') || rel === '') continue;
    const normalized = rel.split(sep).join('/') + (isDir ? '/' : '');
    if (filter.ig.ignores(normalized)) return true;
  }
  return false;
}

/**
 * Recursively walk a directory, collecting file paths while respecting
 * .gitignore files found along the way and the built-in exclude list.
 */
function walkDirectory(
  dir: string,
  projectDir: string,
  parentFilters: IgnoreFilter[],
  options: WalkOptions
): string[] {
  const files: string[] = [];

  // Load .gitignore from this directory (if any)
  const patterns = readGitignorePatterns(join(dir, '.gitignore'));
  const filters =
    patterns.length > 0 ? [...parentFilters, { dir, ig: ig().add(patterns) }] : parentFilters;

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const absPath = join(dir, entry.name);
    const relToProject = relative(projectDir, absPath).split(sep).join('/');
    const isDir = entry.isDirectory();

    // Check built-in excludes
    if (options.builtinIgnore.ignores(relToProject + (isDir ? '/' : ''))) continue;

    // Check gitignore filters
    if (isIgnoredByFilters(absPath, isDir, filters)) continue;

    if (isDir) {
      files.push(...walkDirectory(absPath, projectDir, filters, options));
    } else if (entry.isFile()) {
      if (isCredentialFile(absPath, relToProject) && !options.include.ignores(relToProject)) {
        options.onExclude?.(absPath);
        continue;
      }
      files.push(absPath);
    }
  }

  return files;
}

interface FileDep {
  dir: string;
  files: string[];
}

/**
 * Scan package.json for `file:` dependencies. For each one, walk the
 * referenced directory and collect its files. Returns a rewritten
 * package.json string with paths pointing to `.file-deps/<name>/` and
 * a map of the collected files — or null if there are no file deps.
 */
export function bundleFileDeps(
  projectDir: string,
  options?: TarballOptions
): null | { rewrittenPkg: string; rewrittenLock: null | string; fileDeps: Map<string, FileDep> } {
  const pkgPath = join(projectDir, 'package.json');
  if (!existsSync(pkgPath)) return null;

  const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8'));
  const fileDeps = new Map<string, FileDep>();
  // Track original relative path → new .file-deps path for lock file rewriting
  const pathRewrites = new Map<string, string>();

  for (const section of ['dependencies', 'devDependencies'] as const) {
    const deps = pkg[section] as Record<string, string> | undefined;
    if (!deps) continue;

    for (const [name, spec] of Object.entries(deps)) {
      if (!spec.startsWith('file:')) continue;

      const rawRelPath = spec.slice(5);
      const depDir = resolve(projectDir, rawRelPath);
      if (!existsSync(depDir)) {
        throw new Error(`file: dependency "${name}" points to "${depDir}" which does not exist`);
      }

      const ancestorFilters = collectAncestorFilters(depDir);
      const files = walkDirectory(depDir, depDir, ancestorFilters, {
        builtinIgnore: ig().add(ALWAYS_EXCLUDE),
        include: ig().add(options?.include ?? []),
        onExclude: options?.onExclude,
      });

      // Normalize the relative path (strip leading ./) to match lock file keys
      const normalizedRel = relative(projectDir, depDir).split(sep).join('/');
      const newPath = `.file-deps/${name}`;
      deps[name] = `file:${newPath}`;
      pathRewrites.set(normalizedRel, newPath);
      fileDeps.set(name, { dir: depDir, files });
    }
  }

  if (fileDeps.size === 0) return null;

  // Rewrite package-lock.json to match the new file: paths
  let rewrittenLock: null | string = null;
  const lockPath = join(projectDir, 'package-lock.json');
  if (existsSync(lockPath)) {
    const lock = JSON.parse(readFileSync(lockPath, 'utf-8'));
    const packages = lock.packages as Record<string, Record<string, unknown>> | undefined;
    if (packages) {
      const renames: [string, string][] = [];
      for (const [oldRel, newRel] of pathRewrites) {
        // Rewrite the package entry key (e.g. "packages/cache" → ".file-deps/@orkify/cache")
        if (packages[oldRel]) {
          renames.push([oldRel, newRel]);
        }
        // Rewrite node_modules link entries that resolve to the old path
        for (const [key, val] of Object.entries(packages)) {
          if (key.startsWith('node_modules/') && val.resolved === oldRel) {
            val.resolved = newRel;
          }
        }
      }
      for (const [oldKey, newKey] of renames) {
        packages[newKey] = packages[oldKey];
        delete packages[oldKey];
      }
      // Also rewrite any file: specifiers in nested dependencies
      for (const val of Object.values(packages)) {
        const deps = val.dependencies as Record<string, string> | undefined;
        if (!deps) continue;
        for (const [depName, depSpec] of Object.entries(deps)) {
          if (typeof depSpec === 'string' && depSpec.startsWith('file:')) {
            const rel = depSpec.slice(5);
            if (pathRewrites.has(rel)) {
              deps[depName] = `file:${pathRewrites.get(rel)}`;
            }
          }
        }
      }
    }
    rewrittenLock = JSON.stringify(lock, null, 2) + '\n';
  }

  return { rewrittenPkg: JSON.stringify(pkg, null, 2) + '\n', rewrittenLock, fileDeps };
}

/**
 * Create a tar.gz archive of the project directory.
 *
 * Walks the directory tree, respecting .gitignore files from the git root
 * all the way down into the project, plus a built-in exclude list
 * (node_modules, .git, .env, etc.).
 *
 * Any `file:` dependencies in package.json are bundled into the tarball
 * under `.file-deps/<name>/` and the paths are rewritten so `npm ci`
 * can resolve them on the deploy target.
 */
export interface TarballOptions {
  excludeSourceMaps?: boolean;
  /** Patterns of credential files to pack although they are left out by default. */
  include?: string[];
  /** Receives the path of every credential file that was left out. */
  onExclude?: (absPath: string) => void;
}

export async function createTarball(projectDir: string, options?: TarballOptions): Promise<string> {
  const artifactsDir = join(ORKIFY_HOME, 'tmp');
  mkdirSync(artifactsDir, { recursive: true });
  chmodSync(artifactsDir, 0o700); // An older version may have created it

  const tarPath = join(
    artifactsDir,
    `deploy-${Date.now()}-${randomBytes(4).toString('hex')}.tar.gz`
  );
  const ancestorFilters = collectAncestorFilters(projectDir);
  const excludes = options?.excludeSourceMaps ? [...ALWAYS_EXCLUDE, '*.map'] : ALWAYS_EXCLUDE;
  const files = walkDirectory(projectDir, projectDir, ancestorFilters, {
    builtinIgnore: ig().add(excludes),
    include: ig().add(options?.include ?? []),
    onExclude: options?.onExclude,
  });

  // Check for file: deps to bundle
  const bundle = bundleFileDeps(projectDir, options);

  const p = pack();
  const gzip = createGzip();
  const output = createWriteStream(tarPath, { flags: 'wx', mode: 0o600 });

  const done = pipeline(p, gzip, output);

  /** Everything goes through here: whoever gets the artifact must not be able to sign one. */
  const add = (
    header: Partial<Header> & Pick<Header, 'name'>,
    content: Buffer,
    source = header.name
  ) => {
    if (containsSignKey(content)) {
      throw new Error(
        `${source} contains a private key for signed deploys, which must not leave this computer. ` +
          'Move it out of the project, or add the file to .gitignore'
      );
    }
    p.entry({ ...header, size: content.length }, content);
  };

  try {
    for (const file of files) {
      const rel = relative(projectDir, file).split(sep).join('/');

      // Skip package.json and package-lock.json if we need to rewrite them
      if (
        bundle &&
        (rel === 'package.json' || (rel === 'package-lock.json' && bundle.rewrittenLock))
      )
        continue;

      const stat = statSync(file);
      add({ name: rel, mode: stat.mode, mtime: stat.mtime }, readFileSync(file));
    }

    if (bundle) {
      // Add rewritten package.json
      add({ name: 'package.json' }, Buffer.from(bundle.rewrittenPkg));

      // Add rewritten package-lock.json
      if (bundle.rewrittenLock) {
        add({ name: 'package-lock.json' }, Buffer.from(bundle.rewrittenLock));
      }

      // Add bundled file: dep contents
      for (const [name, dep] of bundle.fileDeps) {
        for (const file of dep.files) {
          const rel = relative(dep.dir, file).split(sep).join('/');
          const stat = statSync(file);
          const target = `.file-deps/${name}/${rel}`;
          add({ name: target, mode: stat.mode, mtime: stat.mtime }, readFileSync(file), file);
        }
      }
    }

    p.finalize();
    await done;
  } catch (err) {
    p.destroy();
    await done.catch(() => {});
    rmSync(tarPath, { force: true });
    throw err;
  }

  return tarPath;
}
