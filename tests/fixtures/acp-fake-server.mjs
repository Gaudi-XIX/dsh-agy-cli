/**
 * Minimal ACP agent used by tests/acp-client.test.mjs.
 *
 * Speaks newline-delimited JSON-RPC on stdio and answers only what the tests
 * need: initialize, session/new, session/prompt, session/cancel and a couple
 * of correlation probes. The mode argument selects a behaviour the client has
 * to survive (garbage frames, an exit mid-request, an unresponsive agent).
 */
import { createInterface } from 'node:readline'

const mode = process.argv[2] ?? 'echo'
const SESSION_ID = 'fake-session-1'
let nextTurn = 0
const permissionAnswers = []

const write = value => {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

const notify = (method, params) => write({ jsonrpc: '2.0', method, params })
const respond = (id, result) => write({ jsonrpc: '2.0', id, result })
const fail = (id, code, message) => write({ jsonrpc: '2.0', id, error: { code, message } })

if (mode === 'garbage') {
  process.stdout.write('this is not json\n')
  process.stdout.write(`{"oversized":"${'x'.repeat(64 * 1024)}"}\n`)
  notify('session/update', { sessionId: SESSION_ID, update: { sessionUpdate: 'agent_message_chunk' } })
}

const pendingServerRequests = new Map()
// `echo-mcp` reports what `session/new` or `session/resume` received, so a test
// can prove the MCP catalogue reached the agent on the wire instead of staying
// in the provider.
let announcedMcpServers = null
// Every session/new and session/resume in order, so a test can prove the
// runner re-attached MCP servers after a silent preload timeout.
const mcpHistory = []
// `echo-meta` reports the `_meta` the session call carried, for either
// `session/new` or `session/resume` (whichever created this child).
let announcedMeta = null

function serverRequest(method, params) {
  const id = 9_000 + nextTurn
  write({ jsonrpc: '2.0', id, method, params })
  return new Promise(resolve => {
    pendingServerRequests.set(id, resolve)
  })
}

async function runTurn(id, params) {
  nextTurn += 1
  const sessionId = params.sessionId
  const blocks = Array.isArray(params.prompt) ? params.prompt : []
  const text = blocks.map(block => (typeof block?.text === 'string' ? block.text : '')).join('')
  notify('session/update', {
    sessionId,
    update: {
      sessionUpdate: 'agent_message_chunk',
      content: {
        type: 'text',
        text: mode === 'echo-mcp'
          ? JSON.stringify(announcedMcpServers)
          : mode === 'echo-mcp-history'
            ? JSON.stringify(mcpHistory)
          : mode === 'echo-meta'
            ? JSON.stringify(announcedMeta)
          : mode === 'echo-env'
            ? JSON.stringify(process.env)
            : 'hello ',
      },
    },
  })
  let permissionText = ''
  if (text.includes('ask')) {
    const answer = await serverRequest('session/request_permission', {
      sessionId,
      toolCall: { toolCallId: 'call-1', title: 'fake tool' },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    })
    permissionAnswers.push(answer)
    permissionText = ` permission=${String(answer?.outcome?.optionId)}`
  }
  notify('session/update', {
    sessionId,
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `world${permissionText}` } },
  })
  notify('session/update', { sessionId, update: { sessionUpdate: 'usage_update', used: 10, size: 1000 } })
  respond(id, { stopReason: 'end_turn', usage: { inputTokens: 1, outputTokens: 2 } })
}

const pendingPrompts = new Map()

createInterface({ input: process.stdin }).on('line', line => {
  let message
  try {
    message = JSON.parse(line)
  } catch {
    return
  }
  if (Object.hasOwn(message, 'id') && pendingServerRequests.has(message.id)) {
    const settle = pendingServerRequests.get(message.id)
    pendingServerRequests.delete(message.id)
    settle(message.result ?? message.error)
    return
  }
  if (typeof message.method !== 'string') return
  const { id, method, params } = message
  if (mode === 'hang' && method !== 'initialize') return
  switch (method) {
    case 'initialize':
      respond(id, {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } },
        authMethods: [],
      })
      if (mode === 'crash') process.exit(3)
      return
    case 'session/new':
      announcedMcpServers = params?.mcpServers ?? null
      mcpHistory.push({ method: 'session/new', servers: announcedMcpServers })
      announcedMeta = params?._meta ?? null
      respond(id, { sessionId: SESSION_ID, modes: {}, configOptions: [] })
      return
    case 'session/resume':
      announcedMcpServers = params?.mcpServers ?? null
      mcpHistory.push({ method: 'session/resume', sessionId: params?.sessionId ?? null, servers: announcedMcpServers })
      announcedMeta = params?._meta ?? null
      respond(id, { sessionId: params?.sessionId ?? SESSION_ID, modes: {}, configOptions: [] })
      return
    case 'session/set_config_option':
      respond(id, { configOptions: [] })
      return
    case 'session/prompt':
      pendingPrompts.set(id, params)
      void runTurn(id, params).finally(() => pendingPrompts.delete(id))
      return
    case 'session/cancel': {
      for (const promptId of pendingPrompts.keys()) {
        respond(promptId, { stopReason: 'cancelled', usage: { inputTokens: 0, outputTokens: 0 } })
      }
      pendingPrompts.clear()
      return
    }
    case 'x/first':
      setTimeout(() => respond(id, { order: 'first' }), 40)
      return
    case 'x/second':
      setTimeout(() => respond(id, { order: 'second' }), 5)
      return
    default:
      if (id !== undefined) fail(id, -32601, `unsupported method ${method}`)
  }
})
