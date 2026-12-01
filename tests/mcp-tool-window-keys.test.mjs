import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { createToolActivityGate } from '../lib/agy/idle-gate.js'
import { startDshMcpBridge } from '../lib/mcp/bridge.js'
import { MCP_PROTOCOL_VERSION } from '../lib/mcp/protocol.js'

const DSH_SESSION = 'dsh-session-a'
const OTHER_SESSION = 'dsh-session-b'
const AGY_HANDLE = 'agy-conversation-7'

function fakeWebServer() {
  const routes = new Map()
  return {
    port: 43121,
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

const initializeFrame = id => JSON.stringify({
  jsonrpc: '2.0',
  id,
  method: 'initialize',
  params: { protocolVersion: MCP_PROTOCOL_VERSION },
})

const callFrame = (id, sessionId) => JSON.stringify({
  jsonrpc: '2.0',
  id,
  method: 'tools/call',
  params: {
    name: 'read',
    arguments: {},
    ...(sessionId === undefined ? {} : { _meta: { sessionId } }),
  },
})

function recorder() {
  const calls = []
  return { calls, sink: { pause: () => calls.push('pause'), resume: () => calls.push('resume') } }
}

// The tool blocks until the test releases it, so the pause window can be read
// while the call is still in flight.
function blockingTools() {
  let markStarted
  let release
  const started = new Promise(resolve => { markStarted = resolve })
  const gate = new Promise(resolve => { release = resolve })
  return {
    started,
    release: () => release(),
    schemas: () => [{ name: 'read', description: 'r', parameters: { type: 'object', properties: {} } }],
    async execute(exec) {
      markStarted()
      await gate
      return {
        results: [{
          callId: exec.calls[0].id,
          result: { isError: false, value: 'ok', content: [{ type: 'text', text: 'ok' }] },
        }],
      }
    },
  }
}

async function startBridge(gate, tools) {
  const configRoot = await mkdtemp(join(tmpdir(), 'dsh-agy-tool-window-'))
  const webServer = fakeWebServer()
  const events = []
  const bridge = await startDshMcpBridge({
    webServer,
    tools,
    serverVersion: '1.0.0',
    agyConfigRoot: configRoot,
    agySettingsRoot: configRoot,
    onToolActivity: (phase, sessionKey) => {
      events.push({ phase, key: sessionKey })
      gate.emit(phase, sessionKey)
    },
  })
  assert.equal(bridge.active, true, bridge.inactiveReason)
  return {
    bridge,
    webServer,
    events,
    path: new URL(bridge.url).pathname,
    token: bridge.endpoint.token,
    async dispose() {
      await bridge.dispose()
      await rm(configRoot, { recursive: true, force: true })
    },
  }
}

async function callTool(context, id, sessionId) {
  const initialize = await postRoute(context.webServer, context.path, context.token, initializeFrame(id))
  assert.equal(initialize.status, 200, initialize.body)
  return postRoute(context.webServer, context.path, context.token, callFrame(id + 1, sessionId))
}

function withTimeout(promise, label, ms = 5000) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
      timer.unref?.()
    }),
  ])
}

test('a tool call carrying AGY own handle still pauses the DSH session clock', async () => {
  const gate = createToolActivityGate()
  const tools = blockingTools()
  const context = await startBridge(gate, tools)
  try {
    const dsh = recorder()
    const releaseDsh = gate.register(DSH_SESSION, dsh.sink)
    context.bridge.setSession(DSH_SESSION)
    const pending = callTool(context, 10, AGY_HANDLE)
    await withTimeout(tools.started, 'tool start')
    assert.deepEqual(dsh.calls, ['pause'])
    assert.equal(gate.depthOf(DSH_SESSION), 1)
    assert.equal(gate.depthOf(AGY_HANDLE), 1)
    tools.release()
    const response = await pending
    assert.equal(response.status, 200, response.body)
    assert.deepEqual(dsh.calls, ['pause', 'resume'])
    assert.equal(gate.depthOf(DSH_SESSION), 0)
    assert.equal(gate.depthOf(AGY_HANDLE), 0)
    assert.deepEqual(
      context.events.map(event => `${event.phase}:${event.key}`),
      [`start:${AGY_HANDLE}`, `start:${DSH_SESSION}`, `end:${AGY_HANDLE}`, `end:${DSH_SESSION}`],
      'the bridge reports the call under both session keys',
    )
    releaseDsh()
  } finally {
    await context.dispose()
  }
})

test('the activity event also reaches a sink registered under AGY own handle', async () => {
  const gate = createToolActivityGate()
  const tools = blockingTools()
  const context = await startBridge(gate, tools)
  try {
    const agy = recorder()
    const releaseAgy = gate.register(AGY_HANDLE, agy.sink)
    context.bridge.setSession(DSH_SESSION)
    const pending = callTool(context, 20, AGY_HANDLE)
    await withTimeout(tools.started, 'tool start')
    assert.deepEqual(agy.calls, ['pause'])
    tools.release()
    const response = await pending
    assert.equal(response.status, 200, response.body)
    assert.deepEqual(agy.calls, ['pause', 'resume'])
    releaseAgy()
  } finally {
    await context.dispose()
  }
})

test('a request with no _meta pauses through the transport handle', async () => {
  const gate = createToolActivityGate()
  const tools = blockingTools()
  const context = await startBridge(gate, tools)
  try {
    const dsh = recorder()
    const releaseDsh = gate.register(DSH_SESSION, dsh.sink)
    context.bridge.setSession(DSH_SESSION)
    const pending = callTool(context, 30, undefined)
    await withTimeout(tools.started, 'tool start')
    assert.deepEqual(dsh.calls, ['pause'])
    assert.equal(gate.depthOf(DSH_SESSION), 1)
    tools.release()
    const response = await pending
    assert.equal(response.status, 200, response.body)
    assert.deepEqual(dsh.calls, ['pause', 'resume'])
    assert.deepEqual(
      context.events.map(event => `${event.phase}:${event.key}`),
      [`start:${DSH_SESSION}`, `end:${DSH_SESSION}`],
      'a request without _meta is reported under the transport handle only',
    )
    releaseDsh()
  } finally {
    await context.dispose()
  }
})

test('a tool call in one session never pauses another session', async () => {
  const gate = createToolActivityGate()
  const tools = blockingTools()
  const context = await startBridge(gate, tools)
  try {
    const dsh = recorder()
    const other = recorder()
    const releaseDsh = gate.register(DSH_SESSION, dsh.sink)
    const releaseOther = gate.register(OTHER_SESSION, other.sink)
    context.bridge.setSession(DSH_SESSION)
    const pending = callTool(context, 40, AGY_HANDLE)
    await withTimeout(tools.started, 'tool start')
    assert.deepEqual(dsh.calls, ['pause'])
    assert.deepEqual(other.calls, [])
    assert.equal(gate.depthOf(OTHER_SESSION), 0)
    tools.release()
    const response = await pending
    assert.equal(response.status, 200, response.body)
    assert.deepEqual(other.calls, [])
    releaseDsh()
    releaseOther()
  } finally {
    await context.dispose()
  }
})
