/**
 * Pinned agy version record.
 *
 * The pinned value is the agy build this checkout was verified against. Upgrading
 * agy is an explicit act: change `PINNED_AGY_VERSION` in this file and commit
 * it, so the version drift is always visible in `git log` and greppable in the
 * source. `npm run agy:pin` reports the drift and exits non-zero when the
 * installed binary no longer matches. An unreadable binary is a distinct
 * outcome: the probe script exits 2 rather than reporting a false "no drift".
 *
 * `minimumAgyVersion` (provider config) is a lower bound and stays separate: it
 * gates compatibility, this file records the exact expected build.
 */

export const PINNED_AGY_VERSION = '1.5.19'

export interface AgyVersionPin {
  pinned: string
  actual: string | undefined
  /** null = binary unreadable (unknown), not a confirmed match. */
  drifted: boolean | null
}

/**
 * Compare the installed agy version against the pinned one.
 *
 * `null` means the version could not be read at all: that is neither a match
 * nor a confirmed drift, and the probe maps it to exit code 2 so a missing or
 * broken binary can never be reported as "no drift".
 */
export function checkAgyVersionPin(actual: string | undefined): AgyVersionPin {
  return {
    pinned: PINNED_AGY_VERSION,
    actual,
    drifted: actual === undefined ? null : actual !== PINNED_AGY_VERSION,
  }
}