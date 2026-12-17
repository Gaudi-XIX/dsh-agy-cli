import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

// The bug this locks: legacy registration naming no root wrote `settings.json`
// into the MCP-config root, where headless AGY never reads it, and every MCP call
// was then auto-denied. The cleanup that replaces it must read the same two
// roots the writer used: the rule lives one level away from the config, and only
// the real settings root counts.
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

function seedLegacy(configDir, settingsDir, extraSettings = {}) {
  mkdirSync(configDir, { recursive: true })
  mkdirSync(settingsDir, { recursive: true })
  writeFileSync(join(configDir, 'mcp_config.json'), JSON.stringify({
    mcpServers: {
      dsh: {
        type: 'http',
        url: 'http://127.0.0.1:9/api/dsh-agy-cli/mcp/legacy',
        headers: { authorization: 'Bearer tok', 'x-dsh-owner': 'dsh-agy-cli' },
      },
    },
  }), 'utf8')
  writeFileSync(join(settingsDir, 'settings.json'), JSON.stringify({
    theme: 'dark',
    permissions: { allow: ['mcp(dsh/*)', 'read_file'] },
    ...extraSettings,
  }), 'utf8')
}

test('a cleanup with no explicit root reads the config root and the settings root separately', async () => {
  const settingsDir = join(sandbox, 'defaults')
  const configDir = join(settingsDir, 'gemini-root-config')
  seedLegacy(configDir, settingsDir)
  // A decoy rule beside the MCP config: the old broken placement. A cleanup that
  // looked there would leave the rule that actually gates headless calls.
  writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ permissions: { allow: ['mcp(dsh/*)'] } }), 'utf8')
  pointEnvAt(configDir, settingsDir)
  const { cleanupLegacyAgyRegistration } = await import('../lib/mcp/agy-legacy-cleanup.js')

  const result = await cleanupLegacyAgyRegistration()

  assert.deepEqual(result.removedServers, ['dsh'])
  assert.deepEqual(result.removedRules, ['mcp(dsh/*)'])
  assert.equal(existsSync(join(configDir, 'mcp_config.json')), true)
  assert.equal(JSON.parse(readFileSync(join(configDir, 'mcp_config.json'), 'utf8')).mcpServers.dsh, undefined)
  const settings = JSON.parse(readFileSync(join(settingsDir, 'settings.json'), 'utf8'))
  assert.deepEqual(settings.permissions.allow, ['read_file'], 'the server wildcard is gone, the user rule stays')
  assert.equal(settings.theme, 'dark', 'unrelated settings survive')
  assert.deepEqual(
    JSON.parse(readFileSync(join(configDir, 'settings.json'), 'utf8')).permissions.allow,
    ['mcp(dsh/*)'],
    'the file beside the MCP config is not the settings root and is left alone',
  )
})

test('a cleanup that removes the last allow rule drops the empty permissions block', async () => {
  const settingsDir = join(sandbox, 'cleanup')
  const configDir = join(settingsDir, 'gemini-root-config')
  seedLegacy(configDir, settingsDir)
  const settingsPath = join(settingsDir, 'settings.json')
  writeFileSync(settingsPath, JSON.stringify({ theme: 'dark', permissions: { allow: ['mcp(dsh/*)'] } }), 'utf8')
  pointEnvAt(configDir, settingsDir)
  const { cleanupLegacyAgyRegistration } = await import('../lib/mcp/agy-legacy-cleanup.js')

  const result = await cleanupLegacyAgyRegistration()

  assert.deepEqual(result.removedRules, ['mcp(dsh/*)'])
  const settings = JSON.parse(readFileSync(settingsPath, 'utf8'))
  assert.equal(settings.permissions, undefined)
  assert.equal(settings.theme, 'dark')
})

test('the default roots are the AGY config and CLI data directories', async () => {
  delete process.env[CONFIG_ENV]
  delete process.env[SETTINGS_ENV]
  const { agyConfigRoot, agySettingsRoot } = await import('../lib/mcp/agy-registration.js')

  assert.equal(agyConfigRoot(), join(homedir(), '.gemini', 'config'))
  assert.equal(agySettingsRoot(), join(homedir(), '.gemini', 'antigravity-cli'))
})
