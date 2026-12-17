import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  acquireDshMcpBridge,
  AGY_MCP_SERVER_NAME,
  dshMcpBridgeKey,
  releaseDshMcpBridge,
  retainDshMcpBridge,
  startDshMcpBridge,
} from '../lib/mcp/bridge.js'
import { MCP_PROTOCOL_VERSION } from '../lib/mcp/protocol.js'

const batchOf = (exec, result) => ({ results: [{ callId: exec.calls[0].id, result }] })

function fakeWebServer(port = 43117) {
  const routes = new Map()
  return {
    port,
    host: '127.0.0.1',
    routes,
    register(route) {
      if (routes.has(route.path)) throw new Error(`webserver: duplicate exact route "${route.path}"`)
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  }
}

async function postRoute(webServer, path, token, body) {
  const route = webServer.routes.get(path)
  assert.ok(route, `route ${path} is mounted`)
  let status
  let payload = ''
  const res = {
    headersSent: false,
    writeHead(code) {
      status = code
      this.headersSent = true
    },
    end(chunk) {
      if (chunk !== undefined) payload += chunk
    },
  }
  const req = {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(body, 'utf8')
    },
  }
  await route.handler(req, res)
  return { status, body: payload }
}

function initializeFrame(id) {
  return JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: { protocolVersion: MCP_PROTOCOL_VERSION },
  })
}

function fakeTools() {
  return {
    schemas: () => [
      { name: 'read', description: 'r', parameters: { type: 'object', properties: {} } },
      { name: 'write', description: 'w', parameters: { type: 'object', properties: {} } },
    ],
    async execute(exec) {
      return batchOf(exec, { isError: false, value: 'ok', content: [{ type: 'text', text: 'ok' }] })
    },
  }
}

function bridgeOptions(webServer, configRoot, overrides = {}) {
  return {
    webServer,
    tools: fakeTools(),
    serverVersion: '1.0.0',
    agyConfigRoot: configRoot,
    agySettingsRoot: configRoot,
    ...overrides,
  }
}

const tick = (ms = 10) => new Promise(resolve => setTimeout(resolve, ms))
async function waitFor(check, timeoutMs = 15000, intervalMs = 10) {
  const deadline = Date.now() + timeoutMs
  while (true) {
    if (await check()) return
    if (Date.now() >= deadline) throw new Error('timed out waiting for condition')
    await tick(intervalMs)
  }
}

// The bridge ships its connection in-band and writes nothing into AGY's own
// files. Both assertions are per-test invariants: a stability test that leaves
// a config behind has already failed the contract.
async function assertNoAgyWrites(root) {
  assert.equal(await readFile(join(root, 'mcp_config.json'), 'utf8').catch(() => undefined), undefined,
    'no server entry is written to AGY config')
  assert.equal(await readFile(join(root, 'settings.json'), 'utf8').catch(() => undefined), undefined,
    'no allow rule is written to AGY settings')
}

const descriptorUrl = bridge => new URL(bridge.describe().url)
const descriptorToken = bridge => bridge.describe().headers[0].value

async function settleRelease(root, key, webServer) {
  await releaseDshMcpBridge(root, key)
  try {
    await waitFor(() => webServer.routes.size === 0)
  } catch (error) {
    const state = root[Symbol.for('dsh-agy-cli.mcpBridgeState')]
    const live = state?.live?.has(key)
    throw new Error(`settleRelease timed out: routes=${webServer.routes.size} live=${live}`, { cause: error })
  }
  await tick(20)
}

test('same identity mount keeps route and token, and rejects a wrong token', async () => {
  const configRoot = await mkdtemp(join(tmpdir(), 'agy-mcp-identity-'))
  try {
    const webServer = fakeWebServer()
    const identity = { token: 'stable-token-first', routeSegment: 'stable-route-first' }
    const first = await startDshMcpBridge(bridgeOptions(webServer, configRoot, { identity }))
    assert.equal(first.active, true)
    const path = new URL(first.url).pathname
    assert.equal(path, `/api/dsh-agy-cli/mcp/${identity.routeSegment}`)
    assert.equal(first.describe().url, first.url)
    assert.equal(descriptorToken(first), `Bearer ${identity.token}`)

    const wrong = await postRoute(webServer, path, 'wrong-token', initializeFrame(1))
    assert.equal(wrong.status, 401)

    await first.dispose()
    assert.equal(webServer.routes.size, 0)
    await assertNoAgyWrites(configRoot)

    const second = await startDshMcpBridge(bridgeOptions(webServer, configRoot, { identity }))
    assert.equal(second.active, true)
    assert.equal(new URL(second.url).pathname, path)
    assert.equal(second.endpoint.token, identity.token)
    assert.equal(descriptorUrl(second).pathname, path)
    const initialize = await postRoute(webServer, path, identity.token, initializeFrame(2))
    assert.equal(initialize.status, 200)
    assert.equal(JSON.parse(initialize.body).result.serverInfo.name, AGY_MCP_SERVER_NAME)
    await assertNoAgyWrites(configRoot)
    await second.dispose()
  } finally {
    await rm(configRoot, { recursive: true, force: true })
  }
})

