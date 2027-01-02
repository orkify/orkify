import chalk from 'chalk';
import { Command } from 'commander';
import { execFileSync, execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import type { DeployLocalPayload, DeploySettings } from '../../types/index.js';
import {
  IPC_DEPLOY_TIMEOUT,
  IPCMessageType,
  ORKIFY_CONFIG_FILE,
  ORKIFY_HOME,
  TELEMETRY_DEFAULT_API_HOST,
} from '../../constants.js';
import {
  collectGitMetadata,
  getOrkifyConfig,
  interactiveConfig,
  readPackageJson,
  saveOrkifyConfig,
} from '../../deploy/config.js';
import { parseEnvFile } from '../../deploy/env.js';
import { generateKeys, parseSignKey, signArtifact } from '../../deploy/signing.js';
import { createTarball } from '../../deploy/tarball.js';
import { daemonClient } from '../../ipc/DaemonClient.js';
import { mkdirPrivate, PRIVATE_FILE_MODE } from '../../private-files.js';
import { printable, printableLog, printableMessage } from '../../sanitize.js';

export const deployCommand = new Command('deploy').description('Deployment commands');

deployCommand
  .command('upload [dir]')
  .description('Upload a build artifact for deployment (default: current directory)')
  .option('--interactive', 'Force interactive config prompts')
  .option('--api-key <key>', 'API key (or ORKIFY_API_KEY env)')
  .option('--api-host <url>', 'API host (or ORKIFY_API_HOST env)')
  .option(
    '--npm-version-patch',
    'Bump package.json patch version before upload (e.g. 1.0.0 → 1.0.1). Runs no version scripts'
  )
  .option('--no-sourcemaps', 'Exclude .map files from the artifact')
  .option(
    '--signing-key-file <path>',
    'Private key that signs the artifact (required, or ORKIFY_DEPLOY_SIGNING_KEY env)'
  )
  .action(async (dir: string | undefined, options) => {
    try {
      const signKey = takeSigningKey(options.signingKeyFile);
      const projectDir = resolve(dir ?? process.cwd());
      const apiKey = options.apiKey || process.env.ORKIFY_API_KEY;
      const apiHost = options.apiHost || process.env.ORKIFY_API_HOST || TELEMETRY_DEFAULT_API_HOST;

      if (!apiKey) {
        console.error(chalk.red('✗ API key required. Set ORKIFY_API_KEY or use --api-key'));
        process.exit(1);
      }

      if (!existsSync(resolve(projectDir, 'package.json'))) {
        console.error(chalk.red('✗ No package.json found in ' + printable(projectDir)));
        process.exit(1);
      }

      // 1. Get or create orkify.yml config
      let config = getOrkifyConfig(projectDir);

      if (!config || !config.processes?.length || options.interactive) {
        config = await interactiveConfig(projectDir);
        saveOrkifyConfig(projectDir, config);
        console.log(chalk.green(`✓ Deploy config saved to ${ORKIFY_CONFIG_FILE}`));
      }

      if (!config.deploy) {
        console.error(
          chalk.red(`✗ No deploy section found in ${ORKIFY_CONFIG_FILE}. Run with --interactive`)
        );
        process.exit(1);
      }

      if (!config.processes?.length) {
        console.error(
          chalk.red(`✗ No processes defined in ${ORKIFY_CONFIG_FILE}. Run with --interactive`)
        );
        process.exit(1);
      }

      // 2. Bump patch version if requested
      if (options.npmVersionPatch) {
        const current = (readPackageJson(projectDir).version as string) || '0.0.0';
        // A shell, because npm is a .cmd file on Windows. The command is constant.
        // Next to the signing key, no script of the project may run.
        execSync('npm version patch --no-git-tag-version --ignore-scripts', {
          cwd: projectDir,
          stdio: 'pipe',
        });
        const bumped = (readPackageJson(projectDir).version as string) || current;
        console.log(chalk.dim(`  version: ${printable(current)} → ${printable(bumped)}`));
      }

      // 3. Collect git metadata
      const gitMeta = collectGitMetadata(projectDir);
      if (gitMeta.gitSha) {
        console.log(
          chalk.dim(
            `  git: ${printable(gitMeta.gitBranch ?? 'detached')} ${gitMeta.gitSha.slice(0, 7)}`
          )
        );
      }

      // 4. Create tarball
      const excludeSourceMaps = options.sourcemaps === false || config.deploy?.sourcemaps === false;
      console.log('Creating artifact...');
      const tarPath = await packProject(projectDir, config.deploy, excludeSourceMaps);
      try {
        const tarStat = statSync(tarPath);
        const sizeStr = formatSize(tarStat.size);
        console.log(chalk.dim(`  ${sizeStr}`));

        // 5. Compute SHA-256
        const sha256 = await computeSha256(tarPath);

        // 6. Request upload URL
        console.log('Uploading...');
        const pkg = readPackageJson(projectDir);
        const uploadResp = await fetch(`${apiHost}/api/v1/deploy/upload`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            sha256,
            sizeBytes: tarStat.size,
            filename: `${(pkg.name as string) || 'artifact'}.tar.gz`,
            gitSha: gitMeta.gitSha,
            gitBranch: gitMeta.gitBranch,
            gitAuthor: gitMeta.gitAuthor,
            gitMessage: gitMeta.gitMessage,
            deployConfig: config.deploy,
            signature: signArtifact(signKey, { sha256, sizeBytes: tarStat.size }),
          }),
        });

        if (!uploadResp.ok) {
          const msg = await parseErrorBody(uploadResp);
          throw new Error(`Artifact upload failed: ${msg}`);
        }

        const { artifactId, uploadUrl, version, signed } = (await uploadResp.json()) as {
          artifactId: string;
          signed?: boolean;
          uploadUrl: string;
          version: number;
        };

        // 7. Upload tarball to pre-signed URL
        const tarBuffer = readFileSync(tarPath);
        const putResp = await fetch(uploadUrl, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/gzip',
            'Content-Length': String(tarStat.size),
          },
          body: tarBuffer,
        });

        if (!putResp.ok) {
          const msg = await parseErrorBody(putResp);
          throw new Error(`Artifact storage failed: ${msg}`);
        }

        // 8. Confirm upload
        const confirmResp = await fetch(`${apiHost}/api/v1/deploy/upload/${artifactId}/confirm`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
        });

        if (!confirmResp.ok) {
          const msg = await parseErrorBody(confirmResp);
          throw new Error(`Artifact confirmation failed: ${msg}`);
        }

        console.log(
          chalk.green(
            `✓ Artifact v${printable(version)} uploaded (${sizeStr}, ${sha256.slice(0, 12)}...)`
          )
        );
        const { name, fingerprint } = parseSignKey(signKey);
        console.log(chalk.dim(`  Signed as ${name} (${fingerprint})`));
        if (signed !== true) {
          console.log(
            chalk.yellow(
              '  Warning: the dashboard did not keep the signature. Servers will refuse this artifact'
            )
          );
        }
      } finally {
        rmSync(tarPath, { force: true });
      }
    } catch (err) {
      console.error(chalk.red(`✗ Error: ${printableMessage((err as Error).message)}`));
      process.exit(1);
    }
  });

