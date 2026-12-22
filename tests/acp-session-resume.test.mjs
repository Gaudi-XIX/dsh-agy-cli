import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

// The diagnostic log path is read once at module load, so point it (and the
// data roots the provider touches) at a disposable directory before the
// dynamic imports below.
const ROOT = mkdtempSync(join(tmpdir(), 'acp-session-resume-'))
process.env.DSH_HOME = join(ROOT, 'dsh-home')
process.env.AGY_DIAGNOSTIC_LOG_PATH = join(ROOT, 'diagnostic.jsonl')
process.env.DSH_AGY_SETTINGS_ROOT = join(ROOT, 'agy-settings')
process.env.DSH_AGY_CONFIG_ROOT = join(ROOT, 'agy-config')

const { LlmError } = await import('@deepseek-ai/dsh-llm')
const { AgyAdapter } = await import('../lib/provider/agy.js')
const { FileSessionStore } = await import('../lib/session/file-store.js')
const { InMemorySessionStore, SessionRegistry } = await import('../lib/session/store.js')

test.after(() => rmSync(ROOT, { recursive: true, force: true }))

const SYSTEM = 'system prompt'
const SESSION = 'dsh-session-a'
/** Only the full-history replay carries this assistant message into the prompt. */
const MARKER = 'MARKER-FIRST-TURN-ANSWER'

const user = text => ({ role: 'user', content: [{ type: 'text', text }] })
const assistant = text => ({ role: 'assistant', content: [{ type: 'text', text }] })

function adapterWith(registry, acpTurn) {
  return new AgyAdapter({ sessionMode: 'resume' }, { sessionRegistry: registry, acpTurn })
}

async function drain(adapter, messages, tools = []) {
  for await (const chunk of adapter.stream({
    provider: 'agy-test',
    model: 'gemini-test',
    system: SYSTEM,
    messages,
    tools,
    sessionId: SESSION,
  })) {
    void chunk
  }
}

function diagnosticRows(event) {
  return readFileSync(process.env.AGY_DIAGNOSTIC_LOG_PATH, 'utf8')
    .trim()
    .split('\n')
    .filter(line => line.length > 0)
    .map(line => JSON.parse(line))
    .filter(row => row.event === event)
}

function answer(request, sessionId, created) {
  request.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } })
  return { sessionId, created, stopReason: 'end_turn' }
}

test('a stored agySessionId is resumed and the next prompt is only the delta', async () => {
  const store = new InMemorySessionStore()
  const calls = []
  const adapter = adapterWith(new SessionRegistry(store), async request => {
    calls.push({ conversation: request.conversation, prompt: request.prompt })
    return answer(request, request.conversation ?? 'session-1', request.conversation === undefined)
  })

  await drain(adapter, [user('first question')])
  // The ACP id is the only binding written; the retired stream-json field stays empty.
  assert.equal(store.get(SESSION)?.agySessionId, 'session-1')
  assert.equal(store.get(SESSION)?.conversationId, undefined)

  await drain(adapter, [user('first question'), assistant(MARKER), user('follow up')])
  assert.equal(calls.length, 2)
  assert.equal(calls[1].conversation, 'session-1')
  assert.equal(calls[1].prompt.includes(MARKER), false, 'a resumed turn sends only the delta')
  assert.match(calls[1].prompt, /follow up/)
})

test('a failed resume replays the full history against a new session and logs the reason', async () => {
  const store = new InMemorySessionStore()
  const calls = []
  const adapter = adapterWith(new SessionRegistry(store), async request => {
    calls.push({ conversation: request.conversation, prompt: request.prompt })
    if (request.conversation !== undefined) throw new LlmError('unknown agy session', 'CONVERSATION_MISMATCH')
    return answer(request, 'session-2', true)
  })

  await drain(adapter, [user('first question')])
  await drain(adapter, [user('first question'), assistant(MARKER), user('follow up')])

  assert.equal(calls.filter(call => call.conversation !== undefined).length, 1)
  const replay = calls.at(-1)
  assert.equal(replay.conversation, undefined, 'the retry creates a session instead of resuming a dead one')
  assert.equal(replay.prompt.includes(MARKER), true, 'the retry replays the whole history')
  assert.equal(store.get(SESSION)?.agySessionId, 'session-2', 'the new session id becomes the binding')
  assert.equal(store.get(SESSION)?.conversationId, undefined)

  const rows = diagnosticRows('agy.resume.fallback')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].code, 'CONVERSATION_MISMATCH')
  assert.equal(rows[0].sessionId, SESSION)
})

