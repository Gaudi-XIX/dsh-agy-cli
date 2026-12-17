import { spawn } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { splitModelEffort } from './agy/effort.js'
import { AGY_DIAGNOSTIC_LOG_PATH } from './agy/log.js'
import { resolveDshHomeEnv } from './dsh-home.js'
import { redactText } from './agy/redact.js'
import {
  getAgentPreset,
  listAgentPresets,
  readAgentPresetTemplate,
  type AgentPreset,
} from './agent-presets.js'
import {
  diagnoseProvider,
  type DiagnosticIssue,
  type ProviderDiagnosticOptions,
  type ProviderDiagnosticResult,
} from './diagnostics.js'
import { type ToolPolicy } from './provider/config.js'
import {
  fingerprintSessionId,
  resolveSessionCandidate,
  sessionIdCandidates,
  sessionIdForm,
  type DshSessionIdForm,
  type DshSessionMatchForm,
  type DshSessionStoreLike,
} from './dsh/context.js'

const require = createRequire(import.meta.url)

interface PackageMetadata {
  name?: string
  version?: string
}

function loadPackageMetadata(): PackageMetadata {
  try {
    return require('../package.json') as PackageMetadata
  } catch {
    return {}
  }
}

const packageMetadata = loadPackageMetadata()
const PROFILE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const AGENT_WRITE_TOOLS = new Set([
  'multi_replace_file_content',
  'replace_file_content',
  'write_to_file',
])

function isSafeProfileName(value: string): boolean {
  return PROFILE_NAME_PATTERN.test(value)
}

function resolveDshInvocation(value: string): { executable: string; prefixArgs: string[] } {
  if (process.platform !== 'win32' || !/\.cmd$/i.test(value)) {
    if (/\.(?:c|m)?js$/i.test(value)) return { executable: process.execPath, prefixArgs: [value] }
    return { executable: value, prefixArgs: [] }
  }

  if (/[\\/]/.test(value)) {
    const entry = join(dirname(value), '..', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
    if (existsSync(entry)) return { executable: process.execPath, prefixArgs: [entry] }
  }

  // npm's Windows .cmd shims cannot be spawned directly with shell=false.
  // Keep shell=false and invoke the shim through the Windows command
  // interpreter; profile names and DSH_HOME are passed as regular argv/env.
  return {
    executable: process.env.ComSpec ?? process.env.COMSPEC ?? 'cmd.exe',
    prefixArgs: ['/d', '/s', '/c', 'call', value],
  }
}

export interface ProfileDiagnosticOptions {
  profileName: string
  dshHome?: string | undefined
  dshBin?: string | undefined
  timeoutMs?: number | undefined
  runCommand?: ((
    executable: string,
    args: readonly string[],
    options?: { timeoutMs?: number | undefined; cwd?: string | undefined; env?: NodeJS.ProcessEnv | undefined },
  ) => Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }>) | undefined
}

export type ProfileDumpStatus = 'not-run' | 'ok' | 'unavailable' | 'timeout' | 'nonzero' | 'parse-error'

export interface EffectivePurposeRoute {
  configured: boolean
  complete: boolean | null
  model: string | null
  agent: string | null
  reasoningEffort: string | null
}

export interface EffectiveDshContext {
  source: 'profile-dump'
  session: {
    state: 'not-probed'
    required: boolean
  }
  workspace: {
    state: 'not-probed'
    configured: boolean
  }
  permission: {
    state: 'not-probed'
    preset: null
  }
  approval: {
    state: 'not-probed'
    policy: null
  }
  services: {
    sessions: 'not-probed'
    workspaceRegistry: 'not-probed'
    sandboxPolicy: 'not-probed'
    permissionPresets: 'not-probed'
    approval: 'not-probed'
  }
}

export interface EffectiveBridgeCapability {
  owner: 'none' | 'agy' | 'dsh' | 'unknown'
  enabled: boolean | null
  agent: string | null
  internalTools: 'empty' | 'present' | 'unknown'
  schemaCapability: 'unsupported' | 'agy-owned' | 'prompt-contract-v1' | 'unknown'
  legacyConfig: {
    agyOwned: boolean
    workspaceRootConfigured: boolean
  }
}

export interface EffectiveProfileConfig {
  dumpStatus: ProfileDumpStatus
  provider: string | null
  model: string | null
  agent: string | null
  agentPreset: string | null
  sessionMode: string | null
  retryPolicy: {
    maxRetries: number | null
    retryableCodes: readonly string[]
  } | null
  purposeRoutes: {
    compaction: EffectivePurposeRoute | null
    sessionTitle: EffectivePurposeRoute | null
  }
  workspaceRootStatus: 'configured' | 'missing' | 'not-directory' | 'unknown'
  workspaceSource: 'dsh-session-cwd' | 'config-legacy' | 'unknown'
  visibleModels: { raw: string | null; count: number | null; filtered: boolean }
  modelEffortSplit: { baseModel: string | null; suffixDetected: boolean; normalized: boolean }
  imageInput: string | null
  modelCapability: {
    inputModalities: readonly ('text' | 'image')[]
    imageBridge: 'off' | 'experimental' | 'unknown'
  }
  agentCapability: {
    knownPreset: boolean | null
    frontmatterValid: boolean | null
    tools: readonly string[]
    viewFile: boolean | null
    writeTools: boolean | null
    commandExecutionPolicy: string | null
    mcpServersEmpty: boolean | null
    subagent: boolean | null
  }
  dshContext: EffectiveDshContext
  bridgeCapability: EffectiveBridgeCapability
}

export interface ProfileDiagnosticResult {
  profileSchemaVersion: 4
  name: string
  dshHomePresent: boolean
  profilePresent: boolean
  packageInstalled: boolean
  bundleDeclared: boolean
  bundleEnabled: boolean | null
  toolPolicy: ToolPolicy | string | null
  effectiveProvider: string | null
  effectiveModel: string | null
  effective: EffectiveProfileConfig
  repairSuggestions: readonly string[]
  issues: DiagnosticIssue[]
}

export interface DoctorOptions extends ProviderDiagnosticOptions {
  profile?: string | undefined
  dshHome?: string | undefined
  dshBin?: string | undefined
  runProfileCommand?: ProfileDiagnosticOptions['runCommand'] | undefined
}

const PERMISSION_DENIAL_WINDOW = 20

export interface DoctorPermissionDenial {
  at?: string | undefined
  tool?: string | undefined
  kind?: string | undefined
  reason?: string | undefined
}

export interface DoctorPermissionSummary {
  /** `acp.permission` records the scan read, so a 0 can be told from "no log". */
  examined: number
  /** Most recent denials, newest last, capped at `PERMISSION_DENIAL_WINDOW`. */
  denials: DoctorPermissionDenial[]
}

