import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import test from 'node:test'
import { captureOriginalSessionId, restoreOriginalSessionId } from '../lib/dsh/original-session.js'
import { DshContextError, resolveDshContext } from '../lib/dsh/context.js'

const REAL_ID = 'session-cf384ad7-d37c-4514-b71f-62477c6c695e'
const HANDLE = 'h:session:950bdb712070abae06d0f95bd780e6e9f32133b10b7aad6263dfe5'

function lookup(services) {
  return { get: name => services[name] }
}

async function contextWithOnlyRealSessionId() {
  const cwd = await realpath(process.cwd())
  const session = { id: REAL_ID, header: { id: REAL_ID, cwd }, events: [] }
  const sessions = { get: id => id === REAL_ID ? session : undefined }
  return {
    session,
    sessions,
    context: lookup({
      sessions,
      workspaceRegistry: {
        resolveByPath: async path => ({ path, status: async () => 'ok' }),
      },
      sandboxPolicy: {
        resolve: () => ({ mode: 'workspace-write', workspaceRoot: cwd }),
      },
      permissionPresets: { current: () => 'workspace-write' },
      approval: { config: { policy: 'ask' }, overrideOf: () => undefined },
    }),
  }
}

test('probe: the cache-affinity handle digest is derived from the real host session id', () => {
  const digest = createHash('sha256')
    .update(JSON.stringify(['session', REAL_ID]))
    .digest('hex')
    .slice(0, 54)

  assert.equal(digest, '950bdb712070abae06d0f95bd780e6e9f32133b10b7aad6263dfe5')
  assert.equal(HANDLE, `h:session:${digest}`)
})

test('probe: a frozen external rewrite restores the only session id the store knows', async () => {
  const messages = Object.freeze([{ role: 'user', content: 'list files' }])
  const signal = new AbortController().signal
  const toolHistory = Object.freeze([])
  const original = Object.freeze({ sessionId: REAL_ID, signal, messages, toolHistory })

  captureOriginalSessionId(original)
  const rewritten = Object.freeze({ ...original, sessionId: HANDLE })
  const restored = restoreOriginalSessionId(rewritten)

  assert.equal(restored, REAL_ID)

  const { context, sessions } = await contextWithOnlyRealSessionId()
  assert.ok(sessions.get(restored))
  assert.equal(sessions.get(HANDLE), undefined)

  const snapshot = await resolveDshContext(context, {
    sessionId: restored,
    toolSchemaCount: 1,
  })
  assert.equal(snapshot.state, 'ready')
  assert.equal(snapshot.sessionState, 'trusted')

  await assert.rejects(
    () => resolveDshContext(context, { sessionId: HANDLE, toolSchemaCount: 1 }),
    error => error instanceof DshContextError && error.code === 'DSH_SESSION_UNKNOWN',
  )
})
