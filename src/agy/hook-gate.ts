import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, appendFileSync, readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dshHome } from '../dsh-home.js'

export const AGY_HOOK_GATE_FAILED = 'AGY_HOOK_GATE_FAILED'
export const AGY_MCP_SERVER_NAME = 'dsh'
export const MCP_TOOL_NAME_PREFIX = `mcp_${AGY_MCP_SERVER_NAME}_`

export interface AgyHookGateSandbox {
  readonly sandboxDir: string
  readonly hooksJsonPath: string
  readonly gateCmdPath: string
  readonly gateScriptPath: string
  readonly agentsMdPath: string
  readonly skillsJsonPath: string
}

export class AgyHookGateError extends Error {
  readonly code: typeof AGY_HOOK_GATE_FAILED

  constructor(message: string, readonly detail: string | undefined) {
    super(message)
    this.name = 'AgyHookGateError'
    this.code = AGY_HOOK_GATE_FAILED
  }
}

let testHookGateSandboxDir: string | undefined

export function hookGateSandboxDir(): string {
  const testContext = process.env.NODE_TEST_CONTEXT
  if (testContext !== undefined && testContext.trim().length > 0) {
    testHookGateSandboxDir ??= mkdtempSync(join(tmpdir(), 'dsh-agy-hook-gate-'))
    return testHookGateSandboxDir
  }
  return join(dshHome(), 'agy-cli', 'sandbox-v1')
}

