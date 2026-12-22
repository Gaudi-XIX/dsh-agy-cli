// Zero-MCP probe home: `agy models` and the keepalive wake-up must run against
// an isolated HOME with empty MCP/hooks config while the real
// `.gemini/antigravity-cli` credentials stay linked, so a probe never forks the
// user's entire MCP server set. Ported from amlyczz/dsh-agy-link v0.6.194
// commit 73435137440139a8ad34fc65248f12bfdc546992 src/runtime/agy/probe-home.ts.
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  hasConfiguredMcpOrHooks,
  prepareZeroMcpProbeEnv,
  resolveProbeSourceHome,
} from '../lib/agy/probe-home.js'
import { AgyModelDiscovery } from '../lib/agy/models.js'
import { startAgyKeepaliveRun } from '../lib/agy/keepalive.js'

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), `probe-home-${prefix}-`))
}

// A source home with a real `.gemini/antigravity-cli` credential dir and the
// given MCP/hooks config contents (undefined = leave the file absent).
function makeSourceHome({ mcp, hooks } = {}) {
  const sourceHome = tempDir('src')
  const cliDir = join(sourceHome, '.gemini', 'antigravity-cli')
  mkdirSync(cliDir, { recursive: true })
  writeFileSync(join(cliDir, 'credentials.json'), '{"token":"real"}\n', 'utf8')
  const cfgDir = join(sourceHome, '.gemini', 'config')
  mkdirSync(cfgDir, { recursive: true })
  if (mcp !== undefined) writeFileSync(join(cfgDir, 'mcp_config.json'), mcp, 'utf8')
  if (hooks !== undefined) writeFileSync(join(cfgDir, 'hooks.json'), hooks, 'utf8')
  return sourceHome
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'))
}

