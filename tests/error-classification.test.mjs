import assert from 'node:assert/strict'
import test from 'node:test'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { AgyAdapter } from '../lib/provider/agy.js'
import { accountIneligibilityLine, classifyAgyFailure, MAX_RETRY_AFTER_MS, parseAgyRetryAfterMs } from '../lib/agy/errors.js'

function request() {
  return {
    provider: 'agy-test',
    model: 'gemini-test',
    system: 'reply',
    messages: [],
  }
}

test('classifyAgyFailure maps authentication, quota, model, and context details', () => {
  const cases = [
    ['authentication required', 'AUTH'],
    ['quota exceeded', 'QUOTA'],
    ['HTTP 429: too many requests', 'RATE_LIMIT'],
    ['model gemini-test not found', 'MODEL_NOT_FOUND'],
    ['agent deepseek-proxy not found', 'AGY_AGENT_MISSING'],
    ['context window exceeded', 'CONTEXT_WINDOW_EXCEEDED'],
    ['unclassified provider failure', 'AGY_EXIT'],
    ['request failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse": EOF', 'TRANSPORT'],
    ['read tcp 127.0.0.1:4891->127.0.0.1:12450: wsarecv: An existing connection was forcibly closed by the remote host.', 'TRANSPORT'],
    ['AGY_ERROR: {"short_error":"request failed","retryable":true}', 'TRANSPORT'],
    ['The stream was interrupted. Please continue the task you were working on.', 'TRANSPORT'],
    ['Individual quota reached. Resets in 0s.', 'RATE_LIMIT'],
    ['quota exceeded for this billing period', 'QUOTA'],
    ['Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 96h12m27s. AGY_ERROR: {short_error: RESOURCE_EXHAUSTED (code 429), status: RESOURCE_EXHAUSTED, error_code: 429, code_kind: http, retryable: true}', 'QUOTA'],
  ]
  for (const [detail, expected] of cases) assert.equal(classifyAgyFailure(detail, 'AGY_EXIT'), expected)
})

test('classifyAgyFailure reports a permanent account ineligibility as AUTH', () => {
  // cli-20261211_104429.log:124 (server_oauth.go:187) and the 403 body the same run
  // wrote at :81-86. The account itself is ineligible for Antigravity, so no amount
  // of waiting or retrying clears it -- it must not ride the stdin retry loop.
  const cases = [
    ['W1211 10:44:34.766904     452 server_oauth.go:187] Account ineligible: Your current account is not eligible for Antigravity. Verify your account to continue.', 'AUTH'],
    ['Verify your account to continue.', 'AUTH'],
    ['AGY_ERROR: {"error":{"status":"PERMISSION_DENIED","reason":"VALIDATION_REQUIRED"}}', 'AUTH'],
  ]
  for (const [detail, expected] of cases) assert.equal(classifyAgyFailure(detail, 'AGY_EXIT'), expected, detail)

  // Every spelling the detector accepts, plus the excerpt handed to the operator.
  for (const detail of [
    'Account ineligible: your account is ineligible',
    'Your current account is not eligible for Antigravity.',
    'This account is not eligible for this service.',
    'Please verify your account to continue.',
    '{"reason":"validation_required"}',
  ]) assert.equal(accountIneligibilityLine(detail), detail, detail)
  assert.equal(accountIneligibilityLine('unrelated stderr noise'), undefined)
})

test('classifyAgyFailure keeps the loadCodeAssist EOF flake retryable', () => {
  // The transient failure AGY_INPUT_FAILED exists for: agy dies 1-2s into startup
  // because the local proxy reset loadCodeAssist, so our stdin write hits a closed
  // pipe. Identical shape, healthy account -- the detector must not fire on the bare
  // words "eligibility" or "EOF", or a retry-once flake becomes a permanent error.
  const flake = 'E1013 16:03:20.943440 1 printmode.go:291] Print mode: eligibility check failed: failed to get load code assist response: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF'
  assert.equal(accountIneligibilityLine(flake), undefined)
  assert.notEqual(classifyAgyFailure(flake, 'AGY_EXIT'), 'AUTH')
  assert.equal(classifyAgyFailure(flake, 'AGY_EXIT'), 'TRANSPORT')
})

