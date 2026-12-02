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
const assignment = /DEFAULT_READY_TIMEOUT_MS\s*=\s*[0-9][0-9_]*/g
const namedImport = /import\s*\{\s*DEFAULT_READY_TIMEOUT_MS\s*\}\s*from\s*'\.\/persistent-transport\.js'/
const pins = /(?<![\w$])readyTimeoutMs\s*:\s*([^,\n}]+)/g
// A slash opening a regex literal follows one of these; after a value it is a division.
const regexCanFollow = new Set(['', '=', '(', '[', '{', ',', ';', ':', '!', '&', '|', '?', '+', '-', '*', '%', '<', '>', '~', '^'])
const read = (relative) => readFile(join(repoRoot, relative), 'utf8')

// Blanks comments, and by default the insides of string, template and regex literals too, so a
// mention that lives in text cannot drift a scan. Each masked character becomes one space, so every
// offset and line number survives the pass; pass false to keep literal contents for the import scan.
function stripComments(source, blankLiterals = true) {
  const masked = source.split('')
  const blank = (from, to) => {
    for (let position = from; position < to; position += 1) {
      if (masked[position] !== '\n') masked[position] = ' '
    }
  }
  let previous = ''
  let index = 0
  while (index < source.length) {
    const character = source[index]
    if (character === '/' && source[index + 1] === '/') {
      const end = source.indexOf('\n', index)
      const stop = end === -1 ? source.length : end
      blank(index, stop)
      index = stop
      continue
    }
    if (character === '/' && source[index + 1] === '*') {
      const end = source.indexOf('*/', index + 2)
      const stop = end === -1 ? source.length : end + 2
      blank(index, stop)
      index = stop
      continue
    }
    if (character === "'" || character === '"' || character === '`') {
      let cursor = index + 1
      while (cursor < source.length) {
        if (source[cursor] === '\\') cursor += 2
        else if (source[cursor] === character) break
        else cursor += 1
      }
      const stop = Math.min(cursor + 1, source.length)
      if (blankLiterals) blank(index + 1, stop - 1)
      previous = character
      index = stop
      continue
    }
    if (character === '/' && regexCanFollow.has(previous)) {
      let cursor = index + 1
      let inClass = false
      while (cursor < source.length) {
        const inner = source[cursor]
        if (inner === '\\') cursor += 2
        else if (inner === '[') { inClass = true; cursor += 1 }
        else if (inner === ']') { inClass = false; cursor += 1 }
        else if (inner === '/' && !inClass) break
        else if (inner === '\n') break
        else cursor += 1
      }
      const stop = Math.min(cursor + 1, source.length)
      if (blankLiterals) blank(index + 1, stop - 1)
      previous = '/'
      index = stop
      continue
    }
    if (character.trim().length > 0) previous = character
    index += 1
  }
  return masked.join('')
}

const lineAt = (source, index) => source.slice(0, index).split('\n').length

function assignmentHits(source) {
  return [...source.matchAll(assignment)].map((match) => lineAt(source, match.index))
}

function identifierCount(source) {
  return source.split('DEFAULT_READY_TIMEOUT_MS').length - 1
}

function pinMatches(source) {
  return [...source.matchAll(pins)].map((match) => ({ line: lineAt(source, match.index), expression: match[1] }))
}

function pinMilliseconds(expression, fallback) {
  const normalized = expression.replace(/[()]/g, ' ').replace(/\s+/g, ' ').trim()
  const direct = /^DEFAULT_READY_TIMEOUT_MS(?:\s*\*\s*([0-9][0-9_]*))?$/.exec(normalized)
  if (direct) return Number((direct[1] ?? '1').replace(/_/g, '')) * fallback
  const reversed = /^([0-9][0-9_]*)\s*\*\s*DEFAULT_READY_TIMEOUT_MS$/.exec(normalized)
  if (reversed) return Number(reversed[1].replace(/_/g, '')) * fallback
  return /^[0-9][0-9_]*$/.test(normalized) ? Number(normalized.replace(/_/g, '')) : null
}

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

