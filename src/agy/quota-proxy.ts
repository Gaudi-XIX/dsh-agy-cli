import { execFile, type ExecFileException } from 'node:child_process'
import { redactText } from '../agy/redact.js'

/**
 * Where the quota RPCs get their CONNECT tunnel from, on Windows and off it.
 *
 * The panel used to read only `HTTPS_PROXY`/`https_proxy`; a Windows user with
 * Clash Verge's "system proxy" on (and no proxy environment variables, which the
 * GUI never exports) got a direct connection that the proxy was silently
 * dropping, and the failure surfaced as the card's generic "操作未完成。请重试。".
 * The split below keeps that fix testable: only the read layer spawns anything,
 * the parse and select layers are pure functions over strings.
 */
export const SYSTEM_PROXY_CACHE_TTL_MS = 30_000
export const SYSTEM_PROXY_READ_TIMEOUT_MS = 2_000
export const SYSTEM_PROXY_RAW_ENV = 'DSH_AGY_SYSTEM_PROXY_RAW'
export const SYSTEM_PROXY_DISABLE_ENV = 'DSH_AGY_SYSTEM_PROXY_DISABLE'
export const QUOTA_PROXY_LOG_PREFIX = '[agy-cli] quota proxy:'

/** Per-user WinINET settings, the same values the Windows proxy dialog writes. */
const WININET_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
const PROXY_DETAIL_MAX_LENGTH = 240
const SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:\/\//i

export type QuotaProxySource = 'env' | 'wininet' | 'direct'

export type QuotaProxyReason =
  | 'env-http'
  | 'env-invalid'
  | 'wininet-http'
  | 'wininet-disabled'
  | 'wininet-unsupported'
  | 'wininet-invalid'
  | 'wininet-unreadable'
  | 'wininet-skipped-non-windows'
  | 'wininet-skipped-disabled'
  | 'no-proxy'

export interface WinInetProxySettings {
  /** ProxyEnable, as the string the registry query prints: '0' / '1'. */
  enable?: string | undefined
  /** ProxyServer, verbatim; undefined when absent or empty. */
  server?: string | undefined
}

export interface SystemProxyRead {
  settings?: WinInetProxySettings | undefined
  /** Set instead of settings when the read itself failed. */
  failure?: 'spawn' | 'timeout' | 'exit' | undefined
  /** raw = the RAW seam answered, disabled = the DISABLE seam did, undefined = real registry read. */
  via?: 'raw' | 'disabled' | undefined
}

export interface QuotaProxyResolution {
  /** Proxy URL for the CONNECT tunnel; undefined means direct. */
  url?: string | undefined
  source: QuotaProxySource
  reason: QuotaProxyReason
  /** Tiers given up before the verdict, in the order they were tried. */
  fallbacks: readonly QuotaProxyReason[]
  /** One line for logs and the panel: host:port only, credentials redacted. */
  detail: string
}

export interface SelectQuotaProxyInput {
  /** `HTTPS_PROXY ?? https_proxy`, trimmed. */
  envProxy?: string | undefined
  /** WinINET read result; undefined means that tier was never attempted. */
  system?: SystemProxyRead | undefined
  /** Why that tier was skipped: 'wininet-skipped-non-windows' / 'wininet-skipped-disabled'. */
  systemSkipped?: QuotaProxyReason | undefined
}

/** Chinese one-liner appended to the log line, one per reason. */
const REASON_TEXT: Record<QuotaProxyReason, string> = {
  'env-http': '使用环境变量代理',
  'env-invalid': '环境变量代理不可用，落到下一档',
  'wininet-http': '使用 Windows 系统代理',
  'wininet-disabled': 'Windows 系统代理未启用',
  'wininet-unsupported': '系统代理只有 socks/ftp 映射，回退直连',
  'wininet-invalid': '系统代理串解析不出 host:port',
  'wininet-unreadable': '系统代理注册表读取失败',
  'wininet-skipped-non-windows': '非 Windows 平台，不读取系统代理',
  'wininet-skipped-disabled': '测试 seam 要求跳过系统代理',
  'no-proxy': '未配置代理，直连',
}

