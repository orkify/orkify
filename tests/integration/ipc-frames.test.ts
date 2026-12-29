import { mkdirSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IsolatedHome } from './isolated-home.js';
import { IS_WINDOWS } from './setup.js';

describe.skipIf(IS_WINDOWS)('invalid messages on the daemon socket', () => {
  const home = IS_WINDOWS ? (null as never) : new IsolatedHome();
  let daemonPid: number;

  beforeAll(() => {
    home.run(['list']);
    daemonPid = home.daemonPid();
  });

  afterAll(() => home.remove());

  /** Send data, and return what the daemon answered until `lines` lines or the end. */
  function exchange(data: string, lines = Infinity): Promise<string[]> {
    return new Promise((resolve) => {
      let received = '';
      const answers = () => received.split('\n').slice(0, -1);
      const socket = connect(home.file('orkify.sock'), () => socket.write(data));
      socket.on('error', () => {});
      socket.on('data', (chunk) => {
        received += chunk;
        if (answers().length >= lines) socket.destroy();
      });
      socket.on('close', () => resolve(answers()));
    });
  }

  const ping = JSON.stringify({ type: 'ping', id: 'my-ping' });

  it.each(['null', '1', '[]', '{}', '{"type":null,"id":1}', '{', '\u0000'])(
    'skips %j and answers the next request',
    async (line) => {
      const [answer] = await exchange(`${line}\n${ping}\n`, 1);
      expect(JSON.parse(answer)).toMatchObject({ id: 'my-ping', success: true });
      expect(home.daemonPid()).toBe(daemonPid);
    }
  );

  it.each(['up', 'restore_configs', 'logs', 'deploy_local', 'configure_telemetry', 'flush'])(
    'answers a "%s" request without payload',
    async (type) => {
      const [answer] = await exchange(`${JSON.stringify({ type, id: 'x', payload: null })}\n`, 1);
      expect(JSON.parse(answer)).toMatchObject({ id: 'x', success: false });
      expect(home.daemonPid()).toBe(daemonPid);
    }
  );

  it('reads logs only from the log directory', async () => {
    mkdirSync(home.file('logs'), { recursive: true });
    writeFileSync(home.file('logs/mine.stdout.log'), 'my line\n');
    writeFileSync(join(home.path, 'other.stdout.log'), 'other line\n');
    const logs = async (target: string) => {
      const request = JSON.stringify({ type: 'logs', id: 'x', payload: { target, lines: 5 } });
      return JSON.parse((await exchange(`${request}\n`, 1))[0]);
    };

    expect(JSON.stringify((await logs('mine')).data)).toContain('my line');
    for (const target of ['../../other', join(home.path, 'other'), 'x/../../../other']) {
      expect(await logs(target)).toMatchObject({ success: false, error: 'Invalid log target' });
    }
  });

  it('refuses a message that is too long and closes the connection', async () => {
    const answers = await exchange('x'.repeat(11 * 1024 * 1024));
    expect(answers).toHaveLength(1);
    expect(JSON.parse(answers[0])).toMatchObject({
      success: false,
      error: expect.stringContaining('too long'),
    });
    const [answer] = await exchange(`${ping}\n`, 1);
    expect(JSON.parse(answer).success).toBe(true);
    expect(home.daemonPid()).toBe(daemonPid);
  });
});
