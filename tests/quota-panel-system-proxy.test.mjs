// End-to-end: the quota card's transport verdict, from /status back to the socket.
//
// Why this file exists: unit tests can prove the tier chain and the classifier,
// but not that `fetchQuotas` actually uses the verdict it resolved and that
// `/status` reports it. The reported bug was exactly at that seam — the panel
// said "操作未完成。请重试。" on a Windows machine whose system proxy was on and
// whose HTTPS_PROXY was unset. Here the CONNECT is intercepted, so each case can
// assert which proxy we dialed and what the card would have said.
import assert from 'node:assert/strict'
import test from 'node:test'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import { setupWebRoutes } from '../lib/web/router.js'
import { resetSystemProxyCache } from '../lib/agy/quota-proxy.js'

// Same production seams as tests/quota-panel-daily.test.mjs: the credential comes
// from DSH_AGY_KEYRING_BLOB, so no keyring is read and no agy.exe is spawned.
process.env.DSH_AGY_KEYRING_BLOB = Buffer.from(
  JSON.stringify({ token: { access_token: 'system-proxy-test-token', expiry: '2999-01-01T00:00:00Z' } }),
).toString('base64')

const PROXY_ENVS = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']

// The system tier is a seam here, not the runner's real registry: the point is
// "did the fetch use the resolved proxy", which must hold on any machine.
let connectMode = 'ok'
let bodyMode = 'ok'
const connectSeen = []

function arrange({ raw, env, mode = 'ok', body = 'ok' }) {
  for (const key of PROXY_ENVS) delete process.env[key]
  delete process.env.DSH_AGY_SYSTEM_PROXY_DISABLE
  delete process.env.DSH_AGY_SYSTEM_PROXY_RAW
  if (env !== undefined) process.env.HTTPS_PROXY = env
  if (raw !== undefined) process.env.DSH_AGY_SYSTEM_PROXY_RAW = raw
  // The resolver caches for 30 s on purpose; a new scenario must not inherit the
  // previous one's answer.
  resetSystemProxyCache()
  connectMode = mode
  bodyMode = body
  connectSeen.length = 0
}

function interceptTransport() {
  const originalHttpRequest = http.request
  const originalHttpsRequest = https.request
  const originalConnect = tls.connect

  // CONNECT is what the proxy path dials first; record the address the panel
  // decided on and answer 200 (tunnel open) or 407 (proxy refuses the tunnel).
  http.request = (options) => {
    connectSeen.push({ host: options.host, port: options.port, path: options.path })
    const req = new EventEmitter()
    req.write = () => {}
    req.destroy = () => {}
    req.end = () => {
      setImmediate(() => {
        if (connectMode === 'reject-407') {
          const res = new EventEmitter()
          res.statusCode = 407
          req.emit('connect', res, { destroy() {} })
          return
        }
        const res = new EventEmitter()
        res.statusCode = 200
        const socket = new EventEmitter()
        socket.destroy = () => {}
        req.emit('connect', res, socket)
      })
    }
    return req
  }

  // The TLS handshake over the tunnel: succeed at once, the fixture has no peer.
  tls.connect = (options, callback) => {
    const socket = new EventEmitter()
    socket.destroy = () => {}
    setImmediate(() => callback())
    return socket
  }

  // The RPC over the tunnel. `body` decides the panel-visible verdict.
  https.request = (options, callback) => {
    const req = new EventEmitter()
    req.write = () => {}
    req.destroy = () => {}
    req.end = () => {
      setImmediate(() => {
        const res = new EventEmitter()
        if (bodyMode === 'unauthorized' || bodyMode === 'forbidden') {
          const code = bodyMode === 'unauthorized' ? 401 : 403
          res.statusCode = code
          callback(res)
          res.emit('data', Buffer.from(JSON.stringify({ error: { code } })))
          res.emit('end')
          return
        }
        res.statusCode = 200
        callback(res)
        // An empty `groups` list is the "summary answered" shape: no catalog
        // fallback is fetched and the panel renders zero buckets, not an error.
        res.emit('data', Buffer.from(JSON.stringify({ groups: [] })))
        res.emit('end')
      })
    }
    return req
  }

  return () => {
    http.request = originalHttpRequest
    https.request = originalHttpsRequest
    tls.connect = originalConnect
  }
}

function fakeWebServer() {
  const routes = new Map()
  return {
    port: 43117,
    host: '127.0.0.1',
    routes,
    register(route) {
      routes.set(route.path, route)
      return () => routes.delete(route.path)
    },
  }
}

// Minimal DSH 0.3 `connection` shape: mounted, with `admit`/`authentication`
// and without the removed 0.2 `requestRejection()`.
function fakeContext(webServer) {
  const services = {
    connection: { admit: () => ({ rejection: 401 }), authentication: { authenticate: () => ({ rejection: 401 }) } },
  }
  return {
    ...services,
    get(name) {
      return services[name]
    },
    inject(deps, cb) {
      if (deps.includes('webServer')) cb({ webServer })
    },
  }
}

function fakeRequest(method, path) {
  const req = new EventEmitter()
  req.method = method
  req.url = path
  req.headers = {}
  req.socket = { remoteAddress: '127.0.0.1' }
  setImmediate(() => req.emit('end'))
  return req
}

function fakeResponse() {
  const res = new EventEmitter()
  let statusCode = 200
  let body = ''
  res.writeHead = (status) => {
    statusCode = status
  }
  res.end = (chunk) => {
    if (chunk) body += chunk.toString()
    res.emit('finish')
  }
  return { res, get status() { return statusCode }, get json() { return JSON.parse(body) } }
}