test('release, retain, and acquire reuse the live bridge without remounting', async () => {
  const root = {}
  const configRoot = await mkdtemp(join(tmpdir(), 'agy-mcp-retain-'))
  try {
    const webServer = fakeWebServer()
    const tools = fakeTools()
    const key = dshMcpBridgeKey({ agyConfigRoot: configRoot, agySettingsRoot: configRoot })
    const first = await acquireDshMcpBridge(root, key, bridgeOptions(webServer, configRoot, { tools }))
    assert.equal(first.active, true)
    const path = new URL(first.url).pathname

    releaseDshMcpBridge(root, key)
    retainDshMcpBridge(root, key)
    const second = await acquireDshMcpBridge(root, key, bridgeOptions(webServer, configRoot, {
      tools,
      logger: () => {},
      sessionControllerLookup: () => undefined,
      agentsLookup: () => undefined,
    }))
    assert.strictEqual(second, first, 'retain cancels the release timer')
    await tick()
    const third = await acquireDshMcpBridge(root, key, bridgeOptions(webServer, configRoot, {
      tools,
      logger: message => void message,
    }))
    assert.strictEqual(third, first, 'logger and lookup changes do not rebuild the bridge')
    assert.equal(webServer.routes.size, 1, 'no duplicate route is mounted')
    assert.equal(new URL(third.url).pathname, path)
    assert.equal(third.describe().url, third.url)

    await settleRelease(root, key, webServer)
    await assertNoAgyWrites(configRoot)
  } finally {
    await rm(configRoot, { recursive: true, force: true })
  }
})

test('release timer disposes the bridge and the next acquire reuses the first identity', async () => {
  const root = {}
  const configRoot = await mkdtemp(join(tmpdir(), 'agy-mcp-release-'))
  try {
    const webServer = fakeWebServer()
    const key = dshMcpBridgeKey({ agyConfigRoot: configRoot, agySettingsRoot: configRoot })
    const first = await acquireDshMcpBridge(root, key, bridgeOptions(webServer, configRoot))
    const identity = first.identity
    const path = new URL(first.url).pathname
    assert.ok(webServer.routes.has(path))

    await settleRelease(root, key, webServer)
    assert.equal(webServer.routes.size, 0, 'the release timer disposes the endpoint')
    await assertNoAgyWrites(configRoot)

    const second = await acquireDshMcpBridge(root, key, bridgeOptions(webServer, configRoot))
    assert.equal(second.active, true, second.inactiveReason)
    assert.notStrictEqual(second, first)
    assert.strictEqual(second.identity, identity)
    assert.equal(new URL(second.url).pathname, path)
    assert.equal(second.endpoint.token, identity.token)
    assert.equal(descriptorToken(second), `Bearer ${identity.token}`)
    assert.equal(descriptorUrl(second).pathname, path)
    assert.equal(webServer.routes.size, 1)
    await assertNoAgyWrites(configRoot)

    await settleRelease(root, key, webServer)
  } finally {
    await rm(configRoot, { recursive: true, force: true })
  }
})

test('webServer change rebuilds the bridge but keeps identity and descriptor unchanged', async () => {
  const root = {}
  const configRoot = await mkdtemp(join(tmpdir(), 'agy-mcp-webserver-'))
  try {
    const firstWebServer = fakeWebServer()
    const secondWebServer = fakeWebServer()
    const key = dshMcpBridgeKey({ agyConfigRoot: configRoot, agySettingsRoot: configRoot })
    const first = await acquireDshMcpBridge(root, key, bridgeOptions(firstWebServer, configRoot))
    const identity = first.identity
    const path = new URL(first.url).pathname

    const second = await acquireDshMcpBridge(root, key, bridgeOptions(secondWebServer, configRoot))
    assert.notStrictEqual(second, first)
    assert.strictEqual(second.identity, identity)
    assert.equal(firstWebServer.routes.size, 0, 'the old carrier route is released')
    assert.equal(secondWebServer.routes.size, 1)
    assert.equal(second.url, first.url)
    assert.equal(new URL(second.url).pathname, path)
    assert.deepEqual(second.describe(), first.describe(), 'the in-band descriptor survives the rebuild')
    await assertNoAgyWrites(configRoot)

    const initialize = await postRoute(secondWebServer, path, identity.token, initializeFrame(7))
    assert.equal(initialize.status, 200)

    await settleRelease(root, key, secondWebServer)
  } finally {
    await rm(configRoot, { recursive: true, force: true })
  }
})

test('tool allowlist content change rebuilds while the first identity survives', async () => {
  const root = {}
  const configRoot = await mkdtemp(join(tmpdir(), 'agy-mcp-inputs-'))
  try {
    const webServer = fakeWebServer()
    const tools = fakeTools()
    const key = dshMcpBridgeKey({ agyConfigRoot: configRoot, agySettingsRoot: configRoot })
    const options = bridgeOptions(webServer, configRoot, { tools, toolAllowlist: ['read'] })
    const first = await acquireDshMcpBridge(root, key, options)
    const identity = first.identity

    const same = await acquireDshMcpBridge(root, key, bridgeOptions(webServer, configRoot, {
      tools,
      toolAllowlist: ['read'],
      logger: () => {},
    }))
    assert.strictEqual(same, first)

    const rebuilt = await acquireDshMcpBridge(root, key, bridgeOptions(webServer, configRoot, {
      tools,
      toolAllowlist: ['read', 'write'],
    }))
    assert.notStrictEqual(rebuilt, first)
    assert.strictEqual(rebuilt.identity, identity)
    assert.equal(webServer.routes.size, 1, 'rebuild replaces the old route')
    assert.equal(new URL(rebuilt.url).pathname, new URL(first.url).pathname)
    assert.deepEqual(rebuilt.describe(), first.describe(), 'the in-band descriptor is unchanged')
    await assertNoAgyWrites(configRoot)

    await settleRelease(root, key, webServer)
  } finally {
    await rm(configRoot, { recursive: true, force: true })
  }
})
