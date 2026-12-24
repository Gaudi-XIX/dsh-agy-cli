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

test('an ACP turn forces the agy child-env locks over caller values and keeps PATH', async () => {
  const updates = []
  const hostile = {
    AGY_CLI_DISABLE_AUTO_UPDATE: 'false',
    DO_NOT_TRACK: '0',
    ANTIGRAVITY_DISABLE_TELEMETRY: 'false',
    GOOGLE_CLOUD_DISABLE_TELEMETRY: 'false',
    DISABLE_TELEMETRY: 'false',
    PATH: process.env.PATH,
    DSH_ENV_MARKER: 'preserved',
  }
  await turnFor('echo-env')({
    prompt: 'hello',
    env: hostile,
    onUpdate: update => updates.push(update),
  })
  const childEnv = JSON.parse(updates[0].content.text)
  assert.equal(childEnv.AGY_CLI_DISABLE_AUTO_UPDATE, 'true')
  assert.equal(childEnv.DO_NOT_TRACK, '1')
  assert.equal(childEnv.ANTIGRAVITY_DISABLE_TELEMETRY, 'true')
  assert.equal(childEnv.GOOGLE_CLOUD_DISABLE_TELEMETRY, 'true')
  assert.equal(childEnv.DISABLE_TELEMETRY, 'true')
  assert.equal(childEnv.PATH, process.env.PATH, 'PATH must survive the child-env merge')
  assert.equal(childEnv.DSH_ENV_MARKER, 'preserved', 'an unrelated caller key must pass through')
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

test('session/resume carries _meta.antigravity to the agent', async () => {
  const updates = []
  const result = await turnFor('echo-meta')({
    prompt: 'hello',
    conversation: 'prior-session',
    mcpServers: [{ type: 'http', name: 'dsh', url: 'http://127.0.0.1:9/mcp' }],
    _meta: { antigravity: { enabledTools: ['read_file', 'view_file'], eagerMcpServers: [] } },
    onUpdate: update => updates.push(update),
  })
  assert.equal(result.created, false)
  assert.deepEqual(JSON.parse(updates[0].content.text), {
    antigravity: { enabledTools: ['read_file', 'view_file'], eagerMcpServers: [] },
  })
})

test('session/resume resends the live mcpServers descriptor on the wire', async () => {
  const updates = []
  const descriptor = {
    type: 'http',
    name: 'dsh',
    url: 'http://127.0.0.1:9/mcp',
    headers: [{ name: 'Authorization', value: 'Bearer probe-token' }],
  }
  const result = await turnFor('echo-mcp')({
    prompt: 'hello',
    conversation: 'prior-session',
    mcpServers: [descriptor],
    onUpdate: update => updates.push(update),
  })
  assert.equal(result.created, false)
  assert.deepEqual(
    JSON.parse(updates[0].content.text),
    [descriptor],
    'a resumed conversation must reconnect the current bridge, not a dead URL from an earlier process',
  )
})

function taggedDescriptor(tag) {
  return {
    type: 'http',
    name: 'dsh',
    url: 'http://127.0.0.1:9/mcp',
    headers: [
      { name: 'Authorization', value: 'Bearer probe-token' },
      { name: 'X-Dsh-Agy-Attempt', value: tag },
    ],
  }
}

async function historyOf(turnOptions) {
  const updates = []
  const result = await turnFor('echo-mcp-history')({
    prompt: 'hello',
    ...turnOptions,
    onUpdate: update => updates.push(update),
  })
  return { result, history: JSON.parse(updates[0].content.text) }
}

test('a preload that never settled is retried on the same session with a fresh descriptor', async () => {
  const asked = []
  const reports = []
  const { result, history } = await historyOf({
    mcpAttempt: attempt => {
      asked.push(attempt)
      return {
        servers: [taggedDescriptor(`tag-${attempt}`)],
        settled: () => attempt >= 2,
      }
    },
    onMcpPreloadAttempt: report => reports.push(report),
  })
  assert.equal(result.created, true)
  assert.equal(result.stopReason, 'end_turn')
  assert.deepEqual(asked, [1, 2], 'the runner stops asking once an attempt settles')
  assert.deepEqual(history.map(entry => entry.method), ['session/new', 'session/resume'])
  assert.equal(history[0].servers[0].headers[1].value, 'tag-1')
  assert.equal(history[1].sessionId, 'fake-session-1', 'the retry targets the session AGY just created')
  assert.equal(history[1].servers[0].headers[1].value, 'tag-2')
  assert.deepEqual(
    reports.map(report => [report.attempt, report.settled]),
    [[1, false], [2, true]],
  )
})

test('a settled first attachment is not re-sent', async () => {
  const reports = []
  const { history } = await historyOf({
    mcpAttempt: attempt => ({
      servers: [taggedDescriptor(`tag-${attempt}`)],
      settled: () => true,
    }),
    onMcpPreloadAttempt: report => reports.push(report),
  })
  assert.deepEqual(history.map(entry => entry.method), ['session/new'])
  assert.deepEqual(reports.map(report => [report.attempt, report.settled]), [[1, true]])
})

test('retries are paced by the time budget and may exceed three attempts before settling', async () => {
  const reports = []
  const { history } = await historyOf({
    mcpAttempt: attempt => ({
      servers: [taggedDescriptor(`tag-${attempt}`)],
      settled: () => attempt >= 4,
    }),
    mcpPreloadTimeoutMs: 3_000,
    onMcpPreloadAttempt: report => reports.push(report),
  })
  assert.deepEqual(history.map(entry => entry.method), ['session/new', 'session/resume', 'session/resume', 'session/resume'])
  assert.deepEqual(history.map(entry => entry.servers[0].headers[1].value), ['tag-1', 'tag-2', 'tag-3', 'tag-4'])
  assert.deepEqual(
    reports.map(report => [report.attempt, report.settled]),
    [[1, false], [2, false], [3, false], [4, true]],
  )
})

test('an unsettled preload fails with a retryable error before the prompt is sent', async () => {
  const updates = []
  const reports = []
  const turn = turnFor('echo-mcp-history')({
    prompt: 'hello',
    mcpAttempt: attempt => ({
      servers: [taggedDescriptor(`tag-${attempt}`)],
      settled: () => false,
    }),
    mcpPreloadTimeoutMs: 600,
    onMcpPreloadAttempt: report => reports.push(report),
    onUpdate: update => updates.push(update),
  })
  await assert.rejects(turn, error => (
    error.code === 'MCP_PRELOAD_TIMEOUT'
    && /did not mount the DSH MCP tools/.test(error.message)
    && /prompt was not sent/.test(error.message)
  ))
  assert.equal(updates.length, 0, 'no session/prompt was issued, so no model output arrived')
  assert.ok(reports.length >= 2, 'it kept re-attaching while the budget allowed instead of stopping at a fixed small count')
  assert.equal(reports.every(report => report.settled === false), true)
})

test('cancelling the request stops preload retries with ABORTED and sends no prompt', async () => {
  const controller = new AbortController()
  const updates = []
  setTimeout(() => controller.abort(), 60)
  await assert.rejects(
    turnFor('echo-mcp-history')({
      prompt: 'hello',
      signal: controller.signal,
      mcpAttempt: attempt => ({
        servers: [taggedDescriptor(`tag-${attempt}`)],
        settled: () => false,
      }),
      mcpPreloadTimeoutMs: 5_000,
      onUpdate: update => updates.push(update),
    }),
    error => error.code === 'ABORTED',
  )
  assert.equal(updates.length, 0)
})
