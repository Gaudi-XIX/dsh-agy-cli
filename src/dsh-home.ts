/**
 * Thrown when `DSH_HOME` is missing or blank. The desktop shell and the
 * installer export it; a process that cannot see it must not guess `~/.dsh`,
 * because that guess writes hook-gate sandboxes, runtime overrides and session
 * maps into the user's C: drive profile.
 */
export class DshHomeUnresolvedError extends Error {
  readonly code = 'DSH_HOME_UNRESOLVED'

  constructor() {
    super(
      'DSH_HOME is not set (or is blank): agy-cli cannot resolve its data root. '
      + 'Set it for this command (DSH_HOME=<data root> <command>) or permanently '
      + '(setx DSH_HOME <data root>), then re-run. Diagnose with: npx dsh-agy-cli doctor',
    )
    this.name = 'DshHomeUnresolvedError'
  }
}

/**
 * DSH data root. `$DSH_HOME` is the only authority: the desktop shell and the
 * installer export it, and there is no second machine-level root to fall back
 * to (profiles live under it, so a fallback would be self-referential). A
 * missing value is a hard error, not a silent `~/.dsh`.
 */
export function resolveDshHomeEnv(): string | undefined {
  const fromEnv = process.env.DSH_HOME?.trim()
  return fromEnv !== undefined && fromEnv.length > 0 ? fromEnv : undefined
}

export function dshHome(): string {
  const fromEnv = resolveDshHomeEnv()
  if (fromEnv === undefined) throw new DshHomeUnresolvedError()
  return fromEnv
}
