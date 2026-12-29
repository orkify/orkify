import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseSecrets, requestDeployApi } from '../../src/deploy/api.js';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

describe('deploy API requests', () => {
  afterEach(() => vi.unstubAllGlobals());

  function answers(...list: Array<Error | Response>) {
    const fetchMock = vi.fn();
    for (const answer of list) {
      if (answer instanceof Error) fetchMock.mockRejectedValueOnce(answer);
      else fetchMock.mockResolvedValueOnce(answer);
    }
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('retries network errors and 5xx answers', async () => {
    const mock = answers(new Error('fetch failed'), json(503, {}), json(200, { ok: 1 }));
    expect(await requestDeployApi('http://x', undefined, [1, 1])).toEqual({ ok: 1 });
    expect(mock).toHaveBeenCalledTimes(3);
  });

  it('gives up after the last retry', async () => {
    const mock = answers(json(503, {}), json(503, {}), json(503, {}));
    await expect(requestDeployApi('http://x', undefined, [1, 1])).rejects.toThrow(/^HTTP 503$/);
    expect(mock).toHaveBeenCalledTimes(3);
  });

  it('does not retry a refused request', async () => {
    const mock = answers(json(403, { error: 'missing permission' }));
    await expect(requestDeployApi('http://x', undefined, [1])).rejects.toThrow(
      'HTTP 403 (missing permission)'
    );
    expect(mock).toHaveBeenCalledTimes(1);
  });

  it('names the first reason when a retry fails for another one', async () => {
    answers(json(500, {}), json(401, { error: 'Token already used' }));
    await expect(requestDeployApi('http://x', undefined, [1])).rejects.toThrow(
      'HTTP 500, then HTTP 401 (Token already used)'
    );
  });

  it('tells "no secrets" from an answer without secrets', () => {
    expect(parseSecrets({ secrets: {} })).toEqual({});
    for (const body of [{}, null, { secrets: null }, { secrets: [] }]) {
      expect(() => parseSecrets(body)).toThrow('no secrets field');
    }
  });
});
