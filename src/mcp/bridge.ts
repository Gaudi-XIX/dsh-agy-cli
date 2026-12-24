/**
 * The runtime half of the MCP bridge.
 *
 * The AGY side of this bridge is in-band only: `describe()` produces the
 * `mcpServers` descriptor the ACP transport hands to `session/new`. Nothing is
 * written to AGY's config files any more; a start-time cleanup removes what
 * earlier versions registered there. This module owns the live half: the
 * projected tool set, the loopback HTTP endpoint on the host's `webServer`
 * carrier, and the `tools/call` round-trip back into the DSH tool pipeline.
 *
 * One deliberate asymmetry: listing tools is dynamic (the DSH registry can
 * change between turns), while execution always goes through
 * `tools.execute()` so the host's guard chain and approval service see every
 * call. The call carries the owning session's live Agent, resolved through
 * `sessionController.resolveAgent()`, because the DSH approval service denies
 * any call that has no agent to route through.
 */
import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import {
  MCP_ATTEMPT_HEADER,
  mountMcpEndpoint,
  resolveMcpEndpointIdentity,
  type DshWebServerLike,
  type McpEndpoint,
  type McpEndpointIdentity,
} from './endpoint.js'
export type { DshWebServerLike, McpEndpoint, McpEndpointIdentity }
import { agyConfigRoot, agySettingsRoot, AGY_MCP_SERVER_NAME } from './agy-registration.js'
import {
  projectDshTools,
  hasDshToolReader,
  validateToolArguments,
  NEVER_PROJECTED_TOOLS,
  DISCOVER_TOOLS_DESCRIPTOR,
  CALL_TOOL_DESCRIPTOR,
  isBaseDshTool,
  type DshToolRegistryLike,
  type ToolProjectionResult,
} from './tool-projection.js'
import type { McpCallResult, McpTextContent, McpToolDescriptor } from './protocol.js'
import { dispatchBatchTool, isOutsideCwdAllowed, BATCH_TOOL_DESCRIPTORS } from './batch-tools.js'
import { filterToolOutput } from './output-filter.js'
import { appendAgyDiagnosticRecord, AGY_MCP_REGISTRATION_EVENT } from '../agy/log.js'
import { cleanupLegacyAgyRegistration } from './agy-legacy-cleanup.js'

/** The subset of the DSH tool registry this bridge uses. */
/**
 * One raw model call, in the shape the host's batch executor reads: `id` and
 * `name` verbatim, `arguments` as the model's JSON text (not a parsed object).
 */
export interface DshToolCallLike {
  readonly id: unknown
  readonly name: string
  readonly arguments: string
}

/**
 * Host 0.2.2+ settles a whole assistant step as one batch. Before that the
 * runtime took a single call and returned the result directly, so the bridge
 * accepts either shape at runtime — see `settledResultOf`.
 */
export interface DshToolBatchResultLike {
  readonly results: readonly {
    readonly callId: unknown
    readonly result: DshToolExecutionResultLike
  }[]
}

/**
 * The step identity the host's tool pipeline admits calls under. The host captures
 * one `ToolStep` per model step (`ToolStep.capture(tools, agent)`) and hands it to
 * `tools.execute`, where the pipeline and every publication guard read
 * `exec.toolStep`. dsh-ops' guards (`executionToolStep(exec)` then
 * `toolExecutable(tools, name, agent, step)`) deny a call whose execution carries
 * no step with `PUBLICATION_IDENTITY_MISMATCH` / `POLICY_DENIED`. This bridge
 * speaks that contract structurally: the object mirrors the exact snapshot
 * `ToolStep.capture` takes from the public `getAll(agent)` reader — the same
 * entries, keyed by name, with `declares` true only for the identical definition —
 * so an AGY-initiated call arrives with a real admission snapshot, never a
 * fabricated or preset-specific identity.
 */
export interface DshToolStepLike {
  readonly agent: unknown
  readonly declarations: readonly unknown[]
  declares(definition: { readonly name?: unknown }): boolean
}

export interface DshToolRuntimeLike extends DshToolRegistryLike {
  execute(execution: {
    readonly calls: readonly DshToolCallLike[]
    readonly agent?: unknown
    readonly toolStep?: DshToolStepLike
    readonly signal: AbortSignal
  }): Promise<DshToolBatchResultLike>
}

export interface DshToolExecutionResultLike {
  readonly isError: boolean
  readonly error?: { readonly message?: unknown } | undefined
  readonly value?: unknown
  readonly content?: readonly unknown[]
}

/** The host service that resolves a session id to its live Agent. */
export interface DshSessionControllerLike {
  resolveAgent(sessionId: unknown): Promise<unknown>
}