function proxyEndpointOf(url: string | undefined): string | undefined {
  if (url === undefined) return undefined
  try {
    const parsed = new URL(url)
    const port = parsed.port !== '' ? parsed.port : parsed.protocol === 'https:' ? '443' : '80'
    return `${parsed.hostname}:${port}`
  } catch {
    // A string that made it this far is already normalized; keep the log line
    // free of it rather than echoing back something unparseable.
    return undefined
  }
}

/** Pure: one proxy string -> normalized http(s) URL, or undefined. */
export function normalizeProxyUrl(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  if (trimmed === undefined || trimmed === '') return undefined
  const candidate = SCHEME_PREFIX.test(trimmed) ? trimmed : `http://${trimmed}`
  try {
    const parsed = new URL(candidate)
    // A CONNECT tunnel only makes sense to an http(s) proxy endpoint; socks://
    // and friends need an agent this plugin deliberately does not depend on.
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined
    if (parsed.hostname === '') return undefined
    return parsed.toString()
  } catch {
    return undefined
  }
}

/** Pure: ProxyEnable + ProxyServer -> one http(s) URL, or the reason there is none. */
export function parseWinInetProxy(settings: WinInetProxySettings): { url?: string | undefined; reason: QuotaProxyReason } {
  if (settings.enable?.trim() !== '1') return { reason: 'wininet-disabled' }
  const server = settings.server?.trim()
  if (server === undefined || server === '') return { reason: 'wininet-disabled' }

  let value = server
  if (server.includes('=')) {
    // Per-protocol form: `http=127.0.0.1:8888;https=127.0.0.1:12450`. The
    // https mapping wins because the quota RPCs are https; a socks-only list is
    // an explicit "cannot help" rather than a parse failure.
    const byScheme = new Map<string, string>()
    for (const part of server.split(';')) {
      const separator = part.indexOf('=')
      if (separator < 0) continue
      const key = part.slice(0, separator).trim().toLowerCase()
      const mapped = part.slice(separator + 1).trim()
      if (key !== '' && mapped !== '' && !byScheme.has(key)) byScheme.set(key, mapped)
    }
    const picked = byScheme.get('https') ?? byScheme.get('http')
    if (picked === undefined) {
      const unsupported = ['socks', 'socks5', 'ftp'].some((scheme) => byScheme.has(scheme))
      return { reason: unsupported ? 'wininet-unsupported' : 'wininet-invalid' }
    }
    value = picked
  }

  const url = normalizeProxyUrl(value)
  if (url === undefined) return { reason: 'wininet-invalid' }
  return { url, reason: 'wininet-http' }
}

function makeResolution(
  url: string | undefined,
  source: QuotaProxySource,
  reason: QuotaProxyReason,
  fallbacks: QuotaProxyReason[],
): QuotaProxyResolution {
  const resolution: QuotaProxyResolution = { url, source, reason, fallbacks, detail: '' }
  resolution.detail = describeQuotaProxy(resolution)
  return resolution
}

/** Pure: the env -> WinINET -> direct priority chain. */
export function selectQuotaProxy(input: SelectQuotaProxyInput): QuotaProxyResolution {
  const envProxy = input.envProxy?.trim()
  const envUrl = normalizeProxyUrl(envProxy)
  if (envUrl !== undefined) return makeResolution(envUrl, 'env', 'env-http', [])

  // An empty env value is "not set", not a failed tier worth reporting.
  const fallbacks: QuotaProxyReason[] = envProxy === undefined || envProxy === '' ? [] : ['env-invalid']
  const system = input.system
  if (system?.via === 'disabled') return makeResolution(undefined, 'direct', 'wininet-skipped-disabled', fallbacks)
  if (system === undefined) {
    return makeResolution(undefined, 'direct', input.systemSkipped ?? 'wininet-skipped-non-windows', fallbacks)
  }
  if (system.failure !== undefined) return makeResolution(undefined, 'direct', 'wininet-unreadable', fallbacks)

  const parsed = parseWinInetProxy(system.settings ?? {})
  if (parsed.url !== undefined) return makeResolution(parsed.url, 'wininet', parsed.reason, fallbacks)
  return makeResolution(undefined, 'direct', parsed.reason, fallbacks)
}