/**
 * Recent ACP permission denials, read from the diagnostic log the responder
 * already appends to (`src/acp/permission.ts`). A missing log means no decision
 * has been recorded yet: a reading, not an error.
 */
export function readRecentAgyPermissionDenials(
  logPath: string = AGY_DIAGNOSTIC_LOG_PATH,
  window = PERMISSION_DENIAL_WINDOW,
): DoctorPermissionSummary {
  let text: string
  try {
    text = readFileSync(logPath, 'utf8')
  } catch {
    return { examined: 0, denials: [] }
  }
  let examined = 0
  const denials: DoctorPermissionDenial[] = []
  for (const line of text.split('\n')) {
    if (!line.includes('"acp.permission"')) continue
    let record: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(line)
      if (typeof parsed !== 'object' || parsed === null) continue
      record = parsed as Record<string, unknown>
    } catch {
      continue
    }
    if (record.event !== 'acp.permission') continue
    examined += 1
    if (record.decision !== 'deny') continue
    denials.push({
      ...(typeof record.at === 'string' ? { at: record.at } : {}),
      ...(typeof record.tool === 'string' ? { tool: record.tool } : {}),
      ...(typeof record.kind === 'string' ? { kind: record.kind } : {}),
      ...(typeof record.reason === 'string' ? { reason: record.reason } : {}),
    })
  }
  return { examined, denials: denials.slice(-window) }
}

export interface DoctorResult extends ProviderDiagnosticResult {
  profile?: ProfileDiagnosticResult | undefined
  permission: DoctorPermissionSummary
}

function killProcessTree(child: ReturnType<typeof spawn>): void {
  if (child.pid === undefined) return
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
      shell: false,
      windowsHide: true,
      stdio: 'ignore',
    })
    killer.once('error', () => child.kill())
    return
  }
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {
    child.kill('SIGKILL')
  }
}

function defaultRunCommand(
  executable: string,
  args: readonly string[],
  options: { timeoutMs?: number; cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  const timeoutMs = options.timeoutMs ?? 10_000
  const maxOutputBytes = 1024 * 1024
  return new Promise(resolve => {
    let stdout = ''
    let stderr = ''
    let totalBytes = 0
    let timedOut = false
    let settled = false

    const child = spawn(executable, args as string[], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const timer = setTimeout(() => {
      timedOut = true
      killProcessTree(child)
    }, timeoutMs)

    const finish = (exitCode: number | null): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ exitCode, stdout, stderr, timedOut })
    }

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    let stderrBytes = 0
    child.stdout?.on('data', chunk => {
      totalBytes += Buffer.byteLength(chunk, 'utf8')
      if (totalBytes <= maxOutputBytes) stdout += chunk
    })
    child.stderr?.on('data', chunk => {
      // Counted incrementally like stdout: re-measuring the whole accumulated
      // string per chunk is quadratic on a chatty child.
      stderrBytes += Buffer.byteLength(chunk, 'utf8')
      if (stderrBytes <= maxOutputBytes) stderr += chunk
    })
    child.once('error', () => finish(null))
    child.once('close', exitCode => finish(exitCode))
  })
}

function resolveDshHome(customHome?: string): string | undefined {
  if (customHome !== undefined && customHome.trim().length > 0) return customHome.trim()
  // Report-only resolution: no guessed root, so a missing DSH_HOME cannot
  // derive a write path (the old `~/.dsh` fallback fed the dump-config spawn).
  return resolveDshHomeEnv()
}

interface ParsedDumpConfig {
  recognized: boolean
  malformed: boolean
  values: Readonly<Record<string, string>>
}

function stripDumpValue(value: string): string {
  const withoutComment = value.replace(/\s+#.*$/, '').trim()
  if (withoutComment.length >= 2) {
    const first = withoutComment[0]
    const last = withoutComment.at(-1)
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return withoutComment.slice(1, -1)
    }
  }
  return withoutComment
}

/** Parse only the provider bundle section; this is intentionally not a general YAML parser. */
function parseDumpConfig(stdout: string): ParsedDumpConfig {
  const values: Record<string, string> = {}
  let recognized = false
  let malformed = false
  let inBundleSection = false
  const stack: Array<{ indent: number; key: string }> = []

  for (const line of stdout.split(/\r?\n/)) {
    if (/^\s*#\s*==\s*dsh-agy-cli\b/i.test(line)
      || /^\s*-\s*id:\s*dsh-agy-cli\b/i.test(line)
      || /^\s*id:\s*dsh-agy-cli\b/i.test(line)) {
      recognized = true
      inBundleSection = true
      stack.length = 0
      continue
    }
    if (inBundleSection && /^\s*#\s*==\s+/.test(line)) {
      inBundleSection = false
      stack.length = 0
      continue
    }
    if (!inBundleSection || line.trim().length === 0 || line.trim().startsWith('#')) continue

    const match = /^(\s*)([A-Za-z][A-Za-z0-9_-]*):(?:\s*(.*))?$/.exec(line)
    if (/^\s*-\s+/.test(line)) continue
    if (match === null || match[1] === undefined || match[2] === undefined) {
      malformed = true
      continue
    }

    const indent = match[1].replace(/\t/g, '  ').length
    while (stack.length > 0 && (stack.at(-1)?.indent ?? -1) >= indent) stack.pop()
    const path = [...stack.map(entry => entry.key), match[2]].join('.')
    const rawValue = match[3]?.trim() ?? ''
    values[path] = stripDumpValue(rawValue)
    if (rawValue.length === 0) stack.push({ indent, key: match[2] })
  }

  return { recognized, malformed, values }
}

function normalizeConfigValues(values: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
  const normalized: Record<string, string> = { ...values }
  for (const [key, value] of Object.entries(values)) {
    if (key.startsWith('config.')) {
      const shortKey = key.slice('config.'.length)
      if (normalized[shortKey] === undefined) normalized[shortKey] = value
    }
  }
  return normalized
}

function valueOf(values: Readonly<Record<string, string>>, key: string): string | null {
  const value = values[key]
  return value === undefined || value.length === 0 ? null : value
}

function booleanValue(value: string | null): boolean | null {
  if (value === null) return null
  if (value.toLowerCase() === 'true') return true
  if (value.toLowerCase() === 'false') return false
  return null
}

function numberValue(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value)) return null
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) ? parsed : null
}

function listValue(value: string | null): readonly string[] {
  if (value === null) return []
  const normalized = value.trim().replace(/^\[/, '').replace(/\]$/, '').trim()
  if (normalized.length === 0) return []
  return normalized.split(',').map(item => stripDumpValue(item.trim())).filter(Boolean)
}

