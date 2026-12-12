/**
 * Register the DSH tool bridge as an MCP server inside the AGY CLI.
 *
 * AGY keeps its MCP server table in the shared config root
 * (`~/.gemini/config/`, see {@link agyConfigRoot}) and its settings under the
 * CLI data root (see {@link agySettingsRoot}), so this is the one place where
 * the plugin writes outside the DSH profile.
 * Three rules keep that honest:
 *
 * 1. every write is attributed — the entry is named and tagged by this plugin,
 *    so it can be identified again on the next start;
 * 2. registration is bound to the plugin lifecycle: the entry is written when
 *    the provider becomes active and removed when it stops, so uninstalling or
 *    disabling the plugin does not leave a live endpoint behind;
 * 3. an allow rule is written alongside the entry, because headless AGY cannot
 *    prompt for the `mcp` permission and auto-denies every MCP call without one
 *    (stderr: `a tool required the "mcp" permission that headless mode cannot
 *    prompt for, so it was auto-denied`). The rule is the server-scoped
 *    wildcard `mcp(<server>/*)` — the syntax AGY itself documents for its
 *    bundled servers (`mcp(chrome_devtools/*)` appears in the CLI binary).
 *    `mcp(<server>)` alone does not match, and the bare `mcp(*)` would hand
 *    AGY every MCP server on the machine. Enumerating one rule per tool was
 *    the original approach and is what forced this plugin to rewrite the file
 *    every time DSH changed its tool set; the wildcard makes DSH-side grants
 *    the only control point.
 *
 * The edit is a read-modify-write of the AGY config with a backup, matching
 * what the AGY CLI itself does for `agy mcp add`. The AGY CLI is used only to
 * locate the config root, never to mutate it: `agy mcp add` cannot express the
 * "replace my previous entry" semantics this needs, and it has no equivalent
 * for the permission rules.
 */
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

/** The MCP server name AGY shows for this bridge. */
export const AGY_MCP_SERVER_NAME = 'dsh'

/** Marks an entry as owned by this plugin so cleanup never touches foreign servers. */
const OWNER_TAG = 'dsh-agy-cli'

export interface AgyMcpEntry {
  readonly url: string
  readonly token: string
  /** Exposed tool names, used to scope the AGY-side allow rules. */
  readonly toolNames?: readonly string[]
}

export interface AgyMcpConfigFile {
  readonly path: string
  readonly root: Record<string, unknown>
}

export interface AgyMcpRegistrationOptions {
  /** Overrides the AGY MCP-config root; tests pass a temporary directory. */
  readonly configRoot?: string
  /**
   * Overrides the AGY settings root; defaults to {@link agySettingsRoot}. The
   * two roots are independent: this one decides where `settings.json` lives,
   * `configRoot` where `mcp_config.json` lives.
   */
  readonly settingsRoot?: string
  readonly logger?: (message: string) => void
}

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
 *
 * Getting this wrong is silent in the worst way: the nested file looks correct
 * on disk, and every MCP tool call is then auto-denied in headless mode. AGY
 * logs the real table as `CLI settings initialized: permissions=&{Allow:[...]}`,
 * which is the fastest way to confirm which file won.
 */
