import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cordisPatchPath, setupWebRoutes } from '../lib/web/router.js'
import { apply } from '../lib/index.js'
import { AgyModelDiscovery } from '../lib/agy/models.js'
import { AgyAdapter } from '../lib/provider/agy.js'
import { __setAgyOverridesPathForTest } from '../lib/agy/overrides.js'

// Both the panel config write and the cordis patch path resolve under DSH_HOME.
// Give this file a disposable data root instead of ever touching ~/.dsh.
const DSH_HOME_DIR = mkdtempSync(join(tmpdir(), 'agy-web-router-home-'))
process.env.DSH_HOME = DSH_HOME_DIR
test.after(() => rmSync(DSH_HOME_DIR, { recursive: true, force: true }))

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

// The diagnose handler reads `ctx.llm` on the *outer* context (the one that
// owns `inject`), not on the injected inner context, so the service has to be
// placed there to reproduce either state.
// Every context gets a `connection` stub in the DSH 0.3 shape the live host
// mounts: `admit()` / `authentication` exist and the removed 0.2 method
// `requestRejection()` does not. The panel router must work with exactly this
// shape — a stub still carrying `requestRejection` would hide the regression
// these tests exist to catch.
function dsh03Connection() {
  return {
    rpc: { handle: () => async () => {}, intercept: () => async () => {} },
    fetch: { register: () => async () => {} },
    browserPeer: { interactions: 'none' },
    allowsRemoteAuthorities: false,
    createSharedFetchHandler: () => { throw new Error('panel routes do not compose fetch handlers') },
    admit: () => ({ rejection: 401 }),
    createPeer: () => { throw new Error('panel routes do not mint Peers') },
    authentication: { register: () => async () => {}, authenticate: () => ({ rejection: 401 }) },
  }
}

function fakeContext(webServer, extra = {}) {
  const services = {
    connection: dsh03Connection(),
    ...extra,
  }
  return {
    ...services,
    get(name) {
      return services[name]
    },
    inject(deps, cb) {
      if (deps.includes('webServer')) {
        cb({ webServer })
      }
    },
  }
}

function throwingLlmContext(webServer) {
  const ctx = fakeContext(webServer)
  Object.defineProperty(ctx, 'llm', {
    get() {
      throw new Error('cannot access service "llm" before it is available')
    },
  })
  return ctx
}

function fakeRequest(method, path, body = null, headers = {}) {
  const req = new EventEmitter()
  req.method = method
  req.url = path
  req.headers = headers
  req.socket = { remoteAddress: "127.0.0.1" }
  setImmediate(() => {
    if (body) {
      req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)))
    }
    req.emit('end')
  })
  return req
}

function fakeResponse() {
  const res = new EventEmitter()
  let statusCode = 200
  const headers = {}
  let body = ''

  res.writeHead = (status, h) => {
    statusCode = status
    if (h) Object.assign(headers, h)
  }
  res.end = (chunk) => {
    if (chunk) body += chunk.toString()
    res.emit('finish')
  }

  return {
    res,
    get status() { return statusCode },
    get json() { return JSON.parse(body) },
    get body() { return body },
  }
}

/**
 * Mirrors DSH 0.3 carrier admission order for one test request.
 *
 * The carrier answers the admission decision itself before any route handler
 * runs: `auth` defaults to `required`, so an unauthenticated request is refused
 * with 401 and a cross-site or foreign-Origin request with 403. `verdict`
 * stands in for that decision, which keeps the refusal half covered without
 * stubbing a `connection` method DSH 0.3 no longer exposes.
 */
async function carrierDispatch(ws, path, { method = 'GET', body = null, headers = {}, verdict = 'pass' } = {}) {
  const route = ws.routes.get(path)
  assert.ok(route, `route ${path} is registered`)
  assert.equal(route.auth, 'required', `route ${path} must ask the carrier for authenticated admission`)
  const resp = fakeResponse()
  if (verdict !== 'pass') {
    resp.res.writeHead(verdict, { 'Content-Type': 'application/json; charset=utf-8' })
    resp.res.end(JSON.stringify(verdict === 401 ? { ok: false, error: 'unauthorized' } : { ok: false, error: 'forbidden' }))
    return resp
  }
  const req = fakeRequest(method, path, body, headers)
  await new Promise((resolve) => {
    resp.res.on('finish', resolve)
    route.handler(req, resp.res)
  })
  return resp
}

