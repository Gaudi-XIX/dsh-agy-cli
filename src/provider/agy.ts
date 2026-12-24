import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, join, parse as parsePath, relative, resolve } from 'node:path'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import {
  EMPTY_RESPONSE_CODE,
  LlmAdapter,
  LlmError,
  resolveRetryPolicy,
  ToolCallId,
} from '@deepseek-ai/dsh-llm'
import type {
  ContentBlock,
  GenerateOptions,
  RequestMessage,
  LlmModelInfo,
  LlmProviderInfo,
  ReasoningEffortId,
  LlmResolvedModelInfo,
  StreamChunk,
  TokenUsage,
  ResolvedRetryPolicy,
} from '@deepseek-ai/dsh-llm'
import {
  AgyProcessError,
  agyProcessDiagnosticOf,
  isAgyReasoningEffort,
  type AgyExecutionMode,
  type AgyReasoningEffort,
  type AgyStdinMode,
  type ProcessResult,
} from '../agy/process.js'
import {
  createAcpTurn,
  type AcpMcpAttempt,
  type AcpMcpPreloadReport,
  type AcpTurn,
  type AcpTurnResult,
} from '../acp/runner.js'
import type { AcpSessionUpdate } from '../acp/session.js'
import {
  ACP_REASONING_INDEX,
  initialTurnState,
  mapUpdate,
  reasoningBanner,
  reasoningCloseLine,
} from '../acp/updates.js'
import { AcpClientError } from '../acp/client.js'
import {
  createToolActivityGate,
  type IdleControlBinding,
  type IdleControlSink,
  type ToolActivityGate,
} from '../agy/idle-gate.js'
import { getAgentPreset, type AgentPresetId } from '../agent-presets.js'
import { dshHome } from '../dsh-home.js'
import { agyDataRoots } from '../acp/permission.js'
import { nativeReadGateEnv, prepareNativeReadGate } from './native-read-gate.js'
import {
  AgyModelDiscovery,
  type AgyModelDiscoveryCommand,
  type AgyModelDiscoveryResult,
} from '../agy/models.js'
import { diagnoseAgy, type AgyDiagnosticResult } from '../agy/diagnostics.js'
import { providerWindowFor } from '../agy/model-windows.js'
import { AgyConcurrencyLimiter, AgyQueueError } from '../agy/limiter.js'
import {
  appendAgyDiagnosticRecord,
  buildAgyLogRecord,
  emitAgyLog,
  type AgyBridgeOutcome,
  type AgyCarrierValidation,
  type AgyLogger,
  type AgyProtocolFailureDetail,
  type AgyProtocolResponseShape,
  type AgyTelemetry,
} from '../agy/log.js'
import { classifyAgyFailure, parseAgyRetryAfterMs, safeAgyFailureMessage } from '../agy/errors.js'
import { readAgyRuntimeOverrides } from '../agy/overrides.js'
import { resolveAgyExecutable } from '../agy/process.js'
import { splitModelEffort } from '../agy/effort.js'
import type { DshMcpServerDescriptor } from '../mcp/bridge.js'
import { createOutputSanitizer } from './transform/sanitizer.js'
import {
  AGY_RETRYABLE_CODES,
  applyProviderContextWindow,
  configuredModels,
  readConfigValues,
  DEFAULT_AGENT,
  DEFAULT_MODEL,
  deriveDefaultEffort,
  normalizeModelId,
  resolveModelCatalog,
  type AgyRetryableCode,
  type AgyRetryPolicyConfig,
  type Config,
  type ModelCatalogEntry,
  type ModelConfig,
  type PurposeRouteConfig,
  type PurposeRoutesConfig,
  type ToolPolicy,
} from './config.js'
import {
  AGY_INTERNAL_TOOL_EVENT_CODE,
  DSH_CONTEXT_UNAVAILABLE_CODE,
  PERMISSION_REQUIRED_CODE,
  UNSUPPORTED_TOOLS_CODE,
} from './error-codes.js'
import { SessionRegistry, type SessionFingerprint, type SessionRecord } from '../session/store.js'
import { AgyPromptError, serializeAgyPrompt, serializeAgyTurnPrompt } from './serialize.js'
import {
  appendToolProtocolPrompt,
  appendToolProtocolRepairPrompt,
  createStructuredToolProtocol,
  parseStructuredEnvelope,
  TOOL_PROTOCOL_ARGUMENTS_INVALID_CODE,
  TOOL_PROTOCOL_RESPONSE_LIMIT_CODE,
  ToolProtocolError,
  TOOL_PROTOCOL_RESPONSE_INVALID_CODE,
  TOOL_PROTOCOL_UNKNOWN_TOOL_CODE,
  type ParseStructuredEnvelopeOptions,
  type ToolProtocolArgumentDiagnostic,
  type ToolProtocolRepairReason,
  type StructuredToolProtocol,
} from './tool-protocol.js'
import {
  AgyPromptBudgetError,
  boundAgyPrompt,
  DEFAULT_AGY_PROMPT_CONTENT_LIMIT_BYTES,
  DEFAULT_DSH_TOOL_PROMPT_CONTENT_LIMIT_BYTES,
  DEFAULT_INPUT_FRAME_LIMIT_BYTES,
  DEFAULT_MAX_HISTORICAL_TOOL_RESULT_BYTES,
  DEFAULT_MAX_SINGLE_TOOL_RESULT_BYTES,
  stableAgyPromptPrefix,
} from './prompt-budget.js'
import { cloakPrompt } from './prompt-cloak.js'
import {
  AgyImageBridgeError,
  prepareAgyPrompts,
  type AgyImageAttachmentStore,
  type PreparedAgyPrompts,
} from './image-bridge.js'
import {
  DshContextError,
  resolveDshContext,
  type DshContextLookup,
  type DshContextSnapshot,
} from '../dsh/context.js'
import { restoreOriginalSessionId } from '../dsh/original-session.js'


export interface AgyAdapterDependencies {
  /** Injectable quota-free `agy models` command for deterministic tests. */
  runModelDiscovery?: AgyModelDiscoveryCommand
  /** Injectable session mapping; production uses the durable file-backed store. */
  sessionRegistry?: SessionRegistry
  /** Optional structured logger; logging failures never affect the request. */
  logger?: AgyLogger
  /** Injectable process limiter for deterministic concurrency tests. */
  concurrencyLimiter?: AgyConcurrencyLimiter
  /** Optional DSH AttachmentStore; text-only requests do not require it. */
  attachmentStore?: Pick<AttachmentStore, 'readImage'>
  /** Lazy resolver for runtimes that compose the optional store after this plugin. */
  resolveAttachmentStore?: () => Pick<AttachmentStore, 'readImage'> | undefined
  /**
   * Injectable seam for deterministic tests of the persistent path; production
   * leaves it undefined and the transport is built from the resolved AGY
   * executable.
   */
  acpTurn?: AcpTurn
  /** Optional Cordis reflection seam for the DSH-owned capability context. */
  dshContext?: DshContextLookup
  /**
   * Resolves the live MCP tool bridge, if the composition has one. Lazy
   * because the bridge is mounted on the host webServer and its fiber may
   * start after this adapter is constructed.
   */
  resolveToolBridge?: () => DshToolBridgeHandle | undefined
  /**
   * Gate shared with the MCP bridge: a tool the host runs for this session
   * pauses that session's idle clock. Omitted falls back to a private gate
   * nobody feeds, so the budget is simply never paused.
   */
  toolActivityGate?: ToolActivityGate
  /**
   * Injectable provider context-window reader; production asks the
   * Antigravity catalog, tests inject a fixed map.
   */
  providerWindows?: () => Promise<ReadonlyMap<string, number>>
}

/**
 * The slice of the persistent transport the adapter needs. Declared
 * structurally so tests can drive the streaming path without a real AGY
 * worker process.
 */

/**
 * The slice of the MCP tool bridge the adapter needs. Declared structurally so
 * the provider never imports the bridge module's host-service types.
 */
export interface DshToolBridgeHandle {
  readonly active: boolean
  readonly inactiveReason: string | undefined
  /** Point the bridge at the DSH session owning the next AGY turn. */
  readonly setSession: (sessionId: string) => void
  /** URL AGY reaches the bridge on; undefined until the bridge is live. */
  readonly url: string | undefined
  /** In-band `mcpServers` descriptor sent on `session/new` and resent on `session/resume`. */
  readonly describe?: ((attemptTag?: string) => DshMcpServerDescriptor) | undefined
  /** True once the bridge answered `tools/list` for this attempt tag. */
  readonly preloadSettled?: ((attemptTag: string) => boolean) | undefined
  /** Per-turn request counters, read without handing the endpoint to the provider. */
  readonly requestStats?: (() => { readonly count: number; readonly lastAt: number | undefined }) | undefined
}

interface AttemptOutcome {
  retryWithFullPrompt: boolean
}

interface EffectiveAgyRoute {
  model: string
  agent: string | undefined
  reasoningEffort: AgyReasoningEffort | undefined
}

interface AgyAgentRuntime {
  agent: string | undefined
  agentPreset: AgentPresetId | undefined
  agentCanViewFile: boolean
  workspaceRoot: string | undefined
  addDirs: readonly string[] | undefined
  mode: AgyExecutionMode | undefined
}

class AsyncQueue<T> implements AsyncIterable<T>, AsyncIterator<T> {
  private readonly values: T[] = []
  private readonly waiters: Array<{
    resolve: (result: IteratorResult<T>) => void
    reject: (error: unknown) => void
  }> = []
  private closed = false
  private failure: unknown

  push(value: T): void {
    if (this.closed) return
    const waiter = this.waiters.shift()
    if (waiter === undefined) this.values.push(value)
    else waiter.resolve({ done: false, value })
  }

  end(): void {
    if (this.closed) return
    this.closed = true
    while (this.waiters.length > 0) {
      this.waiters.shift()?.resolve({ done: true, value: undefined })
    }
  }

  fail(error: unknown): void {
    if (this.closed) return
    this.closed = true
    this.failure = error
    while (this.waiters.length > 0) {
      this.waiters.shift()?.reject(error)
    }
  }

  next(): Promise<IteratorResult<T>> {
    const value = this.values.shift()
    if (value !== undefined) return Promise.resolve({ done: false, value })
    if (this.failure !== undefined) return Promise.reject(this.failure)
    if (this.closed) return Promise.resolve({ done: true, value: undefined })
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }))
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return this
  }
}

const DEFAULT_MINIMUM_AGY_VERSION = '1.1.15'
const DEFAULT_MAX_CONCURRENT = 4
const DEFAULT_MAX_QUEUE = 32
const DEFAULT_QUEUE_TIMEOUT_MS = 30_000
const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024
const DEFAULT_MAX_EVENT_LINE_LENGTH = 1_048_576
const EMPTY_RESPONSE_RETRY_HINT = 'Note: the previous attempt produced no text. The built-in read_file/run_command tools are denied by DSH policy; to read project files or run commands, call the DSH MCP tools (names starting with mcp_dsh_), not the built-in tools. Otherwise reply directly with text now.'
const DSH_TOOL_NOTICE = '[DSH TOOL NOTICE] This DSH session denies the built-in read_file, view_file and run_command tools for project files and commands. Read project files and run commands only with the DSH MCP tools whose names start with mcp_dsh_ (for example mcp_dsh_read_slices and mcp_dsh_pwsh).'
const EMPTY_RESPONSE_HINT_TTL_MS = 5 * 60_000
const EMPTY_RESPONSE_HINT_MAX_SESSIONS = 64

