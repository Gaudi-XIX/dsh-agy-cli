import { AcpClient, AcpClientError } from './client.js'
import { AcpSession, type AcpContentBlock, type AcpSessionUpdate, type AcpPromptResult } from './session.js'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { IdleControlBinding } from '../agy/idle-gate.js'

/**
 * One ACP turn, as the provider drives it: the caller hands over the prompt and
 * receives the server's `session/update` values as they arrive. Everything the
 * provider needs about the turn after it settles is the prompt result.
 */
export interface AcpTurnRequest {
  prompt: string
  /** Session id to resume; omitted means a fresh `session/new`. */
  conversation?: string | undefined
  cwd?: string | undefined
  env?: NodeJS.ProcessEnv | undefined
  addDirs?: readonly string[] | undefined
  /** In-band MCP servers, sent on `session/new` and resent on `session/resume` so a resumed conversation reconnects the live bridge. */
  mcpServers?: readonly unknown[] | undefined
  /**
   * Optional per-attempt MCP attachment factory, superseding `mcpServers`.
   * Attempt 1 rides the initial `session/new` or `session/resume`. When its
   * `settled()` reports that the server never finished `tools/list`, AGY's
   * preload already timed out silently; the runner then re-attaches a fresh
   * descriptor via `session/resume` on the same AGY session, which makes AGY
   * retry the MCP handshake.
   */
  mcpAttempt?: (attempt: number) => AcpMcpAttempt | undefined
  /** Observes each preload verification result (diagnostics only). */
  onMcpPreloadAttempt?: (report: AcpMcpPreloadReport) => void
  /** Total attachments including the first one. Defaults to 3, clamped to 1..5. */
  maxMcpPreloadAttempts?: number
  /** AGY metadata carried on both `session/new` and `session/resume`. */
  _meta?: Record<string, unknown> | undefined
  /** Observes every ACP tool-approval decision made for this turn. */
  onPermissionDecision?: ((decision: import('./permission.js').AgyPermissionDecision) => void) | undefined
  model?: string | undefined
  mode?: string | undefined
  reasoningEffort?: string | undefined
  timeoutMs?: number | undefined
  idleTimeoutMs?: number | undefined
  signal?: AbortSignal | undefined
  onUpdate?: ((update: AcpSessionUpdate) => void) | undefined
  /** Pauses this turn's inactivity clock while a host tool runs for it. */
  idleControl?: IdleControlBinding | undefined
  /**
   * Called as soon as the session exists, before the prompt is answered: a turn
   * that dies mid-prompt (timeout, abort) still leaves its conversation
   * addressable for the next one.
   */
  onSession?: ((sessionId: string) => void) | undefined
}

export interface AcpTurnResult extends AcpPromptResult {
  sessionId: string
  /** True when the turn created a session instead of resuming one. */
  created: boolean
}

export interface AcpMcpAttempt {
  /** In-band `mcpServers` value for this attempt. */
  readonly servers: readonly unknown[]
  /**
   * True when the server finished listing tools for this attempt. Absent means
   * the caller cannot observe preload, so no retry is attempted.
   */
  readonly settled?: () => boolean
}

export interface AcpMcpPreloadReport {
  readonly attempt: number
  readonly sessionId: string
  readonly settled: boolean
  readonly error?: string
}

export type AcpTurn = (request: AcpTurnRequest) => Promise<AcpTurnResult>

export interface AcpTurnFactoryOptions {
  executable: string
  /** Overrides the default `acp --stdio` argv; the test harness points it at a fake server. */
  args?: readonly string[] | undefined
  cwd?: string | undefined
  env?: NodeJS.ProcessEnv | undefined
  onLog?: ((line: string) => void) | undefined
  platform?: NodeJS.Platform | undefined
  arch?: string | undefined
  noConsole?: boolean | undefined
}

const CANCELLED_STOP_REASONS = new Set(['cancelled', 'canceled'])

/**
 * Default turn driver: one `agy acp --stdio` child per turn, one session inside
 * it. A turn that carries a session id resumes that AGY conversation, so a DSH
 * session keeps its context without the worker pool the retired transport kept.
 */
