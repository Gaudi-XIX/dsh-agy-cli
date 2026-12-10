import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

// The bug this locks: registration naming no root wrote `settings.json` into the
// MCP-config root, where headless AGY never reads it, and every MCP call was
// then auto-denied.
const CONFIG_ENV = 'DSH_AGY_CONFIG_ROOT'
const SETTINGS_ENV = 'DSH_AGY_SETTINGS_ROOT'
const saved = Object.fromEntries([CONFIG_ENV, SETTINGS_ENV].map(key => [key, process.env[key]]))
const sandbox = mkdtempSync(join(tmpdir(), 'agy-settings-default-'))

function pointEnvAt(configDir, settingsDir) {
  process.env.DSH_AGY_CONFIG_ROOT = configDir
  process.env.DSH_AGY_SETTINGS_ROOT = settingsDir
}

after(() => {
  for (const key of [CONFIG_ENV, SETTINGS_ENV]) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
  rmSync(sandbox, { recursive: true, force: true })
})

test('a registration with no explicit root splits the two files across the default roots', async () => {
  const settingsDir = join(sandbox, 'defaults')
  const configDir = join(settingsDir, 'gemini-root-config')
  mkdirSync(configDir, { recursive: true })
  pointEnvAt(configDir, settingsDir)
  const { registerAgyMcpServer } = await import('../lib/mcp/agy-registration.js')

  await registerAgyMcpServer({ url: 'http://127.0.0.1:9/mcp', token: 'tok' })

  const config = JSON.parse(readFileSync(join(configDir, 'mcp_config.json'), 'utf8'))
  assert.ok(config.mcpServers.dsh, 'the server entry lands in the MCP config root')
  const settings = JSON.parse(readFileSync(join(settingsDir, 'settings.json'), 'utf8'))
  assert.deepEqual(settings.permissions.allow, ['mcp(dsh/*)'])
  assert.equal(existsSync(join(configDir, 'settings.json')), false)
})

test('unregistering clears the allow rule from the default settings root', async () => {
  const settingsDir = join(sandbox, 'cleanup')
  const configDir = join(settingsDir, 'gemini-root-config')
  mkdirSync(configDir, { recursive: true })
  pointEnvAt(configDir, settingsDir)
  const { registerAgyMcpServer, unregisterAgyMcpServer } = await import('../lib/mcp/agy-registration.js')

  await registerAgyMcpServer({ url: 'http://127.0.0.1:9/mcp', token: 'tok' })
  const removed = await unregisterAgyMcpServer()

  assert.equal(removed, true)
  const settingsPath = join(settingsDir, 'settings.json')
  const settings = existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, 'utf8')) : {}
  assert.equal(settings.permissions, undefined)
})

test('the default roots are the AGY config and CLI data directories', async () => {
  delete process.env[CONFIG_ENV]
  delete process.env[SETTINGS_ENV]
  const { agyConfigRoot, agySettingsRoot } = await import('../lib/mcp/agy-registration.js')

  assert.equal(agyConfigRoot(), join(homedir(), '.gemini', 'config'))
  assert.equal(agySettingsRoot(), join(homedir(), '.gemini', 'antigravity-cli'))
})