/** Put the DSH tool guidance ahead of the first prompt a fresh AGY session sees. */
function withDshToolNotice(prompt: string): string {
  // Stay inside the first serialized section: a separate `=== ... ===` block
  // would make one user message look like multi-message history to the
  // prompt-budget compactor, which is allowed to clip only genuine history.
  const header = /^=== (?:SYSTEM|USER|ASSISTANT|TOOL) ===\n/.exec(prompt)
  if (header === null) return `${DSH_TOOL_NOTICE}\n\n${prompt}`
  return `${header[0]}${DSH_TOOL_NOTICE}\n\n${prompt.slice(header[0].length)}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}



function samePath(left: string, right: string): boolean {
  const a = resolve(left)
  const b = resolve(right)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

function isInsideDirectory(directory: string, selected: string): boolean {
  const rel = relative(resolve(directory), selected)
  return !rel.startsWith('..') && !isAbsolute(rel)
}

function canonicalWorkspaceRoot(value: string | undefined): string | undefined {
  const selected = value?.trim()
  if (selected === undefined || selected.length === 0) return undefined
  try {
    const canonical = realpathSync(selected)
    if (!statSync(canonical).isDirectory() || canonical === parsePath(canonical).root) {
      throw new Error('workspace root must be a non-root directory')
    }
    return canonical
  } catch (error) {
    throw new RangeError(
      `workspaceRoot must point to an existing non-root directory: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
}

function resolveAgyAgentRuntime(config: Config, toolPolicy: ToolPolicy): AgyAgentRuntime {
  const dshOwned = toolPolicy === 'dsh-owned'
  const configuredPreset = config.agentPreset === undefined ? undefined : getAgentPreset(config.agentPreset)
  if (config.agentPreset !== undefined && configuredPreset === undefined) {
    throw new RangeError('agentPreset must be one of: tool-free, read-only, workspace-write')
  }
  const preset = dshOwned ? undefined : configuredPreset
  const workspaceRoot = dshOwned ? undefined : canonicalWorkspaceRoot(config.workspaceRoot)
  if (preset?.writeAccess === true && workspaceRoot === undefined) {
    throw new RangeError('workspaceRoot is required when agentPreset is workspace-write')
  }
  return {
    // dsh-owned runs the default AGY agent (1x quota); isolation is rebuilt by
    // the hook gate sandbox, not by an agent template.
    agent: dshOwned ? undefined : (preset?.agentName ?? config.agent ?? DEFAULT_AGENT),
    agentPreset: preset?.id,
    agentCanViewFile: preset?.tools.includes('view_file') === true,
    workspaceRoot,
    addDirs: workspaceRoot === undefined ? undefined : [workspaceRoot],
    mode: preset?.mode,
  }
}

function abortError(): LlmError {
  return new LlmError('AGY request aborted by caller', 'ABORTED')
}

/**
 * Fingerprint of the DSH history one conversation holds: a short hash over the
 * serialized system + messages. Kept deliberately independent of the outbound
 * prompt (image bridges and tool contracts may decorate it) — this hash only
 * answers "is the DSH history the same one the AGY conversation was built on".
 */
function historyFingerprintOf(messages: readonly RequestMessage[], system: string | undefined): string {
  // serializeAgyPrompt reads only, but its parameter keeps the host's mutable
  // array type — the shallow copy is for the type, the cost is one array.
  const serialized = serializeAgyPrompt({
    ...(messages.length === 0
      ? { messages: [{ role: 'user', content: [{ type: 'text', text: ' ' }] }] as unknown as RequestMessage[] }
      : { messages: [...messages] as unknown as RequestMessage[] }),
    ...(system === undefined ? {} : { system }),
  })
  return createHash('sha256').update(serialized, 'utf8').digest('hex').slice(0, 16)
}

/**
 * Width, in UTF-16 code units, of the head and of the tail kept from every
 * tool-result text when building the prune projection. The host pruner replaces
 * the middle of an oversized result and keeps its two ends, so a projection
 * built from those ends is equal before and after that rewrite. The host's asar
 * documentation, section 'Setting the size limits', lists a default `tailChars`
 * of 1024 (the trailing Unicode code points it retains); 256 is a quarter of
 * that default, which leaves room for the budget to move: a larger host budget
 * still keeps our ends inside the retained parts, a smaller one makes the
 * comparison fail and the turn bootstrap (the behaviour without this evidence) —
 * never the other way round.
 */
const PRUNE_PROBE_CHARS = 256

/** Marks the seam between the kept head and tail; never appears in host text. */
const PRUNE_PROBE_SEPARATOR = '\u0000'

/** Every text block of a tool result, joined in order; other roles have none. */
function combinedToolText(message: RequestMessage): string {
  if (message.role !== 'tool') return ''
  return message.content.map(block => block.type === 'text' ? block.text : '').join('')
}

/**
 * One message as the prune projection sees it: a tool result keeps its text head
 * and tail, every non-text block and its whole skeleton, and loses the middle —
 * the part the host replaces. Every text block of such a result is merged into
 * one text block at content[0], and its non-text blocks follow in their own
 * relative order, so the interleaving of text and non-text blocks is not part
 * of the projection: the caller and the host keep that order, this projection
 * does not witness it. Short texts are kept whole because the host never prunes
 * them.
 */
function probeMessage(message: RequestMessage): RequestMessage {
  if (message.role !== 'tool') return message
  const text = combinedToolText(message)
  if (text.length <= PRUNE_PROBE_CHARS * 2) return message
  const head = text.slice(0, PRUNE_PROBE_CHARS)
  const tail = text.slice(text.length - PRUNE_PROBE_CHARS)
  return {
    ...message,
    content: [
      { type: 'text', text: `${head}${PRUNE_PROBE_SEPARATOR}${tail}` },
      ...message.content.filter(block => block.type !== 'text'),
    ],
  }
}

/** Digest of the prune projection over one history window. */
function pruneProjectionOf(messages: readonly RequestMessage[], system: string | undefined): string {
  const serialized = serializeAgyPrompt({
    ...(messages.length === 0
      ? { messages: [{ role: 'user', content: [{ type: 'text', text: ' ' }] }] as unknown as RequestMessage[] }
      : { messages: messages.map(probeMessage) }),
    ...(system === undefined ? {} : { system }),
  })
  return createHash('sha256').update(serialized, 'utf8').digest('hex').slice(0, 16)
}

/** Merged UTF-16 code-unit length of every tool-result text in the window. */
function toolResultTextLengthOf(messages: readonly RequestMessage[]): number {
  let total = 0
  for (const message of messages) total += combinedToolText(message).length
  return total
}

/**
 * True when a fingerprint mismatch is the host's in-place tool-result prune and
 * the binding is therefore still valid: the message count did not drop, the
 * skeleton and the probe ends are unchanged (the projection), and the tool text
 * strictly shrank. The strict shrink is what separates a prune from an edit that
 * rewrites the middle at the same length, which the projection cannot see.
 */
function pruneShapeExplains(record: SessionRecord, messages: readonly RequestMessage[], system: string | undefined): boolean {
  if (record.messageCount === undefined) return false
  if (record.pruneProjectionHash === undefined || record.toolResultTextLength === undefined) return false
  if (messages.length < record.messageCount) return false
  const window = messages.slice(0, record.messageCount)
  if (pruneProjectionOf(window, system) !== record.pruneProjectionHash) return false
  return toolResultTextLengthOf(window) < record.toolResultTextLength
}

const TAIL_ANCHOR_MESSAGES = 3

/** Digest of one message alone; the tail anchor ignores any system-prompt drift. */
function messageChainDigest(message: RequestMessage): string {
  const serialized = serializeAgyPrompt({ messages: [message] })
  return createHash('sha256').update(serialized, 'utf8').digest('hex').slice(0, 16)
}

/** Digests of the last min(TAIL_ANCHOR_MESSAGES, messages.length) messages. */
function tailAnchorOf(messages: readonly RequestMessage[]): string[] {
  const count = Math.min(TAIL_ANCHOR_MESSAGES, messages.length)
  const tail = messages.slice(messages.length - count)
  return tail.map(message => messageChainDigest(message))
}

/**
 * True only when the stored tail sequence appears as a contiguous window of the
 * new history exactly once. Zero or multiple matches are ambiguous and rejected,
 * so a duplicated tail cannot let a delta land on the wrong context.
 */
function tailAnchorMatches(tailHashes: readonly string[], messages: readonly RequestMessage[]): boolean {
  if (tailHashes.length === 0) return false
  if (messages.length < tailHashes.length) return false
  const digests = messages.map(message => messageChainDigest(message))
  let matches = 0
  const lastStart = digests.length - tailHashes.length
  for (let start = 0; start <= lastStart; start += 1) {
    let windowMatches = true
    for (let offset = 0; offset < tailHashes.length; offset += 1) {
      if (digests[start + offset] !== tailHashes[offset]) {
        windowMatches = false
        break
      }
    }
    if (windowMatches) {
      matches += 1
      if (matches > 1) return false
    }
  }
  return matches === 1
}

/** Fingerprint metadata to store after a turn was delivered successfully. */
function fingerprintAfterTurn(options: GenerateOptions): SessionFingerprint {
  return {
    chainHash: historyFingerprintOf(options.messages, options.system),
    messageCount: options.messages.length,
    tailHashes: tailAnchorOf(options.messages),
    pruneProjectionHash: pruneProjectionOf(options.messages, options.system),
    toolResultTextLength: toolResultTextLengthOf(options.messages),
  }
}

function idleTimeoutMsOf(result: ProcessResult): number | undefined {
  // The process layer owns the budget; the adapter only knows the elapsed time
  // between the last delivered line and the kill, which is what the message
  // reports so the operator sees the threshold that actually fired.
  const lastLineAt = numberValue(result.lastOutputAtMs)
  return lastLineAt === undefined ? undefined : Math.max(0, Date.now() - lastLineAt)
}
function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function firstNumber(record: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const value = numberValue(record[key])
    if (value !== undefined) return value
  }
  return undefined
}

/** Convert AGY's observed snake/camel-case usage variants to DSH accounting. */
export function mapAgyUsage(raw: Record<string, unknown>): TokenUsage {
  const input = firstNumber(raw, ['inputTokens', 'input_tokens', 'promptTokens', 'prompt_tokens'])
  const output = firstNumber(raw, ['outputTokens', 'output_tokens', 'completionTokens', 'completion_tokens'])
  const cacheRead = firstNumber(raw, ['cacheReadTokens', 'cache_read_tokens', 'cacheReadInputTokens', 'cachedReadTokens'])
  const cacheWrite = firstNumber(raw, ['cacheWriteTokens', 'cache_write_tokens', 'cacheCreationInputTokens', 'cachedWriteTokens'])
  const reasoning = firstNumber(raw, ['reasoningTokens', 'reasoning_tokens', 'thinkingTokens', 'thinking_tokens', 'thoughtTokens'])
  const total = firstNumber(raw, ['totalTokens', 'total_tokens'])

  // AGY 1.1.13 exposes totalTokens in the observed result. Preserve that
  // total conservatively as input pressure until AGY exposes a split.
  const inputTokens = input ?? (output === undefined ? total ?? 0 : 0)
  const outputTokens = output ?? 0
  return {
    inputTokens,
    outputTokens,
    ...(cacheRead === undefined ? {} : { cacheReadTokens: cacheRead }),
    ...(cacheWrite === undefined ? {} : { cacheWriteTokens: cacheWrite }),
    ...(reasoning === undefined ? {} : { reasoningTokens: reasoning }),
  }
}

/** A successful turn that advertised a tool set yet drew zero bridge requests never reached the bridge (counters only, no probe). */
export function bridgeUnreachableRecord(input: {
  readonly toolSchemaCount: number
  readonly useToolBridge: boolean
  readonly turnSucceeded: boolean
  readonly requestDelta: number | undefined
  readonly registeredUrl: string | undefined
  readonly lastRequestAt: number | undefined
  readonly at: number
}): Record<string, unknown> | undefined {
  if (!input.turnSucceeded || !input.useToolBridge || input.toolSchemaCount === 0 || input.requestDelta !== 0) return undefined
  return {
    event: 'agy.mcp.bridge-unreachable',
    at: input.at,
    registeredUrl: input.registeredUrl,
    lastRequestAt: input.lastRequestAt,
  }
}

