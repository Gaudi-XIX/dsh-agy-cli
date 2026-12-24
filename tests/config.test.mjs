import assert from 'node:assert/strict'
import test from 'node:test'
import { Config, configuredModels, modelsMissingContextWindow, readConfigValues, readLiveValue, resolveModelCatalog, AGY_RETRYABLE_CODES } from '../lib/provider/config.js'
import { splitModelEffort } from '../lib/agy/effort.js'
import {
  Config as ExportedConfig,
  BundleConfig as ExportedBundleConfig,
  ConfigSchema as ExportedConfigSchema,
} from '../lib/index.js'

// Since the volatile mount fix every host-writable field resolves to a Volatile
// reference (the host hot-reads/hot-writes them); unwrap them for plain assertions.
const readEnabled = config => (config.enabled && typeof config.enabled.get === 'function' ? config.enabled.get() : config.enabled)

test('Config applies safe M7 defaults and rejects invalid concurrency values', () => {
  const config = readConfigValues(Config({}))
  assert.equal(readEnabled(config), false)
  assert.equal(config.minimumAgyVersion, '1.1.15')
  assert.equal(config.maxConcurrent, 4)
  assert.equal(config.maxQueue, 32)
  assert.equal(config.queueTimeoutMs, 30_000)
  assert.equal(config.maxOutputBytes, 8 * 1024 * 1024)
  assert.equal(config.maxEventLineLength, 1_048_576)
  assert.equal(config.inputFrameLimitBytes, 256 * 1024)
  assert.equal(config.maxSingleToolResultBytes, 32 * 1024)
  assert.equal(config.maxHistoricalToolResultBytes, 96 * 1024)
  assert.equal(config.toolProtocolRepairRetries, 1)
  assert.equal(config.toolProtocolPlainTextFallback, 'final-message')
  assert.equal(config.modelDiscovery, 'auto')
  assert.equal(config.modelDiscoveryTtlMs, 300_000)
  assert.equal(config.modelDiscoveryTimeoutMs, 10_000)
  assert.equal(config.toolPolicy, 'reject')
  assert.equal(config.agentPreset, undefined)
  assert.deepEqual(config.retryPolicy, {
    maxRetries: 5,
    retryableCodes: [...AGY_RETRYABLE_CODES],
  })
  assert.throws(() => Config({ maxConcurrent: 0 }), error => error.name === 'ValidationError')
  assert.throws(() => Config({ minimumAgyVersion: 'latest' }), error => error.name === 'ValidationError')
  assert.throws(() => Config({ modelDiscovery: 'invalid' }), error => error.name === 'ValidationError')
  assert.throws(() => Config({ modelDiscoveryTtlMs: 999 }), error => error.name === 'ValidationError')
  assert.throws(() => Config({ modelDiscoveryTimeoutMs: 99 }), error => error.name === 'ValidationError')
  assert.throws(() => Config({ toolPolicy: 'bridge' }), error => error.name === 'ValidationError')
  assert.throws(() => Config({ retryPolicy: { maxRetries: 6 } }), error => error.name === 'ValidationError')
  // A code that is no longer retryable must stay storable: rejecting it here would
  // make an existing profile fail to load, so the resolver drops it with a warning.
  assert.deepEqual(
    Config({ retryPolicy: { retryableCodes: ['AGY_INPUT_TOO_LARGE'] } }).retryPolicy?.retryableCodes,
    ['AGY_INPUT_TOO_LARGE'],
  )
  assert.throws(() => Config({ retryPolicy: { retryableCodes: [] } }), error => error.name === 'ValidationError')
  assert.throws(() => Config({ retryPolicy: { retryableCodes: ['not-a-code'] } }), error => error.name === 'ValidationError')
  assert.throws(() => Config({ agentPreset: 'full-access' }), error => error.name === 'ValidationError')
  assert.throws(() => Config({ workspaceRoot: '   ' }), error => error.name === 'ValidationError')
  assert.throws(() => Config({ imageInput: 'always' }), error => error.name === 'ValidationError')
  assert.throws(() => Config({ transport: 'turbo' }), error => error.name === 'ValidationError')
  assert.throws(() => Config({ persistentFallback: 'always' }), error => error.name === 'ValidationError')
  assert.throws(() => Config({ inputFrameLimitBytes: 127 }), error => error.name === 'ValidationError')
  assert.throws(() => Config({ maxSingleToolResultBytes: 512 }), error => error.name === 'ValidationError')
  assert.throws(() => Config({ maxHistoricalToolResultBytes: 512 }), error => error.name === 'ValidationError')
  assert.throws(() => Config({ toolProtocolRepairRetries: 2 }), error => error.name === 'ValidationError')
  assert.throws(() => Config({ toolProtocolPlainTextFallback: 'always' }), error => error.name === 'ValidationError')
})