test('a fingerprint mismatch drops the binding before any resume attempt', async () => {
  const store = new InMemorySessionStore()
  const calls = []
  const adapter = adapterWith(new SessionRegistry(store), async request => {
    calls.push({ conversation: request.conversation, prompt: request.prompt })
    return answer(request, request.conversation ?? 'session-3', request.conversation === undefined)
  })

  await drain(adapter, [user('first question'), assistant(MARKER)])
  assert.equal(store.get(SESSION)?.agySessionId, 'session-3')

  // The host rewrote the history behind this binding: same length, different text.
  await drain(adapter, [user('edited question'), assistant('edited answer'), user('follow up')])
  assert.equal(calls.at(-1).conversation, undefined, 'a stale fingerprint never reaches session/resume')
  assert.equal(calls.at(-1).prompt.includes('edited question'), true)
})

test('a legacy record with only conversationId bootstraps instead of resuming', async () => {
  const path = join(ROOT, 'legacy-sessions.json')
  writeFileSync(path, JSON.stringify({
    sessions: [{ sessionId: SESSION, conversationId: 'legacy-conv', updatedAt: Date.now() }],
  }), 'utf8')
  const registry = new SessionRegistry(new FileSessionStore({ path }))
  assert.equal(registry.get(SESSION)?.agySessionId, undefined)
  assert.equal(registry.get(SESSION)?.conversationId, 'legacy-conv')

  const calls = []
  const adapter = adapterWith(registry, async request => {
    calls.push({ conversation: request.conversation, prompt: request.prompt })
    return answer(request, 'session-legacy', true)
  })
  await drain(adapter, [user('first question'), assistant(MARKER), user('follow up')])

  assert.equal(calls[0].conversation, undefined, 'the retired field never authorises a resume')
  assert.equal(calls[0].prompt.includes(MARKER), true)
  assert.equal(registry.get(SESSION)?.agySessionId, 'session-legacy')
})

test('a cancelled turn keeps the binding and marks it cancelled', async () => {
  const store = new InMemorySessionStore()
  const adapter = adapterWith(new SessionRegistry(store), async request => {
    if (request.conversation === undefined) {
      return answer(request, 'session-4', true)
    }
    throw new LlmError('AGY request was cancelled', 'ABORTED')
  })

  await drain(adapter, [user('first question')])
  await assert.rejects(
    drain(adapter, [user('first question'), assistant('partial'), user('interrupted')]),
    error => error.code === 'ABORTED',
  )

  const record = store.get(SESSION)
  assert.equal(record?.agySessionId, 'session-4')
  assert.equal(record?.cancelled, true)
})

/** Minimal reflection seam for the dsh-owned context guard (see dsh/context.ts). */
function trustedDshContext() {
  const cwd = process.cwd()
  const sessions = new Map()
  const sessionFor = id => {
    if (!sessions.has(id)) sessions.set(id, { id, header: { id, cwd }, events: [] })
    return sessions.get(id)
  }
  const services = {
    sessions: { get: id => (id === undefined ? undefined : sessionFor(id)) },
    workspaceRegistry: { resolveByPath: async path => ({ path, sessionIds: [], status: async () => 'ok' }) },
    sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: cwd }) },
    permissionPresets: { current: () => 'danger-full-access' },
    approval: { config: { policy: 'never' }, overrideOf: () => undefined },
  }
  return { get: name => services[name], root: undefined }
}

