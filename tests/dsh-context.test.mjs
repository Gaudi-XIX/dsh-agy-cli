import assert from 'node:assert/strict'
import { legacyTurn } from './helpers/legacy-acp-turn.mjs'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AgyAdapter } from '../lib/provider/agy.js'
import {
  diagnoseDshContext,
  DshContextError,
  fingerprintSessionId,
  resolveDshContext,
  sessionIdForm,
} from '../lib/dsh/context.js'
import { probeDshSessionLookup } from '../lib/doctor.js'

function lookup(services) {
  return {
    get(name) {
      return services[name]
    },
  }
}

async function trustedContext() {
  const cwd = await realpath(process.cwd())
  const session = {
    id: 'session-1',
    header: { id: 'session-1', cwd },
    events: [],
  }
  return {
    cwd,
    session,
    context: lookup({
      sessions: { get: id => id === 'session-1' ? session : undefined },
      workspaceRegistry: {
        resolveByPath: async path => ({
          path,
          sessionIds: ['session-1'],
          status: async () => 'ok',
        }),
      },
      sandboxPolicy: {
        resolve: ({ session: observed }) => {
          assert.equal(observed, session)
          return { mode: 'workspace-write', workspaceRoot: cwd }
        },
      },
      permissionPresets: {
        current: observed => {
          assert.equal(observed, session)
          return 'workspace-write'
        },
      },
      approval: {
        config: { policy: 'ask' },
        overrideOf: observed => {
          assert.equal(observed, session)
          return undefined
        },
      },
    }),
  }
}

test('resolveDshContext keeps text-only requests independent of DSH capability services', async () => {
  const snapshot = await resolveDshContext(undefined, { toolSchemaCount: 0 })

  assert.deepEqual(snapshot, {
    state: 'text-only',
    sessionState: 'not-required',
    workspaceState: 'not-required',
    toolSchemaCount: 0,
  })
  assert.equal(Object.isFrozen(snapshot), true)
})

test('resolveDshContext requires a live session for DSH tools', async () => {
  await assert.rejects(
    () => resolveDshContext(undefined, { toolSchemaCount: 1 }),
    error => error instanceof DshContextError && error.code === 'DSH_SESSION_REQUIRED',
  )
})

test('resolveDshContext distinguishes an unknown session from a missing service', async () => {
  await assert.rejects(
    () => resolveDshContext(lookup({ sessions: { get: () => undefined } }), {
      sessionId: 'missing-session',
      toolSchemaCount: 1,
    }),
    error => error instanceof DshContextError && error.code === 'DSH_SESSION_UNKNOWN',
  )

  await assert.rejects(
    () => resolveDshContext(lookup({}), {
      sessionId: 'session-1',
      toolSchemaCount: 1,
    }),
    error => error instanceof DshContextError && error.code === 'DSH_SESSION_UNAVAILABLE',
  )
})

test('resolveDshContext fails closed for invalid session cwd without leaking the path', async () => {
  const secretPath = 'C:\\private\\provider-secret'
  const context = lookup({
    sessions: {
      get: () => ({ id: 'session-1', header: { id: 'session-1', cwd: secretPath }, events: [] }),
    },
  })

  await assert.rejects(
    () => resolveDshContext(context, { sessionId: 'session-1', toolSchemaCount: 1 }),
    error => error instanceof DshContextError
      && error.code === 'DSH_SESSION_INVALID'
      && !error.message.includes(secretPath),
  )
})

test('resolveDshContext returns an immutable redacted capability snapshot for a trusted session', async () => {
  const { context, cwd } = await trustedContext()
  const snapshot = await resolveDshContext(context, { sessionId: 'session-1', toolSchemaCount: 2 })

  assert.deepEqual(snapshot, {
    state: 'ready',
    sessionState: 'trusted',
    workspaceState: 'trusted',
    sandboxMode: 'workspace-write',
    permissionPreset: 'workspace-write',
    approvalPolicy: 'ask',
    toolSchemaCount: 2,
  })
  assert.equal(Object.isFrozen(snapshot), true)
  assert.equal(JSON.stringify(snapshot).includes(cwd), false)
})