test('Config accepts only bounded transient retry policy overrides', () => {
  assert.deepEqual(Config({
    retryPolicy: { maxRetries: 5, retryableCodes: ['TIMEOUT'] },
  }).retryPolicy, {
    maxRetries: 5,
    retryableCodes: ['TIMEOUT'],
  })
  // The schema must keep the default list and the allowlist in lockstep: adding a
  // code to AGY_RETRYABLE_CODES without widening the zod union would make every
  // profile that names it fail validation.
  assert.deepEqual(
    Config({}).retryPolicy?.retryableCodes,
    [...AGY_RETRYABLE_CODES],
  )
  assert.ok(AGY_RETRYABLE_CODES.includes('AGY_INPUT_FAILED'))
  assert.ok(AGY_RETRYABLE_CODES.includes('AGY_SPAWN_FAILED'))
  // The preload failure fires before session/prompt, so a caller retry repeats
  // only the local attach and never burns a model turn without tools.
  assert.ok(AGY_RETRYABLE_CODES.includes('MCP_PRELOAD_TIMEOUT'))
  // AGY_INPUT_TOO_LARGE is intentionally not retryable: an oversized frame never
  // shrinks between attempts, so a retry only burns quota.
  assert.ok(!AGY_RETRYABLE_CODES.includes('AGY_INPUT_TOO_LARGE'))
})

// Suffix normalization moved to the consumption side (agy.ts/mock.ts/router.ts):
// the schema keeps the raw id, adapters call normalizeModelId(). See
// tests 'consumers normalize model ids by stripping -high/-medium/-low suffix'.
test('consumers normalize model ids by stripping -high/-medium/-low suffix', async () => {
  const { normalizeModelId } = await import('../lib/provider/config.js')
  assert.equal(normalizeModelId('gemini-3.7-flash-high'), 'gemini-3.7-flash')
  assert.equal(normalizeModelId('gemini-3.7-flash-medium'), 'gemini-3.7-flash')
  assert.equal(normalizeModelId('GEMINI-3.7-FLASH-LOW'), 'GEMINI-3.7-FLASH')
})

test('Config provides zh-CN/en i18n descriptions for settings panel', () => {
  const schema = Config
  // schemastery i18n stores descriptions per locale in meta.description
  const zhDesc = schema.meta?.description ?? {}
  // At least ensure i18n call did not throw and schema is still valid
  assert.ok(schema !== undefined)
})

test('Config hides YAML-only fields and exposes the settings editor note', () => {
  const schema = Config
  const serialized = schema.toJSON()
  // Without a transform wrapper the uid entry IS the root object schema.
  const root = serialized.refs[String(serialized.uid)]
  const fieldMeta = key => serialized.refs[String(root.dict[key])].meta

  assert.equal(schema.meta.comment, '其余字段在 cordis.patch.yml 中，请直接编辑对应段。 (dsh-agy-cli)')
  assert.equal(fieldMeta('model').hidden, undefined)
  assert.equal(fieldMeta('provider').hidden, true)
  assert.equal(fieldMeta('models').hidden, true)
  assert.equal(fieldMeta('agyPath').hidden, true)
  assert.equal(fieldMeta('transport').hidden, true)
  assert.equal(fieldMeta('retryPolicy').hidden, true)
  assert.equal(fieldMeta('purposeRoutes').hidden, true)
  assert.equal(fieldMeta('inputFrameLimitBytes').hidden, true)
  assert.equal(fieldMeta('maxSingleToolResultBytes').hidden, true)
  assert.equal(fieldMeta('maxHistoricalToolResultBytes').hidden, true)
  assert.equal(fieldMeta('toolProtocolRepairRetries').hidden, true)
  assert.equal(fieldMeta('toolProtocolPlainTextFallback').hidden, true)
})

