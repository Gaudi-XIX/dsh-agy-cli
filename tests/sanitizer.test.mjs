import assert from 'node:assert/strict'
import test from 'node:test'

import {
  HARNESS_TAGS,
  NOISE_PHRASES_ABORT_ONLY,
  NOISE_PHRASES_UNCONDITIONAL,
  createOutputSanitizer,
} from '../lib/provider/transform/sanitizer.js'

const PREAMBLE = 'The following is a <SYSTEM_MESSAGE> not actually sent by the user'
const CONCATENATED_CANCELLATION = 'context canceledThe request was cancelled by the client.'

const run = (chunks, { aborted = false } = {}) => {
  const sanitizer = createOutputSanitizer()
  if (aborted) sanitizer.markAborted()
  const parts = []
  for (const chunk of chunks) parts.push(...sanitizer.push(chunk))
  parts.push(...sanitizer.flush())
  return parts.join('')
}

test('the harness tag whitelist is the fourteen orchestration blocks', () => {
  assert.equal(HARNESS_TAGS.length, 14)
  assert.equal(new Set(HARNESS_TAGS).size, 14, 'the whitelist has no duplicate')
  for (const tag of ['system_message', 'system_instruction', 'context', 'ask_question']) {
    assert.ok(HARNESS_TAGS.includes(tag), `${tag} must stay whitelisted`)
  }
  assert.equal(NOISE_PHRASES_UNCONDITIONAL.length, 3)
  assert.deepEqual([...NOISE_PHRASES_ABORT_ONLY], ['context canceled'])
})

test('AC1.2 a harness tag split across two deltas is removed without eating the text around it', () => {
  assert.equal(run(['a<system_instr', 'uction>b']), 'ab')
  assert.equal(run(['<context>hidden', ' narration</cont', 'ext>visible']), 'visible')
  assert.equal(run(['x<scratch', 'pad>notes</scratchpad>y']), 'xy')
  assert.equal(run(['a<system_instruction>kept', '</system', '_instruction>after']), 'aafter')
})

test('AC1.3 the harness preamble sentence is removed and the answer that follows survives', () => {
  const out = run([PREAMBLE, ' hello'])
  assert.equal(out, ' hello')
  assert.ok(!out.includes('The following is a'))
  // The sentence is dropped as a whole even when it is cut mid-way between deltas.
  assert.equal(run([PREAMBLE.slice(0, 20), PREAMBLE.slice(20) + 'hello']), 'hello')
  assert.equal(run(['lead ', PREAMBLE, ' tail']), 'lead  tail')
})

test('AC1.4 angle brackets in ordinary prose pass through verbatim', () => {
  const code = 'const x = a < b; // <div>'
  assert.equal(run([code]), code)
  assert.equal(run(['const x = a <', ' b; // <code>x</code>']), 'const x = a < b; // <code>x</code>')
  assert.equal(run(['if (a<b) return <span>ok</span>']), 'if (a<b) return <span>ok</span>')
  assert.equal(run(['update the context']), 'update the context')
})

test('AC1.5 a delta with nothing to clean comes back as one verbatim slice and flush drains nothing', () => {
  const sanitizer = createOutputSanitizer()
  assert.deepEqual(sanitizer.push('first slice.'), ['first slice.'])
  assert.deepEqual(sanitizer.flush(), [])
})

test('a closed harness block is dropped whole, an unterminated one gives its body back', () => {
  assert.equal(run(['before<system_instruction>secret', ' stuff</system_instruction>after']), 'beforeafter')
  assert.equal(run(['<task_output>partial narration']), 'partial narration')
  // AC2.3: a harness block that only ever arrives in the final response is still
  // dropped, so the leaked block cannot reach the transcript.
  assert.equal(run(['lead <system_message>hidden</system_message>answer']), 'lead answer')
})

test('a stray close tag, a self-closing tag and odd casing cost only their own token', () => {
  assert.equal(run(['kept</context>text']), 'kepttext')
  assert.equal(run(['a<context/>b']), 'ab')
  assert.equal(run(['<SYSTEM_INSTRUCTION>gone</SYSTEM_INSTRUCTION>fine']), 'fine')
})

test('the cancellation string is dropped only after the turn was aborted', () => {
  assert.equal(run([CONCATENATED_CANCELLATION]), '')
  // AC3.4: the bare words are ordinary text until the caller says the turn aborted.
  assert.equal(run(['context canceled']), 'context canceled')
  assert.equal(run(['context canceled'], { aborted: true }), '')
  assert.equal(run(['context ', 'canceledThe request was cancelled by the client.'], { aborted: true }), '')
  assert.equal(run(['the update was context canceled by the client'], { aborted: true }),
    'the update was context canceled by the client'.replace('context canceled', ''))
})

test('a lone angle bracket that never becomes a tag name stays literal', () => {
  const long = '<' + 'x'.repeat(80)
  assert.equal(run([long]), long)
  assert.equal(run(['a<html']), 'a<html')
  assert.equal(run(['1 < 2 and 2 > 1']), '1 < 2 and 2 > 1')
})