export function agySettingsRoot(): string {
  const explicit = process.env.DSH_AGY_SETTINGS_ROOT
  if (typeof explicit === 'string' && explicit.trim().length > 0) return explicit.trim()
  return join(homedir(), '.gemini', 'antigravity-cli')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function mcpConfigPath(options: AgyMcpRegistrationOptions): string {
  return join(options.configRoot ?? agyConfigRoot(), 'mcp_config.json')
}

function settingsPath(options: AgyMcpRegistrationOptions): string {
  return join(options.settingsRoot ?? agySettingsRoot(), 'settings.json')
}

async function readConfig(path: string): Promise<Record<string, unknown>> {
  if (!existsSync(path)) return { mcpServers: {} }
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as unknown
    if (!isRecord(parsed)) return { mcpServers: {} }
    const servers = parsed.mcpServers
    return { ...parsed, mcpServers: isRecord(servers) ? { ...servers } : {} }
  } catch (error) {
    // Never overwrite a config that exists but cannot be parsed: that file is
    // the user's, and silently replacing it would drop their other servers.
    throw new Error(`AGY MCP config at ${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** True when the entry was written by this plugin. */
export function isOwnedEntry(value: unknown): boolean {
  if (!isRecord(value)) return false
  const headers = value.headers
  if (!isRecord(headers)) return false
  return headers['x-dsh-owner'] === OWNER_TAG
}

function entryFor(entry: AgyMcpEntry): Record<string, unknown> {
  return {
    type: 'http',
    url: entry.url,
    headers: {
      'x-dsh-owner': OWNER_TAG,
      authorization: `Bearer ${entry.token}`,
    },
  }
}

/** Verdict on the on-disk entry for this bridge; `unreadable`/`foreign` are reported, not thrown. */
export type AgyMcpRegistrationState =
  | { kind: 'consistent' }
  | { kind: 'drift'; currentUrl: string | undefined; expectedUrl: string }
  | { kind: 'missing' }
  | { kind: 'foreign'; currentUrl: string | undefined }
  | { kind: 'unreadable'; error: string }

export interface ReadAgyMcpRegistrationOptions {
  readonly url: string
  readonly token: string
  readonly configRoot?: string
}

/** Compare the registration file with the live endpoint without writing. */
export async function readAgyMcpRegistration(
  options: ReadAgyMcpRegistrationOptions,
): Promise<AgyMcpRegistrationState> {
  const path = mcpConfigPath(options)
  let root: Record<string, unknown>
  try {
    root = await readConfig(path)
  } catch (error) {
    return { kind: 'unreadable', error: error instanceof Error ? error.message : String(error) }
  }
  const servers = isRecord(root.mcpServers) ? root.mcpServers : {}
  const current = servers[AGY_MCP_SERVER_NAME]
  if (current === undefined) return { kind: 'missing' }
  const currentUrl = isRecord(current) && typeof current.url === 'string' ? current.url : undefined
  // A server named dsh that this plugin did not write belongs to the user.
  if (!isOwnedEntry(current)) return { kind: 'foreign', currentUrl }
  const headers = isRecord(current) && isRecord(current.headers) ? current.headers : {}
  const authorization = typeof headers.authorization === 'string' ? headers.authorization : undefined
  if (currentUrl === options.url && authorization === `Bearer ${options.token}`) return { kind: 'consistent' }
  return { kind: 'drift', currentUrl, expectedUrl: options.url }
}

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
async function writeConfig(path: string, root: Record<string, unknown>): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const backup = `${path}.dsh-agy-cli.bak`
  if (existsSync(path) && !existsSync(backup)) {
    await writeFile(backup, await readFile(path), { encoding: 'utf8' })
  }
  const temporary = `${path}.dsh-agy-cli.tmp`
  await writeFile(temporary, `${JSON.stringify(root, null, 2)}\n`, { encoding: 'utf8' })
  await renameWithRetry(temporary, path)
}

/**
 * The single allow rule this plugin needs: the server-scoped wildcard. AGY
 * matches `mcp(<server>/*)` (the syntax its own binary documents, e.g.
 * `mcp(chrome_devtools/*)`), so every DSH tool the bridge reports is granted
 * without enumerating names — and a DSH tool added later needs no config edit.
 */
export function agyAllowRule(_toolName?: string): string {
  return `mcp(${AGY_MCP_SERVER_NAME}/*)`
}

function isAllowRuleForThisBridge(rule: string): boolean {
  return rule.startsWith(`mcp(${AGY_MCP_SERVER_NAME}/`)
}

/**
 * Read the AGY settings file. A file that exists but cannot be parsed is an
 * error rather than an empty document: overwriting it would drop the user's
 * trusted workspaces and unrelated permission rules.
 */
async function readSettings(path: string): Promise<Record<string, unknown>> {
  if (!existsSync(path)) return {}
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as unknown
    return isRecord(parsed) ? { ...parsed } : {}
  } catch (error) {
    throw new Error(`AGY settings at ${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Add this bridge's allow rules to the AGY settings, replacing any rules left
 * by a previous run and preserving every other entry verbatim.
 */
async function writeAllowRules(
  rules: readonly string[],
  options: AgyMcpRegistrationOptions,
): Promise<string> {
  const path = settingsPath(options)
  const root = await readSettings(path)
  const permissions = isRecord(root.permissions) ? { ...root.permissions } : {}
  const existing = Array.isArray(permissions.allow) ? permissions.allow : []
  const foreign = existing.filter(
    (rule): rule is string => typeof rule === 'string' && !isAllowRuleForThisBridge(rule),
  )
  if (rules.length === 0 && foreign.length === existing.length) return path
  permissions.allow = [...foreign, ...rules]
  await writeConfig(path, { ...root, permissions })
  options.logger?.(`allowed ${rules.length} AGY MCP tool(s) in ${path}`)
  return path
}

/** Drop this bridge's allow rules, leaving foreign rules untouched. */
async function clearAllowRules(options: AgyMcpRegistrationOptions): Promise<boolean> {
  const path = settingsPath(options)
  if (!existsSync(path)) return false
  const root = await readSettings(path)
  if (!isRecord(root.permissions)) return false
  const permissions = { ...root.permissions }
  const existing = Array.isArray(permissions.allow) ? permissions.allow : []
  const foreign = existing.filter(
    (rule): rule is string => typeof rule === 'string' && !isAllowRuleForThisBridge(rule),
  )
  if (foreign.length === existing.length) return false
  if (foreign.length === 0) delete permissions.allow
  else permissions.allow = foreign
  if (Object.keys(permissions).length === 0) delete root.permissions
  else root.permissions = permissions
  await writeConfig(path, root)
  options.logger?.(`removed this plugin's AGY allow rules from ${path}`)
  return true
}

/**
 * Write (or replace) this plugin's AGY MCP server entry. Returns false when the
 * on-disk entry belongs to someone else; that entry is left untouched.
 */
export async function registerAgyMcpServer(
  entry: AgyMcpEntry,
  options: AgyMcpRegistrationOptions = {},
): Promise<boolean> {
  const path = mcpConfigPath(options)
  const root = await readConfig(path)
  const servers = root.mcpServers as Record<string, unknown>
  const current = servers[AGY_MCP_SERVER_NAME]
  // A server named "dsh" that this plugin did not write belongs to the user;
  // the same isOwnedEntry verdict the cleanup path uses decides it here.
  if (current !== undefined && !isOwnedEntry(current)) {
    options.logger?.(`AGY MCP server "${AGY_MCP_SERVER_NAME}" at ${path} is not owned by this plugin; leaving it in place`)
    return false
  }
  servers[AGY_MCP_SERVER_NAME] = entryFor(entry)
  await writeConfig(path, { ...root, mcpServers: servers })
  options.logger?.(`registered AGY MCP server "${AGY_MCP_SERVER_NAME}" at ${path}`)
  await writeAllowRules([agyAllowRule()], options)
  return true
}

/**
 * Remove this plugin's AGY MCP server entry, leaving every other entry alone.
 * Returns true when an entry was actually removed.
 */
export async function unregisterAgyMcpServer(
  options: AgyMcpRegistrationOptions = {},
): Promise<boolean> {
  const path = mcpConfigPath(options)
  if (!existsSync(path)) return false
  const root = await readConfig(path)
  const servers = root.mcpServers as Record<string, unknown>
  const current = servers[AGY_MCP_SERVER_NAME]
  if (current === undefined) {
    // The entry can be gone while the allow rules survive a crashed session;
    // clearing them is still this plugin's job.
    await clearAllowRules(options).catch(() => false)
    return false
  }
  // Only remove an entry this plugin wrote; a user-managed server that happens
  // to be named "dsh" is theirs to keep.
  if (!isOwnedEntry(current)) {
    options.logger?.(`AGY MCP server "${AGY_MCP_SERVER_NAME}" is not owned by this plugin; leaving it in place`)
    return false
  }
  delete servers[AGY_MCP_SERVER_NAME]
  await writeConfig(path, { ...root, mcpServers: servers })
  options.logger?.(`removed AGY MCP server "${AGY_MCP_SERVER_NAME}" from ${path}`)
  await clearAllowRules(options).catch(() => false)
  return true
}

