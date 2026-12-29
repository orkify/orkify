#!/usr/bin/env node

import { Command } from 'commander';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeHomePrivate } from '../private-files.js';
import { autostartCommand } from './commands/autostart.js';
import { crashTestCommand } from './commands/crash-test.js';
import { daemonReloadCommand } from './commands/daemon-reload.js';
import { deleteCommand } from './commands/delete.js';
import { deployCommand } from './commands/deploy.js';
import { downCommand } from './commands/down.js';
import { flushCommand } from './commands/flush.js';
import { killCommand } from './commands/kill.js';
import { listCommand } from './commands/list.js';
import { logsCommand } from './commands/logs.js';
import { mcpCommand } from './commands/mcp.js';
import { reloadCommand } from './commands/reload.js';
import { restartCommand } from './commands/restart.js';
import { restoreCommand } from './commands/restore.js';
import { runCommand } from './commands/run.js';
import { snapCommand } from './commands/snap.js';
import { sourcemapsCommand } from './commands/sourcemaps.js';
import { upCommand } from './commands/up.js';

const program = new Command();

program
  .name('orkify')
  .description('Modern JS process orchestration and deployment for your own infrastructure')
  .version(
    JSON.parse(
      readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../package.json'), 'utf-8')
    ).version
  )
  // The daemon does this when it starts, but after an update it can still be the old one
  .hook('preAction', () => void makeHomePrivate());

program.addCommand(upCommand);
program.addCommand(downCommand);
program.addCommand(runCommand);
program.addCommand(restartCommand);
program.addCommand(reloadCommand);
program.addCommand(listCommand);
program.addCommand(logsCommand);
program.addCommand(deleteCommand);
program.addCommand(flushCommand);
program.addCommand(snapCommand);
program.addCommand(restoreCommand);
program.addCommand(killCommand);
program.addCommand(daemonReloadCommand);
program.addCommand(deployCommand);
program.addCommand(mcpCommand);
program.addCommand(autostartCommand);
program.addCommand(crashTestCommand);
program.addCommand(sourcemapsCommand);

program.parse();