/** RAW seam shape: `<enable>|<server>`, e.g. `1|127.0.0.1:12450`. */
function readRawSeam(raw: string): SystemProxyRead {
  const separator = raw.indexOf('|')
  const enable = separator < 0 ? raw.trim() : raw.slice(0, separator).trim()
  const server = separator < 0 ? undefined : raw.slice(separator + 1).trim()
  const settings: WinInetProxySettings = { enable }
  if (server !== undefined && server !== '') settings.server = server
  return { settings, via: 'raw' }
}

/**
 * Read layer: one child process, no cache, never rejects.
 *
 * `execFile` and not `execFileSync`: a synchronous spawn blocks the host's event
 * loop for 0.2-3 s on Windows (measured 2026-10-23, see src/agy/keepalive.ts),
 * and this read sits on the panel's polling path.
 */
export function readSystemProxyNow(): Promise<SystemProxyRead> {
  if (process.env[SYSTEM_PROXY_DISABLE_ENV]?.trim() === '1') return Promise.resolve({ via: 'disabled' })
  const raw = process.env[SYSTEM_PROXY_RAW_ENV]
  if (raw !== undefined && raw.trim() !== '') return Promise.resolve(readRawSeam(raw))
  if (process.platform !== 'win32') return Promise.resolve({})

  return new Promise<SystemProxyRead>((resolve) => {
    execFile(
      'reg.exe',
      ['query', WININET_KEY],
      { encoding: 'utf8', timeout: SYSTEM_PROXY_READ_TIMEOUT_MS, windowsHide: true },
      (error: ExecFileException | null, stdout: string) => {
        if (error !== null) {
          const failure = error as NodeJS.ErrnoException & { killed?: boolean; signal?: string }
          if (failure.killed === true || failure.signal === 'SIGTERM') {
            resolve({ failure: 'timeout' })
            return
          }
          // ENOENT (no reg.exe) and any other spawn-level error land here; the
          // numeric exit code path is the "reg ran and refused" case below.
          if (typeof failure.code !== 'number') {
            resolve({ failure: 'spawn' })
            return
          }
          resolve({ failure: 'exit' })
          return
        }
        const settings = parseRegQueryOutput(stdout)
        resolve(settings === undefined ? { failure: 'exit' } : { settings })
      },
    )
  })
}

/**
 * `reg query` prints one line per value:
 * `    ProxyEnable    REG_DWORD    0x1` / `    ProxyServer    REG_SZ    host:port`.
 */
function parseRegQueryOutput(stdout: string): WinInetProxySettings | undefined {
  const settings: WinInetProxySettings = {}
  let sawValue = false
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^\s*(ProxyEnable|ProxyServer)\s+REG_\w+\s+(.*)$/.exec(line)
    if (match === null) continue
    sawValue = true
    const name = match[1] as 'ProxyEnable' | 'ProxyServer'
    const value = (match[2] ?? '').trim()
    if (name === 'ProxyEnable') {
      // REG_DWORD prints as 0x1 / 0x0; the parse layer compares against '1'.
      settings.enable = value === '0x1' ? '1' : value === '0x0' ? '0' : value
    } else if (value !== '') {
      settings.server = value
    }
  }
  return sawValue ? settings : undefined
}