function recordStepUsageTelemetry(telemetry: AgyTelemetry, usage: TokenUsage): void {
  telemetry.usageSource = 'step'
  telemetry.usage = addUsage(telemetry.usage, usage)
  const cacheRead = usage.cacheReadTokens
  if (cacheRead !== undefined) {
    telemetry.cacheHit = cacheRead > 0
    const denominator = usage.inputTokens + cacheRead
    telemetry.cacheTokenShare = denominator > 0 ? cacheRead / denominator : 0
  }
}

function recordCumulativeUsageTelemetry(
  telemetry: AgyTelemetry,
  raw: Record<string, unknown> | undefined,
): void {
  if (raw !== undefined) telemetry.cumulativeUsage = mapAgyUsage(raw)
}

function asLlmError(error: unknown): LlmError {
  if (error instanceof LlmError) return error
  if (error instanceof DshContextError) {
    return new LlmError(error.message, error.code, { cause: error })
  }
  if (error instanceof AgyPromptError) {
    return new LlmError(error.message, error.code, { cause: error })
  }
  if (error instanceof AgyPromptBudgetError) {
    return new LlmError(error.message, error.code, { cause: error })
  }
  if (error instanceof ToolProtocolError) {
    return new LlmError(error.message, error.code, { cause: error })
  }
  if (error instanceof AgyImageBridgeError) {
    return new LlmError(error.message, error.code, { cause: error })
  }
  if (error instanceof AcpClientError) {
    const code = error.code === 'REQUEST_TIMEOUT' ? 'TIMEOUT' : 'AGY_PROCESS'
    return new LlmError(error.message, code, { cause: error })
  }
  if (error instanceof Error && error.name === 'AbortError') return abortError()
  if (error instanceof Error && (error as Error & { code?: string }).code === 'OUTPUT_LIMIT') {
    return new LlmError('AGY output exceeded the configured byte limit', 'AGY_OUTPUT_LIMIT', { cause: error })
  }
  if (error instanceof AgyProcessError) {
    return new LlmError(
      error.message,
      error.code === 'INPUT_TOO_LARGE' ? 'AGY_INPUT_TOO_LARGE' : `AGY_${error.code}`,
      { cause: error },
    )
  }
  return new LlmError('AGY provider request failed', 'AGY_REQUEST', {
    cause: error instanceof Error ? error : new Error(String(error)),
  })
}

/**
 * Build LlmError options carrying the upstream Retry-After window, but only
 * for retryable codes with a parseable value: QUOTA and friends stay
 * fail-closed, and an unparseable window falls back to the host's default
 * backoff instead of hinting a fabricated one.
 */
function agyRetryAfterOptions(detail: string, code: string, nowMs: number): { providerRetryAfterMs?: number } {
  if (!(AGY_RETRYABLE_CODES as readonly string[]).includes(code)) return {}
  const retryAfterMs = parseAgyRetryAfterMs(detail, nowMs)
  return retryAfterMs === null ? {} : { providerRetryAfterMs: retryAfterMs }
}

function processFailure(result: ProcessResult): LlmError | undefined {
  if (result.termination === 'aborted') return abortError()
  if (result.termination === 'timeout') {
    return new LlmError('AGY request exceeded the configured wall-clock timeout', 'TIMEOUT')
  }
  if (result.termination === 'idle-timeout') {
    return new LlmError(
      `AGY produced no output for ${idleTimeoutMsOf(result) ?? 'the configured'} ms`,
      'TIMEOUT',
    )
  }
  if (result.termination === 'output-limit') {
    return new LlmError('AGY output exceeded the configured capture limit', 'AGY_OUTPUT_LIMIT')
  }
  if (result.termination !== 'completed' || result.exitCode !== 0) {
    const stderr = result.stderr.trim()
    const code = classifyAgyFailure(stderr, 'AGY_EXIT')
    return new LlmError(
      stderr.length === 0
        ? `AGY exited unsuccessfully (exit code ${result.exitCode ?? 'unknown'})`
        : safeAgyFailureMessage('AGY exited unsuccessfully', stderr),
      code,
      agyRetryAfterOptions(stderr, code, Date.now()),
    )
  }
  return undefined
}

function isSuccessStatus(status: string | undefined): boolean {
  return status === undefined || status.toUpperCase() === 'SUCCESS'
}

/**
 * Claude 4.6 occasionally ignores the final JSON-envelope instruction even
 * though its tool-free AGY Agent has no native tools available. Preserve the
 * strict parser for JSON-looking output and every other model, but treat a
 * genuinely plain Claude response as a final DSH message. This fallback can
 * never create a tool call; malformed structured output still fails closed.
 */