deployCommand
  .command('keygen <name>')
  .description('Create a key pair for signed deploys, named after the project')
  .action((name: string) => {
    try {
      const { signKey, verifyKey } = generateKeys(name);
      const dir = join(ORKIFY_HOME, 'signing-keys');
      const file = join(dir, `${name}.key`);
      mkdirPrivate(ORKIFY_HOME);
      mkdirPrivate(dir);
      try {
        writeFileSync(file, `${signKey}\n`, { flag: 'wx', mode: PRIVATE_FILE_MODE });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        throw new Error(`${file} exists already. Move it away first to create a new key`, {
          cause: err,
        });
      }
      const lines = [
        chalk.green(`✓ Created the key pair "${name}" (${parseSignKey(signKey).fingerprint})`),
        '',
        'Private key, it signs your artifacts. Keep it out of the project and off your servers:',
        `  ${printable(file)}`,
        '  In CI, store its content as the secret ORKIFY_DEPLOY_SIGNING_KEY for `orkify deploy upload`',
        '',
        'Public key, it checks them. On each server, add this line to the environment of orkify',
        '(e.g. /etc/orkify/env, or /etc/orkify/<user>.env with mode 600 if there are several users) and restart the service:',
        `  ORKIFY_DEPLOY_VERIFY_KEYS=${verifyKey}`,
        '',
        'A systemd unit from before 1.4.0 ignores /etc/orkify/<user>.env until you add the line',
        '  EnvironmentFile=-/etc/orkify/%i.env',
        '',
        'Until then, the server refuses all deploys from the dashboard. Afterwards, check that',
        '~/.orkify/daemon.log on the server says "need a signature of" with the fingerprint above.',
      ];
      console.log(lines.join('\n'));
    } catch (err) {
      console.error(chalk.red(`✗ Error: ${printableMessage((err as Error).message)}`));
      process.exit(1);
    }
  });

