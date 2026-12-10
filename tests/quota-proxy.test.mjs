// Covers src/web/quota-proxy.ts: the WinINET parse rules, the env -> system ->
// direct priority chain, the two env seams, the 30 s cache, the one-line log and
// the credential redaction.
//
// Why this file exists: on Windows the panel used to read only HTTPS_PROXY. A
// user with Clash Verge's system proxy on and no proxy env vars got a direct
// connection that the proxy dropped, and the card said only "操作未完成。请重试。"。
// These cases pin the tier chain that replaced it, without touching a real
// registry or a real proxy.
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  QUOTA_PROXY_LOG_PREFIX,
  SYSTEM_PROXY_DISABLE_ENV,
  SYSTEM_PROXY_RAW_ENV,
  describeQuotaProxy,
  parseWinInetProxy,
  resetSystemProxyCache,
  resolveQuotaProxy,
  selectQuotaProxy,
  setQuotaProxyWarn,
} from '../lib/web/quota-proxy.js'

// The default sink would write one console.warn per verdict; tests only assert
// on the injected spy.
setQuotaProxyWarn(() => {})

const PROXY_ENVS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']

function clearProxyEnv() {
  for (const key of PROXY_ENVS) delete process.env[key]
  delete process.env[SYSTEM_PROXY_RAW_ENV]
  delete process.env[SYSTEM_PROXY_DISABLE_ENV]
  resetSystemProxyCache()
}

/** A system-proxy read as the reg query parser would produce it. */
function systemRead(enable, server) {
  return { settings: { enable, server }, via: 'raw' }
}

// ---- parseWinInetProxy -----------------------------------------------------

test('parse: a bare host:port with ProxyEnable=1 becomes an http proxy URL', () => {
  assert.deepEqual(parseWinInetProxy({ enable: '1', server: '127.0.0.1:12450' }), {
    url: 'http://127.0.0.1:12450/',
    reason: 'wininet-http',
  })
})

test('parse: ProxyEnable=0 disables the system proxy', () => {
  assert.deepEqual(parseWinInetProxy({ enable: '0', server: '127.0.0.1:12450' }), { reason: 'wininet-disabled' })
})

test('parse: an empty ProxyServer with ProxyEnable=1 is disabled, not invalid', () => {
  assert.deepEqual(parseWinInetProxy({ enable: '1', server: '' }), { reason: 'wininet-disabled' })
})

test('parse: the per-protocol form picks https over http', () => {
  assert.deepEqual(parseWinInetProxy({ enable: '1', server: 'http=127.0.0.1:8888;https=127.0.0.1:12450' }), {
    url: 'http://127.0.0.1:12450/',
    reason: 'wininet-http',
  })
})

test('parse: the per-protocol form falls back to http when https is absent', () => {
  assert.deepEqual(parseWinInetProxy({ enable: '1', server: 'http=127.0.0.1:8888' }), {
    url: 'http://127.0.0.1:8888/',
    reason: 'wininet-http',
  })
})

test('parse: a socks-only mapping is unsupported, not invalid', () => {
  assert.deepEqual(parseWinInetProxy({ enable: '1', server: 'socks=127.0.0.1:1080' }), {
    reason: 'wininet-unsupported',
  })
})

test('parse: an https mapping wins over a socks mapping in the same list', () => {
  assert.deepEqual(parseWinInetProxy({ enable: '1', server: 'socks=127.0.0.1:1080;https=127.0.0.1:12450' }), {
    url: 'http://127.0.0.1:12450/',
    reason: 'wininet-http',
  })
})

test('parse: a string that is not a host:port is invalid', () => {
  assert.deepEqual(parseWinInetProxy({ enable: '1', server: ':::' }), { reason: 'wininet-invalid' })
})

// ---- selectQuotaProxy ------------------------------------------------------

test('select: a usable env proxy wins with no fallbacks', () => {
  const resolution = selectQuotaProxy({ envProxy: 'http://127.0.0.1:7897', system: systemRead('1', '127.0.0.1:12450') })
  assert.equal(resolution.source, 'env')
  assert.equal(resolution.fallbacks.length, 0)
  assert.equal(resolution.reason, 'env-http')
})

test('select: an unusable env proxy records env-invalid and falls to WinINET', () => {
  const resolution = selectQuotaProxy({ envProxy: 'socks5://127.0.0.1:1080', system: systemRead('1', '127.0.0.1:12450') })
  assert.equal(resolution.source, 'wininet')
  assert.deepEqual([...resolution.fallbacks], ['env-invalid'])
  assert.equal(resolution.url, 'http://127.0.0.1:12450/')
})

test('select: an unreadable registry goes direct as wininet-unreadable', () => {
  const resolution = selectQuotaProxy({ envProxy: undefined, system: { failure: 'spawn' } })
  assert.equal(resolution.source, 'direct')
  assert.equal(resolution.reason, 'wininet-unreadable')
})

test('select: a disabled seam goes direct as wininet-skipped-disabled', () => {
  const resolution = selectQuotaProxy({ envProxy: undefined, system: { via: 'disabled' } })
  assert.equal(resolution.reason, 'wininet-skipped-disabled')
})

test('select: a skipped tier reports the caller-supplied reason', () => {
  const resolution = selectQuotaProxy({ envProxy: undefined, systemSkipped: 'wininet-skipped-non-windows' })
  assert.equal(resolution.reason, 'wininet-skipped-non-windows')
})

