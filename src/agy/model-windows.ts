// Reads the Antigravity provider's own model catalog and reports each model's
// context window.
//
// Why this exists: the host refuses a model switch with
// "no context capacity for <model>; configure contextWindow on that adapter
// model" when the adapter model declares no window. The window is a fact about
// the model, not about this host — and the provider states it: the catalog
// entry carries `maxTokens` (the combined input+output context) alongside
// `maxOutputTokens`. Hand-writing the number in the profile config is how the
// value drifted from the service (a hand-written 1000000 against a real
// 1048576), and a wrong number in either direction breaks context compaction.
//
// The id the host config uses is the base id (`gemini-4-hydrogen`), while the
// catalog lists one entry per effort tier (`gemini-4-hydrogen-high`). The
// mapping therefore goes through the base id: every tier of one model shares
// the base's window, and the catalog's per-tier values agree.
//
// The catalog is a live account-scoped list: an id absent from it (a model
// the provider no longer serves under that name) has no window to report, and
// no value is guessed for it.
import { readKeyringBlob } from './keepalive.js'
import { resolveQuotaProxy } from './quota-proxy.js'
import { fetchHttpsThroughHttpProxy } from './provider-http.js'
import { splitModelEffort } from './effort.js'
import { applyProviderContextWindow, providerWindowFor, type ModelCatalogEntry } from '../provider/config.js'

// The window map is this module's, the id resolution is not: `providerWindowFor`
// lives beside `applyProviderContextWindow` so the switch check, the adapter's
// catalog merge and the panel share one answer per model.
export { providerWindowFor }

export const PROVIDER_CATALOG_ENDPOINT = 'https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels'

/**
 * How long a fetched catalog stays usable before the next fetch.
 *
 * The value is the one this module has carried since it landed; nothing on
 * disk records who picked it or from what observation, so it is the current
 * setting rather than a derived figure (the provenance gap is registered in
 * `2026-12-20-feature-agy-provider-context-window/apply-summary.md`). What the
 * value is *for* — one fetch serves every caller until it expires — is locked
 * by `tests/model-windows.test.mjs`.
 */
export const PROVIDER_WINDOW_TTL_MS = 10 * 60_000

/** One catalog entry as the provider sends it. */
interface ProviderCatalogEntry {
  displayName?: string
  maxTokens?: number
  maxOutputTokens?: number
  disabled?: boolean
}

export interface ProviderModelWindow {
  /** Base model id, effort suffix stripped. */
  id: string
  /** Combined input+output context, as the provider reports it. */
  contextWindow: number
  /** Provider display name, when it sent one. */
  name?: string | undefined
}

export interface ProviderCatalogResult {
  windows: readonly ProviderModelWindow[]
  /** Why the catalog is empty, when it is. */
  error?: string | undefined
}