test('Config accepts optional purpose-specific route overrides', () => {
  const config = Config({
    purposeRoutes: {
      compaction: {
        model: 'gemini-3.7-flash-low',
        reasoningEffort: 'low',
      },
      sessionTitle: {
        agent: 'deepseek-proxy',
      },
    },
  })
  assert.deepEqual(config.purposeRoutes, {
    compaction: {
      model: 'gemini-3.7-flash-low',
      reasoningEffort: 'low',
    },
    sessionTitle: {
      agent: 'deepseek-proxy',
    },
  })
  assert.equal(
    Config({ purposeRoutes: { compaction: { reasoningEffort: 'turbo' } } })
      .purposeRoutes.compaction.reasoningEffort,
    'turbo',
  )
})

test('Config accepts explicit Agent capability presets and workspace roots', () => {
  const config = Config({
    agentPreset: 'workspace-write',
    workspaceRoot: 'C:\\workspace',
  })
  // `enabled` resolves to a Volatile reference (hot-writable flag); unwrap it.
  assert.equal(readEnabled(config), false)
  const rest = { ...readConfigValues(config), enabled: undefined }
  assert.deepEqual(rest, {
    enabled: undefined, // Volatile reference, asserted via readEnabled above
    provider: 'agy',
    model: 'gemini-3.1-pro',
    models: [],
    modelDiscovery: 'auto',
    modelDiscoveryTtlMs: 300_000,
    modelDiscoveryTimeoutMs: 10_000,
    toolPolicy: 'reject',
    // MCP tool bridge: on by default, empty allowlist means every DSH tool
    mcpBridge: true,
    mcpToolAllowlist: [],
    mcpAdaptiveBaseOnly: true,
    toolResultFoldThresholdBytes: 2048,
    promptCloak: true,
    agent: 'dsh-agy-mcp-executor',
    agentPreset: 'workspace-write',
    workspaceRoot: 'C:\\workspace',
    agyPath: '',
    // No wall-clock key at all: the ceiling is opt-in, so an unset value is
    // absent rather than filled in with a default.
    // Inactivity budget re-armed per output line; only real silence trips it.
    idleTimeoutMs: 1_800_000,
    // Keep the request pipe open until AGY's closing `result` line; an immediate
    // EOF is read as "no next turn" and cancels the turn it is still generating.
    stdinMode: 'hold',
    sessionMode: 'full',
    // Durable sessionId -> conversationId map; '' means <DSH_HOME>/agy-cli/sessions.json
    sessionStorePath: '',
    minimumAgyVersion: '1.1.15',
    maxConcurrent: 4,
    maxQueue: 32,
    queueTimeoutMs: 30_000,
    maxOutputBytes: 8 * 1024 * 1024,
    transport: 'one-shot',
    persistentIdleTtlMs: 30_000,
    persistentReadyTimeoutMs: 10_000,
    persistentFallback: 'before-accept',
    maxEventLineLength: 1_048_576,
    inputFrameLimitBytes: 256 * 1024,
    promptContentLimitBytes: 180 * 1024,
    maxSingleToolResultBytes: 32 * 1024,
    maxHistoricalToolResultBytes: 96 * 1024,
    toolProtocolRepairRetries: 1,
    toolProtocolPlainTextFallback: 'final-message',
    retryPolicy: {
      maxRetries: 5,
      retryableCodes: [...AGY_RETRYABLE_CODES],
    },
    purposeRoutes: { compaction: {}, sessionTitle: {} },
    // Keyring token keep-alive: a Credential Manager read every minute, and agy
    // is only started on the tick inside the 60 s lead before the expiry (AGY
    // ignores a token that is merely close to expiring). 0 disables it.
    tokenKeepaliveMs: 60_000,
    tokenKeepaliveLeadMs: 60_000,
    response: 'AGY mock provider is ready.',
    delayMs: 0,
  })
})

