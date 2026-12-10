/**
 * One vocabulary for "why did the quota RPC fail", shared by the fetch chain and
 * the panel. Before this module every failure collapsed into `network`, so the
 * card could not tell "your login expired" from "the proxy dropped the CONNECT"
 * from "DNS is broken" — all three rendered as "操作未完成。请重试。".
 */
export type QuotaFailureKind =
  | 'unauthorized'
  | 'forbidden'
  | 'timeout'
  | 'proxy-connect'
  | 'dns'
  | 'proxy-unreachable'
  | 'upstream'
  | 'network'

/** Log-line prefix for one deduped quota fetch failure (`QUOTA_PROXY_LOG_PREFIX` is the proxy-verdict twin). */
export const QUOTA_FAILURE_LOG_PREFIX = '[agy-cli] quota failed:'

/**
 * Merge order when both RPCs fail. A credential verdict outranks a transport
 * one, and a DNS verdict outranks a timeout because "could not resolve" is the
 * more specific cause: the timeout is what a broken resolver looks like.
 */
export const QUOTA_FAILURE_PRIORITY: readonly QuotaFailureKind[] = [
  'unauthorized',
  'forbidden',
  'dns',
  'timeout',
  'proxy-connect',
  'proxy-unreachable',
  'upstream',
  'network',
]

export interface QuotaFailureInput {
  /** `error.code` from a response body, or `httpStatus` attached by the fetch layer. */
  status?: number | undefined
  /** The caught value, verbatim. */
  error?: unknown
}

function codeOf(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

function messageOf(error: unknown): string | undefined {
  if (error instanceof Error) return error.message
  if (error !== null && typeof error === 'object') {
    const message = (error as { message?: unknown }).message
    return typeof message === 'string' ? message : undefined
  }
  return undefined
}

/** Pure: one RPC outcome -> one failure kind; a success returns undefined. */
export function classifyQuotaFailure(input: QuotaFailureInput): QuotaFailureKind | undefined {
  const status = input.status
  if (typeof status === 'number' && Number.isFinite(status)) {
    if (status === 401) return 'unauthorized'
    if (status === 403) return 'forbidden'
    if (status >= 500 && status <= 599) return 'upstream'
    if (status >= 400) return 'network'
    if (input.error === undefined) return undefined
  } else if (input.error === undefined) {
    return undefined
  }

  const code = codeOf(input.error)
  if (code !== undefined) {
    if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT' || code === 'ECONNABORTED') return 'timeout'
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'dns'
    if (code === 'ECONNREFUSED') return 'proxy-unreachable'
    if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return 'network'
  }

  const message = messageOf(input.error)
  if (message !== undefined) {
    if (/^Proxy CONNECT failed with status: \d+$/.test(message)) return 'proxy-connect'
    if (message.includes('timed out')) return 'timeout'
  }

  return 'network'
}

/** Pure: merge two outcomes, the higher-priority one wins. */
export function combineQuotaFailures(
  a: QuotaFailureKind | undefined,
  b: QuotaFailureKind | undefined,
): QuotaFailureKind | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  return QUOTA_FAILURE_PRIORITY.indexOf(a) <= QUOTA_FAILURE_PRIORITY.indexOf(b) ? a : b
}

/**
 * Pure: the coarse field the client already renders. `forbidden` is new in this
 * value set on purpose: 403 is not a network fault, and mapping it to network is
 * exactly the "被拒 vs 连不上" confusion this change exists to remove.
 */
export function quotaErrorOf(
  kind: QuotaFailureKind | undefined,
): 'unauthorized' | 'forbidden' | 'network' | 'timeout' | null {
  if (kind === undefined) return null
  if (kind === 'unauthorized' || kind === 'forbidden' || kind === 'timeout') return kind
  return 'network'
}

/** Pure: does this verdict mean the stored credential is unusable (401/403)? */
export function isExpiredQuotaFailure(kind: QuotaFailureKind | undefined): boolean {
  return kind === 'unauthorized' || kind === 'forbidden'
}

/** Pure: the `httpStatus` the fetch layer attaches to a non-JSON response. */
export function httpStatusOf(error: unknown): number | undefined {
  if (error === null || typeof error !== 'object') return undefined
  const status = (error as { httpStatus?: unknown }).httpStatus
  return typeof status === 'number' && Number.isFinite(status) ? status : undefined
}

const QUOTA_FAILURE_MESSAGES: Record<QuotaFailureKind, string> = {
  unauthorized: '登录已过期：发一条 AGY 消息即可自动刷新凭据',
  forbidden: '登录被上游拒绝（HTTP 403）：请确认账号状态与代理出口地区，必要时重新登录 AGY',
  timeout: '额度查询超时：10 秒内未完成，请检查代理是否可达',
  'proxy-connect': '代理拒绝了 CONNECT 隧道：请核对系统代理地址与端口',
  dns: '域名解析失败：请检查 DNS 或代理设置',
  'proxy-unreachable': '代理端口不可达：请确认代理已启动并监听该端口',
  upstream: '上游服务返回 5xx：稍后重试',
  network: '网络异常：请检查代理与网络连接',
}

/** Pure: one Chinese sentence for `/status`'s `auth.message`. */
export function quotaFailureMessage(kind: QuotaFailureKind | undefined): string {
  if (kind === undefined) return 'Windows Credential Manager (gemini:antigravity) 就绪'
  return QUOTA_FAILURE_MESSAGES[kind]
}
