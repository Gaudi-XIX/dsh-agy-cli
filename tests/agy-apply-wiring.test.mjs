/**
 * apply() wiring: each mount point a profile can reach, pinned as an end state
 * against a pure mock ctx (no cordis Context, no live web server), plus the
 * bounded rename-retry seam that writeConfig uses.
 *
 * The process environment is redirected into a mkdtemp sandbox BEFORE the
 * library is imported: src/web/router.ts resolves its patch path from
 * homedir() at module load, and ensureAgyGlobalSkills() writes
 * <home>/.gemini/config/skills.json during apply(). A case that reads or writes
 * the real user directory is a test bug, so every case gets its own sandbox.
 */
import assert from 'node:assert/strict'
import test, { after, before } from 'node:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

const tmpHome = mkdtempSync(join(tmpdir(), 'agy-wiring-'))
const ENV_KEYS = ['DSH_HOME', 'DSH_AGY_CONFIG_ROOT', 'DSH_AGY_SETTINGS_ROOT', 'HOME', 'USERPROFILE']
const savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]))

function pointEnvAt(homeDir, agyConfigRoot, agySettingsRoot, dshHome) {
  process.env.HOME = homeDir
  process.env.USERPROFILE = homeDir
  process.env.DSH_HOME = dshHome
  process.env.DSH_AGY_CONFIG_ROOT = agyConfigRoot
  process.env.DSH_AGY_SETTINGS_ROOT = agySettingsRoot
}

pointEnvAt(tmpHome, join(tmpHome, 'agy-config'), join(tmpHome, 'agy-settings'), join(tmpHome, 'dsh-home'))

const homeIsolated = homedir() === tmpHome
const skip = homeIsolated ? false : 'homedir() is not the temporary sandbox'

const { apply } = await import('../lib/index.js')
const { MockAdapter } = await import('../lib/provider/mock.js')
const { AgyAdapter } = await import('../lib/provider/agy.js')
const {
  RENAME_BACKOFF_MS,
  RENAME_MAX_RETRIES,
  renameWithRetry,
} = await import('../lib/mcp/agy-registration.js')

const PANEL_ROUTES = [
  '/plugins/agy-cli/auth',
  '/plugins/agy-cli/card-ping',
  '/plugins/agy-cli/config',
  '/plugins/agy-cli/diagnose',
  '/plugins/agy-cli/pool/refresh-quota',
  '/plugins/agy-cli/status',
]

const MCP_PREFIX = '/api/dsh-agy-cli/mcp/'

function fakeWebServer() {
  const routes = new Map()
  return {
    port: 43117,
    host: '127.0.0.1',
    routes,
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  }
}

function fakeTools() {
  return {
    // 'read' is a base DSH tool, so projectDshTools() keeps it under the
    // default adaptiveBaseOnly projection: the bridge really becomes active.
    schemas: () => [{ name: 'read', parameters: { type: 'object' } }],
    execute: async () => ({ ok: true }),
  }
}

function fakeContext({ webServer, tools = fakeTools() }) {
  const state = {
    effectCount: 0,
    disposers: [],
    logs: [],
    adapters: [],
    providers: [],
    discovery: [],
  }
  const services = {
    webServer,
    tools,
    sessionController: undefined,
    agents: undefined,
    sessions: { get: () => undefined },
    attachments: undefined,
    // DSH 0.3 mount shape: the panel routes require the service to be present
    // but never call the removed 0.2 `requestRejection()`.
    connection: { admit: () => ({ rejection: 401 }), authentication: { authenticate: () => ({ rejection: 401 }) } },
  }
  const ctx = {
    root: {},
    llm: {
      registerConfigurableProviders(list) {
        state.providers.push(list)
      },
      registerModelDiscovery(ns, factory) {
        state.discovery.push({ ns, factory })
      },
      registerAdapter(providers, adapter) {
        state.adapters.push({ providers, adapter })
      },
    },
    effect(runner) {
      // cordis executes the runner synchronously on ctx.effect(); a mock that
      // only stored it would never mount anything.
      state.effectCount += 1
      const disposer = runner()
      if (typeof disposer === 'function') state.disposers.push(disposer)
      return disposer
    },
    logger(name) {
      const record = level => (...args) => {
        state.logs.push({ name, level, args })
      }
      return { info: record('info'), warn: record('warn'), error: record('error'), debug: record('debug') }
    },
    get(service) {
      return services[service]
    },
    inject(deps, callback) {
      callback(Object.fromEntries(deps.map(dep => [dep, services[dep]])))
      return () => {}
    },
  }
  return { ctx, state }
}

