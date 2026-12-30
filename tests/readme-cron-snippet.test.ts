import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it } from 'vitest';

/** The route from the README, the way a user would copy it. */
function routeFromReadme(): (request: Request) => Promise<Response | undefined> {
  const readme = readFileSync(join(import.meta.dirname, '..', 'README.md'), 'utf-8');
  const section = readme.slice(readme.indexOf('### Cron Secret'));
  const source = /```ts\n([\s\S]*?)```/.exec(section)?.[1];
  if (!source?.includes('ORKIFY_CRON_SECRET')) throw new Error('Cron snippet not found');
  const js = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports: { GET?: (request: Request) => Promise<Response | undefined> } = {};
  new Function('exports', js)(exports);
  if (!exports.GET) throw new Error('Cron snippet has no GET');
  return exports.GET;
}

const request = (authorization?: string) =>
  new Request('http://127.0.0.1/api/cron/job', {
    headers: authorization ? { authorization } : {},
  });

describe('cron route in the README', () => {
  const GET = routeFromReadme();

  afterEach(() => {
    delete process.env.ORKIFY_CRON_SECRET;
  });

  it.each([undefined, 'Bearer undefined', 'Bearer ', 'Bearer null'])(
    'refuses "%s" when the app runs without a cron secret',
    async (authorization) => {
      delete process.env.ORKIFY_CRON_SECRET;
      expect((await GET(request(authorization)))?.status).toBe(401);
    }
  );

  it('refuses everything when the secret is empty', async () => {
    process.env.ORKIFY_CRON_SECRET = '';
    expect((await GET(request('Bearer ')))?.status).toBe(401);
  });

  it('lets the daemon in and nobody else', async () => {
    process.env.ORKIFY_CRON_SECRET = 'the-secret';
    expect(await GET(request('Bearer the-secret'))).toBeUndefined();
    expect((await GET(request('Bearer other')))?.status).toBe(401);
    expect((await GET(request()))?.status).toBe(401);
  });
});