let cachedSystemProxy: SystemProxyRead | undefined
let cachedSystemProxyAt = 0
let systemProxyInFlight: Promise<SystemProxyRead> | undefined

/** Read layer + 30 s cache + single-flight, never rejects. */
export async function readSystemProxy(): Promise<SystemProxyRead> {
  if (cachedSystemProxy !== undefined && Date.now() - cachedSystemProxyAt < SYSTEM_PROXY_CACHE_TTL_MS) {
    return cachedSystemProxy
  }
  if (systemProxyInFlight !== undefined) return systemProxyInFlight

  const read = readSystemProxyNow().catch((): SystemProxyRead => ({ failure: 'spawn' }))
  systemProxyInFlight = read
  try {
    const result = await read
    cachedSystemProxy = result
    cachedSystemProxyAt = Date.now()
    return result
  } finally {
    if (systemProxyInFlight === read) systemProxyInFlight = undefined
  }
}

/** Test seam: drop the cached read (production has no call site). */
export function resetSystemProxyCache(): void {
  cachedSystemProxy = undefined
  cachedSystemProxyAt = 0
  systemProxyInFlight = undefined
}

let proxyWarn: ((message: string) => void) | undefined
let lastProxyLog = ''

/** Log sink; undefined restores the default `console.warn`. */
export function setQuotaProxyWarn(warn: ((message: string) => void) | undefined): void {
  proxyWarn = warn
  // T-10: reset the dedupe so a re-mounted host logs its first verdict again.
  if (warn === undefined) lastProxyLog = ''
}

/** Machine-readable one line: `source=<s> reason=<r>[ fallbacks=a,b][ proxy=host:port]`. */
export function describeQuotaProxy(resolution: QuotaProxyResolution): string {
  const parts = [`source=${resolution.source}`, `reason=${resolution.reason}`]
  if (resolution.fallbacks.length > 0) parts.push(`fallbacks=${resolution.fallbacks.join(',')}`)
  const endpoint = proxyEndpointOf(resolution.url)
  if (endpoint !== undefined) parts.push(`proxy=${endpoint}`)
  return redactText(parts.join(' '), PROXY_DETAIL_MAX_LENGTH)
}

/**
 * One log line per distinct verdict: the panel polls, so an unreadable registry
 * or a socks-only system proxy would otherwise write the same warning forever.
 */
function noteResolution(resolution: QuotaProxyResolution): QuotaProxyResolution {
  const line = `${QUOTA_PROXY_LOG_PREFIX} ${resolution.detail} (${REASON_TEXT[resolution.reason]})`
  if (line !== lastProxyLog) {
    lastProxyLog = line
    const warn = proxyWarn ?? ((message: string) => console.warn(message))
    warn(line)
  }
  return resolution
}

/**
 * Composition entry: `fetchQuotas` calls this once per real fetch.
 *
 * A usable env proxy keeps today's fast path: no registry read, no spawn.
 */
export async function resolveQuotaProxy(options?: { refresh?: boolean | undefined }): Promise<QuotaProxyResolution> {
  if (options?.refresh === true) resetSystemProxyCache()
  const envProxy = (process.env.HTTPS_PROXY ?? process.env.https_proxy)?.trim()
  const envUrl = normalizeProxyUrl(envProxy)
  if (envUrl !== undefined) return noteResolution(makeResolution(envUrl, 'env', 'env-http', []))

  const seamActive = process.env[SYSTEM_PROXY_DISABLE_ENV]?.trim() === '1'
    || (process.env[SYSTEM_PROXY_RAW_ENV]?.trim() ?? '') !== ''
  let system: SystemProxyRead | undefined
  let systemSkipped: QuotaProxyReason | undefined
  if (process.platform === 'win32' || seamActive) {
    system = await readSystemProxy()
  } else {
    systemSkipped = 'wininet-skipped-non-windows'
  }
  return noteResolution(selectQuotaProxy({ envProxy, system, systemSkipped }))
}
