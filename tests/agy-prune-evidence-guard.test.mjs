import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { admitPruneEvidence, PRUNE_EVIDENCE_HASH_PATTERN } from '../lib/session/prune-evidence.js'
import { FileSessionStore } from '../lib/session/file-store.js'

test('admitPruneEvidence admits a well-formed pair', () => {
  const admitted = admitPruneEvidence({ pruneProjectionHash: '0123456789abcdef', toolResultTextLength: 6000 })
  assert.deepEqual(admitted, { pruneProjectionHash: '0123456789abcdef', toolResultTextLength: 6000 })
})

test('admitPruneEvidence rejects a half pair in either direction', () => {
  assert.equal(admitPruneEvidence({ pruneProjectionHash: '0123456789abcdef' }), undefined)
  assert.equal(admitPruneEvidence({ toolResultTextLength: 6000 }), undefined)
})

test('admitPruneEvidence rejects malformed hashes', () => {
  const length = { toolResultTextLength: 6000 }
  assert.equal(admitPruneEvidence({ ...length, pruneProjectionHash: 'zzz' }), undefined)
  assert.equal(admitPruneEvidence({ ...length, pruneProjectionHash: 42 }), undefined)
  assert.equal(admitPruneEvidence({ ...length, pruneProjectionHash: '0123456789ABCDEF' }), undefined)
  assert.equal(admitPruneEvidence({ ...length, pruneProjectionHash: '0123456789abcde' }), undefined)
  assert.match('0123456789abcdef', PRUNE_EVIDENCE_HASH_PATTERN)
})

test('admitPruneEvidence rejects malformed lengths', () => {
  const hash = { pruneProjectionHash: '0123456789abcdef' }
  for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(admitPruneEvidence({ ...hash, toolResultTextLength: bad }), undefined)
  }
})

test('admitPruneEvidence accepts length zero and a lowercase 16-hex hash', () => {
  assert.deepEqual(
    admitPruneEvidence({ pruneProjectionHash: 'abcdef0123456789', toolResultTextLength: 0 }),
    { pruneProjectionHash: 'abcdef0123456789', toolResultTextLength: 0 },
  )
})

test('FileSessionStore drops malformed prune evidence but keeps binding and chainHash', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-guard-bad-'))
  try {
    const path = join(dir, 'sessions.json')
    writeFileSync(path, JSON.stringify({ sessions: [{
      sessionId: 'bad-evidence', conversationId: 'conv-bad', updatedAt: Date.now(),
      chainHash: 'a'.repeat(16), messageCount: 4,
      pruneProjectionHash: 'zzz', toolResultTextLength: -1,
    }] }), 'utf8')
    const record = new FileSessionStore({ path }).get('bad-evidence')
    assert.equal(record?.conversationId, 'conv-bad')
    assert.equal(record?.chainHash, 'a'.repeat(16))
    assert.equal(record?.messageCount, 4)
    assert.equal(record?.pruneProjectionHash, undefined)
    assert.equal(record?.toolResultTextLength, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('FileSessionStore keeps a legal evidence pair through a round trip', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-guard-legal-'))
  try {
    const path = join(dir, 'sessions.json')
    const fingerprint = { chainHash: 'b'.repeat(16), messageCount: 4, tailHashes: ['c'.repeat(16)], pruneProjectionHash: 'd'.repeat(16), toolResultTextLength: 6000 }
    new FileSessionStore({ path }).set('legal', 'conv-legal', fingerprint)
    const record = new FileSessionStore({ path }).get('legal')
    assert.equal(record?.conversationId, 'conv-legal')
    assert.equal(record?.pruneProjectionHash, fingerprint.pruneProjectionHash)
    assert.equal(record?.toolResultTextLength, fingerprint.toolResultTextLength)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('FileSessionStore drops a half pair loaded from hand-written JSON', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-guard-half-'))
  try {
    const path = join(dir, 'sessions.json')
    writeFileSync(path, JSON.stringify({ sessions: [
      { sessionId: 'half', conversationId: 'conv-half', updatedAt: Date.now(), chainHash: 'f'.repeat(16), messageCount: 4, pruneProjectionHash: 'e'.repeat(16) },
      { sessionId: 'full', conversationId: 'conv-full', updatedAt: Date.now(), chainHash: '9'.repeat(16), messageCount: 4, pruneProjectionHash: '8'.repeat(16), toolResultTextLength: 1200 },
    ] }), 'utf8')
    const store = new FileSessionStore({ path })
    const half = store.get('half')
    assert.equal(half?.conversationId, 'conv-half')
    assert.equal(half?.pruneProjectionHash, undefined)
    assert.equal(half?.toolResultTextLength, undefined)
    const full = store.get('full')
    assert.equal(full?.pruneProjectionHash, '8'.repeat(16))
    assert.equal(full?.toolResultTextLength, 1200)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