test('web router: registers required /plugins/agy-cli/* routes', () => {
  const ws = fakeWebServer()
  const ctx = fakeContext(ws)
  const dispose = setupWebRoutes(ctx, { enabled: true, model: 'gemini-3.8-flash' })

  assert.ok(ws.routes.has('/plugins/agy-cli/status'), 'status route registered')
  assert.ok(ws.routes.has('/plugins/agy-cli/config'), 'config route registered')
  assert.ok(ws.routes.has('/plugins/agy-cli/pool/refresh-quota'), 'refresh-quota route registered')
  assert.ok(ws.routes.has('/plugins/agy-cli/auth'), 'auth route registered')

  dispose()
})

test('web router: GET /plugins/agy-cli/status returns valid payload for GUI', async () => {
  const ws = fakeWebServer()
  const ctx = fakeContext(ws)
  const dispose = setupWebRoutes(ctx, { enabled: true, model: 'gemini-3.8-flash' })

  const route = ws.routes.get('/plugins/agy-cli/status')
  assert.ok(route)

  const req = fakeRequest('GET', '/plugins/agy-cli/status')
  const resp = fakeResponse()

  await new Promise((resolve) => {
    resp.res.on('finish', resolve)
    route.handler(req, resp.res)
  })

  assert.equal(resp.status, 200)
  assert.equal(resp.json.plugin, 'dsh-agy-cli')
  assert.equal(resp.json.enabled, true)
  assert.equal(resp.json.permissionMode, 'dsh-owned')
  assert.ok(Array.isArray(resp.json.catalogModels))
  assert.deepEqual(
    resp.json.catalog.missingContextWindow,
    resp.json.catalogModels.filter(model => model.contextWindow === undefined).map(model => model.id),
  )
  const flash = resp.json.catalogModels.find(model => model.id === 'gemini-3.8-flash')
  assert.ok(Array.isArray(flash?.efforts))
  assert.equal(flash?.defaultEffort, undefined)
  // Negative guard: the payload carries no hide list any more.
  assert.equal('hiddenModels' in resp.json, false)
  assert.ok(resp.json.pool?.accounts?.length > 0)
  assert.equal(resp.json.pool.accounts[0].id, 'primary')

  dispose()
})

test('web router: POST /plugins/agy-cli/config updates settings', async () => {
  const ws = fakeWebServer()
  const ctx = fakeContext(ws)
  const dispose = setupWebRoutes(ctx, { enabled: true })

  const route = ws.routes.get('/plugins/agy-cli/config')
  assert.ok(route)

  const req = fakeRequest('POST', '/plugins/agy-cli/config', {
    key: 'defaultEffort',
    value: 'high',
  })
  const resp = fakeResponse()

  await new Promise((resolve) => {
    resp.res.on('finish', resolve)
    route.handler(req, resp.res)
  })

  assert.equal(resp.status, 200)
  assert.equal(resp.json.ok, true)
  assert.equal(resp.json.key, 'defaultEffort')
  assert.equal(resp.json.value, 'high')

  dispose()
})

test('web router: GET /plugins/agy-cli/diagnose answers 200 even when llm is unavailable', async () => {
  const ws = fakeWebServer()
  const ctx = throwingLlmContext(ws)
  const dispose = setupWebRoutes(ctx, { enabled: true })

  const route = ws.routes.get('/plugins/agy-cli/diagnose')
  assert.ok(route, 'diagnose route registered')

  const req = fakeRequest('GET', '/plugins/agy-cli/diagnose')
  const resp = fakeResponse()

  await new Promise((resolve) => {
    resp.res.on('finish', resolve)
    route.handler(req, resp.res)
  })

  assert.equal(resp.status, 200, 'a diagnostic route must never fail closed as a bare 400')
  assert.equal(resp.json.cardSlot, 'settings.models.provider-card')
  assert.equal(resp.json.cardKey, 'dsh-agy-cli')
  assert.equal(
    resp.json.llmError,
    'cannot access service "llm" before it is available',
    'the reason has to be readable in the payload, not only in a host log',
  )
  assert.match(resp.json.providers, /^unavailable: /)
  assert.match(resp.json.configurable, /^unavailable: /)

  dispose()
})