export interface DshMcpBridgeOptions {
  readonly webServer: DshWebServerLike
  readonly tools: DshToolRuntimeLike
  readonly sessionController?: DshSessionControllerLike | undefined
  /**
   * Late-bound `sessionController` lookup.
   *
   * The bridge starts while this plugin loads, and the Session controller is
   * mounted by a different bundle: reading the service once at start can pin
   * `undefined` for the whole host lifetime, which silently degrades every
   * scoped query to the global tool view (the file and shell tools live on the
   * agent plane). Resolving per turn removes the load-order dependency.
   */
  readonly sessionControllerLookup?: (() => DshSessionControllerLike | undefined) | undefined
  /** Direct Cordis agent registry lookup, resolving child/subagent sessions. */
  readonly agentsLookup?: (() => { get(sessionId: unknown): unknown } | undefined) | undefined
  /**
   * Late-bound lookup of the session workspace root, used to keep the local
   * batch tool `apply_edits` inside the session's working directory. Resolved
   * per call rather than snapshotted at mount, mirroring `sessionControllerLookup`.
   * `undefined` or a non-absolute result rejects the call (isError, nothing
   * written) unless DSH_AGY_ALLOW_OUTSIDE_CWD=1 turns the boundary off.
   */
  readonly workspaceRootLookup?: ((sessionHandle: string) => string | undefined) | undefined
  /** Optional allowlist of DSH tool names exposed to AGY. */
  readonly toolAllowlist?: readonly string[] | undefined
  /**
   * Adaptive base-tools mode: when true, projects only base terminal and file operations along
   * with dynamic discovery, keeping MCP schemas minimal while enabling on-demand tool mounting.
   */
  readonly adaptiveBaseOnly?: boolean | undefined
  readonly serverVersion: string
  /** First-mount MCP identity reused when this bridge is rebuilt. */
  readonly identity?: McpEndpointIdentity
  /** Overrides the AGY MCP-config root for the legacy-registration cleanup; tests pass a temporary directory. */
  readonly agyConfigRoot?: string | undefined
  /**
   * Overrides the AGY settings root for the legacy-registration cleanup.
   * `agySettingsRoot()` is the production default (the outer directory); this
   * knob only exists so a test can keep both files in one temporary directory.
   * `agyConfigRoot` above only affects `mcp_config.json` — it never decides
   * where `settings.json` lives.
   */
  readonly agySettingsRoot?: string | undefined
  readonly logger?: (message: string) => void
  /**
   * `onToolActivity`: activity signal around host tool execution: 'start' right before the host
   * runs the call, 'end' once it settles (failure included), so a caller can
   * park its inactivity clock while a tool is in flight. The event fires once
   * per session key the call can be attributed to (AGY's `_meta.sessionId` and
   * the transport handle), so a listener registered under either key sees it.
   * Only the real `tools.execute` path reports: the discover and batch branches
   * are local and take milliseconds, so they are not worth a pause window.
   */
  readonly onToolActivity?: (phase: 'start' | 'end', sessionHandle: string) => void
}

/**
 * The in-band MCP server descriptor the ACP client passes to `session/new` and
 * resends on `session/resume`.
 *
 * AGY accepts `type: 'http'` servers there and connects eagerly. The resend is
 * required, not optional: each turn is a fresh `agy acp --stdio` child and a
 * conversation does not carry its server set across the process boundary, so a
 * resume that omits the descriptor would reconnect nothing (AGY then falls back
 * to its built-in tools). `name` is the same `dsh` AGY used for the retired
 * disk entry, so a cleaned-up host sees one namespace. A test cross-checks this
 * literal against `AGY_MCP_SERVER_NAME`.
 */
export interface DshMcpServerDescriptor {
  readonly type: 'http'
  readonly name: 'dsh'
  readonly url: string
  readonly headers: readonly { readonly name: string; readonly value: string }[]
}

export function dshMcpServerDescriptor(url: string, token: string, attemptTag?: string): DshMcpServerDescriptor {
  return {
    type: 'http',
    name: 'dsh',
    url,
    headers: [
      { name: 'Authorization', value: `Bearer ${token}` },
      ...(attemptTag === undefined || attemptTag.length === 0
        ? []
        : [{ name: MCP_ATTEMPT_HEADER, value: attemptTag }]),
    ],
  }
}

export interface DshMcpBridge {
  /** The bridge is live: endpoint mounted. */
  readonly active: boolean
  /** Why the bridge is not active, when it is not. */
  readonly inactiveReason: string | undefined
  readonly endpoint: McpEndpoint | undefined
  /** First-mount route/token identity, stable across rebuilds. */
  readonly identity: McpEndpointIdentity
  /** URL AGY reaches the bridge on; undefined until the bridge is live. */
  readonly url: string | undefined
  /** Point the bridge at the DSH session owning the next AGY turn. */
  readonly setSession: (sessionId: string) => void
  /**
   * Per-turn request counters. The provider reads only this instead of holding
   * the endpoint, whose token and dispose capability it has no use for.
   */
  readonly requestStats?: () => { readonly count: number; readonly lastAt: number | undefined }
  /**
   * The in-band `mcpServers` entry for `session/new`. The ACP client owns the
   * session call, so the descriptor is passed rather than written to disk.
   * Optional so hand-written bridge fakes stay valid.
   */
  readonly describe?: (attemptTag?: string) => DshMcpServerDescriptor
  /**
   * True once this bridge has answered `tools/list` for the given attempt tag.
   * AGY reports nothing when its session-start MCP preload times out, so the
   * adapter stamps each attachment with a fresh tag and checks this ledger
   * afterwards; a late reply from an older tag never counts for the current one.
   */
  readonly preloadSettled?: (attemptTag: string) => boolean
  readonly dispose: () => Promise<void>
}