test('resolveDshContext preserves the DSH-selected permission and approval mode', async () => {
  const cwd = await realpath(process.cwd())
  for (const selection of [
    { mode: 'read-only', preset: 'read-only', approval: 'ask' },
    { mode: 'workspace-write', preset: 'workspace-write', approval: 'ask' },
    { mode: 'danger-full-access', preset: 'danger-full-access', approval: 'never' },
  ]) {
    const session = {
      id: `session-${selection.preset}`,
      header: { id: `session-${selection.preset}`, cwd },
      events: [],
    }
    const snapshot = await resolveDshContext(lookup({
      sessions: { get: id => id === session.id ? session : undefined },
      workspaceRegistry: {
        resolveByPath: async path => ({
          path,
          sessionIds: [session.id],
          status: async () => 'ok',
        }),
      },
      sandboxPolicy: { resolve: () => ({ mode: selection.mode, workspaceRoot: cwd }) },
      permissionPresets: { current: () => selection.preset },
      approval: { config: { policy: selection.approval }, overrideOf: () => undefined },
    }), { sessionId: session.id, toolSchemaCount: 1 })

    assert.deepEqual({
      sandboxMode: snapshot.sandboxMode,
      permissionPreset: snapshot.permissionPreset,
      approvalPolicy: snapshot.approvalPolicy,
    }, {
      sandboxMode: selection.mode,
      permissionPreset: selection.preset,
      approvalPolicy: selection.approval,
    })
  }
})

test('resolveDshContext tolerates a new-session registry lag when canonical cwd matches', async () => {
  const { context } = await trustedContext()
  const services = {
    get(name) {
      const service = context.get(name)
      if (name !== 'workspaceRegistry') return service
      return {
        resolveByPath: async path => ({ path, sessionIds: [] }),
      }
    },
  }

  const snapshot = await resolveDshContext(services, { sessionId: 'session-1', toolSchemaCount: 1 })
  assert.equal(snapshot.workspaceState, 'trusted')
  assert.equal(snapshot.sessionState, 'trusted')
})

/** DSH 0.4 shape: the workspace record names no directory; its default environment holds one. */
function v4WorkspaceContext(cwd) {
  const session = { id: 'session-v4', header: { id: 'session-v4', cwd }, events: [] }
  const workspace = {
    id: 'workspace-v4',
    title: 'v4',
    defaultEnvironmentId: 'environment-v4',
    sessionIds: [session.id],
  }
  const context = lookup({
    sessions: { get: id => id === session.id ? session : undefined },
    workspaceRegistry: {
      resolveByPath: async path => {
        assert.equal(path, cwd)
        return workspace
      },
      environments: {
        mainDirectory: id => {
          assert.equal(id, workspace.defaultEnvironmentId)
          return cwd
        },
      },
    },
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: cwd }) },
    permissionPresets: { current: () => 'workspace-write' },
    approval: { config: { policy: 'ask' }, overrideOf: () => undefined },
  })
  return { session, context }
}

test('resolveDshContext trusts a DSH 0.4 workspace through its default environment', async () => {
  const cwd = await realpath(process.cwd())
  const { session, context } = v4WorkspaceContext(cwd)

  const snapshot = await resolveDshContext(context, { sessionId: session.id, toolSchemaCount: 2 })

  assert.deepEqual(snapshot, {
    state: 'ready',
    sessionState: 'trusted',
    workspaceState: 'trusted',
    sandboxMode: 'workspace-write',
    permissionPreset: 'workspace-write',
    approvalPolicy: 'ask',
    toolSchemaCount: 2,
  })
  assert.equal(Object.isFrozen(snapshot), true)
  assert.equal(JSON.stringify(snapshot).includes(cwd), false)
})

