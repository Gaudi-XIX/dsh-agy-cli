import { AcpClient, AcpClientError, type AcpServerRequest } from './client.js'
import type { IdleControlBinding } from '../agy/idle-gate.js'
import {
  AGY_PERMISSION_REQUEST_METHOD,
  agyPermissionCancelledResponse,
  agyPermissionResponse,
  decideAgyPermission,
  recordAgyPermissionDecision,
  type AgyPermissionDecision,
  type AgyPermissionRequestParams,
} from './permission.js'

/**
 * One ACP session on an already-initialized client.
 *
 * The session owns the prompt turn: it correlates `session/update`
 * notifications with the in-flight `session/prompt` request, turns an
 * AbortSignal into `session/cancel`, and enforces the protocol rule that only
 * one prompt may be in flight per session. It also answers the agent's tool
 * approval requests (`session/request_permission`) from DSH policy, because
 * there is no human on the ACP transport to click Allow.
 */
export const ACP_PROTOCOL_VERSION = 1

export type AcpSessionUpdate = { readonly sessionUpdate: string; readonly [key: string]: unknown }

export interface AcpContentBlock {
  readonly type: string
  readonly [key: string]: unknown
}

export interface AcpInitializeResult {
  readonly protocolVersion?: number
  readonly agentCapabilities?: Record<string, unknown>
  readonly agentInfo?: Record<string, unknown>
  readonly authMethods?: readonly unknown[]
  readonly [key: string]: unknown
}

export interface AcpNewSessionResult {
  readonly sessionId: string
  readonly modes?: Record<string, unknown>
  readonly models?: Record<string, unknown>
  readonly configOptions?: readonly unknown[]
  readonly [key: string]: unknown
}

export interface AcpPromptResult {
  readonly stopReason: string
  readonly usage?: Record<string, unknown>
  readonly [key: string]: unknown
}

export interface AcpPromptOptions {
  readonly onUpdate?: (update: AcpSessionUpdate) => void
  readonly signal?: AbortSignal
  /** Absolute cap for the whole turn; 0 disables the cap. */
  readonly timeoutMs?: number
  /** Cap on the quiet period between updates; 0 disables the cap. */
  readonly idleTimeoutMs?: number
  /** Gate binding that pauses the quiet-period cap while a host tool runs. */
  readonly idleControl?: IdleControlBinding
}

export interface AcpSessionCreateOptions {
  readonly cwd: string
  /** Observes every ACP tool-approval decision made for this session. */
  readonly onPermissionDecision?: ((decision: AgyPermissionDecision) => void) | undefined
  /** In-band MCP server descriptors; a JSON payload, so the shape is the caller's. */
  readonly mcpServers?: readonly unknown[]
  readonly additionalDirectories?: readonly string[]
  readonly _meta?: Record<string, unknown>
}

export interface AcpSessionResumeOptions extends AcpSessionCreateOptions {
  readonly sessionId: string
}

export class AcpSession {
  private readonly client: AcpClient
  private readonly unsubscribe: () => void
  private readonly unsubscribePermission: () => void
  private session: AcpNewSessionResult | undefined
  private initialized: AcpInitializeResult | undefined
  private active: ((update: AcpSessionUpdate) => void) | undefined
  private cancelled = false
  private createOptions: AcpSessionCreateOptions | undefined

  constructor(client: AcpClient) {
    this.client = client
    this.unsubscribe = client.onNotification((method, params) => this.receive(method, params))
    this.unsubscribePermission = client.onServerRequest(request => this.answerPermission(request))
  }

  /**
   * Answer one agent request. Only tool approval is understood here: AGY's
   * ACP surface asks for nothing else, and an unknown method must surface as
   * an error instead of being answered with an empty result.
   */
  private answerPermission(request: AcpServerRequest): unknown {
    if (request.method !== AGY_PERMISSION_REQUEST_METHOD) {
      throw new AcpClientError(`unsupported agent request ${request.method}`, 'PROTOCOL')
    }
    const params = (request.params ?? {}) as AgyPermissionRequestParams
    if (this.cancelled) return agyPermissionCancelledResponse()
    const readableRoots = this.createOptions?.additionalDirectories
    const decision = decideAgyPermission(params, readableRoots === undefined ? {} : { readableRoots })
    this.createOptions?.onPermissionDecision?.(decision)
    recordAgyPermissionDecision(params, decision)
    // A cancel can land while the decision is being logged; the agent must
    // then see the turn as cancelled rather than as an approval it can act on.
    if (this.cancelled) return agyPermissionCancelledResponse()
    return agyPermissionResponse(decision, params.options)
  }

  get sessionId(): string | undefined {
    return this.session?.sessionId
  }

  get capabilities(): AcpInitializeResult | undefined {
    return this.initialized
  }

