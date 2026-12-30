import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import type { Orchestrator } from '../daemon/Orchestrator.js';
import type { TelemetryReporter } from '../telemetry/TelemetryReporter.js';
import type {
  DeployCommand,
  DeployOptions,
  DeploySettings,
  DeployStatus,
  TelemetryConfig,
} from '../types/index.js';
import {
  DEPLOY_CRASH_WINDOW_DEFAULT,
  DEPLOY_EXTRACT_TIMEOUT,
  ORKIFY_DEPLOYS_DIR,
} from '../constants.js';
import { isCrash, type WorkerExit } from '../daemon/worker-exit.js';
import { detectFramework } from '../detect/framework.js';
import { ensurePrivateDir } from '../private-files.js';
import { printable, printableMessage } from '../sanitize.js';
import { parseSecrets, requestDeployApi } from './api.js';
import { type CommandEnv, commandEnv } from './command-env.js';
import { getOrkifyConfig } from './config.js';
import { downloadArtifact } from './download.js';
import {
  type DeployMeta,
  readCurrentLink,
  recordLastDeployed,
  releaseEnv,
  swapSymlink,
  writeDeployMeta,
} from './release.js';
import { REMOTE_DEPLOYS_OFF, remoteDeploysOff } from './remote-deploys.js';
import { refuseBlockedEnv } from './secret-env.js';
import { stashNextSourceMaps } from './sourcemaps.js';

/**
 * `NEXT_DEPLOYMENT_ID` for a deploy: `v{version}-{artifact8}-{deployTime36}`.
 * Unique per deploy — a redeploy of the same artifact rebuilds and can produce
 * new chunk hashes, so it must not share Next's skew protection or the
 * deployment-scoped cache entries (`@orkify/next`) of the previous deploy.
 */
export function nextDeploymentId(version: number, artifactId: string, now = Date.now()): string {
  return `v${version}-${artifactId.slice(0, 8)}-${now.toString(36)}`;
}

/** Whether the deploy moves Next.js browser source maps off the public path. */
export function shouldStashSourceMaps(isNext: boolean, deploy: DeploySettings): boolean {
  return isNext && deploy.publicSourceMaps !== true;
}

export class DeployExecutor {
  private config: TelemetryConfig;
  private orchestrator: Orchestrator;
  private telemetry: TelemetryReporter;
  private cmd: DeployCommand;
  private options: DeployOptions;
  private buildLog = '';
  private buildLogLines: string[] = [];
  private nextDeploymentId: string | undefined;
  private onProgress?: (phase: string, error?: string) => void;
  private onOutput?: (line: string) => void;

  constructor(
    config: TelemetryConfig,
    orchestrator: Orchestrator,
    telemetry: TelemetryReporter,
    cmd: DeployCommand,
    options?: DeployOptions
  ) {
    this.config = config;
    this.orchestrator = orchestrator;
    this.telemetry = telemetry;
    this.cmd = cmd;
    this.options = options ?? {};
  }

  setProgressCallback(cb: (phase: string, error?: string) => void): void {
    this.onProgress = cb;
  }

  setOutputCallback(cb: (line: string) => void): void {
    this.onOutput = cb;
  }

