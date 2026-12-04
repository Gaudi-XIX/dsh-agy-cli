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
const testDeclaration = /^test\(\s*(['"])((?:\\.|(?!\1)[^\\])*)\1\s*,(?:\s*\{[^{}]*\}\s*,)?\s*(?:(?:async\s+)?function\b[^(]*\([^)]*\)|(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>)\s*\{/gm
// A slash opens a regex literal after an operator, an opening bracket, a control-statement
// paren, or one of the keywords below; after an identifier, a number or any other paren it is
// a division. Property names never open a regex: obj.return / 2 is a division.
const regexAfterWord = new Set(['return','typeof','instanceof','in','of','new','delete','void','throw','case','do','else','yield','await'])
const regexCanFollow = new Set(['', '=', '(', '[', '{', ',', ';', ':', '!', '&', '|', '?', '+', '-', '*', '%', '<', '>', '~', '^'])
const conditionOpeners = new Set(['if','while','for','with'])
const isWordChar = (c) => /[A-Za-z0-9_$]/.test(c)
const read = (relative) => readFile(join(repoRoot, relative), 'utf8')

// Blanks comments, and by default the insides of string, template and regex literals too, so a
// mention that lives in text cannot drift a scan. Each masked character becomes one space, so every
// offset and line number survives the pass; pass false to keep literal contents for the import scan.
function stripComments(source, blankLiterals = true) {
  const masked = source.split('')
  const blank = (from, to) => { for (let p = from; p < to; p += 1) if (masked[p] !== '\n') masked[p] = ' ' }
  let previous = '', word = '', lastWord = '', wordAfterDot = false, lastWordAfterDot = false
  const conditions = []
  let closedCondition = false
  const finishWord = () => { if (word !== '') { lastWord = word; lastWordAfterDot = wordAfterDot; word = '' } }
  const canStartRegex = () => {
    if (previous === ')') return closedCondition
    if (isWordChar(previous)) {
      const token = word !== '' ? word : lastWord
      if (/^[0-9]/.test(token)) return false
      return regexAfterWord.has(token) && !(word !== '' ? wordAfterDot : lastWordAfterDot)
    }
    return regexCanFollow.has(previous)
  }
  let index = 0
  while (index < source.length) {
    const character = source[index]
    if (character === '/' && source[index + 1] === '/') { finishWord(); const f = source.indexOf('\n', index); const stop = f === -1 ? source.length : f; blank(index, stop); index = stop; continue }
    if (character === '/' && source[index + 1] === '*') { finishWord(); const f = source.indexOf('*/', index + 2); const stop = f === -1 ? source.length : f + 2; blank(index, stop); index = stop; continue }
    if (character === "'" || character === '"' || character === '`') {
      finishWord()
      let c = index + 1
      while (c < source.length) { if (source[c] === '\\') c += 2; else if (source[c] === character) break; else c += 1 }
      const stop = Math.min(c + 1, source.length)
      if (blankLiterals) blank(index + 1, stop - 1)
      previous = character; index = stop; continue
    }
    if (character === '/' && canStartRegex()) {
      let c = index + 1, inClass = false
      while (c < source.length) {
        const inner = source[c]
        if (inner === '\\') c += 2
        else if (inner === '[') { inClass = true; c += 1 }
        else if (inner === ']') { inClass = false; c += 1 }
        else if (inner === '/' && !inClass) break
        else if (inner === '\n') break
        else c += 1
      }
      const stop = Math.min(c + 1, source.length)
      if (blankLiterals) blank(index + 1, stop - 1)
      previous = '/'; word = ''; index = stop; continue
    }
    if (isWordChar(character)) {
      if (word === '') wordAfterDot = previous === '.'
      word += character
    } else {
      finishWord()
      if (character === '(') conditions.push(conditionOpeners.has(lastWord) && !lastWordAfterDot)
      else if (character === ')') closedCondition = conditions.length > 0 ? conditions.pop() : false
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
  const declarations = [...source.matchAll(testDeclaration)]
  const index = declarations.findIndex((match) => match[2] === title)
  assert.notEqual(index, -1, 'the guard lost its test title: ' + title)
  const next = declarations[index + 1]
  return source.slice(declarations[index].index, next === undefined ? source.length : next.index)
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

  // The samples above only exercise the helpers, so check the invariant tests still consume
  // the stripped source; names alone do not stop a test from reading raw text.
  const rawGuardSource = await read(guardFile)
  assert.ok(rawGuardSource.endsWith('\n'), 'the guard file must end with a newline')
  const guardSource = stripComments(rawGuardSource, false)
  // Coverage boundary: only line-start top-level test( declarations with a string-literal
  // title are enumerated. Nested or indented test( inside a describe block is out of scope, and
  // a declaration whose title is not a literal is caught by the fail-closed count below rather
  // than silently skipped.
  const observedTitles = [...guardSource.matchAll(testDeclaration)].map((match) => match[2])
  const declarationStarts = [...guardSource.matchAll(/^test\(/gm)].map((match) => lineAt(guardSource, match.index))
  assert.equal(declarationStarts.length, observedTitles.length, 'a top-level test declaration was not enumerated (string title plus a recognised callback is required); declarations at lines ' + declarationStarts.join(', ') + ', titles enumerated ' + observedTitles.length)
  assert.equal(new Set(observedTitles).size, observedTitles.length, 'the guard has duplicate top-level test titles')
  const wiring = [
    ['the production default is assigned literally exactly once, in its single source', /\bassignmentHits\(\s*scanned\s*\)/, /\bconst\s+scanned\s*=\s*stripComments\(/],
    ['the experimental transport reuses the single source instead of redeclaring it', /\bidentifierCount\(\s*scanned\s*\)/, /\bconst\s+scanned\s*=\s*stripComments\(/],
    ['the runtime import equals the value parsed out of the single source', /\bexec\(\s*stripComments\(\s*await\s+read\(singleSource\)\s*\)\s*\)/, /\bstripComments\(\s*await\s+read\(singleSource\)\s*\)/],
    ['every top-level test pins a readiness budget of at least the production default', /\bpinMatches\(\s*stripComments\(\s*await\s+read\(file\)\s*\)\s*\)/, /\bstripComments\(\s*await\s+read\(file\)\s*\)/],
    ["the guard's own helpers catch the known bypasses", /\bguardTestBody\(\s*guardSource\s*,\s*title\s*\)/, /\bconst\s+guardSource\s*=\s*stripComments\(/],
    ['the guard recognises a regex after a keyword, a control paren and up to the end of file', /\bassignmentHits\(\s*stripComments\(sample\)\s*\)/, /\bstripComments\(sample\)/],
  ]
  const expectedTitles = wiring.map(([title]) => title).sort()
  assert.deepEqual([...observedTitles].sort(), expectedTitles, 'the guard test titles changed; update the wiring map')
  for (const [title, ...consumptions] of wiring) {
    const body = guardTestBody(guardSource, title)
    for (const consumption of consumptions) assert.match(body, consumption, title + ' no longer consumes the stripped source: ' + consumption)
  }
})

test('the guard recognises a regex after a keyword, a control paren and up to the end of file', () => {
  const assignmentTail = '; const DEFAULT_READY_TIMEOUT_MS = 15000'
  const keywordSources = [
    'function f() { return /[//]/.test(u) }' + assignmentTail,
    'if (u) /[/*]/.test(x)' + assignmentTail,
    'const t = typeof /[//]/' + assignmentTail,
    'switch (u) { case /[//]/.source: break }' + assignmentTail,
    'do /[//]/.test(u) while (0)' + assignmentTail,
    'if (a) b(); else /[//]/.test(u)' + assignmentTail,
    'const q = x instanceof /[//]/' + assignmentTail,
    'const q = "k" in /[//]/' + assignmentTail,
    'for (const c of /[//]/) break' + assignmentTail,
    'const q = new /[//]/.constructor()' + assignmentTail,
    'delete /[//]/.lastIndex' + assignmentTail,
    'const q = void /[//]/' + assignmentTail,
    'if (a) throw /[//]/' + assignmentTail,
    'function* g() { yield /[//]/ }' + assignmentTail,
    'async function g() { await /[//]/ }' + assignmentTail,
    'with (u) /[/*]/.test(x)' + assignmentTail,
  ]
  for (const sample of keywordSources) {
    assert.equal(assignmentHits(stripComments(sample)).length, 1, 'a regex after a keyword or a control paren was read as a division and its // swallowed the rest of the line: ' + sample)
  }

  // A number, a plain identifier, a property name or any other closing paren still divides.
  const divisionSources = [
    'if (a) b / c * d' + assignmentTail,
    'const n = (1) / 2 * 3' + assignmentTail,
    'obj.return / 2 * 3' + assignmentTail,
    'const y = typeof z / 2 * 3' + assignmentTail,
    'const t = 1e3 / 2 * 3' + assignmentTail,
  ]
  for (const sample of divisionSources) {
    assert.equal(assignmentHits(stripComments(sample)).length, 1, 'a division was read as a regex and blanked the code after it: ' + sample)
  }

  // The end-of-file samples carry no trailing newline; // and /* must stop at the file end.
  assert.match(stripComments('case /[//]/'), /^case \/[ ]{4}\/$/, 'a regex ending exactly at the end of file was not recognised')
  assert.deepEqual(assignmentHits(stripComments('// DEFAULT_READY_TIMEOUT_MS = 15000')), [], 'a line comment without a trailing newline did not stop at end of file')
  assert.deepEqual(assignmentHits(stripComments('const x = 1\n/* DEFAULT_READY_TIMEOUT_MS = 15000')), [], 'an unterminated block comment did not stop at end of file')
})
