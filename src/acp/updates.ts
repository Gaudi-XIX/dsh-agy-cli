import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import type { AcpSessionUpdate } from './session.js'

/**
 * `session/update` → stream chunk, as a pure function.
 *
 * The ACP server is the one side that knows what a turn is doing; this module
 * owns the translation so the provider only collects. Six update kinds carry the
 * turn (`agent_message_chunk`, `agent_thought_chunk`, `tool_call`,
 * `tool_call_update`, `usage_update`, `session_info_update`); anything else is
 * protocol noise and yields no chunk.
 *
 * Tool calls are projected, never advertised: a bridged `dsh` call has already
 * been executed by the DSH bridge before the update reaches us
 * (`src/mcp/bridge.ts` runs the tool inside the MCP handler), so re-emitting it
 * as a `tool-call` block would make the host replay the side effect and re-ask
 * approval. `dsh-llm` has no `tool-result` block either. The projection keeps
 * the facts a host may want later (`toolCallId`, status, result text) while the
 * user-visible trail is one reasoning paragraph per call.
 */
export const ACP_TEXT_INDEX = 0
export const ACP_REASONING_INDEX = 1

/** Longest title kept in a process line; longer ones are truncated. */
const STEP_TARGET_MAX = 100
/** File paths keep more of their tail than a one-word target does. */
const STEP_PATH_MAX = 120
/** Result text carried by a completed call, clamped for the projection. */
const STEP_RESULT_MAX = 160

export type AcpToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed'

/** Which side runs the tool: `dsh` calls are executed by the DSH MCP bridge. */
export type AcpToolOwner = 'dsh' | 'agy'

export interface AcpToolCall {
  readonly toolCallId: string
  /** Human target the process line shows, e.g. `read` on `README.md`. */
  readonly title: string
  readonly owner: AcpToolOwner
  /** Arguments of the call, flattened out of the bridged wrapper. */
  readonly args: Record<string, unknown>
  /** Monotonic: a terminal status never moves, a lower rank never wins. */
  readonly status: AcpToolStatus
  /** Result text of a finished call, when the server sent any. */
  readonly result: string | undefined
  /** Update count behind this projection; 1 means the call arrived once. */
  readonly revised: number
}

export interface AcpContextUsage {
  readonly used: number
  readonly size: number | undefined
}

export interface AcpTurnState {
  readonly text: string
  readonly reasoning: string
  readonly toolCalls: readonly AcpToolCall[]
  readonly contextUsage: AcpContextUsage | undefined
  readonly sessionTitle: string | undefined
  /** Status updates dropped because a terminal status was already seen. */
  readonly regressions: number
}

export function initialTurnState(): AcpTurnState {
  return {
    text: '',
    reasoning: '',
    toolCalls: [],
    contextUsage: undefined,
    sessionTitle: undefined,
    regressions: 0,
  }
}

export interface MappedUpdate {
  readonly chunks: readonly StreamChunk[]
  readonly state: AcpTurnState
}

/** Map one update; the returned state replaces the old one. */
export function mapUpdate(update: AcpSessionUpdate, state: AcpTurnState): MappedUpdate {
  switch (update.sessionUpdate) {
    case 'agent_message_chunk': {
      const text = contentTextOf(update)
      if (text === undefined || text.length === 0) return noChunks(state)
      return {
        chunks: [{ type: 'text-delta', index: ACP_TEXT_INDEX, text }],
        state: { ...state, text: state.text + text },
      }
    }
    case 'agent_thought_chunk': {
      const text = contentTextOf(update)
      if (text === undefined || text.length === 0) return noChunks(state)
      return {
        chunks: [{ type: 'reasoning-delta', index: ACP_REASONING_INDEX, text }],
        state: { ...state, reasoning: state.reasoning + text },
      }
    }
    case 'tool_call':
    case 'tool_call_update':
      return mapToolCall(update, state)
    case 'usage_update': {
      const used = numberField(update, 'used')
      if (used === undefined) return noChunks(state)
      // Context occupancy, not turn usage: the host meters the turn itself and
      // the authoritative numbers arrive with the prompt result (mapAgyUsage).
      // A chunk here would land ahead of that final one and every consumer that
      // reads the first `usage` chunk would report the mid-turn reading.
      return noChunks({ ...state, contextUsage: { used, size: numberField(update, 'size') } })
    }
    case 'session_info_update': {
      const title = stringField(update, 'title')
      return title === undefined
        ? noChunks(state)
        : { chunks: [], state: { ...state, sessionTitle: title } }
    }
    default:
      return noChunks(state)
  }
}

/** Chunks for one whole turn, in arrival order; the provider drains this way. */
export function mapUpdates(updates: Iterable<AcpSessionUpdate>): { chunks: StreamChunk[]; state: AcpTurnState } {
  const chunks: StreamChunk[] = []
  let state = initialTurnState()
  for (const update of updates) {
    const mapped = mapUpdate(update, state)
    chunks.push(...mapped.chunks)
    state = mapped.state
  }
  return { chunks, state }
}

