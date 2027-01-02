import chalk from 'chalk';
import { Command } from 'commander';
import { daemonClient } from '../../ipc/DaemonClient.js';
import { stopDaemon } from '../../ipc/stopDaemon.js';
import { printableMessage } from '../../sanitize.js';

export const killCommand = new Command('kill')
  .description('Kill the ORKIFY daemon')
  .option('-f, --force', 'Skip graceful shutdown and SIGKILL all processes immediately')
  .action(async (opts: { force?: boolean }) => {
    try {
      daemonClient.expectStop();
      await stopDaemon(daemonClient, opts.force === true);
      console.log(chalk.yellow('⏹ ORKIFY daemon killed'));
    } catch (err) {
      const message = (err as Error).message;
      if (message.includes('ECONNREFUSED') || message.includes('ENOENT')) {
        console.log(chalk.gray('Daemon is not running'));
      } else if (message.includes('Connection closed')) {
        // Daemon closed the connection during shutdown — expected for force kill
        console.log(chalk.yellow('⏹ ORKIFY daemon killed'));
      } else {
        console.error(chalk.red(`✗ Error: ${printableMessage(message)}`));
        process.exit(1);
      }
    } finally {
      daemonClient.disconnect();
    }
  });
