import {
  AGY_MCP_BRIDGE_UNREACHABLE_EVENT,
} from './helpers/diagnostic-log-path.mjs'

import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { startDshMcpBridge } from '../lib/mcp/bridge.js'
import { bridgeUnreachableRecord } from '../lib/provider/agy.js'

const SERVER_VERSION = '1.0.0'

/** A fake host HTTP carrier that records the routes plugins claim. */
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

const batchOf = (exec, result) => ({ results: [{ callId: exec.calls[0].id, result }] })

function bridgeTools() {
  return {
    schemas: () => [{ name: 'read', description: 'r', parameters: { type: 'object' } }],
    execute: async exec => batchOf(exec, { isError: false, value: 'ok', content: [{ type: 'text', text: 'ok' }] }),
  }
}

/** Drive the mounted route the way AGY would: loopback socket, bearer token. */
async function postRoute(webServer, path, token, body) {
  const route = webServer.routes.get(path)
  assert.ok(route, `route ${path} is mounted`)
  let status
  const res = {
    headersSent: false,
    writeHead(code) {
      status = code
      this.headersSent = true
    },
    end() {},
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
  return status
}

async function startBridge(root) {
  const webServer = fakeWebServer()
  const bridge = await startDshMcpBridge({
    webServer,
    tools: bridgeTools(),
    serverVersion: SERVER_VERSION,
    agyConfigRoot: root,
    agySettingsRoot: root,
  })
  return { webServer, bridge }
}

test('reachable not recorded: a request counts before the bearer gate and no diagnostic is judged', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agy-mcp-reachable-'))
  try {
    const { webServer, bridge } = await startBridge(root)
    try {
      const path = new URL(bridge.url).pathname
      assert.equal(bridge.endpoint.requestStats().count, 0)
      // Counted before loopback/bearer checks: a refused caller is still a caller,
      // so a 401 must not read as "the bridge was never contacted".
      const status = await postRoute(webServer, path, 'wrong-token', '{}')
      assert.equal(status, 401)
      const stats = bridge.endpoint.requestStats()
      assert.equal(stats.count, 1)
      assert.equal(typeof stats.lastAt, 'number')

      const record = bridgeUnreachableRecord({
        toolSchemaCount: 1,
        useToolBridge: true,
        turnSucceeded: true,
        requestDelta: stats.count,
        registeredUrl: bridge.url,
        lastRequestAt: stats.lastAt,
        at: 1,
      })
      assert.equal(record, undefined)
    } finally {
      await bridge.dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('unreachable recorded: schemas advertised with zero requests produce one diagnostic', () => {
  const input = {
    toolSchemaCount: 129,
    useToolBridge: true,
    turnSucceeded: true,
    requestDelta: 0,
    registeredUrl: 'http://127.0.0.1:51303/api/dsh-agy-cli/mcp/abc',
    lastRequestAt: undefined,
    at: 123,
  }
  const record = bridgeUnreachableRecord(input)
  assert.equal(record.event, 'agy.mcp.bridge-unreachable')
  assert.equal(record.event, AGY_MCP_BRIDGE_UNREACHABLE_EVENT)
  assert.equal(record.registeredUrl, 'http://127.0.0.1:51303/api/dsh-agy-cli/mcp/abc')
  assert.equal(record.at, 123)

  // A turn that did not succeed may never have run AGY at all: no verdict.
  assert.equal(bridgeUnreachableRecord({ ...input, turnSucceeded: false }), undefined)
  // Text-only turns and turns the bridge never carried are not unreachable.
  assert.equal(bridgeUnreachableRecord({ ...input, toolSchemaCount: 0, requestDelta: 0 }), undefined)
  assert.equal(bridgeUnreachableRecord({ ...input, useToolBridge: false }), undefined)
  // A caller did arrive: the bridge is reachable even if AGY called no tools.
  assert.equal(bridgeUnreachableRecord({ ...input, requestDelta: 2 }), undefined)
  // No counter window (endpoint unavailable) means no verdict.
  assert.equal(bridgeUnreachableRecord({ ...input, requestDelta: undefined }), undefined)
})