const STATUS_RANK: Record<AcpToolStatus, number> = {
  pending: 0,
  in_progress: 1,
  completed: 2,
  failed: 2,
}

function isTerminal(status: AcpToolStatus): boolean {
  return status === 'completed' || status === 'failed'
}

function normalizeStatus(value: string | undefined): AcpToolStatus | undefined {
  switch (value) {
    case 'pending':
    case 'in_progress':
    case 'completed':
    case 'failed':
      return value
    default:
      return undefined
  }
}

/**
 * Fold a status update into the seen one. A call that already finished keeps
 * its terminal status even when the server repeats it as running; a rank that
 * went backwards is a regression and is dropped.
 */
function mergeStatus(seen: AcpToolStatus, incoming: AcpToolStatus | undefined): { status: AcpToolStatus; regressed: boolean } {
  if (incoming === undefined || incoming === seen) return { status: seen, regressed: false }
  if (isTerminal(seen)) return { status: seen, regressed: true }
  if (STATUS_RANK[incoming] < STATUS_RANK[seen]) return { status: seen, regressed: true }
  return { status: incoming, regressed: false }
}

function mapToolCall(update: AcpSessionUpdate, state: AcpTurnState): MappedUpdate {
  const toolCallId = stringField(update, 'toolCallId')
  if (toolCallId === undefined) return noChunks(state)

  const index = state.toolCalls.findIndex(entry => entry.toolCallId === toolCallId)
  const previous = index < 0 ? undefined : state.toolCalls[index]
  const incoming = normalizeStatus(stringField(update, 'status'))
  const merged = previous === undefined
    ? { status: incoming ?? 'pending', regressed: false }
    : mergeStatus(previous.status, incoming)

  const call: AcpToolCall = {
    toolCallId,
    title: toolTargetOf(update) ?? previous?.title ?? 'tool',
    owner: toolOwnerOf(update) ?? previous?.owner ?? 'agy',
    args: Object.keys(argsOf(update)).length === 0 ? previous?.args ?? {} : argsOf(update),
    status: merged.status,
    result: toolResultOf(update) ?? previous?.result,
    revised: (previous?.revised ?? 0) + 1,
  }
  const toolCalls = index < 0
    ? [...state.toolCalls, call]
    : state.toolCalls.map((entry, at) => (at === index ? call : entry))
  // One paragraph per call, emitted when the call first appears: the host's
  // reasoning text is append-only (`BlockAssembler` appends deltas), so a
  // second line for the same id would duplicate the step in the user's trail.
  const line = previous === undefined ? toolProgressLine(call) : undefined
  const nextState: AcpTurnState = {
    ...state,
    toolCalls,
    regressions: state.regressions + (merged.regressed ? 1 : 0),
    reasoning: line === undefined ? state.reasoning : state.reasoning + line,
  }
  if (line === undefined) return { chunks: [], state: nextState }
  return { chunks: [{ type: 'reasoning-delta', index: ACP_REASONING_INDEX, text: line }], state: nextState }
}

/**
 * One bridged MCP step rendered as a progress line for the reasoning channel.
 *
 * Deliberately NOT a DSH tool-call block. The host commits the assistant
 * message, then executes every `tool-call` block it contains and starts another
 * step (`@deepseek-ai/dsh-agent-loop` — `message.content.filter(block =>
 * block.type === "tool-call")` … `executeToolCalls(...)`). The bridge has
 * already run the tool, so advertising it as a call executes it a second time,
 * re-asks for approval, and makes AGY answer the same work again — the
 * "content arrived, vanished, then arrived several times over" report. A
 * reasoning line keeps the step visible without handing the host a call to
 * replay. Commands and paths go inside backticks so browser auto-translation
 * plugins leave them alone.
 *
 * One paragraph per step, separated by a blank line: the host collapses the
 * running reasoning row to the first line of its latest paragraph and the
 * settled row to the block's first line, which is the banner.
 */
export function toolProgressLine(call: AcpToolCall): string {
  const failed = call.status === 'failed'
  const icon = failed ? '❌' : call.status === 'completed' ? '✅' : '🛠️'
  const { verb, target } = stepVerbAndTarget(call)
  const suffix = target === '' ? '' : `: \`${target}\``
  return `${icon} [${call.title}] ${verb}${suffix}\n\n`
}

/** Banner paragraph that opens the process block; the settled one-line view. */
export function reasoningBanner(): string {
  return '[agy 过程流]\n\n'
}

/** Total-step paragraph that closes the block; not the settled summary. */
export function reasoningCloseLine(stepCount: number): string {
  return `〔共 ${stepCount} 步〕\n`
}

/**
 * The step's verb and target, mirroring the retired transport's wording so a
 * reader of either log reads the same trail.
 */