test('classifyAgyFailure maps slow-subscriber stream drops to retryable TRANSPORT', () => {
  // agy's Go pubsub kills a subscriber that stalls past its 7s threshold, and
  // conversation_manager.go logs the failed AddStep as plain stderr text with no
  // retryable trailer. The default AGY_EXIT fallback is non-retryable, so the turn
  // dies instead of the host retrying once. These texts must land in TRANSPORT,
  // which is already in AGY_RETRYABLE_CODES; unrelated unknowns stay AGY_EXIT.
  const transport = [
    'Publish killing slow subscriber slow-consumer: stalled for 7s',
    'conversation update stream lost',
    'subscriber fell behind updates, disconnecting',
  ]
  for (const detail of transport) {
    assert.equal(classifyAgyFailure(detail, 'AGY_EXIT'), 'TRANSPORT', detail)
  }
  assert.equal(classifyAgyFailure('some unrelated provider hiccup', 'AGY_EXIT'), 'AGY_EXIT')
  assert.equal(classifyAgyFailure('Publish killed a subscriber but nothing matched', 'CUSTOM_FALLBACK'), 'CUSTOM_FALLBACK')
})

test('classifyAgyFailure separates a drained bucket from a billing failure', () => {
  // The distinction is what makes the bounded retry correct: a drained 5h/weekly
  // bucket sits on a boundary value where ~1 in 5 attempts succeeds
  // (probe_retry_efficacy.mjs: 5/5 rounds recovered, 2-3 attempts each), while a
  // billing failure never clears on its own and must fail closed.
  const drained = [
    'quota reached for gemini-3.8-flash-high',
    'Individual quota reached. Resets in 0s.',
  ]
  for (const detail of drained) {
    assert.equal(classifyAgyFailure(detail, 'AGY_EXIT'), 'RATE_LIMIT', detail)
  }
  const billing = [
    'quota exceeded for this billing period',
    'insufficient credit balance on the account',
    'billing budget limit reached',
  ]
  for (const detail of billing) {
    assert.equal(classifyAgyFailure(detail, 'AGY_EXIT'), 'QUOTA', detail)
  }
})

test('classifyAgyFailure keeps generic resource exhaustion retryable but explicit quota notices terminal', () => {
  // `e.g. check quota` is a debugging hint, not evidence of a drained account
  // quota, and the notice carries no reset window. Reading it as QUOTA makes a
  // transient burst limit terminal: the bounded retry never re-issues the turn
  // and the operator is told the account is out of quota. Upstream
  // AlaIchhe/dsh-antigravity-acp 7ed72377 splits the same two classes on a live
  // 429 (its docs/claims.md #73); the terminal forms below must keep failing closed.
  const generic = [
    'RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).',
    'Resource has been exhausted (e.g. check quota).',
  ]
  for (const detail of generic) {
    assert.equal(classifyAgyFailure(detail, 'AGY_EXIT'), 'RATE_LIMIT', detail)
  }
  const explicit = [
    'quota exceeded',
    'quota exceeded for this billing period',
    'Your AI credits balance is too low to continue.',
    'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 96h12m27s.',
    'RESOURCE_EXHAUSTED (code 429): quota exhausted, resets in 5h',
  ]
  for (const detail of explicit) {
    assert.equal(classifyAgyFailure(detail, 'AGY_EXIT'), 'QUOTA', detail)
  }
})

test('classifyAgyFailure maps server-busy 503 no-capacity notices to retryable RATE_LIMIT', () => {
  // agy reports capacity pressure with the head "Our servers are experiencing
  // high traffic…" and/or the tail "(UNAVAILABLE (code 503): No capacity
  // available for model X on the server)" (peer reference: agent-notice.mjs
  // CAPACITY_HEAD/CAPACITY_TAIL at DylanLIiii/opencode-antigravity-bridge def3d482).
  // Capacity is transient, so it rides the bounded retry instead of the
  // non-retryable fallback.
  const capacity = [
    '⚠ Our servers are experiencing high traffic right now, please try again in a minute. (UNAVAILABLE (code 503): No capacity available for model gemini-3.8-flash-high on the server)',
    '⚠ Our servers are experiencing high traffic right now, please try again in a minute.',
    'UNAVAILABLE (code 503): No capacity available for model gemini-3-pro on the server',
    'MODEL_CAPACITY_EXHAUSTED',
  ]
  for (const detail of capacity) {
    assert.equal(classifyAgyFailure(detail, 'AGY_EXIT'), 'RATE_LIMIT', detail)
  }
})