test('resolveDshContext fails closed for an untrustworthy DSH 0.4 workspace record', async () => {
  const cwd = await realpath(process.cwd())
  const elsewhere = await realpath(tmpdir())
  const session = { id: 'session-v4', header: { id: 'session-v4', cwd }, events: [] }
  const workspace = {
    id: 'workspace-v4',
    title: 'v4',
    defaultEnvironmentId: 'environment-v4',
    sessionIds: [session.id],
  }
  const base = {
    sessions: { get: id => id === session.id ? session : undefined },
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: cwd }) },
    permissionPresets: { current: () => 'workspace-write' },
    approval: { config: { policy: 'ask' }, overrideOf: () => undefined },
  }
  const untrustworthy = [
    ['missing environment record', {
      resolveByPath: async () => workspace,
      environments: { mainDirectory: () => { throw new Error('no environment has the id') } },
    }],
    ['environment main directory elsewhere', {
      resolveByPath: async () => workspace,
      environments: { mainDirectory: () => elsewhere },
    }],
    ['environment main directory not a usable directory', {
      resolveByPath: async () => workspace,
      environments: { mainDirectory: () => 'relative-directory' },
    }],
    ['workspace record carrying neither directory shape', {
      resolveByPath: async () => ({ id: 'workspace-v4', title: 'v4', sessionIds: [session.id] }),
      environments: { mainDirectory: () => cwd },
    }],
    ['default environment id without an environment store', {
      resolveByPath: async () => workspace,
    }],
    ['environment store without a main directory reader', {
      resolveByPath: async () => workspace,
      environments: {},
    }],
  ]

  for (const [label, workspaceRegistry] of untrustworthy) {
    await assert.rejects(
      () => resolveDshContext(lookup({ ...base, workspaceRegistry }), {
        sessionId: session.id,
        toolSchemaCount: 1,
      }),
      error => error instanceof DshContextError && error.code === 'DSH_WORKSPACE_MISMATCH',
      label,
    )
  }
})

test('diagnoseDshContext returns only allowlisted capability labels', async () => {
  const { context, cwd } = await trustedContext()
  const report = await diagnoseDshContext(context, { sessionId: 'session-1', toolSchemaCount: 2 })

  assert.equal(report.schemaVersion, 1)
  assert.equal(report.session.state, 'available')
  assert.equal(report.session.idPresent, true)
  assert.equal(report.workspace.state, 'trusted')
  assert.equal(report.sandbox.mode, 'workspace-write')
  assert.equal(report.permission.preset, 'workspace-write')
  assert.equal(report.approval.policy, 'ask')
  assert.deepEqual(report.issueCodes, [])
  assert.equal(JSON.stringify(report).includes(cwd), false)
  assert.equal(JSON.stringify(report).includes('session-1'), false)
})

test('diagnoseDshContext classifies missing services and unknown sessions without paths', async () => {
  const unknown = await diagnoseDshContext(lookup({
    sessions: { get: () => undefined },
  }), { sessionId: 'missing-session', toolSchemaCount: 1 })
  assert.equal(unknown.session.state, 'unknown')
  assert.deepEqual(unknown.issueCodes, ['DSH_SESSION_UNKNOWN'])

  const unavailable = await diagnoseDshContext(lookup({}), {
    sessionId: 'session-1',
    toolSchemaCount: 1,
  })
  assert.equal(unavailable.session.state, 'unavailable')
  assert.deepEqual(unavailable.issueCodes, ['DSH_SESSION_UNAVAILABLE'])
  assert.equal(JSON.stringify(unavailable).includes('session-1'), false)

  const required = await diagnoseDshContext(undefined, { toolSchemaCount: 1 })
  assert.equal(required.session.state, 'required')
  assert.deepEqual(required.issueCodes, ['DSH_SESSION_REQUIRED'])
})

