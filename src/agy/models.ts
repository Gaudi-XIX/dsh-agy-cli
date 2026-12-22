import { resolveAgyExecutable, runProcess, type ProcessRequest, type ProcessResult } from './process.js'
import { prepareZeroMcpProbeEnv } from './probe-home.js'
import type { ModelConfig } from '../provider/config.js'
import { splitModelEffort } from './effort.js'
import {
  MODEL_DISCOVERY_EMPTY_CODE,
  MODEL_DISCOVERY_FAILED_CODE,
  MODEL_DISCOVERY_OUTPUT_LIMIT_CODE,
  MODEL_DISCOVERY_TIMEOUT_CODE,
  type ModelDiscoveryErrorCode,
} from '../provider/error-codes.js'

export type { ModelDiscoveryErrorCode } from '../provider/error-codes.js'

export const DEFAULT_MODEL_DISCOVERY_TTL_MS = 5 * 60_000
export const DEFAULT_MODEL_DISCOVERY_TIMEOUT_MS = 10_000
export const MAX_MODEL_DISCOVERY_OUTPUT_BYTES = 1 * 1024 * 1024
export const DEFAULT_MODEL_DISCOVERY_COOLDOWN_BASE_MS = 30_000
export const DEFAULT_MODEL_DISCOVERY_COOLDOWN_MAX_MS = 300_000

const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:+@/-]{0,255}$/
const MAX_MODEL_DISPLAY_LENGTH = 512

export type ModelDiscoverySource = 'discovered' | 'merged' | 'cache' | 'fallback'

export interface AgyModelDiscoveryResult {
  models: readonly ModelConfig[]
  source: ModelDiscoverySource
  stale: boolean
  warning?: string
  warningCode?: ModelDiscoveryErrorCode
}

export type AgyModelDiscoveryCommand = (request: ProcessRequest) => Promise<ProcessResult>

export interface AgyModelDiscoveryCallOptions {
  /**
   * Force a real re-discovery: skip the TTL cache and the failure-cooldown
   * hit. Single-flight, cache writes and failure recording keep their usual
   * semantics; a forced call shares an already forced in-flight refresh but
   * never settles for an in-flight non-forced (warm-up) result.
   */
  force?: boolean
}

export interface AgyModelDiscoveryOptions {
  executable?: string
  ttlMs?: number
  timeoutMs?: number
  maxOutputBytes?: number
  cooldownBaseMs?: number
  cooldownMaxMs?: number
  negativeTtlMs?: number
  runCommand?: AgyModelDiscoveryCommand
  now?: () => number
}

interface CachedModels {
  models: readonly ModelConfig[]
  expiresAt: number
}

interface FailureSnapshot {
  models: readonly ModelConfig[]
  source: 'fallback' | 'cache'
  stale: true
  warning: string
  warningCode: ModelDiscoveryErrorCode
  expiresAt: number
}

interface FailureState {
  consecutiveFailures: number
  lastFailureAt: number
  cooldownUntil: number
  snapshot: FailureSnapshot
}

class ModelDiscoveryFailure extends Error {
  constructor(message: string, readonly code: ModelDiscoveryErrorCode) {
    super(message)
    this.name = 'ModelDiscoveryFailure'
  }
}

function isSuccessful(result: ProcessResult): boolean {
  return result.termination === 'completed' && result.exitCode === 0
}

function warningOf(error: unknown): { message: string; code: ModelDiscoveryErrorCode } {
  if (error instanceof ModelDiscoveryFailure) return { message: error.message, code: error.code }
  return { message: 'AGY model discovery failed', code: MODEL_DISCOVERY_FAILED_CODE }
}

function metadataValue<T extends keyof ModelConfig>(
  preferred: ModelConfig,
  fallback: ModelConfig | undefined,
  key: T,
): ModelConfig[T] | undefined {
  const preferredValue = preferred[key]
  if (preferredValue !== undefined) return preferredValue
  return fallback?.[key]
}

function effortTokensOf(model: ModelConfig): string[] {
  const tokens = (model.efforts ?? []).filter(effort => effort !== 'max')
  const { effort } = splitModelEffort(model.id)
  if (effort !== undefined && effort !== 'max' && !tokens.includes(effort)) tokens.push(effort)
  return tokens
}

