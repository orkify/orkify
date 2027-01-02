import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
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
  DEPLOY_DOWNLOAD_TIMEOUT,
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
  findLastDeployed,
  readCurrentLink,
  readDeployMeta,
  recordLastDeployed,
  releaseEnv,
  swapSymlink,
  writeDeployMeta,
} from './release.js';
import { REMOTE_DEPLOYS_OFF, remoteDeploysOff } from './remote-deploys.js';
import { refuseBlockedEnv } from './secret-env.js';
import { recordDeploy, refuseOldArtifact, touchHistory } from './signed-history.js';
import { type SignedArtifact, verifyArtifact } from './signing.js';
import { stashNextSourceMaps } from './sourcemaps.js';
import { trustedKeys } from './verify-keys.js';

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

let turn: Promise<unknown> = Promise.resolve();
/** Deploys that wait for their turn, the next one first. */
const queue: Array<{ check: () => void; refuse: (err: unknown) => void }> = [];
/** Set while the release that is live is watched. */
let endWatch: (() => void) | null = null;

/** Whether a deploy waits that may go live. Those that may not are refused. */
function isNextReady(): boolean {
  for (let next = queue.at(0); next; next = queue.at(0)) {
    try {
      next.check();
      return true;
    } catch (err) {
      queue.shift();
      next.refuse(err);
    }
  }
  return false;
}

/**
 * One release at a time from its swap to its result. All processes start through the
 * `current` link: another swap in between would start some of them from other files.
 * Not the whole deploy, because an install command that hangs would block all others.
 * The one before is no longer watched for crashes then: a rollback cannot wait for that.
 * `check` throws if the release must not go live. Then the one before stays watched.
 */
function inTurn<T>(check: () => void, work: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const entry = { check, refuse: reject };
    queue.push(entry);
    turn = turn.then(async () => {
      if (!queue.includes(entry)) return;
      queue.splice(queue.indexOf(entry), 1);
      try {
        resolve(await work());
      } catch (err) {
        reject(err);
      }
      endWatch = null;
    });
    if (endWatch && isNextReady()) endWatch();
  });
}

/** For the deploy whose turn it is: resolves once another one is ready to go live. */
function nextDeploy(): Promise<void> {
  return isNextReady() ? Promise.resolve() : new Promise((resolve) => (endWatch = resolve));
}

/** The signed release that is live, until it is known whether it works. */
let unproven: null | SignedArtifact = null;

/** Folders of deploys that are running. */
const inUse = new Set<string>();
/** Folder that the deploy whose turn it is replaces. Its processes can still run. */
let replacing: null | string = null;

/**
 * A new folder for each deploy, also of the same artifact. The one that is there can be
 * the running release, or the one that a failed deploy goes back to.
 */