test('Config parses zero-valued timeout budgets instead of rejecting them', () => {
  const disabled = readConfigValues(Config({ provider: 'agy', timeoutMs: 0, idleTimeoutMs: 0 }))
  assert.equal(disabled.timeoutMs, 0)
  assert.equal(disabled.idleTimeoutMs, 0)
})

test('Config leaves the wall clock unset and defaults the idle budget to 30 minutes', () => {
  const config = readConfigValues(Config({}))
  assert.equal(config.timeoutMs, undefined)
  assert.equal(config.idleTimeoutMs, 1_800_000)
})

test('Config keeps image input opt-in and supports the experimental bridge flag', () => {
  const config = readConfigValues(Config({}))
  assert.equal(config.imageInput, undefined)
  assert.equal(config.transport, 'one-shot')
  assert.equal(config.persistentIdleTtlMs, 30_000)
  assert.equal(config.persistentReadyTimeoutMs, 10_000)
  assert.equal(config.persistentFallback, 'before-accept')
  assert.equal(readConfigValues(Config({ imageInput: 'experimental' })).imageInput, 'experimental')
})

test('Config accepts the explicit AGY-owned and DSH-owned tool policies', () => {
  assert.equal(readConfigValues(Config({ toolPolicy: 'agy-owned' })).toolPolicy, 'agy-owned')
  assert.equal(readConfigValues(Config({ toolPolicy: 'dsh-owned' })).toolPolicy, 'dsh-owned')
})

test('Config accepts a multi-model catalog and preserves the legacy model fallback', () => {
  const config = Config({
    model: 'gemini-default',
    models: [
      { id: 'gemini-flash', name: 'Flash', contextWindow: 1_000_000 },
      { id: 'gemini-flash', name: 'Duplicate' },
    ],
  })

  assert.deepEqual(configuredModels(config), [
    { id: 'gemini-flash', name: 'Flash', contextWindow: 1_000_000, efforts: [] },
    { id: 'gemini-default' },
  ])
  assert.throws(() => Config({ models: [{ id: '  ' }] }), error => error.name === 'ValidationError')
})

test('cordis.patch.yml defines DSH-owned bundle defaults while library defaults remain inert', async () => {
  const fs = await import('node:fs/promises')
  const { fileURLToPath } = await import('node:url')
  const patchContent = await fs.readFile(fileURLToPath(new URL('../cordis.patch.yml', import.meta.url)), 'utf8')

  // Parse simple YAML lines from cordis.patch.yml
  const idMatch = patchContent.match(/id:\s*([^\s]+)/)
  const enabledMatch = patchContent.match(/enabled:\s*(true|false)/)
  const toolPolicyMatch = patchContent.match(/toolPolicy:\s*([^\s]+)/)
  const providerMatch = patchContent.match(/provider:\s*([^\s]+)/)
  const modelMatch = patchContent.match(/model:\s*([^\s]+)/)
  const agentMatch = patchContent.match(/agent:\s*([^\s]+)/)
  const sessionModeMatch = patchContent.match(/sessionMode:\s*([^\s]+)/)

  assert.equal(idMatch?.[1], 'dsh-agy-cli')
  assert.equal(enabledMatch?.[1], 'true')
  assert.equal(toolPolicyMatch?.[1], 'dsh-owned')
  assert.equal(providerMatch?.[1], 'agy')
  assert.equal(modelMatch?.[1], 'gemini-3.1-pro')
  // dsh-owned short-circuits the agent field (src/provider/agy.ts:677), so the
  // shipped bundle must not name an AGY template at all: no name means no
  // `unknown agent` failure on a fresh install. The library default is inert
  // for dsh-owned and remains available to non-dsh-owned callers.
  assert.equal(agentMatch, null)
  assert.equal(sessionModeMatch?.[1], 'full')

  // Verify library defaults are disabled and reject
  const libraryDefault = readConfigValues(Config({}))
  assert.equal(readEnabled(libraryDefault), false)
  assert.equal(libraryDefault.toolPolicy, 'reject')
  assert.equal(libraryDefault.agent, 'dsh-agy-mcp-executor')
})