// prepareZeroMcpProbeEnv() resolves the probe root through dshHome(), which is
// the authority on process.env.DSH_HOME; run a callback with HOME/USERPROFILE/
// DSH_HOME redirected, then restore every touched key.
function withEnv(overrides, fn) {
  const keys = ['HOME', 'USERPROFILE', 'DSH_HOME']
  const saved = new Map(keys.map(key => [key, process.env[key]]))
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return fn()
  } finally {
    for (const key of keys) {
      const value = saved.get(key)
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

test('resolveProbeSourceHome prefers HOME, then USERPROFILE, then homedir', () => {
  assert.equal(resolveProbeSourceHome({ HOME: '  /a  ', USERPROFILE: '/b' }), '/a')
  assert.equal(resolveProbeSourceHome({ USERPROFILE: '/b' }), '/b')
})

test('no-op when the source home configures no MCP server and no hooks', () => {
  const sourceHome = makeSourceHome()
  const env = { HOME: sourceHome, USERPROFILE: sourceHome, DSH_HOME: tempDir('dsh') }
  assert.equal(hasConfiguredMcpOrHooks(sourceHome), false)
  assert.equal(prepareZeroMcpProbeEnv(env), env, 'must return the caller env unchanged')
})

test('no-op when mcpServers is an empty object and hooks are absent', () => {
  const sourceHome = makeSourceHome({ mcp: '{"mcpServers":{}}\n' })
  const env = { HOME: sourceHome, USERPROFILE: sourceHome, DSH_HOME: tempDir('dsh') }
  assert.equal(hasConfiguredMcpOrHooks(sourceHome), false)
  assert.equal(prepareZeroMcpProbeEnv(env), env)
})

test('isolates HOME, writes empty MCP/hooks config and links credentials when MCP is configured', () => {
  const sourceHome = makeSourceHome({
    mcp: '{"mcpServers":{"fs":{"command":"npx"}}}\n',
  })
  const dsh = tempDir('dsh')
  const env = { HOME: sourceHome, USERPROFILE: sourceHome, DSH_HOME: dsh }
  const out = prepareZeroMcpProbeEnv(env)

  assert.notEqual(out, env, 'a configured home must produce a fresh env')
  const probeDir = join(dsh, 'agy-cli', 'probe-home')
  const probeGemini = join(probeDir, '.gemini')
  assert.equal(out.HOME, probeDir)
  assert.equal(out.GEMINI_CLI_HOME, probeGemini)
  assert.equal(out.ANTIGRAVITY_GEMINI_DIR, probeGemini)
  assert.equal(out.ANTIGRAVITY_APP_DATA_DIR, join(sourceHome, '.gemini', 'antigravity-cli'))
  if (process.platform === 'win32') assert.equal(out.USERPROFILE, probeDir)

  assert.deepEqual(readJson(join(probeGemini, 'config', 'mcp_config.json')), { mcpServers: {} })
  assert.deepEqual(readJson(join(probeGemini, 'config', 'hooks.json')), {})
  // The credential dir is linked, not copied: its contents are the real ones.
  assert.equal(
    readFileSync(join(probeGemini, 'antigravity-cli', 'credentials.json'), 'utf8'),
    '{"token":"real"}\n',
  )
})

test('treats a hooks-only home as configured and isolates it too', () => {
  const sourceHome = makeSourceHome({ hooks: '{"PreToolUse":[]}\n' })
  const dsh = tempDir('dsh')
  const env = { HOME: sourceHome, USERPROFILE: sourceHome, DSH_HOME: dsh }
  assert.equal(hasConfiguredMcpOrHooks(sourceHome), true)
  const out = prepareZeroMcpProbeEnv(env)
  assert.equal(out.HOME, join(dsh, 'agy-cli', 'probe-home'))
  assert.deepEqual(readJson(join(out.HOME, '.gemini', 'config', 'hooks.json')), {})
})

test('falls back to the original env when DSH_HOME is unresolved', () => {
  const sourceHome = makeSourceHome({ mcp: '{"mcpServers":{"fs":{}}}\n' })
  withEnv({ HOME: sourceHome, USERPROFILE: sourceHome, DSH_HOME: undefined }, () => {
    const env = { HOME: sourceHome, USERPROFILE: sourceHome }
    assert.equal(prepareZeroMcpProbeEnv(env), env, 'a failed probe home must not throw or mutate')
  })
})

test('falls back to the original env when the credential link cannot be created', () => {
  const sourceHome = makeSourceHome({ mcp: '{"mcpServers":{"fs":{}}}\n' })
  const dsh = tempDir('dsh')
  // Pre-occupy the link path with a real directory so ensureLink refuses.
  mkdirSync(join(dsh, 'agy-cli', 'probe-home', '.gemini', 'antigravity-cli'), { recursive: true })
  const env = { HOME: sourceHome, USERPROFILE: sourceHome, DSH_HOME: dsh }
  assert.equal(prepareZeroMcpProbeEnv(env), env)
})

test('agy models probe carries the zero-MCP probe env', async () => {
  const sourceHome = makeSourceHome({ mcp: '{"mcpServers":{"fs":{"command":"npx"}}}\n' })
  const dsh = tempDir('dsh')
  await withEnvAsync({ HOME: sourceHome, USERPROFILE: sourceHome, DSH_HOME: dsh }, async () => {
    let seenRequest
    const discovery = new AgyModelDiscovery({
      runCommand: async request => {
        seenRequest = request
        return {
          exitCode: 0,
          signal: null,
          termination: 'completed',
          stdoutLines: ['gemini-live\tGemini Live'],
          stderr: '',
          durationMs: 1,
        }
      },
    })
    await discovery.discover([])
    const probeDir = join(dsh, 'agy-cli', 'probe-home')
    assert.ok(seenRequest, 'the discovery command must have run')
    assert.ok(seenRequest.env, 'agy models must pass an env')
    assert.equal(seenRequest.env.HOME, probeDir)
    assert.equal(seenRequest.env.GEMINI_CLI_HOME, join(probeDir, '.gemini'))
  })
})

test('keepalive wake-up carries the zero-MCP probe env', async () => {
  const sourceHome = makeSourceHome({ mcp: '{"mcpServers":{"fs":{"command":"npx"}}}\n' })
  const dsh = tempDir('dsh')
  await withEnvAsync({ HOME: sourceHome, USERPROFILE: sourceHome, DSH_HOME: dsh }, async () => {
    let seenRequest
    await startAgyKeepaliveRun({
      executable: 'C:/fake/agy.exe',
      run: async request => {
        seenRequest = request
        return { exitCode: 0 }
      },
    })
    const probeDir = join(dsh, 'agy-cli', 'probe-home')
    assert.ok(seenRequest, 'the keepalive run must have started')
    assert.ok(seenRequest.env, 'keepalive must pass an env')
    assert.equal(seenRequest.env.HOME, probeDir)
    assert.equal(seenRequest.env.ANTIGRAVITY_APP_DATA_DIR, join(sourceHome, '.gemini', 'antigravity-cli'))
  })
})

async function withEnvAsync(overrides, fn) {
  const keys = ['HOME', 'USERPROFILE', 'DSH_HOME']
  const saved = new Map(keys.map(key => [key, process.env[key]]))
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return await fn()
  } finally {
    for (const key of keys) {
      const value = saved.get(key)
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}
