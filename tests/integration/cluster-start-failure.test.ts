import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DAEMON_LOG_FILE, DAEMON_PID_FILE } from '../../src/constants.js';
import { eventually, httpGet, orkify, sleep, waitForFileText } from './test-utils.js';

const APP = 'test-broken-cluster';
const OTHER_APP = 'test-unaffected';
const PORT = 4340;
const OTHER_PORT = 4341;
const START_FAILED = 'Cluster primary failed to start within 10s';

/** A cluster primary that exits at once for as long as the `broken` file exists. */
describe('Cluster app that cannot start', () => {
  let dir: string;
  let broken: string;
  let primaryPid: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'orkify-broken-cluster-'));
    broken = join(dir, 'broken');
    primaryPid = join(dir, 'primary.pid');
    for (const [file, port] of Object.entries({ 'app.mjs': PORT, 'other.mjs': OTHER_PORT })) {
      writeFileSync(
        join(dir, file),
        `import { createServer } from 'node:http';
createServer((req, res) => res.end(String(process.pid))).listen(${port});`
      );
    }
    // --node-args apply to the primary, not to its workers
    writeFileSync(
      join(dir, 'preload.cjs'),
      `const fs = require('node:fs');
if (fs.existsSync(${JSON.stringify(broken)})) process.exit(1);
fs.writeFileSync(${JSON.stringify(primaryPid)}, String(process.pid));`
    );
  });

  afterAll(() => {
    for (const name of [APP, OTHER_APP]) orkify(`delete ${name}`);
    rmSync(dir, { recursive: true, force: true });
  });

  const upCluster = () =>
    orkify(
      `up ${join(dir, 'app.mjs')} -n ${APP} -w 2 --node-args="--require ${join(dir, 'preload.cjs')}"`
    );
  const isUp = (port: number) =>
    eventually(async () => {
      const { status, body } = await httpGet(`http://localhost:${port}/`);
      expect(status).toBe(200);
      return body;
    }, 30_000);

  it('does not take the daemon and other apps down when it fails to restart', async () => {
    orkify(`up ${join(dir, 'other.mjs')} -n ${OTHER_APP}`);
    const otherPid = await isUp(OTHER_PORT);
    upCluster();
    await isUp(PORT);
    const daemonPid = readFileSync(DAEMON_PID_FILE, 'utf-8');
    const logOffset = statSync(DAEMON_LOG_FILE).size;

    writeFileSync(broken, '');
    process.kill(Number(readFileSync(primaryPid, 'utf-8')), 'SIGKILL');
    await waitForFileText(DAEMON_LOG_FILE, START_FAILED, logOffset);
    await sleep(1000); // nothing must happen

    expect(existsSync(DAEMON_PID_FILE) && readFileSync(DAEMON_PID_FILE, 'utf-8')).toBe(daemonPid);
    expect((await httpGet(`http://localhost:${OTHER_PORT}/`)).body).toBe(otherPid);

    // Restarts go on, so it recovers once the cause is gone
    unlinkSync(broken);
    await isUp(PORT);
  }, 90_000);

  it('does not keep starting in the background after a failed `orkify up`', async () => {
    orkify(`delete ${APP}`);
    writeFileSync(broken, '');
    expect(upCluster()).toContain(START_FAILED);
    unlinkSync(broken);
    rmSync(primaryPid, { force: true });

    await sleep(6000); // nothing must happen; the next restart was due by now
    expect(existsSync(primaryPid)).toBe(false);
    expect(orkify('list')).not.toContain(APP);
  }, 60_000);
});