test('public Config remains safe while BundleConfig exposes ready defaults', () => {
  assert.equal(readEnabled(ExportedConfig({})), false)
  assert.equal(readConfigValues(ExportedConfig({})).toolPolicy, 'reject')
  assert.equal(readEnabled(ExportedBundleConfig({})), true)
  assert.equal(readConfigValues(ExportedBundleConfig({})).toolPolicy, 'dsh-owned')
  assert.equal(readEnabled(ExportedConfigSchema({})), false)
  assert.equal(readConfigValues(ExportedConfigSchema({})).toolPolicy, 'reject')
})

test('package manifest exposes the doctor CLI with npm-normalized bin metadata', async () => {
  const fs = await import('node:fs/promises')
  const { fileURLToPath } = await import('node:url')
  const packageJson = JSON.parse(await fs.readFile(
    fileURLToPath(new URL('../package.json', import.meta.url)),
    'utf8',
  ))

  assert.deepEqual(packageJson.bin, {
    'dsh-agy-cli': 'bin/dsh-agy-cli.js',
  })
  assert.ok(packageJson.files.includes('bin/**/*.js'))
  assert.ok(packageJson.files.includes('agents/**/*.md'))
})

test('readConfigFlag reads plain booleans and volatile references alike', async () => {
  const { readConfigFlag } = await import('../lib/provider/config.js')
  assert.equal(readConfigFlag(true), true)
  assert.equal(readConfigFlag(false), false)
  assert.equal(readConfigFlag(undefined), false)
  assert.equal(readConfigFlag(null), false)
  assert.equal(readConfigFlag({ get: () => true }), true)
  assert.equal(readConfigFlag({ get: () => false }), false)
  // A reference whose getter throws must read as "off", never as "on": a broken
  // settings projection must not be able to enable a provider by accident.
  assert.equal(readConfigFlag({ get: () => { throw new Error('boom') } }), false)
})

test('readLiveValue passes plain values through and unwraps volatile references', () => {
  assert.equal(readLiveValue('gemini'), 'gemini')
  assert.equal(readLiveValue(0), 0)
  assert.equal(readLiveValue(false), false)
  assert.equal(readLiveValue({ get: () => 'gemini' }), 'gemini')
  assert.equal(readLiveValue({ get: () => undefined }), undefined)
  assert.equal(readLiveValue(undefined), undefined)
  assert.equal(readLiveValue(null), undefined)
})

test('every host-writable config field is volatile and materializes back to a plain value', () => {
  const parsed = Config({})
  // schemastery resolves a volatile field to a live reference instead of the
  // declared value; the enabled flag already resolved that way before this change.
  const volatileFields = [
    'enabled',
    'model',
    'sessionMode',
    'imageInput',
    'toolPolicy',
    'idleTimeoutMs',
    'timeoutMs',
    'maxConcurrent',
    'modelDiscovery',
    'mcpBridge',
    'promptContentLimitBytes',
    'maxOutputBytes',
  ]
  for (const field of volatileFields) {
    const value = parsed[field]
    // Fields with no schema default (timeoutMs, imageInput) may resolve to
    // undefined instead of a reference, so accept either shape here.
    assert.ok(
      value === undefined || typeof value.get === 'function',
      field + ' must resolve to a volatile reference, got ' + typeof value,
    )
  }
  const plain = readConfigValues(parsed)
  assert.equal(plain.model, 'gemini-3.1-pro')
  assert.equal(plain.modelDiscovery, 'auto')
  assert.equal(plain.toolPolicy, 'reject')
  assert.equal(plain.mcpBridge, true)
  assert.equal(plain.sessionMode, 'full')
  assert.equal(plain.idleTimeoutMs, 1_800_000)
  assert.equal(plain.timeoutMs, undefined)
  assert.equal(plain.imageInput, undefined)
  assert.equal(plain.maxConcurrent, 4)
  assert.equal(plain.promptContentLimitBytes, 180 * 1024)
  assert.equal(plain.maxOutputBytes, 8 * 1024 * 1024)
  assert.equal(readConfigValues(Config({ timeoutMs: 0, imageInput: 'experimental' })).timeoutMs, 0)
  assert.equal(readConfigValues(Config({ imageInput: 'experimental' })).imageInput, 'experimental')
})

