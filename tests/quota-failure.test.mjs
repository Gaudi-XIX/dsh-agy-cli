// Covers src/web/quota-failure.ts: the classify order, the merge priority, the
// coarse /status mapping, the expired verdict and the nine user-facing strings.
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  QUOTA_FAILURE_PRIORITY,
  classifyQuotaFailure,
  combineQuotaFailures,
  httpStatusOf,
  isExpiredQuotaFailure,
  quotaErrorOf,
  quotaFailureMessage,
} from '../lib/web/quota-failure.js'

// ---- classifyQuotaFailure --------------------------------------------------

test('classify: 401 is unauthorized', () => {
  assert.equal(classifyQuotaFailure({ status: 401 }), 'unauthorized')
})

test('classify: 403 is forbidden', () => {
  assert.equal(classifyQuotaFailure({ status: 403 }), 'forbidden')
})

test('classify: 500 is upstream', () => {
  assert.equal(classifyQuotaFailure({ status: 500 }), 'upstream')
})

test('classify: 503 is upstream', () => {
  assert.equal(classifyQuotaFailure({ status: 503 }), 'upstream')
})

test('classify: 429 is network', () => {
  assert.equal(classifyQuotaFailure({ status: 429 }), 'network')
})

test('classify: a 200 with no error is a success', () => {
  assert.equal(classifyQuotaFailure({ status: 200 }), undefined)
})

test('classify: ETIMEDOUT is a timeout', () => {
  assert.equal(classifyQuotaFailure({ error: Object.assign(new Error('x'), { code: 'ETIMEDOUT' }) }), 'timeout')
})

test('classify: ENOTFOUND is a DNS failure', () => {
  assert.equal(classifyQuotaFailure({ error: Object.assign(new Error('x'), { code: 'ENOTFOUND' }) }), 'dns')
})

test('classify: EAI_AGAIN is a DNS failure', () => {
  assert.equal(classifyQuotaFailure({ error: Object.assign(new Error('x'), { code: 'EAI_AGAIN' }) }), 'dns')
})

test('classify: ECONNREFUSED means the proxy port is not listening', () => {
  assert.equal(classifyQuotaFailure({ error: Object.assign(new Error('x'), { code: 'ECONNREFUSED' }) }), 'proxy-unreachable')
})

test('classify: ECONNRESET is a plain network failure', () => {
  assert.equal(classifyQuotaFailure({ error: Object.assign(new Error('x'), { code: 'ECONNRESET' }) }), 'network')
})

test('classify: a CONNECT status message is proxy-connect', () => {
  assert.equal(classifyQuotaFailure({ error: new Error('Proxy CONNECT failed with status: 407') }), 'proxy-connect')
})

test('classify: a proxy CONNECT timeout is a timeout', () => {
  assert.equal(classifyQuotaFailure({ error: new Error('Proxy CONNECT timed out after 10000ms') }), 'timeout')
})

test('classify: a TLS handshake timeout is a timeout', () => {
  assert.equal(classifyQuotaFailure({ error: new Error('TLS handshake with the quota host timed out after 10000ms') }), 'timeout')
})

test('classify: an HTTPS stage timeout is a timeout', () => {
  assert.equal(classifyQuotaFailure({ error: new Error('HTTPS pa.googleapis.com timed out after 10000ms') }), 'timeout')
})

// ---- combineQuotaFailures -------------------------------------------------

test('combine: unauthorized outranks timeout', () => {
  assert.equal(combineQuotaFailures('unauthorized', 'timeout'), 'unauthorized')
})

test('combine: timeout outranks upstream', () => {
  assert.equal(combineQuotaFailures('timeout', 'upstream'), 'timeout')
})

test('combine: upstream outranks network', () => {
  assert.equal(combineQuotaFailures('upstream', 'network'), 'upstream')
})

test('combine: dns outranks timeout', () => {
  assert.equal(combineQuotaFailures('dns', 'timeout'), 'dns')
})

// ---- quotaErrorOf / isExpiredQuotaFailure ---------------------------------

test('quotaError: unauthorized stays unauthorized', () => {
  assert.equal(quotaErrorOf('unauthorized'), 'unauthorized')
})

test('quotaError: forbidden stays forbidden', () => {
  assert.equal(quotaErrorOf('forbidden'), 'forbidden')
})

test('quotaError: timeout stays timeout', () => {
  assert.equal(quotaErrorOf('timeout'), 'timeout')
})

test('quotaError: dns becomes network', () => {
  assert.equal(quotaErrorOf('dns'), 'network')
})

test('quotaError: upstream becomes network', () => {
  assert.equal(quotaErrorOf('upstream'), 'network')
})

test('quotaError: no failure becomes null', () => {
  assert.equal(quotaErrorOf(undefined), null)
})

test('expired: unauthorized counts as an expired login', () => {
  assert.equal(isExpiredQuotaFailure('unauthorized'), true)
})

test('expired: forbidden counts as an expired login', () => {
  assert.equal(isExpiredQuotaFailure('forbidden'), true)
})

test('expired: network does not count as expired', () => {
  assert.equal(isExpiredQuotaFailure('network'), false)
})

test('expired: no failure does not count as expired', () => {
  assert.equal(isExpiredQuotaFailure(undefined), false)
})

// ---- quotaFailureMessage --------------------------------------------------

test('message: unauthorized keeps the existing renewal hint verbatim', () => {
  assert.equal(quotaFailureMessage('unauthorized'), '登录已过期：发一条 AGY 消息即可自动刷新凭据')
})

test('message: forbidden names the 403 rejection', () => {
  assert.equal(quotaFailureMessage('forbidden'), '登录被上游拒绝（HTTP 403）：请确认账号状态与代理出口地区，必要时重新登录 AGY')
})

test('message: timeout names the 10 s budget', () => {
  assert.equal(quotaFailureMessage('timeout'), '额度查询超时：10 秒内未完成，请检查代理是否可达')
})

test('message: proxy-connect points at the proxy address and port', () => {
  assert.equal(quotaFailureMessage('proxy-connect'), '代理拒绝了 CONNECT 隧道：请核对系统代理地址与端口')
})

test('message: dns points at DNS or the proxy', () => {
  assert.equal(quotaFailureMessage('dns'), '域名解析失败：请检查 DNS 或代理设置')
})

test('message: proxy-unreachable points at the listening port', () => {
  assert.equal(quotaFailureMessage('proxy-unreachable'), '代理端口不可达：请确认代理已启动并监听该端口')
})

test('message: upstream points at 5xx', () => {
  assert.equal(quotaFailureMessage('upstream'), '上游服务返回 5xx：稍后重试')
})

test('message: network is the generic connectivity sentence', () => {
  assert.equal(quotaFailureMessage('network'), '网络异常：请检查代理与网络连接')
})

test('message: no failure keeps the existing ready sentence verbatim', () => {
  assert.equal(quotaFailureMessage(undefined), 'Windows Credential Manager (gemini:antigravity) 就绪')
})

// ---- helpers --------------------------------------------------------------

test('helpers: httpStatusOf reads the fetch layer key', () => {
  assert.equal(httpStatusOf(Object.assign(new Error('non-json'), { httpStatus: 502 })), 502)
})

test('helpers: the merge priority covers every kind once', () => {
  assert.equal(new Set(QUOTA_FAILURE_PRIORITY).size, QUOTA_FAILURE_PRIORITY.length)
  assert.equal(QUOTA_FAILURE_PRIORITY.length, 8)
})
