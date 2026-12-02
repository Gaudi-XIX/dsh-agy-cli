import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dshHome } from '../dsh-home.js'

const IMAGE_AGENT_TEMPLATE_PATH = fileURLToPath(new URL('../../agents/dsh-agy-image-view.md', import.meta.url))

export const AGY_HOOK_GATE_FAILED = 'AGY_HOOK_GATE_FAILED'
export const AGY_MCP_SERVER_NAME = 'dsh'

export interface AgyHookGateSandbox {
  readonly sandboxDir: string
  readonly hooksJsonPath: string
  readonly gateCmdPath: string
  readonly gateScriptPath: string
  readonly agentsMdPath: string
  readonly skillsJsonPath: string
  readonly imageAgentPath: string
}

export class AgyHookGateError extends Error {
  readonly code: typeof AGY_HOOK_GATE_FAILED

  constructor(message: string, readonly detail: string | undefined) {
    super(message)
    this.name = 'AgyHookGateError'
    this.code = AGY_HOOK_GATE_FAILED
  }
}

export function hookGateSandboxDir(): string {
  return join(dshHome(), 'agy-cli', 'sandbox-v1')
}

export function hookGateAgentDir(sandboxDir: string = hookGateSandboxDir()): string {
  return join(sandboxDir, '.agents', 'agents')
}

function gateScriptSource(): string {
  return `#!/usr/bin/env node
// DSH hook gate: deny-by-default PreToolUse gate for the AGY default agent.
// MCP calls addressed to DSH are allowed. The image-view Agent may read only
// the exact staged files named by this process's DSH_AGY_IMAGE_PATHS allowlist.
import { appendFileSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { EOL } from 'node:os'
import { fileURLToPath } from 'node:url'

const SERVER_NAME = ${JSON.stringify(AGY_MCP_SERVER_NAME)}
const IMAGE_PATH_KEYS = { Path: true, FilePath: true, AbsolutePath: true, absolutePath: true, path: true, file_path: true, filePath: true }
// Deny/allow audit trail next to the gate script; best-effort only, a logging
// failure must never flip the gate's decision.
const LOG_PATH = join(dirname(fileURLToPath(import.meta.url)), 'tool-gate.log')

function respond(decision) {
  process.stdout.write(JSON.stringify(decision) + EOL)
}
function normalizedPath(value) {
  const selected = resolve(value)
  return process.platform === 'win32' ? selected.toLowerCase() : selected
}
function imagePathsOf(value, key, depth = 0, output = []) {
  if (depth > 8 || value === null || value === undefined)
    return output
  if (typeof value === 'string') {
    if (key !== undefined && IMAGE_PATH_KEYS[key] === true)
      output.push(value)
    return output
  }
  if (Array.isArray(value)) {
    for (const entry of value)
      imagePathsOf(entry, undefined, depth + 1, output)
    return output
  }
  if (typeof value === 'object') {
    for (const [childKey, child] of Object.entries(value))
      imagePathsOf(child, childKey, depth + 1, output)
  }
  return output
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
  const args = payload?.toolCall?.args
  const serverName = args?.ServerName
  if (toolName === 'call_mcp_tool' && serverName === SERVER_NAME) {
    respond({ decision: 'allow' })
    process.exit(0)
  }
  if (toolName === 'view_file' || toolName === 'read_file') {
    let staged = []
    try {
      const parsed = JSON.parse(process.env.DSH_AGY_IMAGE_PATHS ?? '[]')
      if (Array.isArray(parsed))
        staged = parsed.filter(value => typeof value === 'string')
    } catch {}
    const allowed = new Set(staged.map(normalizedPath))
    const candidates = imagePathsOf(args)
    if (candidates.length > 0 && candidates.every(candidate => allowed.has(normalizedPath(candidate)))) {
      respond({ decision: 'allow' })
      process.exit(0)
    }
  }
  respond({
    decision: 'deny',
    reason: 'AGY built-in tools are disabled in this session. Use the DSH MCP server tools (call_mcp_tool with ServerName "' + SERVER_NAME + '") instead of "' + String(toolName ?? 'unknown') + '". Image read_file/view_file calls must name an image staged for this request.',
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

This session runs the default AGY agent without its built-in tools. There is no
shell, no file editing, no browser and no subagent access here. A PreToolUse
hook denies built-in tool calls, except read_file/view_file on exact image
paths staged for an image-view turn.

All real work happens through the tools of the DSH MCP server
(call_mcp_tool with ServerName "dsh"), which run inside DSH's own permission
approval and sandbox layer. Do not retry built-in tools; call the matching
DSH MCP tool instead.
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
  const agentDir = hookGateAgentDir(sandboxDir)
  mkdirSync(hookDir, { recursive: true })
  mkdirSync(agentDir, { recursive: true })
  const sandbox: AgyHookGateSandbox = {
    sandboxDir,
    hooksJsonPath: join(sandboxDir, '.agents', 'hooks.json'),
    gateCmdPath: join(hookDir, 'tool-gate.cmd'),
    gateScriptPath: join(hookDir, 'tool-gate.mjs'),
    agentsMdPath: join(sandboxDir, 'AGENTS.md'),
    skillsJsonPath: join(sandboxDir, '.agents', 'skills.json'),
    imageAgentPath: join(agentDir, 'dsh-agy-image-view.md'),
  }
  writeIfChanged(sandbox.hooksJsonPath, hooksJsonSource(sandboxDir))
  writeIfChanged(sandbox.gateCmdPath, gateCmdSource())
  writeIfChanged(sandbox.gateScriptPath, gateScriptSource())
  writeIfChanged(sandbox.agentsMdPath, BRIDGE_AGENTS_MD)
  writeIfChanged(sandbox.skillsJsonPath, JSON.stringify({ entries: [] }) + '\n')
  writeIfChanged(sandbox.imageAgentPath, readFileSync(IMAGE_AGENT_TEMPLATE_PATH, 'utf8'))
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
  if (!existsSync(sandbox.imageAgentPath)) {
    throw new AgyHookGateError('image-view Agent template is missing from the sandbox', undefined)
  }
}

interface GateProbeOutcome {
  readonly status: number | null | undefined
  readonly stdout: string
}

function runGateProbe(sandbox: AgyHookGateSandbox, stdinPayload: string): GateProbeOutcome {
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
 * Full preflight: parse check plus three synthetic probes over the real
 * win32 .cmd chain (deny for built-ins, allow for the DSH MCP bridge,
 * non-zero exit for malformed input).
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
      toolCall: { id: 'probe-allow', name: 'call_mcp_tool', args: { ServerName: AGY_MCP_SERVER_NAME, ToolName: 'probe', Arguments: {} } },
    })),
    malformed: runGateProbe(sandbox, 'not-json at all'),
  }
  if (decisionOf(probes.deny) !== 'deny') {
    throw new AgyHookGateError('hook gate preflight deny probe failed', `status=${probes.deny.status} stdout=${probes.deny.stdout.trim()}`)
  }
  if (decisionOf(probes.allow) !== 'allow') {
    throw new AgyHookGateError('hook gate preflight allow probe failed', `status=${probes.allow.status} stdout=${probes.allow.stdout.trim()}`)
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
    malformed: GateProbeOutcome
  }
}
