import assert from 'node:assert/strict'
import test from 'node:test'

import { createToolActivityGate, ToolActivityGate } from '../lib/agy/idle-gate.js'

function sink() {
  const calls = []
  return {
    calls,
    pause: () => calls.push('pause'),
    resume: () => calls.push('resume'),
  }
}

test('nested tool calls share one pause window', () => {
  const gate = createToolActivityGate()
  const target = sink()
  gate.register('session-a', target)

  gate.emit('start', 'session-a')
  gate.emit('start', 'session-a')
  assert.equal(gate.depthOf('session-a'), 2)

  // Pause is idempotent on the sink, so a second start may repeat it; what must
  // not happen is an early resume while the window is still open.
  assert.deepEqual(target.calls, ['pause', 'pause'])

  gate.emit('end', 'session-a')
  assert.equal(gate.depthOf('session-a'), 1)
  assert.deepEqual(target.calls, ['pause', 'pause'], 'the first end must not resume a still-nested window')

  gate.emit('end', 'session-a')
  assert.equal(gate.depthOf('session-a'), 0)
  assert.deepEqual(target.calls, ['pause', 'pause', 'resume'])
})

test('sessions do not pause each other', () => {
  const gate = createToolActivityGate()
  const first = sink()
  const second = sink()
  gate.register('session-a', first)
  gate.register('session-b', second)

  gate.emit('start', 'session-b')
  assert.deepEqual(first.calls, [], 'a tool in another session must not pause this one')
  assert.deepEqual(second.calls, ['pause'])

  gate.emit('end', 'session-b')
  assert.deepEqual(first.calls, [])
  assert.deepEqual(second.calls, ['pause', 'resume'])
})

test('a request registering after the tool started is paused immediately', () => {
  const gate = createToolActivityGate()
  gate.emit('start', 'session-a')

  const late = sink()
  const release = gate.register('session-a', late)
  assert.deepEqual(late.calls, ['pause'], 'the tool is already running, so the clock must park now')

  gate.emit('end', 'session-a')
  assert.deepEqual(late.calls, ['pause', 'resume'])
  release()
})

test('a released sink is never touched again', () => {
  const gate = createToolActivityGate()
  const target = sink()
  const release = gate.register('session-a', target)
  release()

  gate.emit('start', 'session-a')
  gate.emit('end', 'session-a')
  assert.deepEqual(target.calls, [])

  const standalone = new ToolActivityGate()
  assert.equal(standalone.depthOf('unused'), 0)
})