test('classifyAgyFailure makes long quota reset windows terminal but keeps short windows retryable', () => {
  // A window measured in hours cannot be crossed by the bounded retry (2-3
  // attempts, minutes — probe_retry_efficacy.mjs), so anything at or above
  // QUOTA_RESET_RETRY_CEILING_MS (1h) fails closed as QUOTA.
  const longWindows = [
    'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 96h12m27s.',
    'Individual quota reached. Resets in 92h.',
    'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 96h12m27s. AGY_ERROR: {short_error: RESOURCE_EXHAUSTED (code 429), status: RESOURCE_EXHAUSTED, error_code: 429, code_kind: http, retryable: true}',
    'RESOURCE_EXHAUSTED (code 429): quota exhausted, resets in 5h',
  ]
  for (const detail of longWindows) {
    assert.equal(classifyAgyFailure(detail, 'AGY_EXIT'), 'QUOTA', detail)
  }
  const shortWindows = [
    'Individual quota reached. Resets in 30m.',
    'Individual quota reached. Resets in 45s.',
    'Individual quota reached. Resets in 59m59s.',
    'Individual quota reached. Resets in 0s.',
  ]
  for (const detail of shortWindows) {
    assert.equal(classifyAgyFailure(detail, 'AGY_EXIT'), 'RATE_LIMIT', detail)
  }
  // Missing or unparseable duration keeps the pre-existing behavior: the
  // drained bucket stays bounded-retryable.
  const missingDuration = [
    'Individual quota reached. Please upgrade your subscription to increase your limits.',
    'Individual quota reached. Resets in soon.',
    'quota reached for gemini-3.8-flash-high',
  ]
  for (const detail of missingDuration) {
    assert.equal(classifyAgyFailure(detail, 'AGY_EXIT'), 'RATE_LIMIT', detail)
  }
})

test('AgyAdapter maps a non-end_turn ACP stop reason to AGY_STATUS', async () => {
  // ACP carries no error_message/result events: agy settles a prompt with a
  // stop reason, and anything other than end_turn is a failed turn.
  const adapter = new AgyAdapter({}, {
    acpTurn: async () => ({ sessionId: 'acp-session-1', created: true, stopReason: 'max_turn_requests' }),
  })
  await assert.rejects(
    async () => {
      for await (const _chunk of adapter.stream(request())) {}
    },
    error => error.code === 'AGY_STATUS',
  )
})

test('AgyAdapter logs the classified code without exposing raw agent detail', async () => {
  const logs = []
  const adapter = new AgyAdapter({}, {
    logger: record => logs.push(record),
    acpTurn: async () => ({ sessionId: 'acp-session-2', created: true, stopReason: 'refusal' }),
  })
  await assert.rejects(
    async () => {
      for await (const _chunk of adapter.stream(request())) {}
    },
    error => error.code === 'AGY_STATUS',
  )
  assert.equal(logs.at(-1)?.errorCode, 'AGY_STATUS')
  assert.equal(Object.hasOwn(logs.at(-1) ?? {}, 'stderr'), false)
})

test('AgyAdapter keeps the text a failed turn already streamed and parks the stop reason as a reasoning annotation', async () => {
  // Real shape from the seven failed turns on 2026-10-15: text streamed in full,
  // then the turn closed as a failure. Throwing here made the host roll the
  // stream back and replay the turn five times against the same broken context.
  const adapter = new AgyAdapter({}, {
    acpTurn: async requestValue => {
      requestValue.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'first half of the answer' } })
      requestValue.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: ' and the rest' } })
      return { sessionId: 'acp-session-3', created: true, stopReason: 'refusal' }
    },
  })
  const chunks = []
  for await (const chunk of adapter.stream(request())) chunks.push(chunk)
  const text = chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
  assert.equal(text, 'first half of the answer and the rest')
  const reasoning = chunks.filter(chunk => chunk.type === 'reasoning-delta').map(chunk => chunk.text).join('')
  assert.match(reasoning, /^\[agy 过程流\]\n\n\[agy finished with error\] refusal/)
  assert.equal(chunks.at(-1)?.type, 'finish')
  assert.equal(chunks.at(-1)?.reason.kind, 'stop')
})

test('AgyAdapter still throws when a failed turn delivered no text at all', async () => {
  // A bare failure with nothing streamed: no partial answer to keep, so the
  // host must see the error and decide whether to retry.
  const adapter = new AgyAdapter({}, {
    acpTurn: async () => ({ sessionId: 'acp-session-4', created: true, stopReason: 'refusal' }),
  })
  await assert.rejects(
    async () => {
      for await (const _chunk of adapter.stream(request())) {}
    },
    error => error.code === 'AGY_STATUS',
  )
})

