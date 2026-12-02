import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { agyConfigRoot, startDshMcpBridge } from '../lib/mcp/bridge.js'

test('DSH bridge registers with current AGY path, schema, and settings root', async () => {
  const previousConfig = process.env.DSH_AGY_CONFIG_ROOT
  const previousSettings = process.env.DSH_AGY_SETTINGS_ROOT
  const temporary = await mkdtemp(join(tmpdir(), 'dsh-agy-registration-'))
  try {
    delete process.env.DSH_AGY_CONFIG_ROOT
    assert.equal(agyConfigRoot(), join(homedir(), '.gemini', 'config'))

    process.env.DSH_AGY_CONFIG_ROOT = join(temporary, 'config')
    process.env.DSH_AGY_SETTINGS_ROOT = join(temporary, 'settings')
    const bridge = await startDshMcpBridge({
      webServer: { host: '127.0.0.1', port: 3080, register: () => () => {} },
      tools: {
        schemas: () => [{ name: 'bash', description: 'probe', parameters: { type: 'object' } }],
        execute: async () => ({ content: [] }),
      },
    })
    try {
      assert.equal(bridge.active, true, bridge.inactiveReason)
      const config = JSON.parse(await readFile(join(process.env.DSH_AGY_CONFIG_ROOT, 'mcp_config.json'), 'utf8'))
      assert.equal(config.mcpServers.dsh.serverUrl, bridge.url)
      assert.equal(config.mcpServers.dsh.disabled, false)
      const settings = JSON.parse(await readFile(join(process.env.DSH_AGY_SETTINGS_ROOT, 'settings.json'), 'utf8'))
      assert.ok(settings.permissions.allow.includes('mcp(dsh/*)'))
    } finally {
      await bridge.dispose()
    }
  } finally {
    if (previousConfig === undefined) delete process.env.DSH_AGY_CONFIG_ROOT
    else process.env.DSH_AGY_CONFIG_ROOT = previousConfig
    if (previousSettings === undefined) delete process.env.DSH_AGY_SETTINGS_ROOT
    else process.env.DSH_AGY_SETTINGS_ROOT = previousSettings
    await rm(temporary, { recursive: true, force: true })
  }
})