test('select: with no tier at all the verdict is direct/no-proxy', () => {
  const resolution = selectQuotaProxy({ envProxy: undefined, system: systemRead('0', '127.0.0.1:12450') })
  assert.equal(resolution.source, 'direct')
  assert.equal(resolution.reason, 'wininet-disabled')
  assert.deepEqual([...resolution.fallbacks], [])
})

// ---- DSH_AGY_SYSTEM_PROXY_RAW ---------------------------------------------

test('raw seam: enable=1 answers source=wininet with the injected host:port', async () => {
  clearProxyEnv()
  process.env[SYSTEM_PROXY_RAW_ENV] = '1|127.0.0.1:12450'
  const resolution = await resolveQuotaProxy()
  assert.deepEqual(
    { source: resolution.source, reason: resolution.reason, url: resolution.url },
    { source: 'wininet', reason: 'wininet-http', url: 'http://127.0.0.1:12450/' },
  )
  clearProxyEnv()
})

test('raw seam: enable=0 answers direct/wininet-disabled', async () => {
  clearProxyEnv()
  process.env[SYSTEM_PROXY_RAW_ENV] = '0|127.0.0.1:12450'
  const resolution = await resolveQuotaProxy()
  assert.deepEqual(
    { source: resolution.source, reason: resolution.reason },
    { source: 'direct', reason: 'wininet-disabled' },
  )
  clearProxyEnv()
})

test('raw seam: a socks mapping answers direct/wininet-unsupported', async () => {
  clearProxyEnv()
  process.env[SYSTEM_PROXY_RAW_ENV] = '1|socks=127.0.0.1:1080'
  const resolution = await resolveQuotaProxy()
  assert.deepEqual(
    { source: resolution.source, reason: resolution.reason },
    { source: 'direct', reason: 'wininet-unsupported' },
  )
  clearProxyEnv()
})

test('raw seam: a usable env proxy still wins over the system proxy', async () => {
  clearProxyEnv()
  process.env.HTTPS_PROXY = 'http://127.0.0.1:7897'
  process.env[SYSTEM_PROXY_RAW_ENV] = '1|127.0.0.1:12450'
  const resolution = await resolveQuotaProxy()
  assert.equal(resolution.source, 'env')
  assert.match(String(resolution.url), /7897/)
  clearProxyEnv()
})

// ---- DSH_AGY_SYSTEM_PROXY_DISABLE ----------------------------------------

test('disable seam: outranks the raw seam and skips the system tier', async () => {
  clearProxyEnv()
  process.env[SYSTEM_PROXY_DISABLE_ENV] = '1'
  process.env[SYSTEM_PROXY_RAW_ENV] = '1|127.0.0.1:12450'
  const resolution = await resolveQuotaProxy()
  assert.equal(resolution.source, 'direct')
  assert.equal(resolution.reason, 'wininet-skipped-disabled')
  clearProxyEnv()
})

// ---- cache / log ----------------------------------------------------------

test('cache: a second read within the TTL keeps the first reading', async () => {
  clearProxyEnv()
  process.env[SYSTEM_PROXY_RAW_ENV] = '1|127.0.0.1:1111'
  const first = await resolveQuotaProxy()
  process.env[SYSTEM_PROXY_RAW_ENV] = '1|127.0.0.1:2222'
  const second = await resolveQuotaProxy()
  assert.equal(first.url, 'http://127.0.0.1:1111/')
  assert.equal(second.url, 'http://127.0.0.1:1111/')
  clearProxyEnv()
})

test('cache: resetSystemProxyCache makes the next read pick up the new value', async () => {
  clearProxyEnv()
  process.env[SYSTEM_PROXY_RAW_ENV] = '1|127.0.0.1:1111'
  await resolveQuotaProxy()
  process.env[SYSTEM_PROXY_RAW_ENV] = '1|127.0.0.1:2222'
  resetSystemProxyCache()
  const resolution = await resolveQuotaProxy()
  assert.equal(resolution.url, 'http://127.0.0.1:2222/')
  clearProxyEnv()
})

test('log: the same verdict is logged once, prefixed for the host log', async () => {
  clearProxyEnv()
  const lines = []
  setQuotaProxyWarn((message) => lines.push(message))
  try {
    process.env[SYSTEM_PROXY_RAW_ENV] = '1|127.0.0.1:3333'
    await resolveQuotaProxy()
    await resolveQuotaProxy()
    assert.equal(lines.length, 1)
    assert.ok(lines[0].startsWith(QUOTA_PROXY_LOG_PREFIX), lines[0])
  } finally {
    setQuotaProxyWarn(() => {})
    clearProxyEnv()
  }
})

// ---- redaction -------------------------------------------------------------

test('redaction: describeQuotaProxy keeps host:port and drops userinfo', async () => {
  clearProxyEnv()
  process.env.HTTPS_PROXY = 'http://user:topsecret@127.0.0.1:7897'
  const resolution = await resolveQuotaProxy()
  const detail = describeQuotaProxy(resolution)
  assert.ok(!detail.includes('secret'), detail)
  assert.ok(!detail.includes('user:'), detail)
  assert.ok(detail.includes('127.0.0.1:7897'), detail)
  clearProxyEnv()
})