function mount() {
  const ws = fakeWebServer()
  const dispose = setupWebRoutes(fakeContext(ws), { enabled: true, model: 'gemini-3.8-flash' })
  return { ws, dispose }
}

async function call(ws, path, method) {
  const route = ws.routes.get(path)
  assert.ok(route, `route ${path} is registered`)
  const resp = fakeResponse()
  await new Promise((resolve) => {
    resp.res.on('finish', resolve)
    route.handler(fakeRequest(method, path), resp.res)
  })
  assert.equal(resp.status, 200)
  return resp.json
}

async function refreshThenStatus(ws) {
  await call(ws, '/plugins/agy-cli/pool/refresh-quota', 'POST')
  return call(ws, '/plugins/agy-cli/status', 'GET')
}

// ---- case 1: the system proxy is dialed and the card is clean -------------

test('case 1: the WinINET tier opens the CONNECT and /status names it', async () => {
  arrange({ raw: '1|127.0.0.1:12450' })
  const restore = interceptTransport()
  try {
    const { ws, dispose } = mount()
    try {
      const json = await refreshThenStatus(ws)
      assert.equal(json.proxySource, 'wininet')
      assert.equal(json.proxyReason, 'wininet-http')
      assert.equal(json.quotaError, null)
      assert.equal(json.quotaErrorDetail, null)
      // The summary answered with `groups`, so the model-catalog fallback is
      // never dialed: one tunnel, one RPC.
      assert.equal(connectSeen.length, 1)
      assert.equal(connectSeen[0].host, '127.0.0.1')
      assert.equal(String(connectSeen[0].port), '12450')
      assert.equal(connectSeen[0].path, 'daily-cloudcode-pa.googleapis.com:443')
    } finally {
      dispose()
    }
  } finally {
    restore()
  }
})

// ---- case 2: a refused tunnel is its own verdict --------------------------

test('case 2: a 407 CONNECT is reported as proxy-connect, not as a dead login', async () => {
  arrange({ raw: '1|127.0.0.1:12450', mode: 'reject-407' })
  const restore = interceptTransport()
  // No host logger on the fake context, so the sink falls back to console.warn:
  // capture it to prove the failure line that the log channel now carries.
  const logged = []
  const originalWarn = console.warn
  console.warn = (message) => { logged.push(String(message)) }
  try {
    const { ws, dispose } = mount()
    try {
      const json = await refreshThenStatus(ws)
      assert.equal(json.quotaErrorDetail, 'proxy-connect')
      assert.equal(json.quotaError, 'network')
      assert.equal(json.auth.phase, 'signed_in')
      // The verdict is now on the log channel too, not only in /status: exactly
      // one deduped line naming the kind, the /status detail and the endpoint.
      const failureLines = logged.filter((line) => line.includes('[agy-cli] quota failed:'))
      assert.equal(failureLines.length, 1, `expected one failure line, got: ${JSON.stringify(logged)}`)
      assert.match(failureLines[0], /\bkind=proxy-connect\b/)
      assert.match(failureLines[0], /\bdetail=proxy-connect\b/)
      assert.match(failureLines[0], /\bproxy=127\.0\.0\.1:12450\b/)
    } finally {
      dispose()
    }
  } finally {
    console.warn = originalWarn
    restore()
  }
})

// ---- case 3 / 4: 401 and 403 must not read the same ------------------------

test('case 3: a 401 body is an expired login with the renewal hint', async () => {
  arrange({ raw: '1|127.0.0.1:12450', body: 'unauthorized' })
  const restore = interceptTransport()
  try {
    const { ws, dispose } = mount()
    try {
      const json = await refreshThenStatus(ws)
      assert.equal(json.quotaErrorDetail, 'unauthorized')
      assert.equal(json.quotaError, 'unauthorized')
      assert.equal(json.auth.phase, 'expired')
      assert.ok(json.auth.message.includes('登录已过期'), json.auth.message)
    } finally {
      dispose()
    }
  } finally {
    restore()
  }
})

test('case 4: a 403 body is a rejection and says so, without the renewal hint', async () => {
  arrange({ raw: '1|127.0.0.1:12450', body: 'forbidden' })
  const restore = interceptTransport()
  try {
    const { ws, dispose } = mount()
    try {
      const json = await refreshThenStatus(ws)
      assert.equal(json.quotaErrorDetail, 'forbidden')
      assert.equal(json.quotaError, 'forbidden')
      assert.equal(json.auth.phase, 'expired')
      assert.ok(json.auth.message.includes('403'), json.auth.message)
      assert.ok(json.auth.message.includes('拒绝'), json.auth.message)
      assert.ok(!json.auth.message.includes('登录已过期'), json.auth.message)
    } finally {
      dispose()
    }
  } finally {
    restore()
  }
})

// ---- case 5: an explicit env proxy still wins (negative guard) ------------

test('case 5: HTTPS_PROXY overrides the system tier and is the address dialed', async () => {
  arrange({ raw: '1|127.0.0.1:12450', env: 'http://127.0.0.1:7897' })
  const restore = interceptTransport()
  try {
    const { ws, dispose } = mount()
    try {
      const json = await refreshThenStatus(ws)
      assert.equal(json.proxySource, 'env')
      assert.equal(json.proxyReason, 'env-http')
      assert.equal(String(connectSeen[0].port), '7897')
    } finally {
      dispose()
    }
  } finally {
    restore()
  }
})

test('cleanup: the scenarios leave no proxy env behind', () => {
  arrange({})
  for (const key of PROXY_ENVS) assert.equal(process.env[key], undefined, key)
  assert.equal(process.env.DSH_AGY_SYSTEM_PROXY_RAW, undefined)
})
