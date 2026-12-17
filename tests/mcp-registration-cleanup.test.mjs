/**
 * The legacy MCP registration cleanup.
 *
 * Earlier versions of this plugin registered themselves as an AGY MCP server in
 * `mcp_config.json` and granted themselves a wildcard rule in AGY's
 * `settings.json`. AGY reads both files at startup whether or not the ACP
 * transport is used, so a stale entry keeps a second server namespace alive
 * (probe3 measured `dsh` next to `dsh_e29bbd06`). The ACP transport carries the
 * descriptor in-band instead, and this cleanup is the only remaining writer of
 * those files: it removes exactly what the plugin owns, after backing both
 * files up, and does nothing at all when it finds nothing of its own.
 */
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { cleanupLegacyAgyRegistration } from '../lib/mcp/agy-legacy-cleanup.js'
import { AGY_MCP_SERVER_NAME, AGY_OWNER_TAG, isOwnedEntry } from '../lib/mcp/agy-registration.js'

const ownedEntry = {
  type: 'http',
  url: 'http://127.0.0.1:44444/api/dsh-agy-cli/mcp/legacy',
  headers: { 'x-dsh-owner': AGY_OWNER_TAG, authorization: 'Bearer legacy-token' },
}
const foreignDsh = { type: 'http', url: 'http://example.test/user-managed' }
const userServer = { type: 'stdio', command: 'npx' }
const ownedRule = `mcp(${AGY_MCP_SERVER_NAME}/*)`
const userRule = 'read_file(*)'

async function sandbox() {
  return mkdtemp(join(tmpdir(), 'agy-mcp-cleanup-'))
}

async function seed(root, { config, settings }) {
  if (config !== undefined) await writeFile(join(root, 'mcp_config.json'), config, 'utf8')
  if (settings !== undefined) await writeFile(join(root, 'settings.json'), settings, 'utf8')
}

const readText = (root, name) => readFile(join(root, name), 'utf8').catch(() => undefined)
const backupDirectories = root => readdir(root).then(names => names.filter(name => name.startsWith('.dsh-agy-cli.bak-')))