  async execute(): Promise<{ success: boolean; error?: string }> {
    const deployConfig = this.cmd.deployConfig;
    const deploysDir = this.options.deploysDir ?? ORKIFY_DEPLOYS_DIR;
    const releaseName = this.options.localTarball
      ? `local-${this.cmd.version}`
      : `${this.cmd.version}-${this.cmd.artifactId.slice(0, 8)}`;
    const releasesDir = join(deploysDir, 'releases');
    const releaseDir = join(releasesDir, releaseName);
    const currentLink = join(deploysDir, 'current');
    const tarPath = join(releasesDir, `v${this.cmd.version}.tar.gz`);

    try {
      ensurePrivateDir(releasesDir);

      // 1. Fetch secrets. First, so that a failure leaves the releases untouched.
      this.reportPhase('downloading');
      const secrets = this.options.secrets ?? (await this.fetchSecrets(this.cmd.downloadToken));

      // 2. Download or copy local tarball
      if (this.options.localTarball) {
        copyFileSync(this.options.localTarball, tarPath);
      } else {
        await this.download(this.cmd.downloadUrl, tarPath);
        await this.verifySha256(tarPath, this.cmd.sha256);
      }

      // Until this deploy succeeded, a restore brings back the current release
      const previousDir = readCurrentLink(currentLink);
      if (previousDir) recordLastDeployed(deploysDir, previousDir);

      // 3. Extract
      this.reportPhase('extracting');
      const isNewDir = mkdirSync(releaseDir, { recursive: true }) !== undefined;
      try {
        await this.extract(tarPath, releaseDir);
      } catch (err) {
        // The same artifact deployed again has the same folder, and can be running
        if (isNewDir) rmSync(releaseDir, { recursive: true, force: true, maxRetries: 5 });
        throw err;
      }
      unlinkSync(tarPath);

      // 3b. Detect Next.js for version skew protection
      if (detectFramework(releaseDir) === 'nextjs') {
        this.nextDeploymentId = nextDeploymentId(this.cmd.version, this.cmd.artifactId);
      }

      // 3c. Write deploy metadata (used by restore to identify the current release,
      // and by a rollback to run it with its own deployment id)
      const meta: DeployMeta = {
        version: this.cmd.version,
        artifactId: this.cmd.artifactId,
        nextDeploymentId: this.nextDeploymentId,
        deployed: false,
        hasSecrets: Object.keys(secrets).length > 0,
      };
      writeDeployMeta(releaseDir, meta);

      // 4. Install + 5. Build. Which secrets they get is read before either runs, because
      // the code of a dependency could change orkify.yml. It comes from the release, not
      // from the command: the dashboard cannot ask for more.
      const { installSecrets, buildSecrets } = getOrkifyConfig(releaseDir)?.deploy ?? {};
      const settings = { ...deployConfig, installSecrets, buildSecrets };
      const installEnv = this.stepEnv('install', settings, secrets);
      const buildEnv = this.stepEnv('build', settings, secrets);

      if (!this.options.skipInstall) {
        this.checkStillAllowed();
        this.reportPhase('installing');
        await this.runStep('install', deployConfig.install, releaseDir, installEnv);
      }

      if (!this.options.skipBuild && deployConfig.build) {
        this.checkStillAllowed();
        this.reportPhase('building');
        await this.runStep('build', deployConfig.build, releaseDir, buildEnv);
      }

      // 5b. Take Next.js browser source maps off the public /_next/static path
      // (opt out with `deploy.publicSourceMaps: true`). The daemon resolves
      // browser stacks from the private copy.
      if (shouldStashSourceMaps(this.nextDeploymentId !== undefined, deployConfig)) {
        const stashed = stashNextSourceMaps(releaseDir);
        if (stashed > 0) {
          console.log(`[deploy] Moved ${stashed} browser source map(s) out of .next/static`);
        }
      }

      // 6. Swap symlink
      this.checkStillAllowed();
      this.reportPhase('reloading');
      swapSymlink(currentLink, releaseDir);

      // 7. Reconcile processes
      let failure = await this.activateRelease(currentLink, secrets);
      let problem: string | undefined;

      // 8. Health checks, and the crash window, which starts at the same time
      if (!failure) {
        let stable = Promise.resolve(true);
        if (!this.options.skipMonitor) {
          this.reportPhase('monitoring');
          const crashWindow = deployConfig.crashWindow ?? DEPLOY_CRASH_WINDOW_DEFAULT;
          stable = this.monitorCrashWindow(crashWindow);
        }
        failure = (await this.orchestrator.findUnhealthy()).join(', ');
        if (!failure && !(await stable)) problem = 'Workers crashed within monitoring window';
      }
      if (failure) problem = `New version failed to start: ${failure}`;

      if (problem) {
        if (!previousDir || !existsSync(previousDir)) {
          const msg = `${problem} and no previous version to rollback to`;
          this.reportPhase('failed', msg);
          return { success: false, error: msg };
        }

        swapSymlink(currentLink, previousDir);
        const stuck =
          (await this.activateRelease(currentLink, secrets)) ||
          (await this.orchestrator.findUnhealthy()).join(', ');
        if (stuck) problem += `; previous version failed to reload: ${stuck}`;
        this.reportPhase('rolled_back', problem);
        return { success: false, error: `${problem}, rolled back` };
      }

      // 9. Success
      writeDeployMeta(releaseDir, { ...meta, deployed: true });
      recordLastDeployed(deploysDir, releaseDir);
      try {
        await this.orchestrator.refreshSnapshot();
      } catch (err) {
        console.error(`[deploy] Could not update the snapshot: ${(err as Error).message}`);
      }
      this.reportPhase('success');

      // 10. Cleanup old releases (preserve the previous version for rollback)
      this.cleanupOldReleases(releasesDir, 3, [releaseDir, previousDir]);
      return { success: true };
    } catch (err) {
      rmSync(tarPath, { force: true });
      const message = (err as Error).message;
      this.reportPhase('failed', message);
      return { success: false, error: message };
    }
  }

