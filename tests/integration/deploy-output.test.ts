import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { type AddressInfo, createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { IPCRequest } from '../../src/types/index.js';
import { IPCMessageType } from '../../src/constants.js';
import { generateKeys } from '../../src/deploy/signing.js';
import { createTarball } from '../../src/deploy/tarball.js';
import { createMessageParser, createResponse, serialize } from '../../src/ipc/protocol.js';
import { BIN, IS_WINDOWS } from './setup.js';

const TEXT = 'web\x1b[2J\x1b]0;title\x07\r\nforged\x9b1A';

// The CLI talks to a stand-in daemon and dashboard that put control characters
// into every answer. Windows uses one named pipe per user, which cannot be isolated.
describe.skipIf(IS_WINDOWS)('terminal output of deploy and restore', () => {
  let home: string;
  let daemon: Server;
  let dashboard: HttpServer;
  let failing: boolean;
  const sockets = new Set<Socket>();

  beforeEach(async () => {
    failing = false;
    home = mkdtempSync('/tmp/ozO.');
    const dir = join(home, '.orkify');
    const release = join(dir, 'deploys', 'current');
    mkdirSync(release, { recursive: true });
    writeFileSync(join(dir, 'daemon.pid'), String(process.pid));
    writeFileSync(join(release, 'app.js'), '');
    writeFileSync(join(release, 'package.json'), '{}');
    writeFileSync(
      join(release, 'orkify.yml'),
      'deploy:\n  install: echo\nprocesses:\n  - name: app\n    script: app.js\n'
    );
    writeFileSync(
      join(release, 'orkify-deploy-meta.json'),
      JSON.stringify({ version: 1, artifactId: 'a' })
    );

    daemon = createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => {});
      const parse = createMessageParser();
      socket.on('data', (chunk) => {
        for (const message of parse(chunk)) answer(socket, message as IPCRequest);
      });
    });
    await new Promise<void>((resolve) => daemon.listen(join(dir, 'orkify.sock'), resolve));
    dashboard = createHttpServer((_req, res) => {
      res.writeHead(failing ? 403 : 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(failing ? { error: TEXT } : { secrets: {} }));
    });
    await new Promise<void>((resolve) => dashboard.listen(0, '127.0.0.1', resolve));
  });

  afterEach(async () => {
    for (const socket of sockets) socket.destroy();
    dashboard.closeAllConnections();
    await new Promise((resolve) => daemon.close(resolve));
    await new Promise((resolve) => dashboard.close(resolve));
    rmSync(home, { recursive: true, force: true });
  });

  function answer(socket: Socket, { id, type }: IPCRequest) {
    const send = (data: unknown) => socket.write(serialize(createResponse(id, true, data)));
    if (type === IPCMessageType.DEPLOY_LOCAL) {
      for (const data of [{ phase: TEXT }, { output: `${TEXT} \x1b[31mred` }]) {
        const progress = {
          ...createResponse(id, true, data),
          type: IPCMessageType.DEPLOY_PROGRESS,
        };
        socket.write(serialize(progress));
      }
    }
    if (failing || type === IPCMessageType.DEPLOY_LOCAL) {
      socket.write(serialize(createResponse(id, false, undefined, `failed: ${TEXT}`)));
    } else if (type === IPCMessageType.DEPLOY_RESTORE) {
      send({ started: [TEXT], reloaded: [TEXT], deleted: [], failed: [TEXT] });
    } else {
      send([{ name: TEXT, workers: [] }]);
    }
  }

  function run(args: string[], env: Record<string, string> = {}): Promise<string> {
    return new Promise((resolve) => {
      execFile(
        process.execPath,
        [BIN, ...args],
        { env: { PATH: process.env.PATH, HOME: home, ...env } },
        (_err, stdout, stderr) => resolve(stdout + stderr)
      );
    });
  }

  function expectClean(output: string) {
    // eslint-disable-next-line no-control-regex
    expect(output.replaceAll(/\x1b\[(31|0)m/g, '')).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/);
  }

  const withDashboard = () => ({
    ORKIFY_API_KEY: 'orkify_test',
    ORKIFY_API_HOST: `http://127.0.0.1:${(dashboard.address() as AddressInfo).port}`,
  });

  it('restore from the snapshot', async () => {
    const output = await run(['restore']);
    expect(output).toContain('  - web\\x1b[2J');
    expectClean(output);
  });

  it('restore of a deployed release', async () => {
    const output = await run(['restore'], withDashboard());
    expect(output).toContain('Restored v1 from local deploy');
    expect(output.match(/web\\x1b\[2J/g)).toHaveLength(3);
    expectClean(output);
  });

  it('restore errors of the dashboard and the daemon', async () => {
    failing = true;
    const output = await run(['restore'], withDashboard());
    expect(output).toContain('HTTP 403 (web\\x1b[2J');
    expect(output).toContain('Failed to restore: failed: web\\x1b[2J');
    expectClean(output);
  });

  it('deploy local: phase, command output and error', async () => {
    const tarPath = await createTarball(join(home, '.orkify', 'deploys', 'current'));
    const output = await run(['deploy', 'local', tarPath]);
    rmSync(tarPath);
    expect(output).toContain('→ web\\x1b[2J');
    expect(output).toContain('\x1b[31mred'); // Colors stay
    expect(output).toContain('Deploy failed: failed: web\\x1b[2J');
    expectClean(output);
  });

  it('deploy upload errors of the dashboard', async () => {
    failing = true;
    const project = join(home, 'project');
    mkdirSync(project);
    writeFileSync(join(project, 'package.json'), '{}');
    writeFileSync(join(project, '.env.a\x1b[2J'), 'A=1');
    writeFileSync(
      join(project, 'orkify.yml'),
      'deploy:\n  install: echo\nprocesses:\n  - name: app\n    script: app.js\n'
    );
    const output = await run(['deploy', 'upload', project], {
      ...withDashboard(),
      ORKIFY_DEPLOY_SIGNING_KEY: generateKeys('web').signKey,
    });
    expect(output).toContain('.env.a\\x1b[2J');
    expect(output).toContain('Artifact upload failed: web\\x1b[2J');
    expectClean(output);
  });
});