function gateScriptSource(): string {
  return `#!/usr/bin/env node
// DSH hook gate: deny-by-default PreToolUse gate for the AGY default agent.
// Only MCP tool calls addressed to the DSH MCP server are allowed, plus one
// narrow exception: view_file on a path inside a DSH staged-image directory
// (the provider stages image attachments under a dsh-agy-image- temp dir, and
// AGY has no native image argument). Every other built-in tool (shell, file,
// browser, subagent) is denied. Any failure exits non-zero so AGY treats the
// tool call as failed (fail closed).
import { appendFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { EOL } from 'node:os'
import { fileURLToPath } from 'node:url'

const MCP_TOOL_PREFIX = ${JSON.stringify(MCP_TOOL_NAME_PREFIX)}
// Deny/allow audit trail next to the gate script; best-effort only, a logging
// failure must never flip the gate's decision.
const LOG_PATH = join(dirname(fileURLToPath(import.meta.url)), 'tool-gate.log')

// Staged image viewing is the only built-in tool this gate allows. The provider
// stages this turn's image attachments into a temp directory created with the
// dsh-agy-image- prefix (see IMAGE_STAGE_PREFIX in src/provider/image-bridge.ts)
// and AGY has no native image argument, so view_file on such a path is the only
// way the model reaches the pixels. The upstream AGY view_file argument name is
// unverified, so every string inside the tool arguments is checked; a call that
// names no staged path still fails closed below.
const STAGED_IMAGE_MARKER = 'dsh-agy-image-'
const BACKSLASH = String.fromCharCode(92)
const SLASH = String.fromCharCode(47)

// Lexical rejection list. The gate is written before this turn's staging
// directory exists, so it cannot check containment; it only refuses shapes whose
// Windows-normalised meaning would drift from the literal string.
function hasControlCharacter(value) {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 32 || code === 127) return true
  }
  return false
}

function hasUrlScheme(value) {
  const index = value.indexOf(':' + SLASH + SLASH)
  if (index <= 0) return false
  return /^[a-zA-Z][a-zA-Z0-9+.-]*$/.test(value.slice(0, index))
}

function isDriveSegment(segment) {
  return segment.length === 2 && /^[a-zA-Z]$/.test(segment.slice(0, 1)) && segment.slice(1, 2) === ':'
}

function hasIllegalSegment(normalized) {
  const segments = normalized.split(SLASH)
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]
    if (segment === '.' || segment === '..') return true
    const last = segment.slice(-1)
    if (last === '.' || last === ' ') return true
    if (segment.includes(':') && !(i === 0 && isDriveSegment(segment))) return true
  }
  return false
}

function isStagedImagePath(value) {
  if (typeof value !== 'string' || !value.includes(STAGED_IMAGE_MARKER)) return false
  if (hasControlCharacter(value)) return false
  if (hasUrlScheme(value)) return false
  const normalized = value.split(BACKSLASH).join(SLASH)
  if (normalized.startsWith(SLASH + SLASH)) return false
  if (hasIllegalSegment(normalized)) return false
  if (normalized.startsWith(SLASH)) return true
  return /^[a-z]$/i.test(normalized.slice(0, 1)) && normalized.slice(1, 2) === ':'
}

function argsHitStagedImagePath(args) {
  if (typeof args === 'string') return isStagedImagePath(args)
  if (Array.isArray(args)) return args.some(argsHitStagedImagePath)
  if (args === null || typeof args !== 'object') return false
  return Object.values(args).some(argsHitStagedImagePath)
}

function respond(decision) {
  process.stdout.write(JSON.stringify(decision) + EOL)
}

try {
  const raw = await new Promise((resolve, reject) => {
    let data = ''
    process.stdin.setEncoding('utf8')
    process.stdin.on('data', chunk => { data += chunk })
    process.stdin.on('end', () => resolve(data))
    process.stdin.on('error', reject)
  })
  const payload = JSON.parse(raw)
  const toolName = payload?.toolCall?.name
  if (typeof toolName === 'string' && toolName.startsWith(MCP_TOOL_PREFIX) && toolName.length > MCP_TOOL_PREFIX.length) {
    respond({ decision: 'allow' })
    process.exit(0)
  }
  if (toolName === 'view_file' && argsHitStagedImagePath(payload?.toolCall?.args)) {
    respond({ decision: 'allow' })
    process.exit(0)
  }
  respond({
    decision: 'deny',
    reason: 'AGY built-in tools are disabled in this session. Use the DSH MCP server tools (tool names starting with "' + MCP_TOOL_PREFIX + '") instead of "' + String(toolName ?? 'unknown') + '". The only built-in exception is view_file on a staged DSH image path (marked ' + STAGED_IMAGE_MARKER + ').',
  })
  try {
    appendFileSync(LOG_PATH, JSON.stringify({ at: new Date().toISOString(), decision: 'deny', tool: String(toolName ?? 'unknown') }) + EOL)
  } catch {}
  process.exit(0)
} catch (error) {
  process.stderr.write('dsh hook gate failed: ' + (error instanceof Error ? error.message : String(error)) + EOL)
  process.exit(1)
}
`
}

const BRIDGE_AGENTS_MD = `# DSH bridge notice

This session runs the default AGY agent. A PreToolUse hook denies every
built-in tool call with one exception: view_file on a path inside a staged DSH
image directory (marked dsh-agy-image-) is allowed, so an image attached to the
turn can be inspected. There is no shell, no file editing, no browser and no
subagent access here.

All real work happens through the tools of the DSH MCP server, which AGY
exposes as first-class tools whose names start with mcp_dsh_. Those tools run
inside DSH's own permission approval and sandbox layer. Do not retry built-in
tools; call the matching DSH MCP tool instead.
`

function hooksJsonSource(sandboxDir: string): string {
  return JSON.stringify({
    hooks: {
      PreToolUse: [
        {
          matcher: '*',
          hooks: [
            {
              type: 'command',
              command: `"${join(sandboxDir, '.agents', 'hook', 'tool-gate.cmd')}"`,
              timeout: 20,
            },
          ],
        },
      ],
    },
  }, null, 2) + '\n'
}

function gateCmdSource(): string {
  // ELECTRON_RUN_AS_NODE=1 makes an Electron host's execPath run this script as
  // plain Node; on a plain Node host the variable is harmless.
  return `@ECHO OFF
set "ELECTRON_RUN_AS_NODE=1"
"${process.execPath}" "%~dp0tool-gate.mjs"
`
}

