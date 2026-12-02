import assert from 'node:assert/strict'
import test from 'node:test'
import { AgyAdapter } from '../lib/provider/agy.js'

async function capture(model, reasoningEffort) {
  let captured
  const adapter = new AgyAdapter(
    { model, modelDiscovery: 'off' },
    {
      runAgyProcess: async request => {
        captured = request
        request.onStdoutLine(JSON.stringify({ event: 'result', result: { conversation_id: model, status: 'SUCCESS', response: 'ok', usage: {} } }))
        return { termination: 'completed', exitCode: 0, stdoutLines: [], stderr: '', durationMs: 0 }
      },
    },
  )
  for await (const event of adapter.stream({ provider: 'agy', model, reasoningEffort, messages: [{ role: 'user', content: [{ type: 'text', text: 'probe' }] }], tools: [] })) {
    assert.notEqual(event.type, 'error', JSON.stringify(event))
  }
  return captured
}

test('orchestrator-neon does not receive unsupported effort', async () => {
  const captured = await capture('gemini-pro-orchestrator-neon', 'high')
  assert.equal(captured.reasoningEffort, undefined)
  const resolved = await new AgyAdapter({ model: 'gemini-pro-orchestrator-neon', modelDiscovery: 'off' }).resolveModel('agy', 'gemini-pro-orchestrator-neon')
  assert.equal(resolved.reasoning.defaultEffort, undefined)
})

test('supported Gemini model retains explicit effort', async () => {
  const captured = await capture('gemini-4-hydrogen', 'high')
  assert.equal(captured.reasoningEffort, 'high')
})