test('web router: GET /plugins/agy-cli/diagnose reports llmError null when llm is mounted', async () => {
  const ws = fakeWebServer()
  const ctx = fakeContext(ws, {
    llm: {
      listProviders: () => [{ id: 'agy' }],
      listConfigurableProviders: () => [
        { provider: 'agy', displayName: 'Antigravity CLI', settingsNs: 'dsh-agy-cli', settingsPath: [] },
      ],
    },
  })
  const dispose = setupWebRoutes(ctx, { enabled: true })

  const route = ws.routes.get('/plugins/agy-cli/diagnose')
  const req = fakeRequest('GET', '/plugins/agy-cli/diagnose')
  const resp = fakeResponse()

  await new Promise((resolve) => {
    resp.res.on('finish', resolve)
    route.handler(req, resp.res)
  })

  assert.equal(resp.status, 200)
  assert.equal(resp.json.llmError, null)
  assert.deepEqual(resp.json.providers, ['agy'])
  assert.equal(resp.json.rowCarriesCardKey, true)

  dispose()
})

test('web router: status exposes the real discovery source and newly discovered ids', async () => {
  const ws = fakeWebServer()
  const ctx = fakeContext(ws)
  const discovery = new AgyModelDiscovery({
    runCommand: async () => ({
      exitCode: 0,
      signal: null,
      termination: 'completed',
      stdoutLines: [
        'claude-sonnet-4-6\tClaude Sonnet 4.6',
        'claude-opus-4-6-thinking\tClaude Opus 4.6 Thinking',
        'gpt-oss-120b\tGPT OSS 120B',
      ],
      stderr: '',
      durationMs: 1,
    }),
  })
  const dispose = setupWebRoutes(ctx, {
    enabled: true,
    model: 'gemini-3.8-flash',
    models: [{ id: 'gemini-3.8-flash-high' }],
  }, discovery)
  const route = ws.routes.get('/plugins/agy-cli/status')
  assert.ok(route)
  const resp = fakeResponse()
  await new Promise((resolve) => {
    resp.res.on('finish', resolve)
    route.handler(fakeRequest('GET', '/plugins/agy-cli/status'), resp.res)
  })
  assert.equal(resp.status, 200)
  // Negative guard: the old hardcoded 'agy models' must never come back.
  assert.notEqual(resp.json.catalog.source, 'agy models')
  assert.equal(resp.json.catalog.source, 'merged')
  assert.equal(resp.json.catalog.lastError, null)
  assert.equal(resp.json.catalog.count, resp.json.catalogModels.length)
  const ids = resp.json.catalogModels.map(m => m.id)
  for (const id of ['claude-sonnet-4-6', 'claude-opus-4-6-thinking', 'gpt-oss-120b']) {
    assert.ok(ids.includes(id), id + ' must reach the catalog without code or YAML edits')
  }
  const flashed = resp.json.catalogModels.find(m => m.id === 'gemini-3.8-flash')
  assert.deepEqual(flashed?.efforts, ['high'])
  assert.equal(flashed?.defaultEffort, 'high')
  const claude = resp.json.catalogModels.find(m => m.id === 'claude-sonnet-4-6')
  assert.deepEqual(claude?.efforts, [])
  assert.equal(claude?.defaultEffort, undefined)
  dispose()
})

test('web router: status reports static for off and unavailable with lastError on failure', async () => {
  const ws = fakeWebServer()
  const dispose = setupWebRoutes(fakeContext(ws), { enabled: true, model: 'gemini-3.8-flash' }, undefined)
  const route = ws.routes.get('/plugins/agy-cli/status')
  const offResp = fakeResponse()
  await new Promise((resolve) => {
    offResp.res.on('finish', resolve)
    route.handler(fakeRequest('GET', '/plugins/agy-cli/status'), offResp.res)
  })
  assert.equal(offResp.json.catalog.source, 'static')
  assert.notEqual(offResp.json.catalog.source, 'agy models')
  assert.equal(offResp.json.catalog.lastError, null)
  dispose()

  const ws2 = fakeWebServer()
  let discoverCalls = 0
  // A complete modelDiscovery stub: peekCatalog must exist (the status path
  // probes the cache first) and a cold peek has to reach a real discover().
  // Without peekCatalog the TypeError was swallowed by the same catch and this
  // test only proved "an incomplete stub does not crash the router".
  const broken = {
    peekCatalog: () => undefined,
    discover: async () => {
      discoverCalls += 1
      throw new Error('discovery exploded')
    },
  }
  const dispose2 = setupWebRoutes(fakeContext(ws2), { enabled: true, model: 'gemini-3.8-flash' }, broken)
  const route2 = ws2.routes.get('/plugins/agy-cli/status')
  const brokenResp = fakeResponse()
  await new Promise((resolve) => {
    brokenResp.res.on('finish', resolve)
    route2.handler(fakeRequest('GET', '/plugins/agy-cli/status'), brokenResp.res)
  })
  assert.equal(discoverCalls, 1, 'a cold peek must fall through to discover()')
  assert.equal(brokenResp.json.catalog.source, 'unavailable')
  // The status path awaits discover() through withDeadline, which folds a
  // rejection into `undefined`, so the panel reports the bounded-wait wording
  // rather than the original message. The rejection's own text stays visible on
  // the refresh-quota path (bare await), asserted in the test above.
  assert.equal(brokenResp.json.catalog.lastError, 'model discovery timed out')
  assert.ok(brokenResp.json.catalog.lastError, 'a broken discovery must not masquerade as success')
  assert.notEqual(brokenResp.json.catalog.source, 'agy models')
  dispose2()
})

