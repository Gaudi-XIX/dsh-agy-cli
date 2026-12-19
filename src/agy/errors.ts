import { CONTEXT_WINDOW_EXCEEDED_CODE, QUOTA_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm'
import { redactText } from './redact.js'

// Retry-After parsing rewritten in TypeScript after the MIT-licensed reference
// implementation `upstream-error.mjs` from
// https://github.com/DylanLIiii/opencode-antigravity-bridge (absorbed, not copied).
/** Upper bound on an upstream Retry-After window we are willing to trust. */
export const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000

// Numeric form: `retry-after: 30`, `Retry-After 5m`, `retry_after: 500ms`.
const RETRY_AFTER_SECONDS_RE = /retry[ _-]*after(?:\s*[:=]\s*|\s+)(\d{1,9})(ms|s|m)?\b/i
// HTTP-date form (IMF-fixdate, RFC 7231): `Retry-After: Fri, 01 Jan 2021 00:00:00 GMT`.
const RETRY_AFTER_HTTP_DATE_RE = /retry[ _-]*after(?:\s*[:=]\s*|\s+)([A-Za-z]{3}, \d{1,2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT)/i

function boundedRetryAfterMs(ms: number): number | null {
  // Over the cap (or otherwise not a trustworthy positive integer) the value is
  // discarded, not truncated: a fabricated 24h cap would invent a window the
  // upstream never gave, and the host falls back to its default backoff instead.
  // Zero is discarded for the same reason: LlmError's providerRetryAfterMs
  // contract is a positive finite number (its constructor throws on 0), so a
  // `retry-after: 0` hint must degrade to "no hint" instead of replacing the
  // classified error with a raw constructor throw.
  if (!Number.isSafeInteger(ms) || ms <= 0 || ms > MAX_RETRY_AFTER_MS) return null
  return ms
}

/**
 * Extract the Retry-After window (in ms) from upstream error detail, or null.
 * Accepts a numeric form (seconds by default, optional `ms`/`s`/`m` unit) and
 * an IMF-fixdate HTTP-date form (expired dates yield null). Output is a number
 * only — the input detail is never echoed back.
 */
export function parseAgyRetryAfterMs(detail: string, nowMs: number): number | null {
  const value = detail.trim().slice(0, 2_048)
  if (value.length === 0) return null
  const numeric = RETRY_AFTER_SECONDS_RE.exec(value)
  if (numeric) {
    const [, digits, unit] = numeric
    const amount = Number(digits)
    // The regex matches the unit case-insensitively but captures the source
    // text, so normalise it before the comparison: `Retry-After: 5M` is five
    // minutes, and `5MS` is five milliseconds, not five seconds.
    const normalisedUnit = (unit ?? 's').toLowerCase()
    const multiplier = normalisedUnit === 'ms' ? 1 : normalisedUnit === 'm' ? 60_000 : 1_000
    return boundedRetryAfterMs(amount * multiplier)
  }
  const httpDate = RETRY_AFTER_HTTP_DATE_RE.exec(value)
  if (httpDate) {
    const timestamp = Date.parse(httpDate[1] ?? '')
    if (Number.isNaN(timestamp) || timestamp < nowMs) return null
    return boundedRetryAfterMs(timestamp - nowMs)
  }
  return null
}

/** Stable provider-neutral codes emitted after classifying AGY text/status details. */
export type AgyClassifiedErrorCode =
  | typeof CONTEXT_WINDOW_EXCEEDED_CODE
  | typeof QUOTA_EXCEEDED_CODE
  | 'AUTH'
  | 'RATE_LIMIT'
  | 'MODEL_NOT_FOUND'
  | 'AGY_AGENT_MISSING'
  | 'AGY_STATUS'
  | 'AGY_EXIT'
  | 'TRANSPORT'

// Billing/account-level failure wording: no amount of waiting helps, the caller
// must stop and surface it. Kept separate from the drained-bucket pattern below
// because the two deserve opposite treatment (fail-closed vs bounded retry).
// The quota arm needs a state word next to `quota`: the generic `Resource has
// been exhausted (e.g. check quota)` notice carries the bare word only as a
// debugging hint, and treating it as a billing failure is what made a transient
// 429 terminal (see GENERIC_RESOURCE_EXHAUSTED below).
const ACCOUNT_QUOTA_WORDS = /quota\b(?:\s+\w+){0,4}\s+(?:exceeded|exhausted|reached)|credit|balance|billing|budget|usage\s+limit|limit\s+(?:exceeded|reached)/i;

// Wording that means "the 5h/weekly bucket is drained" rather than a billing
// failure. The distinction is load-bearing: a drained bucket is retryable (it
// sits on a boundary value where ~1 in 5 attempts succeeds, and the window
// resets on its own), while a billing failure never clears by waiting.
//   "Individual quota reached. … Resets in 96h12m27s"   → bucket drained; a long window makes it terminal (QUOTA_RESET_RETRY_CEILING_MS below)
//   "Resource has been exhausted (e.g. check quota)."   → burst/rate limit, no reset hint
// Peer references (same rule, independently derived):
//   OmniRoute open-sse/services/antigravity429Engine.ts  QUOTA_EXHAUSTED_KEYWORDS
//     = ['quota_exhausted','quota exhausted','quota reached','enable overages','individual quota']
//     plus `/\breset\s+(?:after|in)\s+0s\b/` → rate_limited
//   chaos-03x dsh-agy src/runtime/classify.ts:93-119     QUOTA_EXHAUSTED_KEYWORDS
// Deliberately narrow: `limit\s+(?:exceeded|reached)` needs a neighbouring word
// that ties it to a window (quota/usage/weekly/5-hour) so that
// "billing budget limit reached" stays a billing failure. Over-broad matching
// produced ghost cooldowns in agy-link (repo_amlyczz__dsh-agy-link
// src/common/types.ts:320).
const DRAINED_QUOTA_WORDS = /(?:quota|usage|weekly|5[-\s]?hour)[-\s]*(?:limit|limits)\s+(?:reached|exceeded)|limit\s+(?:reached|exceeded)\s+(?:for|on)\s+(?:quota|usage|weekly|5[-\s]?hour)|individual\s+quota|quota\s+(?:reached|exhausted)|out\s+of\s+quota|insufficient\s+quota/i
const RESETS_IMMEDIATELY = /\breset\s+(?:after|in)\s+0s\b/i

// Generic admission-control notice: AGY emits
// `RESOURCE_EXHAUSTED (code 429): Resource has been exhausted (e.g. check quota).`
// for a transient 429 as well as for a drained bucket. It names no bucket and no
// reset window, so the `e.g. check quota` tail is advice, not evidence — the
// terminal decision above needs a concrete phrase. Retryable by design, and
// checked after the drained branch so an explicit quota phrase still wins.
// Peer reference: AlaIchhe/dsh-antigravity-acp 7ed72377 splits the same two
// classes on a live 429 (docs/claims.md #73 there).
const GENERIC_RESOURCE_EXHAUSTED = /\bresource\s+has\s+been\s+exhausted\b/i

// Longest quota-reset window a bounded retry can plausibly cross. The drained
// bucket recovers within a handful of attempts over minutes (probe_retry_efficacy.mjs:
// 5/5 rounds recovered, 2-3 attempts each — see the classifyAgyFailure comment), so
// a window measured in hours is unreachable and retrying inside it is pure token
// burn. One hour sits an order of magnitude above that observed minute-scale
// recovery and below every long window seen in the field (5h in the tests,
// 92-96h in the header comment).
export const QUOTA_RESET_RETRY_CEILING_MS = 60 * 60 * 1000

// `Resets in 96h12m27s`, `resets after 5h`, `Resets in 30m` — h/m/s components
// are each optional; an empty capture (no duration at all) means "unparseable"
// and the caller keeps the pre-existing behavior.
const RESETS_IN_DURATION_RE = /\bresets?\s+(?:in|after)\s+((?:\d+h)?(?:\d+m)?(?:\d+s)?)\b/i

function parseQuotaResetMs(detail: string): number | null {
  const raw = RESETS_IN_DURATION_RE.exec(detail)?.[1]
  if (raw === undefined || raw.length === 0) return null
  const hours = /(\d+)h/i.exec(raw)
  const minutes = /(\d+)m/i.exec(raw)
  const seconds = /(\d+)s/i.exec(raw)
  return Number(hours?.[1] ?? 0) * 3_600_000 + Number(minutes?.[1] ?? 0) * 60_000 + Number(seconds?.[1] ?? 0) * 1_000
}

// agy's server-side capacity notice: head "⚠ Our servers are experiencing high
// traffic right now, please try again in a minute." and tail " (UNAVAILABLE
// (code 503): No capacity available for model X on the server)". The upstream
// peer agent-notice.mjs (DylanLIiii/opencode-antigravity-bridge, def3d482) matches
// both ends verbatim; here one regex covers either end because classifyAgyFailure
// sees the whole stderr slice, not a line stream. Retryable by design: the notice
// itself says to try again in a minute.
const MODEL_CAPACITY_WORDS = /servers\s+are\s+experiencing\s+high\s+traffic|\bUNAVAILABLE\s+\(code\s+503\):\s*No\s+capacity\s+available\s+for\s+model|\bMODEL_CAPACITY_EXHAUSTED\b/i

// A Google-side account ineligibility: agy prints `Account ineligible: Your current
// account is not eligible for Antigravity. Verify your account to continue.`
// (server_oauth.go:187) or the 403 body's VALIDATION_REQUIRED, then shuts its language
// server down within milliseconds. The words are deliberately narrow: a bare
// `eligibility` or `EOF` also appears in the transient "Print mode: eligibility check
// failed: … loadCodeAssist: EOF" flake, which must stay retryable.
const ACCOUNT_INELIGIBILITY_WORDS = /account\s+ineligible|account\s+is\s+not\s+eligible|not\s+eligible\s+for\s+this\s+service|verify\s+your\s+account\s+to\s+continue|validation_required/i

/**
 * Classify observed AGY status/stderr/error-event detail. This is deliberately
 * conservative: unknown text keeps the caller-supplied fallback code.
 *
 * Note the ordering is load-bearing for 429s. AGY emits
 * `RESOURCE_EXHAUSTED (code 429)` for both a drained 5h/weekly bucket and a
 * transient burst limit; only the drained form names a reset far in the future.
 * The drained form is reported as RATE_LIMIT so the bounded retry in
 * `dsh-llm-retry` can re-issue the turn — live probes showed the bucket sits on
 * a boundary value where 1 in 5 attempts succeeds (probe_retry_efficacy.mjs:
 * 5/5 rounds recovered, 2-3 attempts each), while a 92-96h reset means retrying
 * beyond a few attempts is pure token burn (long windows are terminal — see
 * QUOTA_RESET_RETRY_CEILING_MS). The generic `Resource has been exhausted`
 * notice and the server-busy/no-capacity 503 notice are classified right after
 * the drained bucket, before the generic 429 check; the drained/429 order above
 * is unchanged.
 */
export function classifyAgyFailure(detail: string, fallback: string): string {
  const value = detail.trim().slice(0, 2_048)
  if (value.length === 0) return fallback
  if (/(?:context(?:\s+window)?|prompt|input).{0,48}(?:too\s+(?:long|large)|exceed|maximum|limit)|(?:maximum|limit).{0,48}(?:context|prompt|input)/i.test(value)) {
    return CONTEXT_WINDOW_EXCEEDED_CODE
  }
  if (ACCOUNT_QUOTA_WORDS.test(value) && !DRAINED_QUOTA_WORDS.test(value)) {
    return QUOTA_EXCEEDED_CODE
  }
  // A drained-bucket 429 whose reset window is hours away is terminal: no
  // bounded retry can cross it (QUOTA_RESET_RETRY_CEILING_MS rationale above).
  if (DRAINED_QUOTA_WORDS.test(value)) {
    const resetMs = parseQuotaResetMs(value)
    if (resetMs !== null && resetMs >= QUOTA_RESET_RETRY_CEILING_MS) return QUOTA_EXCEEDED_CODE
    // A drained-bucket 429 that promises an immediate reset is really a burst limit.
    if (!RESETS_IMMEDIATELY.test(value)) return 'RATE_LIMIT'
  }
  // Generic resource exhaustion carries no quota phrase and no reset window, so
  // it is a burst limit: let the bounded retry re-issue the turn.
  if (GENERIC_RESOURCE_EXHAUSTED.test(value)) return 'RATE_LIMIT'
  // Server-busy / no-capacity 503: transient by nature, so it rides the same
  // bounded retry as a burst rate limit.
  if (MODEL_CAPACITY_WORDS.test(value)) return 'RATE_LIMIT'
  // Terminal by nature: the account itself is ineligible, so retrying cannot fix it.
  // Checked before the transport words below because the 403 body also carries
  // `retryability`/EOF-shaped trailers that would otherwise swallow it.
  if (ACCOUNT_INELIGIBILITY_WORDS.test(value)) return 'AUTH'
  if (/(?:rate\s*limit|too\s+many\s+requests|throttl|\b429\b)/i.test(value)) return 'RATE_LIMIT'
  // Transport-layer flakes: the local proxy or the upstream edge cuts the
  // connection mid-request. AGY itself labels these `"retryable": true` in its
  // AGY_ERROR trailer; honoring that keeps a transient blip from killing the
  // whole turn (observed: `wsarecv`/`EOF` against 127.0.0.1:12450 on exit 3).
  if (/"retryable"\s*:\s*true/i.test(value)) return 'TRANSPORT'
  if (/\bEOF\b|wsarecv|forcibly\s+closed|connection\s+(?:reset|aborted|closed)|broken\s+pipe|EPIPE|ECONNRESET|stream\s+was\s+interrupted/i.test(value)) {
    return 'TRANSPORT'
  }
  if (/subscriber\s+fell\s+behind\s+updates|killing\s+slow\s+subscriber/i.test(value)) return 'TRANSPORT'
  if (/conversation\s+update\s+stream\s+lost/i.test(value)) return 'TRANSPORT'
  if (/(?:model|deployment).{0,48}(?:not\s+found|unknown|invalid|unavailable|does\s+not\s+exist)|no\s+such\s+model/i.test(value)) {
    return 'MODEL_NOT_FOUND'
  }
  if (/(?:agent|profile).{0,48}(?:not\s+found|unknown|missing|invalid)/i.test(value)) return 'AGY_AGENT_MISSING'
  if (/(?:unauthori[sz]ed|not\s+authenticated|authentication|login|sign[\s-]+in|invalid\s+credential|expired\s+token|invalid\s+token|access\s+denied|forbidden)/i.test(value)) {
    return 'AUTH'
  }
  return fallback
}

/** Keep user-facing failure text bounded and redacted; structured logs use only the code. */
export function safeAgyFailureMessage(prefix: string, detail: string | undefined): string {
  const safeDetail = detail === undefined ? '' : redactText(detail.trim(), 512)
  return safeDetail.length === 0 ? prefix : `${prefix}: ${safeDetail}`
}

/** Longest stderr excerpt attached to a launch-failure error message. */
const SPAWN_STDERR_DETAIL_MAX_LENGTH = 200

/**
 * Redacted single-line stderr excerpt for process-launch failures. AGY writes
 * its fatal reason last, so the last non-empty line wins; an empty stderr
 * yields undefined so callers can omit the field entirely.
 */
export function spawnStderrDetail(stderr: string, max = SPAWN_STDERR_DETAIL_MAX_LENGTH): string | undefined {
  const lines = stderr.split(/\r?\n/).map(line => line.trim()).filter(line => line.length > 0)
  const chosen = lines.at(-1)
  if (chosen === undefined) return undefined
  return redactText(chosen, max)
}

/**
 * First line of `detail` naming a permanent account ineligibility, redacted and bounded
 * to the same 200-character excerpt spawnStderrDetail keeps. The first hit wins because
 * agy prints the reason once, immediately before it shuts the language server down.
 */
export function accountIneligibilityLine(detail: string): string | undefined {
  for (const line of detail.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed.length === 0 || !ACCOUNT_INELIGIBILITY_WORDS.test(trimmed)) continue
    return redactText(trimmed, 200)
  }
  return undefined
}
