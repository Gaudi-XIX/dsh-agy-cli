import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { hookGateSandboxDir, prepareHookGateSandboxSync } from '../lib/agy/hook-gate.js'
import { dshHome } from '../lib/dsh-home.js'

const MODULE_URL = new URL('../lib/agy/hook-gate.js', import.meta.url).href
const PRODUCTION_SANDBOX = join(dshHome(), 'agy-cli', 'sandbox-v1')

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

test('guard: the test process never shares the production hook-gate sandbox dir', () => {
  const dir = hookGateSandboxDir()
  assert.notEqual(dir, PRODUCTION_SANDBOX)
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
  assert.notEqual(first, PRODUCTION_SANDBOX)
  assert.notEqual(second, PRODUCTION_SANDBOX)
})

test('guard: a test-context process never creates the production sandbox dir', (t) => {
  const home = freshHome(t)
  const dir = runChild(t, home, 'child-v8', 'prepare')
  assert.notEqual(dir, join(home, 'agy-cli', 'sandbox-v1'))
  assert.equal(existsSync(join(home, 'agy-cli', 'sandbox-v1')), false)
  assert.equal(existsSync(join(dir, '.agents', 'hook', 'tool-gate.mjs')), true)
})

test('guard: production path is byte-identical when NODE_TEST_CONTEXT is absent', (t) => {
  const home = freshHome(t)
  assert.equal(runChild(t, home, null, 'dir'), join(home, 'agy-cli', 'sandbox-v1'))
})

test('guard: an empty NODE_TEST_CONTEXT is treated as production', (t) => {
  const home = freshHome(t)
  assert.equal(runChild(t, home, '', 'dir'), join(home, 'agy-cli', 'sandbox-v1'))
})