function collectEffortsByBase(models: readonly ModelConfig[]): Map<string, string[]> {
  const result = new Map<string, string[]>()
  for (const model of models) {
    const { base } = splitModelEffort(model.id)
    const key = base.toLowerCase()
    const list = result.get(key) ?? []
    for (const effort of effortTokensOf(model)) {
      if (!list.includes(effort)) list.push(effort)
    }
    result.set(key, list)
  }
  return result
}

/** Merge explicit configuration first, then add AGY-discovered models. Normalizes base ids, dedupes and accumulates efforts. */
export function mergeModelCatalog(
  configured: readonly ModelConfig[],
  discovered: readonly ModelConfig[],
): readonly ModelConfig[] {
  const discoveredByBase = new Map<string, ModelConfig>()
  for (const model of discovered) {
    const { base } = splitModelEffort(model.id)
    const key = base.toLowerCase()
    if (!discoveredByBase.has(key)) discoveredByBase.set(key, { ...model, id: base })
  }
  const configuredEfforts = collectEffortsByBase(configured)
  const discoveredEfforts = collectEffortsByBase(discovered)
  const merged: ModelConfig[] = []
  const seen = new Set<string>()

  for (const configuredModel of configured) {
    const { base } = splitModelEffort(configuredModel.id)
    const key = base.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const discoveredModel = discoveredByBase.get(key)
    const model: ModelConfig = { id: base }
    const name = metadataValue(configuredModel, discoveredModel, 'name')
    const description = metadataValue(configuredModel, discoveredModel, 'description')
    const contextWindow = metadataValue(configuredModel, discoveredModel, 'contextWindow')
    if (name !== undefined) model.name = name
    if (description !== undefined) model.description = description
    if (contextWindow !== undefined) model.contextWindow = contextWindow
    const efforts = [...new Set([...(configuredEfforts.get(key) ?? []), ...(discoveredEfforts.get(key) ?? [])])]
    if (efforts.length > 0) model.efforts = efforts
    merged.push(model)
  }

  for (const [key, discoveredModel] of discoveredByBase) {
    if (seen.has(key)) continue
    seen.add(key)
    const model: ModelConfig = { ...discoveredModel }
    const efforts = discoveredEfforts.get(key) ?? []
    if (efforts.length > 0) model.efforts = efforts
    merged.push(model)
  }
  return merged
}

/** Parse the tab-separated, non-interactive output of `agy models`; dedupes base ids and accumulates AGY-declared efforts. */
export function parseAgyModels(output: string): ModelConfig[] {
  const models: ModelConfig[] = []
  const seen = new Set<string>()
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.length === 0) continue
    const fields = line.split(/\t+/)
    const id = fields.shift()?.trim() ?? ''
    const display = fields.join(' ').trim()
    if (!MODEL_ID_PATTERN.test(id) || seen.has(id)) continue
    const { base: baseId, effort } = splitModelEffort(id)
    // Header rows: "ID\tDisplay Name" and any case/column-naming variant of it
    // must not become a phantom catalog entry. A real model id carries a dot
    // or a digit-bearing version segment; a header word like MODEL does not.
    const headerRow = /display|name/i.test(display)
      && (id.toLowerCase() === 'id' || !/[.\d]/.test(id))
    if (headerRow) continue
    if (display.length > MAX_MODEL_DISPLAY_LENGTH || /[\u0000-\u001f\u007f]/.test(display)) continue
    seen.add(id)
    const existing = models.find(model => model.id.toLowerCase() === baseId.toLowerCase())
    if (existing !== undefined) {
      if (effort !== undefined && effort !== 'max') {
        const efforts = existing.efforts === undefined ? [] : [...existing.efforts]
        if (!efforts.includes(effort)) efforts.push(effort)
        existing.efforts = efforts
      }
      continue
    }
    // Preserve display but normalize id to base for DSH reasoningEffort split
    // Handle displays like "Gemini 3.1 Pro (High)" or "Gemini 3.7 Flash - High"
    const strippedDisplay = display
      .replace(/\s*[\(\[]\s*(?:low|medium|high|xhigh|max)\s*[\)\]]\s*$/i, '')
      .replace(/(?:\s+|-)(?:low|medium|high|xhigh|max)\s*$/i, '')
      .trim()
    const normalized: ModelConfig = display.length === 0 ? { id: baseId } : { id: baseId, name: strippedDisplay.length === 0 ? baseId : strippedDisplay }
    if (effort !== undefined && effort !== 'max') normalized.efforts = [effort]
    models.push(normalized)
  }
  return models
}

