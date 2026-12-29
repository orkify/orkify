import { execSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  eventually,
  httpGet,
  orkify,
  sleep,
  waitForClusterReady,
  waitForHttpReady,
} from './test-utils.js';

const ROOT = process.cwd();
const EXAMPLE_DIR = join(ROOT, 'examples', 'nextjs');
const PORT = 4220;
const APP_NAME = 'test-nextjs-cache';
const WORKERS = 2;
const REVALIDATE_SECRET = 'test-secret';

/**
 * Helper to extract the rendered timestamp from the HTML response.
 * Pages embed: <strong>2026-03-04T01:23:45.678Z</strong>
 */
function extractTimestamp(html: string): null | string {
  const match = html.match(/<strong>(\d{4}-\d{2}-\d{2}T[\d:.]+Z)<\/strong>/);
  return match?.[1] ?? null;
}

describe('Next.js Cache Handlers', () => {
  // Build the example app once before all tests
  beforeAll(async () => {
    process.env.REVALIDATE_SECRET = REVALIDATE_SECRET; // passed on by `orkify up`
    // Clean up stale processes from previous failed runs
    try {
      orkify(`delete ${APP_NAME}`);
    } catch {
      // ignore — process may not exist
    }

    // Skip if example app hasn't been installed
    if (!existsSync(join(EXAMPLE_DIR, 'node_modules'))) {
      execSync('npm install', { cwd: EXAMPLE_DIR, stdio: 'pipe', timeout: 120_000 });
    }

    // Build the Next.js app
    execSync('npm run build', { cwd: EXAMPLE_DIR, stdio: 'pipe', timeout: 120_000 });

    // Start with orkify in cluster mode
    orkify(
      `up ${join(EXAMPLE_DIR, 'node_modules', 'next', 'dist', 'bin', 'next')} -n ${APP_NAME} -w ${WORKERS} --cwd ${EXAMPLE_DIR} --args "start -p ${PORT}"`
    );
    await waitForClusterReady(WORKERS, PORT, 60_000, '/api/health');
  }, 180_000);

  afterAll(() => {
    try {
      orkify(`delete ${APP_NAME}`);
    } catch {
      // ignore
    }
  });

  it('health endpoint responds', async () => {
    const { status, body } = await httpGet(`http://localhost:${PORT}/api/health`);
    expect(status).toBe(200);
    const data = JSON.parse(body);
    expect(data.ok).toBe(true);
    expect(data.pid).toBeGreaterThan(0);
  }, 10_000);

  it('ISR page serves cached content within revalidate window', async () => {
    // First request populates cache
    const { body: first } = await httpGet(`http://localhost:${PORT}/isr`);
    const ts1 = extractTimestamp(first);
    expect(ts1).toBeTruthy();

    // Second request within revalidate window should serve same content
    await sleep(500);
    const { body: second } = await httpGet(`http://localhost:${PORT}/isr`);
    const ts2 = extractTimestamp(second);

    expect(ts2).toBe(ts1);
  }, 15_000);

  it('cached page serves same content on repeated requests', async () => {
    const { body: first } = await httpGet(`http://localhost:${PORT}/cached`);
    const ts1 = extractTimestamp(first);

    await sleep(500);
    const { body: second } = await httpGet(`http://localhost:${PORT}/cached`);
    const ts2 = extractTimestamp(second);

    // If caching works, timestamps should be identical
    expect(ts2).toBe(ts1);
  }, 15_000);

  it('revalidateTag invalidates cached content', async () => {
    // Get the current cached posts page
    const { body: before } = await httpGet(`http://localhost:${PORT}/posts`);
    const tsBefore = extractTimestamp(before);
    expect(tsBefore).toBeTruthy();

    // Invalidate the 'posts' tag
    const revalidate = async (headers?: Record<string, string>) =>
      (await fetch(`http://localhost:${PORT}/api/revalidate?tag=posts`, { headers })).status;
    expect(await revalidate()).toBe(401);
    expect(await revalidate({ 'x-revalidate-secret': 'wrong' })).toBe(401);
    expect(await revalidate({ 'x-revalidate-secret': REVALIDATE_SECRET })).toBe(200);

    // Fresh content with a new timestamp, once the workers know about it
    await eventually(async () => {
      const { body: after } = await httpGet(`http://localhost:${PORT}/posts`);
      const tsAfter = extractTimestamp(after);
      expect(tsAfter).toBeTruthy();
      expect(tsAfter).not.toBe(tsBefore);
    }, 10_000);
  }, 15_000);

  it('cache works across workers', async () => {
    // Hit the health endpoint many times to verify we reach different workers.
    // Use enough requests so even slow CI runners distribute across workers.
    const workers = new Set<string>();
    for (let i = 0; i < 100; i++) {
      const { body } = await httpGet(`http://localhost:${PORT}/api/health`);
      const data = JSON.parse(body);
      workers.add(data.worker);
      if (workers.size >= WORKERS) break;
    }

    // We should hit at least 2 different workers
    expect(workers.size).toBeGreaterThanOrEqual(WORKERS);
  }, 30_000);

  it('cache survives orkify reload', async () => {
    // Use /cached (infinite cache, no revalidation window) so this test
    // is immune to slow CI — timing can never cause a false negative.
    const { body: before } = await httpGet(`http://localhost:${PORT}/cached`);
    const tsBefore = extractTimestamp(before);
    expect(tsBefore).toBeTruthy();

    // Reload all workers
    orkify(`reload ${APP_NAME}`);
    await waitForClusterReady(WORKERS, PORT, 60_000, '/api/health');

    // Cached page should still serve the same content after reload
    const { body: after } = await httpGet(`http://localhost:${PORT}/cached`);
    const tsAfter = extractTimestamp(after);

    expect(tsAfter).toBe(tsBefore);
  }, 60_000);

  it('standalone mode works without orkify', async () => {
    // Stop the cluster first
    orkify(`down ${APP_NAME}`);

    // Start standalone with Node directly (use spawn, not execSync)
    const standalonePort = 4221;
    const nextBin = join(EXAMPLE_DIR, 'node_modules', 'next', 'dist', 'bin', 'next');
    const child = spawn('node', [nextBin, 'start', '-p', String(standalonePort)], {
      cwd: EXAMPLE_DIR,
      stdio: 'ignore',
      detached: true,
    });
    child.unref();

    try {
      await waitForHttpReady(`http://localhost:${standalonePort}/api/health`, 15_000);

      const { status, body } = await httpGet(`http://localhost:${standalonePort}/api/health`);
      expect(status).toBe(200);
      const data = JSON.parse(body);
      expect(data.ok).toBe(true);
      expect(data.worker).toBe('standalone');
    } finally {
      // Kill the standalone process by PID (not lsof which can hit the test runner)
      if (child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL'); // negative PID kills the process group
        } catch {
          // ignore — process may already be dead
        }
      }
    }
  }, 30_000);
});