function sandboxFor(caseName) {
  const root = join(tmpHome, caseName)
  const dirs = {
    home: join(root, 'home'),
    agyConfig: join(root, 'agy-config'),
    agySettings: join(root, 'agy-settings'),
    dshHome: join(root, 'dsh-home'),
  }
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true })
  pointEnvAt(dirs.home, dirs.agyConfig, dirs.agySettings, dirs.dshHome)
  return dirs
}

function baseConfig() {
  // resolveSettingsConfig() returns the caller's config unchanged, so every
  // field apply() reads has to be present here. models entries are ModelConfig
  // objects: configuredModels() dereferences entry.id.
  return {
    enabled: true,
    provider: 'agy',
    model: 'gemini-3.8-flash',
    models: [{ id: 'gemini-3.8-flash' }],
    modelDiscovery: 'off',
    toolPolicy: 'dsh-owned',
  }
}

function mcpRoutes(webServer) {
  return [...webServer.routes.keys()].filter(path => path.startsWith(MCP_PREFIX))
}

function skillsPath(homeDir) {
  return join(homeDir, '.gemini', 'config', 'skills.json')
}

function mcpConfigPath(agyConfigRoot) {
  return join(agyConfigRoot, 'mcp_config.json')
}

async function waitFor(check, description, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${description}`)
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

before(() => {
  assert.equal(homedir(), tmpHome, 'the test home must be the mkdtemp sandbox')
})

after(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  rmSync(tmpHome, { recursive: true, force: true })
})

test('sandbox: homedir() points at the temporary directory', { skip }, () => {
  assert.equal(homedir(), tmpHome)
  assert.equal(process.env.DSH_AGY_CONFIG_ROOT, join(tmpHome, 'agy-config'))
})

test('C1 (enabled=false): early return registers no adapter, no effect, no MCP route', { skip }, () => {
  const dirs = sandboxFor('c1-early-return')
  const webServer = fakeWebServer()
  const { ctx, state } = fakeContext({ webServer })
  apply(ctx, { ...baseConfig(), enabled: false })

  assert.equal(state.adapters.length, 0)
  assert.equal(state.effectCount, 0)
  assert.deepEqual(mcpRoutes(webServer), [])
  // ensureAgyGlobalSkills() sits after the enabled gate (src/index.ts:268/275).
  assert.ok(!existsSync(skillsPath(dirs.home)), 'a disabled profile must not bootstrap skills.json')
})

test('C1 (enabled=false): the six panel routes are still mounted before the gate', { skip }, () => {
  const webServer = fakeWebServer()
  const { ctx } = fakeContext({ webServer })
  apply(ctx, { ...baseConfig(), enabled: false })

  const panel = [...webServer.routes.keys()].filter(path => path.startsWith('/plugins/agy-cli/')).sort()
  assert.deepEqual(panel, PANEL_ROUTES)
})

test('model discovery warns once about models with no declared contextWindow', { skip }, async () => {
  const webServer = fakeWebServer()
  const { ctx, state } = fakeContext({ webServer })
  apply(ctx, {
    ...baseConfig(),
    enabled: false,
    modelDiscovery: 'off',
    models: [
      { id: 'gemini-3.8-flash' },
      { id: 'gemini-4-hydrogen', contextWindow: 1_000_000 },
    ],
  })
  const entry = state.discovery.find(item => item.ns === 'dsh-agy-cli')
  assert.ok(entry)
  const models = await entry.factory({ provider: 'agy' })
  assert.deepEqual(models.map(model => model.id), ['gemini-3.8-flash', 'gemini-4-hydrogen'])
  assert.equal(models[1].contextWindow, 1_000_000)
  const warnings = () => state.logs.filter(log => log.level === 'warn' && log.args[0] === 'models without contextWindow: %s')
  assert.equal(warnings().length, 1)
  assert.equal(warnings()[0].args[1], 'gemini-3.8-flash')
  await entry.factory({ provider: 'agy' })
  assert.equal(warnings().length, 1)
})

test("C2 (agy-mock): registers one MockAdapter for ['agy-mock'] and no effect", { skip }, () => {
  const webServer = fakeWebServer()
  const { ctx, state } = fakeContext({ webServer })
  apply(ctx, { ...baseConfig(), provider: 'agy-mock' })

  assert.equal(state.adapters.length, 1)
  assert.deepEqual(state.adapters[0].providers, ['agy-mock'])
  assert.ok(state.adapters[0].adapter instanceof MockAdapter)
  assert.equal(state.effectCount, 0)
})

test('C2 (agy-mock): mounts no MCP route and writes no skills.json', { skip }, () => {
  const dirs = sandboxFor('c2-agy-mock')
  const webServer = fakeWebServer()
  const { ctx } = fakeContext({ webServer })
  apply(ctx, { ...baseConfig(), provider: 'agy-mock' })

  assert.deepEqual(mcpRoutes(webServer), [])
  assert.ok(!existsSync(skillsPath(dirs.home)))
})

test('C3 (agy + reject): registers AgyAdapter and exactly the template-check effect', { skip }, () => {
  const dirs = sandboxFor('c3-reject')
  const webServer = fakeWebServer()
  const { ctx, state } = fakeContext({ webServer })
  apply(ctx, { ...baseConfig(), toolPolicy: 'reject', mcpBridge: true })

  assert.equal(state.adapters.length, 1)
  assert.deepEqual(state.adapters[0].providers, ['agy'])
  assert.ok(state.adapters[0].adapter instanceof AgyAdapter)
  assert.equal(state.effectCount, 1)
  // The enabled profile passes src/index.ts:275, so skills.json is bootstrapped.
  assert.ok(existsSync(skillsPath(dirs.home)), 'an enabled profile bootstraps skills.json')
})

test('C3 (agy + reject): wantsBridge is false, so no route and no mcp_config.json', { skip }, () => {
  const dirs = sandboxFor('c3-no-bridge')
  const webServer = fakeWebServer()
  const { ctx } = fakeContext({ webServer })
  apply(ctx, { ...baseConfig(), toolPolicy: 'reject', mcpBridge: true })

  assert.deepEqual(mcpRoutes(webServer), [])
  assert.ok(!existsSync(mcpConfigPath(dirs.agyConfig)))
})

test('C4 (agy + dsh-owned): mounts template-check and bridge effects, AgyAdapter', { skip }, async () => {
  sandboxFor('c4-effects')
  const webServer = fakeWebServer()
  const { ctx, state } = fakeContext({ webServer })
  apply(ctx, { ...baseConfig(), toolPolicy: 'dsh-owned', mcpBridge: true })

  assert.equal(state.effectCount, 2)
  assert.equal(state.adapters.length, 1)
  assert.ok(state.adapters[0].adapter instanceof AgyAdapter)
  await Promise.all(state.disposers.map(disposer => disposer()))
})

test('C4 (agy + dsh-owned): bridge lifecycle mounts the in-band route and writes no AGY files', { skip }, async () => {
  const dirs = sandboxFor('c4-bridge')
  const webServer = fakeWebServer()
  const { ctx, state } = fakeContext({ webServer })
  apply(ctx, { ...baseConfig(), toolPolicy: 'dsh-owned', mcpBridge: true })

  const mcpPath = await waitFor(
    () => [...webServer.routes.keys()].find(path => path.startsWith(MCP_PREFIX)),
    'the MCP route',
  )
  assert.match(mcpPath, /^\/api\/dsh-agy-cli\/mcp\/[0-9a-f]{32}$/)
  assert.equal(webServer.routes.get(mcpPath).kind, 'exact')

  // The connection travels in-band. AGY's own files are the user's, so a live
  // bridge leaves no server entry and no allow rule behind.
  assert.equal(existsSync(mcpConfigPath(dirs.agyConfig)), false, 'no mcp_config.json is written')
  assert.equal(existsSync(join(dirs.agySettings, 'settings.json')), false, 'no settings.json is written')

  assert.equal(state.disposers.length, 2)
  await Promise.all(state.disposers.map(disposer => disposer()))

  await waitFor(() => !webServer.routes.has(mcpPath), 'the MCP route to be released')
  assert.equal(existsSync(mcpConfigPath(dirs.agyConfig)), false, 'dispose writes nothing either')
})

test('renameWithRetry M1: two EPERM then success retries with 40/80ms backoff', { skip }, async () => {
  const sleeps = []
  let calls = 0
  await renameWithRetry('from', 'to', {
    renameImpl: async () => {
      calls += 1
      if (calls <= 2) throw Object.assign(new Error('busy'), { code: 'EPERM' })
    },
    sleepImpl: async ms => {
      sleeps.push(ms)
    },
  })
  assert.equal(calls, 3)
  assert.deepEqual(sleeps, [40, 80])
})

test('renameWithRetry M2: the 12-retry ceiling rejects on the 13th attempt', { skip }, async () => {
  assert.equal(RENAME_MAX_RETRIES, 12)
  assert.equal(RENAME_BACKOFF_MS, 40)
  const sleeps = []
  let calls = 0
  await assert.rejects(
    renameWithRetry('from', 'to', {
      renameImpl: async () => {
        calls += 1
        throw Object.assign(new Error('busy'), { code: 'EPERM' })
      },
      sleepImpl: async ms => {
        sleeps.push(ms)
      },
    }),
    error => error.code === 'EPERM',
  )
  assert.equal(calls, 13)
  assert.deepEqual(sleeps, [40, 80, 120, 160, 200, 240, 280, 320, 360, 400, 440, 480])
  assert.equal(sleeps.reduce((sum, ms) => sum + ms, 0), 3120)
})

test('renameWithRetry M3: a non-transient code rejects at once', { skip }, async () => {
  const sleeps = []
  let calls = 0
  await assert.rejects(
    renameWithRetry('from', 'to', {
      renameImpl: async () => {
        calls += 1
        throw Object.assign(new Error('missing'), { code: 'ENOENT' })
      },
      sleepImpl: async ms => {
        sleeps.push(ms)
      },
    }),
    error => error.code === 'ENOENT',
  )
  assert.equal(calls, 1)
  assert.deepEqual(sleeps, [])
})

test('renameWithRetry M4: EACCES and EBUSY are retried like EPERM', { skip }, async () => {
  for (const code of ['EACCES', 'EBUSY']) {
    const sleeps = []
    let calls = 0
    await renameWithRetry('from', 'to', {
      renameImpl: async () => {
        calls += 1
        if (calls === 1) throw Object.assign(new Error('locked'), { code })
      },
      sleepImpl: async ms => {
        sleeps.push(ms)
      },
    })
    assert.equal(calls, 2, code)
    assert.deepEqual(sleeps, [40], code)
  }
})

test('renameWithRetry M5: an error without a code is not retried', { skip }, async () => {
  const sleeps = []
  await assert.rejects(
    renameWithRetry('from', 'to', {
      renameImpl: async () => {
        throw new Error('x')
      },
      sleepImpl: async ms => {
        sleeps.push(ms)
      },
    }),
    /x/,
  )
  assert.deepEqual(sleeps, [])
})
