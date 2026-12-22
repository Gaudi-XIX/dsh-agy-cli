/**
 * Zero-MCP probe home for probe-only `agy` spawns (`agy models`, keepalive).
 *
 * Ported from amlyczz/dsh-agy-link v0.6.194, commit
 * 73435137440139a8ad34fc65248f12bfdc546992, src/runtime/agy/probe-home.ts.
 * Simplified for this repo's single-account model: one shared probe home under
 * `<dshHome>/agy-cli/probe-home` instead of the upstream per-account
 * `probe-home-primary` / `.probe-home` split.
 *
 * `agy` loads MCP servers and hooks from `$HOME/.gemini/config/mcp_config.json`
 * and `hooks.json` (setting only `GEMINI_CLI_HOME` is ignored when agy spawns
 * MCP servers), so every probe otherwise forks every user-configured MCP server
 * — on Windows each wrapped in an Electron shim. Probe spawns therefore get an
 * isolated HOME whose MCP/hooks config is empty but whose
 * `.gemini/antigravity-cli` credentials are linked back to the real home, so
 * OAuth stays live. Normal (non-probe) sessions keep the original HOME.
 *
 * Any failure (missing DSH_HOME, unwritable probe dir, link failure) returns the
 * caller's env unchanged: a probe must never break because isolation failed.
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { dshHome } from '../dsh-home.js'

const EMPTY_MCP_CONFIG = '{"mcpServers":{}}\n'
const EMPTY_HOOKS_CONFIG = '{}\n'

/** Source home holding the account's real `.gemini/antigravity-cli` credentials. */
export function resolveProbeSourceHome(env: NodeJS.ProcessEnv): string {
  const raw = env.HOME || env.USERPROFILE || homedir()
  return typeof raw === 'string' ? raw.trim() : ''
}

function fileHasNonEmptyEntries(file: string, nestedKey?: string): boolean {
  try {
    if (!existsSync(file)) return false
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
    const obj = parsed as Record<string, unknown>
    const target = nestedKey ? obj[nestedKey] : obj
    if (!target || typeof target !== 'object' || Array.isArray(target)) return false
    return Object.keys(target as Record<string, unknown>).length > 0
  } catch {
    return false
  }
}

/** True when `sourceHome` configures at least one MCP server or hook that probes should skip. */
export function hasConfiguredMcpOrHooks(sourceHome: string): boolean {
  const cfgDir = join(sourceHome, '.gemini', 'config')
  return fileHasNonEmptyEntries(join(cfgDir, 'mcp_config.json'), 'mcpServers')
    || fileHasNonEmptyEntries(join(cfgDir, 'hooks.json'))
}

function writeIfDifferent(file: string, content: string): void {
  let existing = ''
  try {
    if (existsSync(file)) existing = readFileSync(file, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') existing = ''
  }
  if (existing === content) return
  writeFileSync(file, content, 'utf8')
}

function ensureLink(linkPath: string, targetPath: string): boolean {
  const desired = resolve(targetPath)
  try {
    const st = lstatSync(linkPath)
    if (st.isSymbolicLink()) {
      const current = resolve(readlinkSync(linkPath))
      if (current === desired) return true
      unlinkSync(linkPath)
    } else {
      // Never replace a real directory/file with a symlink.
      return false
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') return false
  }
  symlinkSync(desired, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
  return true
}

function winProfileVars(dir: string): Record<string, string> {
  const out: Record<string, string> = { USERPROFILE: dir }
  const m = dir.match(/^([A-Za-z]:)(.*)$/)
  if (m && m[1] && m[2] !== undefined) {
    out.HOMEDRIVE = m[1]
    out.HOMEPATH = m[2]
  }
  return out
}

/**
 * Return an env pointing `HOME` (and `USERPROFILE`/`GEMINI_CLI_HOME`/
 * `ANTIGRAVITY_GEMINI_DIR`) at the shared zero-MCP probe home while linking the
 * real `.gemini/antigravity-cli` (and macOS `Library`) so OAuth tokens remain
 * live. Returns `env` unchanged when nothing is configured or any step fails.
 */
export function prepareZeroMcpProbeEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const sourceHome = resolveProbeSourceHome(env)
  if (!sourceHome || !existsSync(sourceHome) || !hasConfiguredMcpOrHooks(sourceHome)) return env
  const cliDataSrc = join(sourceHome, '.gemini', 'antigravity-cli')
  if (!existsSync(cliDataSrc)) return env

  try {
    // Probe root lives under the DSH data root. Prefer the value carried by the
    // very env we are rewriting (in production that is `process.env.DSH_HOME`);
    // fall back to the repo authority, which throws when DSH_HOME is absent —
    // that throw is caught below and turns the whole call into a no-op.
    const root = env.DSH_HOME?.trim() ? env.DSH_HOME.trim() : dshHome()
    const probeDir = join(root, 'agy-cli', 'probe-home')
    const probeGemini = join(probeDir, '.gemini')
    const probeCfg = join(probeGemini, 'config')
    mkdirSync(probeCfg, { recursive: true })
    writeIfDifferent(join(probeCfg, 'mcp_config.json'), EMPTY_MCP_CONFIG)
    writeIfDifferent(join(probeCfg, 'hooks.json'), EMPTY_HOOKS_CONFIG)
    if (!ensureLink(join(probeGemini, 'antigravity-cli'), cliDataSrc)) return env
    if (process.platform === 'darwin') {
      const libSrc = join(sourceHome, 'Library')
      if (existsSync(libSrc)) {
        if (!ensureLink(join(probeDir, 'Library'), libSrc)) return env
      }
    }
    return {
      ...env,
      HOME: probeDir,
      GEMINI_CLI_HOME: probeGemini,
      ANTIGRAVITY_GEMINI_DIR: probeGemini,
      ANTIGRAVITY_APP_DATA_DIR: cliDataSrc,
      ...(process.platform === 'win32' ? winProfileVars(probeDir) : {}),
    }
  } catch {
    return env
  }
}
