/**
 * Single source of the environment for every agy child process.
 *
 * The upstream auto-updater only honours the literal lowercase 'true' and reads
 * the flag before the update TTL, so a spawn that misses these keys silently
 * re-enables background updates (closing over the pinned binary). The keys are
 * therefore applied last, after any caller-supplied env, and callers must not
 * spell them out themselves — `tests/agy-child-env-single-source.test.mjs`
 * fails if the literal key appears anywhere else under `src/` or `scripts/`.
 *
 * Adding a spawn point: import `buildAgyChildEnv` and pass the result as `env`.
 */

export const AGY_CHILD_ENV: Readonly<Record<string, string>> = Object.freeze({
  AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
  // Telemetry kill switches: AGY's Clearcut client retries every 5s with no
  // backoff when offline, which saturates the network on a disconnected host.
  DO_NOT_TRACK: '1',
  ANTIGRAVITY_DISABLE_TELEMETRY: 'true',
  GOOGLE_CLOUD_DISABLE_TELEMETRY: 'true',
  DISABLE_TELEMETRY: 'true',
})

/**
 * Merge `base` (default: the current process env) and caller `extra` into an
 * agy child env, with `AGY_CHILD_ENV` applied last so no caller can re-enable
 * the updater or telemetry.
 */
export function buildAgyChildEnv(
  base: NodeJS.ProcessEnv = process.env,
  extra?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  return { ...base, ...extra, ...AGY_CHILD_ENV }
}