/**
 * Variables only the daemon needs. The API key can read the project's secrets,
 * so managed apps and deploy commands do not inherit it.
 */
const DAEMON_ONLY = ['ORKIFY_API_KEY', 'ORKIFY_API_HOST', 'ORKIFY_CRASH_RECOVERY'];

/** Copy of `env` without the variables that are meant for the daemon only. */
export function childEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const result = { ...env } as Record<string, string>;
  for (const key of DAEMON_ONLY) delete result[key];
  return result;
}
