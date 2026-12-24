import { AcpClient, AcpClientError } from './client.js'
import { AcpSession, type AcpContentBlock, type AcpSessionUpdate, type AcpPromptResult } from './session.js'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { IdleControlBinding } from '../agy/idle-gate.js'
import { buildAgyChildEnv } from '../agy/child-env.js'
import { MCP_PRELOAD_TIMEOUT_CODE } from '../provider/error-codes.js'

/** Default wall-clock budget for getting a verified `tools/list` before the prompt is sent. */
export const DEFAULT_MCP_PRELOAD_TIMEOUT_MS = 60_000
const MCP_PRELOAD_RETRY_INITIAL_DELAY_MS = 100
const MCP_PRELOAD_RETRY_MAX_DELAY_MS = 2_000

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
  /**
   * Wall-clock budget for getting a verified `tools/list` before the prompt is
   * sent. Defaults to 60 s; a positive `timeoutMs` caps it further. Retries
   * are paced by this deadline, not by a fixed attempt count. If the budget
   * expires or `signal` aborts, the turn fails with MCP_PRELOAD_TIMEOUT /
   * ABORTED and session/prompt is never sent.
   */
  mcpPreloadTimeoutMs?: number | undefined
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
    // Route every ACP turn through the single-source agy child env: without it
    // the child keeps the auto-updater and Clearcut telemetry live, and PATH/HOME
    // would vanish whenever a caller pins `env`. Caller values merge first so the
    // AGY_CHILD_ENV locks still win last.
    const env = buildAgyChildEnv(process.env, request.env ?? factory.env)
    const client = new AcpClient({
      executable: factory.executable,
      ...(factory.args === undefined ? {} : { args: factory.args }),
      ...(cwd === undefined ? {} : { cwd }),
      env,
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
      const preloadStartedAt = Date.now()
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
        const configuredBudget = Math.max(0, request.mcpPreloadTimeoutMs ?? DEFAULT_MCP_PRELOAD_TIMEOUT_MS)
        const wallBudget = request.timeoutMs !== undefined && request.timeoutMs > 0
          ? request.timeoutMs
          : Number.POSITIVE_INFINITY
        const budgetMs = Math.min(configuredBudget, wallBudget)
        const deadline = preloadStartedAt + budgetMs
        // A timed-out preload leaves a late tools/list and its cancellation
        // notification queued on the event loop together with the response.
        // Let those already-arrived frames run first so a cancelled attempt
        // cannot look settled merely because its stale reply was read now.
        await settleTransportEvents()
        let settled = settleAttachment(attachment)
        let attempts = 1
        let lastError: string | undefined
        let retryDelayMs = MCP_PRELOAD_RETRY_INITIAL_DELAY_MS
        request.onMcpPreloadAttempt?.({ attempt: attempts, sessionId: resolved.sessionId, settled })
        while (!settled) {
          if (signalAborted(request.signal)) {
            throw new LlmError('AGY request was cancelled', 'ABORTED')
          }
          if (Date.now() >= deadline) {
            throw preloadFailure(attempts, budgetMs, lastError)
          }
          // Space out fast failures; a real timeout already consumed seconds.
          await waitForRetry(Math.min(retryDelayMs, Math.max(0, deadline - Date.now())), request.signal)
          retryDelayMs = Math.min(MCP_PRELOAD_RETRY_MAX_DELAY_MS, retryDelayMs * 2)
          if (signalAborted(request.signal)) {
            throw new LlmError('AGY request was cancelled', 'ABORTED')
          }
          if (Date.now() >= deadline) continue
          attempts += 1
          const next = mcpAt(attempts)
          if (next?.settled === undefined) {
            throw preloadFailure(attempts - 1, budgetMs, 'the MCP attempt factory produced no verifiable attachment')
          }
          try {
            // Same AGY session, fresh descriptor: AGY reconnects the MCP
            // client and repeats server/discover -> initialize -> tools/list.
            await raceAbort(session.resume({
              sessionId: resolved.sessionId,
              cwd,
              mcpServers: [...next.servers],
              ...(request.onPermissionDecision === undefined ? {} : { onPermissionDecision: request.onPermissionDecision }),
              ...(request._meta === undefined ? {} : { _meta: request._meta }),
            }), request.signal)
            await settleTransportEvents()
            attachment = next
            settled = settleAttachment(next)
            lastError = undefined
            request.onMcpPreloadAttempt?.({ attempt: attempts, sessionId: resolved.sessionId, settled })
          } catch (error) {
            if (signalAborted(request.signal) || (error instanceof LlmError && error.code === 'ABORTED')) {
              throw new LlmError('AGY request was cancelled', 'ABORTED')
            }
            // A failed re-attach is just another unsettled attempt; keep going
            // until the shared deadline instead of counting a fixed number.
            lastError = error instanceof Error ? error.message : String(error)
            request.onMcpPreloadAttempt?.({
              attempt: attempts,
              sessionId: resolved.sessionId,
              settled: false,
              error: lastError,
            })
          }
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
 * No working tool bridge means no usable DSH-owned turn: fail before
 * session/prompt and let the caller retry instead of burning a model call.
 */
function preloadFailure(attempts: number, budgetMs: number, lastError: string | undefined): LlmError {
  const detail = lastError === undefined ? '' : `; last error: ${lastError}`
  return new LlmError(
    `AGY session did not mount the DSH MCP tools within ${budgetMs} ms after ${attempts} attachment attempt(s)${detail}; the prompt was not sent`,
    MCP_PRELOAD_TIMEOUT_CODE,
  )
}

function waitForRetry(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (ms <= 0 || signalAborted(signal)) return Promise.resolve()
  return new Promise(resolve => {
    let timer: ReturnType<typeof setTimeout>
    const done = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    timer = setTimeout(done, ms)
    signal?.addEventListener('abort', done, { once: true })
  })
}

/** Read through a call so a check before an await does not freeze the narrowing of `aborted`. */
function signalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

/** Reject promptly on cancellation; the abandoned resume still settles inside the client and is closed in finally. */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise
  if (signal.aborted) {
    promise.catch(() => undefined)
    return Promise.reject(new LlmError('AGY request was cancelled', 'ABORTED'))
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      cleanup()
      reject(new LlmError('AGY request was cancelled', 'ABORTED'))
    }
    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => { cleanup(); resolve(value) },
      error => { cleanup(); reject(error) },
    )
  })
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