function writeIfChanged(path: string, content: string): void {
  if (existsSync(path)) {
    const current = readFileSync(path, 'utf8')
    if (current === content) return
  }
  writeFileSync(path, content, 'utf8')
}

/**
 * Prepare the hook gate sandbox (idempotent: unchanged assets are not
 * rewritten). Synchronous so an adapter constructor can call it directly.
 */
export function prepareHookGateSandboxSync(sandboxDir: string = hookGateSandboxDir()): AgyHookGateSandbox {
  const hookDir = join(sandboxDir, '.agents', 'hook')
  mkdirSync(hookDir, { recursive: true })
  const sandbox: AgyHookGateSandbox = {
    sandboxDir,
    hooksJsonPath: join(sandboxDir, '.agents', 'hooks.json'),
    gateCmdPath: join(hookDir, 'tool-gate.cmd'),
    gateScriptPath: join(hookDir, 'tool-gate.mjs'),
    agentsMdPath: join(sandboxDir, 'AGENTS.md'),
    skillsJsonPath: join(sandboxDir, '.agents', 'skills.json'),
  }
  writeIfChanged(sandbox.hooksJsonPath, hooksJsonSource(sandboxDir))
  writeIfChanged(sandbox.gateCmdPath, gateCmdSource())
  writeIfChanged(sandbox.gateScriptPath, gateScriptSource())
  writeIfChanged(sandbox.agentsMdPath, BRIDGE_AGENTS_MD)
  writeIfChanged(sandbox.skillsJsonPath, JSON.stringify({ entries: [] }) + '\n')
  return sandbox
}

/** Synchronously verify the sandbox hooks.json parses and names the gate command. */
export function verifyHooksJsonParse(sandbox: AgyHookGateSandbox): void {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(sandbox.hooksJsonPath, 'utf8'))
  } catch (error) {
    throw new AgyHookGateError('hook gate hooks.json is missing or not parseable JSON',
      error instanceof Error ? error.message : String(error))
  }
  const command = (parsed as { hooks?: { PreToolUse?: Array<{ hooks?: Array<{ command?: unknown }> }> } })
    ?.hooks?.PreToolUse?.[0]?.hooks?.[0]?.command
  if (typeof command !== 'string' || command.trim().length === 0) {
    throw new AgyHookGateError('hook gate hooks.json has no PreToolUse command entry', undefined)
  }
  if (!existsSync(sandbox.gateCmdPath) || !existsSync(sandbox.gateScriptPath)) {
    throw new AgyHookGateError('hook gate scripts are missing from the sandbox', undefined)
  }
}

interface GateProbeOutcome {
  readonly status: number | null | undefined
  readonly stdout: string
}

const GATE_PROBE_ATTEMPTS = 3

function runGateProbe(sandbox: AgyHookGateSandbox, stdinPayload: string): GateProbeOutcome {
  let outcome = runGateProbeOnce(sandbox, stdinPayload)
  for (let attempt = 2; attempt <= GATE_PROBE_ATTEMPTS; attempt += 1) {
    // Transient spawn-failure signature: nonzero exit with empty stdout.
    if (outcome.status === 0 || outcome.status == null || outcome.stdout.trim() !== '') break
    outcome = runGateProbeOnce(sandbox, stdinPayload)
  }
  return outcome
}

function runGateProbeOnce(sandbox: AgyHookGateSandbox, stdinPayload: string): GateProbeOutcome {
  // win32 exercises the real quoted .cmd wrapper (the production chain).
  // Other platforms (CI ubuntu/macos) run the same gate .mjs directly with the
  // current Node executable: the gate logic is platform-neutral, and cmd.exe
  // does not exist there. Keep both probes identical in payload/expectations.
  const result = process.platform === 'win32'
    ? spawnSync('cmd.exe', ['/c', `"${sandbox.gateCmdPath}"`], {
        cwd: sandbox.sandboxDir,
        input: stdinPayload,
        encoding: 'utf8',
        windowsVerbatimArguments: true,
        shell: false,
      })
    : spawnSync(process.execPath, [sandbox.gateScriptPath], {
        cwd: sandbox.sandboxDir,
        input: stdinPayload,
        encoding: 'utf8',
        shell: false,
      })
  return { status: result.status, stdout: result.stdout ?? '' }
}

