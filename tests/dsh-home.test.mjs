import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'

const MODULE_URL = new URL('../lib/dsh-home.js', import.meta.url).href

function runChild(script, home) {
  const env = { ...process.env }
  if (home === null) delete env.DSH_HOME
  else env.DSH_HOME = home
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env })
  assert.equal(res.status, 0, 'child process failed: ' + String(res.stderr))
  return JSON.parse(String(res.stdout).trim())
}

const DSH_HOME_SCRIPT = 'import { dshHome } from ' + JSON.stringify(MODULE_URL) + '; '
  + 'try { console.log(JSON.stringify({ value: dshHome() })) } '
  + 'catch (error) { console.log(JSON.stringify({ code: error.code, name: error.name, message: error.message })) }'

const ENV_SCRIPT = 'import { resolveDshHomeEnv } from ' + JSON.stringify(MODULE_URL) + '; '
  + 'console.log(JSON.stringify({ value: resolveDshHomeEnv() ?? null }))'

test('dshHome() throws DSH_HOME_UNRESOLVED with repair guidance when DSH_HOME is absent', () => {
  const result = runChild(DSH_HOME_SCRIPT, null)
  assert.equal(result.code, 'DSH_HOME_UNRESOLVED')
  assert.equal(result.name, 'DshHomeUnresolvedError')
  assert.match(result.message, /DSH_HOME/)
  assert.match(result.message, /doctor/)
  assert.equal(result.value, undefined)
})

test('dshHome() throws DSH_HOME_UNRESOLVED when DSH_HOME is only whitespace', () => {
  const result = runChild(DSH_HOME_SCRIPT, '   ')
  assert.equal(result.code, 'DSH_HOME_UNRESOLVED')
  assert.match(result.message, /DSH_HOME/)
})

test('dshHome() returns the configured value verbatim', () => {
  const home = 'C:' + String.raw`\some\dsh\data`
  assert.deepEqual(runChild(DSH_HOME_SCRIPT, home), { value: home })
})

test('resolveDshHomeEnv() normalizes blank values without throwing', () => {
  assert.deepEqual(runChild(ENV_SCRIPT, null), { value: null })
  assert.deepEqual(runChild(ENV_SCRIPT, '   '), { value: null })
  assert.deepEqual(runChild(ENV_SCRIPT, '/tmp/dsh'), { value: '/tmp/dsh' })
})