function workspaceStatus(value: string | null): EffectiveProfileConfig['workspaceRootStatus'] {
  if (value === null || value.trim().length === 0) return value === null ? 'unknown' : 'missing'
  try {
    return statSync(value).isDirectory() ? 'configured' : 'not-directory'
  } catch {
    return 'missing'
  }
}

function routeFromDump(
  values: Readonly<Record<string, string>>,
  purpose: 'compaction' | 'sessionTitle',
): EffectivePurposeRoute | null {
  const prefix = `purposeRoutes.${purpose}.`
  const configured = Object.keys(values).some(key => key.startsWith(prefix))
  if (!configured) return null
  const model = valueOf(values, `${prefix}model`)
  const agent = valueOf(values, `${prefix}agent`)
  const reasoningEffort = valueOf(values, `${prefix}reasoningEffort`)
  return {
    configured: true,
    complete: model !== null && agent !== null && reasoningEffort !== null,
    model,
    agent,
    reasoningEffort,
  }
}

function emptyEffective(dumpStatus: ProfileDumpStatus): EffectiveProfileConfig {
  return {
    dumpStatus,
    provider: null,
    model: null,
    agent: null,
    agentPreset: null,
    sessionMode: null,
    retryPolicy: null,
    purposeRoutes: { compaction: null, sessionTitle: null },
    workspaceRootStatus: 'unknown',
    workspaceSource: 'unknown',
    visibleModels: { raw: null, count: null, filtered: false },
    modelEffortSplit: { baseModel: null, suffixDetected: false, normalized: false },
    imageInput: null,
    modelCapability: { inputModalities: ['text'], imageBridge: 'unknown' },
    agentCapability: {
      knownPreset: null,
      frontmatterValid: null,
      tools: [],
      viewFile: null,
      writeTools: null,
      commandExecutionPolicy: null,
      mcpServersEmpty: null,
      subagent: null,
    },
    dshContext: {
      source: 'profile-dump',
      session: { state: 'not-probed', required: false },
      workspace: { state: 'not-probed', configured: false },
      permission: { state: 'not-probed', preset: null },
      approval: { state: 'not-probed', policy: null },
      services: {
        sessions: 'not-probed',
        workspaceRegistry: 'not-probed',
        sandboxPolicy: 'not-probed',
        permissionPresets: 'not-probed',
        approval: 'not-probed',
      },
    },
    bridgeCapability: {
      owner: 'unknown',
      enabled: null,
      agent: null,
      internalTools: 'unknown',
      schemaCapability: 'unknown',
      legacyConfig: { agyOwned: false, workspaceRootConfigured: false },
    },
  }
}

function bridgeCapabilityFromConfig(
  toolPolicy: string | null,
  bundleEnabled: boolean | null,
  configuredAgent: string | null,
  agentCapability: EffectiveProfileConfig['agentCapability'],
  workspaceRootStatus: EffectiveProfileConfig['workspaceRootStatus'],
): EffectiveBridgeCapability {
  const workspaceRootConfigured = workspaceRootStatus === 'configured'
  if (toolPolicy === 'dsh-owned') {
    return {
      owner: 'dsh',
      enabled: bundleEnabled,
      agent: 'dsh-agy-tool-free',
      internalTools: 'empty',
      schemaCapability: 'prompt-contract-v1',
      legacyConfig: { agyOwned: false, workspaceRootConfigured },
    }
  }
  if (toolPolicy === 'agy-owned') {
    const internalTools = agentCapability.frontmatterValid === true
      && agentCapability.commandExecutionPolicy === 'off'
      && agentCapability.mcpServersEmpty === true
      && agentCapability.subagent === false
      ? 'empty'
      : agentCapability.frontmatterValid === false ? 'present' : 'unknown'
    return {
      owner: 'agy',
      enabled: bundleEnabled,
      agent: configuredAgent,
      internalTools,
      schemaCapability: 'agy-owned',
      legacyConfig: { agyOwned: true, workspaceRootConfigured },
    }
  }
  if (toolPolicy === 'reject') {
    return {
      owner: 'none',
      enabled: bundleEnabled,
      agent: configuredAgent,
      internalTools: 'unknown',
      schemaCapability: 'unsupported',
      legacyConfig: { agyOwned: false, workspaceRootConfigured },
    }
  }
  return {
    owner: 'unknown',
    enabled: bundleEnabled,
    agent: configuredAgent,
    internalTools: 'unknown',
    schemaCapability: 'unknown',
    legacyConfig: { agyOwned: false, workspaceRootConfigured },
  }
}

function effectiveFromDump(
  parsed: ParsedDumpConfig,
  dumpStatus: ProfileDumpStatus,
): EffectiveProfileConfig {
  const values = normalizeConfigValues(parsed.values)
  const imageInput = valueOf(values, 'imageInput')
  const retryMax = valueOf(values, 'retryPolicy.maxRetries')
  const retryCodes = valueOf(values, 'retryPolicy.retryableCodes')
  const toolPolicy = valueOf(values, 'toolPolicy')
  const bundleEnabled = booleanValue(valueOf(values, 'enabled'))
  const workspaceRootStatus = workspaceStatus(valueOf(values, 'workspaceRoot'))
  const workspaceSource = toolPolicy === 'dsh-owned' ? 'dsh-session-cwd' : workspaceRootStatus === 'configured' ? 'config-legacy' : 'unknown'
  const rawVisible = valueOf(values, 'visibleModels')
  const visibleCount = rawVisible === null ? null : (() => { try { const v = JSON.parse(rawVisible); return Array.isArray(v) ? v.length : null } catch { return rawVisible.length > 0 ? 1 : 0 } })()
  const rawModel = valueOf(values, 'model')
  const effortSplit = rawModel === null ? null : splitModelEffort(rawModel)
  const suffixDetected = effortSplit?.effort !== undefined
  const baseModel = effortSplit?.base ?? null
  const configuredAgent = valueOf(values, 'agent')
  return {
    dumpStatus,
    provider: valueOf(values, 'provider'),
    model: valueOf(values, 'model'),
    agent: valueOf(values, 'agent'),
    agentPreset: valueOf(values, 'agentPreset'),
    sessionMode: valueOf(values, 'sessionMode'),
    retryPolicy: retryMax === null && retryCodes === null
      ? null
      : { maxRetries: numberValue(retryMax), retryableCodes: listValue(retryCodes) },
    purposeRoutes: {
      compaction: routeFromDump(values, 'compaction'),
      sessionTitle: routeFromDump(values, 'sessionTitle'),
    },
    workspaceRootStatus,
    workspaceSource,
    visibleModels: { raw: rawVisible, count: visibleCount, filtered: visibleCount !== null && visibleCount > 0 },
    modelEffortSplit: { baseModel, suffixDetected, normalized: suffixDetected ? baseModel !== rawModel : false },
    imageInput,
    modelCapability: {
      inputModalities: imageInput === 'experimental' ? ['text', 'image'] : ['text'],
      imageBridge: imageInput === 'off' ? 'off' : imageInput === 'experimental' ? 'experimental' : 'unknown',
    },
    agentCapability: emptyEffective(dumpStatus).agentCapability,
    dshContext: {
      source: 'profile-dump',
      session: { state: 'not-probed', required: toolPolicy === 'dsh-owned' },
      workspace: { state: 'not-probed', configured: workspaceRootStatus === 'configured' },
      permission: { state: 'not-probed', preset: null },
      approval: { state: 'not-probed', policy: null },
      services: {
        sessions: 'not-probed',
        workspaceRegistry: 'not-probed',
        sandboxPolicy: 'not-probed',
        permissionPresets: 'not-probed',
        approval: 'not-probed',
      },
    },
    bridgeCapability: bridgeCapabilityFromConfig(
      toolPolicy,
      bundleEnabled,
      configuredAgent,
      emptyEffective(dumpStatus).agentCapability,
      workspaceRootStatus,
    ),
  }
}

