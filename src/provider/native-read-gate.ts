/**
 * Native read gate: an AGY `PreToolUse` hook that keeps a doomed built-in
 * `read_file` / `view_file` call in-band instead of letting it cancel the turn.
 *
 * Peer anchor (copied and adapted): `AlaIchhe/dsh-antigravity-acp` v2.4.9,
 * commit `185d945790ffd5f87442d9d51255a8031f447f3b`,
 * `src/runtime/custom-agent.ts` (`buildManagedReadGateHookScript` /
 * `buildManagedHooksJson`, `docs/claims.md` #79).
 *
 * Why a hook and not the ACP permission responder alone: a denied built-in tool
 * aborts the whole ACP invocation (`CancelCascadeInvocation`), so the model never
 * gets to fall back to `mcp_dsh_*` in the same turn. A `PreToolUse` hook can
 * answer `deny` in-band — that one call fails, the turn continues. It never
 * answers `allow`: the final say stays in `src/acp/permission.ts`, which the
 * `force_ask` branch re-enters.
 *
 * The hook is pure-lexical (no stat/realpath/filesystem access), so it can never
 * be slow enough to hit AGY's 15s hook timeout. AGY fails OPEN on a non-zero exit
 * or timeout for user hooks, so every path here exits 0 and prints exactly one
 * `{"decision": ...}` object. The allow roots change per turn, so they arrive via
 * child env `DSH_NATIVE_READ_GATE_ROOTS` rather than being baked into hooks.json
 * (which would churn its mtime every turn).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Env key the hook reads for this turn's allow roots (a JSON string array). */
export const NATIVE_READ_GATE_ENV = 'DSH_NATIVE_READ_GATE_ROOTS'
/** Fixed `deny` reason; mirrors the wording the prompt contract uses. */
export const NATIVE_READ_GATE_DENY_REASON =
  'Native read_file/view_file is disabled in DSH; use mcp_dsh_* tools.'
/** AGY hook timeout, in seconds. The in-script watchdog must fire earlier. */
export const NATIVE_READ_GATE_HOOKS_TIMEOUT_SECONDS = 15
/** In-script stdin watchdog, well under the AGY hook timeout above. */
export const NATIVE_READ_GATE_WATCHDOG_MS = 5000
/** Refuse to buffer a runaway payload; over this the hook answers force_ask. */
const MAX_STDIN_BYTES = 5 * 1024 * 1024

export interface NativeReadGateAssets {
  readonly hooksJsonPath: string
  readonly scriptPath: string
  /** The win32 `.cmd` wrapper; undefined on other platforms. */
  readonly cmdPath: string | undefined
}

function writeIfChanged(path: string, content: string): void {
  if (existsSync(path) && readFileSync(path, 'utf8') === content) return
  writeFileSync(path, content, 'utf8')
}

/**
 * The generated decision script. The decision logic lives only here so tests
 * can spawn the real artifact instead of a re-implemented pure function.
 */
