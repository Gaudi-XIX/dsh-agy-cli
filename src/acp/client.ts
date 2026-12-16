import { spawn, type ChildProcess } from 'node:child_process'
import { buildWindowsNoConsoleLaunch } from '../agy/windows-launcher.js'
import { createFrameReader, encodeFrame, type AcpFrameError, type AcpFrameReader } from './ndjson.js'

export type AcpClientErrorCode =
  | 'SPAWN_FAILED'
  | 'PROCESS_EXITED'
  | 'REQUEST_TIMEOUT'
  | 'SESSION_BUSY'
  | 'SERVER_ERROR'
  | 'CLOSED'
  | 'PROTOCOL'

export class AcpClientError extends Error {
  constructor(
    message: string,
    readonly code: AcpClientErrorCode,
    readonly detail: Readonly<Record<string, unknown>> = {},
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'AcpClientError'
  }
}

export interface AcpServerRequest {
  readonly method: string
  readonly params: Record<string, unknown> | undefined
}

export type AcpNotificationHandler = (method: string, params: Record<string, unknown> | undefined) => void
export type AcpServerRequestHandler = (request: AcpServerRequest) => Promise<unknown> | unknown
export type AcpLogSink = (record: Readonly<Record<string, unknown>>) => void

export interface AcpClientOptions {
  /** Resolved AGY executable; `agy` when the caller has no explicit path. */
  readonly executable: string
  readonly args?: readonly string[]
  readonly cwd?: string
  readonly env?: NodeJS.ProcessEnv
  readonly requestTimeoutMs?: number
  readonly maxFrameBytes?: number
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  /** Route the child through the bundled GUI-subsystem launcher (Windows only). */
  readonly noConsole?: boolean
  readonly onLog?: AcpLogSink
}

interface PendingRequest {
  readonly method: string
  readonly resolve: (value: unknown) => void
  readonly reject: (error: Error) => void
  readonly timer: NodeJS.Timeout | undefined
}

const STDERR_PREVIEW_BYTES = 4096

/**
 * One ACP agent process spoken to over stdio JSON-RPC.
 *
 * The client owns framing, request correlation and process lifetime; it knows
 * nothing about prompts or sessions. Server-initiated requests (`session/*`
 * permission prompts, `fs/*`, `terminal/*`) are handed to the registered
 * handler and answered with its return value; with no handler registered the
 * request is refused so the agent never waits forever.
 */
export class AcpClient {
  private readonly child: ChildProcess
  private readonly reader: AcpFrameReader
  private readonly pending = new Map<number, PendingRequest>()
  private readonly notificationHandlers = new Set<AcpNotificationHandler>()
  private readonly serverRequestHandlers = new Set<AcpServerRequestHandler>()
  private readonly log: AcpLogSink
  private readonly requestTimeoutMs: number
  private nextId = 1
  private closed = false
  private exitReason: { code: number | null; signal: NodeJS.Signals | null } | undefined

