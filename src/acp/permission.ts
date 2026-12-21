import { realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { appendAgyDiagnosticRecord } from '../agy/log.js'

/**
 * Permission gate for the ACP transport.
 *
 * AGY asks the client to approve every tool it wants to run
 * (`session/request_permission`), and offers exactly two options: allow once
 * and reject once. DSH answers from policy instead of a human, so this module
 * is the whole gate: the DSH MCP server and AGY's own schema cache are the only
 * things a DSH-owned session may touch; every built-in tool is rejected.
 *
 * The decision reads `toolCall.name` and the tool's `rawInput`, both measured
 * against a real agy 1.5.28 session:
 *   - `call_mcp_tool` carries `{Arguments, ServerName, ToolName}`; AGY exposes
 *     the DSH MCP server under `dsh` plus a per-session `dsh_<id>` suffix.
 *   - `read_file` carries `{Path}` and AGY reads its own MCP schema cache
 *     (`<agy data root>/mcp/<server>/<tool>.json`) through it once per turn.
 *     The cache directory is a symlink into another root, so the gate compares
 *     against both the configured root and its real path.
 */

/** The server-initiated request AGY uses for tool approval. */
export const AGY_PERMISSION_REQUEST_METHOD = 'session/request_permission'
/** AGY's lazy tool for calling an MCP server tool. */
export const AGY_CALL_MCP_TOOL = 'call_mcp_tool'
/** AGY's built-in file reader; also the way it loads MCP tool schemas. */
export const AGY_READ_FILE_TOOL = 'read_file'
/** AGY's built-in image viewer; the image bridge reads staged pixels through it. */
export const AGY_VIEW_FILE_TOOL = 'view_file'
/** Prefix of a DSH tool that eager MCP registration exposes as a first-class tool. */
export const DSH_MCP_TOOL_PREFIX = 'mcp_dsh_'
/** Every DSH MCP server name starts with this; AGY appends a per-session id. */
export const DSH_MCP_SERVER_PREFIX = 'dsh'
export const AGY_PERMISSION_ALLOW_OPTION_ID = 'allow'
export const AGY_PERMISSION_DENY_OPTION_ID = 'deny'

export interface AgyPermissionOption {
  readonly optionId?: unknown
  readonly name?: unknown
  readonly kind?: unknown
}

export interface AgyPermissionToolCall {
  readonly toolCallId?: unknown
  readonly name?: unknown
  readonly kind?: unknown
  readonly title?: unknown
  readonly rawInput?: unknown
  readonly locations?: unknown
  readonly [key: string]: unknown
}

export interface AgyPermissionRequestParams {
  readonly sessionId?: unknown
  readonly toolCall?: AgyPermissionToolCall
  readonly options?: readonly AgyPermissionOption[]
  readonly [key: string]: unknown
}

export interface AgyPermissionDecision {
  readonly decision: 'allow' | 'deny'
  readonly tool: string
  readonly kind: string | undefined
  readonly reason: string
}

export interface AgyPermissionSelectedResponse {
  readonly outcome: { readonly outcome: 'selected'; readonly optionId: string }
}

export interface AgyPermissionCancelledResponse {
  readonly outcome: { readonly outcome: 'cancelled' }
}

/**
 * Directories AGY keeps its own state under. Mirrors the roots the MCP
 * registration uses (`DSH_AGY_SETTINGS_ROOT`, `DSH_AGY_CONFIG_ROOT`), without
 * importing that module: it is retired separately from this transport.
 */
export function agyDataRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const configured = [
    env.DSH_AGY_SETTINGS_ROOT?.trim() || join(homedir(), '.gemini', 'antigravity-cli'),
    env.DSH_AGY_CONFIG_ROOT?.trim() || join(homedir(), '.gemini', 'config'),
  ]
  const roots = [...configured]
  for (const root of configured) {
    // A configured root is commonly a symlink into a data directory, and the
    // paths AGY reports are already resolved. Keep both spellings.
    try {
      roots.push(realpathSync(root))
    } catch {
      // The root has not been created yet; the configured path still counts.
    }
  }
  const seen = new Set<string>()
  const unique: string[] = []
  for (const root of roots) {
    const key = resolve(root).toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(resolve(root))
  }
  return unique
}

/** True when `candidate` is a file below `<data root>/mcp/` for any AGY root. */
export function isAgyMcpCachePath(candidate: string, roots: readonly string[] = agyDataRoots()): boolean {
  const target = resolve(candidate).toLowerCase()
  return roots.some(root => {
    const cacheDir = resolve(root, 'mcp')
    const prefix = cacheDir.endsWith(sep) ? cacheDir : cacheDir + sep
    return target.startsWith(prefix.toLowerCase())
  })
}

/** True when `candidate` sits inside one of `roots` (the session's extra dirs). */
export function isInsideDirectories(candidate: string, roots: readonly string[]): boolean {
  const target = resolve(candidate).toLowerCase()
  return roots.some(root => {
    const base = resolve(root)
    const prefix = base.endsWith(sep) ? base : base + sep
    return target === base.toLowerCase() || target.startsWith(prefix.toLowerCase())
  })
}

