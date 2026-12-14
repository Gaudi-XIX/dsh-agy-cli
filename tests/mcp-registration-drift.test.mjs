import {
  AGY_DIAGNOSTIC_LOG_PATH,
  AGY_MCP_BRIDGE_UNREACHABLE_EVENT,
  AGY_MCP_REGISTRATION_EVENT,
} from './helpers/diagnostic-log-path.mjs'

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  AGY_MCP_SERVER_NAME,
  isOwnedEntry,
  readAgyMcpRegistration,
  registerAgyMcpServer,
} from '../lib/mcp/agy-registration.js'
import { startDshMcpBridge } from '../lib/mcp/bridge.js'
import { bridgeUnreachableRecord } from '../lib/provider/agy.js'

const SERVER_VERSION = '1.0.0'

/** A fake host HTTP carrier that records the routes plugins claim. */
function fakeWebServer(port = 43117) {
  const routes = new Map()
  return {
    port,
    host: '127.0.0.1',
    routes,
    register(route) {
      if (routes.has(route.path)) throw new Error(`webserver: duplicate exact route "${route.path}"`)
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  }
}

const batchOf = (exec, result) => ({ results: [{ callId: exec.calls[0].id, result }] })

function bridgeTools() {
  return {
    schemas: () => [{ name: 'read', description: 'r', parameters: { type: 'object' } }],
    execute: async exec => batchOf(exec, { isError: false, value: 'ok', content: [{ type: 'text', text: 'ok' }] }),
  }
}

/** Drive the mounted route the way AGY would: loopback socket, bearer token. */
async function postRoute(webServer, path, token, body) {
  const route = webServer.routes.get(path)
  assert.ok(route, `route ${path} is mounted`)
  let status
  const res = {
    headersSent: false,
    writeHead(code) {
      status = code
      this.headersSent = true
    },
    end() {},
  }
  const req = {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    socket: { remoteAddress: '127.0.0.1' },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(body, 'utf8')
    },
  }
  await route.handler(req, res)
  return status
}

async function startBridge(root, extra = {}) {
  const webServer = fakeWebServer()
  const bridge = await startDshMcpBridge({
    webServer,
    tools: bridgeTools(),
    serverVersion: SERVER_VERSION,
    agyConfigRoot: root,
    agySettingsRoot: root,
    ...extra,
  })
  return { webServer, bridge }
}

function configPath(root) {
  return join(root, 'mcp_config.json')
}