const INSTRUCTIONS = [
  'These tools are executed by the DSH host, not by this environment.',
  'Call a tool by its name; the DSH host validates arguments, applies its own',
  'permission policy, and returns the result. A result with isError=true means',
  'the host refused or failed the call — report it instead of retrying blindly.',
  'This tool list is fixed for the turn: after dsh_discover_tools mounts a tool',
  'that was not listed, do not call its own top-level function yet; call it in',
  'the same turn through dsh_call_tool with its name and arguments. Its own',
  'top-level function appears on the next turn.',
  "The built-in read_file and view_file tools can only reach AGY's own MCP",
  'schema cache and staged images; read project files with the mcp_dsh_ tools.',
].join(' ')

function textOf(block: unknown): string | undefined {
  if (typeof block !== 'object' || block === null) return undefined
  const record = block as Record<string, unknown>
  if (record.type !== 'text' || typeof record.text !== 'string') return undefined
  return record.text
}

function resultToCallResult(result: DshToolExecutionResultLike): McpCallResult {
  if (result.isError) {
    const message = typeof result.error?.message === 'string' ? result.error.message : 'tool execution failed'
    const detail = Array.isArray(result.content)
      ? result.content.map(textOf).filter((part): part is string => part !== undefined).join('\n')
      : ''
    return {
      content: [{ type: 'text', text: filterToolOutput(detail.length > 0 ? `${message}\n${detail}` : message) }],
      isError: true,
    }
  }
  const blocks: McpTextContent[] = []
  if (Array.isArray(result.content)) {
    for (const block of result.content) {
      const text = textOf(block)
      blocks.push({ type: 'text', text: filterToolOutput(text ?? JSON.stringify(block)) })
    }
  }
  if (blocks.length === 0) {
    blocks.push({ type: 'text', text: result.value === undefined ? '' : filterToolOutput(JSON.stringify(result.value)) })
  }
  return { content: blocks, isError: false }
}

/**
 * Bring the bridge up. Every failure mode resolves to `active: false` with a
 * reason instead of throwing, so the provider can fall back to the prompt
 * contract path when the carrier or the tool registry is not available.
 */
const sessionMountedTools = new Map<string, Set<string>>()

function getSessionMountedTools(sessionHandle?: string): Set<string> {
  const key = sessionHandle ?? 'default'
  let set = sessionMountedTools.get(key)
  if (set === undefined) {
    set = new Set<string>()
    sessionMountedTools.set(key, set)
  }
  return set
}

