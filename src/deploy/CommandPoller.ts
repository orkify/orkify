import { hostname } from 'node:os';
import type { Orchestrator } from '../daemon/Orchestrator.js';
import type { TelemetryReporter } from '../telemetry/TelemetryReporter.js';
import type { DeployCommand, TelemetryConfig } from '../types/index.js';
import { getAgentName } from '../agent-name.js';
import { deployCommandProblem, isDeployId } from '../config/schema.js';
import { DeployExecutor } from './DeployExecutor.js';
import { REMOTE_DEPLOYS_OFF, remoteDeploysOff } from './remote-deploys.js';

export class CommandPoller {
  private config: TelemetryConfig;
  private orchestrator: Orchestrator;
  private telemetry: TelemetryReporter;
  private polling = false;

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
          const problem = remoteDeploysOff() ? REMOTE_DEPLOYS_OFF : deployCommandProblem(cmd);
          if (problem) {
            this.refuse(cmd, problem);
            continue;
          }
          const executor = new DeployExecutor(this.config, this.orchestrator, this.telemetry, cmd);
          // Execute asynchronously — status reported via telemetry
          executor.execute().catch((err) => {
            console.error(`Deploy execution error: ${(err as Error).message}`);
          });
        }
      }
    } catch (err) {
      console.error(`Command poll error: ${(err as Error).message}`);
    } finally {
      this.polling = false;
    }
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
