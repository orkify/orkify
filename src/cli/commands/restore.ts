import chalk from 'chalk';
import { Command } from 'commander';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type {
  DeployRestorePayload,
  ProcessInfo,
  ReconcileResult,
  RestorePayload,
} from '../../types/index.js';
import { getAgentName } from '../../agent-name.js';
import {
  IPC_DEPLOY_TIMEOUT,
  IPCMessageType,
  ORKIFY_DEPLOYS_DIR,
  TELEMETRY_DEFAULT_API_HOST,
} from '../../constants.js';
import { parseSecrets, requestDeployApi } from '../../deploy/api.js';
import {
  findLastDeployed,
  isCurrentRelease,
  type Release,
  swapSymlink,
} from '../../deploy/release.js';
import { REMOTE_DEPLOYS_OFF, remoteDeploysOff } from '../../deploy/remote-deploys.js';
import { daemonClient } from '../../ipc/DaemonClient.js';
import { printable, printableMessage } from '../../sanitize.js';

/** `deploy local` releases are unknown to the dashboard. */
const isLocalDeploy = (artifactId: string) => artifactId.startsWith('local-');

async function fetchRestoreData(apiKey: string, artifactId: string): Promise<DeployRestorePayload> {
  const apiHost = process.env.ORKIFY_API_HOST || TELEMETRY_DEFAULT_API_HOST;
  const query = new URLSearchParams({
    artifactId,
    hostname: hostname(),
    agentName: getAgentName(),
  });
  const payload = await requestDeployApi<DeployRestorePayload>(
    `${apiHost}/api/v1/deploy/restore?${query}`,
    { headers: { Authorization: `Bearer ${apiKey}` } }
  );
  return { ...payload, secrets: parseSecrets(payload) };
}

async function hasRunningProcesses(): Promise<boolean> {
  const response = await daemonClient.request(IPCMessageType.LIST);
  return ((response.data as ProcessInfo[] | undefined) ?? []).length > 0;
}

/** The daemon left out secrets that it does not pass on. */
function printWarning(data: unknown): void {
  const { warning } = (data ?? {}) as { warning?: string };
  if (warning) console.error(chalk.yellow(`⚠ ${printable(warning)}`));
}

/** Start a release that is on disk. Nothing is downloaded. */
async function startRelease(release: Release, secrets: Record<string, string>): Promise<void> {
  const response = await daemonClient.request(
    IPCMessageType.DEPLOY_RESTORE,
    {
      secrets,
      downloadUrl: '',
      sha256: '',
      version: release.meta.version,
      artifactId: release.meta.artifactId,
      sizeBytes: 0,
      deployConfig: { install: '' },
    } satisfies DeployRestorePayload,
    IPC_DEPLOY_TIMEOUT
  );
  if (!response.success) throw new Error(response.error);

  const data = response.data as ReconcileResult;
  printWarning(data);
  for (const name of data.failed) {
    console.error(
      chalk.red(`✗ ${printable(name)} failed to reload, still running the previous version`)
    );
  }
  if (data.started.length + data.reloaded.length > 0) {
    console.log(chalk.green(`✓ Restored v${printable(release.meta.version)} from local deploy:`));
    for (const name of data.started) console.log(`  - ${printable(name)} (started)`);
    for (const name of data.reloaded) console.log(`  - ${printable(name)} (reloaded)`);
  }
}

async function installRelease(payload: DeployRestorePayload): Promise<void> {
  const response = await daemonClient.request(
    IPCMessageType.DEPLOY_RESTORE,
    payload,
    IPC_DEPLOY_TIMEOUT
  );
  if (!response.success) throw new Error(response.error);
  printWarning(response.data);
  console.log(chalk.green(`✓ Deployed version ${printable(payload.version)} from remote`));
}

/**
 * Bring back the release this host deployed last. The dashboard supplies its
 * secrets, and the files only if they are gone. It never picks another version:
 * its answer can name an artifact that was uploaded but not deployed.
 */
async function restoreLastDeploy(
  apiKey: string,
  artifactId: string,
  release: null | Release
): Promise<void> {
  // "none" is an ID that no artifact has, so the answer includes a download
  const payload = await fetchRestoreData(apiKey, release ? artifactId : 'none');
  if (release) return startRelease(release, payload.secrets);

  if (payload.artifactId !== artifactId || !payload.downloadUrl) {
    throw new Error('the files of the last deployed release are missing, deploy it again');
  }
  await installRelease(payload);
}