test('resolveDshContext canonicalizes symlinked workspace and sandbox roots', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-context-symlink-'))
  try {
    const realWorkspace = join(root, 'real-workspace')
    const linkedWorkspace = join(root, 'linked-workspace')
    await mkdir(realWorkspace, { recursive: true })
    try {
      await symlink(realWorkspace, linkedWorkspace, process.platform === 'win32' ? 'junction' : 'dir')
    } catch (error) {
      if (process.platform === 'win32' && error?.code === 'EPERM') {
        t.skip('symlink/junction creation is unavailable in this Windows runner')
        return
      }
      throw error
    }

    const session = {
      id: 'session-symlink',
      header: { id: 'session-symlink', cwd: linkedWorkspace },
      events: [],
    }
    const context = lookup({
      sessions: { get: () => session },
      workspaceRegistry: {
        resolveByPath: async path => ({ path, sessionIds: [session.id], status: async () => 'ok' }),
      },
      sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: realWorkspace }) },
      permissionPresets: { current: () => 'workspace-write' },
      approval: { config: { policy: 'ask' }, overrideOf: () => undefined },
    })

    const snapshot = await resolveDshContext(context, { sessionId: session.id, toolSchemaCount: 1 })
    assert.equal(snapshot.workspaceState, 'trusted')
    assert.equal(snapshot.sandboxMode, 'workspace-write')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('AgyAdapter maps an untrusted dsh-owned tool request to a stable DSH error before spawning AGY', async () => {
  let spawned = false
  const adapter = new AgyAdapter({
    model: 'gemini-test',
    toolPolicy: 'dsh-owned',
    modelDiscovery: 'off',
  }, {
    acpTurn: legacyTurn(async () => {
      spawned = true
      throw new Error('must not spawn')
    }),
  })

  await assert.rejects(
    async () => {
      for await (const _chunk of adapter.stream({
        provider: 'agy-test',
        model: 'gemini-test',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
        tools: [{ name: 'read', description: 'read', parameters: {} }],
      })) {}
    },
    error => error.code === 'DSH_SESSION_REQUIRED',
  )
  assert.equal(spawned, false)
})
const LOOKUP_UUID = '90cf7cc1-4f81-4d09-bce6-d9a86e1c64fc'

function lookupServices(sessions, cwd) {
  return lookup({
    sessions,
    workspaceRegistry: {
      resolveByPath: async path => ({ path, sessionIds: [], status: async () => 'ok' }),
    },
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: cwd }) },
    permissionPresets: { current: () => 'workspace-write' },
    approval: { config: { policy: 'ask' }, overrideOf: () => undefined },
  })
}

test('resolveDshContext matches a session-uuid request against a bare uuid registry key (形态差异命中)', async () => {
  const cwd = await realpath(process.cwd())
  const session = { id: LOOKUP_UUID, header: { id: LOOKUP_UUID, cwd }, events: [] }
  const context = lookupServices({ get: id => id === LOOKUP_UUID ? session : undefined }, cwd)

  const snapshot = await resolveDshContext(context, {
    sessionId: 'session-' + LOOKUP_UUID,
    toolSchemaCount: 1,
  })

  assert.equal(snapshot.state, 'ready')
  assert.equal(snapshot.sessionState, 'trusted')
})

test('resolveDshContext matches a bare uuid request against a session-uuid registry key (反向形态差异)', async () => {
  const cwd = await realpath(process.cwd())
  const key = 'session-' + LOOKUP_UUID
  const session = { id: key, header: { id: key, cwd }, events: [] }
  const context = lookupServices({ get: id => id === key ? session : undefined }, cwd)

  const snapshot = await resolveDshContext(context, { sessionId: LOOKUP_UUID, toolSchemaCount: 1 })

  assert.equal(snapshot.state, 'ready')
  assert.equal(snapshot.sessionState, 'trusted')
})