test('readAgyMcpRegistration: missing, drift, and foreign entry verdicts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agy-mcp-verdict-'))
  try {
    const live = { url: 'http://127.0.0.1:55555/api/dsh-agy-cli/mcp/abc', token: 'tok-a' }
    assert.deepEqual(await readAgyMcpRegistration({ ...live, configRoot: root }), { kind: 'missing' })

    await registerAgyMcpServer(live, { configRoot: root, settingsRoot: root })
    assert.deepEqual(await readAgyMcpRegistration({ ...live, configRoot: root }), { kind: 'consistent' })

    // A server named dsh that this plugin did not write belongs to the user.
    await writeFile(configPath(root), JSON.stringify({
      mcpServers: { [AGY_MCP_SERVER_NAME]: { type: 'http', url: 'http://127.0.0.1:1/foreign' } },
    }), 'utf8')
    assert.deepEqual(await readAgyMcpRegistration({ ...live, configRoot: root }), {
      kind: 'foreign',
      currentUrl: 'http://127.0.0.1:1/foreign',
    })

    // Owned entry that still points at a port nothing listens on any more.
    // Start from an empty file: the write path now refuses to replace a foreign
    // entry, which is exactly what the assertion above pinned.
    await writeFile(configPath(root), JSON.stringify({ mcpServers: {} }), 'utf8')
    await registerAgyMcpServer({ url: 'http://127.0.0.1:44444/stale', token: 'stale-token' }, {
      configRoot: root,
      settingsRoot: root,
    })
    assert.deepEqual(await readAgyMcpRegistration({ ...live, configRoot: root }), {
      kind: 'drift',
      currentUrl: 'http://127.0.0.1:44444/stale',
      expectedUrl: live.url,
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('readAgyMcpRegistration: unreadable config is a verdict, not a throw', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agy-mcp-unreadable-'))
  try {
    await writeFile(configPath(root), '{ this is not json', 'utf8')
    const state = await readAgyMcpRegistration({ url: 'http://127.0.0.1:1/x', token: 't', configRoot: root })
    assert.equal(state.kind, 'unreadable')
    assert.match(state.error, /not valid JSON/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('bridge per-turn check: no rewrite when consistent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agy-mcp-consistent-'))
  try {
    const { bridge } = await startBridge(root)
    try {
      assert.equal(bridge.active, true, bridge.inactiveReason)
      const state = await readAgyMcpRegistration({ url: bridge.url, token: bridge.endpoint.token, configRoot: root })
      assert.equal(state.kind, 'consistent')

      const before = await stat(configPath(root))
      const beforeBytes = await readFile(configPath(root), 'utf8')
      await bridge.ensureRegistered()
      const after = await stat(configPath(root))

      assert.equal(await readFile(configPath(root), 'utf8'), beforeBytes, 'a consistent entry is never rewritten')
      assert.equal(after.mtimeMs, before.mtimeMs, 'the file is not touched when nothing drifted')
      assert.equal(bridge.registrationState().kind, 'consistent')
    } finally {
      await bridge.dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('bridge per-turn check: drifted registration is rewritten and leaves a diagnostic', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agy-mcp-repair-'))
  try {
    const { bridge } = await startBridge(root)
    try {
      await registerAgyMcpServer({ url: 'http://127.0.0.1:49999/stale', token: 'stale-token' }, {
        configRoot: root,
        settingsRoot: root,
      })
      const offset = await diagnosticLineCount()
      await bridge.ensureRegistered()

      assert.equal(
        (await readAgyMcpRegistration({ url: bridge.url, token: bridge.endpoint.token, configRoot: root })).kind,
        'consistent',
        'the per-turn check points the entry back at the live endpoint',
      )
      assert.equal(bridge.registrationState().kind, 'consistent')
      const appended = await diagnosticsAfter(offset)
      assert.ok(
        appended.some(line => line.event === AGY_MCP_REGISTRATION_EVENT
          && line.outcome === 'drift'
          && line.url === bridge.url),
        'the repair is recorded under the registration event',
      )
    } finally {
      await bridge.dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('toctou: drift read, write refused', () => toctouRefusedWrite(async root => {
  await registerAgyMcpServer({ url: 'http://127.0.0.1:49999/stale', token: 'stale-token' }, {
    configRoot: root,
    settingsRoot: root,
  })
}, 'drift'))

test('toctou: missing read, write refused', () => toctouRefusedWrite(async root => {
  await writeFile(configPath(root), JSON.stringify({ mcpServers: {} }), 'utf8')
}, 'missing'))

test('mount leaves a foreign dsh entry untouched and records it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agy-mcp-mount-foreign-'))
  try {
    const foreign = { type: 'http', url: 'http://example.test/mcp' }
    await writeFile(configPath(root), JSON.stringify({
      mcpServers: { [AGY_MCP_SERVER_NAME]: foreign },
    }), 'utf8')
    const offset = await diagnosticLineCount()
    const { bridge } = await startBridge(root)
    try {
      assert.equal(bridge.active, true, 'a foreign entry does not take the bridge down')
      assert.deepEqual(bridge.registrationState(), { kind: 'foreign', currentUrl: foreign.url })
      const onDisk = JSON.parse(await readFile(configPath(root), 'utf8'))
      assert.deepEqual(onDisk.mcpServers[AGY_MCP_SERVER_NAME], foreign, 'the user entry is preserved verbatim')
      const appended = await diagnosticsAfter(offset)
      assert.equal(appended.at(-1).event, AGY_MCP_REGISTRATION_EVENT)
      assert.equal(appended.at(-1).outcome, 'foreign-entry')
    } finally {
      await bridge.dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('mount creates a missing dsh entry and records the rewrite', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agy-mcp-mount-missing-'))
  try {
    const offset = await diagnosticLineCount()
    const { bridge } = await startBridge(root)
    try {
      const onDisk = JSON.parse(await readFile(configPath(root), 'utf8'))
      const entry = onDisk.mcpServers[AGY_MCP_SERVER_NAME]
      assert.ok(isOwnedEntry(entry), 'mount wrote an entry this plugin owns')
      assert.equal(entry.url, bridge.url)
      assert.equal(bridge.registrationState().kind, 'consistent')
      const appended = await diagnosticsAfter(offset)
      assert.equal(appended.at(-1).event, AGY_MCP_REGISTRATION_EVENT)
      assert.equal(appended.at(-1).outcome, 'rewritten')
    } finally {
      await bridge.dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('reachable not recorded: a request counts before the bearer gate and no diagnostic is judged', async () => {
  const root = await mkdtemp(join(tmpdir(), 'agy-mcp-reachable-'))
  try {
    const { webServer, bridge } = await startBridge(root)
    try {
      const path = new URL(bridge.url).pathname
      assert.equal(bridge.endpoint.requestStats().count, 0)
      // Counted before loopback/bearer checks: a refused caller is still a caller,
      // so a 401 must not read as "the bridge was never contacted".
      const status = await postRoute(webServer, path, 'wrong-token', '{}')
      assert.equal(status, 401)
      const stats = bridge.endpoint.requestStats()
      assert.equal(stats.count, 1)
      assert.equal(typeof stats.lastAt, 'number')

      const record = bridgeUnreachableRecord({
        toolSchemaCount: 1,
        useToolBridge: true,
        turnSucceeded: true,
        requestDelta: stats.count,
        registeredUrl: bridge.url,
        lastRequestAt: stats.lastAt,
        registrationState: bridge.registrationState(),
        at: 1,
      })
      assert.equal(record, undefined)
    } finally {
      await bridge.dispose()
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('unreachable recorded: schemas advertised with zero requests produce one diagnostic', () => {
  const input = {
    toolSchemaCount: 129,
    useToolBridge: true,
    turnSucceeded: true,
    requestDelta: 0,
    registeredUrl: 'http://127.0.0.1:51303/api/dsh-agy-cli/mcp/abc',
    lastRequestAt: undefined,
    registrationState: { kind: 'consistent' },
    at: 123,
  }
  const record = bridgeUnreachableRecord(input)
  assert.equal(record.event, 'agy.mcp.bridge-unreachable')
  assert.equal(record.event, AGY_MCP_BRIDGE_UNREACHABLE_EVENT)
  assert.equal(record.registeredUrl, 'http://127.0.0.1:51303/api/dsh-agy-cli/mcp/abc')
  assert.deepEqual(record.registrationState, { kind: 'consistent' })
  assert.equal(record.at, 123)

  // A turn that did not succeed may never have run AGY at all: no verdict.
  assert.equal(bridgeUnreachableRecord({ ...input, turnSucceeded: false }), undefined)
  // Text-only turns and turns the bridge never carried are not unreachable.
  assert.equal(bridgeUnreachableRecord({ ...input, toolSchemaCount: 0, requestDelta: 0 }), undefined)
  assert.equal(bridgeUnreachableRecord({ ...input, useToolBridge: false }), undefined)
  // A caller did arrive: the bridge is reachable even if AGY called no tools.
  assert.equal(bridgeUnreachableRecord({ ...input, requestDelta: 2 }), undefined)
  // No counter window (endpoint unavailable) means no verdict.
  assert.equal(bridgeUnreachableRecord({ ...input, requestDelta: undefined }), undefined)
})

/**
 * Drive the write window both toctou cases share: the hook plays the external
 * writer, replacing the entry after the read verdict and before the repair write.
 */
async function toctouRefusedWrite(prepare, expectedKind) {
  const root = await mkdtemp(join(tmpdir(), 'agy-mcp-toctou-'))
  const foreign = { type: 'http', url: 'http://example.test/foreign' }
  let writes = 0
  const { bridge } = await startBridge(root, {
    beforeRegistrationWrite: async () => {
      writes += 1
      await writeFile(configPath(root), JSON.stringify({
        mcpServers: { [AGY_MCP_SERVER_NAME]: foreign },
      }), 'utf8')
    },
  })
  try {
    await prepare(root)
    const verdict = await readAgyMcpRegistration({ url: bridge.url, token: bridge.endpoint.token, configRoot: root })
    assert.equal(verdict.kind, expectedKind, 'the pre-write read verdict is the case under test')
    const offset = await diagnosticLineCount()
    await bridge.ensureRegistered()
    assert.equal(writes, 1, 'the write window is opened exactly once')
    assert.deepEqual(bridge.registrationState(), { kind: 'foreign', currentUrl: undefined })
    const onDisk = JSON.parse(await readFile(configPath(root), 'utf8'))
    assert.deepEqual(onDisk.mcpServers[AGY_MCP_SERVER_NAME], foreign, 'the foreign entry is preserved verbatim')
    const appended = await diagnosticsAfter(offset)
    assert.equal(appended.at(-1).event, AGY_MCP_REGISTRATION_EVENT)
    assert.equal(appended.at(-1).outcome, 'foreign-entry')
    assert.equal(appended.at(-1).url, bridge.url)
  } finally {
    await bridge.dispose()
    await rm(root, { recursive: true, force: true })
  }
}

async function diagnosticLineCount() {
  const text = await readFile(AGY_DIAGNOSTIC_LOG_PATH, 'utf8').catch(() => '')
  return text.trim().length === 0 ? 0 : text.trim().split('\n').length
}

async function diagnosticsAfter(offset) {
  const text = await readFile(AGY_DIAGNOSTIC_LOG_PATH, 'utf8').catch(() => '')
  const lines = text.trim().length === 0 ? [] : text.trim().split('\n').slice(offset)
  return lines.flatMap(line => {
    try {
      return [JSON.parse(line)]
    } catch {
      return []
    }
  })
}
