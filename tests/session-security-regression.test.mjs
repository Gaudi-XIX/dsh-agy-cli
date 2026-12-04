import assert from 'node:assert/strict'
import { realpath } from 'node:fs/promises'
import test from 'node:test'
import { captureOriginalSessionId, restoreOriginalSessionId } from '../lib/dsh/original-session.js'
import { DshContextError, resolveDshContext } from '../lib/dsh/context.js'

const REAL_ID = 'session-cf384ad7-d37c-4514-b71f-62477c6c695e'
const HANDLE = 'h:session:950bdb712070abae06d0f95bd780e6e9f32133b10b7aad6263dfe5'

function lookup(services) {
  return { get: name => services[name] }
}

function restoredSessionId() {
  const messages = Object.freeze([{ role: 'user', content: 'check dsh capability chain' }])
  const signal = new AbortController().signal
  const options = Object.freeze({ sessionId: REAL_ID, signal, messages })
  captureOriginalSessionId(options)
  const id = restoreOriginalSessionId(Object.freeze({ ...options, sessionId: HANDLE }))
  assert.equal(id, REAL_ID)
  return id
}

async function trustedContext({ sessionId = REAL_ID, overrides = {} } = {}) {
  const cwd = await realpath(process.cwd())
  const session = { id: sessionId, header: { id: sessionId, cwd }, events: [] }
  const services = {
    sessions: { get: id => id === sessionId ? session : undefined },
    workspaceRegistry: {
      resolveByPath: async path => ({
        path,
        sessionIds: [sessionId],
        status: async () => 'ok',
      }),
    },
    sandboxPolicy: {
      resolve: () => ({ mode: 'workspace-write', workspaceRoot: cwd }),
    },
    permissionPresets: {
      current: () => 'workspace-write',
    },
    approval: {
      config: { policy: 'ask' },
      overrideOf: () => undefined,
    },
  }
  return { cwd, session, context: lookup({ ...services, ...overrides }) }
}

test('restored session id still fails closed for DSH_SESSION_INVALID', async () => {
  const secretPath = 'C:\\private\\provider-secret'
  const context = lookup({
    sessions: {
      get: () => ({ id: REAL_ID, header: { id: REAL_ID, cwd: secretPath }, events: [] }),
    },
  })

  await assert.rejects(
    () => resolveDshContext(context, { sessionId: restoredSessionId(), toolSchemaCount: 1 }),
    error => error instanceof DshContextError
      && error.code === 'DSH_SESSION_INVALID'
      && !error.message.includes(secretPath),
  )
})

test('restored session id still fails closed for DSH_WORKSPACE_MISMATCH', async () => {
  const { cwd } = await trustedContext()
  const { context } = await trustedContext({
    overrides: {
      workspaceRegistry: {
        resolveByPath: async path => ({ path, status: async () => 'untrusted' }),
      },
    },
  })

  await assert.rejects(
    () => resolveDshContext(context, { sessionId: restoredSessionId(), toolSchemaCount: 1 }),
    error => error instanceof DshContextError && error.code === 'DSH_WORKSPACE_MISMATCH',
  )
  assert.equal(typeof cwd, 'string')
})

test('restored session id still fails closed for DSH_SANDBOX_UNAVAILABLE', async () => {
  const { cwd } = await trustedContext()
  const { context } = await trustedContext({
    overrides: {
      sandboxPolicy: { resolve: () => ({ mode: 'not-a-mode', workspaceRoot: cwd }) },
    },
  })

  await assert.rejects(
    () => resolveDshContext(context, { sessionId: restoredSessionId(), toolSchemaCount: 1 }),
    error => error instanceof DshContextError && error.code === 'DSH_SANDBOX_UNAVAILABLE',
  )
})

test('restored session id still fails closed for DSH_PERMISSION_UNAVAILABLE', async () => {
  const { context } = await trustedContext({
    overrides: { permissionPresets: { current: () => '' } },
  })

  await assert.rejects(
    () => resolveDshContext(context, { sessionId: restoredSessionId(), toolSchemaCount: 1 }),
    error => error instanceof DshContextError && error.code === 'DSH_PERMISSION_UNAVAILABLE',
  )
})

test('ready snapshot keeps permission, approval and sandbox values from host services', async () => {
  const { cwd } = await trustedContext()
  const { context } = await trustedContext({
    overrides: {
      sandboxPolicy: { resolve: () => ({ mode: 'read-only', workspaceRoot: cwd }) },
      permissionPresets: { current: () => 'read-only' },
      approval: { config: { policy: 'ask' }, overrideOf: () => 'never' },
    },
  })

  const snapshot = await resolveDshContext(context, {
    sessionId: restoredSessionId(),
    toolSchemaCount: 2,
  })

  assert.deepEqual(snapshot, {
    state: 'ready',
    sessionState: 'trusted',
    workspaceState: 'trusted',
    sandboxMode: 'read-only',
    permissionPreset: 'read-only',
    approvalPolicy: 'never',
    toolSchemaCount: 2,
  })
  assert.equal(Object.isFrozen(snapshot), true)
})