export function createAcpTurn(factory: AcpTurnFactoryOptions): AcpTurn {
  return async function acpTurn(request: AcpTurnRequest): Promise<AcpTurnResult> {
    const cwd = request.cwd ?? factory.cwd
    const env = request.env ?? factory.env
    const client = new AcpClient({
      executable: factory.executable,
      ...(factory.args === undefined ? {} : { args: factory.args }),
      ...(cwd === undefined ? {} : { cwd }),
      ...(env === undefined ? {} : { env }),
      ...(factory.platform === undefined ? {} : { platform: factory.platform }),
      ...(factory.arch === undefined ? {} : { arch: factory.arch }),
      ...(factory.noConsole === undefined ? {} : { noConsole: factory.noConsole }),
      onLog: (record: Readonly<Record<string, unknown>>) => factory.onLog?.(JSON.stringify(record)),
    })
    const session = new AcpSession(client)
    try {
      await session.initialize()
      const cwd = request.cwd ?? factory.cwd ?? process.cwd()
      const mcpAt = (attempt: number): AcpMcpAttempt | undefined => {
        const fromFactory = request.mcpAttempt?.(attempt)
        if (fromFactory !== undefined) return fromFactory
        return attempt === 1 && request.mcpServers !== undefined
          ? { servers: request.mcpServers }
          : undefined
      }
      const created = request.conversation === undefined
      let attachment = mcpAt(1)
      const resolved = created
        ? await session.newSession({
          cwd,
          mcpServers: attachment?.servers ?? [],
          ...(request.onPermissionDecision === undefined ? {} : { onPermissionDecision: request.onPermissionDecision }),
          ...(request._meta === undefined ? {} : { _meta: request._meta }),
          ...(additionalDirectoriesOf(request).length === 0
            ? {}
            : { additionalDirectories: additionalDirectoriesOf(request) }),
        })
        : await session.resume({
          sessionId: request.conversation as string,
          cwd,
          ...(attachment?.servers === undefined ? {} : { mcpServers: attachment.servers }),
          ...(request.onPermissionDecision === undefined ? {} : { onPermissionDecision: request.onPermissionDecision }),
          ...(request._meta === undefined ? {} : { _meta: request._meta }),
        })
      request.onSession?.(resolved.sessionId)
      if (attachment?.settled !== undefined) {
        const maxAttempts = Math.max(1, Math.min(5, request.maxMcpPreloadAttempts ?? 3))
        // A timed-out preload leaves a late tools/list and its cancellation
        // notification queued on the event loop together with the response.
        // Let those already-arrived frames run first so a cancelled attempt
        // cannot look settled merely because its stale reply was read now.
        await settleTransportEvents()
        let settled = settleAttachment(attachment)
        request.onMcpPreloadAttempt?.({ attempt: 1, sessionId: resolved.sessionId, settled })
        for (let attempt = 2; !settled && attempt <= maxAttempts; attempt += 1) {
          const next = mcpAt(attempt)
          if (next?.settled === undefined) break
          try {
            // Same AGY session, fresh descriptor: AGY reconnects the MCP
            // client and repeats server/discover -> initialize -> tools/list.
            await session.resume({
              sessionId: resolved.sessionId,
              cwd,
              mcpServers: [...next.servers],
              ...(request.onPermissionDecision === undefined ? {} : { onPermissionDecision: request.onPermissionDecision }),
              ...(request._meta === undefined ? {} : { _meta: request._meta }),
            })
            await settleTransportEvents()
          } catch (error) {
            // The original session is still valid; proceed degraded rather
            // than failing the whole turn because a retry could not be sent.
            request.onMcpPreloadAttempt?.({
              attempt,
              sessionId: resolved.sessionId,
              settled: false,
              error: error instanceof Error ? error.message : String(error),
            })
            break
          }
          attachment = next
          settled = settleAttachment(next)
          request.onMcpPreloadAttempt?.({ attempt, sessionId: resolved.sessionId, settled })
        }
      }
      await applyConfig(session, request)

      const blocks: AcpContentBlock[] = [{ type: 'text', text: request.prompt }]
      const result = await session.prompt(blocks, {
        ...(request.onUpdate === undefined ? {} : { onUpdate: request.onUpdate }),
        ...(request.idleControl === undefined ? {} : { idleControl: request.idleControl }),
        ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
        ...(request.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: request.idleTimeoutMs }),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      })
      if (isCancelled(result)) {
        throw new LlmError('AGY request was cancelled', 'ABORTED')
      }
      return { ...result, sessionId: resolved.sessionId, created }
    } catch (error) {
      if (request.signal?.aborted === true) {
        throw new LlmError('AGY request was cancelled', 'ABORTED')
      }
      throw toLlmError(error, request.conversation !== undefined)
    } finally {
      session.dispose()
      await client.close().catch(() => undefined)
    }
  }
}

function additionalDirectoriesOf(request: AcpTurnRequest): string[] {
  return (request.addDirs ?? []).filter(directory => directory.length > 0)
}

function isCancelled(result: AcpPromptResult): boolean {
  return CANCELLED_STOP_REASONS.has(String(result.stopReason).toLowerCase())
}

function settleAttachment(attachment: AcpMcpAttempt): boolean {
  try {
    return attachment.settled?.() ?? true
  } catch {
    return false
  }
}

/** Give already-arrived ACP/MCP frames (notably a preload cancellation) a poll cycle to land. */
function settleTransportEvents(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 20))
}

/**
 * ACP keeps per-session knobs in `configOptions`; AGY advertises `model`,
 * `thought_level` and `mode`. A rejected option is a diagnostic, never a
 * reason to abandon the turn.
 */
async function applyConfig(session: AcpSession, request: AcpTurnRequest): Promise<void> {
  const entries: Array<[string, string]> = []
  if (request.model !== undefined && request.model.length > 0) entries.push(['model', request.model])
  if (request.reasoningEffort !== undefined) entries.push(['thought_level', request.reasoningEffort])
  if (request.mode !== undefined) entries.push(['mode', request.mode])
  for (const [optionId, value] of entries) {
    try {
      await session.setConfig(optionId, value)
    } catch {
      // Unknown option ids are the server's call; the turn continues without.
    }
  }
}

function toLlmError(error: unknown, resumed: boolean): LlmError {
  if (error instanceof LlmError) return error
  if (error instanceof AcpClientError) {
    if (error.code === 'REQUEST_TIMEOUT') return new LlmError(error.message, 'TIMEOUT', { cause: error })
    // A resume the server does not know is the conversation mismatch the
    // adapter turns into a one-time full-history retry.
    if (resumed && error.code === 'SERVER_ERROR') {
      return new LlmError(error.message, 'CONVERSATION_MISMATCH', { cause: error })
    }
    return new LlmError(error.message, 'AGY_PROCESS', { cause: error })
  }
  const message = error instanceof Error ? error.message : String(error)
  return new LlmError(message, 'AGY_PROCESS', { cause: error })
}
