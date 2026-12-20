import assert from 'node:assert/strict'
import test from 'node:test'
import {
  parseProviderCatalog,
  providerCatalogResult,
  peekProviderModelWindows,
  providerWindowFor,
  applyProviderWindows,
  providerModelWindows,
  fetchProviderModelWindows,
  PROVIDER_WINDOW_TTL_MS,
} from '../lib/agy/model-windows.js'
import { applyProviderContextWindow, modelsMissingContextWindow, resolveModelCatalog } from '../lib/provider/config.js'

test('parseProviderCatalog maps one window per base id and takes the largest tier', () => {
  const windows = parseProviderCatalog({
    models: {
      'gemini-4-hydrogen-high': { maxTokens: 1048576, maxOutputTokens: 65536 },
      'gemini-4-hydrogen-low': { maxTokens: 1048576, maxOutputTokens: 65536 },
      'gemini-4-hydrogen-tiered-high': { maxTokens: 1048576 },
      'gemini-3.8-flash-tiered': { maxTokens: 1048576 },
      'no-window-model': {},
      'zero-window': { maxTokens: 0 },
    },
  })
  const byId = new Map(windows.map(entry => [entry.id, entry.contextWindow]))
  assert.equal(byId.get('gemini-4-hydrogen'), 1048576)
  assert.equal(byId.get('gemini-4-hydrogen-tiered'), 1048576)
  assert.equal(byId.get('gemini-3.8-flash-tiered'), 1048576)
  assert.equal(byId.has('no-window-model'), false)
  assert.equal(byId.has('zero-window'), false)
  assert.equal(parseProviderCatalog({}).length, 0)
  assert.equal(parseProviderCatalog(null).length, 0)
})

test('providerWindowFor resolves by base id and accepts the tiered catalog id', () => {
  const windows = new Map([
    ['gemini-4-hydrogen', 1048576],
    ['gemini-3.8-flash-tiered', 1048576],
  ])
  assert.equal(providerWindowFor('gemini-4-hydrogen-high', windows), 1048576)
  assert.equal(providerWindowFor('gemini-4-hydrogen', windows), 1048576)
  assert.equal(providerWindowFor('gemini-3.8-flash', windows), 1048576)
  assert.equal(providerWindowFor('gemini-3.1-pro', windows), undefined)
})

test('applyProviderContextWindow lets the provider value override the configured one', () => {
  const { visible } = resolveModelCatalog(
    [
      { id: 'gemini-4-hydrogen', contextWindow: 1000000 },
      { id: 'gemini-3.1-pro', contextWindow: 1000000 },
      { id: 'gemini-unknown' },
    ],
    [],
  )
  const merged = applyProviderContextWindow(visible, new Map([['gemini-4-hydrogen', 1048576]]))
  const byId = new Map(merged.map(entry => [entry.id, entry.contextWindow]))
  assert.equal(byId.get('gemini-4-hydrogen'), 1048576)
  assert.equal(byId.get('gemini-3.1-pro'), 1000000)
  assert.equal(byId.get('gemini-unknown'), undefined)
})

test('applyProviderWindows reads the cache only, so a cold cache changes nothing', async () => {
  const { visible } = resolveModelCatalog([{ id: 'gemini-4-hydrogen' }], [])
  assert.deepEqual(peekProviderModelWindows().size, 0)
  const out = await applyProviderWindows(visible)
  assert.equal(out[0].contextWindow, undefined)
})

test('applyProviderContextWindow resolves the tiered catalog id, so the panel and the switch agree', () => {
  const windows = new Map([['gemini-3.8-flash-tiered', 1048576]])
  const { visible } = resolveModelCatalog([{ id: 'gemini-3.8-flash' }], [])
  const merged = applyProviderContextWindow(visible, windows)
  assert.equal(merged[0].contextWindow, 1048576)
  assert.deepEqual(modelsMissingContextWindow(merged), [])
  assert.equal(providerWindowFor('gemini-3.8-flash', windows), 1048576)
})

test('providerModelWindows serves one fetch per TTL and reopens it afterwards', async () => {
  let calls = 0
  let clock = 1_000_000
  const fetch = async () => {
    calls += 1
    return { windows: [{ id: 'windowed-model', contextWindow: 1048576 }] }
  }
  const first = await providerModelWindows({ force: true, fetch, now: () => clock })
  assert.equal(calls, 1)
  assert.equal(first.windows.get('windowed-model'), 1048576)
  clock += PROVIDER_WINDOW_TTL_MS - 1
  const reused = await providerModelWindows({ fetch, now: () => clock })
  assert.equal(calls, 1, 'inside the TTL the cached catalog is served')
  assert.equal(reused, first)
  clock += 1
  const refetched = await providerModelWindows({ fetch, now: () => clock })
  assert.equal(calls, 2, 'the TTL reopens at the boundary, not never')
  assert.notEqual(refetched, first)
})

test('providerModelWindows joins a fetch already in flight instead of starting another', async () => {
  let calls = 0
  let release = () => {}
  const gate = new Promise((resolve) => { release = resolve })
  const fetch = async () => {
    calls += 1
    await gate
    return { windows: [{ id: 'joined-model', contextWindow: 200000 }] }
  }
  const first = providerModelWindows({ force: true, fetch, now: () => 5_000_000 })
  const second = providerModelWindows({ fetch, now: () => 5_000_000 })
  release()
  const [a, b] = await Promise.all([first, second])
  assert.equal(calls, 1, 'the second caller shares the first fetch')
  assert.equal(a, b)
  assert.equal(b.windows.get('joined-model'), 200000)
})

test('a failed fetch degrades to no windows and keeps that answer inside the TTL', async () => {
  const failing = async () => { throw new Error('quota proxy unreachable') }
  const failed = await providerModelWindows({ force: true, fetch: failing, now: () => 9_000_000 })
  assert.equal(failed.windows.size, 0)
  assert.equal(failed.error, 'quota proxy unreachable')
  let calls = 0
  const fetch = async () => {
    calls += 1
    return { windows: [{ id: 'late-model', contextWindow: 1 }] }
  }
  const reused = await providerModelWindows({ fetch, now: () => 9_000_000 + PROVIDER_WINDOW_TTL_MS - 1 })
  assert.equal(calls, 0, 'a recorded failure is not retried inside the TTL')
  assert.equal(reused.error, 'quota proxy unreachable')
  assert.equal(peekProviderModelWindows().size, 0)
})

test('fetchProviderModelWindows reports a missing token instead of throwing', async () => {
  const result = await fetchProviderModelWindows({ token: '' })
  assert.deepEqual([...result.windows], [])
  assert.equal(result.error, 'no access token in keyring')
})

test('providerCatalogResult reports a payload without windows as an error, not an empty success', () => {
  const empty = 'provider catalog carried no model with a context window'
  assert.equal(providerCatalogResult({ models: {} }).error, empty)
  assert.equal(providerCatalogResult({ models: { 'gemini-4-hydrogen': {} } }).error, empty)
  const carried = providerCatalogResult({ models: { 'gemini-4-hydrogen-high': { maxTokens: 1048576 } } })
  assert.equal(carried.error, undefined)
  assert.equal(carried.windows[0].id, 'gemini-4-hydrogen')
  assert.equal(carried.windows[0].contextWindow, 1048576)
})