deployCommand
  .command('pack [dir]')
  .description('Create a deploy tarball without uploading')
  .option('--output <path>', 'Output tarball path')
  .option('--interactive', 'Force interactive config prompts')
  .option('--no-sourcemaps', 'Exclude .map files from the artifact')
  .action(
    async (
      dir: string | undefined,
      options: { output?: string; interactive?: boolean; sourcemaps?: boolean }
    ) => {
      try {
        const projectDir = resolve(dir ?? process.cwd());

        let config = getOrkifyConfig(projectDir);

        if (!config || !config.processes?.length || options.interactive) {
          config = await interactiveConfig(projectDir);
          saveOrkifyConfig(projectDir, config);
          console.log(chalk.green(`✓ Deploy config saved to ${ORKIFY_CONFIG_FILE}`));
        }

        if (!existsSync(join(projectDir, ORKIFY_CONFIG_FILE))) {
          console.error(
            chalk.red(`✗ ${ORKIFY_CONFIG_FILE} not found. Run with --interactive to create one.`)
          );
          process.exit(1);
        }

        const excludeMaps = options.sourcemaps === false || config?.deploy?.sourcemaps === false;
        console.log('Creating artifact...');
        const tarPath = await packProject(projectDir, config?.deploy, excludeMaps);

        let finalPath = tarPath;
        if (options.output) {
          finalPath = resolve(options.output);
          renameSync(tarPath, finalPath);
        }

        const tarStat = statSync(finalPath);
        const sha256 = await computeSha256(finalPath);

        console.log(
          chalk.green(
            `✓ Created: ${printable(finalPath)} (${formatSize(tarStat.size)}, sha256: ${sha256.slice(0, 12)}...)`
          )
        );
      } catch (err) {
        console.error(chalk.red(`✗ Error: ${printableMessage((err as Error).message)}`));
        process.exit(1);
      }
    }
  );

