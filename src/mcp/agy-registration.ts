/**
 * AGY configuration roots and the ownership marker this plugin leaves on the
 * entries it once wrote into them.
 *
 * The bridge used to register itself as an MCP server in AGY's
 * `mcp_config.json` and to grant itself a wildcard rule in AGY's
 * `settings.json`. Both files belong to the user, and the ACP transport carries
 * the server descriptor in-band on `session/new` instead, so nothing here
 * writes a config any more. The marker and the roots stay because the one-shot
 * cleanup in `agy-legacy-cleanup.ts` needs them to find, back up, and remove
 * what earlier versions left behind.
 */
import { rename } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'

/** The MCP server name AGY shows for this bridge. */
export const AGY_MCP_SERVER_NAME = 'dsh'

/** Marks an entry as owned by this plugin so cleanup never touches foreign servers. */
export const AGY_OWNER_TAG = 'dsh-agy-cli'

/**
 * The directory AGY reads `mcp_config.json` and `agents/` from.
 *
 * It is the `config` child of the `~/.gemini` directory — not the CLI data
 * directory, and not the old nested `gemini-root-config` path. Verified on
 * 1.5.28 with isolated home directories: a config placed only in
 * `~/.gemini/config` is listed by `agy mcp list`, a template placed only in
 * `~/.gemini/config/agents` is listed by `agy agents`, and the nested copies
 * are ignored ("No MCP servers configured.").
 *
 * `HOME`/`USERPROFILE` do relocate it on 1.5.28, so a process-environment
 * sandbox works; tests still pass `configRoot` so they never touch the real
 * user config.
 */
export function agyConfigRoot(): string {
  const explicit = process.env.DSH_AGY_CONFIG_ROOT
  if (typeof explicit === 'string' && explicit.trim().length > 0) return explicit.trim()
  return join(homedir(), '.gemini', 'config')
}

/**
 * The directory AGY reads `settings.json` from.
 *
 * Settings live under the CLI data root (`~/.gemini/antigravity-cli/`), not in
 * the MCP config root. Measured with a signed probe rule: a rule added beside
 * `mcp_config.json` never reaches the `Allow:[...]` table AGY logs at startup,
 * while the same rule added to this file shows up immediately. Only this file
 * is ever loaded.
 */
export function agySettingsRoot(): string {
  const explicit = process.env.DSH_AGY_SETTINGS_ROOT
  if (typeof explicit === 'string' && explicit.trim().length > 0) return explicit.trim()
  return join(homedir(), '.gemini', 'antigravity-cli')
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * True when the entry was written by this plugin.
 *
 * This header is the only ownership signal earlier versions left on disk: the
 * entry name alone is not one, because a user-managed server may be called
 * `dsh` too. Cleanup removes exactly the entries this predicate accepts.
 */
export function isOwnedEntry(value: unknown): boolean {
  if (!isRecord(value)) return false
  const headers = value.headers
  if (!isRecord(headers)) return false
  return headers['x-dsh-owner'] === AGY_OWNER_TAG
}

/**
 * Verdict on the on-disk entry this plugin used to keep. The disk registration
 * is retired, so nothing produces these verdicts any more; the type remains
 * only because `DshToolBridgeHandle` in `src/provider/agy.ts` still names the
 * optional `registrationState` field. Remove the field and this type together.
 */
export type AgyMcpRegistrationState =
  | { kind: 'consistent' }
  | { kind: 'drift'; currentUrl: string | undefined; expectedUrl: string }
  | { kind: 'missing' }
  | { kind: 'foreign'; currentUrl: string | undefined }
  | { kind: 'unreadable'; error: string }

/** Upper bound on rename retries; the AGY writer only holds the file briefly. */
export const RENAME_MAX_RETRIES = 12

/** Base backoff: retry n waits RENAME_BACKOFF_MS * (n + 1). */
export const RENAME_BACKOFF_MS = 40

export interface RenameWithRetryDeps {
  readonly renameImpl?: (from: string, to: string) => Promise<void>
  readonly sleepImpl?: (ms: number) => Promise<void>
}

/**
 * Rename with the bounded retry this module always used.
 *
 * Provenance of the two numbers: commit cc4b80f (2026-11-30) introduced both
 * the loop and the comment that fresh temp files are briefly held open by
 * AV/indexer on Windows. No measurement of that hold exists in this repo, so
 * 12 tries and 40 ms are implementation-as-convention rather than observed
 * data; the tests lock the behaviour so it cannot drift silently.
 */
export async function renameWithRetry(from: string, to: string, deps: RenameWithRetryDeps = {}): Promise<void> {
  const renameImpl = deps.renameImpl ?? rename
  const sleepImpl =
    deps.sleepImpl ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)))
  for (let attempt = 0; ; attempt += 1) {
    try {
      await renameImpl(from, to)
      break
    } catch (error) {
      // Fresh temp files are briefly held open by AV/indexer on Windows.
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      const transient = code === 'EPERM' || code === 'EACCES' || code === 'EBUSY'
      if (!transient || attempt >= RENAME_MAX_RETRIES) throw error
      await sleepImpl(RENAME_BACKOFF_MS * (attempt + 1))
    }
  }
}
