/**
 * One-shot removal of the MCP registration earlier versions of this plugin
 * wrote into AGY's own configuration files.
 *
 * AGY reads `mcp_config.json` at startup whether or not the ACP transport is
 * used, so a stale entry left there keeps a second server namespace alive
 * (probe3 measured `dsh` and `dsh_e29bbd06` in one session, the hash-suffixed
 * one being the in-band descriptor). The disk entry also points at a port the
 * next process no longer listens on.
 *
 * Two rules bound what this may touch:
 * - a server entry is owned only when {@link isOwnedEntry} accepts it, so a
 *   user-managed server that happens to be called `dsh` survives;
 * - the only settings rule removed is the wildcard this plugin granted for its
 *   own server. Everything else in both files is preserved byte-for-byte
 *   through a read-modify-write of the parsed object.
 *
 * Removing something from a file the user owns is irreversible by nature, so a
 * run that finds anything owned first copies both files into
 * `<config root>/.dsh-agy-cli.bak-<YYYYMMDD-HHmmss>/` and reports the absolute
 * paths through `logger`. A run that finds nothing owned writes nothing and
 * makes no backup, which is what makes the cleanup safe to run on every start.
 */
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'

import {
  AGY_MCP_SERVER_NAME,
  agyConfigRoot,
  agySettingsRoot,
  isOwnedEntry,
  isRecord,
  renameWithRetry,
} from './agy-registration.js'

const SETTINGS_PERMISSIONS = 'permissions'
const SETTINGS_ALLOW = 'allow'

export interface AgyLegacyCleanupOptions {
  readonly configRoot?: string | undefined
  readonly settingsRoot?: string | undefined
  readonly logger?: ((message: string) => void) | undefined
  readonly now?: (() => Date) | undefined
}

export interface AgyLegacyCleanupResult {
  /** Server names removed from `mcp_config.json`. */
  readonly removedServers: readonly string[]
  /** Allow rules removed from `settings.json`. */
  readonly removedRules: readonly string[]
  /** Absolute path of the backup directory, absent when nothing needed removing. */
  readonly backupDirectory: string | undefined
  /** Absolute paths of the files copied into {@link backupDirectory}. */
  readonly backupFiles: readonly string[]
  /** Entries that were recognised but deliberately left alone, and unreadable files. */
  readonly notes: readonly string[]
}

type JsonRead =
  | { kind: 'ok'; value: Record<string, unknown> }
  | { kind: 'missing' }
  | { kind: 'unreadable'; error: string }

async function readJsonRecord(path: string): Promise<JsonRead> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' }
    return { kind: 'unreadable', error: messageOf(error) }
  }
  try {
    const parsed: unknown = JSON.parse(text)
    if (!isRecord(parsed)) return { kind: 'unreadable', error: 'not a JSON object' }
    return { kind: 'ok', value: parsed }
  } catch (error) {
    return { kind: 'unreadable', error: messageOf(error) }
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isOwnedRule(rule: unknown): boolean {
  return typeof rule === 'string' && rule.startsWith(`mcp(${AGY_MCP_SERVER_NAME}/`)
}

function stampOf(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

async function writeJson(path: string, value: Record<string, unknown>): Promise<void> {
  const temporary = `${path}.dsh-agy-cli.tmp`
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await renameWithRetry(temporary, path)
}

/**
 * Remove this plugin's legacy MCP registration.
 *
 * Idempotent: a second run finds no owned entry or rule, so it returns empty
 * lists and an undefined `backupDirectory` without writing or copying anything.
 */
export async function cleanupLegacyAgyRegistration(
  options: AgyLegacyCleanupOptions = {},
): Promise<AgyLegacyCleanupResult> {
  const configRoot = options.configRoot ?? agyConfigRoot()
  const settingsRoot = options.settingsRoot ?? agySettingsRoot()
  const configPath = join(configRoot, 'mcp_config.json')
  const settingsPath = join(settingsRoot, 'settings.json')
  const notes: string[] = []

  const config = await readJsonRecord(configPath)
  const settings = await readJsonRecord(settingsPath)
  if (config.kind === 'unreadable') notes.push(`unreadable:${configPath}`)
  if (settings.kind === 'unreadable') notes.push(`unreadable:${settingsPath}`)

  const servers = config.kind === 'ok' && isRecord(config.value.mcpServers)
    ? config.value.mcpServers
    : undefined
  const ownedServers = servers === undefined
    ? []
    : Object.keys(servers).filter(name => isOwnedEntry(servers[name]))
  for (const name of servers === undefined ? [] : Object.keys(servers)) {
    if (!ownedServers.includes(name) && name === AGY_MCP_SERVER_NAME) notes.push(`foreign:${name}`)
  }

  const permissions = settings.kind === 'ok' && isRecord(settings.value[SETTINGS_PERMISSIONS])
    ? settings.value[SETTINGS_PERMISSIONS]
    : undefined
  const allow = permissions !== undefined && Array.isArray(permissions[SETTINGS_ALLOW])
    ? permissions[SETTINGS_ALLOW]
    : []
  const ownedRules = allow.filter(rule => isOwnedRule(rule))

  if (ownedServers.length === 0 && ownedRules.length === 0) {
    return { removedServers: [], removedRules: [], backupDirectory: undefined, backupFiles: [], notes }
  }

  const backupDirectory = join(
    configRoot,
    `.dsh-agy-cli.bak-${stampOf(options.now?.() ?? new Date())}`,
  )
  await mkdir(backupDirectory, { recursive: true })
  const backupFiles: string[] = []
  for (const source of [configPath, settingsPath]) {
    if (!existsSync(source)) continue
    const target = join(backupDirectory, basename(source))
    await copyFile(source, target)
    backupFiles.push(target)
    options.logger?.(`backed up ${source} -> ${target}`)
  }

  if (config.kind === 'ok' && ownedServers.length > 0 && servers !== undefined) {
    const next: Record<string, unknown> = { ...servers }
    for (const name of ownedServers) delete next[name]
    await writeJson(configPath, { ...config.value, mcpServers: next })
  }

  if (settings.kind === 'ok' && ownedRules.length > 0 && permissions !== undefined) {
    const nextAllow = allow.filter(rule => !isOwnedRule(rule))
    const nextPermissions: Record<string, unknown> = { ...permissions }
    if (nextAllow.length === 0) delete nextPermissions[SETTINGS_ALLOW]
    else nextPermissions[SETTINGS_ALLOW] = nextAllow
    const nextSettings: Record<string, unknown> = { ...settings.value }
    if (Object.keys(nextPermissions).length === 0) delete nextSettings[SETTINGS_PERMISSIONS]
    else nextSettings[SETTINGS_PERMISSIONS] = nextPermissions
    await writeJson(settingsPath, nextSettings)
  }

  options.logger?.(
    `removed ${ownedServers.length} legacy MCP server entr${ownedServers.length === 1 ? 'y' : 'ies'}`
    + ` and ${ownedRules.length} allow rule${ownedRules.length === 1 ? '' : 's'}`,
  )
  return { removedServers: ownedServers, removedRules: ownedRules, backupDirectory, backupFiles, notes }
}