deployCommand
  .command('local <tarball>')
  .description('Deploy from a local tarball')
  .option('--env-file <path>', 'Load env vars from file')
  .action(async (tarball: string, options: { envFile?: string }) => {
    try {
      const tarballPath = resolve(tarball);

      if (!existsSync(tarballPath)) {
        console.error(chalk.red(`✗ Tarball not found: ${printable(tarballPath)}`));
        process.exit(1);
      }

      // Extract orkify.yml from tarball to read deploy config
      const tmpDir = mkdtempSync(join(tmpdir(), 'orkify-local-'));
      try {
        execFileSync('tar', ['xzf', tarballPath, '-C', tmpDir, ORKIFY_CONFIG_FILE], {
          stdio: 'pipe',
        });
      } catch {
        rmSync(tmpDir, { recursive: true, force: true });
        console.error(
          chalk.red(`✗ Tarball is not a valid orkify package: ${ORKIFY_CONFIG_FILE} not found`)
        );
        process.exit(1);
      }

      const config = getOrkifyConfig(tmpDir);
      rmSync(tmpDir, { recursive: true, force: true });

      if (!config?.deploy) {
        console.error(chalk.red(`✗ No deploy section found in ${ORKIFY_CONFIG_FILE}`));
        process.exit(1);
      }

      // Parse env file if provided
      let env: Record<string, string> | undefined;
      if (options.envFile) {
        const envPath = resolve(options.envFile);
        if (!existsSync(envPath)) {
          console.error(chalk.red(`✗ Env file not found: ${printable(envPath)}`));
          process.exit(1);
        }
        env = parseEnvFile(readFileSync(envPath, 'utf-8'));
      }

      console.log(`Deploying ${printable(tarballPath)}...`);

      const payload: DeployLocalPayload = {
        tarballPath,
        deployConfig: config.deploy,
        env,
      };

      const response = await daemonClient.requestWithProgress(
        IPCMessageType.DEPLOY_LOCAL,
        payload as never,
        (data) => {
          const { phase, output } = data as { output?: string; phase?: string };
          if (phase) console.log(chalk.dim(`  → ${printable(phase)}`));
          else if (output) console.log(chalk.dim(`    ${printableLog(output)}`));
        },
        IPC_DEPLOY_TIMEOUT
      );

      if (response.success) {
        console.log(chalk.green('✓ Deploy complete'));
      } else {
        console.error(chalk.red(`✗ Deploy failed: ${printableMessage(response.error)}`));
        process.exit(1);
      }
    } catch (err) {
      console.error(chalk.red(`✗ Error: ${printableMessage((err as Error).message)}`));
      process.exit(1);
    } finally {
      daemonClient.disconnect();
    }
  });

function readKeyFile(file: string): string {
  try {
    return readFileSync(resolve(file), 'utf-8');
  } catch (err) {
    // Without the path, which can be the key itself by mistake, and ends up in a CI log
    const { code } = err as NodeJS.ErrnoException;
    throw new Error(`The file of --signing-key-file cannot be read (${code})`, { cause: err });
  }
}

/**
 * The key to sign with. Throws if there is none, as servers refuse what is not signed.
 * Removes it from the environment that git and npm get. That is no protection from code
 * that wants the key: the system still shows how this process was started. Such code must
 * not run here at all, see the README.
 */
function takeSigningKey(file: string | undefined): string {
  const fromEnv = process.env.ORKIFY_DEPLOY_SIGNING_KEY;
  delete process.env.ORKIFY_DEPLOY_SIGNING_KEY;
  const value = file === undefined ? fromEnv : readKeyFile(file);
  // CI passes a secret that does not exist as an empty variable
  if (!value?.trim()) {
    throw new Error(
      'No signing key, and servers only run signed artifacts. Create a key pair once with ' +
        '"orkify deploy keygen <project>", then set ORKIFY_DEPLOY_SIGNING_KEY or use --signing-key-file'
    );
  }
  try {
    parseSignKey(value);
  } catch (err) {
    throw new Error(`The signing key cannot be used. ${(err as Error).message}`, { cause: err });
  }
  return value;
}

/** Create the artifact and say which files were left out of it. */
async function packProject(
  projectDir: string,
  deploy: DeploySettings | undefined,
  excludeSourceMaps: boolean
): Promise<string> {
  const excluded: string[] = [];
  const tarPath = await createTarball(projectDir, {
    excludeSourceMaps,
    include: deploy?.include,
    onExclude: (file) => excluded.push(relative(projectDir, file)),
  });
  if (excluded.length > 0) {
    console.log(chalk.yellow('  Left out, because these files can hold credentials:'));
    for (const file of excluded) console.log(chalk.yellow(`    ${printable(file)}`));
    console.log(
      chalk.yellow(`  To ship one anyway, add it to deploy.include in ${ORKIFY_CONFIG_FILE}`)
    );
  }
  return tarPath;
}

export async function parseErrorBody(resp: Response): Promise<string> {
  try {
    const json = (await resp.json()) as { error?: string };
    if (json.error) return json.error;
  } catch {
    // Not JSON — fall through to text
  }
  return `${resp.status} ${resp.statusText}`;
}

export function formatSize(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
}

export async function computeSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}