function parseAgyToolEnvelope(
  raw: unknown,
  protocol: StructuredToolProtocol,
  model: string,
  allowPlainTextFallback: boolean,
  options: ParseStructuredEnvelopeOptions = {},
): ReturnType<typeof parseStructuredEnvelope> {
  try {
    return parseStructuredEnvelope(raw, protocol, options)
  } catch (error) {
    if (
      !(error instanceof ToolProtocolError)
      || error.code !== TOOL_PROTOCOL_RESPONSE_INVALID_CODE
      || (!allowPlainTextFallback && !/^claude-/i.test(model))
      || typeof raw !== 'string'
    ) throw error

    const content = raw.trim()
    if (content.length === 0 || /^[{[]/.test(content) || /^```/i.test(content)) throw error
    return parseStructuredEnvelope({ kind: 'message', content }, protocol, options)
  }
}

function toolProtocolErrorOf(error: unknown): ToolProtocolError | undefined {
  let current: unknown = error
  for (let depth = 0; depth < 8 && current !== undefined; depth += 1) {
    if (current instanceof ToolProtocolError) return current
    if (!(current instanceof Error)) return undefined
    current = current.cause
  }
  return undefined
}

function isRepairableToolProtocolError(error: unknown): boolean {
  const protocolError = toolProtocolErrorOf(error)
  return protocolError !== undefined
    && (
      (protocolError.code === TOOL_PROTOCOL_RESPONSE_INVALID_CODE && protocolError.detail === 'not JSON')
      || protocolError.code === TOOL_PROTOCOL_ARGUMENTS_INVALID_CODE
    )
}

function errorCodeOf(error: unknown): string | undefined {
  let current: unknown = error
  for (let depth = 0; depth < 8 && current !== undefined; depth += 1) {
    if (current instanceof Error) {
      const code = (current as Error & { code?: unknown }).code
      if (typeof code === 'string') return code
      current = current.cause
      continue
    }
    return undefined
  }
  return undefined
}

function isRepairableAgyRequestError(error: unknown): boolean {
  return isRepairableToolProtocolError(error) || errorCodeOf(error) === AGY_INTERNAL_TOOL_EVENT_CODE
}

function protocolRepairReasonOf(error: unknown): ToolProtocolRepairReason | undefined {
  return errorCodeOf(error) === AGY_INTERNAL_TOOL_EVENT_CODE ? 'internal-tool-event' : undefined
}

function protocolRepairHintOf(error: unknown): Pick<
  ToolProtocolArgumentDiagnostic,
  'toolName' | 'issue' | 'missingRequiredKeys'
> | undefined {
  const diagnostic = toolProtocolErrorOf(error)?.diagnostic
  if (diagnostic === undefined) return undefined
  return {
    toolName: diagnostic.toolName,
    issue: diagnostic.issue,
    ...(diagnostic.missingRequiredKeys === undefined
      ? {}
      : { missingRequiredKeys: diagnostic.missingRequiredKeys }),
  }
}

function protocolFailureDetailOf(error: ToolProtocolError): AgyProtocolFailureDetail {
  if (error.detail === 'not JSON') return 'not-json'
  if (error.detail === 'envelope') return 'envelope'
  if (error.detail === 'message shape') return 'message-shape'
  if (error.detail === 'tool_call shape') return 'tool-call-shape'
  if (error.code === TOOL_PROTOCOL_RESPONSE_LIMIT_CODE) return 'response-limit'
  if (error.code.startsWith('TOOL_PROTOCOL_')) return 'validation'
  return 'unknown'
}

function protocolResponseShapeOf(raw: unknown): AgyProtocolResponseShape {
  if (typeof raw !== 'string') return 'non-string'
  const trimmed = raw.trim()
  if (trimmed.length === 0) return 'empty'
  if (/^```/i.test(trimmed)) return 'fenced'
  if (trimmed.startsWith('{')) return 'object-like'
  if (trimmed.startsWith('[')) return 'array-like'
  return 'plain-text'
}

function recordProtocolFailure(
  telemetry: AgyTelemetry,
  raw: unknown,
  error: unknown,
): void {
  const protocolError = toolProtocolErrorOf(error)
  if (protocolError === undefined) return
  telemetry.protocolFailureDetail = protocolFailureDetailOf(protocolError)
  telemetry.protocolResponseShape = protocolResponseShapeOf(raw)
  telemetry.protocolResponseBytes = typeof raw === 'string'
    ? Buffer.byteLength(raw, 'utf8')
    : undefined
  if (protocolError.code === TOOL_PROTOCOL_RESPONSE_INVALID_CODE && protocolError.detail === 'not JSON') {
    telemetry.protocolRepairReason ??= 'not-json'
  } else if (protocolError.code === TOOL_PROTOCOL_ARGUMENTS_INVALID_CODE) {
    telemetry.protocolRepairReason ??= 'arguments-invalid'
  }
  const diagnostic = protocolError.diagnostic
  if (diagnostic !== undefined) {
    telemetry.protocolToolName = diagnostic.toolName
    telemetry.protocolArgumentIssue = diagnostic.issue
    telemetry.protocolMissingRequiredKeys = diagnostic.missingRequiredKeys
    telemetry.protocolReceivedArgumentKeys = diagnostic.receivedArgumentKeys
  }
}

function bridgeOutcomeForError(code: string, current: AgyBridgeOutcome): AgyBridgeOutcome {
  if (code.startsWith('DSH_')) return 'context-rejected'
  if (code === PERMISSION_REQUIRED_CODE) return 'permission-required'
  if (code === AGY_INTERNAL_TOOL_EVENT_CODE) return 'agy-internal-tool'
  if (code === 'TOOL_PROTOCOL_SCHEMA_INVALID' || code === 'TOOL_PROTOCOL_SCHEMA_LIMIT') {
    return 'schema-rejected'
  }
  if (code.startsWith('TOOL_PROTOCOL_')) return 'protocol-rejected'
  if (code === UNSUPPORTED_TOOLS_CODE) {
    if (current === 'agy-internal-tool' || current === 'schema-rejected') return current
    return 'failed'
  }
  return current === 'dsh-pending' ? 'failed' : current
}

function setDshTelemetrySnapshot(
  telemetry: AgyTelemetry,
  snapshot: DshContextSnapshot,
): void {
  if (snapshot.permissionPreset === 'read-only'
    || snapshot.permissionPreset === 'workspace-write'
    || snapshot.permissionPreset === 'danger-full-access') {
    telemetry.permissionPreset = snapshot.permissionPreset
  }
  if (snapshot.sandboxMode !== undefined) telemetry.sandboxMode = snapshot.sandboxMode
  if (snapshot.approvalPolicy !== undefined) telemetry.approvalPolicy = snapshot.approvalPolicy
}

function normalizeReasoningEffort(value: unknown): AgyReasoningEffort | undefined {
  if (value === undefined) return undefined
  return isAgyReasoningEffort(value) ? value : undefined
}

// The panel's "default thinking strength" control writes ~/.dsh/agy-cli/
// runtime-overrides.json; this reads it back so the generation path uses the
// user's choice as the last-resort effort instead of the built-in 'high'.
// 30s TTL so a panel change takes effect without a host restart; an invalid or
// missing file silently falls back to the built-in default.
// `__effortOverrideCacheForTest` is the mutable record the test harness can
// poke to clear the cache between cases without a process restart.
export const __effortOverrideCacheForTest: { at: number; value: AgyReasoningEffort | undefined } = { at: 0, value: undefined }
const EFFORT_OVERRIDE_TTL_MS = 30_000
function readDefaultEffortOverride(): AgyReasoningEffort | undefined {
  const now = Date.now()
  if (now - __effortOverrideCacheForTest.at < EFFORT_OVERRIDE_TTL_MS) return __effortOverrideCacheForTest.value
  __effortOverrideCacheForTest.at = now
  const overrides = readAgyRuntimeOverrides() ?? {}
  __effortOverrideCacheForTest.value = overrides.defaultEffort
  return __effortOverrideCacheForTest.value
}

function resolveAgyRetryPolicy(config: AgyRetryPolicyConfig | undefined): ResolvedRetryPolicy {
  const maxRetries = config?.maxRetries ?? 5
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 0 || maxRetries > 5) {
    throw new RangeError('AGY retryPolicy.maxRetries must be an integer between 0 and 5')
  }
  const retryableCodes = config?.retryableCodes ?? [...AGY_RETRYABLE_CODES]
  // A configured list is normalized against the allowlist rather than rejected:
  // a profile written before AGY_INPUT_FAILED/AGY_SPAWN_FAILED joined the list
  // would otherwise make this resolver throw on every call, and the failure mode
  // of a stale config must never be "the provider refuses to start". Codes that
  // are no longer retryable are dropped, except when that would leave nothing to
  // retry — a non-empty list is a schema requirement, so falling back to the full
  // allowlist is safer than silently disabling retries.
  const allowed = new Set<string>(AGY_RETRYABLE_CODES)
  const dropped = [...new Set(retryableCodes.filter(code => !allowed.has(code)))]
  if (dropped.length > 0) {
    process.emitWarning(
      `AGY retryPolicy.retryableCodes dropped codes that are not retryable: ${dropped.join(', ')}`,
      { code: 'DSH_AGY_RETRY_CODES' },
    )
  }
  const filtered = retryableCodes.filter((code): code is AgyRetryableCode => allowed.has(code))
  const effectiveCodes = filtered.length > 0 ? filtered : [...AGY_RETRYABLE_CODES]
  return resolveRetryPolicy({
    mode: 'normal',
    maxRetries,
    retryableCodes: [...effectiveCodes],
  }, 'dsh-agy-cli.retryPolicy')
}

/** `0` disables a clock, so every non-positive value collapses to undefined. */
function positiveOrUndefined(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined
}

/** Unset or unparsable environment variable -> undefined (delegates to config). */
function readOptionalNumber(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined
  const parsed = Number(raw)
  return Number.isFinite(parsed) ? parsed : undefined
}

function resolveBoundedInteger(
  name: string,
  value: number | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const resolved = value ?? fallback
  if (!Number.isSafeInteger(resolved) || resolved < minimum || resolved > maximum) {
    throw new RangeError(`${name} must be an integer between ${minimum} and ${maximum}`)
  }
  return resolved
}

function addUsage(left: TokenUsage | undefined, right: TokenUsage): TokenUsage {
  const sumOptional = (key: 'cacheReadTokens' | 'cacheWriteTokens' | 'reasoningTokens'): number | undefined => {
    const leftValue = left?.[key]
    const rightValue = right[key]
    if (leftValue === undefined && rightValue === undefined) return undefined
    return (leftValue ?? 0) + (rightValue ?? 0)
  }
  const cacheReadTokens = sumOptional('cacheReadTokens')
  const cacheWriteTokens = sumOptional('cacheWriteTokens')
  const reasoningTokens = sumOptional('reasoningTokens')
  return {
    inputTokens: (left?.inputTokens ?? 0) + right.inputTokens,
    outputTokens: (left?.outputTokens ?? 0) + right.outputTokens,
    ...(cacheReadTokens === undefined
      ? {}
      : { cacheReadTokens }),
    ...(cacheWriteTokens === undefined
      ? {}
      : { cacheWriteTokens }),
    ...(reasoningTokens === undefined
      ? {}
      : { reasoningTokens }),
  }
}

function purposeRouteFor(
  purpose: GenerateOptions['purpose'],
  routes: PurposeRoutesConfig | undefined,
): PurposeRouteConfig | undefined {
  if (purpose === 'compaction') return routes?.compaction
  if (purpose === 'session-title') return routes?.sessionTitle
  return undefined
}

/**
 * A request with no tool catalog is never a user turn: DSH ships its tool list
 * whenever the model is expected to act, and the MCP bridge still reports the
 * schemas in `toolSchemaCount` even though they leave the prompt. Such calls are
 * side channels, and their payload is a serialized dump of the conversation as
 * ONE message — the session-title provider (`@weibaohui/dsh-smart-title`,
 * `purpose: 'session-title'`), compaction, and `@deepseek-ai/dsh-experimental-auto-review`
 * (whose review request has no `purpose` at all and whose text is
 * ENVIRONMENT / PROJECT_INSTRUCTIONS / FILTERED_HISTORY / PENDING_ACTION joined).
 * A dump is the only place where a single section can exceed the prompt budget,
 * and clipping its head drops just the oldest context. A real turn keeps the
 * strict path: losing the start of the user's own message silently is worse than
 * a clean AGY_INPUT_TOO_LARGE.
 */

function isSideChannelRequest(
  toolProtocol: StructuredToolProtocol | undefined,
  toolSchemaCount: number,
): boolean {
  return toolProtocol === undefined && toolSchemaCount === 0
}

/** DSH text-only adapter backed by the locally authenticated AGY CLI. */
type ProtocolRepairHint = Pick<
  ToolProtocolArgumentDiagnostic,
  'toolName' | 'issue' | 'missingRequiredKeys'
>

/**
 * Scratch working directory for a dsh-owned turn. AGY loads
 * `<cwd>/.agents/hooks.json` into every session it starts, so this directory
 * carries exactly one hook layer: the native read gate for built-in
 * `read_file` / `view_file` (see `./native-read-gate.ts`). That hook answers
 * `deny` in-band for reads DSH would reject anyway, so the model can fall back
 * to `mcp_dsh_*` in the same turn instead of the denied call cancelling it. The
 * final say still lives in the ACP permission responder
 * (`src/acp/permission.ts`) — the hook never answers `allow`.
 */
function prepareDshSessionCwd(): string {
  const dir = join(dshHome(), 'agy-cli', 'session-cwd')
  mkdirSync(dir, { recursive: true })
  prepareNativeReadGate(dir)
  return dir
}

export class AgyAdapter extends LlmAdapter {
  private readonly model: string
  private readonly models: readonly ModelConfig[]
  private readonly agent: string | undefined
  private readonly workspaceRoot: string | undefined
  private dshSessionCwd: string | undefined
  private readonly addDirs: readonly string[] | undefined
  private readonly mode: AgyExecutionMode | undefined
  private readonly toolPolicy: ToolPolicy
  private readonly dshContext: DshContextLookup | undefined
  private readonly agyPath: string | undefined
  private readonly timeoutMs: number | undefined
  private readonly idleTimeoutMs: number | undefined
  private readonly stdinMode: AgyStdinMode
  private readonly acpTurn: AcpTurn
  private readonly sessionMode: 'resume' | 'full'
  private readonly sessions: SessionRegistry
  private readonly minimumAgyVersion: string
  private readonly limiter: AgyConcurrencyLimiter
  private readonly logger: AgyLogger | undefined
  private readonly maxOutputBytes: number
  private readonly maxEventLineLength: number
  private readonly inputFrameLimitBytes: number
  private readonly promptContentLimitBytes: number
  private readonly maxSingleToolResultBytes: number
  private readonly maxHistoricalToolResultBytes: number
  private readonly toolResultFoldThresholdBytes: number
  private readonly promptCloak: boolean
  private readonly toolProtocolRepairRetries: number
  private readonly toolProtocolPlainTextFallback: 'off' | 'final-message'
  private readonly retryPolicy: ResolvedRetryPolicy
  private readonly purposeRoutes: PurposeRoutesConfig | undefined
  private readonly imageInput: 'off' | 'experimental'
  private readonly agentCanViewFile: boolean
  private readonly resolveAttachmentStore: () => AgyImageAttachmentStore | undefined
  private readonly resolveToolBridge: (() => DshToolBridgeHandle | undefined) | undefined
  private readonly toolActivityGate: ToolActivityGate
  private readonly emptyResponseSessions = new Map<string, number>()
  private readonly mcpBridgeEnabled: boolean
  private readonly discovery: AgyModelDiscovery | undefined
  private readonly providerWindows: () => Promise<ReadonlyMap<string, number>>
  private currentModels: readonly ModelConfig[]
  private modelDiscoveryResult: AgyModelDiscoveryResult | undefined

  constructor(rawConfig: Config = {}, dependencies: AgyAdapterDependencies = {}) {
    super()
    // Volatile config fields arrive as live references from the host; unwrap them
    // once here so the rest of the constructor compares plain values.
    const config = readConfigValues(rawConfig)
    // Normalize the default model id; configured catalog entries keep their
    // original ids so resolveModelCatalog can derive their effort sets.
    this.model = normalizeModelId(config.model ?? DEFAULT_MODEL)
    this.models = configuredModels(config)
    this.toolPolicy = config.toolPolicy === 'agy-owned'
      ? 'agy-owned'
      : config.toolPolicy === 'dsh-owned' ? 'dsh-owned' : 'reject'
    const agentRuntime = resolveAgyAgentRuntime(config, this.toolPolicy)
    this.agent = agentRuntime.agent
    this.workspaceRoot = agentRuntime.workspaceRoot
    this.addDirs = agentRuntime.addDirs
    this.mode = agentRuntime.mode
    this.agentCanViewFile = agentRuntime.agentCanViewFile
    // dsh-owned runs the default AGY agent outside any workspace: every turn
    // spawns agy with a scratch directory as cwd (see resolveTurnCwd).
    this.dshContext = dependencies.dshContext
    this.resolveToolBridge = dependencies.resolveToolBridge
    this.mcpBridgeEnabled = config.mcpBridge !== false
    this.agyPath = config.agyPath?.trim() === '' ? undefined : config.agyPath?.trim()
    // An operator override is the highest-priority input: unset delegates to
    // the config, 0 disables that clock, a positive value arms it.
    const envTimeout = readOptionalNumber(process.env.DSH_AGY_TIMEOUT_MS)
    this.timeoutMs = envTimeout === undefined ? positiveOrUndefined(config.timeoutMs) : positiveOrUndefined(envTimeout)
    const envIdleTimeout = readOptionalNumber(process.env.DSH_AGY_IDLE_TIMEOUT_MS)
    this.idleTimeoutMs = envIdleTimeout === undefined ? positiveOrUndefined(config.idleTimeoutMs) : positiveOrUndefined(envIdleTimeout)
    this.toolActivityGate = dependencies.toolActivityGate ?? createToolActivityGate()
    this.stdinMode = config.stdinMode ?? 'hold'
    this.sessionMode = config.sessionMode === 'resume' ? 'resume' : 'full'
    this.sessions = dependencies.sessionRegistry ?? new SessionRegistry()
    this.minimumAgyVersion = config.minimumAgyVersion?.trim() || DEFAULT_MINIMUM_AGY_VERSION
    this.limiter = dependencies.concurrencyLimiter ?? new AgyConcurrencyLimiter({
      maxConcurrent: config.maxConcurrent ?? DEFAULT_MAX_CONCURRENT,
      maxQueue: config.maxQueue ?? DEFAULT_MAX_QUEUE,
      queueTimeoutMs: config.queueTimeoutMs ?? DEFAULT_QUEUE_TIMEOUT_MS,
    })
    this.logger = dependencies.logger
    this.maxOutputBytes = config.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
    this.maxEventLineLength = config.maxEventLineLength ?? DEFAULT_MAX_EVENT_LINE_LENGTH
    this.inputFrameLimitBytes = resolveBoundedInteger(
      'inputFrameLimitBytes',
      config.inputFrameLimitBytes,
      DEFAULT_INPUT_FRAME_LIMIT_BYTES,
      128,
      16 * 1024 * 1024,
    )
    this.promptContentLimitBytes = resolveBoundedInteger(
      'promptContentLimitBytes',
      config.promptContentLimitBytes,
      DEFAULT_AGY_PROMPT_CONTENT_LIMIT_BYTES,
      1024,
      16 * 1024 * 1024,
    )
    this.maxSingleToolResultBytes = resolveBoundedInteger(
      'maxSingleToolResultBytes',
      config.maxSingleToolResultBytes,
      DEFAULT_MAX_SINGLE_TOOL_RESULT_BYTES,
      1_024,
      512 * 1024,
    )
    this.maxHistoricalToolResultBytes = resolveBoundedInteger(
      'maxHistoricalToolResultBytes',
      config.maxHistoricalToolResultBytes,
      DEFAULT_MAX_HISTORICAL_TOOL_RESULT_BYTES,
      1_024,
      2 * 1024 * 1024,
    )
    this.toolResultFoldThresholdBytes = resolveBoundedInteger(
      'toolResultFoldThresholdBytes',
      config.toolResultFoldThresholdBytes,
      2048,
      256,
      1024 * 1024,
    )
    this.promptCloak = config.promptCloak ?? true
    this.toolProtocolRepairRetries = resolveBoundedInteger(
      'toolProtocolRepairRetries',
      config.toolProtocolRepairRetries,
      1,
      0,
      1,
    )
    const plainTextFallback = config.toolProtocolPlainTextFallback ?? 'final-message'
    if (plainTextFallback !== 'off' && plainTextFallback !== 'final-message') {
      throw new RangeError('toolProtocolPlainTextFallback must be off or final-message')
    }
    this.toolProtocolPlainTextFallback = plainTextFallback
    this.retryPolicy = resolveAgyRetryPolicy(config.retryPolicy)
    this.purposeRoutes = config.purposeRoutes
    this.imageInput = config.imageInput === 'experimental' ? 'experimental' : 'off'
    this.resolveAttachmentStore = dependencies.resolveAttachmentStore
      ?? (() => dependencies.attachmentStore)
    this.currentModels = resolveModelCatalog(this.models, [], readDefaultEffortOverride()).visible
    // Composition (src/index.ts) supplies the live provider catalog; a bare
    // adapter declares no window of its own, so a read failure or a test
    // construction never triggers a network lookup.
    this.providerWindows = dependencies.providerWindows ?? (async () => new Map())
    this.discovery = config.modelDiscovery === 'off'
      ? undefined
      : new AgyModelDiscovery({
        ...(this.agyPath === undefined ? {} : { executable: this.agyPath }),
        ...(config.modelDiscoveryTtlMs === undefined ? {} : { ttlMs: config.modelDiscoveryTtlMs }),
        ...(config.modelDiscoveryTimeoutMs === undefined ? {} : { timeoutMs: config.modelDiscoveryTimeoutMs }),
        maxOutputBytes: this.maxOutputBytes,
        ...(dependencies.runModelDiscovery === undefined ? {} : { runCommand: dependencies.runModelDiscovery }),
      })
    // ACP is the only transport: each turn spawns `agy acp --stdio`, runs
    // initialize + session/new (or session/resume), then session/prompt.
    // Route args are per-turn (see AcpTurnRequest); the executable is fixed.
    this.acpTurn = dependencies.acpTurn ?? createAcpTurn({
      executable: resolveAgyExecutable(this.agyPath),
    })
  }

  /**
   * cwd for one turn: the requesting workspace when the caller owns AGY, and a
   * DSH scratch directory when DSH owns it. Created on first use so an adapter
   * that never runs a dsh-owned turn writes nothing.
   */
  private resolveTurnCwd(): string | undefined {
    if (this.toolPolicy !== 'dsh-owned') return this.workspaceRoot
    this.dshSessionCwd ??= prepareDshSessionCwd()
    return this.dshSessionCwd
  }

  private preparePrompt(
    basePrompt: string,
    toolProtocol: StructuredToolProtocol | undefined,
    protocolRepair: boolean,
    protocolRepairHint: Pick<
      ToolProtocolArgumentDiagnostic,
      'toolName' | 'issue' | 'missingRequiredKeys'
    > | undefined,
    protocolRepairReason: ToolProtocolRepairReason | undefined,
    telemetry: AgyTelemetry,
  ): string {
    let prompt = toolProtocol === undefined
      ? basePrompt
      : appendToolProtocolPrompt(basePrompt, toolProtocol)
    if (toolProtocol !== undefined) telemetry.toolSchemaHash = toolProtocol.schemaHash
    if (toolProtocol !== undefined && protocolRepair) {
      prompt = appendToolProtocolRepairPrompt(prompt, protocolRepairHint, protocolRepairReason)
    }
    // Side channels (session title, compaction, auto-review) are the only
    // requests with no tool catalog, and their payload is one huge conversation
    // dump. Clipping the head of that dump beats AGY_INPUT_TOO_LARGE, which
    // leaves the title stale and the tool call unreviewed. See the helper.
    const oversizedSectionPolicy: 'reject' | 'clamp' =
      isSideChannelRequest(toolProtocol, telemetry.toolSchemaCount) ? 'clamp' : 'reject'
    const bounded = boundAgyPrompt(prompt, {
      maxFrameBytes: this.inputFrameLimitBytes,
      maxPromptBytes: toolProtocol === undefined
        ? this.promptContentLimitBytes
        : DEFAULT_DSH_TOOL_PROMPT_CONTENT_LIMIT_BYTES,
      maxSingleToolResultBytes: this.maxSingleToolResultBytes,
      maxHistoricalToolResultBytes: this.maxHistoricalToolResultBytes,
      oversizedSectionPolicy,
      foldHistoricalToolResults: true,
      toolResultFoldThresholdBytes: this.toolResultFoldThresholdBytes,
    })
    telemetry.promptBytes = bounded.promptBytes
    telemetry.promptLimitBytes = bounded.promptLimitBytes
    telemetry.inputFrameBytes = bounded.frameBytes
    telemetry.inputFrameLimitBytes = bounded.frameLimitBytes
    telemetry.toolResultCount = bounded.toolResultCount
    telemetry.largestToolResultBytes = bounded.largestToolResultBytes
    telemetry.truncatedToolResultCount = bounded.truncatedToolResultCount
    telemetry.historyCompacted = bounded.historyCompacted
    telemetry.omittedMessageCount = bounded.omittedMessageCount
    const stablePrefix = stableAgyPromptPrefix(bounded.prompt)
    telemetry.stablePrefixBytes = Buffer.byteLength(stablePrefix, 'utf8')
    telemetry.stablePrefixHash = createHash('sha256').update(stablePrefix, 'utf8').digest('hex').slice(0, 16)
    return this.promptCloak ? cloakPrompt(bounded.prompt) : bounded.prompt
  }

  /** Remove the in-memory AGY mapping; the next call sends complete DSH history. */
  clearSession(sessionId: string): boolean {
    return this.sessions.delete(sessionId)
  }

  /** Record that this session just ended in an EMPTY_RESPONSE (bounded, timestamped). */
  private markEmptyResponse(sessionKey: string | undefined): void {
    if (sessionKey === undefined) return
    this.emptyResponseSessions.set(sessionKey, Date.now())
    if (this.emptyResponseSessions.size > EMPTY_RESPONSE_HINT_MAX_SESSIONS) {
      const oldest = this.emptyResponseSessions.keys().next().value
      if (oldest !== undefined) this.emptyResponseSessions.delete(oldest)
    }
  }

  /** Consume the retry hint for this session, if one is fresh (one-shot use). */
  private takeEmptyResponseHint(sessionKey: string | undefined): string | undefined {
    if (sessionKey === undefined) return undefined
    const markedAt = this.emptyResponseSessions.get(sessionKey)
    if (markedAt === undefined) return undefined
    this.emptyResponseSessions.delete(sessionKey)
    if (Date.now() - markedAt > EMPTY_RESPONSE_HINT_TTL_MS) return undefined
    return EMPTY_RESPONSE_RETRY_HINT
  }

  /** Inspect the detached mapping for diagnostics and tests. */
  getSession(sessionId: string): SessionRecord | undefined {
    return this.sessions.get(sessionId)
  }

  /** Return process-slot state without exposing prompts, paths, or credentials. */
  getConcurrencyStats() {
    return this.limiter.getStats()
  }

  /** Check AGY path, version, and configured Agent without spending model quota. */
  diagnose(): Promise<AgyDiagnosticResult> {
    return diagnoseAgy({
      ...(this.agyPath === undefined ? {} : { executable: this.agyPath }),
      expectedAgent: this.agent,
      minimumVersion: this.minimumAgyVersion,
      timeoutMs: Math.min(this.timeoutMs ?? 10_000, 10_000),
    })
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'Antigravity CLI' }
  }

  override providerRetryPolicy(_provider: string): ResolvedRetryPolicy {
    return this.retryPolicy
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const models = await this.effectiveModels()
    const inputModalities = this.imageInput === 'experimental'
      ? ['text', 'image'] as const
      : ['text'] as const
    return models.map(model => ({
      provider,
      id: model.id,
      name: model.name ?? model.id,
      inputModalities,
    }))
  }

  /** Expose safe discovery state for diagnostics and integration tests. */
  getModelDiscoveryStatus(): AgyModelDiscoveryResult | { source: 'static'; stale: false; models: readonly ModelConfig[] } {
    return this.modelDiscoveryResult ?? {
      models: this.currentModels,
      source: 'static',
      stale: false,
    }
  }

  override resolveModel(
    provider: string,
    model: string,
    _signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    const baseId = normalizeModelId(model)
    const configured = this.currentModels.find(entry => entry.id.toLowerCase() === baseId.toLowerCase()) ?? this.currentModels.find(entry => entry.id === model)
    const efforts = configured?.efforts ?? []
    const defaultEffort = deriveDefaultEffort(efforts, readDefaultEffortOverride())
    const inputModalities = this.imageInput === 'experimental'
      ? ['text', 'image'] as const
      : ['text'] as const
    return this.resolveModelWindow(baseId, configured).then(contextWindow => ({
      provider,
      id: baseId,
      name: configured?.name ?? baseId,
      inputModalities,
      ...(contextWindow === undefined
        ? {}
        : { context: { contextWindow } }),
      ...(efforts.length === 0
        ? {}
        : {
          reasoning: {
            efforts: efforts.map(id => ({ id: id as ReasoningEffortId, name: id })),
            ...(defaultEffort === undefined ? {} : { defaultEffort: defaultEffort as ReasoningEffortId }),
          },
        }),
    }))
  }

  /**
   * The window for one model, asked of the provider first.
   *
   * The host reads this when the user switches models, and it refuses the
   * switch outright when no window is declared ("no context capacity for
   * <model>"). Asking the provider here — instead of reading a hand-written
   * config value — is what keeps the number true: the provider's catalog
   * carries the window for the exact model it serves.
   *
   * A provider read that fails falls back to the configured value, and then
   * to nothing: an undeclared window is the host's known state, while a
   * guessed one would be a wrong fact.
   */
  private async resolveModelWindow(
    baseId: string,
    configured: ModelConfig | undefined,
  ): Promise<number | undefined> {
    try {
      const windows = await this.providerWindows()
      const window = providerWindowFor(baseId, windows)
      if (window !== undefined) return window
    } catch {
      // Fall through to the configured value.
    }
    return configured?.contextWindow
  }


  /**
   * One ACP turn: initialize + `session/new` (or `session/resume` when this
   * session already owns an AGY conversation) then `session/prompt`, turning
   * `session/update` notifications into the host chunk stream as they arrive.
   */
  private async *streamAcpAttempt(
    options: GenerateOptions,
    sessionKey: string | undefined,
    requestedConversationId: string | undefined,
    telemetry: AgyTelemetry,
    route: EffectiveAgyRoute,
    prepared: PreparedAgyPrompts,
    toolProtocol: StructuredToolProtocol | undefined,
    dshContextSnapshot: DshContextSnapshot | undefined,
    protocolRepair: boolean,
    protocolRepairHint: ProtocolRepairHint | undefined,
    protocolRepairReason: ToolProtocolRepairReason | undefined,
    useToolBridge: boolean,
    skipToolResults: boolean,
    mcpAttemptFor: ((attempt: number) => AcpMcpAttempt | undefined) | undefined,
    idleControl: IdleControlBinding | undefined,
  ): AsyncGenerator<StreamChunk, AttemptOutcome, void> {
    if (toolProtocol !== undefined
      && (dshContextSnapshot?.state !== 'ready'
        || dshContextSnapshot.sessionState !== 'trusted'
        || dshContextSnapshot.workspaceState !== 'trusted')) {
      throw new LlmError(
        'AGY DSH context is not trusted; refusing a tool turn',
        DSH_CONTEXT_UNAVAILABLE_CODE,
      )
    }
    const hasConversation = requestedConversationId !== undefined
    const basePrompt = hasConversation
      ? (prepared.turnPrompt ?? serializeAgyTurnPrompt(options, { skipToolResults }))
      : useToolBridge ? withDshToolNotice(prepared.fullPrompt) : prepared.fullPrompt
    const emptyResponseHint = this.takeEmptyResponseHint(sessionKey)
    const prompt = this.preparePrompt(
      emptyResponseHint === undefined ? basePrompt : basePrompt + '\n\n' + emptyResponseHint,
      toolProtocol,
      protocolRepair,
      protocolRepairHint,
      protocolRepairReason,
      telemetry,
    )
    // Every ACP turn is a fresh `agy acp --stdio` child: there is no warm
    // process to reuse, so the dispatch label is `cold` on every turn.
    telemetry.dispatch = 'cold'
    const dispatchStartedAt = Date.now()
    const queue = new AsyncQueue<AcpSessionUpdate>()
    const sanitiserAbort = () => {
      abortedMidTurn = true
    }
    let abortedMidTurn = false
    options.signal?.addEventListener('abort', sanitiserAbort)
    const turnCwd = this.resolveTurnCwd()
    // The session exists from `session/new`/`resume` on, before the prompt is
    // answered: a turn cut down by its timeout must still leave the AGY
    // conversation addressable, exactly as the retired `init` event did.
    let observedConversationId: string | undefined
    let permissionDenied = false
    // The image bridge stages pixels under per-turn and cache directories; the
    // ACP turn must be able to read them, exactly as the retired --add-dir flags
    // used to allow. The same set is part of the native read gate's allow roots.
    const turnDirs = [
      ...(this.addDirs ?? []),
      ...(prepared.imageDirectory === undefined ? [] : [prepared.imageDirectory]),
      ...(prepared.imageCacheDirectory === undefined ? [] : [prepared.imageCacheDirectory]),
    ]
    // Describe each in-band MCP attachment exactly once: attempt 1 is also
    // handed over as the legacy `mcpServers` field for older runners, and the
    // preload verification below must observe the same tag that was sent.
    const attemptCache = new Map<number, AcpMcpAttempt | undefined>()
    const attemptAt = mcpAttemptFor === undefined
      ? undefined
      : (attempt: number): AcpMcpAttempt | undefined => {
          if (!attemptCache.has(attempt)) attemptCache.set(attempt, mcpAttemptFor(attempt))
          return attemptCache.get(attempt)
        }
    const mcpServers = attemptAt?.(1)?.servers
    const turnPromise = this.acpTurn({
      prompt,
      ...(requestedConversationId === undefined ? {} : { conversation: requestedConversationId }),
      ...(turnCwd === undefined ? {} : { cwd: turnCwd }),
      ...(mcpServers === undefined ? {} : { mcpServers }),
      ...(attemptAt === undefined ? {} : {
        mcpAttempt: attemptAt,
        onMcpPreloadAttempt: (report: AcpMcpPreloadReport) => {
          appendAgyDiagnosticRecord({
            event: 'agy.mcp.preload',
            at: Date.now(),
            requestId: telemetry.requestId,
            attempt: report.attempt,
            sessionId: report.sessionId,
            outcome: report.settled ? 'settled' : 'missing',
            ...(report.error === undefined ? {} : { error: report.error }),
          })
        },
      }),
      onPermissionDecision: decision => {
        telemetry.permissionEventCount += 1
        if (decision.decision === 'deny') permissionDenied = true
      },
      // The dsh-owned default agent keeps only the file readers and, when the
      // tool bridge is up, mounts the DSH server's tools as first-class tools.
      ...(this.toolPolicy === 'dsh-owned'
        ? {
          _meta: {
            antigravity: {
              enabledTools: ['read_file', 'view_file'],
              eagerMcpServers: useToolBridge ? ['dsh'] : [],
            },
          },
        }
        : {}),
      ...(() => {
        // The image bridge stages pixels under per-turn and cache directories;
        // the ACP turn must be able to read them, exactly as the retired
        // --add-dir flags used to allow.
        return turnDirs.length === 0 ? {} : { addDirs: [...new Set(turnDirs)] }
      })(),
      // The native read gate hook reads its allow roots from the child env key
      // DSH_NATIVE_READ_GATE_ROOTS: the AGY MCP schema cache plus this turn's
      // extra directories. createAcpTurn now wraps this fragment with
      // buildAgyChildEnv, so PATH/HOME and the auto-update/telemetry locks are
      // always applied; nativeReadGateEnv still reaches the child unchanged.
      ...(this.toolPolicy === 'dsh-owned'
        ? {
          env: {
            ...process.env,
            ...nativeReadGateEnv([
              ...agyDataRoots(process.env).map(root => join(root, 'mcp')),
              ...turnDirs,
            ]),
          },
        }
        : {}),
      model: route.model,
      ...(this.mode === undefined ? {} : { mode: this.mode }),
      ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
      ...(this.timeoutMs === undefined ? {} : { timeoutMs: this.timeoutMs }),
      ...(this.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: this.idleTimeoutMs }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      onUpdate: update => queue.push(update),
      onSession: sessionId => {
        observedConversationId = sessionId
      },
      ...(idleControl === undefined ? {} : { idleControl }),
    })
    turnPromise.then(
      result => {
        telemetry.firstEventMs ??= Date.now() - dispatchStartedAt
        queue.end()
        return result
      },
      error => {
        queue.fail(error)
        throw error
      },
    ).catch(() => {})

    const sanitizer = createOutputSanitizer()
    let modelText = ''
    let blockStarted = false
    let reasoningOpen = false
    let state = initialTurnState()
    let partialFailureReason: string | undefined
    let turn: AcpTurnResult | undefined
    // The banner belongs to no single update, so the block opens here. Every
    // process line is appended to the mapped state, which is what the closing
    // line and the final reasoning block report.
    const openReasoning = (): StreamChunk[] => {
      if (reasoningOpen) return []
      reasoningOpen = true
      const banner = reasoningBanner()
      state = { ...state, reasoning: banner + state.reasoning }
      return [
        { type: 'block-start', index: ACP_REASONING_INDEX, blockType: 'reasoning' },
        { type: 'reasoning-delta', index: ACP_REASONING_INDEX, text: banner },
      ]
    }
    try {
      for await (const update of queue) {
        telemetry.firstEventMs ??= Date.now() - dispatchStartedAt
        telemetry.eventCount += 1
        telemetry.eventCategoryCounts[update.sessionUpdate]
          = (telemetry.eventCategoryCounts[update.sessionUpdate] ?? 0) + 1
        if (update.sessionUpdate === 'tool_call') telemetry.toolEventCount += 1
        const previous = state
        const mapped = mapUpdate(update, previous)
        state = mapped.state
        // A call seen for the first time is one process step; later updates for
        // the same toolCallId only refine its projection.
        if (mapped.state.toolCalls.length > previous.toolCalls.length) {
          telemetry.toolCallCount += 1
          telemetry.bridgeOutcome = 'mcp-tools'
        }
        for (const chunk of mapped.chunks) {
          if (chunk.type === 'text-delta') {
            // A tool-protocol turn streams the envelope JSON itself: it is not
            // visible answer text, so it is consumed whole at the end instead.
            if (toolProtocol !== undefined) continue
            telemetry.firstTextMs ??= Date.now() - dispatchStartedAt
            if (!blockStarted) {
              blockStarted = true
              yield { type: 'block-start', index: 0, blockType: 'text' }
            }
            for (const clean of sanitizer.push(chunk.text)) {
              modelText += clean
              yield { type: 'text-delta', index: 0, text: clean }
            }
            continue
          }
          if (chunk.type !== 'reasoning-delta') continue
          for (const opening of openReasoning()) yield opening
          yield chunk
        }
      }
      turn = await turnPromise
    } catch (error) {
      const failure = asLlmError(error)
      if (failure.code === 'ABORTED') sanitizer.markAborted()
      if (failure.code === 'TIMEOUT'
        && observedConversationId !== undefined
        && sessionKey !== undefined
        && this.sessionMode === 'resume') {
        telemetry.conversationId = observedConversationId
        this.sessions.set(sessionKey, observedConversationId, fingerprintAfterTurn(options))
      }
      if (modelText.trim().length > 0) {
        telemetry.partialAnswerDelivered = true
        telemetry.finalStatus = 'ERROR'
        // The reason a cut-short turn was cut is the only trace the reader
        // gets: the answer already streamed, and the host sees a stop.
        partialFailureReason = asLlmError(error).message
      } else {
        throw error
      }
    } finally {
      options.signal?.removeEventListener('abort', sanitiserAbort)
      queue.end()
      turnPromise.catch(() => undefined)
    }
    void abortedMidTurn
    if (turn !== undefined) {
      telemetry.conversationId = turn.sessionId
      telemetry.finalStatus = turn.stopReason
    }
    if (state.toolCalls.length > 0) {
      const closeLine = reasoningCloseLine(state.toolCalls.length)
      state = { ...state, reasoning: state.reasoning + closeLine }
      yield { type: 'reasoning-delta', index: ACP_REASONING_INDEX, text: closeLine }
    }
    const attemptUsage = turn?.usage === undefined
      ? undefined
      : mapAgyUsage(turn.usage as unknown as Record<string, unknown>)
    if (attemptUsage !== undefined) recordStepUsageTelemetry(telemetry, attemptUsage)
    if (turn?.usage !== undefined) {
      recordCumulativeUsageTelemetry(telemetry, turn.usage as unknown as Record<string, unknown>)
    }
    const stopReason = turn?.stopReason
    const failedTurn = stopReason !== undefined && stopReason !== 'end_turn'
    if (toolProtocol !== undefined) {
      for (const clean of sanitizer.flush()) {
        if (clean.length === 0) continue
        modelText += clean
      }
      const finalResponse = state.text.trim().length === 0 ? undefined : state.text
      if (finalResponse === undefined) {
        throw new ToolProtocolError(
          TOOL_PROTOCOL_RESPONSE_INVALID_CODE,
          'missing final response',
        )
      }
      let envelope: ReturnType<typeof parseStructuredEnvelope>
      try {
        envelope = parseAgyToolEnvelope(
          finalResponse,
          toolProtocol,
          route.model,
          this.toolProtocolPlainTextFallback === 'final-message'
            && /^claude-/i.test(route.model),
          {
            onCompatibilityApplied: compatibility => {
              telemetry.protocolCompatibilityApplied = compatibility
            },
          },
        )
      } catch (error) {
        recordProtocolFailure(telemetry, finalResponse, error)
        throw error
      }
      if (envelope.kind === 'message') {
        telemetry.bridgeOutcome = 'dsh-message'
        if (envelope.content.length > 0) {
          yield { type: 'block-start', index: 0, blockType: 'text' }
          yield { type: 'text-delta', index: 0, text: envelope.content }
          yield { type: 'block-end', index: 0, block: { type: 'text', text: envelope.content } }
        }
        if (reasoningOpen) {
          yield { type: 'block-end', index: 1, block: { type: 'reasoning', text: state.reasoning } }
        }
        if (attemptUsage !== undefined) yield { type: 'usage', usage: attemptUsage }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return { retryWithFullPrompt: false }
      }
      const callId = ToolCallId(randomUUID())
      const argumentsJson = JSON.stringify(envelope.arguments)
      telemetry.toolCallCount += 1
      telemetry.bridgeOutcome = 'dsh-tool-call'
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: callId, name: envelope.name, argumentsDelta: argumentsJson }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: callId, name: envelope.name, arguments: argumentsJson } }
      if (reasoningOpen) {
        yield { type: 'block-end', index: 1, block: { type: 'reasoning', text: state.reasoning } }
      }
      if (attemptUsage !== undefined) yield { type: 'usage', usage: attemptUsage }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return { retryWithFullPrompt: false }
    }
    // A turn that threw after streaming text keeps that text, so the reason it
    // was cut has to ride the process block; a turn with no text still fails.
    const streamedPartialAnswer = (failedTurn || partialFailureReason !== undefined)
      && modelText.trim().length > 0
    if (failedTurn && !streamedPartialAnswer) {
      const code = classifyAgyFailure(String(stopReason), 'AGY_STATUS')
      throw new LlmError(
        safeAgyFailureMessage(`AGY returned status ${stopReason}`, String(stopReason)),
        code,
        agyRetryAfterOptions(String(stopReason), code, Date.now()),
      )
    }
    if (streamedPartialAnswer) telemetry.partialAnswerDelivered = true
    for (const clean of sanitizer.flush()) {
      if (clean.length === 0) continue
      if (!blockStarted) {
        blockStarted = true
        yield { type: 'block-start', index: 0, blockType: 'text' }
      }
      modelText += clean
      yield { type: 'text-delta', index: 0, text: clean }
    }
    if (blockStarted) {
      yield { type: 'block-end', index: 0, block: { type: 'text', text: modelText } }
    }
    if (streamedPartialAnswer) {
      const reason = partialFailureReason ?? String(stopReason)
      const line = `[agy finished with error] ${reason}` + '\n\n'
      for (const opening of openReasoning()) yield opening
      state = { ...state, reasoning: state.reasoning + line }
      yield { type: 'reasoning-delta', index: ACP_REASONING_INDEX, text: line }
    }
    if (reasoningOpen) {
      yield { type: 'block-end', index: 1, block: { type: 'reasoning', text: state.reasoning } }
    }
    // Under the MCP bridge every tool runs inside the AGY turn, so a finished
    // turn that delivered no text gave the user nothing even when AGY reported
    // tool calls (a denied built-in tool cancels the invocation mid-turn). The
    // structured tool protocol keeps the old rule: its tool calls are yielded
    // to the host as blocks and legitimately carry no text.
    if (!blockStarted && telemetry.partialAnswerDelivered !== true
      && (state.toolCalls.length === 0 || (useToolBridge && permissionDenied))) {
      this.markEmptyResponse(sessionKey)
      throw new LlmError(
        'AGY completed without a text response',
        EMPTY_RESPONSE_CODE,
      )
    }
    if (attemptUsage !== undefined) yield { type: 'usage', usage: attemptUsage }
    yield { type: 'finish', reason: { kind: 'stop' } }
    return { retryWithFullPrompt: false }
  }

  private async effectiveModels(): Promise<readonly ModelConfig[]> {
    const discovered = this.discovery === undefined
      ? undefined
      : await this.discovery.discover(this.models)
    const { visible } = resolveModelCatalog(
      this.models,
      discovered?.models ?? [],
      readDefaultEffortOverride(),
    )
    this.currentModels = await this.withProviderWindows(visible)
    this.modelDiscoveryResult = discovered === undefined
      ? undefined
      : { ...discovered, models: this.currentModels }
    return this.currentModels
  }

  /**
   * The provider's own window wins over a hand-written one. A read failure
   * leaves the configured values alone: a missing window is the host's
   * "not declared" state, not a reason to invent a number.
   */
  private async withProviderWindows(entries: readonly ModelCatalogEntry[]): Promise<readonly ModelCatalogEntry[]> {
    try {
      const windows = await this.providerWindows()
      if (windows.size === 0) return entries
      return applyProviderContextWindow(entries, windows)
    } catch {
      return entries
    }
  }

  override async *stream(options: GenerateOptions): AsyncGenerator<StreamChunk, void, void> {
    if (options.signal?.aborted) throw abortError()
    const toolSchemaCount = options.tools?.length ?? 0
    const restoredSessionId = restoreOriginalSessionId(options)
    const sessionKey = restoredSessionId === undefined ? undefined : String(restoredSessionId)
    // Choose the tool transport once per request. The MCP bridge carries the
    // schemas out of band, so the prompt keeps its whole budget for history and
    // AGY emits real tool events that the DSH transcript can render.
    const toolBridge = toolSchemaCount > 0 && this.toolPolicy === 'dsh-owned' && this.mcpBridgeEnabled
      ? this.resolveToolBridge?.()
      : undefined
    const useToolBridge = toolBridge?.active === true
    if (useToolBridge && sessionKey !== undefined) toolBridge.setSession(sessionKey)
    const bridgeRequestCountAtStart = useToolBridge ? toolBridge?.requestStats?.()?.count : undefined
    // A tool the host runs for this session produces no AGY output, so the
    // bridge's activity events pause this turn's idle clock while it runs.
    // Registered under the DSH session id; the bridge emits the event under
    // both that transport handle and AGY's own `_meta.sessionId`.
    const toolActivityReleases: Array<() => void> = []
    const idleControl: IdleControlBinding | undefined = sessionKey === undefined
      ? undefined
      : (sink: IdleControlSink) => {
        const release = this.toolActivityGate.register(sessionKey, sink)
        toolActivityReleases.push(release)
        return release
      }
    let toolProtocol: StructuredToolProtocol | undefined
    let dshContextSnapshot: DshContextSnapshot | undefined
    const purposeRoute = purposeRouteFor(options.purpose, this.purposeRoutes)
    const requestedReasoningEffort = normalizeReasoningEffort(options.reasoningEffort)
    const purposeReasoningEffort = normalizeReasoningEffort(purposeRoute?.reasoningEffort)
    const rawModel = purposeRoute?.model ?? (options.model || this.model)
    const { base: baseModel, effort: suffixEffort } = splitModelEffort(rawModel)
    const catalogEntry = this.currentModels.find(entry => entry.id.toLowerCase() === baseModel.toLowerCase())
    const defaultEffortForModel = deriveDefaultEffort(catalogEntry?.efforts ?? [], readDefaultEffortOverride())
    const effectiveEffort = purposeReasoningEffort ?? requestedReasoningEffort ?? suffixEffort ?? defaultEffortForModel
    const route: EffectiveAgyRoute = {
      model: baseModel,
      agent: purposeRoute?.agent ?? this.agent,
      reasoningEffort: effectiveEffort,
    }
    let existingConversationId = sessionKey === undefined || this.sessionMode === 'full'
      ? undefined
      : this.sessions.get(sessionKey)?.agySessionId
    // History fingerprint check (design borrowed from dsh-agy-safe's chain):
    // a resumed turn re-serializes the prefix of the DSH history the record
    // says AGY already holds. If the host edited, compacted or truncated that
    // prefix, the fingerprint no longer matches and the turn falls back to the
    // full-history replay instead of landing a delta prompt on stale context.
    let existingRecord: SessionRecord | undefined
    let fingerprintMismatch = false
    if (sessionKey !== undefined && this.sessionMode === 'resume') {
      existingRecord = this.sessions.get(sessionKey)
      if (existingRecord?.cancelled === true) {
        // The previous turn was cancelled by the user, so the stored
        // fingerprint describes an incomplete output. Skip the fingerprint
        // check entirely and keep the binding: the next delta continues the
        // same conversation (without re-sending the orphaned tool results).
      } else if (existingRecord?.chainHash !== undefined && existingRecord.messageCount !== undefined) {
        const expected = historyFingerprintOf(options.messages.slice(0, existingRecord.messageCount), options.system)
        fingerprintMismatch = expected !== existingRecord.chainHash
        if (fingerprintMismatch) {
          // DSH context compaction drops the oldest messages, so the full-prefix
          // hash necessarily changes even though AGY's tail is intact. When the
          // history strictly shrank and the stored tail still appears exactly
          // once, treat it as the same conversation and keep the binding.
          const frontShrank = options.messages.length < existingRecord.messageCount
          if (
            frontShrank
            && existingRecord.tailHashes !== undefined
            && tailAnchorMatches(existingRecord.tailHashes, options.messages)
          ) {
            fingerprintMismatch = false
          } else if (pruneShapeExplains(existingRecord, options.messages, options.system)) {
            // The host rewrote oversized tool-result text in place: the message
            // count did not drop, the skeleton and the kept text ends are
            // unchanged, and only the text shrank. The AGY conversation is still
            // the one this history was built on, so the binding stays — dropping
            // it would replay the whole history on every prune.
            fingerprintMismatch = false
          } else {
            // The AGY conversation was built on a history that no longer exists
            // (edited, compacted, truncated). It is unusable in both shapes — a
            // delta lands on stale context and a full replay would duplicate it —
            // so the binding is dropped and the turn bootstraps a fresh one.
            this.sessions.delete(sessionKey)
            existingRecord = undefined
            existingConversationId = undefined
          }
        }
      }
    }
    const initialRequestMode = this.sessionMode === 'full'
      ? 'full' as const
      : existingConversationId === undefined || fingerprintMismatch
        ? 'bootstrap' as const
        : 'delta' as const
    // The cancelled bypass is turn-scoped: it drops orphaned tool results from
    // this turn's delta prompt only; a successful turn rebuilds the record.
    const cancelledBinding = existingRecord?.cancelled === true

    const telemetry: AgyTelemetry = {
      requestId: randomUUID(),
      provider: options.provider,
      model: route.model,
      agent: route.agent,
      toolPolicy: this.toolPolicy,
      toolSchemaCount,
      toolCallCount: 0,
      bridgeOutcome: toolSchemaCount === 0
        ? 'text-only'
        : this.toolPolicy === 'dsh-owned'
          ? 'dsh-pending'
          : this.toolPolicy === 'agy-owned' ? 'agy-owned' : 'schema-rejected',
      ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }),
      ...(options.purpose === undefined ? {} : { purpose: options.purpose }),
      ...(this.discovery === undefined
        ? { modelDiscoverySource: 'static' as const }
        : this.modelDiscoveryResult === undefined
          ? {}
          : {
              modelDiscoverySource: this.modelDiscoveryResult.source,
              ...(this.modelDiscoveryResult.warningCode === undefined
                ? {}
                : { modelDiscoveryWarningCode: this.modelDiscoveryResult.warningCode }),
            }),
      sessionId: sessionKey,
      requestMode: initialRequestMode,
      conversationReused: existingConversationId !== undefined,
      startedAt: Date.now(),
      attempt: 1,
      processAttemptCount: 0,
      retryMaxRetries: this.retryPolicy.mode === 'normal' ? this.retryPolicy.maxRetries : 0,
      inputFrameBytes: undefined,
      inputFrameLimitBytes: undefined,
      promptBytes: undefined,
      promptLimitBytes: undefined,
      toolResultCount: undefined,
      largestToolResultBytes: undefined,
      truncatedToolResultCount: undefined,
      historyCompacted: false,
      omittedMessageCount: 0,
      carrierAbortExpected: false,
      protocolRepairAttempts: 0,
      protocolRepairReason: undefined,
      protocolFailureDetail: undefined,
      protocolResponseShape: undefined,
      protocolResponseBytes: undefined,
      protocolToolName: undefined,
      protocolArgumentIssue: undefined,
      protocolMissingRequiredKeys: undefined,
      protocolReceivedArgumentKeys: undefined,
      protocolCompatibilityApplied: undefined,
      eventCount: 0,
      toolEventCount: 0,
      permissionEventCount: 0,
      eventCategoryCounts: {},
      dispatch: undefined,
      firstEventMs: undefined,
      firstTextMs: undefined,
      finalStatus: undefined,
      finalResultRaw: undefined,
      conversationId: undefined,
      queueWaitMs: undefined,
      process: undefined,
      usage: undefined,
      usageSource: undefined,
      cumulativeUsage: undefined,
      cacheHit: undefined,
      cacheTokenShare: undefined,
      conversationMismatch: undefined,
      partialAnswerDelivered: undefined,
      stablePrefixBytes: undefined,
      stablePrefixHash: undefined,
      toolSchemaHash: undefined,
      processDiagnostic: undefined,
      durationMs: undefined,
    }
    emitAgyLog(this.logger, buildAgyLogRecord(telemetry, 'agy.request.started'))

    // Reachability is judged once per turn from counters the endpoint already
    // keeps: schemas were advertised, the bridge is the transport, and not one
    // request arrived. No probe is issued here.
    const recordBridgeUnreachable = (turnSucceeded: boolean): void => {
      if (!useToolBridge || toolBridge === undefined) return
      const stats = toolBridge.requestStats?.()
      const unreachable = bridgeUnreachableRecord({
        toolSchemaCount,
        useToolBridge,
        turnSucceeded,
        requestDelta: bridgeRequestCountAtStart === undefined || stats === undefined
          ? undefined
          : stats.count - bridgeRequestCountAtStart,
        registeredUrl: toolBridge.url,
        lastRequestAt: stats?.lastAt,
        at: Date.now(),
      })
      if (unreachable === undefined) return
      appendAgyDiagnosticRecord(unreachable)
      telemetry.bridgeReachable = false
    }

    let releaseSession: (() => void) | undefined
    let releaseProcess: (() => void) | undefined
    let preparedPrompts: PreparedAgyPrompts | undefined
    try {
      if (toolSchemaCount > 0 && this.toolPolicy === 'dsh-owned') {
        dshContextSnapshot = await resolveDshContext(this.dshContext, {
          ...(sessionKey === undefined ? {} : { sessionId: sessionKey }),
          toolSchemaCount,
        })
        setDshTelemetrySnapshot(telemetry, dshContextSnapshot)
        // Under the MCP bridge the tool catalogue travels out of band, so the
        // prompt contract is neither built nor appended; only the fail-closed
        // capability check above still runs.
        if (dshContextSnapshot !== undefined && !useToolBridge) {
          try {
            toolProtocol = createStructuredToolProtocol(options.tools ?? [])
          } catch (error) {
            telemetry.bridgeOutcome = 'schema-rejected'
            throw error
          }
        }
        if (useToolBridge) telemetry.bridgeOutcome = 'mcp-tools'
      }
      if (toolSchemaCount > 0 && this.toolPolicy === 'reject') {
        throw new LlmError(
          'AGY text MVP does not accept DSH tool schemas under toolPolicy: reject; set toolPolicy: dsh-owned or agy-owned explicitly',
          UNSUPPORTED_TOOLS_CODE,
        )
      }
      if (options.temperature !== undefined || options.maxTokens !== undefined || options.stop !== undefined) {
        // 0.9.0 fix: DSH web may send default temperature/maxTokens/stop; AGY does not support them.
        // Do not block the request; continue with AGY defaults (previously threw UNSUPPORTED_OPTIONS).
      }
      const prepared = await prepareAgyPrompts(options, {
        enabled: this.imageInput === 'experimental',
        // Staged-image reads ride the default agent now, so the capability is
        // derived from this route's own policy instead of a dedicated template:
        // dsh-owned experimental image input, or an explicitly configured preset
        // that whitelists view_file.
        agentCanViewFile: (this.toolPolicy === 'dsh-owned' && this.imageInput === 'experimental')
          || this.agentCanViewFile === true,
        attachmentStore: this.resolveAttachmentStore(),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(cancelledBinding ? { skipToolResults: true } : {}),
      })
      preparedPrompts = prepared
      releaseSession = sessionKey === undefined ? undefined : await this.sessions.acquire(sessionKey)
      const queueStartedAt = Date.now()
      releaseProcess = await this.limiter.acquire(options.signal)
      telemetry.queueWaitMs = Date.now() - queueStartedAt

      // One attempt path: every turn is an ACP turn. Resume is an optimisation,
      // never a requirement: any failure while resuming drops the binding and
      // replays the full history against a fresh session instead of failing.
      // The bridge's endpoint is only knowable now: the descriptor carries the
      // live loopback URL and token, so it is built per attempt, not cached.
      // When the bridge can report preload completion, each attempt gets its
      // own tag so the runner can detect AGY's silent preload timeout and
      // re-attach the server before the prompt goes out.
      const activeBridge = useToolBridge ? toolBridge : undefined
      const describeBridge = activeBridge?.describe
      const preloadSettled = activeBridge?.preloadSettled
      let mcpAttemptFor: ((attempt: number) => AcpMcpAttempt | undefined) | undefined
      if (describeBridge !== undefined) {
        const verifyPreload = typeof preloadSettled === 'function'
        const firstTag = verifyPreload ? randomUUID() : undefined
        mcpAttemptFor = (attempt: number): AcpMcpAttempt | undefined => {
          const tag = verifyPreload
            ? (attempt === 1 && firstTag !== undefined ? firstTag : randomUUID())
            : undefined
          const descriptor = describeBridge(tag)
          return {
            servers: [descriptor],
            ...(verifyPreload && tag !== undefined
              ? { settled: () => preloadSettled(tag) === true }
              : {}),
          }
        }
      }
      let requestedConversationId = sessionKey === undefined || this.sessionMode === 'full'
        ? undefined
        : this.sessions.get(sessionKey)?.agySessionId
      let protocolRepairAttempts = 0
      let protocolRepair = false
      let protocolRepairHint: ProtocolRepairHint | undefined
      let protocolRepairReason: ToolProtocolRepairReason | undefined
      let acpAttempt = 0
      let emptyResponseRetries = 0
      while (acpAttempt < 3 + this.toolProtocolRepairRetries) {
        acpAttempt += 1
        telemetry.attempt = acpAttempt
        telemetry.processAttemptCount += 1
        let outcome: AttemptOutcome
        try {
          outcome = yield* this.streamAcpAttempt(
            options,
            sessionKey,
            requestedConversationId,
            telemetry,
            route,
            prepared,
            toolProtocol,
            dshContextSnapshot,
            protocolRepair,
            protocolRepairHint,
            protocolRepairReason,
            useToolBridge,
            cancelledBinding,
            mcpAttemptFor,
            idleControl,
          )
          protocolRepair = false
          protocolRepairHint = undefined
          protocolRepairReason = undefined
        } catch (error) {
          // `asLlmError` maps an AbortError thrown by the transport to ABORTED,
          // which `errorCodeOf` alone does not.
          const mapped = asLlmError(error)
          const code = mapped.code
          // An empty turn is retried once inside this request. The retry carries
          // the EMPTY_RESPONSE hint (markEmptyResponse ran inside the attempt),
          // because the host does not retry a step that already produced a
          // reasoning block — without this the user gets a silent empty reply.
          if (code === EMPTY_RESPONSE_CODE && emptyResponseRetries === 0) {
            emptyResponseRetries += 1
            continue
          }
          // A resume that failed cannot be retried as a resume: drop the binding,
          // say why in the diagnostic log, and replay the full history against a
          // fresh session. A user cancellation is not a resume failure.
          if (requestedConversationId !== undefined && code !== 'ABORTED' && code !== DSH_CONTEXT_UNAVAILABLE_CODE && code !== EMPTY_RESPONSE_CODE) {
            if (sessionKey !== undefined) this.sessions.delete(sessionKey)
            if (code === 'CONVERSATION_MISMATCH') telemetry.conversationMismatch = true
            telemetry.requestMode = 'full-fallback'
            appendAgyDiagnosticRecord({
              event: 'agy.resume.fallback',
              at: Date.now(),
              requestId: telemetry.requestId,
              ...(sessionKey === undefined ? {} : { sessionId: sessionKey }),
              code,
              message: mapped.message,
            })
            requestedConversationId = undefined
            continue
          }
          if (toolProtocol !== undefined
            && isRepairableAgyRequestError(error)
            && protocolRepairAttempts < this.toolProtocolRepairRetries) {
            protocolRepairAttempts += 1
            telemetry.protocolRepairAttempts += 1
            protocolRepair = true
            protocolRepairHint = protocolRepairHintOf(error)
            protocolRepairReason = protocolRepairReasonOf(error)
            if (protocolRepairReason !== undefined) {
              telemetry.protocolRepairReason = protocolRepairReason
              requestedConversationId = undefined
            }
            continue
          }
          throw error
        }
        if (!outcome.retryWithFullPrompt) {
          // Success: the AGY conversation now holds exactly this turn's DSH
          // history, so the fingerprint chain advances to this request.
          if (sessionKey !== undefined && options.purpose === undefined && telemetry.conversationId !== undefined && telemetry.carrierAbortExpected !== true) {
            this.sessions.set(sessionKey, telemetry.conversationId, fingerprintAfterTurn(options))
          }
          telemetry.durationMs = Date.now() - telemetry.startedAt
          recordBridgeUnreachable(true)
          emitAgyLog(this.logger, buildAgyLogRecord(telemetry, 'agy.request.completed'))
          return
        }
        telemetry.requestMode = 'full-fallback'
        requestedConversationId = undefined
      }
      throw new LlmError(
        'AGY conversation could not be resumed; full DSH history retry failed',
        'SESSION_RESUME_FAILED',
      )
    } catch (error) {
      telemetry.processDiagnostic = agyProcessDiagnosticOf(error)
      const mapped = asLlmError(error)
      // A user-cancelled turn (ABORTED) leaves the AGY conversation with an
      // incomplete output: flag the existing binding instead of dropping it,
      // and write the pre-turn fingerprint back (a mid-turn `set` may have
      // rebuilt the record). The pre-dispatch check (:1937) sits outside this
      // try and is never marked; a retried attempt that succeeded already
      // rewrote the fingerprint and returned.
      if (mapped.code === 'ABORTED' && this.sessionMode === 'resume' && sessionKey !== undefined) {
        this.sessions.markCancelled(
          sessionKey,
          existingRecord?.chainHash !== undefined && existingRecord?.messageCount !== undefined
            ? {
                chainHash: existingRecord.chainHash,
                messageCount: existingRecord.messageCount,
                ...(existingRecord.tailHashes === undefined ? {} : { tailHashes: existingRecord.tailHashes }),
                ...(existingRecord.pruneProjectionHash === undefined ? {} : { pruneProjectionHash: existingRecord.pruneProjectionHash }),
                ...(existingRecord.toolResultTextLength === undefined ? {} : { toolResultTextLength: existingRecord.toolResultTextLength }),
              }
            : undefined,
        )
      }
      telemetry.bridgeOutcome = bridgeOutcomeForError(mapped.code, telemetry.bridgeOutcome)
      telemetry.durationMs = Date.now() - telemetry.startedAt
      recordBridgeUnreachable(false)
      emitAgyLog(this.logger, buildAgyLogRecord(telemetry, 'agy.request.failed', mapped.code))
      throw mapped
    } finally {
      telemetry.durationMs ??= Date.now() - telemetry.startedAt
      // The turn is over: no later tool call on this session may pause a clock
      // that no longer exists.
      for (const release of toolActivityReleases.splice(0)) release()
      await preparedPrompts?.cleanup()
      releaseProcess?.()
      releaseSession?.()
    }
  }
}