/**
 * Discover AGY models without invoking a model request. Results are kept in
 * memory only. A refresh is single-flight (concurrent callers share one spawn),
 * while consecutive failures are tracked in failureState: an exponential
 * cooldown plus a negative-cache snapshot bounded by the same window stops the
 * per-round `agy models` re-spawn loop. A success clears the failure state.
 */
export class AgyModelDiscovery {
  private readonly executable: string | undefined
  private readonly ttlMs: number
  private readonly timeoutMs: number
  private readonly maxOutputBytes: number
  private readonly cooldownBaseMs: number
  private readonly cooldownMaxMs: number
  private readonly negativeTtlMs: number | undefined
  private readonly runCommand: AgyModelDiscoveryCommand
  private readonly now: () => number
  private cache: CachedModels | undefined
  private failureState: FailureState | undefined
  private inFlight: Promise<AgyModelDiscoveryResult> | undefined
  private forceInFlight: Promise<AgyModelDiscoveryResult> | undefined
  private generation = 0

  constructor(options: AgyModelDiscoveryOptions = {}) {
    this.executable = options.executable?.trim() === '' ? undefined : options.executable?.trim()
    this.ttlMs = options.ttlMs ?? DEFAULT_MODEL_DISCOVERY_TTL_MS
    this.timeoutMs = options.timeoutMs ?? DEFAULT_MODEL_DISCOVERY_TIMEOUT_MS
    this.maxOutputBytes = Math.min(options.maxOutputBytes ?? MAX_MODEL_DISCOVERY_OUTPUT_BYTES, MAX_MODEL_DISCOVERY_OUTPUT_BYTES)
    this.cooldownBaseMs = options.cooldownBaseMs ?? DEFAULT_MODEL_DISCOVERY_COOLDOWN_BASE_MS
    this.cooldownMaxMs = options.cooldownMaxMs ?? DEFAULT_MODEL_DISCOVERY_COOLDOWN_MAX_MS
    this.negativeTtlMs = options.negativeTtlMs
    this.runCommand = options.runCommand ?? runProcess
    this.now = options.now ?? Date.now
  }

  /**
   * Read-only cache probe for serving paths that must not wait: returns the
   * cached result while the TTL is still open, otherwise undefined. Never
   * spawns, never writes the cache, never touches the failure state or the
   * in-flight promises.
   */
  peekCatalog(): AgyModelDiscoveryResult | undefined {
    if (this.cache === undefined || this.cache.expiresAt <= this.now()) return undefined
    return { models: this.cache.models, source: 'cache', stale: false }
  }

  async discover(configured: readonly ModelConfig[], options?: AgyModelDiscoveryCallOptions): Promise<AgyModelDiscoveryResult> {
    const force = options !== undefined && options.force === true
    const currentTime = this.now()
    if (!force && this.cache !== undefined && this.cache.expiresAt > currentTime) {
      return { models: this.cache.models, source: 'cache', stale: false }
    }
    const failure = this.failureState
    if (!force && failure !== undefined && failure.cooldownUntil > currentTime) {
      // Negative cache hit: the cooldown window and snapshot.expiresAt are the
      // same clock, so no gap can re-spawn `agy models` before the window ends.
      const { models, source, stale, warning, warningCode } = failure.snapshot
      return {
        models,
        source,
        stale,
        ...(warning === undefined ? {} : { warning }),
        ...(warningCode === undefined ? {} : { warningCode }),
      }
    }
    if (force) {
      // A forced call must not settle for an in-flight warm-up result: wait
      // for it, then run its own refresh. Concurrent forced calls share one
      // forced refresh so repeated clicks cannot spawn without bound.
      if (this.forceInFlight !== undefined) return this.forceInFlight
      const forced = (async (): Promise<AgyModelDiscoveryResult> => {
        if (this.inFlight !== undefined) {
          try {
            await this.inFlight
          } catch {
            // A prior refresh failure must not abort the forced one.
          }
        }
        const refresh = this.refresh(configured, ++this.generation)
        this.inFlight = refresh
        try {
          return await refresh
        } finally {
          if (this.inFlight === refresh) this.inFlight = undefined
        }
      })()
      this.forceInFlight = forced
      try {
        return await forced
      } finally {
        if (this.forceInFlight === forced) this.forceInFlight = undefined
      }
    }
    // inFlight only collapses concurrent refreshes into one spawn; it does not
    // remember failures across rounds (that is failureState's job).
    if (this.inFlight !== undefined) return this.inFlight

    const refresh = this.refresh(configured, ++this.generation)
    this.inFlight = refresh
    try {
      return await refresh
    } finally {
      if (this.inFlight === refresh) this.inFlight = undefined
    }
  }