test('web router: POST /plugins/agy-cli/pool/refresh-quota returns merged catalog from discovery', async () => {
  const ws = fakeWebServer()
  const discovery = new AgyModelDiscovery({
    runCommand: async () => ({
      exitCode: 0,
      signal: null,
      termination: 'completed',
      stdoutLines: [
        'claude-sonnet-4-6\tClaude Sonnet 4.6',
        'claude-opus-4-6-thinking\tClaude Opus 4.6 Thinking',
        'gpt-oss-120b\tGPT OSS 120B',
      ],
      stderr: '',
      durationMs: 1,
    }),
  })
  const dispose = setupWebRoutes(fakeContext(ws), { enabled: true, model: 'gemini-3.8-flash' }, discovery)
  const route = ws.routes.get('/plugins/agy-cli/pool/refresh-quota')
  assert.ok(route)
  const resp = fakeResponse()
  await new Promise((resolve) => {
    resp.res.on('finish', resolve)
    route.handler(fakeRequest('POST', '/plugins/agy-cli/pool/refresh-quota'), resp.res)
  })
  assert.equal(resp.status, 200)
  assert.equal(resp.json.ok, true)
  assert.ok(resp.json.pool)
  assert.equal(resp.json.catalog.source, 'merged')
  assert.equal(resp.json.catalog.count, resp.json.catalogModels.length)
  assert.equal(resp.json.catalog.lastError, null)
  const ids = resp.json.catalogModels.map(m => m.id)
  for (const id of ['claude-sonnet-4-6', 'claude-opus-4-6-thinking', 'gpt-oss-120b']) {
    assert.ok(ids.includes(id), id + ' must reach the refresh-quota catalog')
  }
  dispose()
})

test('web router: refresh-quota discovery failure degrades to static catalog without failing quota', async () => {
  const ws = fakeWebServer()
  const broken = { discover: () => { throw new Error('discovery exploded') } }
  const dispose = setupWebRoutes(fakeContext(ws), { enabled: true, model: 'gemini-3.8-flash' }, broken)
  const route = ws.routes.get('/plugins/agy-cli/pool/refresh-quota')
  assert.ok(route)
  const resp = fakeResponse()
  await new Promise((resolve) => {
    resp.res.on('finish', resolve)
    route.handler(fakeRequest('POST', '/plugins/agy-cli/pool/refresh-quota'), resp.res)
  })
  assert.equal(resp.status, 200)
  assert.equal(resp.json.ok, true)
  assert.ok(resp.json.pool)
  assert.equal(resp.json.catalog.source, 'unavailable')
  assert.match(resp.json.catalog.lastError, /discovery exploded/)
  assert.ok(Array.isArray(resp.json.catalogModels))
  assert.ok(resp.json.catalogModels.length > 0, 'configured models must survive a failed discovery')
  assert.equal('hiddenModels' in resp.json, false)
  dispose()
})

