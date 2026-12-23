import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { McpServerSession } from '../lib/mcp/protocol.js'
import { mountMcpEndpoint } from '../lib/mcp/endpoint.js'
import { projectDshTools } from '../lib/mcp/tool-projection.js'
import { startDshMcpBridge } from '../lib/mcp/bridge.js'

const batchOf = (exec, result) => ({ results: [{ callId: exec.calls[0].id, result }] })
const AGY_SESSION = { sessionId: 'agy-conversation-same-turn' }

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

async function callRoute(webServer, path, token, { method = 'POST', body } = {}) {
  const route = webServer.routes.get(path)
  assert.ok(route, `route ${path} is mounted`)
  let status
  let headers = {}
  let payload = ''
  const res = {
    headersSent: false,
    writeHead(code, responseHeaders = {}) {
      status = code
      headers = responseHeaders
      this.headersSent = true
    },
    end(chunk) {
      if (chunk !== undefined) payload += chunk
    },
  }
  const req = {
    method,
    headers: { authorization: `Bearer ${token}` },
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(body, 'utf8')
    },
  }
  await route.handler(req, res)
  return { status, headers, body: payload }
}

async function withBridge(options, run) {
  const root = await mkdtemp(join(tmpdir(), 'agy-mcp-same-turn-'))
  const webServer = fakeWebServer()
  const bridge = await startDshMcpBridge({
    webServer,
    adaptiveBaseOnly: true,
    serverVersion: '1.0.0',
    agyConfigRoot: root,
    agySettingsRoot: root,
    ...options,
  })
  try {
    assert.ok(bridge.active, `bridge should be active: ${bridge.inactiveReason ?? 'unknown reason'}`)
    const path = new URL(bridge.url).pathname
    const rpc = async (id, method, params = {}) => {
      const response = await callRoute(webServer, path, bridge.endpoint.token, {
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      })
      assert.equal(response.status, 200)
      return JSON.parse(response.body).result
    }
    await run({ bridge, rpc })
  } finally {
    await bridge.dispose()
    await rm(root, { recursive: true, force: true })
  }
}

function hostTools(executions, extra = {}) {
  return {
    schemas: () => [
      { name: 'pwsh', description: 'Terminal execution', parameters: { type: 'object' } },
      { name: 'read', description: 'Read files', parameters: { type: 'object' } },
      {
        name: 'list_bots',
        description: 'List bots in the workspace',
        parameters: { type: 'object', properties: { limit: { type: 'number' } }, additionalProperties: false },
      },
      {
        name: 'delegate_work',
        description: 'Delegate a task to another bot',
        parameters: {
          type: 'object',
          properties: { bot: { type: 'string' }, task: { type: 'string' } },
          required: ['bot', 'task'],
        },
      },
    ],
    async execute(exec) {
      const call = exec.calls[0]
      executions.push({ name: call.name, args: JSON.parse(call.arguments), agent: exec.agent })
      return batchOf(exec, { isError: false, content: [{ type: 'text', text: `executed ${call.name}` }] })
    },
    ...extra,
  }
}

test('MCP initialize advertises no list-change notifications and the endpoint accepts only POST', async () => {
  const session = new McpServerSession({
    serverName: 'dsh',
    serverVersion: '1.0.0',
    instructions: 'bridge',
    listTools: async () => [],
    callTool: async () => ({ content: [], isError: false }),
  })
  const initialized = await session.handleMessage(JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18' },
  }))
  // No server-to-client stream exists, so advertising listChanged:true would
  // promise a notification the endpoint cannot deliver.
  assert.deepEqual(initialized.result.capabilities, { tools: { listChanged: false } })

  const webServer = fakeWebServer()
  const endpoint = mountMcpEndpoint(webServer, {
    serverName: 'dsh',
    serverVersion: '1.0.0',
    instructions: 'bridge',
    listTools: async () => [],
    callTool: async () => ({ content: [], isError: false }),
  })
  try {
    const path = new URL(endpoint.url).pathname
    const get = await callRoute(webServer, path, endpoint.token, { method: 'GET' })
    assert.equal(get.status, 405)
    assert.equal(get.headers.allow, 'POST')
    const post = await callRoute(webServer, path, endpoint.token, {
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
    })
    assert.equal(post.status, 200)
  } finally {
    endpoint.dispose()
  }
})