function nativeReadGateScriptSource(): string {
  return `// DSH native read gate: an AGY PreToolUse hook for built-in read_file/view_file.
// It never allows a call. It answers either deny (in-band failure; the model can
// fall back to mcp_dsh_* in the same turn) or force_ask (hand the call to
// src/acp/permission.ts). Pure lexical, no filesystem access. Every path exits 0
// with exactly one JSON object, because AGY fails OPEN on a non-zero exit/timeout.
const ROOTS_ENV = ${JSON.stringify(NATIVE_READ_GATE_ENV)}
const DENY_REASON = ${JSON.stringify(NATIVE_READ_GATE_DENY_REASON)}
const WATCHDOG_MS = ${NATIVE_READ_GATE_WATCHDOG_MS}
const MAX_STDIN_BYTES = ${MAX_STDIN_BYTES}
const SLASH = '/'
const BACKSLASH = String.fromCharCode(92)
const EOL = String.fromCharCode(10)
const MAX_DEPTH = 32

function emit(decision) {
  process.stdout.write(JSON.stringify(decision) + EOL)
  process.exit(0)
}
function forceAsk() { emit({ decision: 'force_ask' }) }
function deny() { emit({ decision: 'deny', reason: DENY_REASON }) }

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function isAlpha(ch) { return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') }

function hasControlChar(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 32 || code === 127) return true
  }
  return false
}

function isPathLike(value) {
  if (typeof value !== 'string' || value.length === 0) return false
  if (value.slice(0, 5).toLowerCase() === 'file:') return true
  if (value.charAt(0) === SLASH || value.charAt(0) === BACKSLASH) return true
  if (value.length >= 3 && isAlpha(value.charAt(0)) && value.charAt(1) === ':' &&
    (value.charAt(2) === SLASH || value.charAt(2) === BACKSLASH)) return true
  return value.indexOf(SLASH) >= 0 || value.indexOf(BACKSLASH) >= 0
}

function collect(value, out, depth) {
  if (depth > MAX_DEPTH) return
  if (typeof value === 'string') { if (isPathLike(value)) out.push(value); return }
  if (Array.isArray(value)) { for (const item of value) collect(item, out, depth + 1); return }
  if (isPlainObject(value)) for (const key of Object.keys(value)) collect(value[key], out, depth + 1)
}

// Canonicalise one candidate to a forward-slash absolute path with '.'/'..'
// resolved. Null means the shape cannot be proven lexically (relative path, UNC,
// control characters, '..' climbing above the root) and the caller denies it.
function canonicalize(raw) {
  if (typeof raw !== 'string') return null
  let value = raw
  if (value.slice(0, 7).toLowerCase() === 'file://') value = value.slice(7)
  if (hasControlChar(value)) return null
  let s = value.split(BACKSLASH).join(SLASH)
  if (s.length >= 3 && isAlpha(s.charAt(0)) && s.charAt(1) === ':' && s.charAt(2) === SLASH) {
    // already drive-absolute
  } else if (s.charAt(0) === SLASH) {
    if (s.charAt(1) === SLASH) return null // UNC: file://host/share or //host/share
    if (s.length >= 3 && isAlpha(s.charAt(1)) && s.charAt(2) === ':') s = s.slice(1) // /C:/x
  } else {
    return null // relative path: no coordinate system to compare against
  }
  const hasDrive = s.length >= 3 && isAlpha(s.charAt(0)) && s.charAt(1) === ':' && s.charAt(2) === SLASH
  const drive = hasDrive ? s.slice(0, 2) : ''
  const out = []
  for (const part of (hasDrive ? s.slice(2) : s).split(SLASH)) {
    if (part === '' || part === '.') continue
    if (part === '..') { if (out.length === 0) return null; out.pop(); continue }
    out.push(part)
  }
  return drive + SLASH + out.join(SLASH)
}

function rootKey(canonical) {
  let key = canonical.toLowerCase()
  if (key.length > 1 && key.charAt(key.length - 1) === SLASH) key = key.slice(0, -1)
  return key
}

function readRoots() {
  const raw = process.env[ROOTS_ENV]
  if (typeof raw !== 'string' || raw.trim() === '') return null
  let parsed
  try { parsed = JSON.parse(raw) } catch { return null }
  if (!Array.isArray(parsed) || parsed.length === 0) return null
  const roots = []
  for (const item of parsed) {
    if (typeof item !== 'string' || item.trim() === '') return null
    const canonical = canonicalize(item)
    if (canonical === null) return null
    roots.push(rootKey(canonical))
  }
  return roots
}

function stringField(record, key) {
  if (!isPlainObject(record)) return undefined
  const value = record[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function toolNameOf(payload) {
  const toolCall = isPlainObject(payload) ? payload.toolCall : undefined
  const tool = isPlainObject(payload) ? payload.tool : undefined
  return stringField(toolCall, 'name') ?? stringField(tool, 'name') ?? stringField(payload, 'toolName')
}

// Candidate paths come from the first existing argument subtree only; scanning
// the whole payload would treat cwd / sessionId as paths and deny a legal read.
function candidatesOf(payload) {
  if (!isPlainObject(payload)) return null
  const toolCall = isPlainObject(payload.toolCall) ? payload.toolCall : {}
  for (const subtree of [toolCall.args, toolCall.rawInput, toolCall.arguments, payload.arguments, payload.input]) {
    if (subtree === undefined || subtree === null) continue
    const out = []
    collect(subtree, out, 0)
    return out
  }
  return null
}

function decide(payload) {
  const roots = readRoots()
  if (roots === null) return forceAsk()
  const toolName = toolNameOf(payload)
  if (toolName !== 'read_file' && toolName !== 'view_file') return forceAsk()
  const candidates = candidatesOf(payload)
  if (candidates === null || candidates.length === 0) return forceAsk()
  for (const candidate of candidates) {
    const canonical = canonicalize(candidate)
    if (canonical === null) return deny()
    const lower = canonical.toLowerCase()
    if (!roots.some(root => lower === root || lower.startsWith(root + SLASH))) return deny()
  }
  return forceAsk()
}

async function main() {
  const watchdog = setTimeout(forceAsk, WATCHDOG_MS)
  let raw = ''
  try {
    process.stdin.setEncoding('utf8')
    for await (const chunk of process.stdin) {
      raw += chunk
      if (raw.length > MAX_STDIN_BYTES) { clearTimeout(watchdog); return forceAsk() }
    }
  } catch {
    clearTimeout(watchdog)
    return forceAsk()
  }
  clearTimeout(watchdog)
  if (raw.trim() === '') return forceAsk()
  let payload
  try { payload = JSON.parse(raw) } catch { return forceAsk() }
  return isPlainObject(payload) ? decide(payload) : forceAsk()
}

main().catch(() => forceAsk())
`
}