test('web router: the hide list is gone, so one full catalog reaches panel, dropdown and generation', async () => {
  const ws = fakeWebServer()
  const captured = {}
  const ctx = fakeContext(ws, {
    llm: {
      registerConfigurableProviders() {},
      registerModelDiscovery(name, cb) { captured.name = name; captured.cb = cb },
      registerAdapter() {},
    },
    effect() { return () => {} },
  })
  const tmpPath = join(process.cwd(), '_agy_overrides_web_' + process.pid + '.json')
  const hostPatch = cordisPatchPath()
  // Guard: updateCordisPatch() writes to this exact host path when it exists.
  // Refuse to run rather than ever touching a real running-state file.
  assert.equal(existsSync(hostPatch), false, 'refuse to run when a real host cordis.patch.yml exists')
  __setAgyOverridesPathForTest(tmpPath)
  try {
    // The old hide list is gone: claude-sonnet-4-6 was absent from it yet must
    // stay visible.
    const config = {
      enabled: false,
      model: 'gemini-3.8-flash',
      modelDiscovery: 'off',
      models: [
        { id: 'gemini-3.8-flash' },
        { id: 'gemini-3.1-pro' },
        { id: 'claude-sonnet-4-6' },
      ],
    }
    // apply() registers both the dropdown callback and the status route; an off
    // config returns before mounting the adapter, so no process is spawned.
    apply(ctx, config)
    assert.equal(captured.name, 'dsh-agy-cli')
    assert.equal(typeof captured.cb, 'function')
    const adapter = new AgyAdapter(config)

    const postRoute = ws.routes.get('/plugins/agy-cli/config')
    assert.ok(postRoute)
    const postResp = fakeResponse()
    await new Promise((resolve) => {
      postResp.res.on('finish', resolve)
      postRoute.handler(fakeRequest('POST', '/plugins/agy-cli/config', {
        key: 'hiddenModels',
        value: ['gemini-3.1-pro', 'claude-opus-4-6-thinking'],
      }), postResp.res)
    })
    assert.equal(postResp.status, 200)
    // Negative guard: the key is not a setting any more, so nothing is persisted.
    assert.equal(existsSync(tmpPath), false, 'POST hiddenModels must not write the overrides file')

    const statusRoute = ws.routes.get('/plugins/agy-cli/status')
    assert.ok(statusRoute)
    const statusResp = fakeResponse()
    await new Promise((resolve) => {
      statusResp.res.on('finish', resolve)
      statusRoute.handler(fakeRequest('GET', '/plugins/agy-cli/status'), statusResp.res)
    })
    assert.equal(statusResp.status, 200)

    const catalogIds = statusResp.json.catalogModels.map(m => m.id)
    const dropdownIds = (await captured.cb({ provider: 'agy' })).map(m => m.id)
    const generatedIds = (await adapter.listModels('agy')).map(m => m.id)
    const sorted = ids => [...new Set(ids)].sort()

    // No payload carries a hide list, and every surface offers the same ids —
    // including the one the POST named and the one the whitelist omitted.
    assert.equal('hiddenModels' in statusResp.json, false)
    assert.deepEqual(sorted(dropdownIds), sorted(catalogIds))
    assert.deepEqual(sorted(generatedIds), sorted(catalogIds))
    assert.deepEqual(sorted(catalogIds), ['claude-sonnet-4-6', 'gemini-3.1-pro', 'gemini-3.8-flash'])
    assert.ok(catalogIds.includes('gemini-3.1-pro'), 'a named id must not be hidden by a POST')
    assert.ok(catalogIds.includes('claude-sonnet-4-6'), 'whitelist must not gate new ids')
    assert.notEqual(statusResp.json.catalog.source, 'agy models')
  } finally {
    __setAgyOverridesPathForTest(undefined)
    console.log('[test cleanup] ' + tmpPath)
    rmSync(tmpPath, { force: true })
  }
})