  /** Remote deploys can be turned off while one runs. After the swap, it is completed. */
  private checkStillAllowed(): void {
    if (!this.options.localTarball && remoteDeploysOff()) {
      throw new Error(`Deploy stopped: ${REMOTE_DEPLOYS_OFF}`);
    }
  }

  private reportPhase(phase: DeployStatus['phase'], error?: string): void {
    console.log(`[deploy] v${this.cmd.version}: ${phase}${error ? ` — ${error}` : ''}`);
    this.onProgress?.(phase, error);

    if (this.options.skipTelemetry) return;

    const status: DeployStatus = {
      deployId: this.cmd.deployId,
      targetId: this.cmd.targetId,
      phase,
      buildLog: this.buildLog.slice(-5000),
      error,
    };
    this.telemetry.setDeployStatus(status);

    // Emit deploy lifecycle events for SSE streaming.
    // Fields must be nested inside `details` so they survive Zod parsing
    // on the ingest endpoint and end up in the ClickHouse details column.
    if (phase === 'downloading') {
      this.telemetry.emitEvent('process:deploy-started', 'deploy', {
        details: { deployId: this.cmd.deployId, targetId: this.cmd.targetId },
      });
    } else if (phase === 'success') {
      this.telemetry.emitEvent('process:deploy-finished', 'deploy', {
        details: { deployId: this.cmd.deployId, targetId: this.cmd.targetId },
      });
    } else if (phase === 'failed' || phase === 'rolled_back') {
      this.telemetry.emitEvent('process:deploy-failed', 'deploy', {
        details: {
          deployId: this.cmd.deployId,
          targetId: this.cmd.targetId,
          error: error ?? phase,
        },
      });
    }
  }

  private download(url: string, destPath: string): Promise<void> {
    return downloadArtifact(url, destPath, this.cmd.sizeBytes);
  }

  private async verifySha256(filePath: string, expected: string): Promise<void> {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    for await (const chunk of stream) {
      hash.update(chunk);
    }
    const actual = hash.digest('hex');
    if (actual !== expected) {
      throw new Error(
        `SHA-256 mismatch: expected ${expected.slice(0, 12)}..., got ${actual.slice(0, 12)}...`
      );
    }
  }

