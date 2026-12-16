import assert from 'node:assert/strict'
import { legacyTurn } from './helpers/legacy-acp-turn.mjs'
import test from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AgyAdapter } from '../lib/provider/agy.js'
import { SessionRegistry } from '../lib/session/store.js'
import { FileSessionStore } from '../lib/session/file-store.js'

// The provider writes its history bridges under DSH_HOME; a disposable root
// keeps this file away from the real profile.
const DSH_HOME_DIR = mkdtempSync(join(tmpdir(), 'agy-prune-home-'))
process.env.DSH_HOME = DSH_HOME_DIR
test.after(() => rmSync(DSH_HOME_DIR, { recursive: true, force: true }))

const request = {
  provider: 'agy-test',
  model: 'gemini-test',
  system: 'system prompt',
}

function result(exitCode = 0) {
  return {
    exitCode,
    signal: null,
    termination: exitCode === 0 ? 'completed' : 'non-zero',
    stdoutLines: [],
    stderr: exitCode === 0 ? '' : 'simulated failure',
    durationMs: 1,
  }
}

// Two host-prune fixtures. The adapter only sees the shape — a kept head, a
// marker it never names, a kept tail — so the marker strings live here, in the
// fixture that imitates the host, and never in src/. Head and tail both stay
// above the adapter's 256-code-unit probe, which is what makes the kept ends
// line up with the ends the projection compares.
const PRUNE_FIXTURES = [
  { head: 1200, tail: 700, marker: '[... tool result middle pruned ...]' },
  { head: 2600, tail: 300, marker: '\n<<middle removed by the host>>\n' },
]

// A host prune that keeps fewer than the adapter's 256-code-unit probe ends:
// the whole short text enters the projection instead of a head/tail probe.
const SMALL_KEEP_FIXTURE = { head: 100, tail: 100, marker: '[... trimmed ...]' }
function longToolText(seed) {
  const chunk = `${seed}:0123456789abcdefghijklmnopqrstuvwxyz;`
  return chunk.repeat(Math.ceil(6000 / chunk.length)).slice(0, 6000)
}

function pruned(text, { head, tail, marker }) {
  return `${text.slice(0, head)}${marker}${text.slice(text.length - tail)}`
}

// Same length, and the rewrite starts after the adapter's head probe and ends
// before its tail probe: the projection is unchanged, so only the strict shrink
// can tell this apart from a host prune.
function sameLengthMiddleEdit(text, from = 300, length = 600) {
  return `${text.slice(0, from)}${'Z'.repeat(length)}${text.slice(from + length)}`
}

function toolMessage(text, callId = 'call-1') {
  return { role: 'tool', toolCallId: callId, content: [{ type: 'text', text }] }
}

function toolImageMessage(text, callId = 'call-1') {
  return {
    role: 'tool',
    toolCallId: callId,
    content: [
      { type: 'text', text },
      { type: 'image', attachment: { attachmentId: 'att-1', mediaType: 'image/png' } },
    ],
  }
}
function history(toolText) {
  return [
    { role: 'user', content: [{ type: 'text', text: 'first question' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'first answer' }] },
    toolMessage(toolText),
    { role: 'user', content: [{ type: 'text', text: 'second question' }] },
  ]
}

function appended(covered) {
  return [
    ...covered,
    { role: 'assistant', content: [{ type: 'text', text: 'covered answer' }] },
    { role: 'user', content: [{ type: 'text', text: 'third question' }] },
  ]
}

function captureAdapter(deps = {}) {
  const captured = []
  let call = 0
  const adapter = new AgyAdapter({ model: 'gemini-test', sessionMode: 'resume' }, {
    ...deps,
    acpTurn: legacyTurn(async requestValue => {
      captured.push({ conversation: requestValue.conversation, prompt: requestValue.prompt })
      // A resumed turn echoes the requested conversation; a bootstrap turn mints
      // a fresh one.
      const conversationId = requestValue.conversation ?? `conversation-${call}`
      requestValue.onStdoutLine?.(JSON.stringify({ event: 'init', conversation_id: conversationId }))
      requestValue.onStdoutLine?.(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: `answer-${call}` } }))
      call += 1
      return result()
    }),
  })
  return { adapter, captured }
}

test('Case1 keeps the binding when the host pruned a tool result in place', async () => {
  const fixture = PRUNE_FIXTURES[0]
  const { adapter, captured } = captureAdapter()
  const sessionId = 'session-prune-keep'
  const toolText = longToolText('alpha')
  for await (const _chunk of adapter.stream({ ...request, sessionId, messages: history(toolText) })) {}

  const covered = adapter.getSession(sessionId)
  assert.equal(covered?.messageCount, 4)
  assert.match(covered?.pruneProjectionHash ?? '', /^[0-9a-f]{16}$/, 'the projection is stored with the binding')
  assert.equal(covered?.toolResultTextLength, toolText.length)

  // The host swapped the middle of the tool result for a marker: same message
  // count, same skeleton, only the text got shorter.
  const secondMessages = appended(history(pruned(toolText, fixture)))
  for await (const _chunk of adapter.stream({ ...request, sessionId, messages: secondMessages })) {}

  assert.equal(captured[1].conversation, 'conversation-0', 'the pruned history still resumes the same conversation')
  assert.match(captured[1].prompt, /third question/)
  assert.doesNotMatch(captured[1].prompt, /first question/, 'the turn is a delta, not a full replay')
})