test('adaptive projection declares a fixed same-turn forwarder without exposing clipped tools', () => {
  const schemas = () => [
    { name: 'pwsh', description: 'Terminal execution', parameters: { type: 'object' } },
    { name: 'list_bots', description: 'List bots', parameters: { type: 'object' } },
    { name: 'delegate_work', description: 'Delegate work', parameters: { type: 'object' } },
  ]
  const adaptive = projectDshTools({ schemas }, { adaptiveBaseOnly: true })
  const names = adaptive.tools.map(tool => tool.name)
  assert.ok(names.includes('dsh_call_tool'))
  assert.ok(names.includes('dsh_discover_tools'))
  assert.ok(names.includes('pwsh'))
  assert.ok(!names.includes('list_bots'))
  assert.ok(!names.includes('delegate_work'))

  const forwarder = adaptive.tools.find(tool => tool.name === 'dsh_call_tool')
  assert.ok(forwarder)
  assert.deepEqual(forwarder.inputSchema.required, ['name'])
  assert.equal(forwarder.inputSchema.properties.name.type, 'string')
  assert.equal(forwarder.inputSchema.properties.arguments.type, 'object')
  assert.equal(forwarder.inputSchema.properties.arguments.additionalProperties, true)
  assert.match(forwarder.description, /dsh_discover_tools/)
  assert.match(forwarder.description, /same turn/i)

  const discover = adaptive.tools.find(tool => tool.name === 'dsh_discover_tools')
  assert.ok(discover)
  assert.doesNotMatch(discover.description, /immediately callable in the same session/)
  assert.match(discover.description, /dsh_call_tool/)
  assert.match(discover.description, /next turn/i)

  // Full projection and an explicit allowlist keep their old shape: the
  // forwarder costs nothing outside adaptive mode and never widens an allowlist.
  const full = projectDshTools({ schemas })
  assert.ok(!full.tools.some(tool => tool.name === 'dsh_call_tool'))
  assert.ok(!full.tools.some(tool => tool.name === 'dsh_discover_tools'))
  const allowlisted = projectDshTools({ schemas }, { adaptiveBaseOnly: true, allowlist: ['pwsh'] })
  assert.deepEqual(allowlisted.tools.map(tool => tool.name), ['pwsh'])
})

test('a tool mounted by dsh_discover_tools is callable in the same turn through dsh_call_tool', async () => {
  const executions = []
  const activity = []
  const agent = { id: 'agent-same-turn' }
  await withBridge({
    tools: hostTools(executions),
    sessionController: { async resolveAgent() { return agent } },
    onToolActivity: (phase, sessionHandle) => activity.push(`${phase}:${sessionHandle}`),
  }, async ({ rpc }) => {
    // This first tools/list is the declaration table AGY caches for the turn.
    const declared = await rpc(1, 'tools/list', { _meta: AGY_SESSION })
    const declaredNames = declared.tools.map(tool => tool.name)
    assert.ok(declaredNames.includes('dsh_call_tool'), 'the forwarder must be declared before any mounting happens')
    assert.ok(declaredNames.includes('dsh_discover_tools'))
    assert.ok(!declaredNames.includes('list_bots'), 'a clipped tool is absent from the initial declaration table')
    assert.ok(!declaredNames.includes('delegate_work'))

    const discovery = await rpc(2, 'tools/call', {
      _meta: AGY_SESSION,
      name: 'dsh_discover_tools',
      arguments: { query: 'list bots', mount: ['list_bots'] },
    })
    assert.equal(discovery.isError, false)
    const payload = JSON.parse(discovery.content[0].text)
    assert.deepEqual(payload.newlyMounted, ['list_bots'])
    assert.ok(payload.currentlyMounted.includes('list_bots'))
    assert.match(payload.sameTurnCall, /dsh_call_tool/)
    assert.match(payload.sameTurnCall, /same turn/i)

    // No second tools/list happens here: the model can only use tools from the
    // first declaration table, and dsh_call_tool is one of them.
    const forwarded = await rpc(3, 'tools/call', {
      _meta: AGY_SESSION,
      name: 'dsh_call_tool',
      arguments: { name: 'list_bots', arguments: { limit: 5 } },
    })
    assert.equal(forwarded.isError, false)
    assert.match(forwarded.content[0].text, /executed list_bots/)
    assert.deepEqual(executions, [{ name: 'list_bots', args: { limit: 5 }, agent }])
    assert.ok(activity.includes('start:agy-conversation-same-turn'))
    assert.ok(activity.includes('end:agy-conversation-same-turn'))

    // A never-mounted host tool also runs through the fixed forwarder: the
    // bridge's existing on-call mount fallback fills the next turn's list.
    const delegated = await rpc(4, 'tools/call', {
      _meta: AGY_SESSION,
      name: 'dsh_call_tool',
      arguments: { name: 'delegate_work', arguments: { bot: 'alpha', task: 'ship' } },
    })
    assert.equal(delegated.isError, false)
    assert.match(delegated.content[0].text, /executed delegate_work/)
    assert.deepEqual(executions[1], {
      name: 'delegate_work',
      args: { bot: 'alpha', task: 'ship' },
      agent,
    })

    const relisted = await rpc(5, 'tools/list', { _meta: AGY_SESSION })
    const relistedNames = relisted.tools.map(tool => tool.name)
    assert.ok(relistedNames.includes('list_bots'))
    assert.ok(relistedNames.includes('delegate_work'))
  })
})

