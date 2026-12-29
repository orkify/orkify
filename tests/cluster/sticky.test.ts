import { type AddressInfo, connect, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createStickyServer, encodeFirstData, StickySessions } from '../../src/cluster/sticky.js';

describe('StickySessions', () => {
  const workers = ['a', 'b', 'c', 'd'];

  it('sends a session to the worker that created it', () => {
    const sessions = new StickySessions<string>();
    for (const worker of workers) {
      sessions.add(`session-of-${worker}`, worker);
      expect(sessions.route(`session-of-${worker}`, workers)).toBe(worker);
    }
  });

  it('routes an unknown id always to the same worker', () => {
    const sessions = new StickySessions<string>();
    const first = sessions.route('some-id', workers);
    expect(sessions.route('some-id', workers)).toBe(first);
    // Also when workers are added
    expect(sessions.route('some-id', ['x', 'y', ...workers])).toBe(first);
  });

  it('never routes to a worker that is not active', () => {
    const sessions = new StickySessions<string>();
    sessions.add('id', 'a');
    expect(sessions.route('id', ['b'])).toBe('b');
    sessions.deleteWorker('b');
    expect(sessions.route('id', ['c'])).toBe('c');
  });

  it('stays within its limits', () => {
    const sessions = new StickySessions<string>(50, 20);
    for (let i = 0; i < 500; i++) {
      sessions.add(`session-${i}`, 'a');
      sessions.route(`made-up-${i}`, workers);
    }
    expect(sessions.size).toBe(70);
  });

  it('keeps real sessions however many unknown ids arrive', () => {
    const sessions = new StickySessions<string>(50, 20);
    const ids = Array.from({ length: 50 }, (_, i) => `session-${i}`);
    ids.forEach((id, i) => sessions.add(id, workers[i % 4]));
    for (let i = 0; i < 1000; i++) sessions.route(`made-up-${i}`, workers);
    ids.forEach((id, i) => expect(sessions.route(id, workers)).toBe(workers[i % 4]));
  });

  it('drops the session that was not used for the longest time', () => {
    const sessions = new StickySessions<string>(2, 0);
    // Find a worker the hash does not lead to, so that a dropped session is visible
    const other = (id: string) =>
      workers.find((w) => w !== new StickySessions<string>().route(id, workers)) as string;
    sessions.add('old', other('old'));
    sessions.add('used', other('used'));
    sessions.route('old', workers);
    sessions.add('new', 'a');
    expect(sessions.route('old', workers)).toBe(other('old'));
    expect(sessions.route('used', workers)).not.toBe(other('used'));
  });

  it('forgets closed sessions and those of a stopped worker', () => {
    const sessions = new StickySessions<string>();
    sessions.add('one', 'a');
    sessions.add('two', 'a');
    sessions.add('three', 'b');
    sessions.delete('one');
    sessions.deleteWorker('a');
    expect(sessions.size).toBe(1);
  });
});

describe('createStickyServer', () => {
  let server: Server;
  let onFirstData: ReturnType<typeof vi.fn<(socket: Socket, data: Buffer) => void>>;

  async function start(timeout?: number): Promise<Socket> {
    onFirstData = vi.fn((socket: Socket) => socket.resume().end('done'));
    server = createStickyServer(onFirstData, timeout);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return open();
  }

  async function open(): Promise<Socket> {
    const client = connect((server.address() as AddressInfo).port, '127.0.0.1');
    client.on('error', () => {});
    const accepted = new Promise((resolve) => server.once('connection', resolve));
    await Promise.all([accepted, new Promise((resolve) => client.once('connect', resolve))]);
    return client;
  }

  const closed = (socket: Socket) =>
    new Promise<void>((resolve) => socket.resume().once('close', () => resolve()));

  afterEach(() => new Promise((resolve) => server.close(resolve)));

  it('passes on the first data', async () => {
    const client = await start();
    client.write('hello');
    await closed(client);
    expect(onFirstData).toHaveBeenCalledOnce();
    expect(onFirstData.mock.calls[0][1].toString()).toBe('hello');
  });

  it('leaves everything after the first data to the worker', async () => {
    const client = await start();
    let held: Socket | undefined;
    onFirstData.mockImplementation((socket) => (held = socket));
    client.write('head');
    await vi.waitFor(() => expect(held).toBeDefined());

    // The transfer to a worker takes a while. Data that is read here meanwhile is lost
    for (let i = 0; i < 5; i++) {
      await new Promise((resolve) => client.write('body', resolve));
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const bytesRead = held?.bytesRead;

    client.end();
    let rest = '';
    held?.on('data', (data) => (rest += data));
    await new Promise((resolve) => held?.once('close', resolve));
    expect(onFirstData).toHaveBeenCalledOnce();
    expect(onFirstData.mock.calls[0][1].toString()).toBe('head');
    expect(bytesRead).toBe(4);
    expect(rest).toBe('body'.repeat(5));
  });

  it('closes connections that end without any data', async () => {
    const client = await start();
    client.end();
    await closed(client);
    expect(onFirstData).not.toHaveBeenCalled();
  });

  it('survives connections that are reset before they send anything', async () => {
    const client = await start();
    const other = await open();
    const resets = [client, other].map((socket) => socket.resetAndDestroy());
    await vi.waitFor(async () => {
      const open = await new Promise((resolve) => server.getConnections((_, n) => resolve(n)));
      expect(open).toBe(0);
    });
    expect(resets).toHaveLength(2);
    expect(onFirstData).not.toHaveBeenCalled();

    const next = await open();
    next.write('still there');
    await closed(next);
    expect(onFirstData).toHaveBeenCalledOnce();
  });

  it('closes connections that stay silent', async () => {
    const client = await start(50);
    await closed(client);
    expect(onFirstData).not.toHaveBeenCalled();
  });
});

describe('encodeFirstData', () => {
  it('sends text as a string, as @socket.io/sticky does', () => {
    expect(encodeFirstData(Buffer.from('GET /?q=\u00fc'))).toBe('GET /?q=\u00fc');
  });

  it.each([
    ['binary data', Buffer.from([0x61, 0xff, 0x00, 0x80])],
    ['text that is cut inside a character', Buffer.from('\u20ac').subarray(0, 2)],
  ])('does not change %s', (_, data) => {
    expect(Buffer.from(encodeFirstData(data) as Buffer)).toEqual(data);
  });
});