function stringField(record: unknown, key: string): string | undefined {
  if (typeof record !== 'object' || record === null) return undefined
  const value = (record as Record<string, unknown>)[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function locationPaths(toolCall: AgyPermissionToolCall): string[] {
  const locations = toolCall.locations
  if (!Array.isArray(locations)) return []
  const paths: string[] = []
  for (const entry of locations) {
    const path = stringField(entry, 'path')
    if (path !== undefined) paths.push(path)
  }
  return paths
}

/**
 * Decide one approval request. `deny` is the default: an unknown tool, an
 * unknown MCP server namespace, or a file read outside AGY's schema cache.
 */
export function decideAgyPermission(
  params: AgyPermissionRequestParams,
  options: { readonly dataRoots?: readonly string[]; readonly readableRoots?: readonly string[] } = {},
): AgyPermissionDecision {
  const toolCall = params.toolCall
  const tool = stringField(toolCall, 'name') ?? ''
  const kind = stringField(toolCall, 'kind')

  // Eager MCP registration exposes each DSH tool as a first-class agent tool
  // named by the DSH prefix, so it never takes the lazy MCP path below.
  if (typeof tool === 'string' && tool.startsWith(DSH_MCP_TOOL_PREFIX)) {
    return { decision: 'allow', tool, kind, reason: 'dsh mcp first-class tool (mcp_dsh_)' }
  }

  if (tool === AGY_CALL_MCP_TOOL) {
    const server = stringField(toolCall?.rawInput, 'ServerName')
    if (server !== undefined && server.startsWith(DSH_MCP_SERVER_PREFIX)) {
      return { decision: 'allow', tool, kind, reason: `mcp server ${server}` }
    }
    return { decision: 'deny', tool, kind, reason: `mcp server ${server ?? '(unknown)'} is not a DSH server` }
  }

  if (tool === AGY_READ_FILE_TOOL || tool === AGY_VIEW_FILE_TOOL) {
    const requested = stringField(toolCall?.rawInput, 'Path')
    const candidates = requested === undefined ? locationPaths(toolCall ?? {}) : [requested, ...locationPaths(toolCall ?? {})]
    if (candidates.length === 0) {
      return { decision: 'deny', tool, kind, reason: `${tool} without a path` }
    }
    if (candidates.every(path => isAgyMcpCachePath(path, options.dataRoots))) {
      return { decision: 'allow', tool, kind, reason: 'agy mcp schema cache' }
    }
    // Experimental image input stages attachments into a directory the session
    // advertises through `additionalDirectories`, so the agent's own reader has
    // to reach it; anything else outside both sets stays denied.
    if (candidates.every(path => isInsideDirectories(path, options.readableRoots ?? []))) {
      return { decision: 'allow', tool, kind, reason: 'session additional directory for read_file/view_file' }
    }
    return { decision: 'deny', tool, kind, reason: 'read outside the agy mcp schema cache' }
  }

  return { decision: 'deny', tool: tool === '' ? '(unnamed)' : tool, kind, reason: 'built-in tools are disabled in DSH sessions' }
}

/**
 * Map a decision onto the option AGY actually offered. AGY names them
 * `allow`/`deny`; the kind fallback keeps this working if a release renames
 * them, and the literal id keeps it working if the options list is missing.
 */
export function agyPermissionResponse(
  decision: AgyPermissionDecision,
  options: readonly AgyPermissionOption[] = [],
): AgyPermissionSelectedResponse {
  const wantedOptionId = decision.decision === 'allow'
    ? AGY_PERMISSION_ALLOW_OPTION_ID
    : AGY_PERMISSION_DENY_OPTION_ID
  const wantedKind = decision.decision === 'allow' ? 'allow_once' : 'reject_once'
  const offered = options.some(option => option.optionId === wantedOptionId)
    ? wantedOptionId
    : options.some(option => option.kind === wantedKind)
      ? options.find(option => option.kind === wantedKind)?.optionId
      : wantedOptionId
  return {
    outcome: {
      outcome: 'selected',
      optionId: typeof offered === 'string' && offered.length > 0 ? offered : wantedOptionId,
    },
  }
}

/** A turn cancelled while a request was waiting: AGY needs no option choice. */
export function agyPermissionCancelledResponse(): AgyPermissionCancelledResponse {
  return { outcome: { outcome: 'cancelled' } }
}

/** Record the decision in the AGY diagnostic log; `doctor` lists recent rows. */
export function recordAgyPermissionDecision(
  params: AgyPermissionRequestParams,
  decision: AgyPermissionDecision,
): void {
  appendAgyDiagnosticRecord({
    event: 'acp.permission',
    at: new Date().toISOString(),
    decision: decision.decision,
    tool: decision.tool,
    kind: decision.kind,
    reason: decision.reason,
    toolCallId: typeof params.toolCall?.toolCallId === 'string' ? params.toolCall.toolCallId : undefined,
    title: typeof params.toolCall?.title === 'string' ? params.toolCall.title : undefined,
  })
}