function nativeReadGateCmdSource(): string {
  // ELECTRON_RUN_AS_NODE=1 makes an Electron host's execPath run this script as
  // plain Node; on a plain Node host the variable is harmless.
  return `@ECHO OFF
set "ELECTRON_RUN_AS_NODE=1"
"${process.execPath}" "%~dp0native-read-gate.mjs"
`
}

function nativeReadGateHooksJsonSource(assets: NativeReadGateAssets): string {
  const command = assets.cmdPath === undefined
    ? `"${process.execPath}" "${assets.scriptPath}"`
    : `"${assets.cmdPath}"`
  const doc = {
    hooks: {
      PreToolUse: [{
        matcher: 'read_file|view_file',
        hooks: [{ type: 'command', command, timeout: NATIVE_READ_GATE_HOOKS_TIMEOUT_SECONDS }],
      }],
    },
  }
  return `${JSON.stringify(doc, null, 2)}\n`
}

/**
 * Write this turn's hook assets into the scratch cwd (idempotent: unchanged
 * assets are not rewritten, so their mtime does not churn). Returns their paths.
 */
export function prepareNativeReadGate(cwd: string): NativeReadGateAssets {
  const hookDir = join(cwd, '.agents', 'hooks')
  mkdirSync(hookDir, { recursive: true })
  const assets: NativeReadGateAssets = {
    hooksJsonPath: join(cwd, '.agents', 'hooks.json'),
    scriptPath: join(hookDir, 'native-read-gate.mjs'),
    cmdPath: process.platform === 'win32' ? join(hookDir, 'native-read-gate.cmd') : undefined,
  }
  writeIfChanged(assets.scriptPath, nativeReadGateScriptSource())
  if (assets.cmdPath !== undefined) writeIfChanged(assets.cmdPath, nativeReadGateCmdSource())
  writeIfChanged(assets.hooksJsonPath, nativeReadGateHooksJsonSource(assets))
  return assets
}

/**
 * Build this turn's env fragment: the allow roots as a JSON string array, with
 * blanks and case-insensitive duplicates dropped.
 */
export function nativeReadGateEnv(roots: readonly string[]): NodeJS.ProcessEnv {
  const seen = new Set<string>()
  const unique: string[] = []
  for (const root of roots) {
    const trimmed = root.trim()
    if (trimmed.length === 0) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(trimmed)
  }
  return { [NATIVE_READ_GATE_ENV]: JSON.stringify(unique) }
}
