/**
 * The MCP endpoint AGY connects to.
 *
 * Mounted on the host's existing HTTP carrier (`ctx.webServer`) rather than a
 * private `node:http` listener: the carrier already owns the loopback bind, the
 * port and the TLS story, and route registration is scoped to the plugin fiber
 * so disabling the plugin removes the endpoint.
 *
 * Security model, in one place:
 * - the route is claimed under a random path segment, so the URL itself is not
 *   guessable;
 * - every request must carry the random bearer token minted at mount time;
 * - only `127.0.0.1`/`::1` peers are served, so a forwarded or reverse-proxied
 *   port cannot reach the endpoint even if the token leaks;
 * - only POST is served;
 * - DSH tool execution still passes the normal tool pipeline, so the host's own
 *   approval and guard rules decide what actually runs.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  encodeMcpFrame,
  McpServerSession,
  type McpCallResult,
  type McpToolDescriptor,
} from './protocol.js'

/** The host's HTTP carrier service (`ctx.webServer`). */
export interface DshWebServerLike {
  /** The listening port; `undefined` before the carrier finishes listening. */
  readonly port?: number
  readonly host?: string
  register(route: DshWebRoute): () => void
}

export interface DshWebRoute {
  readonly kind: 'exact' | 'prefix'
  readonly path: string
  readonly handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
  /**
   * Host admission policy for this route; the carrier defaults to `required`.
   * DSH 0.3.0 gates every carrier route behind host authentication, so a route
   * that carries its own Bearer check must ask for `anonymous` — otherwise the
   * caller is refused before the handler ever runs.
   */
  readonly auth?: 'required' | 'anonymous'
}

export interface McpEndpointIdentity {
  readonly token: string
  readonly routeSegment: string
}

/**
 * The single source of the endpoint identity fallback.
 *
 * The bridge caches the identity per bridge key so a rebuilt bridge keeps the
 * same route and token AGY was told about; this resolver mints the pair the
 * first time. Passing an existing identity returns that exact reference: the
 * stability tests assert reference equality across rebuilds, and a fresh copy
 * would silently break it.
 */
export function resolveMcpEndpointIdentity(identity?: McpEndpointIdentity): McpEndpointIdentity {
  if (identity !== undefined) return identity
  return {
    token: randomBytes(32).toString('hex'),
    routeSegment: randomBytes(16).toString('hex'),
  }
}

export interface McpEndpointOptions {
  readonly serverName: string
  readonly serverVersion: string
  readonly instructions: string
  readonly listTools: (sessionId: string, attemptTag?: string) => Promise<readonly McpToolDescriptor[]>
  /** The client cancelled a request for this session (attempt-tagged preload cancellations included). */
  readonly onRequestCancelled?: (sessionId: string, attemptTag?: string) => void
  readonly callTool: (
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
    sessionKeys?: readonly string[],
  ) => Promise<McpCallResult>
  readonly logger?: (message: string) => void
  readonly identity?: McpEndpointIdentity
}

export interface McpEndpoint {
  /** Full loopback URL including the secret path segment, or undefined if the
   *  carrier has not reported a port yet. */
  readonly url: string | undefined
  /** Bearer token AGY must send. */
  readonly token: string
  /** Point the endpoint at the DSH session the next AGY turn belongs to. */
  readonly setSession: (sessionId: string) => void
  /** Requests that arrived since mount, counted before the loopback and Bearer
   *  gates so "nobody called" is distinguishable from "the caller was refused". */
  readonly requestStats: () => { readonly count: number; readonly lastAt: number | undefined }
  readonly dispose: () => void
}

const MAX_BODY_BYTES = 4 * 1024 * 1024
/**
 * Per-attempt correlation header carried by the in-band MCP descriptor.
 *
 * AGY's session-start MCP preload has a short deadline and reports nothing to
 * the ACP client when it expires. The adapter therefore stamps each attempt
 * with its own tag and asks the bridge whether a `tools/list` for that tag was
 * actually answered; a late response from an earlier attempt cannot vouch for
 * the current one.
 */
export const MCP_ATTEMPT_HEADER = 'X-Dsh-Agy-Attempt'
const MCP_ATTEMPT_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/

function attemptTagOf(req: IncomingMessage): string | undefined {
  const raw = req.headers[MCP_ATTEMPT_HEADER.toLowerCase()]
  const value = Array.isArray(raw) ? raw[0] : raw
  return typeof value === 'string' && MCP_ATTEMPT_PATTERN.test(value) ? value : undefined
}