  /** Runs beside the daemon, which has to answer requests in the meantime. */
  private extract(tarPath: string, destDir: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn('tar', ['xzf', tarPath, '-C', destDir], {
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      const fail = (reason: string) => {
        clearTimeout(timer);
        reject(new Error(`Could not extract the artifact: ${reason}`));
      };

      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, DEPLOY_EXTRACT_TIMEOUT);

      // tar can print a line for every file. The reason for a failure comes last.
      let output = '';
      child.stderr.on('data', (data: Buffer) => {
        output = (output + data.toString()).slice(-1000);
      });

      child.on('error', (err) => fail(err.message));
      // Not `close`: that also waits for a decompressor tar has started
      child.on('exit', () => {
        if (timedOut) fail(`not complete after ${DEPLOY_EXTRACT_TIMEOUT / 1000} s`);
      });
      child.on('close', (code, signal) => {
        if (code !== 0) {
          fail(printableMessage(output.trim()) || `tar ended with ${signal ?? `code ${code}`}`);
          return;
        }
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /** Throws when the secrets are unknown: a release must not start without them. */
  private async fetchSecrets(token: string): Promise<Record<string, string>> {
    let secrets: Record<string, string>;
    try {
      const body = await requestDeployApi(`${this.config.apiHost}/api/v1/deploy/secrets`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      secrets = parseSecrets(body);
    } catch (err) {
      throw new Error(`Could not fetch the project secrets: ${(err as Error).message}`, {
        cause: err,
      });
    }
    refuseBlockedEnv(secrets);
    return secrets;
  }

  private stepEnv(
    step: 'build' | 'install',
    settings: DeploySettings,
    secrets: Record<string, string>
  ): CommandEnv {
    const result = commandEnv(step, settings, secrets, process.env);
    if (this.nextDeploymentId === undefined) return result;

    // Next.js puts both into the build and needs the same values at runtime. For the ID,
    // that is what releaseEnv() uses: a secret or the generated one, not the server's.
    const { env } = result;
    if (!settings.buildEnv?.NEXT_DEPLOYMENT_ID) {
      env.NEXT_DEPLOYMENT_ID = secrets.NEXT_DEPLOYMENT_ID || this.nextDeploymentId;
    }
    const actionsKey = 'NEXT_SERVER_ACTIONS_ENCRYPTION_KEY';
    const value = secrets[actionsKey] || process.env[actionsKey];
    if (step === 'build' && value) env[actionsKey] ||= value;
    const isLeft = (name: string) => !Object.hasOwn(env, name);
    return {
      ...result,
      withheldSecrets: result.withheldSecrets.filter(isLeft),
      withheldServer: result.withheldServer.filter(isLeft),
    };
  }

  /** Run the install or build command with the secrets that orkify.yml lists for it. */
  private async runStep(
    step: 'build' | 'install',
    cmd: string,
    releaseDir: string,
    { env, missing, withheldSecrets, withheldServer }: CommandEnv
  ): Promise<void> {
    const list = `deploy.${step}Secrets in orkify.yml`;
    const names = (all: string[]) => all.map(printable).join(', ');
    const hints: string[] = [];
    if (missing.length > 0) hints.push(`Listed in ${list}, but not set: ${names(missing)}`);
    if (withheldSecrets.length > 0) {
      hints.push(
        `Not passed to ${step}: ${names(withheldSecrets)}. If it needs one, add it to ${list}`
      );
    }
    if (withheldServer.length > 0) {
      // Without the names, because this goes to the dashboard
      const count = withheldServer.length;
      hints.push(
        `${count} variable${count === 1 ? '' : 's'} of the server not passed to ${step}, ` +
          `named in ~/.orkify/daemon.log`
      );
      console.log(`[deploy] Server variables not passed to ${step}: ${names(withheldServer)}`);
    }
    await this.runCommand(cmd, releaseDir, env, hints);
    // Last, because the dashboard gets the end of the log. A build can work without a
    // value and still be wrong, e.g. a page that was rendered without its URL.
    for (const hint of hints) this.note(hint);
  }

  /** A line of our own in the output of the install and build commands. */
  private note(line: string): void {
    const text = `[orkify] ${line}`;
    this.buildLogLines.push(text);
    this.buildLog = this.buildLogLines.join('\n');
    this.onOutput?.(text);
  }

  private async runCommand(
    cmd: string,
    cwd: string,
    env: Record<string, string>,
    hints: string[]
  ): Promise<void> {
    // A shell by design: install and build are command lines from orkify.yml
    return new Promise((resolve, reject) => {
      const isWin = process.platform === 'win32';
      const child = spawn(isWin ? 'cmd.exe' : 'sh', isWin ? ['/c', cmd] : ['-c', cmd], {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const capture = (data: Buffer) => {
        const text = data.toString();
        this.buildLogLines.push(...text.split('\n'));
        if (this.buildLogLines.length > 1000) {
          this.buildLogLines.splice(0, this.buildLogLines.length - 1000);
        }
        this.buildLog = this.buildLogLines.join('\n');
        if (this.onOutput) {
          for (const line of text.split('\n')) {
            if (line.trim()) this.onOutput(line);
          }
        }
      };

      child.stdout?.on('data', capture);
      child.stderr?.on('data', capture);

      child.on('exit', (code) => {
        if (code === 0) resolve();
        else {
          const problem = `Command "${cmd}" exited with code ${code}`;
          reject(new Error([problem, ...hints, this.buildLog].join('\n')));
        }
      });

      child.on('error', reject);
    });
  }

  private async monitorCrashWindow(windowSeconds: number): Promise<boolean> {
    return new Promise((resolve) => {
      let settled = false;

      const onExit = (data: WorkerExit) => {
        if (!settled && isCrash(data)) {
          settled = true;
          clearTimeout(timer);
          this.orchestrator.removeListener('worker:exit', onExit);
          resolve(false);
        }
      };

      this.orchestrator.on('worker:exit', onExit);

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.orchestrator.removeListener('worker:exit', onExit);
          resolve(true);
        }
      }, windowSeconds * 1000);
      timer.unref();
    });
  }

  /**
   * Switch the processes to the release behind `current`. Returns what failed, or an
   * empty string. An error counts as well: some processes can run the release already.
   */
  private async activateRelease(
    currentLink: string,
    secrets: Record<string, string>
  ): Promise<string> {
    try {
      return (await this.reconcileProcesses(currentLink, secrets)).join(', ');
    } catch (err) {
      return (err as Error).message || 'unknown error';
    }
  }

  /** Returns the names of processes that could not be reloaded. */
  private async reconcileProcesses(
    currentLink: string,
    secrets: Record<string, string>
  ): Promise<string[]> {
    const fileConfig = getOrkifyConfig(currentLink);
    if (!fileConfig?.processes?.length) {
      throw new Error('No processes defined in orkify.yml');
    }
    const configs = fileConfig.processes;

    // Resolve script paths relative to currentLink and set cwd
    const resolvedConfigs = configs.map((config) => ({
      ...config,
      script: join(currentLink, config.script),
      cwd: currentLink,
    }));

    const result = await this.orchestrator.reconcile(
      resolvedConfigs,
      releaseEnv(currentLink, secrets)
    );

    if (result.started.length > 0) {
      console.log(`[deploy] Started: ${result.started.join(', ')}`);
    }
    if (result.reloaded.length > 0) {
      console.log(`[deploy] Reloaded: ${result.reloaded.join(', ')}`);
    }
    if (result.deleted.length > 0) {
      console.log(`[deploy] Deleted: ${result.deleted.join(', ')}`);
    }
    if (result.failed.length > 0) {
      console.error(`[deploy] Failed to reload: ${result.failed.join(', ')}`);
    }
    return result.failed;
  }

  private cleanupOldReleases(
    releasesDir: string,
    keep: number,
    preserveDirs: Array<null | string>
  ): void {
    try {
      const entries = readdirSync(releasesDir)
        .filter((e) => statSync(join(releasesDir, e)).isDirectory())
        .sort((a, b) => {
          // Sort by directory mtime descending (newest first)
          const mtimeA = statSync(join(releasesDir, a)).mtimeMs;
          const mtimeB = statSync(join(releasesDir, b)).mtimeMs;
          return mtimeB - mtimeA;
        });

      for (const entry of entries.slice(keep)) {
        const dir = join(releasesDir, entry);
        // Never delete the running release (its folder can be old after a redeploy)
        // or the previous one — it's the rollback target
        if (preserveDirs.includes(dir)) continue;
        rmSync(dir, { recursive: true, force: true });
      }
    } catch {
      // Ignore cleanup errors
    }
  }
}