function isUsableWindow(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

/**
 * Map a catalog payload to one window per base id.
 *
 * A base id can appear several times (one entry per effort tier). The tiers
 * of one model must agree on the window; when they disagree the largest wins,
 * because the host's compaction check is about whether the request fits at
 * all, and the larger window is the one that model was actually served with.
 */
export function parseProviderCatalog(payload: unknown): readonly ProviderModelWindow[] {
  const models = (payload as { models?: Record<string, ProviderCatalogEntry> } | null | undefined)?.models
  if (models === undefined || models === null || typeof models !== 'object') return []
  const byBase = new Map<string, ProviderModelWindow>()
  for (const [id, entry] of Object.entries(models)) {
    if (!isUsableWindow(entry?.maxTokens)) continue
    const { base } = splitModelEffort(id)
    const key = base.toLowerCase()
    const known = byBase.get(key)
    if (known === undefined) {
      byBase.set(key, {
        id: base,
        contextWindow: entry.maxTokens,
        ...(typeof entry.displayName === 'string' && entry.displayName.length > 0 ? { name: entry.displayName } : {}),
      })
      continue
    }
    if (entry.maxTokens > known.contextWindow) {
      known.contextWindow = entry.maxTokens
    }
  }
  return [...byBase.values()]
}

/**
 * The catalog result for one payload: the windows it carries, or the reason it
 * carries none.
 *
 * A payload with no window is reported as an error, not as an empty success:
 * the caller reads a missing window as "not declared" and leaves configured
 * values alone, so an empty payload must not look like a provider that
 * answered "no windows for anything".
 */
export function providerCatalogResult(payload: unknown): ProviderCatalogResult {
  const windows = parseProviderCatalog(payload)
  if (windows.length === 0) {
    return { windows: [], error: 'provider catalog carried no model with a context window' }
  }
  return { windows }
}

/**
 * Fetch the provider catalog. Returns an empty window list with an error
 * string on any failure: the caller treats a missing window as "not declared"
 * and leaves the configured value alone.
 */
export async function fetchProviderModelWindows(options: { token?: string | undefined } = {}): Promise<ProviderCatalogResult> {
  let accessToken = options.token
  if (accessToken === undefined) {
    const blob = await readKeyringBlob()
    accessToken = blob.accessToken ?? undefined
  }
  if (accessToken === undefined || accessToken.length === 0) {
    return { windows: [], error: 'no access token in keyring' }
  }
  try {
    const proxy = await resolveQuotaProxy()
    const payload = await fetchHttpsThroughHttpProxy(
      PROVIDER_CATALOG_ENDPOINT,
      accessToken,
      proxy.url,
      '{}',
    )
    return providerCatalogResult(payload)
  } catch (error) {
    return { windows: [], error: error instanceof Error ? error.message : String(error) }
  }
}

interface WindowCache {
  windows: ReadonlyMap<string, number>
  fetchedAt: number
  error?: string | undefined
}

let cache: WindowCache | undefined
let inFlight: Promise<WindowCache> | undefined

function cacheOf(result: ProviderCatalogResult, at: number): WindowCache {
  const windows = new Map<string, number>()
  for (const entry of result.windows) windows.set(entry.id.toLowerCase(), entry.contextWindow)
  return { windows, fetchedAt: at, error: result.error }
}

export interface ProviderWindowQuery {
  /** Bypass the TTL cache and any fetch already in flight. */
  force?: boolean | undefined
  /** Catalog fetch; defaults to the provider HTTP call. */
  fetch?: (() => Promise<ProviderCatalogResult>) | undefined
  /** Clock behind the TTL; defaults to `Date.now`. */
  now?: (() => number) | undefined
}

/**
 * The provider's current windows, by base model id (lowercased).
 *
 * One fetch serves every caller inside the TTL: the model switch path asks for
 * a window on every resolve, and the panel asks on every poll. A fetch in
 * flight is joined rather than repeated.
 */
export async function providerModelWindows(options: ProviderWindowQuery = {}): Promise<WindowCache> {
  const now = options.now ?? Date.now
  const fetchCatalog = options.fetch ?? (() => fetchProviderModelWindows())
  if (options.force !== true && cache !== undefined && now() - cache.fetchedAt < PROVIDER_WINDOW_TTL_MS) {
    return cache
  }
  if (inFlight !== undefined && options.force !== true) return inFlight
  const run = fetchCatalog().then((result) => {
    const next = cacheOf(result, now())
    cache = next
    return next
  }).catch((error: unknown) => {
    const next: WindowCache = {
      windows: new Map(),
      fetchedAt: now(),
      error: error instanceof Error ? error.message : String(error),
    }
    cache = next
    return next
  })
  // Clearing the in-flight slot on settle is what lets the TTL expire: a slot
  // left holding a resolved promise would answer every later call with the
  // catalog it fetched once, and the 10-minute window would never reopen.
  void run.finally(() => { if (inFlight === run) inFlight = undefined })
  inFlight = run
  return run
}

/**
 * Last fetched windows, without starting a fetch.
 *
 * The panel polls `/status` and the host enumerates the model list; neither
 * may wait on the provider's HTTP round trip. The adapter's model resolution
 * is what fills the cache — after a turn or a model switch the panel reads
 * the same numbers the switch check used.
 */
export function peekProviderModelWindows(): ReadonlyMap<string, number> {
  return cache?.windows ?? new Map()
}

/**
 * The catalog with each model's window taken from the provider.
 *
 * The panel and the host's model list show the same window the switch check
 * uses, so a model the provider serves never renders as "no contextWindow
 * declared" just because the profile config did not spell the number out.
 * Reads the cache only; a cold cache leaves the entries untouched.
 */
export async function applyProviderWindows(
  entries: readonly ModelCatalogEntry[],
): Promise<ModelCatalogEntry[]> {
  const windows = peekProviderModelWindows()
  if (windows.size === 0) return entries as ModelCatalogEntry[]
  return applyProviderContextWindow(entries, windows)
}