export async function startDshMcpBridge(options: DshMcpBridgeOptions): Promise<DshMcpBridge> {
  const identity = resolveMcpEndpointIdentity(options.identity)
  // Runs before the carrier checks: an entry left in AGY's own config splits the
  // tool namespace at AGY startup whether or not this process can mount an
  // endpoint. A failure is a diagnostic, never a reason to keep the bridge down.
  try {
    const cleanup = await cleanupLegacyAgyRegistration({
      ...(options.agyConfigRoot === undefined ? {} : { configRoot: options.agyConfigRoot }),
      ...(options.agySettingsRoot === undefined ? {} : { settingsRoot: options.agySettingsRoot }),
      ...(options.logger === undefined ? {} : { logger: options.logger }),
    })
    if (cleanup.removedServers.length > 0 || cleanup.removedRules.length > 0) {
      appendAgyDiagnosticRecord({
        event: AGY_MCP_REGISTRATION_EVENT,
        at: Date.now(),
        outcome: 'legacy-cleaned',
        servers: cleanup.removedServers,
        rules: cleanup.removedRules,
        backup: cleanup.backupDirectory,
      })
    }
    if (cleanup.notes.length > 0) {
      // Entries this plugin cannot attribute to itself are never touched; say so
      // instead of leaving the decision silent.
      options.logger?.(`legacy AGY registration left alone: ${cleanup.notes.join(', ')}`)
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    options.logger?.(`legacy AGY registration cleanup failed: ${message}`)
    appendAgyDiagnosticRecord({
      event: AGY_MCP_REGISTRATION_EVENT,
      at: Date.now(),
      outcome: 'legacy-cleanup-failed',
      message,
    })
  }
  const inactive = (reason: string): DshMcpBridge => {
    options.logger?.(`dsh mcp bridge inactive: ${reason}`)
    return {
      active: false,
      inactiveReason: reason,
      endpoint: undefined,
      identity,
      url: undefined,
      setSession: () => {},
      dispose: async () => {},
    }
  }
  if (options.webServer === undefined || typeof options.webServer.register !== 'function') {
    return inactive('host webServer service is unavailable')
  }
  if (!hasDshToolReader(options.tools) || typeof options.tools?.execute !== 'function') {
    return inactive('host tools service is unavailable')
  }

  let endpoint: McpEndpoint
  const preloadSettledTags = new Map<string, number>()
  const cancelledPreloadTags = new Set<string>()
  const rememberPreloadSettled = (attemptTag: string): void => {
    preloadSettledTags.delete(attemptTag)
    preloadSettledTags.set(attemptTag, Date.now())
    if (preloadSettledTags.size > 1024) {
      const oldest = preloadSettledTags.keys().next().value
      if (oldest !== undefined) preloadSettledTags.delete(oldest)
    }
  }
  const forgetPreloadAttempt = (attemptTag: string): void => {
    preloadSettledTags.delete(attemptTag)
    cancelledPreloadTags.delete(attemptTag)
    cancelledPreloadTags.add(attemptTag)
    if (cancelledPreloadTags.size > 1024) {
      const oldest = cancelledPreloadTags.values().next().value
      if (oldest !== undefined) cancelledPreloadTags.delete(oldest)
    }
  }
  try {
    // Project lazily on every `tools/list`: the bridge starts during plugin
    // load, but the file, shell, and web tools only join `ctx.tools` once the
    // agent presets and the remaining services finish mounting. Snapshotting
    // here froze a host that had 18 tools and never exposed the rest.
    if (projectDshTools(options.tools, {
      ...(options.toolAllowlist === undefined ? {} : { allowlist: options.toolAllowlist }),
    }).tools.length === 0) {
      return inactive('host tools service exposed no tools')
    }
    endpoint = mountMcpEndpoint(options.webServer, {
      identity,
      serverName: AGY_MCP_SERVER_NAME,
      serverVersion: options.serverVersion,
      instructions: INSTRUCTIONS,
      listTools: async (sessionHandle, attemptTag) => {
        const agent = await agentOf(options, sessionHandle)
        const projection = projectVisibleTools(options, agent, sessionHandle)
        const dropped = projection.excluded.filter(name => !NEVER_PROJECTED_TOOLS.has(name))
        options.logger?.(
          `dsh mcp bridge: listTools session="${sessionHandle}" agent=${agent === undefined ? 'none' : 'resolved'} tools=${projection.tools.length}${dropped.length === 0 ? '' : ` dropped=${dropped.join(',')}`}`,
        )
        if (attemptTag !== undefined && !cancelledPreloadTags.has(attemptTag)) rememberPreloadSettled(attemptTag)
        return projection.tools
      },
      onRequestCancelled: (_sessionHandle, attemptTag) => {
        if (attemptTag !== undefined) forgetPreloadAttempt(attemptTag)
      },
      callTool: (sessionHandle, name, args, sessionKeys) => executeDshTool(options, sessionHandle, name, args, sessionKeys),
      ...(options.logger === undefined ? {} : { logger: options.logger }),
    })
  } catch (error) {
    return inactive(`endpoint mount failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (endpoint.url === undefined) {
    endpoint.dispose()
    return inactive('host webServer has not reported a listening port')
  }
  const liveUrl = endpoint.url

  let disposed = false
  return {
    get active() {
      return !disposed
    },
    get inactiveReason() {
      return disposed ? 'bridge disposed' : undefined
    },
    endpoint,
    identity,
    url: liveUrl,
    setSession: handle => endpoint.setSession(handle),
    requestStats: () => endpoint.requestStats(),
    describe: attemptTag => dshMcpServerDescriptor(liveUrl, endpoint.token, attemptTag),
    preloadSettled: attemptTag => preloadSettledTags.has(attemptTag),
    dispose: async () => {
      if (disposed) return
      disposed = true
      sessionMountedTools.clear()
      endpoint.dispose()
    },
  }
}

const MCP_BRIDGE_STATE = Symbol.for('dsh-agy-cli.mcpBridgeState')

interface BridgeInputs {
  readonly webServer: DshWebServerLike
  readonly tools: DshToolRuntimeLike
  readonly serverVersion: string
  readonly toolAllowlist: readonly string[] | undefined
  readonly adaptiveBaseOnly: boolean | undefined
  readonly agyConfigRoot: string | undefined
  readonly agySettingsRoot: string | undefined
}

interface LiveBridge {
  readonly bridge: DshMcpBridge
  readonly inputs: BridgeInputs
  releaseTimer: ReturnType<typeof setTimeout> | undefined
  releasePromise: Promise<void> | undefined
  resolveRelease: (() => void) | undefined
}

interface RootBridgeState {
  readonly identities: Map<string, McpEndpointIdentity>
  readonly live: Map<string, LiveBridge>
}

function bridgeStateOf(root: object): RootBridgeState {
  const record = root as Record<symbol, RootBridgeState | undefined>
  let state = record[MCP_BRIDGE_STATE]
  if (state === undefined) {
    state = {
      identities: new Map<string, McpEndpointIdentity>(),
      live: new Map<string, LiveBridge>(),
    }
    record[MCP_BRIDGE_STATE] = state
  }
  return state
}

function bridgeInputsOf(options: DshMcpBridgeOptions): BridgeInputs {
  return {
    webServer: options.webServer,
    tools: options.tools,
    serverVersion: options.serverVersion,
    toolAllowlist: options.toolAllowlist,
    adaptiveBaseOnly: options.adaptiveBaseOnly,
    agyConfigRoot: options.agyConfigRoot,
    agySettingsRoot: options.agySettingsRoot,
  }
}

function sameToolAllowlist(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
): boolean {
  const a = left ?? []
  const b = right ?? []
  if (a.length !== b.length) return false
  return a.every((name, index) => name === b[index])
}

function sameBridgeInputs(left: BridgeInputs, right: BridgeInputs): boolean {
  return left.webServer === right.webServer
    && left.tools === right.tools
    && left.serverVersion === right.serverVersion
    && sameToolAllowlist(left.toolAllowlist, right.toolAllowlist)
    && left.adaptiveBaseOnly === right.adaptiveBaseOnly
    && left.agyConfigRoot === right.agyConfigRoot
    && left.agySettingsRoot === right.agySettingsRoot
}

function clearReleaseTimer(live: LiveBridge): void {
  if (live.releaseTimer !== undefined) {
    clearTimeout(live.releaseTimer)
    live.releaseTimer = undefined
  }
  if (live.resolveRelease !== undefined) {
    live.resolveRelease()
    live.releasePromise = undefined
    live.resolveRelease = undefined
  }
}

export function dshMcpBridgeKey(
  options: Pick<DshMcpBridgeOptions, 'agyConfigRoot' | 'agySettingsRoot'>,
): string {
  return JSON.stringify([options.agyConfigRoot ?? null, options.agySettingsRoot ?? null])
}

export function retainDshMcpBridge(root: object, key: string): void {
  const live = bridgeStateOf(root).live.get(key)
  if (live === undefined) return
  clearReleaseTimer(live)
}

export async function acquireDshMcpBridge(
  root: object,
  key: string,
  options: DshMcpBridgeOptions,
): Promise<DshMcpBridge> {
  const state = bridgeStateOf(root)
  let identity = state.identities.get(key)
  if (identity === undefined) {
    identity = resolveMcpEndpointIdentity(options.identity)
    state.identities.set(key, identity)
  }

  const inputs = bridgeInputsOf(options)
  const live = state.live.get(key)
  if (live !== undefined) {
    clearReleaseTimer(live)
    if (sameBridgeInputs(live.inputs, inputs)) return live.bridge
    state.live.delete(key)
    await live.bridge.dispose().catch(() => {})
  }

  const bridge = await startDshMcpBridge({ ...options, identity })
  state.live.set(key, {
    bridge,
    inputs,
    releaseTimer: undefined,
    releasePromise: undefined,
    resolveRelease: undefined,
  })
  return bridge
}

export function releaseDshMcpBridge(root: object, key: string): Promise<void> {
  const state = bridgeStateOf(root)
  const live = state.live.get(key)
  if (live === undefined) return Promise.resolve()
  if (live.releaseTimer !== undefined) return live.releasePromise ?? Promise.resolve()

  let resolveRelease: () => void = () => {}
  const releasePromise = new Promise<void>(resolve => {
    resolveRelease = resolve
  })
  live.releasePromise = releasePromise
  live.resolveRelease = resolveRelease
  live.releaseTimer = setTimeout(() => {
    if (state.live.get(key) !== live || live.releaseTimer === undefined) {
      resolveRelease()
      live.releasePromise = undefined
      live.resolveRelease = undefined
      return
    }
    live.releaseTimer = undefined
    state.live.delete(key)
    void live.bridge.dispose().catch(() => {}).finally(() => {
      resolveRelease()
      live.releasePromise = undefined
      live.resolveRelease = undefined
    })
  }, 0)
  return releasePromise
}

/**
 * Resolve the live Agent for the session this bridge currently serves.
 *
 * The adapter re-points the endpoint at the DSH session before every AGY turn
 * (see the `setSession` call in the provider), and that handle survives across
 * turns, so a direct lookup is enough. Getting the Agent matters twice over: the
 * approval service denies any execution with no agent to route through, and the
 * tool registry answers a *scoped* query with the agent-plane tools (file and
 * shell) that its global view does not contain.
 *
 * A failure to resolve is reported through the bridge logger instead of being
 * swallowed: "the session has no agent" and "the lookup threw" look identical
 * from the outside, and that ambiguity is what made this bug cost a restart.
 */
async function agentOf(
  options: DshMcpBridgeOptions,
  sessionHandle: string,
): Promise<unknown> {
  // The lookup reads a Cordis service that a sibling bundle mounts later;
  // cordis throws on property access while it is not mounted. Degrade to the
  // static controller instead of failing every MCP request with a 500.
  let controller: DshSessionControllerLike | undefined
  try {
    controller = options.sessionControllerLookup?.()
  } catch {
    controller = undefined
  }
  controller ??= options.sessionController
  if (controller === undefined) {
    options.logger?.('dsh mcp bridge: the host sessionController service is unavailable')
    return undefined
  }
  if (sessionHandle.length === 0) return undefined
  let resolved: unknown
  if (controller !== undefined) {
    resolved = await controller.resolveAgent(sessionHandle).catch((error: unknown) => {
      const rejection = subagentRejectionIn(error)
      options.logger?.(rejection === undefined
        ? `dsh mcp bridge: resolveAgent("${sessionHandle}") threw ${String(error)}`
        : `dsh mcp bridge: session "${sessionHandle}" is owned by subagent routing (${rejection}); attempting direct agents lookup`)
      return undefined
    })
  }
  let agent = agentIn(resolved)
  if (agent === undefined && options.agentsLookup !== undefined) {
    try {
      const direct = options.agentsLookup()?.get(sessionHandle)
      if (direct !== undefined) {
        agent = direct
        options.logger?.(`dsh mcp bridge: resolved agent for session "${sessionHandle}" via direct agents registry`)
      }
    } catch (err) {
      options.logger?.(`dsh mcp bridge: direct agents lookup threw ${String(err)}`)
    }
  }
  if (agent === undefined) {
    options.logger?.(`dsh mcp bridge: no agent resolved for session "${sessionHandle}"`)
  }
  return agent
}

/**
 * Read the host's subagent-ownership rejection out of a thrown value.
 *
 * `sessionController.resolveAgent()` answers `RemoteError('session/agent-busy')`
 * with `reason: 'use subagent delivery for this child session'` for any session
 * whose header carries `origin: 'subagent'` — the host deliberately refuses to
 * hand out an agent handle for a child session. That is a designed boundary, not
 * a bridge defect, so the log says so instead of leaving a bare
 * "no agent resolved" line that reads like a bug every time a subagent runs.
 */
function subagentRejectionIn(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const record = error as { code?: unknown; message?: unknown; details?: { reason?: unknown } | unknown }
  const details = typeof record.details === 'object' && record.details !== null
    ? (record.details as { reason?: unknown })
    : undefined
  const reason = typeof details?.reason === 'string' ? details.reason : undefined
  if (reason !== undefined && /subagent delivery/i.test(reason)) return reason
  const code = typeof record.code === 'string' ? record.code : undefined
  const message = typeof record.message === 'string' ? record.message : undefined
  if (code === 'session/agent-busy' || (message !== undefined && /subagent routing/i.test(message))) {
    return message ?? code ?? 'session/agent-busy'
  }
  return undefined
}

function agentIn(resolved: unknown): unknown {
  if (resolved === undefined || resolved === null) return undefined
  // The host's controller already unwraps: `sessionController.resolveAgent()`
  // returns the Agent itself (it throws `ApiSessionAgentResult.error` instead of
  // handing back a wrapper). Older and mocked shapes carry `{ agent }`, so accept
  // both — but never mistake a thrown-error wrapper for a live agent.
  if (typeof resolved === 'object') {
    const record = resolved as { agent?: unknown; error?: unknown }
    if ('agent' in record) return record.agent
    // A rejection wrapper is not an agent; the host normally throws instead of
    // returning one, but an older build may hand it back as a value.
    if ('error' in record) return undefined
  }
  return resolved
}

/**
 * Capture the step snapshot the host's own `ToolStep.capture(tools, agent)` takes,
 * from the public `getAll(agent)` reader the projection already relies on. Two
 * things must hold for an identity to exist: a resolved live Agent (dsh-ops'
 * guards also reject an `exec.agent`-less call) and a readable registry. When
 * either is absent there is no truthful snapshot to attach, so the call keeps
 * its previous shape rather than carrying a step that declares nothing.
 */
function captureToolStep(
  tools: DshToolRuntimeLike,
  agent: unknown,
  log?: (message: string) => void,
): DshToolStepLike | undefined {
  if (agent === undefined || typeof tools.getAll !== 'function') return undefined
  let declarations: readonly unknown[]
  try {
    declarations = tools.getAll(agent)
  } catch (error) {
    // An unreadable registry cannot yield a truthful snapshot; fail to "no
    // identity" (the pre-fix behaviour) instead of attaching an empty step.
    log?.(`dsh mcp bridge: tool registry getAll(agent) failed, running without a step identity: ${String(error)}`)
    return undefined
  }
  // Mirror `ToolStep.capture`: `new Map(declarations.map(d => [d.name, d]))`, so a
  // duplicate name keeps the last entry and `declares` compares by identity.
  const byName = new Map<string, unknown>()
  for (const definition of declarations) {
    if (typeof definition === 'object' && definition !== null) {
      const name = (definition as { name?: unknown }).name
      if (typeof name === 'string') byName.set(name, definition)
    }
  }
  return {
    agent,
    declarations,
    declares(definition) {
      return typeof definition.name === 'string' && byName.get(definition.name) === definition
    },
  }
}

async function executeDshTool(
  options: DshMcpBridgeOptions,
  sessionHandle: string,
  name: string,
  args: Record<string, unknown>,
  sessionKeys?: readonly string[],
): Promise<McpCallResult> {
  if (name === DISCOVER_TOOLS_DESCRIPTOR.name) {
    const agent = await agentOf(options, sessionHandle)
    const fullProjection = projectDshTools(options.tools, { scope: agent })
    const record = (typeof args === 'object' && args !== null && !Array.isArray(args)) ? args : {}
    const query = typeof record.query === 'string' ? record.query.trim().toLowerCase() : ''
    const requestedMount = Array.isArray(record.mount)
      ? record.mount.filter((item): item is string => typeof item === 'string')
      : []

    const mountedSet = getSessionMountedTools(sessionHandle)
    const newlyMounted: string[] = []
    for (const toolName of requestedMount) {
      if (fullProjection.tools.some(t => t.name === toolName)) {
        mountedSet.add(toolName)
        newlyMounted.push(toolName)
      }
    }

    let matched = fullProjection.tools
    if (query.length > 0) {
      matched = fullProjection.tools.filter(t =>
        t.name.toLowerCase().includes(query) || (typeof t.description === 'string' && t.description.toLowerCase().includes(query)),
      )
    }

    const payload = {
      totalAvailable: fullProjection.tools.length,
      matchingCount: matched.length,
      currentlyMounted: Array.from(mountedSet).sort(),
      newlyMounted,
      sameTurnCall: 'Call newly mounted tools in this same turn through dsh_call_tool: {"name":"<tool name>","arguments":{...}}. Do not try their own mcp_dsh_<tool> names on this turn; those top-level functions appear on the next turn.',
      tools: matched.map(t => ({
        name: t.name,
        description: t.description,
        mounted: isBaseDshTool(t.name) || mountedSet.has(t.name),
      })),
    }

    return {
      content: [{ type: 'text', text: filterToolOutput(JSON.stringify(payload, null, 2)) }],
      isError: false,
    }
  }

  if (name === CALL_TOOL_DESCRIPTOR.name) {
    const rawArguments = args.arguments
    if (rawArguments !== undefined && (typeof rawArguments !== 'object' || rawArguments === null || Array.isArray(rawArguments))) {
      return { content: [{ type: 'text', text: 'invalid arguments: "arguments" must be an object' }], isError: true }
    }
    const problems = validateToolArguments(CALL_TOOL_DESCRIPTOR.inputSchema, args)
    if (problems.length > 0) {
      return { content: [{ type: 'text', text: `invalid arguments: ${problems.join('; ')}` }], isError: true }
    }
    const targetName = typeof args.name === 'string' ? args.name.trim() : ''
    if (targetName.length === 0) {
      return { content: [{ type: 'text', text: 'invalid arguments: "name" must not be empty' }], isError: true }
    }
    if (targetName === CALL_TOOL_DESCRIPTOR.name) {
      return {
        content: [{ type: 'text', text: `invalid arguments: ${CALL_TOOL_DESCRIPTOR.name} cannot call itself` }],
        isError: true,
      }
    }
    return executeDshTool(
      options,
      sessionHandle,
      targetName,
      (rawArguments ?? {}) as Record<string, unknown>,
      sessionKeys,
    )
  }

  // Bridge-level gates first, independent of agent resolution: a tool the
  // projection layer refuses to show must never execute through this bridge.
  // Without this, a session whose agent could not be resolved (subagent
  // routing, controller not mounted) degenerates to the global view, and a
  // never-projected or allowlisted-out name would reach `tools.execute`
  // directly — bypassing the promise tool-projection.ts makes.
  if (NEVER_PROJECTED_TOOLS.has(name)) {
    return { content: [{ type: 'text', text: `unknown tool "${name}"` }], isError: true }
  }
  if (options.toolAllowlist !== undefined && options.toolAllowlist.length > 0
    && !options.toolAllowlist.includes(name)) {
    return { content: [{ type: 'text', text: `unknown tool "${name}"` }], isError: true }
  }
  const agent = await agentOf(options, sessionHandle)
  let projected = projectVisibleTools(options, agent, sessionHandle).tools
  let descriptor = projected.find(entry => entry.name === name)
  if (descriptor === undefined && options.adaptiveBaseOnly === true) {
    const full = projectDshTools(options.tools, { scope: agent }).tools
    const fullMatch = full.find(entry => entry.name === name)
    if (fullMatch !== undefined) {
      getSessionMountedTools(sessionHandle).add(name)
      projected = projectVisibleTools(options, agent, sessionHandle).tools
      descriptor = projected.find(entry => entry.name === name)
    }
  }
  if (descriptor === undefined) {
    if (agent !== undefined) {
      return {
        content: [{
          type: 'text',
          text: `unknown tool "${name}": the tool list this session was given is incomplete by design, so call dsh_discover_tools with keywords to search the host registry and mount the matching tool, then call it in this same turn through dsh_call_tool (or use its own top-level name on the next turn) before telling the user the host cannot do it.`,
        }],
        isError: true,
      }
    }
  } else {
    const problems = validateToolArguments(descriptor.inputSchema, args)
    if (problems.length > 0) {
      return { content: [{ type: 'text', text: `invalid arguments: ${problems.join('; ')}` }], isError: true }
    }
  }
  // Composite batch tools (apply_edits / read_slices) execute locally: the
  // host has no same-named implementation, so they must not fall through to
  // `tools.execute`. The name check (rather than a `projected` re-check) is
  // safe: a scoped session whose projection dropped the name already exited
  // at the `descriptor === undefined` branch above, and the global view always
  // projects the batch tools. The local executor grants no host privileges.
  if (BATCH_TOOL_DESCRIPTORS.some(batchDescriptor => batchDescriptor.name === name)) {
    // The workspace boundary belongs to the local executor, but the workspace
    // root is host state: resolve it here, per call, and fail closed when the
    // session has no usable root. The exit switch skips the lookup entirely so
    // the pre-boundary behaviour comes back unchanged.
    let workspaceRoot: string | undefined
    if (name === 'apply_edits' && !isOutsideCwdAllowed()) {
      // A request names its session twice: AGY stamps its own
      // `_meta.sessionId` while the adapter registered under the DSH session
      // id, and the host state is keyed by the DSH id. Try every key the
      // request carries before failing closed.
      const candidateKeys = [...new Set([sessionHandle, ...(sessionKeys ?? [])])].filter(key => key.length > 0)
      let resolved: string | undefined
      for (const key of candidateKeys) {
        const candidate = options.workspaceRootLookup?.(key)
        if (candidate !== undefined && candidate.trim().length > 0 && isAbsolute(candidate)) {
          resolved = candidate
          break
        }
      }
      if (resolved === undefined) {
        return {
          content: [{ type: 'text', text: 'apply_edits: the session workspace root is unknown; refusing to write. Set DSH_AGY_ALLOW_OUTSIDE_CWD=1 to disable the workspace boundary.' }],
          isError: true,
        }
      }
      workspaceRoot = resolved
    }
    try {
      const result = await dispatchBatchTool(name, args, workspaceRoot)
      return {
        content: [{ type: 'text', text: filterToolOutput(JSON.stringify(result, null, 2)) }],
        isError: false,
      }
    } catch (error) {
      return {
        content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
        isError: true,
      }
    }
  }
  const controller = new AbortController()
  const callId = randomUUID()
  // The host executes tool calls as one batch per assistant step; a bridge call
  // is a batch of exactly one. `arguments` travels as JSON text because that is
  // what the host parses, and invalid JSON must reach the tool's own diagnostics
  // instead of being swallowed here.
  // Emit under every key that can name this session, not just the resolved
  // one: AGY stamps its own `_meta.sessionId` on each request while the
  // adapter registered under the DSH session id, so a single key would make the
  // pause depend on those two being the same value.
  const activityKeys = [...new Set([sessionHandle, ...(sessionKeys ?? [])])].filter(key => key.length > 0)
  for (const key of activityKeys) options.onToolActivity?.('start', key)
  // The host executes a tool batch under the model step that admitted it; a bridge
  // call is that batch, so it must carry the step identity or dsh-ops' publication
  // guards deny it (PUBLICATION_IDENTITY_MISMATCH / POLICY_DENIED). Captured here,
  // after the agent resolves, so a call with no agent still runs without a step.
  const toolStep = captureToolStep(options.tools, agent, options.logger)
  let batch: DshToolBatchResultLike
  try {
    batch = await options.tools.execute({
      calls: [{ id: callId, name, arguments: JSON.stringify(args) }],
      ...(agent === undefined ? {} : { agent }),
      ...(toolStep === undefined ? {} : { toolStep }),
      signal: controller.signal,
    })
  } finally {
    for (const key of activityKeys) options.onToolActivity?.('end', key)
  }
  const settled = settledResultOf(batch, callId)
  if (settled === undefined) {
    return { content: [{ type: 'text', text: `tool "${name}" produced no result` }], isError: true }
  }
  return resultToCallResult(settled)
}

/**
 * Pick this call's settled result out of a host batch, tolerating the
 * single-call shape older runtimes returned. A batch normally answers with one
 * entry per call; if the ids do not line up, the only entry is this call's.
 */
function settledResultOf(
  batch: DshToolBatchResultLike | DshToolExecutionResultLike,
  callId: string,
): DshToolExecutionResultLike | undefined {
  const record = batch as { results?: unknown }
  if (!Array.isArray(record.results)) return batch as DshToolExecutionResultLike
  const entries = record.results as readonly { callId?: unknown; result?: unknown }[]
  const match = entries.find(entry => entry.callId === callId) ?? entries[0]
  if (match === undefined) return undefined
  const result = match.result
  if (typeof result !== 'object' || result === null) return undefined
  return result as DshToolExecutionResultLike
}

/**
 * The same projection `tools/list` advertises, used to pre-check a call.
 * A registry failure yields an empty list, which reads as "unknown tool" —
 * the correct fail-closed direction for a bridge that cannot see what it runs.
 */
function projectVisibleTools(
  options: DshMcpBridgeOptions,
  agent: unknown,
  sessionHandle?: string,
): ToolProjectionResult {
  const mounted = sessionHandle === undefined ? undefined : sessionMountedTools.get(sessionHandle)
  return projectDshTools(options.tools, {
    ...(options.toolAllowlist === undefined ? {} : { allowlist: options.toolAllowlist }),
    scope: agent,
    ...(options.adaptiveBaseOnly === undefined ? {} : { adaptiveBaseOnly: options.adaptiveBaseOnly }),
    ...(mounted === undefined ? {} : { mountedTools: mounted }),
  })
}

export { AGY_MCP_SERVER_NAME, agyConfigRoot, agySettingsRoot }