test('Case2 keeps the binding when the marker and the kept sizes change', async () => {
  const fixture = PRUNE_FIXTURES[1]
  const { adapter, captured } = captureAdapter()
  const sessionId = 'session-prune-other-shape'
  const toolText = longToolText('beta')
  for await (const _chunk of adapter.stream({ ...request, sessionId, messages: history(toolText) })) {}

  const secondMessages = appended(history(pruned(toolText, fixture)))
  for await (const _chunk of adapter.stream({ ...request, sessionId, messages: secondMessages })) {}

  assert.equal(captured[1].conversation, 'conversation-0', 'the verdict must not depend on the host marker or budget')
  assert.doesNotMatch(captured[1].prompt, /first question/)
})

test('Case3 bootstraps when the middle of a tool result changed without shrinking', async () => {
  const { adapter, captured } = captureAdapter()
  const sessionId = 'session-prune-same-length'
  const toolText = longToolText('gamma')
  for await (const _chunk of adapter.stream({ ...request, sessionId, messages: history(toolText) })) {}

  const edited = sameLengthMiddleEdit(toolText)
  assert.equal(edited.length, toolText.length, 'the fixture keeps the length, it is not a prune')
  const secondMessages = appended(history(edited))
  for await (const _chunk of adapter.stream({ ...request, sessionId, messages: secondMessages })) {}

  assert.equal(captured[1].conversation, undefined, 'a same-length edit is not a prune: the stale conversation is dropped')
  assert.match(captured[1].prompt, /first question/, 'the turn replays the full edited history')
})

test('Case4 bootstraps when the record carries no prune evidence', async () => {
  const fixture = PRUNE_FIXTURES[0]
  const sessionId = 'session-prune-legacy'
  const toolText = longToolText('delta')
  const writer = captureAdapter()
  for await (const _chunk of writer.adapter.stream({ ...request, sessionId, messages: history(toolText) })) {}
  const written = writer.adapter.getSession(sessionId)
  assert.equal(written?.pruneProjectionHash?.length, 16)

  // Rebuild the binding in the shape an older build wrote: chain hash, message
  // count and tail anchor, no projection evidence.
  const registry = new SessionRegistry()
  registry.set(sessionId, written.conversationId, {
    chainHash: written.chainHash,
    messageCount: written.messageCount,
    tailHashes: written.tailHashes,
  })

  const { adapter, captured } = captureAdapter({ sessionRegistry: registry })
  const secondMessages = appended(history(pruned(toolText, fixture)))
  for await (const _chunk of adapter.stream({ ...request, sessionId, messages: secondMessages })) {}

  assert.equal(captured[0].conversation, undefined, 'a record without the projection cannot prove a prune')
  assert.match(captured[0].prompt, /first question/)
})

test('Case5 heals the fingerprint so the next turn matches strictly', async () => {
  const fixture = PRUNE_FIXTURES[0]
  const { adapter, captured } = captureAdapter()
  const sessionId = 'session-prune-heal'
  const toolText = longToolText('epsilon')
  for await (const _chunk of adapter.stream({ ...request, sessionId, messages: history(toolText) })) {}

  const secondMessages = appended(history(pruned(toolText, fixture)))
  for await (const _chunk of adapter.stream({ ...request, sessionId, messages: secondMessages })) {}
  assert.equal(captured[1].conversation, 'conversation-0')

  const healed = adapter.getSession(sessionId)
  assert.match(healed?.chainHash ?? '', /^[0-9a-f]{16}$/)
  assert.equal(healed?.messageCount, 6, 'the pruned turn re-fingerprinted the history it actually saw')
  assert.equal(healed?.toolResultTextLength, pruned(toolText, fixture).length)

  // The third turn only appends: the window the pruned turn stored is unchanged,
  // so the strict comparison hits and no mismatch branch runs. A mismatch here
  // would bootstrap, because this window did not grow shorter.
  const thirdMessages = [...secondMessages, { role: 'user', content: [{ type: 'text', text: 'fourth question' }] }]
  for await (const _chunk of adapter.stream({ ...request, sessionId, messages: thirdMessages })) {}

  assert.equal(captured[2].conversation, 'conversation-0', 'the healed fingerprint matches strictly')
  assert.doesNotMatch(captured[2].prompt, /first question/)
})