test('web router: refresh-quota forces discovery past a /status warmed TTL cache', async () => {
  const ws = fakeWebServer()
  let spawns = 0
  const discovery = new AgyModelDiscovery({
    runCommand: async (request) => {
      spawns += 1
      assert.deepEqual(request.args, ['models'])
      return {
        exitCode: 0,
        signal: null,
        termination: 'completed',
        stdoutLines: spawns === 1
          ? ['claude-sonnet-4-6\tClaude Sonnet 4.6']
          : ['claude-sonnet-4-6\tClaude Sonnet 4.6', 'm-new\tNew Model'],
        stderr: '',
        durationMs: 1,
      }
    },
  })
  const dispose = setupWebRoutes(fakeContext(ws), { enabled: true, model: 'gemini-3.8-flash' }, discovery)

  // Mount warm-up: `/status` runs a plain discover and fills the 5-minute TTL.
  const statusRoute = ws.routes.get('/plugins/agy-cli/status')
  assert.ok(statusRoute)
  const statusResp = fakeResponse()
  await new Promise((resolve) => {
    statusResp.res.on('finish', resolve)
    statusRoute.handler(fakeRequest('GET', '/plugins/agy-cli/status'), statusResp.res)
  })
  assert.equal(spawns, 1)
  const warmedIds = statusResp.json.catalogModels.map(m => m.id)
  assert.ok(!warmedIds.includes('m-new'), 'the warm-up must not already carry the new id')

  // A click inside the TTL: the forced discover must re-spawn `agy models` and
  // answer with the model the second run saw.
  const route = ws.routes.get('/plugins/agy-cli/pool/refresh-quota')
  assert.ok(route)
  const resp = fakeResponse()
  await new Promise((resolve) => {
    resp.res.on('finish', resolve)
    route.handler(fakeRequest('POST', '/plugins/agy-cli/pool/refresh-quota'), resp.res)
  })
  assert.equal(resp.status, 200)
  assert.equal(resp.json.ok, true)
  assert.equal(spawns, 2, 'refresh-quota must re-run `agy models` inside the TTL')
  assert.equal(resp.json.catalog.source, 'merged')
  const ids = resp.json.catalogModels.map(m => m.id)
  assert.ok(ids.includes('m-new'), 'the forced catalog must carry the newly discovered id')
  assert.equal(resp.json.catalog.count, resp.json.catalogModels.length)
  dispose()
})

test('web router: a second /status answers from the warm cache without another spawn', async () => {
  const ws = fakeWebServer()
  let spawns = 0
  const discovery = new AgyModelDiscovery({
    runCommand: async () => {
      spawns += 1
      return {
        exitCode: 0,
        signal: null,
        termination: 'completed',
        stdoutLines: ['claude-sonnet-4-6\tClaude Sonnet 4.6'],
        stderr: '',
        durationMs: 1,
      }
    },
  })
  const dispose = setupWebRoutes(fakeContext(ws), { enabled: true, model: 'gemini-3.8-flash' }, discovery)
  const route = ws.routes.get('/plugins/agy-cli/status')
  assert.ok(route)

  const ask = async () => {
    const resp = fakeResponse()
    await new Promise((resolve) => {
      resp.res.on('finish', resolve)
      route.handler(fakeRequest('GET', '/plugins/agy-cli/status'), resp.res)
    })
    return resp
  }

  const cold = await ask()
  assert.equal(spawns, 1, 'a cold cache pays for exactly one discovery')
  assert.equal(cold.json.catalog.source, 'merged')
  const coldIds = cold.json.catalogModels.map(m => m.id)

  const warm = await ask()
  assert.equal(spawns, 1, 'a warm cache must answer the poll without spawning again')
  assert.equal(warm.json.catalog.source, 'cache')
  assert.deepEqual(warm.json.catalogModels.map(m => m.id), coldIds, 'the warm answer must carry the same catalog')
  dispose()
})

test('web router: refresh-quota is not cut by the /status discovery deadline', async () => {
  const ws = fakeWebServer()
  // The 250ms answer is longer than the configured 100ms deadline, so a status
  // poll times out while a refresh click still gets the real result. Keeping it
  // at 250ms instead of a literal 4.5s wait is what makes this test sub-second;
  // the absence of the old hardcoded 4s panel constant itself is covered by the
  // 'built artifact no longer carries the old 4s discovery deadline' test.
  const slow = {
    peekCatalog: () => undefined,
    discover: async () => {
      await new Promise((resolve) => setTimeout(resolve, 250))
      return {
        models: [{ id: 'm-slow-but-real', name: 'Slow But Real' }],
        source: 'merged',
        stale: false,
      }
    },
  }
  const dispose = setupWebRoutes(
    fakeContext(ws),
    { enabled: true, model: 'gemini-3.8-flash', modelDiscoveryTimeoutMs: 100 },
    slow,
  )

  // A poll is bounded by the one configured deadline.
  const statusRoute = ws.routes.get('/plugins/agy-cli/status')
  assert.ok(statusRoute)
  const poll = fakeResponse()
  await new Promise((resolve) => {
    poll.res.on('finish', resolve)
    statusRoute.handler(fakeRequest('GET', '/plugins/agy-cli/status'), poll.res)
  })
  assert.equal(poll.json.catalog.source, 'unavailable', 'the poll must give up at modelDiscoveryTimeoutMs')

  // The click is not: it awaits the discovery bare, so the 250ms answer lands.
  const route = ws.routes.get('/plugins/agy-cli/pool/refresh-quota')
  assert.ok(route)
  const clickStarted = Date.now()
  const click = fakeResponse()
  await new Promise((resolve) => {
    click.res.on('finish', resolve)
    route.handler(fakeRequest('POST', '/plugins/agy-cli/pool/refresh-quota'), click.res)
  })
  const waited = Date.now() - clickStarted
  assert.ok(waited >= 200, `refresh-quota must wait for the slow discovery (waited ${waited}ms)`)
  assert.equal(click.json.catalog.source, 'merged')
  assert.ok(click.json.catalogModels.map(m => m.id).includes('m-slow-but-real'))
  dispose()
})