test('AgyAdapter keeps timeout, abort, status, and empty-response codes stable', async () => {
  const cases = [
    {
      expected: 'TIMEOUT',
      acpTurn: async () => {
        throw new LlmError('AGY request exceeded the configured wall-clock timeout', 'TIMEOUT')
      },
    },
    {
      expected: 'ABORTED',
      acpTurn: async () => {
        const aborted = new Error('AGY request aborted by caller')
        aborted.name = 'AbortError'
        throw aborted
      },
    },
    {
      expected: 'AGY_STATUS',
      acpTurn: async () => ({ sessionId: 'acp-session-5', created: true, stopReason: 'refusal' }),
    },
    {
      expected: 'EMPTY_RESPONSE',
      acpTurn: async () => ({ sessionId: 'acp-session-6', created: true, stopReason: 'end_turn' }),
    },
  ]
  for (const item of cases) {
    const adapter = new AgyAdapter({}, { acpTurn: item.acpTurn })
    await assert.rejects(
      async () => {
        for await (const _chunk of adapter.stream(request())) {}
      },
      error => error.code === item.expected,
    )
  }
})

test('AgyAdapter delivers partial answer when the turn fails after streaming text', async () => {
  const adapter = new AgyAdapter({}, {
    acpTurn: async requestValue => {
      requestValue.onUpdate?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial text before timeout' } })
      throw new LlmError('AGY request exceeded the configured wall-clock timeout', 'TIMEOUT')
    },
  })
  const chunks = []
  for await (const chunk of adapter.stream(request())) chunks.push(chunk)
  const text = chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
  assert.equal(text, 'partial text before timeout')
  assert.equal(chunks.at(-1)?.type, 'finish')
  assert.equal(chunks.at(-1)?.reason.kind, 'stop')
})

test('parseAgyRetryAfterMs parses numeric seconds with optional units', () => {
  const now = 1_000_000
  assert.equal(parseAgyRetryAfterMs('retry-after: 30', now), 30_000)
  assert.equal(parseAgyRetryAfterMs('Retry-After 5m', now), 300_000)
  assert.equal(parseAgyRetryAfterMs('retry_after: 500ms', now), 500)
  assert.equal(parseAgyRetryAfterMs('  Retry-After: 2s  ', now), 2_000)
  // Units match case-insensitively; the capture keeps the source case, so the
  // multiplier has to normalise before comparing.
  assert.equal(parseAgyRetryAfterMs('Retry-After: 5M', now), 300_000)
  assert.equal(parseAgyRetryAfterMs('Retry-After: 5MS', now), 5)
})

test('parseAgyRetryAfterMs parses future HTTP-date and rejects expired ones', () => {
  const future = 'Fri, 01 Jan 2021 00:00:00 GMT'
  const now = Date.parse('Thu, 31 Dec 2020 23:00:00 GMT')
  assert.equal(parseAgyRetryAfterMs(`retry-after: ${future}`, now), 3_600_000)
  const after = Date.parse('Fri, 01 Jan 2021 00:00:01 GMT')
  assert.equal(parseAgyRetryAfterMs(`retry-after: ${future}`, after), null)
})

test('parseAgyRetryAfterMs returns null for missing or empty hints', () => {
  const now = 1_000_000
  assert.equal(parseAgyRetryAfterMs('no retry hint in this text', now), null)
  assert.equal(parseAgyRetryAfterMs('', now), null)
  assert.equal(parseAgyRetryAfterMs('   ', now), null)
})

test('parseAgyRetryAfterMs discards windows over the 24h cap', () => {
  const now = 1_000_000
  assert.equal(parseAgyRetryAfterMs('retry-after: 86401', now), null)
  assert.equal(parseAgyRetryAfterMs('retry-after: 86400', now), 86_400_000)
  assert.equal(MAX_RETRY_AFTER_MS, 86_400_000)
})

test('parseAgyRetryAfterMs discards non-positive windows', () => {
  // LlmError's providerRetryAfterMs contract is a positive finite number and its
  // constructor throws on 0, so a zero window has to read as "no hint" — a
  // `retry-after: 0` on the wire must not turn a classified error into a raw
  // constructor throw.
  const now = 1_000_000
  assert.equal(parseAgyRetryAfterMs('retry-after: 0', now), null)
  assert.equal(parseAgyRetryAfterMs('retry_after: 0ms', now), null)
  assert.equal(parseAgyRetryAfterMs('retry-after: 0.5', now), null)
  assert.equal(parseAgyRetryAfterMs('retry-after: Thu, 01 Jan 1970 00:16:40 GMT', now), null)
})