function guardTestBody(source, title) {
  const start = source.indexOf("test('" + title + "'")
  assert.notEqual(start, -1, 'the guard lost its test title: ' + title)
  const stop = source.indexOf('\ntest(', start + 1)
  return source.slice(start, stop === -1 ? source.length : stop)
}

test('the production default is assigned literally exactly once, in its single source', async () => {
  const hits = []
  for (const file of (await collectTsFiles('src')).sort()) {
    const source = await read(file)
    const scanned = stripComments(source)
    assert.equal(scanned.length, source.length, file + ' changed length while stripping, so line numbers drift')
    for (const line of assignmentHits(scanned)) hits.push(file + ':' + line)
  }
  assert.equal(hits.length, 1, 'expected one literal assignment, saw: ' + hits.join(', '))
  assert.ok(hits[0].startsWith(singleSource + ':'), 'literal assignment left ' + singleSource + ': ' + hits[0])
})

test('the experimental transport reuses the single source instead of redeclaring it', async () => {
  const source = await read(reuseFile)
  const scanned = stripComments(source)
  assert.deepEqual(assignmentHits(scanned), [], 'a local literal redeclaration came back')
  assert.match(stripComments(source, false), namedImport, 'the named import from ./persistent-transport.js is gone')
  assert.equal(identifierCount(scanned), 2, 'expected the import binding plus one reference')
})

test('the runtime import equals the value parsed out of the single source', async () => {
  const match = /DEFAULT_READY_TIMEOUT_MS\s*=\s*([0-9][0-9_]*)/.exec(stripComments(await read(singleSource)))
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
    for (const pin of pinMatches(stripComments(await read(file)))) {
      observed += 1
      const where = file + ':' + pin.line
      const value = pinMilliseconds(pin.expression, DEFAULT_READY_TIMEOUT_MS)
      assert.notEqual(value, null, where + ' is neither the source nor a literal: ' + pin.expression.trim())
      assert.ok(value >= DEFAULT_READY_TIMEOUT_MS, where + ' pins ' + value + ' below the default ' + DEFAULT_READY_TIMEOUT_MS)
    }
  }
  assert.ok(observed >= 3, 'expected at least 3 observation points, saw ' + observed)
  assert.doesNotMatch(await read(guardFile), /^\s*readyTimeoutMs:\s*[0-9]/m, 'the guard itself must not pin a number')
})