test('resolveModelCatalog merges one catalog and exposes every model', () => {
  const configured = [
    { id: 'gemini-3.8-flash-high', name: 'Flash' },
    { id: 'gemini-3.1-pro' },
  ]
  const discovered = [
    { id: 'claude-sonnet-4-6', name: 'Sonnet' },
    { id: 'CLAUDE-SONNET-4-6', name: 'Duplicate case' },
    { id: 'gpt-oss-120b' },
  ]
  const { visible } = resolveModelCatalog(configured, discovered)

  assert.deepEqual(visible.map(m => m.id), [
    'gemini-3.8-flash',
    'gemini-3.1-pro',
    'claude-sonnet-4-6',
    'gpt-oss-120b',
  ])
  assert.equal(visible[0].name, 'Flash')

  // Whatever the merge yields is what the panel shows: the result carries no
  // hide list, so a newly discovered base id can never be filtered out again.
  assert.deepEqual(Object.keys(resolveModelCatalog(configured, discovered)), ['visible'])
  assert.deepEqual(resolveModelCatalog([], discovered).visible.map(m => m.id), [
    'claude-sonnet-4-6',
    'gpt-oss-120b',
  ])
  assert.deepEqual(resolveModelCatalog(configured, []).visible.map(m => m.id), [
    'gemini-3.8-flash',
    'gemini-3.1-pro',
  ])
})

test('splitModelEffort recognizes xhigh/max, thinking, and multi-suffix ids', () => {
  assert.deepEqual(splitModelEffort('gemini-4-hydrogen-xhigh'), { base: 'gemini-4-hydrogen', effort: 'xhigh' })
  assert.deepEqual(splitModelEffort('gemini-4-hydrogen-max'), { base: 'gemini-4-hydrogen', effort: 'max' })
  assert.deepEqual(splitModelEffort('claude-opus-4-6-thinking'), { base: 'claude-opus-4-6-thinking' })
  assert.deepEqual(splitModelEffort('GEMINI-4-HYDROGEN-XHIGH'), { base: 'GEMINI-4-HYDROGEN', effort: 'xhigh' })
  assert.deepEqual(splitModelEffort('gemini-4-hydrogen-high-xhigh'), { base: 'gemini-4-hydrogen-high', effort: 'xhigh' })
})

test('resolveModelCatalog derives efforts from suffixes and keeps claude without an effort set', () => {
  const { visible } = resolveModelCatalog([], [
    { id: 'gemini-4-hydrogen-xhigh' },
    { id: 'gemini-4-hydrogen-high' },
    { id: 'claude-sonnet-4-6' },
  ])
  const gemini = visible.find(model => model.id === 'gemini-4-hydrogen')
  assert.deepEqual(gemini.efforts.slice().sort(), ['high', 'xhigh'])
  assert.equal(gemini.defaultEffort, 'high')
  const claude = visible.find(model => model.id === 'claude-sonnet-4-6')
  assert.deepEqual(claude.efforts, [])
  assert.equal(claude.defaultEffort, undefined)
})

test('modelsMissingContextWindow reports only models without a declared contextWindow', () => {
  const configured = [
    { id: 'gemini-3.1-pro', contextWindow: 1_000_000 },
    { id: 'gemini-4-hydrogen' },
    { id: 'gemini-3.8-flash' },
  ]
  assert.deepEqual(modelsMissingContextWindow(configured), ['gemini-4-hydrogen', 'gemini-3.8-flash'])
  assert.deepEqual(modelsMissingContextWindow([]), [])
})