test('web router: built artifact no longer carries the old 4s discovery deadline', () => {
  // Negative guard on the compiled panel router: the hardcoded 4s discovery
  // deadline (DISCOVERY_AWAIT_MS) must be gone, otherwise the module-scope
  // constant could creep back in without any behavioural test noticing that a
  // second, shorter deadline is bounding discovery again.
  const built = readFileSync(new URL('../lib/web/router.js', import.meta.url), 'utf8')
  assert.equal(built.includes('DISCOVERY_AWAIT_MS'), false, 'the 4s discovery deadline constant must not survive the build')
})

const PANEL_ROUTES = [
  '/plugins/agy-cli/diagnose',
  '/plugins/agy-cli/card-ping',
  '/plugins/agy-cli/status',
  '/plugins/agy-cli/config',
  '/plugins/agy-cli/pool/refresh-quota',
  '/plugins/agy-cli/auth',
]

test('web router: every panel route asks the carrier for required admission', () => {
  // DSH 0.3 gates carrier routes behind host authentication by default. Stating
  // `auth: 'required'` on each registration is what keeps the refusal half of
  // the boundary intact now that the handler no longer self-checks — a route
  // silently opting into `anonymous` (or omitting the policy, if a future
  // carrier changed its default) is the regression this asserts against.
  const ws = fakeWebServer()
  const dispose = setupWebRoutes(fakeContext(ws), { enabled: true, model: 'gemini-3.8-flash' })
  for (const path of PANEL_ROUTES) {
    const route = ws.routes.get(path)
    assert.ok(route, `${path} is registered`)
    assert.equal(route.auth, 'required', `${path} must declare auth: 'required'`)
  }
  dispose()
})

test('web router: unauthenticated and hostile-Origin requests are still refused', async () => {
  // The carrier answers this decision itself before any handler runs, so the
  // test replays that verdict through `carrierDispatch` instead of stubbing a
  // connection method DSH 0.3 no longer exposes. What matters here is that the
  // business payload never leaks past a refusal.
  const ws = fakeWebServer()
  const dispose = setupWebRoutes(fakeContext(ws), { enabled: true, model: 'gemini-3.8-flash' })

  const unauthenticated = await carrierDispatch(ws, '/plugins/agy-cli/status', { verdict: 401 })
  assert.equal(unauthenticated.status, 401)
  assert.equal(unauthenticated.json.ok, false)
  assert.equal(unauthenticated.json.error, 'unauthorized')
  assert.equal('plugin' in unauthenticated.json, false, 'the business handler payload must not leak past the guard')

  const crossSite = await carrierDispatch(ws, '/plugins/agy-cli/status', {
    headers: { 'sec-fetch-site': 'cross-site' },
    verdict: 403,
  })
  assert.equal(crossSite.status, 403)
  assert.equal(crossSite.json.ok, false)
  assert.equal(crossSite.json.error, 'forbidden')
  assert.equal('plugin' in crossSite.json, false, 'the business handler payload must not leak past the guard')

  const hostileOrigin = await carrierDispatch(ws, '/plugins/agy-cli/config', {
    method: 'POST',
    body: { key: 'defaultEffort', value: 'high' },
    headers: { origin: 'http://evil.example' },
    verdict: 403,
  })
  assert.equal(hostileOrigin.status, 403)
  assert.equal(hostileOrigin.json.error, 'forbidden')
  assert.equal(hostileOrigin.json.key, undefined, 'the config write must not run for a hostile Origin')

  dispose()
})

