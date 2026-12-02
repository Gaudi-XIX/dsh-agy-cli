/**
 * The MCP endpoint identity is generated in exactly one place.
 *
 * Behaviour (T3-a/T3-b) proves the resolver and mountMcpEndpoint agree; source
 * text assertions prove no second generation site came back. Both layers are
 * needed: a duplicated randomBytes pair elsewhere would keep the behaviour
 * tests green while re-introducing the drift this change removes.
 *
 * A supplied identity keeps its identity: the bridge reuses the same object
 * across rebuilds and tests/mcp-bridge-stability.test.mjs asserts reference
 * equality on it.
 */
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { mountMcpEndpoint, resolveMcpEndpointIdentity } from '../lib/mcp/endpoint.js'

const ENDPOINT_OPTIONS = {
  serverName: 'dsh',
  serverVersion: '0.0.0',
  instructions: '',
  listTools: async () => [],
  callTool: async () => ({ content: [] }),
}

const TOKEN_RE = /^[0-9a-f]{64}$/
const SEGMENT_RE = /^[0-9a-f]{32}$/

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

function readSource(relativePath) {
  return readFileSync(fileURLToPath(new URL(relativePath, import.meta.url)), 'utf8')
}

function countOccurrences(text, needle) {
  return text.split(needle).length - 1
}

const endpointSource = readSource('../src/mcp/endpoint.ts')
const bridgeSource = readSource('../src/mcp/bridge.ts')

test('resolveMcpEndpointIdentity returns the same reference it was given', () => {
  const identity = { token: 'a'.repeat(64), routeSegment: 'b'.repeat(32) }
  assert.strictEqual(resolveMcpEndpointIdentity(identity), identity)
})

test('resolveMcpEndpointIdentity generates both fields when called without one', () => {
  const first = resolveMcpEndpointIdentity()
  const second = resolveMcpEndpointIdentity()
  assert.match(first.token, TOKEN_RE)
  assert.match(first.routeSegment, SEGMENT_RE)
  assert.notEqual(first.token, second.token)
  assert.notEqual(first.routeSegment, second.routeSegment)
})

test('mountMcpEndpoint mounts the generated identity it reports', () => {
  const webServer = fakeWebServer()
  const endpoint = mountMcpEndpoint(webServer, { ...ENDPOINT_OPTIONS })
  const paths = [...webServer.routes.keys()]
  assert.equal(paths.length, 1)
  const [path] = paths
  assert.match(path, /^\/api\/dsh-agy-cli\/mcp\/[0-9a-f]{32}$/)
  assert.equal(path, '/api/dsh-agy-cli/mcp/' + path.slice(path.lastIndexOf('/') + 1))
  assert.match(endpoint.token, TOKEN_RE)
  assert.equal(endpoint.url, 'http://127.0.0.1:43117' + path)
  endpoint.dispose()
  assert.equal(webServer.routes.size, 0)
})

test('mountMcpEndpoint uses a supplied identity verbatim', () => {
  const webServer = fakeWebServer()
  const identity = { token: 'c'.repeat(64), routeSegment: 'd'.repeat(32) }
  const endpoint = mountMcpEndpoint(webServer, { ...ENDPOINT_OPTIONS, identity })
  assert.deepEqual([...webServer.routes.keys()], ['/api/dsh-agy-cli/mcp/' + identity.routeSegment])
  assert.equal(endpoint.token, identity.token)
  endpoint.dispose()
})

test('bridge.ts delegates every identity fallback to the shared resolver', () => {
  assert.equal(countOccurrences(bridgeSource, 'randomBytes('), 0)
  assert.equal(countOccurrences(bridgeSource, 'resolveMcpEndpointIdentity(options.identity)'), 2)
  assert.equal(countOccurrences(endpointSource, 'resolveMcpEndpointIdentity(options.identity)'), 1)
})

test('endpoint.ts is the only file that generates identity material', () => {
  assert.equal(
    countOccurrences(endpointSource, "token: randomBytes(32).toString('hex')")
      + countOccurrences(bridgeSource, "token: randomBytes(32).toString('hex')"),
    1,
  )
  assert.equal(
    countOccurrences(endpointSource, "routeSegment: randomBytes(16).toString('hex')")
      + countOccurrences(bridgeSource, "routeSegment: randomBytes(16).toString('hex')"),
    1,
  )
  assert.equal(countOccurrences(endpointSource, 'randomBytes('), 3)
})

test('the resolver exported by endpoint.ts is the one the bridge imports', () => {
  assert.equal(countOccurrences(endpointSource, 'export function resolveMcpEndpointIdentity('), 1)
  assert.match(bridgeSource, /import \{[^}]*resolveMcpEndpointIdentity[^}]*\} from '\.\/endpoint\.js'/)
})