interface ParsedAgentFrontmatter {
  name: string | null
  tools: readonly string[] | null
  commandExecutionPolicy: string | null
  mcpServersEmpty: boolean | null
  inheritMcp: boolean | null
  subagent: boolean | null
}

function parseAgentFrontmatter(source: string): ParsedAgentFrontmatter {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source)
  if (match === null || match[1] === undefined) {
    return { name: null, tools: null, commandExecutionPolicy: null, mcpServersEmpty: null, inheritMcp: null, subagent: null }
  }
  let name: string | null = null
  let tools: string[] | null = null
  let commandExecutionPolicy: string | null = null
  let mcpServersEmpty: boolean | null = null
  let inheritMcp: boolean | null = null
  let subagent: boolean | null = null
  let collectingTools = false

  for (const line of match[1].split(/\r?\n/)) {
    const listItem = /^\s*-\s*(.+?)\s*$/.exec(line)
    if (collectingTools && listItem?.[1] !== undefined) {
      tools ??= []
      tools.push(stripDumpValue(listItem[1]))
      continue
    }
    const field = /^([A-Za-z][A-Za-z0-9_-]*):(?:\s*(.*))?$/.exec(line)
    if (field === null || field[1] === undefined) continue
    collectingTools = field[1] === 'tools' && (field[2] ?? '').trim().length === 0
    const rawValue = stripDumpValue(field[2]?.trim() ?? '')
    if (field[1] === 'name') name = rawValue || null
    if (field[1] === 'tools' && !collectingTools) tools = [...listValue(rawValue)]
    if (field[1] === 'commandExecutionPolicy') commandExecutionPolicy = rawValue || null
    if (field[1] === 'mcpServers') mcpServersEmpty = rawValue === '[]'
    if (field[1] === 'inheritMcp') inheritMcp = booleanValue(rawValue)
    if (field[1] === 'subagent') subagent = booleanValue(rawValue)
  }

  return { name, tools, commandExecutionPolicy, mcpServersEmpty, inheritMcp, subagent }
}

function presetForAgent(agent: string | null, agentPreset: string | null): AgentPreset | undefined {
  return getAgentPreset(agentPreset) ?? listAgentPresets().find(preset => preset.agentName === agent)
}

async function inspectAgent(
  agent: string | null,
  agentPreset: string | null,
): Promise<{
  capability: EffectiveProfileConfig['agentCapability']
  issue?: DiagnosticIssue
  suggestion?: string
}> {
  const preset = presetForAgent(agent, agentPreset)
  if (preset === undefined) {
    return {
      capability: {
        knownPreset: agent === null ? null : false,
        frontmatterValid: agent === null ? null : null,
        tools: [],
        viewFile: agent === null ? null : false,
        writeTools: agent === null ? null : false,
        commandExecutionPolicy: null,
        mcpServersEmpty: null,
        subagent: null,
      },
      ...(agent === null ? {} : {
        suggestion: `Install or inspect the selected Agent explicitly; bundled options: ${listAgentPresets().map(item => item.id).join(', ')}`,
      }),
    }
  }

  try {
    const frontmatter = parseAgentFrontmatter(await readAgentPresetTemplate(preset))
    const actualTools = frontmatter.tools ?? []
    const toolsMatch = actualTools.length === preset.tools.length
      && actualTools.every((tool, index) => tool === preset.tools[index])
    // The MCP half of the contract differs per preset: the four closed
    // presets declare `mcpServers: []`, while the DSH bridge preset
    // (`mcp-executor`) must inherit the host's `dsh` MCP server
    // (`inheritMcp: true`, since 2b7988a) and carries no explicit list.
    // Requiring `mcpServers: []` there made doctor flag its own default
    // agent as invalid on every clean install.
    const mcpContractSatisfied = preset.id === 'mcp-executor'
      ? frontmatter.inheritMcp === true
      : frontmatter.mcpServersEmpty === true
    const valid = frontmatter.name === preset.agentName
      && toolsMatch
      && frontmatter.commandExecutionPolicy === 'off'
      && mcpContractSatisfied
      && frontmatter.subagent === false
    const capability = {
      knownPreset: true,
      frontmatterValid: valid,
      tools: actualTools,
      viewFile: actualTools.includes('view_file'),
      writeTools: actualTools.some(tool => AGENT_WRITE_TOOLS.has(tool)),
      commandExecutionPolicy: frontmatter.commandExecutionPolicy,
      mcpServersEmpty: frontmatter.mcpServersEmpty,
      subagent: frontmatter.subagent,
    } satisfies EffectiveProfileConfig['agentCapability']
    return valid
      ? { capability }
      : {
        capability,
        issue: {
          component: 'profile',
          code: 'PROFILE_AGENT_FRONTMATTER_INVALID',
          message: `Bundled Agent ${preset.agentName} does not match its declared tool and execution policy`,
        },
        suggestion: `Reinstall the bundled Agent with: npx dsh-agy-cli agents install ${preset.id} --apply`,
      }
  } catch {
    return {
      capability: {
        knownPreset: true,
        frontmatterValid: false,
        tools: [],
        viewFile: preset.tools.includes('view_file'),
        writeTools: preset.tools.some(tool => AGENT_WRITE_TOOLS.has(tool)),
        commandExecutionPolicy: null,
        mcpServersEmpty: null,
        subagent: null,
      },
      issue: {
        component: 'profile',
        code: 'PROFILE_AGENT_FRONTMATTER_UNREADABLE',
        message: `Could not read the bundled Agent template for ${preset.agentName}`,
      },
      suggestion: `Reinstall the bundled Agent with: npx dsh-agy-cli agents install ${preset.id} --apply`,
    }
  }
}