test('web router: a non-loopback peer is refused by the route itself', async () => {
  // Defence in depth. The carrier already refuses foreign peers, but this panel
  // only serves the local GUI, so the handler repeats the check rather than
  // trusting a carrier policy that could loosen later.
  const ws = fakeWebServer()
  const dispose = setupWebRoutes(fakeContext(ws), { enabled: true, model: 'gemini-3.8-flash' })
  const route = ws.routes.get('/plugins/agy-cli/status')
  assert.ok(route)

  const req = fakeRequest('GET', '/plugins/agy-cli/status')
  req.socket = { remoteAddress: '10.1.2.3' }
  const resp = fakeResponse()
  await new Promise((resolve) => {
    resp.res.on('finish', resolve)
    route.handler(req, resp.res)
  })

  assert.equal(resp.status, 403)
  assert.equal(resp.json.ok, false)
  assert.equal(resp.json.error, 'loopback only')
  assert.equal('plugin' in resp.json, false, 'the business handler payload must not leak past the guard')
  dispose()
})

test('web router: DSH 0.3 connection shape reaches every panel route', async () => {
  // Regression for the 0.20.0 breakage: the router called
  // `connection.requestRejection()`, which DSH 0.3 removed, and the resulting
  // throw turned every `/plugins/agy-cli/*` route into 403
  // 'host admission unavailable'. `fakeContext`'s default stub is exactly the
  // 0.3 shape (`admit` / `authentication`, no `requestRejection`), so a router
  // that still probed the old method fails here.
  const ws = fakeWebServer()
  const dispose = setupWebRoutes(fakeContext(ws), { enabled: true, model: 'gemini-3.8-flash' })
  try {
    const status = await carrierDispatch(ws, '/plugins/agy-cli/status')
    assert.equal(status.status, 200)
    assert.equal(status.json.plugin, 'dsh-agy-cli')
    assert.equal(status.json.enabled, true)
    assert.notEqual(status.json.error, 'host admission unavailable')

    const refresh = await carrierDispatch(ws, '/plugins/agy-cli/pool/refresh-quota', { method: 'POST' })
    assert.equal(refresh.status, 200)
    assert.equal(refresh.json.ok, true)
    assert.notEqual(refresh.json.error, 'host admission unavailable')

    for (const path of ['/plugins/agy-cli/diagnose', '/plugins/agy-cli/auth']) {
      const answer = await carrierDispatch(ws, path)
      assert.equal(answer.status, 200, `${path} must answer 200`)
      assert.notEqual(answer.json.error, 'host admission unavailable', `${path} must not report an unavailable admission service`)
    }

    const ping = await carrierDispatch(ws, '/plugins/agy-cli/card-ping', {
      method: 'POST',
      body: { props: ['plugins.bundle.config'] },
    })
    assert.equal(ping.status, 200, 'card-ping must answer 200')

    const config = await carrierDispatch(ws, '/plugins/agy-cli/config', {
      method: 'POST',
      body: { key: 'defaultEffort', value: 'high' },
    })
    assert.equal(config.status, 200)
    assert.equal(config.json.ok, true)
  } finally {
    dispose()
  }
})

test('web router: a profile without a connection service still fails closed', async () => {
  // Admission is the carrier's job, but a profile with no `connection` service
  // at all cannot have gone through carrier admission either. The handler keeps
  // refusing it (403 'host admission unavailable'), so dropping the service is
  // never a way to reach the panel on the loopback fence alone. What changed in
  // DSH 0.3 is only *how* it checks: the service's presence, not a call into the
  // removed `requestRejection()`.
  const ws = fakeWebServer()
  const ctx = fakeContext(ws, { connection: undefined })
  const dispose = setupWebRoutes(ctx, { enabled: true, model: 'gemini-3.8-flash' })
  const resp = await carrierDispatch(ws, '/plugins/agy-cli/status')
  assert.equal(resp.status, 403)
  assert.equal(resp.json.ok, false)
  assert.equal(resp.json.error, 'host admission unavailable')
  assert.equal('plugin' in resp.json, false, 'the business handler payload must not leak past the guard')
  dispose()
})

// Startup warm-up coverage: `apply()` does `void modelDiscovery.discover(...)`
// before the enabled check (src/index.ts). It is deliberately not exercised
// here because apply() builds its own AgyModelDiscovery from config with no
// injection seam; testing it would either spawn a real `agy models` child or
// require a production-only test hook, neither acceptable in this card. The
// warm-up is recorded as a documented manual/real-machine check in
// review-cycle-report.md.
