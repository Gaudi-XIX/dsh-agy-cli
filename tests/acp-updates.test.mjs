import assert from 'node:assert/strict'
import test from 'node:test'

import {
  initialTurnState,
  mapUpdate,
  mapUpdates,
  reasoningBanner,
  reasoningCloseLine,
} from '../lib/acp/updates.js'
import { REAL_TURN_UPDATES } from './fixtures/acp-updates-real.mjs'

/** Bridged step exactly as ACP reports it after `call_mcp_tool` ran in DSH. */
function bridgedCall(extra = {}) {
  return {
    sessionUpdate: 'tool_call',
    toolCallId: 'call-1',
    title: 'call_mcp_tool',
    kind: 'other',
    status: 'pending',
    rawInput: { Arguments: { path: 'README.md' }, ServerName: 'dsh', ToolName: 'read' },
    ...extra,
  }
}

function run(updates) {
  return mapUpdates(updates)
}

test('a text chunk becomes one text delta and accumulates the answer', () => {
  const first = mapUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello' } }, initialTurnState())
  assert.deepEqual(first.chunks, [{ type: 'text-delta', index: 0, text: 'Hello' }])
  const second = mapUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' world' } }, first.state)
  assert.deepEqual(second.chunks, [{ type: 'text-delta', index: 0, text: ' world' }])
  assert.equal(second.state.text, 'Hello world')
})

test('a thought chunk becomes a reasoning delta on its own index', () => {
  const { chunks, state } = mapUpdate(
    { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } },
    initialTurnState(),
  )
  assert.deepEqual(chunks, [{ type: 'reasoning-delta', index: 1, text: 'thinking' }])
  assert.equal(state.reasoning, 'thinking')
  assert.equal(state.text, '', 'a thought never lands in the answer')
})

test('the real captured turn yields its text, its context usage and its title', () => {
  const { chunks, state } = run(REAL_TURN_UPDATES)
  assert.deepEqual(
    chunks.filter(chunk => chunk.type !== 'usage'),
    [{ type: 'text-delta', index: 0, text: 'pong' }],
    'available_commands_update and session_info_update yield no chunk',
  )
  const usage = chunks.filter(chunk => chunk.type === 'usage')
  assert.equal(usage.length, 1)
  assert.deepEqual(usage[0].usage, { inputTokens: 11762, outputTokens: 0 })
  assert.deepEqual(state.contextUsage, { used: 11762, size: 1048576 })
  assert.equal(state.sessionTitle, 'ping')
  assert.equal(state.text, 'pong')
})

test('a bridged step is one reasoning paragraph, never a tool call', () => {
  const { chunks, state } = mapUpdate(bridgedCall(), initialTurnState())
  assert.deepEqual(chunks, [{ type: 'reasoning-delta', index: 1, text: '🛠️ [read] 读取: `README.md`\n\n' }])
  assert.equal(chunks.some(chunk => chunk.type === 'tool-call-delta'), false)
  assert.equal(chunks.some(chunk => chunk.type === 'block-start'), false)
  assert.equal(state.toolCalls.length, 1)
  const call = state.toolCalls[0]
  assert.equal(call.toolCallId, 'call-1')
  assert.equal(call.title, 'read')
  assert.equal(call.owner, 'dsh')
  assert.equal(call.status, 'pending')
  assert.deepEqual(call.args, { path: 'README.md' })
})

test('four updates for one id merge into one projection and one line', () => {
  const updates = [
    bridgedCall({ status: 'pending' }),
    bridgedCall({ status: 'in_progress' }),
    bridgedCall({ status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'line one\nline two' } }] }),
    bridgedCall({ status: 'completed' }),
  ]
  const { chunks, state } = run(updates)
  assert.equal(state.toolCalls.length, 1, 'one id, one projection')
  assert.equal(state.toolCalls[0].revised, 4)
  assert.equal(state.toolCalls[0].status, 'completed')
  assert.equal(state.toolCalls[0].result, 'line one', 'result text is clamped to its first line')
  assert.equal(chunks.filter(chunk => chunk.type === 'reasoning-delta').length, 1, 'the trail never duplicates a step')
  assert.equal(reasoningCloseLine(state.toolCalls.length), '〔共 1 步〕\n')
})

test('a finished call never moves again', () => {
  const updates = [
    bridgedCall({ status: 'completed' }),
    bridgedCall({ status: 'in_progress' }),
    bridgedCall({ status: 'pending' }),
  ]
  const { chunks, state } = run(updates)
  assert.equal(state.toolCalls[0].status, 'completed')
  assert.equal(state.regressions, 2)
  assert.equal(chunks.length, 1, 'a regression is dropped, not rendered')
})

test('a rank that goes backwards is a regression, not a new state', () => {
  const updates = [bridgedCall({ status: 'in_progress' }), bridgedCall({ status: 'pending' })]
  const { state } = run(updates)
  assert.equal(state.toolCalls[0].status, 'in_progress')
  assert.equal(state.regressions, 1)
})

test('an injected mcp_<server>_<tool> step keeps its tool name', () => {
  const update = {
    sessionUpdate: 'tool_call',
    toolCallId: 'call-2',
    title: 'mcp_dsh_glob',
    status: 'in_progress',
    rawInput: { pattern: '**/*.md' },
  }
  const { chunks, state } = mapUpdate(update, initialTurnState())
  assert.deepEqual(chunks, [{ type: 'reasoning-delta', index: 1, text: '🛠️ [glob] 查找: `**/*.md`\n\n' }])
  assert.equal(state.toolCalls[0].owner, 'dsh')
  assert.deepEqual(state.toolCalls[0].args, { pattern: '**/*.md' })
})

test('a failed step is rendered as a failure, not as progress', () => {
  const { chunks } = mapUpdate(bridgedCall({ status: 'failed' }), initialTurnState())
  assert.deepEqual(chunks, [{ type: 'reasoning-delta', index: 1, text: '❌ [read] 读取失败: `README.md`\n\n' }])
})

test('an unknown update kind is protocol noise', () => {
  const state = initialTurnState()
  for (const kind of ['current_mode_update', 'plan', 'user_message_chunk', 'something_new']) {
    const mapped = mapUpdate({ sessionUpdate: kind }, state)
    assert.deepEqual(mapped.chunks, [])
    assert.equal(mapped.state, state, 'state is untouched, not rebuilt')
  }
})

test('the process block is banner, then one paragraph per step, then the total', () => {
  const mapped = mapUpdate(
    { sessionUpdate: 'tool_call', toolCallId: 'call-3', title: 'grep', status: 'in_progress', rawInput: { pattern: 'TODO' } },
    initialTurnState(),
  )
  const block = reasoningBanner() + mapped.state.reasoning + reasoningCloseLine(mapped.state.toolCalls.length)
  assert.equal(block, '[agy 过程流]\n\n🛠️ [grep] 检索: `TODO`\n\n〔共 1 步〕\n')
  assert.equal(block.match(/🛠️/g)?.length, 1)
})

test('a tool call without an id is dropped rather than invented', () => {
  const { chunks, state } = mapUpdate({ sessionUpdate: 'tool_call', title: 'read' }, initialTurnState())
  assert.deepEqual(chunks, [])
  assert.equal(state.toolCalls.length, 0)
})

test('the projection is a value, not a handle into the old state', () => {
  const before = initialTurnState()
  mapUpdate(bridgedCall(), before)
  assert.equal(before.toolCalls.length, 0)
})