test('a foreign server named dsh and a user rule are left untouched, with no backup', async () => {
  const root = await sandbox()
  try {
    const config = JSON.stringify({
      mcpServers: { [AGY_MCP_SERVER_NAME]: foreignDsh, someoneElse: userServer },
    })
    const settings = JSON.stringify({ permissions: { allow: [userRule] } })
    await seed(root, { config, settings })

    const result = await cleanupLegacyAgyRegistration({ configRoot: root, settingsRoot: root })

    assert.deepEqual(result.removedServers, [])
    assert.deepEqual(result.removedRules, [])
    assert.equal(result.backupDirectory, undefined, 'nothing owned means no backup')
    assert.deepEqual(await backupDirectories(root), [])
    assert.equal(await readText(root, 'mcp_config.json'), config, 'config is byte-for-byte unchanged')
    assert.equal(await readText(root, 'settings.json'), settings, 'settings are byte-for-byte unchanged')
    assert.deepEqual(result.notes, [`foreign:${AGY_MCP_SERVER_NAME}`])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an owned entry and rule are backed up first, then removed, and nothing else changes', async () => {
  const root = await sandbox()
  try {
    const config = JSON.stringify({
      mcpServers: { [AGY_MCP_SERVER_NAME]: ownedEntry, someoneElse: userServer },
    })
    const settings = JSON.stringify({
      permissions: { allow: [userRule, ownedRule] },
      theme: 'dark',
    })
    await seed(root, { config, settings })
    const logged = []

    const result = await cleanupLegacyAgyRegistration({
      configRoot: root,
      settingsRoot: root,
      logger: message => logged.push(message),
      now: () => new Date(2026, 11, 17, 10, 30, 0),
    })

    assert.ok(isOwnedEntry(ownedEntry), 'the fixture carries the ownership marker')
    assert.deepEqual(result.removedServers, [AGY_MCP_SERVER_NAME])
    assert.deepEqual(result.removedRules, [ownedRule])
    assert.equal(result.backupDirectory, join(root, '.dsh-agy-cli.bak-20261217-103000'))

    // Both files were copied before anything was removed.
    const configBackup = join(result.backupDirectory, 'mcp_config.json')
    const settingsBackup = join(result.backupDirectory, 'settings.json')
    assert.deepEqual([...result.backupFiles].sort(), [configBackup, settingsBackup].sort())
    assert.equal(await readFile(configBackup, 'utf8'), config, 'backup holds the pre-cleanup config')
    assert.equal(await readFile(settingsBackup, 'utf8'), settings, 'backup holds the pre-cleanup settings')
    assert.ok(
      logged.some(message => message.includes(configBackup)),
      'the backup path is printed for the user',
    )

    const after = JSON.parse(await readText(root, 'mcp_config.json'))
    assert.equal(after.mcpServers[AGY_MCP_SERVER_NAME], undefined, 'the owned entry is gone')
    assert.deepEqual(after.mcpServers.someoneElse, userServer, 'a foreign server survives verbatim')

    const afterSettings = JSON.parse(await readText(root, 'settings.json'))
    assert.deepEqual(afterSettings.permissions.allow, [userRule], 'only the owned rule is removed')
    assert.equal(afterSettings.theme, 'dark', 'unrelated settings keys survive')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a second run finds nothing owned: no write, no second backup', async () => {
  const root = await sandbox()
  try {
    await seed(root, {
      config: JSON.stringify({ mcpServers: { [AGY_MCP_SERVER_NAME]: ownedEntry } }),
      settings: JSON.stringify({ permissions: { allow: [ownedRule] } }),
    })
    const first = await cleanupLegacyAgyRegistration({
      configRoot: root,
      settingsRoot: root,
      now: () => new Date(2026, 11, 17, 10, 30, 0),
    })
    assert.equal(first.removedServers.length, 1)
    const configAfterFirst = await readText(root, 'mcp_config.json')
    const settingsAfterFirst = await readText(root, 'settings.json')
    assert.deepEqual(await backupDirectories(root), [first.backupDirectory.split(/[\\/]/).at(-1)])

    const second = await cleanupLegacyAgyRegistration({
      configRoot: root,
      settingsRoot: root,
      now: () => new Date(2026, 11, 17, 11, 0, 0),
    })

    assert.deepEqual(second.removedServers, [], 'nothing is owned any more')
    assert.deepEqual(second.removedRules, [])
    assert.equal(second.backupDirectory, undefined, 'the second run makes no backup')
    assert.equal(await readText(root, 'mcp_config.json'), configAfterFirst, 'the config is not rewritten')
    assert.equal(await readText(root, 'settings.json'), settingsAfterFirst, 'the settings are not rewritten')
    assert.equal((await backupDirectories(root)).length, 1, 'exactly one backup directory exists')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an unreadable config is backed up and left alone; its own rule still goes', async () => {
  const root = await sandbox()
  try {
    const broken = '{"mcpServers": {'
    await seed(root, {
      config: broken,
      settings: JSON.stringify({ permissions: { allow: [ownedRule] } }),
    })

    const result = await cleanupLegacyAgyRegistration({ configRoot: root, settingsRoot: root })

    assert.deepEqual(result.notes, [`unreadable:${join(root, 'mcp_config.json')}`])
    assert.equal(await readText(root, 'mcp_config.json'), broken, 'an unparseable user file is never rewritten')
    const settings = JSON.parse(await readText(root, 'settings.json'))
    assert.equal(settings.permissions, undefined, 'the owned rule is gone and the empty block with it')
    assert.ok(result.backupDirectory !== undefined, 'the unreadable file is still preserved in the backup')
    assert.equal(
      await readFile(join(result.backupDirectory, 'mcp_config.json'), 'utf8'),
      broken,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the bridge start cleans the legacy registration and writes no entry of its own', async () => {
  const root = await sandbox()
  try {
    await seed(root, {
      config: JSON.stringify({ mcpServers: { [AGY_MCP_SERVER_NAME]: ownedEntry } }),
      settings: JSON.stringify({ permissions: { allow: [ownedRule] } }),
    })

    const { startDshMcpBridge } = await import('../lib/mcp/bridge.js')
    const routes = new Map()
    const bridge = await startDshMcpBridge({
      webServer: { port: 43117, host: '127.0.0.1', register: route => {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      } },
      tools: {
        schemas: () => [{ name: 'read', description: 'r', parameters: { type: 'object' } }],
        execute: async exec => ({ results: [{ callId: exec.calls[0].id, result: { isError: false, value: 'ok', content: [{ type: 'text', text: 'ok' }] } }] }),
      },
      serverVersion: '1.0.0',
      agyConfigRoot: root,
      agySettingsRoot: root,
    })
    try {
      assert.equal(bridge.active, true)
      const config = JSON.parse(await readText(root, 'mcp_config.json'))
      assert.equal(config.mcpServers[AGY_MCP_SERVER_NAME], undefined, 'no disk registration is written')
      const settings = JSON.parse(await readText(root, 'settings.json'))
      assert.equal(settings.permissions, undefined, 'no wildcard rule is written')
      assert.equal((await backupDirectories(root)).length, 1, 'the legacy entry was backed up before removal')
    } finally {
      await bridge.dispose()
    }
    assert.equal(routes.size, 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
