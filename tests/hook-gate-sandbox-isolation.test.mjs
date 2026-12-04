import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { hookGateSandboxDir, prepareHookGateSandboxSync } from '../lib/agy/hook-gate.js'

const MODULE_URL = new URL('../lib/agy/hook-gate.js', import.meta.url).href
const DSH_HOME_URL = new URL('../lib/dsh-home.js', import.meta.url).href

// The production sandbox dir is a pure function of DSH_HOME, so every case
// derives it from its own disposable home. Calling dshHome() at import time
// would make this whole file depend on a data root it does not need.
function productionSandbox(home) {
  return join(home, 'agy-cli', 'sandbox-v1')
}

function freshHome(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-hook-gate-guard-home-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function runChild(t, home, nodeTestContext, mode) {
  const script = mode === 'prepare'
    ? `import { prepareHookGateSandboxSync } from '${MODULE_URL}'; console.log(JSON.stringify({ dir: prepareHookGateSandboxSync().sandboxDir }))`
    : `import { hookGateSandboxDir } from '${MODULE_URL}'; console.log(JSON.stringify({ dir: hookGateSandboxDir() }))`
  const env = { ...process.env, DSH_HOME: home }
  if (nodeTestContext === null) delete env.NODE_TEST_CONTEXT
  else env.NODE_TEST_CONTEXT = nodeTestContext
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env })
  assert.equal(res.status, 0, 'child process failed: ' + String(res.stderr))
  return JSON.parse(String(res.stdout).trim()).dir
}

test('guard: the test process never shares the production hook-gate sandbox dir', (t) => {
  const dir = hookGateSandboxDir()
  assert.notEqual(dir, productionSandbox(freshHome(t)))
  assert.equal(dir.startsWith(tmpdir()), true)
})

test('guard: one test process resolves one stable sandbox dir', () => {
  assert.equal(hookGateSandboxDir(), hookGateSandboxDir())
})

test('guard: two test-context processes get two different sandbox dirs', (t) => {
  const home = freshHome(t)
  const first = runChild(t, home, 'child-v8', 'dir')
  const second = runChild(t, home, 'child-v8', 'dir')
  assert.notEqual(first, second)
  assert.notEqual(first, productionSandbox(home))
  assert.notEqual(second, productionSandbox(home))
})

test('guard: a test-context process never creates the production sandbox dir', (t) => {
  const home = freshHome(t)
  const dir = runChild(t, home, 'child-v8', 'prepare')
  assert.notEqual(dir, productionSandbox(home))
  assert.equal(existsSync(productionSandbox(home)), false)
  assert.equal(existsSync(join(dir, '.agents', 'hook', 'tool-gate.mjs')), true)
})

test('guard: production path is byte-identical when NODE_TEST_CONTEXT is absent', (t) => {
  const home = freshHome(t)
  assert.equal(runChild(t, home, null, 'dir'), productionSandbox(home))
})

test('guard: an empty NODE_TEST_CONTEXT is treated as production', (t) => {
  const home = freshHome(t)
  assert.equal(runChild(t, home, '', 'dir'), productionSandbox(home))
})

test('guard: a child without DSH_HOME fails fast instead of resolving ~/.dsh', () => {
  const script = 'import { dshHome } from ' + JSON.stringify(DSH_HOME_URL) + '; '
    + 'try { console.log(JSON.stringify({ value: dshHome() })) } '
    + 'catch (error) { console.log(JSON.stringify({ code: error.code, message: error.message })) }'
  const env = { ...process.env }
  delete env.DSH_HOME
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env })
  assert.equal(res.status, 0, 'child process failed: ' + String(res.stderr))
  const payload = JSON.parse(String(res.stdout).trim())
  assert.equal(payload.code, 'DSH_HOME_UNRESOLVED')
  assert.match(payload.message, /DSH_HOME/)
})
