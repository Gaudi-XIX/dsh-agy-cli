import assert from 'node:assert/strict'
import test from 'node:test'

import { AgyAdapter } from '../lib/provider/agy.js'
import { createToolActivityGate } from '../lib/agy/idle-gate.js'

/**
 * A tool the host runs on the turn's behalf produces no AGY output, so the
 * inactivity budget must not treat that window as silence: the gate pauses the
 * clock while the tool is in flight and re-arms it when the tool settles.
 */

const quietFor = (ms) => `process.stdout.write('{"event":"init"}\\n'); setTimeout(() => process.exit(0), ${ms})`

test('a paused idle clock does not fire, and resumes with a full budget', async () => {
  const { runProcess } = await import('../lib/agy/process.js')
  let sink
  let release
  const started = Date.now()
  const run = runProcess({
    executable: process.execPath,
    args: ['-e', quietFor(2_000)],
    idleTimeoutMs: 400,
    idleControl: handed => {
      sink = handed
      return () => { release = true }
    },
  })
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.ok(sink !== undefined, 'the idle budget must hand its sink to the owner')
  sink.pause()
  let settled = false
  run.then(() => { settled = true }, () => { settled = true })

  // Well past the 400ms budget: a paused clock must not reap the run.
  await new Promise(resolve => setTimeout(resolve, 900))
  assert.equal(settled, false, 'no idle kill may happen while a tool window is open')

  sink.resume()
  const result = await run
  assert.equal(result.termination, 'idle-timeout')
  assert.ok(Date.now() - started < 30_000, 'the resumed budget must not wait for the child to exit')
  assert.equal(release, true, 'the owner release runs when the run settles')
})

test('idleTimeoutMs: 0 disables the inactivity clock', async () => {
  const { runProcess } = await import('../lib/agy/process.js')
  let handed = false
  const result = await runProcess({
    executable: process.execPath,
    args: ['-e', quietFor(600)],
    idleTimeoutMs: 0,
    idleControl: () => {
      handed = true
      return () => {}
    },
  })
  assert.equal(result.termination, 'completed')
  assert.equal(handed, false, 'a run without a budget has no clock to lend')
})

const liveBridge = () => ({
  active: true,
  inactiveReason: undefined,
  url: 'http://127.0.0.1:9/mcp',
  setSession: () => {},
})

function trustedDshContext() {
  const cwd = process.cwd()
  const sessions = new Map()
  const sessionFor = id => {
    if (!sessions.has(id)) sessions.set(id, { id, header: { id, cwd }, events: [] })
    return sessions.get(id)
  }
  const services = {
    sessions: { get: id => (id === undefined ? undefined : sessionFor(id)) },
    workspaceRegistry: {
      resolveByPath: async path => ({ path, sessionIds: [], status: async () => 'ok' }),
    },
    sandboxPolicy: { resolve: () => ({ mode: 'danger-full-access', workspaceRoot: cwd }) },
    permissionPresets: { current: () => 'danger-full-access' },
    approval: { config: { policy: 'never' }, overrideOf: () => undefined },
  }
  return { get: name => services[name], root: undefined }
}

const TEXT = JSON.stringify({
  event: 'step_update',
  step_update: {
    conversation_id: 'conv-1',
    step_index: 1,
    state: 'DONE',
    step_type: 'agent_response',
    text_delta: 'ok',
  },
})
const RESULT = JSON.stringify({ event: 'result', result: { conversation_id: 'conv-1', status: 'SUCCESS', response: 'ok' } })

test('the adapter hands its turn to the shared gate under the session id', async () => {
  const gate = createToolActivityGate()
  let input
  const transport = {
    request: argument => {
      input = argument
      // The adapter streams from the event callback, so the text delta has to
      // arrive there; the resolved result only closes the turn out.
      argument.onEvent?.(JSON.parse(TEXT))
      return Promise.resolve({
        requestId: 'req-1',
        sessionId: argument.sessionId,
        events: [JSON.parse(TEXT), JSON.parse(RESULT)],
        durationMs: 5,
        firstEventMs: 1,
      })
    },
  }
  const adapter = new AgyAdapter(
    {
      enabled: true,
      provider: 'agy',
      model: 'gemini-3.8-flash',
      toolPolicy: 'dsh-owned',
      sessionMode: 'resume',
      transport: 'persistent',
      imageInput: undefined,
      timeoutMs: 0,
      idleTimeoutMs: 0,
    },
    {
      dshContext: trustedDshContext(),
      resolveToolBridge: () => liveBridge(),
      persistentTransport: transport,
      toolActivityGate: gate,
    },
  )
  const chunks = []
  for await (const chunk of adapter.stream({
    provider: 'agy',
    model: 'gemini-3.8-flash',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    sessionId: 'session-window-1',
  })) chunks.push(chunk)

  assert.equal(input.timeoutMs, undefined, 'timeoutMs: 0 must not put a ceiling on the request')
  assert.equal(input.idleTimeoutMs, undefined, 'idleTimeoutMs: 0 must not put a budget on the request')
  assert.equal(typeof input.idleControl, 'function', 'the turn must hand its clock to the gate')

  const calls = []
  const unbind = input.idleControl({ pause: () => calls.push('pause'), resume: () => calls.push('resume') })
  assert.equal(gate.depthOf('session-window-1'), 0)
  gate.emit('start', 'session-window-1')
  assert.deepEqual(calls, ['pause'])
  gate.emit('start', 'session-window-2')
  gate.emit('end', 'session-window-2')
  assert.deepEqual(calls, ['pause'], 'another session must not resume this clock')
  gate.emit('end', 'session-window-1')
  assert.deepEqual(calls, ['pause', 'resume'])
  unbind()
  assert.equal(chunks.some(chunk => chunk.type === 'finish'), true)
})
