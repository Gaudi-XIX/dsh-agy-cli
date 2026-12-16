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