  private async refresh(configured: readonly ModelConfig[], generation: number): Promise<AgyModelDiscoveryResult> {
    try {
      const request: ProcessRequest = {
        executable: resolveAgyExecutable(this.executable),
        args: ['models'],
        timeoutMs: this.timeoutMs,
        maxStdoutBytes: this.maxOutputBytes,
        maxStderrBytes: this.maxOutputBytes,
        windowsNoConsole: true,
        // Probe-only spawn: run against a zero-MCP probe home so `agy models`
        // does not fork every user-configured MCP server and hook.
        env: prepareZeroMcpProbeEnv(),
      }
      const result = await this.runCommand(request)
      if (!isSuccessful(result)) {
        const code = result.termination === 'timeout'
          ? MODEL_DISCOVERY_TIMEOUT_CODE
          : result.termination === 'output-limit'
            ? MODEL_DISCOVERY_OUTPUT_LIMIT_CODE
            : MODEL_DISCOVERY_FAILED_CODE
        throw new ModelDiscoveryFailure(
          code === MODEL_DISCOVERY_TIMEOUT_CODE
            ? 'AGY model discovery command timed out'
            : code === MODEL_DISCOVERY_OUTPUT_LIMIT_CODE
              ? 'AGY model discovery output exceeded its limit'
              : 'AGY model discovery command failed',
          code,
        )
      }
      const discovered = parseAgyModels(result.stdoutLines.join('\n'))
      if (discovered.length === 0) throw new ModelDiscoveryFailure(
        'AGY model discovery returned no usable models',
        MODEL_DISCOVERY_EMPTY_CODE,
      )
      const models = mergeModelCatalog(configured, discovered)
      // A stale generation (e.g. a warm-up finishing after a forced refresh)
      // must not overwrite the newer cached result.
      if (generation === this.generation) {
        this.cache = {
          models,
          expiresAt: this.now() + this.ttlMs,
        }
        this.failureState = undefined
      }
      return {
        models,
        source: configured.length === 0 ? 'discovered' : 'merged',
        stale: false,
      }
    } catch (error) {
      const warning = warningOf(error)
      const result: AgyModelDiscoveryResult = this.cache !== undefined
        ? {
          models: this.cache.models,
          source: 'cache',
          stale: true,
          warning: warning.message,
          warningCode: warning.code,
        }
        : {
          models: configured,
          source: 'fallback',
          stale: true,
          warning: warning.message,
          warningCode: warning.code,
        }
      if (generation === this.generation) this.recordFailure(result)
      return result
    }
  }

  /** Consecutive failures back off exponentially (BASE*2^(n-1), capped at MAX).
   * The negative snapshot lives for exactly the cooldown window, so the spawn
   * loop cannot reappear when a TTL expires before the cooldown does. */
  private recordFailure(result: AgyModelDiscoveryResult): void {
    const now = this.now()
    const consecutiveFailures = (this.failureState?.consecutiveFailures ?? 0) + 1
    const backoff = Math.min(this.cooldownBaseMs * 2 ** (consecutiveFailures - 1), this.cooldownMaxMs)
    const windowMs = this.negativeTtlMs ?? backoff
    const cooldownUntil = now + windowMs
    this.failureState = {
      consecutiveFailures,
      lastFailureAt: now,
      cooldownUntil,
      snapshot: {
        models: result.models,
        source: result.source === 'cache' ? 'cache' : 'fallback',
        stale: true,
        warning: result.warning ?? 'AGY model discovery failed',
        warningCode: result.warningCode ?? MODEL_DISCOVERY_FAILED_CODE,
        expiresAt: cooldownUntil,
      },
    }
  }
}
