const RETRY_DELAYS = [1000, 3000];

/** An answer that will not change by asking again. */
class FinalError extends Error {}

async function requestOnce(url: string, init?: RequestInit): Promise<unknown> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
  if (response.ok) return await response.json();

  let detail = '';
  try {
    const { error } = (await response.json()) as { error?: unknown };
    if (typeof error === 'string') detail = ` (${error})`;
  } catch {
    // No JSON body
  }
  const message = `HTTP ${response.status}${detail}`;
  const retryable = response.status >= 500 || response.status === 429;
  throw retryable ? new Error(message) : new FinalError(message);
}

/**
 * Request JSON from the deploy API. Network errors and 5xx answers are retried
 * briefly. Throws with every distinct reason, because a retry can fail for
 * another reason than the first attempt (deploy tokens work only once).
 */
export async function requestDeployApi<T>(
  url: string,
  init?: RequestInit,
  retryDelays = RETRY_DELAYS
): Promise<T> {
  const reasons = new Set<string>();
  for (let attempt = 0; ; attempt++) {
    try {
      return (await requestOnce(url, init)) as T;
    } catch (err) {
      const { message, cause } = err as Error;
      reasons.add(cause instanceof Error && cause.message ? cause.message : message);
      if (err instanceof FinalError || attempt >= retryDelays.length) break;
    }
    await new Promise((resolve) => setTimeout(resolve, retryDelays[attempt]));
  }
  throw new Error([...reasons].join(', then '));
}

/** `{}` means the project has no secrets. Anything but an object is an error. */
export function parseSecrets(body: unknown): Record<string, string> {
  const secrets = (body as null | { secrets?: unknown })?.secrets;
  if (!secrets || typeof secrets !== 'object' || Array.isArray(secrets)) {
    throw new Error('the answer contains no secrets field');
  }
  return secrets as Record<string, string>;
}