function stepVerbAndTarget(call: AcpToolCall): { verb: string; target: string } {
  const failed = call.status === 'failed'
  const tool = call.title
  const args = call.args
  const pick = (...keys: string[]): string => {
    for (const key of keys) {
      const value = args[key]
      if (typeof value === 'string' && value !== '') return cleanStepTarget(value, key === 'path' || key === 'file_path' ? STEP_PATH_MAX : STEP_TARGET_MAX)
    }
    return ''
  }
  if (tool === 'pwsh' || tool === 'bash') {
    return { verb: failed ? '执行失败' : '执行', target: pick('command') }
  }
  if (tool === 'read' || tool === 'write' || tool === 'edit') {
    const base = tool === 'read' ? '读取' : tool === 'write' ? '写入' : '编辑'
    return { verb: failed ? `${base}失败` : base, target: pick('file_path', 'path') }
  }
  if (tool === 'grep') return { verb: failed ? '检索失败' : '检索', target: pick('pattern') }
  if (tool === 'glob') return { verb: failed ? '查找失败' : '查找', target: pick('pattern', 'include') }
  return {
    verb: failed ? '执行失败' : '执行',
    target: pick('description', 'toolSummary', 'toolAction', 'query', 'url', 'path', 'file_path', 'command'),
  }
}

/** First line, backticks neutralised, clamped: a step line must stay one line. */
function cleanStepTarget(value: string, maxLength = STEP_TARGET_MAX): string {
  const single = value.trim().split(/\r?\n/)[0]?.trim() ?? ''
  if (single === '') return ''
  const safe = single.replace(/`/g, "'")
  return safe.length > maxLength ? `${safe.slice(0, maxLength)}…` : safe
}

/**
 * The DSH tool a call runs, as the process line names it: the bridged
 * `call_mcp_tool` carries it in `rawInput.ToolName`, an injected
 * `mcp_<server>_<tool>` step in its own name.
 */
function toolTargetOf(update: AcpSessionUpdate): string | undefined {
  const name = toolNameOf(update)
  if (name === undefined) return stringField(update, 'kind')
  return name
}

function toolNameOf(update: AcpSessionUpdate): string | undefined {
  const raw = paramsOf(update)
  const explicit = stringField(raw, 'ToolName') ?? stringField(raw, 'toolName')
  if (explicit !== undefined) return explicit
  const title = stringField(update, 'title')
  if (title === undefined) return undefined
  const injected = /^mcp_[^_]+_(.+)$/.exec(title)
  if (injected !== null) return injected[1]
  return title
}

function toolOwnerOf(update: AcpSessionUpdate): AcpToolOwner | undefined {
  const raw = paramsOf(update)
  const server = stringField(raw, 'ServerName') ?? stringField(raw, 'serverName')
  if (server !== undefined && server.startsWith('dsh')) return 'dsh'
  const title = stringField(update, 'title')
  return title !== undefined && /^mcp_dsh_/.test(title) ? 'dsh' : undefined
}

/** The raw call parameters, as the server sent them. */
function paramsOf(update: AcpSessionUpdate): Record<string, unknown> {
  const raw = update.rawInput
  return isRecord(raw) ? raw : {}
}

/**
 * Tool arguments: the bridged wrapper nests them under `Arguments`, an injected
 * step passes them flat.
 */
function argsOf(update: AcpSessionUpdate): Record<string, unknown> {
  const raw = paramsOf(update)
  const nested = raw.Arguments ?? raw.arguments
  return isRecord(nested) ? nested : raw
}

/** Result text of a finished call: ACP sends content blocks, not a string. */
function toolResultOf(update: AcpSessionUpdate): string | undefined {
  const content = update.content
  if (!Array.isArray(content)) return undefined
  for (const block of content) {
    const text = isRecord(block) ? textOfBlock(block.content ?? block) : undefined
    if (text !== undefined && text !== '') return clampResult(text)
  }
  return undefined
}

function textOfBlock(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined
  return value.type === 'text' || value.type === undefined ? stringField(value, 'text') : undefined
}

function clampResult(text: string): string {
  const single = text.trim().split(/\r?\n/)[0]?.trim() ?? ''
  return single.length > STEP_RESULT_MAX ? `${single.slice(0, STEP_RESULT_MAX)}…` : single
}

function contentTextOf(update: AcpSessionUpdate): string | undefined {
  const content = update.content
  if (!isRecord(content)) return undefined
  if (content.type !== 'text') return undefined
  return stringField(content, 'text')
}

function noChunks(state: AcpTurnState): MappedUpdate {
  return { chunks: [], state }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringField(record: unknown, key: string): string | undefined {
  if (!isRecord(record)) return undefined
  const value = record[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function numberField(record: unknown, key: string): number | undefined {
  if (!isRecord(record)) return undefined
  const value = record[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}
