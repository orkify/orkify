import { execSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatProcessTable } from '../../src/cli/commands/list.js';
import { listAllUsers } from '../../src/ipc/MultiUserClient.js';

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  execSync: vi.fn(),
}));

const worker = { id: 0, pid: 5, status: 'online', restarts: 0, crashes: 0, uptime: 1 };
const app = {
  id: 0,
  name: 'app',
  script: '/app.js',
  execMode: 'fork',
  status: 'online',
  workers: [{ ...worker, memory: 1, cpu: 1, createdAt: 1 }],
};

describe.skipIf(process.platform === 'win32')('listAllUsers', () => {
  let dir: string;
  let servers: Server[];
  let sockets: Socket[];
  let paths: string[];

  beforeEach(() => {
    dir = mkdtempSync('/tmp/orkify-users-');
    servers = [];
    sockets = [];
    paths = [];
    vi.spyOn(process, 'getuid').mockReturnValue(0);
    vi.mocked(execSync).mockImplementation(() =>
      paths.map((path) => `node 1 someone 20u unix 0x1 0t0 ${path}`).join('\n')
    );
  });

  afterEach(() => {
    for (const socket of sockets) socket.destroy();
    for (const server of servers) server.close();
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  /** A socket of `user`. `answer` gets the request. */
  async function daemon(user: string, answer: (socket: Socket, id: string) => void): Promise<void> {
    mkdirSync(join(dir, user, '.orkify'), { recursive: true });
    const path = join(dir, user, '.orkify', 'orkify.sock');
    paths.push(path);
    const server = createServer((socket) => {
      sockets.push(socket);
      socket.on('error', () => {});
      socket.once('data', (request) => answer(socket, JSON.parse(String(request)).id));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(path, resolve));
  }

  const send = (data: unknown) => (socket: Socket, id: string) =>
    void socket.write(`${JSON.stringify({ type: 'success', id, success: true, data })}\n`);

  it('does not wait long for daemons that do not answer', { timeout: 15_000 }, async () => {
    const trickle = (socket: Socket) => {
      const timer = setInterval(() => socket.write('x'), 100);
      socket.once('close', () => clearInterval(timer));
    };
    await daemon('silent1', () => {});
    await daemon('silent2', () => {});
    await daemon('trickle', trickle);
    await daemon('closes', (socket) => void socket.end());
    await daemon('alice', send([app]));

    const start = Date.now();
    const { users, warnings } = await listAllUsers();
    expect(Date.now() - start).toBeLessThan(8000);
    expect(users).toEqual([{ user: 'alice', processes: [app] }]);
    expect(warnings).toHaveLength(4);
    for (const user of ['silent1', 'silent2', 'trickle', 'closes']) {
      expect(warnings.join('\n')).toContain(`Cannot access ${user}'s processes`);
    }
  });

  it.each([
    ['no process', [null]],
    ['no workers', [{ ...app, workers: undefined }]],
    ['an odd worker', [{ ...app, workers: [null] }]],
    ['text instead of numbers', [{ ...app, workers: [{ ...worker, memory: 'x', cpu: {} }] }]],
  ])('reports an answer with %s', async (_name, data) => {
    await daemon('mallory', send(data));
    await daemon('alice', send([app]));
    const { users, warnings } = await listAllUsers();
    expect(users.map(({ user }) => user)).toEqual(['alice']);
    expect(warnings.join('\n')).toContain('mallory');
    for (const { user, processes } of users) {
      expect(formatProcessTable(processes, { showUser: user })).toContain('app');
    }
  });

  it('keeps the order of the users and fields it does not know', async () => {
    await daemon('b', (socket, id) => void setTimeout(() => send([])(socket, id), 100));
    await daemon('a', send([{ ...app, newField: 1 }]));
    const { users } = await listAllUsers();
    expect(users.map(({ user }) => user)).toEqual(['b', 'a']);
    expect(users[1].processes[0]).toMatchObject({ newField: 1 });
  });
});