test('resolveDshContext keeps an ambiguous multi-candidate id fail-closed (多候选歧义)', async () => {
  const cwd = await realpath(process.cwd())
  const requested = 'session-' + LOOKUP_UUID
  const addedId = 'session-' + requested
  const stripped = { id: LOOKUP_UUID, header: { id: LOOKUP_UUID, cwd }, events: [] }
  const added = { id: addedId, header: { id: addedId, cwd }, events: [] }
  // Both normalization spellings resolve to a different live session: the
  // provider must refuse to pick one instead of borrowing another session's
  // workspace, sandbox mode and permission preset.
  const context = lookupServices({
    get: id => id === LOOKUP_UUID ? stripped : id === addedId ? added : undefined,
  }, cwd)

  await assert.rejects(
    () => resolveDshContext(context, { sessionId: requested, toolSchemaCount: 1 }),
    error => error instanceof DshContextError
      && error.code === 'DSH_SESSION_INVALID'
      && error.lookup?.candidateCount === 3
      && error.lookup?.matchedForm === null
      && error.lookup?.requestedIdForm === 'session-uuid'
      && JSON.stringify(error.lookup).includes(LOOKUP_UUID) === false,
  )
})

test('resolveDshContext reports a redacted lookup diagnostic on a zero-hit miss (零命中诊断)', async () => {
  const context = lookup({ sessions: { get: () => undefined } })

  await assert.rejects(
    () => resolveDshContext(context, { sessionId: 'session-' + LOOKUP_UUID, toolSchemaCount: 1 }),
    error => {
      assert.equal(error instanceof DshContextError, true)
      assert.equal(error.code, 'DSH_SESSION_UNKNOWN')
      assert.equal(error.lookup?.requestedFingerprint, fingerprintSessionId('session-' + LOOKUP_UUID))
      assert.equal(error.lookup?.requestedIdForm, 'session-uuid')
      assert.equal(error.lookup?.candidateCount, 3)
      assert.equal(error.lookup?.matchedForm, null)
      assert.equal(JSON.stringify({ message: error.message, lookup: error.lookup }).includes(LOOKUP_UUID), false)
      return true
    },
  )
})

test('sessionIdForm and fingerprintSessionId classify the caller id without echoing it', () => {
  assert.equal(sessionIdForm(LOOKUP_UUID), 'uuid')
  assert.equal(sessionIdForm('session-' + LOOKUP_UUID), 'session-uuid')
  assert.equal(sessionIdForm('probe-id'), 'other')
  assert.equal(sessionIdForm(''), 'empty')
  assert.equal(
    fingerprintSessionId(LOOKUP_UUID),
    createHash('sha256').update(LOOKUP_UUID, 'utf8').digest('hex').slice(0, 16),
  )
  assert.equal(fingerprintSessionId(LOOKUP_UUID).length, 16)
})

test('probeDshSessionLookup reports redacted registry evidence for the doctor branch', async () => {
  const cwd = await realpath(process.cwd())
  const session = { id: LOOKUP_UUID, header: { id: LOOKUP_UUID, cwd }, events: [] }

  const miss = await probeDshSessionLookup({ sessionId: 'probe-id', readRegistry: false })
  assert.equal(miss.schemaVersion, 1)
  assert.equal(miss.requested.idForm, 'other')
  assert.equal(miss.service, 'not-probed')
  assert.equal(miss.hit, false)
  assert.equal(miss.ambiguous, false)
  assert.equal(JSON.stringify(miss).includes('probe-id'), false)

  const hit = await probeDshSessionLookup({
    sessionId: 'session-' + LOOKUP_UUID,
    sessions: { get: id => id === LOOKUP_UUID ? session : undefined },
    readRegistry: false,
  })
  assert.equal(hit.service, 'available')
  assert.equal(hit.hit, true)
  assert.equal(hit.matchedForm, 'stripped-prefix')
  assert.equal(JSON.stringify(hit).includes(LOOKUP_UUID), false)
  assert.equal(hit.requested.candidates.some(candidate => candidate.form === 'raw'), true)
})