function createReleaseDir(releasesDir: string, name: string): string {
  for (let i = 1; ; i++) {
    const dir = join(releasesDir, i === 1 ? name : `${name}-${i}`);
    try {
      mkdirSync(dir);
      return dir;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
}

/**
 * What a failed deploy goes back to: the release behind `current`, unless that did not
 * prove itself, because another deploy replaced it too early or the daemon died.
 */
function fallbackRelease(deploysDir: string): null | string {
  const current = readCurrentLink(join(deploysDir, 'current'));
  if (!current || readDeployMeta(current)?.deployed !== false) return current;
  return findLastDeployed(deploysDir).release?.dir ?? current;
}

interface Activation {
  releaseDir: string;
  signed: null | SignedArtifact;
  secrets: Record<string, string>;
  crashWindow: number | undefined;
  meta: DeployMeta;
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
  /** Fingerprint of the key that signed the artifact, once this server checked it and the file. */
  private verifiedKey: string | undefined;
  /** What this deploy goes back to if it fails. */
  private previousDir: null | string = null;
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
    const deploysDir = this.options.deploysDir ?? ORKIFY_DEPLOYS_DIR;
    const releasesDir = join(deploysDir, 'releases');
    // Two deploys can run at the same time, and what one checked must not be replaced
    const id = randomBytes(8).toString('hex');
    const tarPath = join(releasesDir, `v${this.cmd.version}-${id}.tar.gz`);
    let releaseDir: string | undefined;

    try {
      // From here on, what the dashboard says about the artifact does not count
      const signed = this.checkSignature();
      if (signed) refuseOldArtifact(deploysDir, signed);
      ensurePrivateDir(releasesDir);

      // 1. Fetch secrets. First, so that a failure leaves the releases untouched.
      this.reportPhase('downloading');
      const secrets = this.options.secrets ?? (await this.fetchSecrets(this.cmd.downloadToken));

      // 2. Download or copy local tarball
      if (signed) {
        await downloadArtifact(this.cmd.downloadUrl, tarPath, signed.sizeBytes);
        await this.verifySha256(tarPath, signed.sha256);
        this.verifiedKey = signed.key.fingerprint;
      } else if (this.options.localTarball) {
        copyFileSync(this.options.localTarball, tarPath);
      }

      // 3. Extract
      this.reportPhase('extracting');
      const dir = createReleaseDir(releasesDir, this.releaseName(signed));
      releaseDir = dir;
      inUse.add(dir);
      try {
        await this.extract(tarPath, dir);
      } catch (err) {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
        throw err;
      }
      unlinkSync(tarPath);

      // 3b. Detect Next.js for version skew protection
      if (detectFramework(dir) === 'nextjs') {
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
      writeDeployMeta(dir, meta);

      // 4. Install + 5. Build. Which secrets they get is read before either runs, because
      // the code of a dependency could change orkify.yml. It comes from the release, not
      // from the command: the dashboard cannot ask for more. For a signed one, that goes
      // for all settings. Those of a local file were read from it by the command.
      const ownConfig = getOrkifyConfig(dir)?.deploy;
      if (signed && typeof ownConfig?.install !== 'string') {
        throw new Error('The signed orkify.yml has no deploy section with an install command');
      }
      const deployConfig = signed && ownConfig ? ownConfig : this.cmd.deployConfig;
      const { installSecrets, buildSecrets } = ownConfig ?? {};
      const settings = { ...deployConfig, installSecrets, buildSecrets };
      const installEnv = this.stepEnv('install', settings, secrets);
      const buildEnv = this.stepEnv('build', settings, secrets);

      if (!this.options.skipInstall) {
        this.checkStillAllowed();
        this.reportPhase('installing');
        await this.runStep('install', deployConfig.install, dir, installEnv);
      }

      if (!this.options.skipBuild && deployConfig.build) {
        this.checkStillAllowed();
        this.reportPhase('building');
        await this.runStep('build', deployConfig.build, dir, buildEnv);
      }

      // 5b. Take Next.js browser source maps off the public /_next/static path
      // (opt out with `deploy.publicSourceMaps: true`). The daemon resolves
      // browser stacks from the private copy.
      if (shouldStashSourceMaps(this.nextDeploymentId !== undefined, deployConfig)) {
        const stashed = stashNextSourceMaps(dir);
        if (stashed > 0) {
          console.log(`[deploy] Moved ${stashed} browser source map(s) out of .next/static`);
        }
      }

      const { crashWindow } = deployConfig;
      const activation = { releaseDir: dir, signed, secrets, crashWindow, meta };
      return await inTurn(
        () => this.checkBeforeSwap(deploysDir, signed),
        async () => {
          try {
            return await this.activate(deploysDir, activation);
          } finally {
            unproven = null;
            replacing = null;
          }
        }
      );
    } catch (err) {
      rmSync(tarPath, { force: true });
      const message = (err as Error).message;
      this.reportPhase('failed', message);
      return { success: false, error: message };
    } finally {
      if (releaseDir) {
        inUse.delete(releaseDir);
        // Also after a failure: whoever tries again and again would fill the disk
        const current = readCurrentLink(join(deploysDir, 'current'));
        const preserved = [current, fallbackRelease(deploysDir), this.previousDir];
        this.cleanupOldReleases(releasesDir, 3, preserved);
      }
    }
  }

  /** The last steps, for one deploy at a time. */
  private async activate(
    deploysDir: string,
    { releaseDir, signed, secrets, crashWindow, meta }: Activation
  ): Promise<{ success: boolean; error?: string }> {
    const currentLink = join(deploysDir, 'current');
    this.checkBeforeSwap(deploysDir, signed);
    // Until this deploy succeeded, a restore brings back the current release
    const previousDir = fallbackRelease(deploysDir);
    this.previousDir = previousDir;
    replacing = readCurrentLink(currentLink);
    if (previousDir) recordLastDeployed(deploysDir, previousDir);

    // 6. Swap symlink
    this.reportPhase('reloading');
    swapSymlink(currentLink, releaseDir);
    unproven = signed;

    // 7. Reconcile processes
    let failure = await this.activateRelease(currentLink, secrets);
    let problem: string | undefined;
    let isReplaced = false;

    // 8. Health checks, and the crash window, which starts at the same time. Both end when
    // another deploy is ready.
    if (!failure) {
      const replaced = nextDeploy().then(() => void (isReplaced = true));
      let stable = Promise.resolve(true);
      if (!this.options.skipMonitor) {
        this.reportPhase('monitoring');
        stable = this.monitorCrashWindow(crashWindow ?? DEPLOY_CRASH_WINDOW_DEFAULT, replaced);
      }
      const unhealthy = this.orchestrator.findUnhealthy();
      failure = (await Promise.race([unhealthy, replaced.then(() => [])])).join(', ');
      if (!failure && !(await stable)) problem = 'Workers crashed within monitoring window';
    }
    if (failure) problem = `New version failed to start: ${failure}`;

    if (problem) {
      unproven = null;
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

    if (isReplaced) {
      // Nobody knows if it works, so it is no release to go back to
      const msg = 'Replaced by another deploy before this one was checked to the end';
      this.reportPhase('failed', msg);
      return { success: false, error: msg };
    }

    // 9. Success
    writeDeployMeta(releaseDir, { ...meta, deployed: true });
    recordLastDeployed(deploysDir, releaseDir);
    try {
      if (signed) recordDeploy(deploysDir, signed);
    } catch (err) {
      console.error(`[deploy] Could not remember this deploy: ${(err as Error).message}`);
    }
    try {
      await this.orchestrator.refreshSnapshot();
    } catch (err) {
      console.error(`[deploy] Could not update the snapshot: ${(err as Error).message}`);
    }
    this.reportPhase('success');
    return { success: true };
  }

  /** Throws if the release must not go live, or if that could not be recorded. */
  private checkBeforeSwap(deploysDir: string, signed: null | SignedArtifact): void {
    this.checkStillAllowed();
    if (!signed) return;
    // A newer one can have finished since this one started. Or it is live and still has to
    // prove itself: then it is not in the record yet.
    const isSame = unproven?.sha256 === signed.sha256;
    refuseOldArtifact(deploysDir, signed, isSame ? 0 : unproven?.signedAt);
    touchHistory(deploysDir);
  }

  /**
   * Remote deploys can be turned off while one runs, or its key removed. After the swap, it
   * is completed.
   */
  private checkStillAllowed(): void {
    if (!this.options.localTarball && remoteDeploysOff()) {
      throw new Error(`Deploy stopped: ${REMOTE_DEPLOYS_OFF}`);
    }
    this.checkSignature();
  }

  /**
   * What was signed, or null for a local file, which needs no signature: whoever can deploy
   * one has access to the server already. Throws for all others.
   */
  private checkSignature(): null | ReturnType<typeof verifyArtifact> {
    if (this.options.localTarball) return null;
    return verifyArtifact(this.cmd.signature, trustedKeys());
  }

  private releaseName(signed: null | SignedArtifact): string {
    const { version } = this.cmd;
    // Not by an ID of the dashboard, which could put one artifact on top of another
    return signed ? `${version}-${signed.sha256.slice(0, 32)}` : `local-${version}`;
  }

  /** What was reported last. */
  lastStatus: DeployStatus | undefined;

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
      verifiedKey: this.verifiedKey,
    };
    this.lastStatus = status;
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

  /** Whether no worker crashed within the window, or until `end`. */
  private monitorCrashWindow(windowSeconds: number, end: Promise<void>): Promise<boolean> {
    return new Promise((resolve) => {
      const finish = (stable: boolean) => {
        clearTimeout(timer);
        this.orchestrator.removeListener('worker:exit', onExit);
        resolve(stable);
      };
      const onExit = (data: WorkerExit) => void (isCrash(data) && finish(false));
      const timer = setTimeout(() => finish(true), windowSeconds * 1000);
      timer.unref();
      this.orchestrator.on('worker:exit', onExit);
      void end.then(() => finish(true));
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

      // Left behind by a daemon that died during a deploy. A newer one can be in use.
      for (const file of readdirSync(releasesDir).filter((name) => name.endsWith('.tar.gz'))) {
        const path = join(releasesDir, file);
        const age = Date.now() - statSync(path).mtimeMs;
        if (age > DEPLOY_DOWNLOAD_TIMEOUT + DEPLOY_EXTRACT_TIMEOUT) rmSync(path, { force: true });
      }

      for (const entry of entries.slice(keep)) {
        const dir = join(releasesDir, entry);
        // Never delete the running release (its folder can be old after a redeploy)
        // or the previous one — it's the rollback target
        if (preserveDirs.includes(dir) || inUse.has(dir) || replacing === dir) continue;
        rmSync(dir, { recursive: true, force: true });
      }
    } catch {
      // Ignore cleanup errors
    }
  }
}