test('a dsh-owned turn carries _meta.antigravity with no tool bridge', async () => {
  const captured = []
  const adapter = new AgyAdapter(
    { sessionMode: 'resume', toolPolicy: 'dsh-owned', model: 'gemini-test' },
    {
      sessionRegistry: new SessionRegistry(new InMemorySessionStore()),
      acpTurn: async request => {
        captured.push(request)
        return answer(request, 'session-meta', true)
      },
    },
  )

  await drain(adapter, [user('first question')])

  assert.deepEqual(captured[0]._meta, {
    antigravity: { enabledTools: ['read_file', 'view_file'], eagerMcpServers: [] },
  })
})

test('a dsh-owned turn with a live bridge mounts the dsh server eagerly on new and resume', async () => {
  const descriptor = { type: 'http', name: 'dsh', url: 'http://127.0.0.1:9/mcp' }
  const captured = []
  const adapter = new AgyAdapter(
    { sessionMode: 'resume', toolPolicy: 'dsh-owned', model: 'gemini-test' },
    {
      sessionRegistry: new SessionRegistry(new InMemorySessionStore()),
      dshContext: trustedDshContext(),
      resolveToolBridge: () => ({
        active: true,
        inactiveReason: undefined,
        url: descriptor.url,
        setSession: () => {},
        describe: () => descriptor,
        dispose: async () => {},
      }),
      acpTurn: async request => {
        captured.push(request)
        return answer(request, request.conversation ?? 'session-bridge', request.conversation === undefined)
      },
    },
  )
  const tools = [{ name: 'read', description: 'r', parameters: { type: 'object', properties: {} } }]
  const meta = {
    antigravity: { enabledTools: ['read_file', 'view_file'], eagerMcpServers: ['dsh'] },
  }

  await drain(adapter, [user('first question')], tools)
  assert.deepEqual(captured[0]._meta, meta)
  assert.equal(Array.isArray(captured[0].mcpServers), true)

  await drain(adapter, [user('first question'), assistant(MARKER), user('follow up')], tools)
  assert.equal(captured[1].conversation, 'session-bridge', 'the second turn resumes the stored binding')
  assert.deepEqual(captured[1]._meta, meta, 'resume carries the same whitelist')
  assert.deepEqual(captured[1].mcpServers, [descriptor], 'resume resends the live descriptor so a restarted host reconnects the bridge')
})

test('a bridge whose URL moved between turns is re-sent on resume', async () => {
  let url = 'http://127.0.0.1:50001/mcp'
  const captured = []
  const adapter = new AgyAdapter(
    { sessionMode: 'resume', toolPolicy: 'dsh-owned', model: 'gemini-test' },
    {
      sessionRegistry: new SessionRegistry(new InMemorySessionStore()),
      dshContext: trustedDshContext(),
      resolveToolBridge: () => ({
        active: true,
        inactiveReason: undefined,
        get url() { return url },
        setSession: () => {},
        describe: () => ({ type: 'http', name: 'dsh', url }),
        dispose: async () => {},
      }),
      acpTurn: async request => {
        captured.push(request)
        return answer(request, request.conversation ?? 'session-moved', request.conversation === undefined)
      },
    },
  )
  const tools = [{ name: 'read', description: 'r', parameters: { type: 'object', properties: {} } }]

  await drain(adapter, [user('first question')], tools)
  assert.equal(captured[0].mcpServers[0].url, 'http://127.0.0.1:50001/mcp')

  // Simulate a host restart that moved the loopback port the bridge listens on.
  url = 'http://127.0.0.1:50002/mcp'
  await drain(adapter, [user('first question'), assistant(MARKER), user('follow up')], tools)
  assert.equal(captured[1].conversation, 'session-moved', 'the second turn still resumes the stored binding')
  assert.equal(captured[1].mcpServers[0].url, 'http://127.0.0.1:50002/mcp', 'resume carries the moved URL, never the dead one')
})