function decisionOf(outcome: GateProbeOutcome): string | undefined {
  const line = outcome.stdout.trim().split(/\r?\n/).find(candidate => candidate.trim().startsWith('{'))
  if (line === undefined) return undefined
  try {
    return JSON.parse(line)?.decision
  } catch {
    return undefined
  }
}

/**
 * Full preflight: parse check plus five synthetic probes over the real
 * win32 .cmd chain (deny for built-ins, allow for the DSH MCP bridge, the
 * staged-image view_file exception in both directions, non-zero exit for
 * malformed input).
 */
export async function preflightHookGate(sandbox: AgyHookGateSandbox): Promise<PreflightResult> {
  verifyHooksJsonParse(sandbox)
  const probes: PreflightResult['probes'] = {
    deny: runGateProbe(sandbox, JSON.stringify({
      hookEventName: 'PreToolUse',
      toolCall: { id: 'probe-deny', name: 'run_command', args: { CommandLine: 'echo gate-probe' } },
    })),
    allow: runGateProbe(sandbox, JSON.stringify({
      hookEventName: 'PreToolUse',
      toolCall: { id: 'probe-allow', name: MCP_TOOL_NAME_PREFIX + 'glob', args: {} },
    })),
    // The staged-image view_file exception, both directions: a staged path is
    // allowed, the same tool naming an ordinary absolute path is not.
    viewFileAllow: runGateProbe(sandbox, JSON.stringify({
      hookEventName: 'PreToolUse',
      toolCall: { id: 'probe-view-file-allow', name: 'view_file', args: { AbsolutePath: join(sandbox.sandboxDir, 'dsh-agy-image-probe', 'sample.png') } },
    })),
    viewFileDeny: runGateProbe(sandbox, JSON.stringify({
      hookEventName: 'PreToolUse',
      toolCall: { id: 'probe-view-file-deny', name: 'view_file', args: { AbsolutePath: 'C:\\Windows\\system.ini' } },
    })),
    malformed: runGateProbe(sandbox, 'not-json at all'),
  }
  if (decisionOf(probes.deny) !== 'deny') {
    throw new AgyHookGateError('hook gate preflight deny probe failed', `status=${probes.deny.status} stdout=${probes.deny.stdout.trim()}`)
  }
  if (decisionOf(probes.allow) !== 'allow') {
    throw new AgyHookGateError('hook gate preflight allow probe failed', `status=${probes.allow.status} stdout=${probes.allow.stdout.trim()}`)
  }
  if (decisionOf(probes.viewFileAllow) !== 'allow') {
    throw new AgyHookGateError('hook gate preflight staged view_file allow probe failed', `status=${probes.viewFileAllow.status} stdout=${probes.viewFileAllow.stdout.trim()}`)
  }
  if (decisionOf(probes.viewFileDeny) !== 'deny') {
    throw new AgyHookGateError('hook gate preflight staged view_file deny probe failed', `status=${probes.viewFileDeny.status} stdout=${probes.viewFileDeny.stdout.trim()}`)
  }
  if (probes.malformed.status === 0) {
    throw new AgyHookGateError('hook gate preflight malformed-input probe did not fail closed', `status=${probes.malformed.status}`)
  }
  return { ok: true, sandbox, probes }
}

export interface PreflightResult {
  readonly ok: boolean
  readonly sandbox: AgyHookGateSandbox
  readonly probes?: {
    deny: GateProbeOutcome
    allow: GateProbeOutcome
    viewFileAllow: GateProbeOutcome
    viewFileDeny: GateProbeOutcome
    malformed: GateProbeOutcome
  }
}
