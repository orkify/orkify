import type { ConfigStore } from '../config/ConfigStore.js';
import type { McpStartPayload, McpStatusResponse } from '../types/index.js';
import { RemoteConfigVerifier } from './auth.js';
import { type McpHttpServer, startMcpHttpServer } from './http.js';

interface McpStartResult {
  started: boolean;
  port: number;
  bind: string;
  reason?: 'already_running';
  waitingForConfig?: boolean;
}

/**
 * The MCP HTTP server of the daemon. There is at most one: every change stops the
 * running server completely before another one starts. Changes run one after the
 * other, because commands and configs from the dashboard can arrive at any time.
 */
export class McpController {
  private server: McpHttpServer | null = null;
  /** What was asked for. With advanced-http, the dashboard decides whether it runs. */
  private options: McpStartPayload | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private configStore: ConfigStore,
    /** Tells the dashboard whether this agent wants MCP keys from there. */
    private setCapable: (capable: boolean) => void,
    private startServer = startMcpHttpServer
  ) {
    configStore.on('config:updated', () => {
      // Nobody awaits a listener: a rejection would end the daemon and all apps
      this.enqueue(() => this.applyConfig()).catch((err: Error) => {
        console.error('Failed to apply the MCP config from the dashboard:', err.message);
      });
    });
  }

  /** The current options, also while the server waits for a config. */
  getOptions(): McpStartPayload | null {
    return this.options;
  }

  status(): McpStatusResponse {
    if (!this.options) return { running: false };
    const { transport, port, bind, cors } = this.options;
    if (this.server) return { running: true, transport, port, bind, cors };
    return { running: false, waitingForConfig: true, transport, port, bind };
  }

  start(options: McpStartPayload): Promise<McpStartResult> {
    return this.enqueue(async () => {
      const previous = this.options;
      const { port, bind } = options;
      if (previous && isSame(previous, options)) {
        return this.server
          ? { started: false, reason: 'already_running', port, bind }
          : { started: false, waitingForConfig: true, port, bind };
      }

      await this.stopServer();
      try {
        await this.apply(options);
      } catch (err) {
        await this.restore(previous);
        throw err;
      }
      if (this.server) return { started: true, port, bind };
      console.log('MCP advanced-http registered — server will start after first config sync');
      return { started: false, waitingForConfig: true, port, bind };
    });
  }

  /** Returns false if there was nothing to stop. */
  stop(): Promise<boolean> {
    return this.enqueue(async () => {
      const active = this.options !== null;
      await this.stopServer();
      this.setOptions(null);
      return active;
    });
  }

  /** For the end of the daemon. The next one takes over, so nothing changes for the dashboard. */
  shutdown(): Promise<void> {
    return this.enqueue(async () => {
      this.options = null;
      await this.stopServer();
    });
  }

  private enqueue<T>(change: () => Promise<T>): Promise<T> {
    const result = this.queue.then(change);
    this.queue = result.catch(() => {});
    return result;
  }

  private setOptions(options: McpStartPayload | null): void {
    this.options = options;
    this.setCapable(options?.transport === 'advanced-http');
  }

  private async apply(options: McpStartPayload): Promise<void> {
    this.setOptions(options);
    if (options.transport === 'advanced-http') await this.applyConfig();
    else this.server = await this.listen(options);
  }

  /** Start or stop the server as the dashboard says. Keys are read from the config for each request. */
  private async applyConfig(): Promise<void> {
    if (this.options?.transport !== 'advanced-http') return;
    const { enabled } = this.configStore.getMcpConfig();
    if (enabled && !this.server) {
      this.server = await this.listen(this.options);
    } else if (!enabled && this.server) {
      await this.stopServer();
      console.log('MCP advanced-http server stopped (disabled via config)');
    }
  }

  private listen({ transport, port, bind, cors }: McpStartPayload): Promise<McpHttpServer> {
    const remote = transport === 'advanced-http';
    return this.startServer({
      port,
      bind,
      cors,
      skipSignalHandlers: true,
      ...(remote && { tokenVerifier: new RemoteConfigVerifier(this.configStore) }),
    });
  }

  private async stopServer(): Promise<void> {
    const { server } = this;
    this.server = null;
    await server?.shutdown();
  }

  /** The new server could not start: go back to the previous one. */
  private async restore(previous: McpStartPayload | null): Promise<void> {
    if (!previous) {
      this.setOptions(null);
      return;
    }
    try {
      await this.apply(previous);
    } catch (err) {
      this.setOptions(null);
      console.error(
        'MCP server is down — failed to restore previous config:',
        (err as Error).message
      );
    }
  }
}

function isSame(a: McpStartPayload, b: McpStartPayload): boolean {
  return a.transport === b.transport && a.port === b.port && a.bind === b.bind && a.cors === b.cors;
}
