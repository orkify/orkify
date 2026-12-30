import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ORKIFY_CONFIG_FILE } from '../../src/constants.js';
import { createTarball } from '../../src/deploy/tarball.js';
import { freePort } from './isolated-home.js';
import { eventually, httpGet, orkify, sleep } from './test-utils.js';

const APP_NAME = 'deploy-health-test';

interface Release {
  /** HTTP status of /health. */
  health: number;
  healthCheck?: boolean;
  killTimeout?: number;
  workers: number;
}

describe('Deploy with a health check', () => {
  const tempDirs: string[] = [];
  let port: number;

  beforeAll(async () => {
    port = await freePort();
  });

  afterAll(() => {
    orkify(`delete ${APP_NAME}`);
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  });

  async function deploy(version: string, release: Release): Promise<string> {
    const { health, healthCheck = true, killTimeout = 700, workers } = release;
    const dir = mkdtempSync(join(tmpdir(), `orkify-health-${version}-`));
    tempDirs.push(dir);
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'health', type: 'module' }));
    writeFileSync(
      join(dir, 'app.js'),
      `import { createServer } from 'node:http';
       createServer((req, res) => {
         res.setHeader('Connection', 'close');
         if (req.url === '/health') res.statusCode = ${health};
         res.end('${version}');
       }).listen(${port});`
    );
    writeFileSync(
      join(dir, ORKIFY_CONFIG_FILE),
      `version: 1
deploy:
  install: echo ok
  crashWindow: 1
processes:
  - name: ${APP_NAME}
    script: app.js
    port: ${port}
    workerCount: ${workers}
    killTimeout: ${killTimeout}
${healthCheck ? '    healthCheck: /health\n' : ''}`
    );
    const tarPath = await createTarball(dir);
    // Release names have a resolution of one second
    await sleep(1100);
    const output = orkify(`deploy local "${tarPath}"`, 90_000);
    rmSync(tarPath);
    return output;
  }

  const expectVersion = (version: string) =>
    eventually(async () =>
      expect(await httpGet(`http://localhost:${port}/`)).toEqual({ status: 200, body: version })
    );

  function expectRolledBack(output: string): void {
    expect(output).toContain(`New version failed to start: ${APP_NAME}, rolled back`);
    expect(output).not.toContain('Deploy complete');
  }

  it('fork mode: rolls back a release that answers with an error', async () => {
    expect(await deploy('f1', { health: 200, workers: 1 })).toContain('Deploy complete');
    await expectVersion('f1');
    expectRolledBack(await deploy('f2', { health: 500, workers: 1 }));
    await expectVersion('f1');
  }, 120_000);

  it('cluster mode: rolls back when the deploy has to restart the app', async () => {
    // Another number of workers: this is a start, not a reload
    expect(await deploy('c1', { health: 200, workers: 2 })).toContain('Deploy complete');
    await expectVersion('c1');
    expectRolledBack(await deploy('c2', { health: 500, workers: 2, killTimeout: 800 }));
    await expectVersion('c1');
  }, 120_000);

  it('does not look at the endpoint of an app without a health check', async () => {
    const output = await deploy('n1', { health: 500, healthCheck: false, workers: 1 });
    expect(output).toContain('Deploy complete');
    await expectVersion('n1');
  }, 120_000);
});
