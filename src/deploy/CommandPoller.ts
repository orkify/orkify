import { hostname } from 'node:os';
import type { Orchestrator } from '../daemon/Orchestrator.js';
import type { TelemetryReporter } from '../telemetry/TelemetryReporter.js';
import type { DeployCommand, DeployStatus, TelemetryConfig } from '../types/index.js';
import { getAgentName } from '../agent-name.js';
import { deployCommandProblem, isDeployId } from '../config/schema.js';
import { DeployExecutor } from './DeployExecutor.js';
import { REMOTE_DEPLOYS_OFF, remoteDeploysOff } from './remote-deploys.js';

const MAX_FINISHED = 100;
const commandId = ({ deployId, targetId }: DeployCommand) => `${deployId}/${targetId}`;

export class CommandPoller {
  private config: TelemetryConfig;
  private orchestrator: Orchestrator;
  private telemetry: TelemetryReporter;
  private polling = false;
  /** Commands that were started, and how they ended. Undefined as long as they run. */
  private started = new Map<string, DeployStatus | undefined>();

  constructor(config: TelemetryConfig, orchestrator: Orchestrator, telemetry: TelemetryReporter) {
    this.config = config;
    this.orchestrator = orchestrator;
    this.telemetry = telemetry;
  }

  start(): void {
    this.telemetry.on('commands:pending', () => {
      void this.fetchAndExecute();
    });
  }

  async fetchAndExecute(): Promise<void> {
    if (this.polling) return;
    this.polling = true;

    try {
      const hn = hostname();
      const agentName = getAgentName();
      const response = await fetch(
        `${this.config.apiHost}/api/v1/deploy/commands?hostname=${encodeURIComponent(hn)}&agentName=${encodeURIComponent(agentName)}`,
        {
          headers: { Authorization: `Bearer ${this.config.apiKey}` },
          signal: AbortSignal.timeout(10000),
        }
      );

      if (!response.ok) {
        console.error(`Command poll failed: ${response.status}`);
        return;
      }

      const body = (await response.json()) as { commands: (DeployCommand | null)[] };

      for (const cmd of body.commands) {
        if (cmd?.type === 'deploy') {
          if (this.isKnown(cmd)) continue;
          const problem = remoteDeploysOff() ? REMOTE_DEPLOYS_OFF : deployCommandProblem(cmd);
          if (problem) {
            this.refuse(cmd, problem);
            continue;
          }
          this.run(cmd);
        }
      }
    } catch (err) {
      console.error(`Command poll error: ${(err as Error).message}`);
    } finally {
      this.polling = false;
    }
  }

  /**
   * The dashboard offers a command until it has stored a status. Another run would replace
   * the one that is going on, and never let it finish.
   */
  private isKnown(cmd: DeployCommand): boolean {
    const result = this.started.get(commandId(cmd));
    if (result) this.telemetry.setDeployStatus(result);
    return this.started.has(commandId(cmd));
  }

  /** Asynchronously, the status is reported via telemetry. */
  private run(cmd: DeployCommand): void {
    const id = commandId(cmd);
    this.started.set(id, undefined);
    const executor = new DeployExecutor(this.config, this.orchestrator, this.telemetry, cmd);
    executor
      .execute()
      .catch((err) => {
        console.error(`Deploy execution error: ${(err as Error).message}`);
      })
      .finally(() => {
        this.started.set(id, executor.lastStatus);
        const finished = [...this.started].filter(([, status]) => status);
        for (const [old] of finished.slice(0, -MAX_FINISHED)) this.started.delete(old);
      });
  }

  private refuse({ deployId, targetId }: DeployCommand, problem: string): void {
    const error = `Deploy command refused: ${problem}`;
    console.error(error);
    // Without an answer the dashboard would offer the same command at every poll
    if (isDeployId(deployId) && isDeployId(targetId)) {
      this.telemetry.setDeployStatus({ deployId, targetId, phase: 'failed', error });
    }
  }
}
