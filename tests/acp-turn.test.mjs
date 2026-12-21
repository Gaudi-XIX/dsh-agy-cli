import assert from 'node:assert/strict'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import { createAcpTurn } from '../lib/acp/runner.js'

const FAKE_SERVER = fileURLToPath(new URL('./fixtures/acp-fake-server.mjs', import.meta.url))

function turnFor(mode) {
  return createAcpTurn({
    executable: process.execPath,
    args: [FAKE_SERVER, mode],
    noConsole: false,
  })
}

test('a fresh turn drives session/new and reports the ACP result', async () => {
  const updates = []
  const result = await turnFor('echo')({
    prompt: 'hello',
    onUpdate: update => updates.push(update),
  })
  assert.equal(result.created, true)
  assert.equal(result.sessionId, 'fake-session-1')
  assert.equal(result.stopReason, 'end_turn')
  assert.deepEqual(result.usage, { inputTokens: 1, outputTokens: 2 })
  assert.deepEqual(
    updates.map(update => update.sessionUpdate),
    ['agent_message_chunk', 'agent_message_chunk', 'usage_update'],
  )
  assert.equal(updates[0].content.text, 'hello ')
  assert.equal(updates[1].content.text, 'world')
})

test('a turn carrying a conversation resumes it instead of creating one', async () => {
  const result = await turnFor('echo')({ prompt: 'hello', conversation: 'prior-session' })
  assert.equal(result.created, false)
  assert.equal(result.sessionId, 'prior-session')
  assert.equal(result.stopReason, 'end_turn')
})

test('aborting the turn cancels the prompt and rejects with ABORTED', async () => {
  const controller = new AbortController()
  const turn = turnFor('echo')({
    prompt: 'please ask',
    signal: controller.signal,
    onUpdate: update => {
      if (update.sessionUpdate === 'agent_message_chunk') controller.abort()
    },
  })
  await assert.rejects(turn, error => error.code === 'ABORTED')
})

test('a server that stops answering rejects with TIMEOUT', async () => {
  await assert.rejects(
    turnFor('hang')({ prompt: 'hello', timeoutMs: 120 }),
    error => error.code === 'TIMEOUT',
  )
})

const META = {
  antigravity: {
    enabledTools: ['read_file', 'view_file'],
    eagerMcpServers: ['dsh'],
  },
}

test('session/new carries _meta.antigravity to the agent', async () => {
  const updates = []
  await turnFor('echo-meta')({
    prompt: 'hello',
    mcpServers: [{ type: 'http', name: 'dsh', url: 'http://127.0.0.1:9/mcp' }],
    _meta: META,
    onUpdate: update => updates.push(update),
  })
  assert.deepEqual(JSON.parse(updates[0].content.text), META)
})

test('session/resume carries _meta.antigravity even though it drops mcpServers', async () => {
  const updates = []
  const result = await turnFor('echo-meta')({
    prompt: 'hello',
    conversation: 'prior-session',
    _meta: { antigravity: { enabledTools: ['read_file', 'view_file'], eagerMcpServers: [] } },
    onUpdate: update => updates.push(update),
  })
  assert.equal(result.created, false)
  assert.deepEqual(JSON.parse(updates[0].content.text), {
    antigravity: { enabledTools: ['read_file', 'view_file'], eagerMcpServers: [] },
  })
})
