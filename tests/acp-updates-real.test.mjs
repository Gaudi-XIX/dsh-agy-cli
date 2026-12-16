import assert from 'node:assert/strict'
import test from 'node:test'

import { AgyAdapter } from '../lib/provider/agy.js'
import { REAL_EXPECTED_CHUNKS, REAL_PROMPT_RESULT, REAL_TURN_UPDATES } from './fixtures/acp-updates-real.mjs'

// The wire contract: a real ACP turn (captured from agy 1.5.28) must reach the
// host as one text block plus the prompt result's usage. This case exists so
// the scenario adapter in tests/helpers/legacy-acp-turn.mjs never becomes the
// de-facto definition of the update shapes.
test('a real captured ACP turn maps to one text block and the prompt usage', async () => {
  const adapter = new AgyAdapter(
    { model: 'gemini-4-hydrogen-high' },
    {
      acpTurn: async request => {
        for (const update of REAL_TURN_UPDATES) request.onUpdate(update)
        return { sessionId: 'real-session-1', created: true, ...REAL_PROMPT_RESULT }
      },
    },
  )

  const chunks = []
  for await (const chunk of adapter.stream({
    messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
  })) {
    chunks.push(chunk)
  }

  const blocks = chunks.filter(chunk => chunk.type !== 'usage' && chunk.type !== 'finish')
  assert.deepEqual(blocks, REAL_EXPECTED_CHUNKS)
  assert.equal(chunks.find(chunk => chunk.type === 'finish')?.reason?.kind, 'stop')
  // ACP names the cache counters `cachedReadTokens`/`cachedWriteTokens` and the
  // thinking counter `thoughtTokens`; the host chunk keeps its own names.
  assert.deepEqual(chunks.find(chunk => chunk.type === 'usage')?.usage, {
    inputTokens: 11762,
    outputTokens: 26,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 24,
  })
})
