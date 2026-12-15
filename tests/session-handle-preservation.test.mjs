import assert from 'node:assert/strict'
import test from 'node:test'
import { captureOriginalSessionId, restoreOriginalSessionId } from '../lib/dsh/original-session.js'

const REAL_ID = 'session-cf384ad7-d37c-4514-b71f-62477c6c695e'
const HANDLE = 'h:session:950bdb712070abae06d0f95bd780e6e9f32133b10b7aad6263dfe5'

function request({ keys = ['signal', 'messages', 'toolHistory'], sessionId = REAL_ID } = {}) {
  return {
    sessionId,
    ...(keys.includes('signal') ? { signal: new AbortController().signal } : {}),
    ...(keys.includes('messages') ? { messages: Object.freeze([{ role: 'user', content: 'hello' }]) } : {}),
    ...(keys.includes('toolHistory') ? { toolHistory: Object.freeze([{ tool: 'read', ok: true }]) } : {}),
  }
}

function rewritten(options) {
  return Object.freeze({ ...options, sessionId: HANDLE })
}

test('restore survives an in-place sessionId rewrite on the original options', () => {
  const options = request()
  const messages = options.messages
  const toolHistory = options.toolHistory

  captureOriginalSessionId(options)
  options.sessionId = HANDLE

  assert.equal(restoreOriginalSessionId(options), REAL_ID)
  assert.equal(options.sessionId, HANDLE)
  assert.equal(options.messages, messages)
  assert.equal(options.toolHistory, toolHistory)
})

test('restore survives a frozen spread with a handle sessionId', () => {
  const options = request()
  captureOriginalSessionId(options)

  const frozen = rewritten(options)
  assert.equal(Object.isFrozen(frozen), true)
  assert.equal(frozen.sessionId, HANDLE)
  assert.equal(restoreOriginalSessionId(frozen), REAL_ID)
})

test('each stable identity key restores independently', () => {
  for (const key of ['signal', 'messages', 'toolHistory']) {
    const options = request({ keys: [key] })
    captureOriginalSessionId(options)
    assert.equal(restoreOriginalSessionId(rewritten(options)), REAL_ID, key)
  }
})

test('no identity key at all falls back to the incoming sessionId (documented fallback, not a restore)', () => {
  const options = request({ keys: [] })
  captureOriginalSessionId(options)

  assert.equal(
    restoreOriginalSessionId(rewritten(options)),
    HANDLE,
    'no identity key: options.sessionId fallback per original-session.js:27, not a successful restore',
  )
})

test('a handle is never recorded as an original session id', () => {
  const options = request({ keys: ['messages'], sessionId: HANDLE })
  captureOriginalSessionId(options)

  const probe = Object.freeze({ ...options, sessionId: undefined })
  assert.equal(restoreOriginalSessionId(probe), undefined)
})

test('no recorded key falls back to the incoming sessionId', () => {
  const options = request()
  captureOriginalSessionId(options)

  const unrelated = request({ sessionId: 'session-unrelated' })
  assert.equal(restoreOriginalSessionId(unrelated), 'session-unrelated')
})

test('prepend listener captures before an external sessionId rewrite', () => {
  const listeners = []
  const bus = {
    on(name, listener, options) {
      assert.equal(name, 'llm/stream')
      if (options?.prepend) listeners.unshift(listener)
      else listeners.push(listener)
    },
    emit(options) {
      for (const listener of [...listeners]) listener(options)
    },
  }
  const order = []

  bus.on('llm/stream', options => {
    order.push('rewriter')
    options.sessionId = HANDLE
  }, {})
  bus.on('llm/stream', options => {
    order.push('agy')
    captureOriginalSessionId(options)
  }, { prepend: true })

  const options = request({ keys: ['signal', 'messages'] })
  bus.emit(options)

  assert.deepEqual(order, ['agy', 'rewriter'])
  assert.equal(options.sessionId, HANDLE)
  assert.equal(restoreOriginalSessionId(rewritten(options)), REAL_ID)
})

test('distinct identity objects keep their own captured ids', () => {
  const first = request({ keys: ['messages'], sessionId: 'session-aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' })
  const second = request({ keys: ['messages'], sessionId: 'session-bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' })

  captureOriginalSessionId(first)
  captureOriginalSessionId(second)

  assert.equal(restoreOriginalSessionId(rewritten(first)), first.sessionId)
  assert.equal(restoreOriginalSessionId(rewritten(second)), second.sessionId)
})