/** A host with neither a release nor a snapshot, e.g. a replaced server. */
async function restoreEmptyHost(apiKey: string): Promise<boolean> {
  if (remoteDeploysOff()) {
    console.log(chalk.yellow(`⚠ The dashboard was not asked for a deploy: ${REMOTE_DEPLOYS_OFF}`));
    return false;
  }
  let payload: DeployRestorePayload;
  try {
    payload = await fetchRestoreData(apiKey, 'none');
  } catch (err) {
    console.error(
      chalk.yellow(
        `⚠ Could not ask the dashboard for a deploy: ${printableMessage((err as Error).message)}`
      )
    );
    return false;
  }
  if (!payload.downloadUrl) return false;
  if (payload.lastDeployed !== true) {
    console.error(
      chalk.yellow(
        `⚠ The dashboard offers v${printable(payload.version)}, but does not confirm that it was deployed ` +
          `on this host. Not installing it, use "Deploy" in the dashboard.`
      )
    );
    return false;
  }
  try {
    await installRelease(payload);
  } catch (err) {
    // No exit code 1, see below: the daemon has to stay for the next deploy
    console.error(
      chalk.yellow(
        `⚠ Nothing was restored: ${printableMessage((err as Error).message)}. ` +
          'Deploy to this server from the dashboard once that is solved'
      )
    );
  }
  return true;
}

export const restoreCommand = new Command('restore')
  .description('Restore previously saved process list')
  .argument('[file]', 'Path to snapshot file (default: ~/.orkify/snapshot.yml)')
  .option('--no-remote', 'Skip remote deploy restore and force local snapshot restore')
  .action(async (file: string | undefined, opts: { remote: boolean }) => {
    daemonClient.allowKeyChange();
    try {
      let apiKey = opts.remote ? process.env.ORKIFY_API_KEY : undefined;
      const { artifactId, release } = findLastDeployed(ORKIFY_DEPLOYS_DIR);

      // The daemon died in the middle of a deploy that never succeeded. The
      // snapshot runs from `current` as well, so this comes before both ways.
      if (release && !isCurrentRelease(ORKIFY_DEPLOYS_DIR, release.dir)) {
        if (await hasRunningProcesses()) {
          // The deploy may still be running, so leave its release alone
          apiKey = undefined;
          console.log(chalk.yellow('⚠ A deploy is in progress or did not complete'));
        } else {
          swapSymlink(join(ORKIFY_DEPLOYS_DIR, 'current'), release.dir);
          console.log(
            chalk.yellow(
              `⚠ The last deploy did not complete, using v${printable(release.meta.version)}`
            )
          );
        }
      }

      let remoteError: string | undefined;
      if (apiKey && artifactId && !isLocalDeploy(artifactId)) {
        try {
          await restoreLastDeploy(apiKey, artifactId, release);
          return;
        } catch (err) {
          remoteError = (err as Error).message;
          console.error(
            chalk.yellow(
              `⚠ Deploy restore failed: ${printableMessage(remoteError)}, falling back to snapshot`
            )
          );
        }
      }

      // Snapshot restore (default / fallback)
      const payload: RestorePayload = { file };
      const response = await daemonClient.request(IPCMessageType.RESTORE, payload);

      if (response.success) {
        const results = response.data as ProcessInfo[];

        if (results.length === 0) {
          if (apiKey && !file && !(await hasRunningProcesses())) {
            if (release?.meta.hasSecrets === false) return await startRelease(release, {});
            // No exit code 1 for these: the daemon is up and reachable from the
            // dashboard. Under systemd a failed start would stop it, and with it
            // the way to deploy again without logging in to the server.
            if (release) {
              console.error(
                chalk.red(
                  `✗ v${printable(release.meta.version)} was not started, because its secrets are not ` +
                    `available and there is no snapshot. Run "orkify restore" again or deploy it again.`
                )
              );
              return;
            }
            if (remoteError) {
              console.error(chalk.red(`✗ Nothing was restored: ${printableMessage(remoteError)}`));
              return;
            }
            if (await restoreEmptyHost(apiKey)) return;
          }
          console.log(chalk.gray('No processes to restore'));
          return;
        }

        console.log(chalk.green(`✓ Restored ${results.length} process(es):`));
        for (const info of results) {
          console.log(`  - ${printable(info.name)} (${info.workers.length} worker(s))`);
        }
      } else {
        console.error(chalk.red(`✗ Failed to restore: ${printableMessage(response.error)}`));
        process.exit(1);
      }
    } catch (err) {
      console.error(chalk.red(`✗ Error: ${printableMessage((err as Error).message)}`));
      process.exit(1);
    } finally {
      daemonClient.disconnect();
    }
  });