  async initialize(): Promise<AcpInitializeResult> {
    if (this.initialized !== undefined) return this.initialized
    const result = await this.client.request<AcpInitializeResult>('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: true },
        terminal: false,
      },
    })
    this.initialized = result
    return result
  }

  async newSession(options: AcpSessionCreateOptions): Promise<AcpNewSessionResult> {
    await this.initialize()
    const result = await this.client.request<AcpNewSessionResult>('session/new', sessionParams(options))
    this.createOptions = options
    this.session = result
    return result
  }

  async resume(options: AcpSessionResumeOptions): Promise<AcpNewSessionResult> {
    await this.initialize()
    // A resume must resend the live mcpServers descriptor. Every turn runs in a
    // fresh `agy acp --stdio` child, and a conversation created in an earlier
    // process does not carry its server set forward: AGY 1.5.28 accepts
    // `mcpServers` on `session/resume` and reconnects the new endpoint (probe:
    // the new URL received server/discover + initialize + tools/list, the old
    // URL zero requests). Omitting it left the resumed session with no bridge,
    // so AGY fell back to its built-in tools and `src/acp/permission.ts` denied
    // them fail-closed after a host restart moved the loopback port.
    const result = await this.client.request<AcpNewSessionResult>('session/resume', {
      ...sessionParams(options),
      sessionId: options.sessionId,
    })
    this.createOptions = options
    this.session = result
    return result
  }

  /**
   * Run one prompt turn. Updates stream through `onUpdate`; the promise settles
   * with the `session/prompt` result, whose `stopReason` and `usage` are the
   * turn's authoritative termination facts.
   */
  async prompt(blocks: readonly AcpContentBlock[], options: AcpPromptOptions = {}): Promise<AcpPromptResult> {
    const sessionId = this.requireSessionId()
    if (this.active !== undefined) {
      throw new AcpClientError('an ACP prompt is already in flight for this session', 'SESSION_BUSY', { sessionId })
    }
    this.cancelled = false
    const idleTimeoutMs = options.idleTimeoutMs ?? 0
    let idleTimer: NodeJS.Timeout | undefined
    let idleReject: ((error: Error) => void) | undefined
    // A host tool runs with AGY silent, so the gate pauses the inactivity clock
    // until it returns; otherwise a long MCP call would look like an idle turn.
    let idlePaused = false
    const idle = idleTimeoutMs > 0
      ? new Promise<never>((_, reject) => {
        idleReject = reject
      })
      : undefined
    const armIdle = (): void => {
      if (idleTimeoutMs <= 0 || idlePaused) return
      clearTimeout(idleTimer)
      idleTimer = setTimeout(() => {
        void this.cancel()
        idleReject?.(new AcpClientError(
          `ACP turn was idle for ${idleTimeoutMs} ms`,
          'REQUEST_TIMEOUT',
          { sessionId, idleTimeoutMs },
        ))
      }, idleTimeoutMs)
      idleTimer.unref?.()
    }
    const releaseIdleControl = options.idleControl?.({
      pause: () => {
        idlePaused = true
        clearTimeout(idleTimer)
      },
      resume: () => {
        idlePaused = false
        armIdle()
      },
    })
    armIdle()
    this.active = update => {
      armIdle()
      options.onUpdate?.(update)
    }
    const abort = (): void => {
      void this.cancel()
    }
    options.signal?.addEventListener('abort', abort, { once: true })
    try {
      const turn = this.client.request<AcpPromptResult>(
        'session/prompt',
        { sessionId, prompt: blocks as unknown[] },
        { timeoutMs: options.timeoutMs ?? 0 },
      )
      const result = idle === undefined ? await turn : await Promise.race([turn, idle])
      if (options.signal?.aborted === true) {
        throw new AcpClientError('ACP prompt was aborted', 'PROTOCOL', { sessionId })
      }
      return result
    } finally {
      this.active = undefined
      clearTimeout(idleTimer)
      releaseIdleControl?.()
      options.signal?.removeEventListener('abort', abort)
    }
  }

  async cancel(): Promise<void> {
    const sessionId = this.sessionId
    if (sessionId === undefined) return
    this.cancelled = true
    this.client.notify('session/cancel', { sessionId })
  }

  async setConfig(optionId: string, value: string): Promise<unknown> {
    const sessionId = this.requireSessionId()
    return this.client.request('session/set_config_option', { sessionId, configId: optionId, value })
  }

  /**
   * Stop receiving notifications. The client and its process stay alive: a
   * session is a conversation, not a channel.
   */
  dispose(): void {
    this.unsubscribe()
    this.unsubscribePermission()
    this.active = undefined
  }

  private receive(method: string, params: Record<string, unknown> | undefined): void {
    if (method !== 'session/update' || params === undefined) return
    const sessionId = this.sessionId
    if (sessionId === undefined || params.sessionId !== sessionId) return
    const update = params.update
    if (typeof update !== 'object' || update === null) return
    this.active?.(update as AcpSessionUpdate)
  }

  private requireSessionId(): string {
    const sessionId = this.sessionId
    if (sessionId === undefined) {
      throw new AcpClientError('ACP session has not been created yet', 'PROTOCOL')
    }
    return sessionId
  }
}

function sessionParams(options: AcpSessionCreateOptions): Record<string, unknown> {
  return {
    cwd: options.cwd,
    ...(options.mcpServers === undefined ? {} : { mcpServers: [...options.mcpServers] }),
    ...(options.additionalDirectories === undefined
      ? {}
      : { additionalDirectories: [...options.additionalDirectories] }),
    ...(options._meta === undefined ? {} : { _meta: options._meta }),
  }
}