export async function diagnoseProfile(
  options: ProfileDiagnosticOptions,
): Promise<ProfileDiagnosticResult> {
  const profileName = options.profileName.trim()
  const dshHome = resolveDshHome(options.dshHome)
  const dshHomePresent = dshHome !== undefined && existsSync(dshHome)
  const validProfileName = isSafeProfileName(profileName)
  const profileDir = validProfileName && dshHome !== undefined ? join(dshHome, 'profiles', profileName) : ''
  const profilePresent = dshHomePresent && existsSync(profileDir)
  const issues: DiagnosticIssue[] = []

  if (!validProfileName) {
    return {
      profileSchemaVersion: 4,
      name: '<invalid>',
      dshHomePresent,
      profilePresent: false,
      packageInstalled: false,
      bundleDeclared: false,
      bundleEnabled: null,
      toolPolicy: null,
      effectiveProvider: null,
      effectiveModel: null,
      effective: emptyEffective('not-run'),
      repairSuggestions: [],
      issues: [{
        component: 'profile',
        code: 'PROFILE_NAME_INVALID',
        message: 'Profile name must contain 1-64 letters, numbers, dots, underscores, or hyphens and must not contain path separators',
      }],
    }
  }

  let packageInstalled = false
  let bundleDeclared = false
  let bundleEnabled: boolean | null = null
  let toolPolicy: string | null = null
  let effectiveProvider: string | null = null
  let effectiveModel: string | null = null
  let effective = emptyEffective('not-run')
  const repairSuggestions: string[] = []

  const addSuggestion = (suggestion: string): void => {
    if (!repairSuggestions.includes(suggestion)) repairSuggestions.push(suggestion)
  }

  if (!dshHomePresent) {
    if (dshHome === undefined) {
      issues.push({
        component: 'profile',
        code: 'DSH_HOME_UNRESOLVED',
        message: `DSH_HOME is not set: start agy-cli from DSH, which injects it, or set DSH_HOME to the DSH data root`,
      })
      addSuggestion('Set DSH_HOME to the DSH data root (or start from DSH) and re-run doctor')
    } else {
      issues.push({
        component: 'profile',
        code: 'DSH_HOME_NOT_FOUND',
        message: `DSH home directory not found: run DSH once or set DSH_HOME`,
      })
    }
    // Return before the dump-config spawn below: with no resolved home that
    // spawn would only fail again and is the second way a `~/.dsh` appears.
    return {
      profileSchemaVersion: 4,
      name: profileName,
      dshHomePresent,
      profilePresent,
      packageInstalled,
      bundleDeclared,
      bundleEnabled,
      toolPolicy,
      effectiveProvider,
      effectiveModel,
      effective,
      repairSuggestions,
      issues,
    }
  }
  if (!profilePresent) {
    issues.push({
      component: 'profile',
      code: 'PROFILE_NOT_FOUND',
      message: `Profile "${profileName}" not found. Create with: npx @deepseek-ai/dsh plugin --profile ${profileName} add dsh-agy-cli`,
    })
  } else {
    const profilePackageJsonPath = join(profileDir, 'package.json')
    if (existsSync(profilePackageJsonPath)) {
      try {
        const pkg = JSON.parse(readFileSync(profilePackageJsonPath, 'utf8'))
        const deps = pkg.dependencies ?? {}
        const devDeps = pkg.devDependencies ?? {}
        packageInstalled = Boolean(deps['dsh-agy-cli'] || devDeps['dsh-agy-cli'])
        const bundles = pkg.dsh?.profile?.bundles
        bundleDeclared = Array.isArray(bundles) && bundles.includes('dsh-agy-cli')
      } catch {
        issues.push({
          component: 'profile',
          code: 'PROFILE_PACKAGE_JSON_INVALID',
          message: `Could not parse package.json for profile "${profileName}"`,
        })
      }
    }

    if (!packageInstalled) {
      issues.push({
        component: 'profile',
        code: 'PROFILE_PACKAGE_MISSING',
        message: `Package dsh-agy-cli is not installed in profile "${profileName}". Run: npx @deepseek-ai/dsh plugin --profile ${profileName} add dsh-agy-cli`,
      })
    } else if (!bundleDeclared) {
      issues.push({
        component: 'profile',
        code: 'PROFILE_BUNDLE_MISSING',
        message: `Bundle dsh-agy-cli is not declared in dsh.profile.bundles for profile "${profileName}". Re-run: npx @deepseek-ai/dsh plugin --profile ${profileName} add dsh-agy-cli`,
      })
    }

    // Inspect effective dump-config. Failure is part of the diagnostic result;
    // it must not silently turn into a false "unknown but healthy" profile.
    const runCmd = options.runCommand ?? defaultRunCommand
    const customBin = options.dshBin?.trim() || process.env.DSH_BIN?.trim()
    const dshCandidates = [
      ...(customBin ? [customBin] : []),
      join(profileDir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
      join(dirname(profileDir), '..', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
    ]
    const pathDshCommand = process.platform === 'win32' ? 'dsh.cmd' : 'dsh'
    const dshEntry = options.runCommand !== undefined
      ? (customBin ?? pathDshCommand)
      : dshCandidates.find(p => existsSync(p))
        ?? pathDshCommand

    // dshEntry always resolves (the PATH fallback is unconditional), so there
    // is no "missing" branch to guard: a dump is always attempted.
    let dumpStatus: ProfileDumpStatus = 'not-run'
    {
      try {
        const invocation = resolveDshInvocation(dshEntry)
        const args = [...invocation.prefixArgs, '--profile', profileName, '--dump-config']
        const dumpResult = await runCmd(invocation.executable, args, {
          timeoutMs: options.timeoutMs ?? 10_000,
          cwd: profileDir,
          env: { ...process.env, DSH_HOME: dshHome },
        })
        if (dumpResult.timedOut) {
          dumpStatus = 'timeout'
          issues.push({
            component: 'profile',
            code: 'PROFILE_DUMP_TIMEOUT',
            message: `DSH --dump-config timed out for profile "${profileName}"`,
          })
          addSuggestion(`Retry the read-only check: npx @deepseek-ai/dsh --profile ${profileName} --dump-config`)
        } else if (dumpResult.exitCode !== 0) {
          dumpStatus = 'nonzero'
          issues.push({
            component: 'profile',
            code: 'PROFILE_DUMP_NONZERO',
            message: `DSH --dump-config exited unsuccessfully for profile "${profileName}"`,
          })
          addSuggestion(`Run the read-only check directly: npx @deepseek-ai/dsh --profile ${profileName} --dump-config`)
        } else {
          const parsed = parseDumpConfig(dumpResult.stdout)
          if (!parsed.recognized || parsed.malformed) {
            dumpStatus = 'parse-error'
            issues.push({
              component: 'profile',
              code: 'PROFILE_DUMP_PARSE_FAILED',
              message: `DSH --dump-config did not contain a valid dsh-agy-cli section for profile "${profileName}"`,
            })
            addSuggestion(`Inspect the read-only dump format: npx @deepseek-ai/dsh --profile ${profileName} --dump-config`)
          } else {
            dumpStatus = 'ok'
            effective = effectiveFromDump(parsed, dumpStatus)
            const configValues = normalizeConfigValues(parsed.values)
            bundleEnabled = booleanValue(valueOf(configValues, 'enabled'))
            toolPolicy = valueOf(configValues, 'toolPolicy')
            effectiveProvider = effective.provider
            effectiveModel = effective.model

            const agentInspection = await inspectAgent(effective.agent, effective.agentPreset)
            effective = {
              ...effective,
              agentCapability: agentInspection.capability,
              bridgeCapability: bridgeCapabilityFromConfig(
                toolPolicy,
                bundleEnabled,
                effective.agent,
                agentInspection.capability,
                effective.workspaceRootStatus,
              ),
            }
            if (agentInspection.issue !== undefined) issues.push(agentInspection.issue)
            if (agentInspection.suggestion !== undefined) addSuggestion(agentInspection.suggestion)

            if (toolPolicy === 'agy-owned') {
              issues.push({
                component: 'profile',
                code: 'PROFILE_TOOL_POLICY_DEPRECATED',
                message: 'toolPolicy "agy-owned" is a legacy compatibility mode; DSH-owned execution is recommended and the profile was not changed',
              })
              addSuggestion('Set toolPolicy: dsh-owned after confirming the DSH permission and approval services are available')
            }
            if (toolPolicy === 'dsh-owned' && effective.bridgeCapability.internalTools === 'present') {
              issues.push({
                component: 'profile',
                code: 'DSH_BRIDGE_AGENT_INTERNAL_TOOLS',
                message: 'The DSH-owned bridge Agent exposes internal AGY tools; the bridge requires the bundled tool-free Agent',
              })
              addSuggestion('Use the bundled dsh-agy-tool-free Agent for toolPolicy: dsh-owned')
            }
            if (toolPolicy === 'reject' && bundleEnabled === true) {
              issues.push({
                component: 'profile',
                code: 'DSH_SCHEMA_UNSUPPORTED',
                message: 'The active profile rejects DSH tool schemas; tool bridge capability is unavailable until toolPolicy is explicitly selected',
              })
            }

            // 0.9.0: dsh-owned uses DSH session cwd, no workspaceRoot required; only warn for legacy agy-owned
            if (toolPolicy === 'dsh-owned' && effective.workspaceRootStatus === 'configured') {
              issues.push({
                component: 'profile',
                code: 'DEPRECATED_WORKSPACE_ROOT',
                message: 'workspaceRoot is deprecated for toolPolicy dsh-owned; DSH session workspace is used automatically',
              })
              addSuggestion('Remove workspaceRoot from profile; open the project folder in DSH and rely on session workspace')
            }
            if (effective.modelEffortSplit.suffixDetected) {
              issues.push({
                component: 'profile',
                code: 'DEPRECATED_MODEL_EFFORT_SUFFIX',
                message: `Model id "${effective.model}" contains an AGY reasoning-effort suffix; use base model "${effective.modelEffortSplit.baseModel}" and select reasoningEffort separately`,
              })
              addSuggestion('Set model to ' + effective.modelEffortSplit.baseModel + ' and choose reasoningEffort via DSH')
            }
            if (effective.agentCapability.writeTools === true
              && effective.workspaceRootStatus !== 'configured'
              && toolPolicy !== 'dsh-owned') {
              issues.push({
                component: 'profile',
                code: 'PROFILE_WORKSPACE_REQUIRED',
                message: 'The selected Agent can write files but no existing workspace directory is configured',
              })
              addSuggestion('Set workspaceRoot to an existing project directory before enabling workspace-write')
            }
            for (const purpose of ['compaction', 'sessionTitle'] as const) {
              const route = effective.purposeRoutes[purpose]
              if (route?.complete === false) {
                issues.push({
                  component: 'profile',
                  code: 'PROFILE_PURPOSE_ROUTE_INCOMPLETE',
                  message: `Purpose route "${purpose}" is missing model, agent, or reasoningEffort`,
                })
                addSuggestion(`Complete or remove purposeRoutes.${purpose} in the profile configuration`)
              }
            }
            if (effective.retryPolicy !== null
              && (effective.retryPolicy.maxRetries === null || effective.retryPolicy.maxRetries > 5)) {
              issues.push({
                component: 'profile',
                code: 'PROFILE_RETRY_POLICY_INVALID',
                message: 'retryPolicy.maxRetries must be an integer from 0 through 5',
              })
              addSuggestion('Set retryPolicy.maxRetries to an integer from 0 through 5 in the profile configuration')
            }
          }
        }
      } catch {
        dumpStatus = 'unavailable'
        issues.push({
          component: 'profile',
          code: 'PROFILE_DUMP_UNAVAILABLE',
          message: `Could not execute DSH --dump-config for profile "${profileName}"`,
        })
        addSuggestion(`Verify the DSH executable and retry: npx @deepseek-ai/dsh --profile ${profileName} --dump-config`)
      }
    }

    if (dumpStatus !== 'ok') effective = emptyEffective(dumpStatus)

    // Check bundleEnabled and toolPolicy warnings
    if (bundleEnabled === false) {
      issues.push({
        component: 'profile',
        code: 'PROFILE_BUNDLE_DISABLED',
        message: `Bundle dsh-agy-cli is disabled in profile "${profileName}". Enable in cordis.patch.yml or profile config`,
      })
    }
    if (toolPolicy === 'reject' && profileName === 'web') {
      issues.push({
        component: 'profile',
        code: 'PROFILE_TOOL_POLICY_REJECT',
        message: `Profile "${profileName}" carries tool schemas by default, but toolPolicy is "reject". Set toolPolicy: dsh-owned to let DSH execute tools, or agy-owned for legacy AGY-owned execution`,
      })
    }
  }

  return {
    profileSchemaVersion: 4,
    name: profileName,
    dshHomePresent,
    profilePresent,
    packageInstalled,
    bundleDeclared,
    bundleEnabled,
    toolPolicy,
    effectiveProvider,
    effectiveModel,
    effective,
    repairSuggestions,
    issues,
  }
}

export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorResult> {
  const providerResult = await diagnoseProvider(options)
  let profileResult: ProfileDiagnosticResult | undefined

  const profileName = options.profile?.trim()
  if (profileName !== undefined && profileName.length > 0) {
    profileResult = await diagnoseProfile({
      profileName,
      ...(options.dshHome === undefined ? {} : { dshHome: options.dshHome }),
      ...(options.dshBin === undefined ? {} : { dshBin: options.dshBin }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.runProfileCommand === undefined ? {} : { runCommand: options.runProfileCommand }),
    })
  }

  const allErrors: DiagnosticIssue[] = [...providerResult.errors]
  if (profileResult !== undefined) {
    allErrors.push(...profileResult.issues)
  }

  return {
    ...providerResult,
    ok: allErrors.length === 0,
    permission: readRecentAgyPermissionDenials(),
    ...(profileResult === undefined ? {} : { profile: profileResult }),
    errors: allErrors,
  }
}

export function formatDoctorHuman(result: DoctorResult): string {
  const lines: string[] = []
  lines.push(`dsh-agy-cli doctor (schema v${result.schemaVersion})`)
  lines.push(`status: ${result.ok ? 'PASS' : 'FAIL'}; quotaUsed: ${result.quotaUsed}`)
  lines.push(`plugin: ${result.plugin.name}@${result.plugin.version ?? 'unknown'}; enabled: ${result.plugin.enabled}`)
  lines.push(`node: ${result.node.version} (${result.node.supported ? 'supported' : 'unsupported'})`)
  lines.push(
    `dsh: cli=${result.dsh.cliVersion ?? 'unknown'}; llm=${result.dsh.llmContractVersion ?? 'unknown'}; bundle=${result.dsh.bundlePatchPresent ? 'present' : 'missing'}`,
  )

  if (result.profile !== undefined) {
    const p = result.profile
    lines.push(
      `profile [${p.name}]: exists=${p.profilePresent}; packageInstalled=${p.packageInstalled}; bundleDeclared=${p.bundleDeclared}; enabled=${p.bundleEnabled ?? 'unknown'}; toolPolicy=${p.toolPolicy ?? 'unknown'}`,
    )
    lines.push(
      `effective: dump=${p.effective.dumpStatus}; provider=${p.effective.provider ?? 'unknown'}; model=${p.effective.model ?? 'unknown'}; agent=${p.effective.agent ?? 'unknown'}; sessionMode=${p.effective.sessionMode ?? 'unknown'}; imageInput=${p.effective.imageInput ?? 'unknown'}; inputModalities=${p.effective.modelCapability.inputModalities.join(',')}`,
    )
    lines.push(
      `agentCapability: preset=${p.effective.agentCapability.knownPreset ?? 'unknown'}; frontmatter=${p.effective.agentCapability.frontmatterValid ?? 'unknown'}; view_file=${p.effective.agentCapability.viewFile ?? 'unknown'}; writeTools=${p.effective.agentCapability.writeTools ?? 'unknown'}; workspace=${p.effective.workspaceRootStatus}`,
    )
    lines.push(
      `dshContext: session=${p.effective.dshContext.session.state}; workspace=${p.effective.dshContext.workspace.configured ? 'configured' : 'not-configured'}; permission=${p.effective.dshContext.permission.state}; approval=${p.effective.dshContext.approval.state}`,
    )
    lines.push(
      `bridge: owner=${p.effective.bridgeCapability.owner}; agent=${p.effective.bridgeCapability.agent ?? 'unknown'}; schema=${p.effective.bridgeCapability.schemaCapability}; internalTools=${p.effective.bridgeCapability.internalTools}`,
    )
    if (p.repairSuggestions.length > 0) {
      lines.push('repair suggestions:')
      for (const suggestion of p.repairSuggestions) lines.push(`- ${suggestion}`)
    }
  }

  lines.push(
    `provider: ${result.configuration.provider}; agent=${result.configuration.agent}; defaultModel=${result.configuration.defaultModel}; toolPolicy=${result.configuration.toolPolicy}`,
  )
  lines.push('transport: acp-stdio (agy acp --stdio, one child per turn)')
  lines.push(
    `permission: ${result.permission.denials.length} deny in last ${result.permission.examined} acp.permission decision(s)`,
  )
  for (const denial of result.permission.denials) {
    lines.push(`- ${denial.at ?? 'unknown-time'} ${denial.tool ?? '(unnamed)'}/${denial.kind ?? 'unknown-kind'}: ${denial.reason ?? 'no reason'}`)
  }
  lines.push(`models: ${result.models.map(m => `${m.id} (${m.name})`).join(', ') || 'none'}`)
  lines.push(
    `modelCatalog: source=${result.modelCatalog.source}; stale=${result.modelCatalog.stale}; warningCode=${result.modelCatalog.warningCode ?? 'none'}`,
  )
  lines.push(
    `agy: version=${result.agy.version ?? 'unknown'}; agents=${result.agy.agents.join(', ') || 'none'}; executableSource=${result.agy.executableSource}`,
  )

  if (result.errors.length > 0) {
    lines.push('issues:')
    for (const issue of result.errors) {
      lines.push(`- [${issue.component}/${issue.code}] ${issue.message}`)
    }
  }

  return lines.join('\n')
}

export interface DshSessionLookupCandidateMatch {
  readonly form: DshSessionMatchForm
  readonly fingerprint: string
  readonly presentInRegistry: boolean
}

/** Read-only fingerprint probe for the DSH session registry; never carries a plaintext id. */
export interface DshSessionLookupResult {
  readonly schemaVersion: 1
  readonly requested: {
    readonly idForm: DshSessionIdForm
    readonly fingerprint: string
    readonly candidates: readonly { readonly form: DshSessionMatchForm; readonly fingerprint: string }[]
  }
  readonly service: 'available' | 'not-probed'
  readonly hit: boolean
  readonly ambiguous: boolean
  readonly matchedForm: DshSessionMatchForm | null
  readonly registry: {
    readonly rootPresent: boolean
    readonly keyCount: number
    readonly keyFingerprints: readonly string[]
    readonly truncated: boolean
    readonly candidateMatches: readonly DshSessionLookupCandidateMatch[]
  }
}

const SESSION_KEY_FINGERPRINT_LIMIT = 32

async function readDirectoryEntries(path: string) {
  try {
    return await readdir(path, { withFileTypes: true })
  } catch {
    return undefined
  }
}

/** Registry keys are the second-level session directory names under <DSH_HOME>/sessions. */
async function readSessionKeyFingerprints(root: string): Promise<{
  rootPresent: boolean
  keyCount: number
  fingerprints: string[]
}> {
  const workspaces = await readDirectoryEntries(root)
  if (workspaces === undefined) return { rootPresent: false, keyCount: 0, fingerprints: [] }
  const fingerprints: string[] = []
  for (const workspace of workspaces) {
    if (!workspace.isDirectory()) continue
    const entries = await readDirectoryEntries(join(root, workspace.name))
    if (entries === undefined) continue
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      fingerprints.push(fingerprintSessionId(entry.name))
    }
  }
  return { rootPresent: true, keyCount: fingerprints.length, fingerprints }
}

export async function probeDshSessionLookup(options: {
  readonly sessionId: string
  readonly dshHome?: string | undefined
  readonly sessions?: DshSessionStoreLike | undefined
  readonly readRegistry?: boolean | undefined
}): Promise<DshSessionLookupResult> {
  const requestedId = options.sessionId.trim()
  const requestedCandidates = sessionIdCandidates(requestedId).map(candidate => ({
    form: candidate.form,
    fingerprint: fingerprintSessionId(candidate.id),
  }))

  let hit = false
  let ambiguous = false
  let matchedForm: DshSessionMatchForm | null = null
  if (options.sessions !== undefined) {
    try {
      const resolution = resolveSessionCandidate(options.sessions, requestedId)
      hit = resolution.hitCount === 1
      ambiguous = resolution.hitCount > 1
      matchedForm = hit ? resolution.matchedForm : null
    } catch {
      hit = false
      ambiguous = false
    }
  }

  const registryHome = resolveDshHome(options.dshHome)
  const registry = options.readRegistry === false || registryHome === undefined
    ? { rootPresent: false, keyCount: 0, fingerprints: [] as string[] }
    : await readSessionKeyFingerprints(join(registryHome, 'sessions'))
  const knownKeys = new Set(registry.fingerprints)

  return {
    schemaVersion: 1,
    requested: {
      idForm: sessionIdForm(requestedId),
      fingerprint: fingerprintSessionId(requestedId),
      candidates: requestedCandidates,
    },
    service: options.sessions === undefined ? 'not-probed' : 'available',
    hit,
    ambiguous,
    matchedForm,
    registry: {
      rootPresent: registry.rootPresent,
      keyCount: registry.keyCount,
      keyFingerprints: registry.fingerprints.slice(0, SESSION_KEY_FINGERPRINT_LIMIT),
      truncated: registry.keyCount > SESSION_KEY_FINGERPRINT_LIMIT,
      candidateMatches: requestedCandidates.map(candidate => ({
        form: candidate.form,
        fingerprint: candidate.fingerprint,
        presentInRegistry: knownKeys.has(candidate.fingerprint),
      })),
    },
  }
}

export function formatDoctorHelp(): string {
  return `Usage: dsh-agy-cli [doctor] [options]

Quota-free diagnostic CLI v3 for dsh-agy-cli and DSH profiles.

Commands:
  doctor                  Run diagnostic checks (default)

Options:
  --profile <name>        DSH profile to inspect (e.g. web, headless)
  --dsh-home <path>       Custom DSH home directory path
  --dsh-bin <path>        Custom DSH CLI executable / entry path
  --session-lookup <id>   Probe DSH session id lookup (JSON, redacted, no profile needed)
  --json                  Output structured JSON
  -v, --version           Print version and exit
  -h, --help              Show help information

Examples:
  npx dsh-agy-cli doctor
  npx dsh-agy-cli doctor --profile web
  npx dsh-agy-cli doctor --profile web --json
`
}

export async function runDoctorCli(
  argv: readonly string[],
  stdout: (text: string) => void = text => process.stdout.write(text),
  stderr: (text: string) => void = text => process.stderr.write(text),
): Promise<number> {
  const args = [...argv]
  if (args[0] === 'doctor') args.shift()

  if (args.includes('-h') || args.includes('--help')) {
    stdout(`${formatDoctorHelp()}\n`)
    return 0
  }

  if (args.includes('-v') || args.includes('--version')) {
    stdout(`${packageMetadata.version ?? 'unknown'}\n`)
    return 0
  }

  const jsonOutput = args.includes('--json')

  let profile: string | undefined
  const profileIdx = args.indexOf('--profile')
  if (profileIdx !== -1 && profileIdx + 1 < args.length) {
    profile = args[profileIdx + 1]
  }

  let dshHome: string | undefined
  const dshHomeIdx = args.indexOf('--dsh-home')
  if (dshHomeIdx !== -1 && dshHomeIdx + 1 < args.length) {
    dshHome = args[dshHomeIdx + 1]
  }

  let dshBin: string | undefined
  const dshBinIdx = args.indexOf('--dsh-bin')
  if (dshBinIdx !== -1 && dshBinIdx + 1 < args.length) {
    dshBin = args[dshBinIdx + 1]
  }

  const sessionLookupIdx = args.indexOf('--session-lookup')
  if (sessionLookupIdx !== -1) {
    const sessionId = args[sessionLookupIdx + 1]
    if (sessionId === undefined || sessionId.startsWith('--')) {
      stderr('Error: --session-lookup requires a session id argument\n')
      return 2
    }
    try {
      const probe = await probeDshSessionLookup({
        sessionId,
        ...(dshHome === undefined ? {} : { dshHome }),
      })
      stdout(JSON.stringify({ schemaVersion: 1, sessionLookup: probe }, null, 2) + '\n')
      return 0
    } catch (error) {
      const message = redactText(error instanceof Error ? error.message : String(error), 512)
      stderr('Error running session lookup: ' + message + '\n')
      return 1
    }
  }

  try {
    // Do NOT pre-resolve the config here. `enabled` is a `.volatile()` field,
    // so one pass through the schema replaces it with a host-style reference
    // object (`{ get() }`); feeding that back through the same schema (which
    // diagnoseProvider does for its own defaults) throws
    // `$.enabled expected boolean but got [object Object]`, and the whole
    // doctor command dies as DOCTOR_EXECUTION_FAILED. diagnoseProvider already
    // parses `options.config ?? {}` exactly once on its own.
    const result = await runDoctor({
      ...(profile === undefined ? {} : { profile }),
      ...(dshHome === undefined ? {} : { dshHome }),
      ...(dshBin === undefined ? {} : { dshBin }),
    })

    if (jsonOutput) {
      stdout(`${JSON.stringify(result, null, 2)}\n`)
    } else {
      stdout(`${formatDoctorHuman(result)}\n`)
    }
    return result.ok ? 0 : 1
  } catch (error) {
    const message = redactText(error instanceof Error ? error.message : String(error), 512)
    if (jsonOutput) {
      stdout(
        JSON.stringify(
          {
            schemaVersion: 1,
            ok: false,
            quotaUsed: false,
            errors: [{ component: 'config', code: 'DOCTOR_EXECUTION_FAILED', message }],
          },
          null,
          2,
        ) + '\n',
      )
    } else {
      stderr(`Error running doctor: ${message}\n`)
    }
    return 1
  }
}
