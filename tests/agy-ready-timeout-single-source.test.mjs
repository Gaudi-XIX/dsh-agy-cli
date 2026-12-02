import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { DEFAULT_READY_TIMEOUT_MS } from '../lib/agy/persistent-transport.js'

// Readiness budget guard: src declares the production default exactly once and every transport
// test pins readyTimeoutMs to it; the asserts pin that invariant, not today's readings.
const repoRoot = fileURLToPath(new URL('../', import.meta.url))
const singleSource = 'src/agy/persistent-transport.ts'
const reuseFile = 'src/agy/experimental-transport.ts'
const guardFile = 'tests/agy-ready-timeout-single-source.test.mjs'
const assignment = /DEFAULT_READY_TIMEOUT_MS\s*=\s*[0-9][0-9_]*/
const namedImport = /import\s*\{\s*DEFAULT_READY_TIMEOUT_MS\s*\}\s*from\s*'\.\/persistent-transport\.js'/
const pins = /(?<![\w$])readyTimeoutMs\s*:\s*([^,\n]+),/g
const read = (relative) => readFile(join(repoRoot, relative), 'utf8')

async function collectTsFiles(dir) {
  const out = []
  for (const entry of await readdir(join(repoRoot, dir), { withFileTypes: true })) {
    const relative = dir + '/' + entry.name
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== 'lib') out.push(...(await collectTsFiles(relative)))
    } else if (entry.name.endsWith('.ts')) out.push(relative)
  }
  return out
}
function pinMilliseconds(expression, fallback) {
  const trimmed = expression.trim()
  const scaled = /^DEFAULT_READY_TIMEOUT_MS(?:\s*\*\s*([0-9][0-9_]*))?$/.exec(trimmed)
  if (scaled) return Number((scaled[1] ?? '1').replace(/_/g, '')) * fallback
  return /^[0-9][0-9_]*$/.test(trimmed) ? Number(trimmed.replace(/_/g, '')) : null
}

test('the production default is assigned literally exactly once, in its single source', async () => {
  const hits = []
  for (const file of (await collectTsFiles('src')).sort()) {
    (await read(file)).split('\n').forEach((line, index) => {
      if (assignment.test(line)) hits.push(file + ':' + (index + 1))
    })
  }
  assert.equal(hits.length, 1, 'expected one literal assignment, saw: ' + hits.join(', '))
  assert.ok(hits[0].startsWith(singleSource + ':'), 'literal assignment left ' + singleSource + ': ' + hits[0])
})

test('the experimental transport reuses the single source instead of redeclaring it', async () => {
  const source = await read(reuseFile)
  assert.doesNotMatch(source, assignment, 'a local literal redeclaration came back')
  assert.match(source, namedImport, 'the named import from ./persistent-transport.js is gone')
  assert.equal(source.split('DEFAULT_READY_TIMEOUT_MS').length - 1, 2, 'expected the import binding plus one reference')
})

test('the runtime import equals the value parsed out of the single source', async () => {
  const match = /DEFAULT_READY_TIMEOUT_MS\s*=\s*([0-9][0-9_]*)/.exec(await read(singleSource))
  assert.ok(match, 'no literal assignment found in ' + singleSource)
  const fromSource = Number(match[1].replace(/_/g, ''))
  assert.ok(fromSource > 0 && Number.isInteger(fromSource), 'the source value must be a positive integer')
  assert.equal(DEFAULT_READY_TIMEOUT_MS, fromSource, 'runtime diverged from source; lib/ is stale, run npm run build')
})

test('every top-level test pins a readiness budget of at least the production default', async () => {
  const entries = await readdir(join(repoRoot, 'tests'), { withFileTypes: true })
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.test.mjs'))
    .map((entry) => 'tests/' + entry.name)
    .filter((file) => file !== guardFile)
  let observed = 0
  for (const file of files) {
    (await read(file)).split('\n').forEach((line, index) => {
      for (const match of line.matchAll(pins)) {
        observed += 1
        const where = file + ':' + (index + 1)
        const value = pinMilliseconds(match[1], DEFAULT_READY_TIMEOUT_MS)
        assert.notEqual(value, null, where + ' is neither the source nor a literal: ' + match[1].trim())
        assert.ok(value >= DEFAULT_READY_TIMEOUT_MS, where + ' pins ' + value + ' below the default ' + DEFAULT_READY_TIMEOUT_MS)
      }
    })
  }
  assert.ok(observed >= 3, 'expected at least 3 observation points, saw ' + observed)
  assert.doesNotMatch(await read(guardFile), /^\s*readyTimeoutMs:\s*[0-9]/m, 'the guard itself must not pin a number')
})
