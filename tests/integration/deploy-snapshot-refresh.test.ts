import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createTarball } from '../../src/deploy/tarball.js';
import { freePort, IsolatedHome } from './isolated-home.js';
import { IS_WINDOWS } from './setup.js';
import { eventually, httpGet, sleep } from './test-utils.js';

/**
 * `orkify restore` after `orkify deploy local` goes by the snapshot. A snapshot
 * from before the deploy would start the new files with the old settings.
 */
describe.skipIf(IS_WINDOWS)('snapshot after a local deploy', () => {
  const homes: IsolatedHome[] = [];
  afterAll(() => homes.forEach((home) => home.remove()));

  async function setup() {
    const home = new IsolatedHome();
    homes.push(home);
    const port = await freePort();

    const deploy = async (version: string) => {
      const dir = home.mkdir(version);
      writeFileSync(join(dir, 'package.json'), '{"name":"snapshot-refresh"}');
      writeFileSync(join(dir, 'next.config.js'), 'module.exports = {};');
      writeFileSync(
        join(dir, 'app.js'),
        `require('http').createServer((req, res) => res.end(JSON.stringify({
          version: '${version}',
          deploymentId: process.env.NEXT_DEPLOYMENT_ID,
          mode: process.env.MODE,
          secret: process.env.SECRET ?? null,
        }))).listen(${port});`
      );
      writeFileSync(
        join(dir, 'orkify.yml'),
        `version: 1
deploy:
  install: echo ok
  crashWindow: 1
processes:
  - name: app
    script: app.js
    workerCount: 1
    env:
      MODE: ${version}
`
      );
      const envFile = join(home.path, `${version}.env`);
      writeFileSync(envFile, `SECRET=secret-of-${version}`);
      const tarball = await createTarball(dir);
      // Local releases are named by the second
      await sleep(1100);
      home.run(['deploy', 'local', tarball, '--env-file', envFile]);
      rmSync(tarball);
    };

    const app = () =>
      eventually(async () => {
        const answer = await httpGet(`http://localhost:${port}/`);
        expect(answer.status).toBe(200);
        return JSON.parse(answer.body) as Record<string, null | string>;
      }, 20_000);

    const restart = () => {
      home.run(['kill']);
      home.run(['restore']);
    };

    return { home, deploy, app, restart };
  }

  it('restores the release that was deployed last, with its own settings', async () => {
    const { home, deploy, app, restart } = await setup();
    await deploy('v1');
    await app();
    home.run(['snap']);
    await deploy('v2');
    const deployed = await app();
    expect(deployed).toMatchObject({ version: 'v2', mode: 'v2', secret: 'secret-of-v2' });

    restart();
    expect(await app()).toEqual(deployed);
  }, 120_000);

  it('keeps a snapshot without environment free of secrets', async () => {
    const { home, deploy, app, restart } = await setup();
    await deploy('v1');
    await app();
    home.run(['snap', '--no-env']);
    await deploy('v2');
    const deployed = await app();

    expect(home.read('snapshot.yml')).not.toContain('secret-of-v');
    restart();
    expect(await app()).toMatchObject({ version: 'v2', secret: null });
    expect(deployed.version).toBe('v2');
  }, 120_000);

  it('does not write a snapshot nobody asked for', async () => {
    const { home, deploy, app } = await setup();
    await deploy('v1');
    await app();
    expect(existsSync(home.file('snapshot.yml'))).toBe(false);
  }, 120_000);
});