test('Case6 FileSessionStore round-trips the prune projection evidence and drops malformed values', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-prune-store-'))
  try {
    const path = join(dir, 'sessions.json')
    const fingerprint = {
      chainHash: 'a'.repeat(16),
      messageCount: 4,
      tailHashes: ['b'.repeat(16)],
      pruneProjectionHash: 'c'.repeat(16),
      toolResultTextLength: 6000,
    }
    new FileSessionStore({ path }).set('session-evidence', 'conversation-evidence', fingerprint)

    const reopened = new FileSessionStore({ path })
    const record = reopened.get('session-evidence')
    assert.equal(record?.chainHash, fingerprint.chainHash)
    assert.equal(record?.tailHashes?.length, 1)
    assert.equal(record?.pruneProjectionHash, fingerprint.pruneProjectionHash)
    assert.equal(record?.toolResultTextLength, fingerprint.toolResultTextLength)

    // Older and hand-edited files: a record whose evidence fields have the wrong
    // type keeps the binding and loses only the evidence.
    writeFileSync(path, JSON.stringify({
      sessions: [
        {
          sessionId: 'session-bad-evidence',
          conversationId: 'conversation-bad',
          updatedAt: Date.now(),
          chainHash: 'd'.repeat(16),
          messageCount: 3,
          pruneProjectionHash: 42,
          toolResultTextLength: 'not-a-number',
        },
        {
          sessionId: 'session-legacy-evidence',
          conversationId: 'conversation-legacy',
          updatedAt: Date.now(),
          chainHash: 'e'.repeat(16),
          messageCount: 2,
        },
      ],
    }), 'utf8')

    const tolerant = new FileSessionStore({ path })
    const bad = tolerant.get('session-bad-evidence')
    assert.equal(bad?.conversationId, 'conversation-bad', 'the record survives its malformed evidence')
    assert.equal(bad?.chainHash, 'd'.repeat(16))
    assert.equal(bad?.pruneProjectionHash, undefined)
    assert.equal(bad?.toolResultTextLength, undefined)

    const legacy = tolerant.get('session-legacy-evidence')
    assert.equal(legacy?.conversationId, 'conversation-legacy')
    assert.equal(legacy?.chainHash, 'e'.repeat(16))
    assert.equal(legacy?.pruneProjectionHash, undefined)
    assert.equal(legacy?.toolResultTextLength, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
test('Case7 bootstraps when the host kept less than the probe width', async () => {
  const fixture = SMALL_KEEP_FIXTURE
  const { adapter, captured } = captureAdapter()
  const sessionId = 'session-prune-short-keep'
  const toolText = longToolText('zeta')
  for await (const _chunk of adapter.stream({ ...request, sessionId, messages: history(toolText) })) {}

  const shortText = pruned(toolText, fixture)
  assert.ok(shortText.length < 512, 'the host kept less than the probe width')

  const secondMessages = appended(history(shortText))
  for await (const _chunk of adapter.stream({ ...request, sessionId, messages: secondMessages })) {}

  assert.equal(captured[1].conversation, undefined, 'a sub-probe prune cannot match the stored projection')
  assert.match(captured[1].prompt, /first question/, 'the turn replays the full history')
})

test('Case8 bootstraps when a pruned tool result lost a non-text block', async () => {
  const fixture = PRUNE_FIXTURES[0]
  const { adapter, captured } = captureAdapter()
  const sessionId = 'session-prune-lost-image'
  const toolText = longToolText('eta')
  const firstHistory = [
    { role: 'user', content: [{ type: 'text', text: 'first question' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'first answer' }] },
    toolImageMessage(toolText),
    { role: 'user', content: [{ type: 'text', text: 'second question' }] },
  ]
  for await (const _chunk of adapter.stream({ ...request, sessionId, messages: firstHistory })) {}

  const secondMessages = appended(history(pruned(toolText, fixture)))
  for await (const _chunk of adapter.stream({ ...request, sessionId, messages: secondMessages })) {}

  assert.equal(captured[1].conversation, undefined, 'a lost non-text block breaks the projection match')
  assert.match(captured[1].prompt, /first question/, 'the turn replays the full history')
})

test('Case9 bootstraps when a rewritten non-tool message rides along a prune', async () => {
  const fixture = PRUNE_FIXTURES[0]
  const { adapter, captured } = captureAdapter()
  const sessionId = 'session-prune-edited-assistant'
  const toolText = longToolText('theta')
  for await (const _chunk of adapter.stream({ ...request, sessionId, messages: history(toolText) })) {}

  const prunedHistory = history(pruned(toolText, fixture))
  prunedHistory[1] = { role: 'assistant', content: [{ type: 'text', text: 'first answer (edited)' }] }
  const secondMessages = appended(prunedHistory)
  for await (const _chunk of adapter.stream({ ...request, sessionId, messages: secondMessages })) {}

  assert.equal(captured[1].conversation, undefined, 'a rewritten non-tool message enters the projection')
  assert.match(captured[1].prompt, /first question/, 'the turn replays the full history')
})