test("the guard's own helpers catch the known bypasses", async () => {
  const urlAndCode = stripComments("const endpoint = 'https://daily-cloudcode-pa.googleapis.com'; DEFAULT_READY_TIMEOUT_MS = 15_000")
  assert.equal(assignmentHits(urlAndCode).length, 1, 'a // inside a string hid the code after it on the same line')

  const blockInString = stripComments("const glob = '/* not a comment */'; DEFAULT_READY_TIMEOUT_MS = 15_000")
  assert.equal(assignmentHits(blockInString).length, 1, 'a /* inside a string swallowed the code after it')

  const regexSlash = stripComments('const slashes = /[//]/; DEFAULT_READY_TIMEOUT_MS = 15_000')
  assert.equal(assignmentHits(regexSlash).length, 1, 'a // inside a regex class hid the code after it')

  const blockComment = stripComments('const a = 1\n/* one\ntwo\nthree */\nDEFAULT_READY_TIMEOUT_MS = 15_000')
  assert.deepEqual(assignmentHits(blockComment), [5], 'a block comment collapsed lines and drifted the line number')

  const templateLiteral = stripComments('const text = `one\ntwo`\nDEFAULT_READY_TIMEOUT_MS = 15_000')
  assert.deepEqual(assignmentHits(templateLiteral), [3], 'a multi-line template collapsed lines')

  assert.deepEqual(assignmentHits(stripComments('// DEFAULT_READY_TIMEOUT_MS = 15000')), [], 'a commented-out assignment triggered the assignment scan')
  assert.deepEqual(assignmentHits(stripComments('const x = 1\nDEFAULT_READY_TIMEOUT_MS =\n  15000')), [2], 'a cross-line literal assignment was missed')
  assert.equal(identifierCount(stripComments('// see DEFAULT_READY_TIMEOUT_MS above\nconst y = DEFAULT_READY_TIMEOUT_MS')), 1, 'the identifier count did not ignore comment mentions')
  assert.equal(identifierCount(stripComments("const label = 'DEFAULT_READY_TIMEOUT_MS'\nconst y = DEFAULT_READY_TIMEOUT_MS")), 1, 'the identifier count did not ignore string mentions')

  const pinHits = pinMatches(stripComments('{ readyTimeoutMs: DEFAULT_READY_TIMEOUT_MS * 3 }'))
  assert.equal(pinHits.length, 1, 'the no-trailing-comma pin was missed')
  assert.equal(pinMilliseconds(pinHits[0].expression, DEFAULT_READY_TIMEOUT_MS), 3 * DEFAULT_READY_TIMEOUT_MS, 'the no-trailing-comma pin did not resolve to the scaled default')
  assert.deepEqual(pinMatches(stripComments('// readyTimeoutMs: 500\nconst x = 1')), [], 'a pin inside a comment was counted')
  assert.deepEqual(pinMatches(stripComments("const label = 'readyTimeoutMs: 500'")), [], 'a pin inside a string was counted')
  const crossLinePin = pinMatches(stripComments('const options = {\n  readyTimeoutMs:\n    DEFAULT_READY_TIMEOUT_MS * 3,\n}'))
  assert.equal(crossLinePin.length, 1, 'a pin whose value sits on the next line was not counted')
  assert.deepEqual(crossLinePin.map((pin) => pin.line), [2], 'the cross-line pin line number drifted')

  assert.equal(pinMilliseconds('(DEFAULT_READY_TIMEOUT_MS) * 3', DEFAULT_READY_TIMEOUT_MS), 3 * DEFAULT_READY_TIMEOUT_MS, 'a parenthesized identifier times a literal did not resolve')
  assert.equal(pinMilliseconds('3 * (DEFAULT_READY_TIMEOUT_MS)', DEFAULT_READY_TIMEOUT_MS), 3 * DEFAULT_READY_TIMEOUT_MS, 'a literal times a parenthesized identifier did not resolve')
  assert.equal(pinMilliseconds('(DEFAULT_READY_TIMEOUT_MS)', DEFAULT_READY_TIMEOUT_MS), DEFAULT_READY_TIMEOUT_MS, 'a parenthesized pin did not resolve')
  assert.equal(pinMilliseconds('3 * DEFAULT_READY_TIMEOUT_MS', DEFAULT_READY_TIMEOUT_MS), 3 * DEFAULT_READY_TIMEOUT_MS, 'a reversed-order pin did not resolve')
  assert.equal(pinMilliseconds('foo', DEFAULT_READY_TIMEOUT_MS), null, 'an invalid expression must stay null')

  // The samples above only exercise the helpers, so check the invariant tests still call them:
  // without this a test body can quietly go back to reading raw lines and stay green.
  const guardSource = await read(guardFile)
  const wiring = [
    ['assignmentHits', 'the production default is assigned literally exactly once, in its single source'],
    ['identifierCount', 'the experimental transport reuses the single source instead of redeclaring it'],
    ['pinMatches', 'every top-level test pins a readiness budget of at least the production default'],
  ]
  for (const [helper, title] of wiring) {
    const body = guardTestBody(guardSource, title)
    assert.match(body, new RegExp(helper + '\\('), title + ' no longer calls ' + helper)
    assert.match(body, /stripComments\(/, title + ' no longer strips comments before scanning')
  }
})