  constructor(options: AcpClientOptions) {
    this.log = options.onLog ?? (() => {})
    this.requestTimeoutMs = options.requestTimeoutMs ?? 60_000
    const args = [...(options.args ?? ['acp', '--stdio'])]
    const launch = options.noConsole === false
      ? { executable: options.executable, args }
      : buildWindowsNoConsoleLaunch(options.executable, args, options.platform, options.arch)
    this.reader = createFrameReader(
      message => this.dispatch(message),
      {
        onError: error => this.reportFrameError(error),
        ...(options.maxFrameBytes === undefined ? {} : { maxFrameBytes: options.maxFrameBytes }),
      },
    )
    const spawnOptions = {
      stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      ...(options.env === undefined ? {} : { env: options.env }),
    }
    try {
      this.child = spawn(launch.executable, [...launch.args], spawnOptions)
    } catch (error) {
      throw new AcpClientError(
        `failed to spawn ${launch.executable}: ${error instanceof Error ? error.message : String(error)}`,
        'SPAWN_FAILED',
        { executable: launch.executable },
        { cause: error },
      )
    }
    this.child.stdout?.on('data', (chunk: Buffer) => this.reader.push(chunk))
    this.child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8')
      this.log({
        event: 'acp.stderr',
        text: text.length <= STDERR_PREVIEW_BYTES ? text : `${text.slice(0, STDERR_PREVIEW_BYTES)}…`,
      })
    })
    this.child.on('error', error => {
      this.failAll(new AcpClientError(
        `ACP process failed: ${error.message}`,
        'PROCESS_EXITED',
        {},
        { cause: error },
      ))
    })
    this.child.on('exit', (code, signal) => {
      this.reader.end()
      this.closed = true
      this.exitReason = { code, signal }
      this.failAll(new AcpClientError(
        `ACP process exited (code ${String(code)}, signal ${String(signal)})`,
        'PROCESS_EXITED',
        { code, signal },
      ))
      this.log({ event: 'acp.exit', code, signal })
    })
  }

  get pid(): number | undefined {
    return this.child.pid
  }

  get state(): 'open' | 'closed' {
    return this.closed ? 'closed' : 'open'
  }

  onNotification(handler: AcpNotificationHandler): () => void {
    this.notificationHandlers.add(handler)
    return () => {
      this.notificationHandlers.delete(handler)
    }
  }

  onServerRequest(handler: AcpServerRequestHandler): () => void {
    this.serverRequestHandlers.add(handler)
    return () => {
      this.serverRequestHandlers.delete(handler)
    }
  }

  request<Result>(
    method: string,
    params: Record<string, unknown> | undefined,
    options: { readonly timeoutMs?: number } = {},
  ): Promise<Result> {
    if (this.closed) {
      return Promise.reject(new AcpClientError(
        `ACP channel is closed; cannot send ${method}`,
        'CLOSED',
        { method, exit: this.exitReason ?? null },
      ))
    }
    const id = this.nextId++
    const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs
    const promise = new Promise<unknown>((resolve, reject) => {
      const timer = timeoutMs > 0
        ? setTimeout(() => {
          this.pending.delete(id)
          reject(new AcpClientError(
            `ACP request ${method} timed out after ${timeoutMs} ms`,
            'REQUEST_TIMEOUT',
            { method, id, timeoutMs },
          ))
        }, timeoutMs)
        : undefined
      timer?.unref?.()
      this.pending.set(id, { method, resolve, reject, timer })
    })
    this.write({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) })
    return promise as Promise<Result>
  }

  notify(method: string, params: Record<string, unknown> | undefined): void {
    if (this.closed) return
    this.write({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) })
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const exited = new Promise<void>(resolve => {
      this.child.once('exit', () => resolve())
    })
    try {
      this.child.stdin?.end()
    } catch {
      // A closed stdin pipe means the process is already going away.
    }
    const killTimer = setTimeout(() => {
      this.child.kill('SIGTERM')
    }, 2_000)
    killTimer.unref?.()
    await exited
    clearTimeout(killTimer)
  }

  private write(message: Record<string, unknown>): void {
    try {
      this.child.stdin?.write(encodeFrame(message))
    } catch (error) {
      this.log({
        event: 'acp.write-failed',
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private reportFrameError(error: AcpFrameError): void {
    this.log({ event: 'acp.frame-error', reason: error.reason, message: error.message, preview: error.preview })
  }

  private failAll(error: AcpClientError): void {
    for (const [id, request] of this.pending) {
      this.pending.delete(id)
      if (request.timer !== undefined) clearTimeout(request.timer)
      request.reject(error)
    }
  }

  private dispatch(message: Record<string, unknown>): void {
    const method = typeof message.method === 'string' ? message.method : undefined
    const hasId = Object.hasOwn(message, 'id')
    if (method === undefined) {
      if (Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error')) {
        this.settle(message)
        return
      }
      this.reportProtocol('ACP message carries neither a method nor a result', message)
      return
    }
    const params = typeof message.params === 'object' && message.params !== null && !Array.isArray(message.params)
      ? message.params as Record<string, unknown>
      : undefined
    if (!hasId) {
      for (const handler of this.notificationHandlers) {
        try {
          handler(method, params)
        } catch (error) {
          this.log({
            event: 'acp.notification-handler-failed',
            method,
            message: error instanceof Error ? error.message : String(error),
          })
        }
      }
      return
    }
    void this.answerServerRequest(message.id, method, params)
  }

  private settle(message: Record<string, unknown>): void {
    const id = message.id
    if (typeof id !== 'number') {
      this.reportProtocol('ACP response id is not a number', message)
      return
    }
    const request = this.pending.get(id)
    if (request === undefined) {
      this.log({ event: 'acp.unmatched-response', id })
      return
    }
    this.pending.delete(id)
    if (request.timer !== undefined) clearTimeout(request.timer)
    if (Object.hasOwn(message, 'error')) {
      const error = message.error as { code?: unknown; message?: unknown; data?: unknown } | undefined
      request.reject(new AcpClientError(
        `ACP ${request.method} failed: ${typeof error?.message === 'string' ? error.message : 'unknown error'}`,
        'SERVER_ERROR',
        { method: request.method, id, error: error ?? null },
      ))
      return
    }
    request.resolve(message.result)
  }

  private async answerServerRequest(
    id: unknown,
    method: string,
    params: Record<string, unknown> | undefined,
  ): Promise<void> {
    const handler = this.serverRequestHandlers.values().next()
    if (handler.done === true || handler.value === undefined) {
      this.write({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `no client handler for ${method}` },
      })
      return
    }
    try {
      const result = await handler.value({ method, params })
      this.write({ jsonrpc: '2.0', id, result: result ?? null })
    } catch (error) {
      this.write({
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
      })
    }
  }

  private reportProtocol(reason: string, message: Readonly<Record<string, unknown>>): void {
    this.log({ event: 'acp.protocol-error', reason, keys: Object.keys(message) })
  }
}