test('dsh_call_tool rejects bad envelopes, blocked targets and invalid target arguments before the host runs', async () => {
  const executions = []
  await withBridge({
    sessionController: { async resolveAgent() { return { id: 'agent-gates' } } },
    tools: {
      schemas: () => [
        { name: 'pwsh', description: 'Terminal execution', parameters: { type: 'object' } },
        {
          name: 'list_bots',
          description: 'List bots',
          parameters: {
            type: 'object',
            properties: { query: { type: 'string' } },
            required: ['query'],
          },
        },
        { name: 'compress', description: 'Host internal control', parameters: { type: 'object' } },
      ],
      async execute(exec) {
        executions.push({ name: exec.calls[0].name, args: JSON.parse(exec.calls[0].arguments) })
        return batchOf(exec, { isError: false, content: [{ type: 'text', text: 'ok' }] })
      },
    },
  }, async ({ rpc }) => {
    const forward = (id, args) => rpc(id, 'tools/call', {
      name: 'dsh_call_tool',
      arguments: args,
    })

    const missingName = await forward(1, {})
    assert.equal(missingName.isError, true)
    assert.match(missingName.content[0].text, /invalid arguments: missing required property "name"/)

    const blankName = await forward(2, { name: '   ' })
    assert.equal(blankName.isError, true)
    assert.match(blankName.content[0].text, /"name" must not be empty/)

    const self = await forward(3, { name: 'dsh_call_tool', arguments: { name: 'list_bots' } })
    assert.equal(self.isError, true)
    assert.match(self.content[0].text, /cannot call itself/)

    const nonObject = await forward(4, { name: 'list_bots', arguments: 'query=all' })
    assert.equal(nonObject.isError, true)
    assert.match(nonObject.content[0].text, /invalid arguments: "arguments" must be an object/)

    const nullArguments = await forward(5, { name: 'list_bots', arguments: null })
    assert.equal(nullArguments.isError, true)
    assert.match(nullArguments.content[0].text, /"arguments" must be an object/)

    const missingTargetArgument = await forward(6, { name: 'list_bots', arguments: {} })
    assert.equal(missingTargetArgument.isError, true)
    assert.match(missingTargetArgument.content[0].text, /missing required property "query"/)

    const neverProjected = await forward(7, { name: 'compress' })
    assert.equal(neverProjected.isError, true)
    assert.match(neverProjected.content[0].text, /^unknown tool "compress"/)

    const ghost = await forward(8, { name: 'not_a_host_tool' })
    assert.equal(ghost.isError, true)
    assert.match(ghost.content[0].text, /^unknown tool "not_a_host_tool"/)
    assert.match(ghost.content[0].text, /dsh_discover_tools/)
    assert.match(ghost.content[0].text, /dsh_call_tool/)
    assert.match(ghost.content[0].text, /incomplete by design/)

    assert.equal(executions.length, 0, 'no rejected forwarding attempt may reach the host executor')

    const valid = await forward(9, { name: 'list_bots', arguments: { query: 'all' } })
    assert.equal(valid.isError, false)
    assert.deepEqual(executions, [{ name: 'list_bots', args: { query: 'all' } }])
  })
})

test('dsh_call_tool cannot bypass a tool allowlist', async () => {
  const executions = []
  await withBridge({
    toolAllowlist: ['read'],
    tools: {
      schemas: () => [
        { name: 'read', description: 'Read files', parameters: { type: 'object' } },
        { name: 'list_bots', description: 'List bots', parameters: { type: 'object' } },
      ],
      async execute(exec) {
        executions.push(exec.calls[0].name)
        return batchOf(exec, { isError: false, content: [{ type: 'text', text: 'ok' }] })
      },
    },
  }, async ({ rpc }) => {
    const listed = await rpc(1, 'tools/list', {})
    assert.deepEqual(listed.tools.map(tool => tool.name), ['read'])

    const blocked = await rpc(2, 'tools/call', {
      name: 'dsh_call_tool',
      arguments: { name: 'list_bots', arguments: {} },
    })
    assert.equal(blocked.isError, true)
    assert.match(blocked.content[0].text, /^unknown tool "list_bots"/)

    const allowed = await rpc(3, 'tools/call', {
      name: 'dsh_call_tool',
      arguments: { name: 'read', arguments: {} },
    })
    assert.equal(allowed.isError, false)
    assert.deepEqual(executions, ['read'])
  })
})

test('dsh_call_tool forwards local batch tools without touching the host executor', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'agy-mcp-same-turn-batch-'))
  try {
    const file = join(workspace, 'a.txt')
    await writeFile(file, 'line1\nline2', 'utf8')
    let hostCalled = false
    await withBridge({
      tools: {
        schemas: () => [{ name: 'read', description: 'Read files', parameters: { type: 'object' } }],
        async execute() {
          hostCalled = true
          throw new Error('the host executor must not run a local batch tool')
        },
      },
    }, async ({ rpc }) => {
      const result = await rpc(1, 'tools/call', {
        name: 'dsh_call_tool',
        arguments: {
          name: 'read_slices',
          arguments: { file, slices: [{ start: 1, end: 1 }] },
        },
      })
      assert.equal(result.isError, false)
      const payload = JSON.parse(result.content[0].text)
      assert.equal(payload.slices[0].text, 'line1')
      assert.equal(hostCalled, false)
    })
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
})