/** Loopback-only, shared with the settings panel routes. */
export function isLoopback(address: string | undefined): boolean {
  if (address === undefined) return false
  return address === '127.0.0.1'
    || address === '::1'
    || address === '::ffff:127.0.0.1'
}

function constantTimeEquals(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8')
  const b = Buffer.from(right, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk as Buffer
    total += buffer.length
    if (total > MAX_BODY_BYTES) throw new Error('MCP request body exceeds the bounded limit')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

function send(res: ServerResponse, status: number, body: string, contentType: string): void {
  res.writeHead(status, {
    'content-type': contentType,
    'content-length': Buffer.byteLength(body, 'utf8'),
    'cache-control': 'no-store',
  })
  res.end(body)
}

/**
 * Claim one MCP route on the host carrier. The returned `dispose` releases the
 * route; callers must invoke it from an effect so a plugin reload cannot leak
 * the registration.
 */
export function mountMcpEndpoint(
  webServer: DshWebServerLike,
  options: McpEndpointOptions,
): McpEndpoint {
  const { token, routeSegment } = resolveMcpEndpointIdentity(options.identity)
  const path = `/api/dsh-agy-cli/mcp/${routeSegment}`
  // The AGY conversation this bridge currently serves. AGY sends its own
  // session id when it has one; otherwise the transport handle is this value,
  // which the adapter re-points at the DSH session before each AGY turn.
  let sessionHandle = randomBytes(16).toString('hex')
  const session = new McpServerSession({
    serverName: options.serverName,
    serverVersion: options.serverVersion,
    instructions: options.instructions,
    listTools: (sessionHandle, attemptTag) => options.listTools(sessionHandle, attemptTag),
    ...(options.onRequestCancelled === undefined
      ? {}
      : { onRequestCancelled: (sessionHandle: string, attemptTag?: string) => options.onRequestCancelled?.(sessionHandle, attemptTag) }),
    callTool: (sessionHandle, name, args, sessionKeys) => options.callTool(sessionHandle, name, args, sessionKeys),
  })

  let requestCount = 0
  let lastRequestAt: number | undefined
  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    requestCount += 1
    lastRequestAt = Date.now()
    try {
      if (!isLoopback(req.socket?.remoteAddress)) {
        send(res, 403, 'forbidden', 'text/plain; charset=utf-8')
        return
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST', 'content-length': 0 })
        res.end()
        return
      }
      const authorization = req.headers.authorization ?? ''
      const presented = authorization.startsWith('Bearer ') ? authorization.slice(7) : ''
      if (!constantTimeEquals(presented, token)) {
        send(res, 401, 'unauthorized', 'text/plain; charset=utf-8')
        return
      }
      // Snapshot the session handle before any await: setSession() re-points
      // the closure variable when the next AGY turn starts, and a request
      // suspended inside readBody must not wake up holding another session's
      // agent scope. This snapshot is only the fallback attribution for
      // requests that carry no `_meta.sessionId`; with `_meta` present the
      // request is self-identifying and the concurrent-overwrite window
      // documented here is closed (see resolveSession in protocol.ts).
      const requestedSession = sessionHandle
      const attemptTag = attemptTagOf(req)
      const body = await readBody(req)
      if (body.trim().length === 0) {
        send(res, 400, 'empty request body', 'text/plain; charset=utf-8')
        return
      }
      const response = await session.handleMessage(body, requestedSession, attemptTag)
      if (response === undefined) {
        // Notification: MCP expects 202 with no body.
        res.writeHead(202, { 'content-length': 0 })
        res.end()
        return
      }
      send(res, 200, encodeMcpFrame(response), 'application/json; charset=utf-8')
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      options.logger?.(`mcp endpoint error: ${message}`)
      if (!res.headersSent) {
        send(res, 500, message, 'text/plain; charset=utf-8')
      } else {
        res.end()
      }
    }
  }

  const release = webServer.register({ kind: 'exact', path, handler, auth: 'anonymous' })
  // Read the port lazily: the carrier reports it only after its own listen
  // callback, which may be later than this registration.
  const port = webServer.port
  // A wildcard or IPv6 bind still reaches the bridge over loopback; a literal
  // `::` in the URL is not connectable, so every non-IPv4 bind normalizes.
  const host = webServer.host === '0.0.0.0' || webServer.host === '::' || (webServer.host ?? '').includes(':')
    ? '127.0.0.1'
    : (webServer.host ?? '127.0.0.1')
  return {
    url: typeof port === 'number' && port > 0 ? `http://${host}:${port}${path}` : undefined,
    token,
    requestStats: () => ({ count: requestCount, lastAt: lastRequestAt }),
    dispose: release,
    setSession: (handle: string) => {
      sessionHandle = handle
    },
  }
}
