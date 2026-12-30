import { existsSync } from 'node:fs';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { parse, stringify } from 'yaml';
import type { McpStartPayload, ProcessConfig, SavedState } from '../types/index.js';
import { textEnv } from '../child-env.js';
import { validateMcpState } from '../config/schema.js';
import { SNAPSHOT_FILE } from '../constants.js';
import { mkdirPrivate, PRIVATE_FILE_MODE } from '../private-files.js';

const STATE_VERSION = 1;

export class StateStore {
  private filePath: string;

  constructor(filePath: string = SNAPSHOT_FILE) {
    this.filePath = filePath;
  }

  async save(processes: ProcessConfig[], mcp?: McpStartPayload, noEnv?: boolean): Promise<void> {
    const state: SavedState = {
      version: STATE_VERSION,
      ...(noEnv ? { noEnv } : {}),
      processes,
      ...(mcp ? { mcp } : {}),
    };

    // Ensure directory exists
    mkdirPrivate(dirname(this.filePath));

    // Atomic write: write to temp file then rename to prevent corruption
    // if the process crashes mid-write
    const tmpPath = this.filePath + '.tmp';
    // A leftover file would keep its mode
    await rm(tmpPath, { force: true });
    await writeFile(tmpPath, stringify(state, { defaultStringType: 'QUOTE_DOUBLE' }), {
      encoding: 'utf-8',
      mode: PRIVATE_FILE_MODE,
    });
    await rename(tmpPath, this.filePath);
  }

  async load(): Promise<ProcessConfig[]> {
    const state = await this.loadFull();
    return state.processes;
  }

  async loadFull(): Promise<SavedState> {
    return (await this.read()) ?? { processes: [] };
  }

  /** The snapshot, or null when there is none or it cannot be read. */
  async read(): Promise<null | SavedState> {
    if (!existsSync(this.filePath)) {
      return null;
    }

    try {
      const content = await readFile(this.filePath, 'utf-8');
      const state: SavedState = parse(content);

      const version = state?.version ?? 1;
      if (version !== STATE_VERSION) {
        console.warn(`Snapshot file version mismatch: expected ${STATE_VERSION}, got ${version}`);
      }

      const processes = state?.processes || [];

      for (const proc of processes) {
        if (proc.env && typeof proc.env === 'object') proc.env = textEnv(proc.env);
      }

      const mcp = validateMcpState(state?.mcp) ? (state.mcp as McpStartPayload) : undefined;
      if (state?.mcp && !mcp) {
        console.warn('Snapshot contains invalid mcp section — ignoring');
      }

      return { ...state, processes, mcp };
    } catch (err) {
      console.error('Failed to load snapshot:', err);
      return null;
    }
  }

  async clear(): Promise<void> {
    if (existsSync(this.filePath)) {
      await writeFile(
        this.filePath,
        stringify({ version: STATE_VERSION, processes: [] }, { defaultStringType: 'QUOTE_DOUBLE' }),
        'utf-8'
      );
    }
  }

  async exists(): Promise<boolean> {
    return existsSync(this.filePath);
  }
}
