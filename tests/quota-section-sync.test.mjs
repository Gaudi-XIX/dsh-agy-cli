import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'

// The Plugs-page quota card lives in the browser bundle. Run the actual
// dist/client.js with a tiny fake React/host so the cold-open sync path is
// tested against the artifact DSH loads, not against a copy of the logic.
const SOURCE = readFileSync(new URL('../client/bundle-config.ts', import.meta.url), 'utf8')
const DIST = readFileSync(new URL('../dist/client.js', import.meta.url), 'utf8')

const ZH = {
  'bundle.quota.syncing': '正在同步额度…（已等待 {seconds} 秒）',
  'bundle.quota.refresh': '刷新额度',
  'bundle.quota.refreshing': '刷新中…',
  'bundle.quota.refreshFailed': '额度刷新失败：请求未完成，请检查登录状态或网络后重试。',
  'bundle.quota.unavailable': '读不到额度状态：后台未响应，或本插件当前未启用；可点“刷新额度”重试。',
  'bundle.quota.title': '额度',
  'bundle.quota.noAccount': '本机账号',
  'bundle.quota.fiveHour': '5 小时额度',
  'bundle.quota.weekly': '每周额度',
  'bundle.quota.lastRefreshed': '上次刷新：{time}',
  'bundle.quota.never': '尚未刷新',
}
const t = (key, params = {}) => (ZH[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => String(params[k] ?? ''))

function fakeReact() {
  const hooks = new Map()
  const effects = []
  let root = null
  let current = null
  let index = 0
  let dirty = false

  const h = (type, props, ...children) => ({ type, props: { ...(props ?? {}), children } })
  const slot = () => {
    const list = hooks.get(current) ?? []
    const at = index++
    hooks.set(current, list)
    return [list, at]
  }
  const useState = (initial) => {
    const [list, at] = slot()
    if (!(at in list)) list[at] = typeof initial === 'function' ? initial() : initial
    return [list[at], (next) => {
      list[at] = typeof next === 'function' ? next(list[at]) : next
      dirty = true
    }]
  }
  const useRef = (initial) => {
    const [list, at] = slot()
    if (!(at in list)) list[at] = { current: initial }
    return list[at]
  }
  const useEffect = (setup, deps) => {
    const [list, at] = slot()
    const prev = list[at]
    const changed = prev === undefined || deps === undefined
      || deps.length !== prev.deps.length || deps.some((d, i) => d !== prev.deps[i])
    if (changed) effects.push({ list, at, prev, setup, deps })
  }

  const renderOne = (node) => {
    if (node === null || node === undefined || typeof node === 'boolean') return null
    if (Array.isArray(node)) return node.map(renderOne)
    if (typeof node !== 'object') return node
    if (typeof node.type === 'function') {
      const before = current
      const beforeIndex = index
      current = node.type
      index = 0
      const out = renderOne(node.type(node.props ?? {}))
      current = before
      index = beforeIndex
      return out
    }
    return {
      ...node,
      props: { ...node.props, children: (node.props?.children ?? []).map(renderOne) },
    }
  }

  const render = (element) => {
    root = element
    for (let pass = 0; pass < 12; pass++) {
      dirty = false
      effects.length = 0
      const rendered = renderOne(root)
      const queued = effects.splice(0)
      for (const item of queued) {
        item.prev?.cleanup?.()
        const cleanup = item.setup()
        item.list[item.at] = { deps: item.deps, cleanup }
      }
      if (!dirty) return rendered
    }
    throw new Error('fake React render did not settle')
  }
  return { createElement: h, h, useState, useEffect, useRef, render }
}

function collect(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (Array.isArray(node)) { for (const child of node) collect(child, out); return out }
  if (typeof node === 'object') {
    out.push(node)
    collect(node.props?.children, out)
  }
  return out
}

function strings(node, out = []) {
  if (node === null || node === undefined || typeof node === 'boolean') return out
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
  if (Array.isArray(node)) { for (const child of node) strings(child, out); return out }
  if (typeof node === 'object') strings(node.props?.children, out)
  return out
}
const texts = (tree) => strings(tree)

async function loadBundle(fetchMock) {
  let factory
  globalThis.window = { __ModuleLoader__: { load: (entry) => { factory = entry.factory } } }
  globalThis.fetch = fetchMock
  await import('../dist/client.js?' + Math.random())
  const react = fakeReact()
  const registered = []
  const form = {
    getSnapshot: () => ({ status: 'ready', writable: true, revision: 1, value: {}, user: {} }),
    subscribe: () => () => {},
    mutate: async () => true,
  }
  const disposers = []
  const ctx = {
    inject: (_deps, cb) => cb({ configForms: { get: () => form } }),
    effect: (fn) => {
      const dispose = fn()
      disposers.push(dispose)
      return dispose
    },
    locale: {
      addLanguage: () => () => {},
      register: () => () => {},
    },
    slots: {
      inject: (_slot, thunk) => thunk(),
      register: ({ name, key }, Component) => registered.push({ name, key, Component }),
    },
  }
  const plugin = factory((name) => {
    if (name === 'react') return react
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return { Button: 'Button', Input: 'Input', SegmentedControl: 'SegmentedControl' }
    throw new Error('unexpected require: ' + name)
  })
  plugin.apply(ctx)
  const quotaCard = registered.find(entry => entry.name === 'plugins.bundle.config')
  assert.ok(quotaCard, 'plugins.bundle.config was not registered')
  return { react, Component: quotaCard.Component }
}

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

test('详情页额度块超时与服务端预算对齐，不再用 5 秒截断冷启动', () => {
  assert.ok(!SOURCE.includes('timeout(5000)'), 'bundle-config 仍保留 5 秒截断')
  assert.ok(SOURCE.includes('STATUS_TIMEOUT_MS = 30_000'))
  assert.ok(DIST.includes('STATUS_TIMEOUT_MS = 30_000'), 'dist/client.js 未包含对齐后的超时')
})

test('打开详情页即显示“正在同步额度”，首次 /status 失败自动走强制刷新并显示权威时间', async () => {
  const firstStatus = deferred()
  let calls = []
  const fetchMock = async (path) => {
    calls.push(path)
    if (path === '/plugins/agy-cli/status' && calls.filter(p => p === path).length === 1) {
      await firstStatus.promise
      return { ok: false, status: 504, json: async () => ({}) }
    }
    if (path === '/plugins/agy-cli/status') {
      return { ok: true, status: 200, json: async () => ({
        defaultModel: 'gemini-3.8-flash',
        quotaError: null,
        pool: { accounts: [{ alias: '测试账号', quotas: { google: {
          updatedAt: Date.parse('2026-12-25T10:30:00+08:00'),
          remainingFraction: 0.72,
          weeklyFraction: 0.45,
        } } }] },
      }) }
    }
    if (path === '/plugins/agy-cli/pool/refresh-quota') {
      return { ok: true, status: 200, json: async () => ({ ok: true }) }
    }
    throw new Error('unexpected path: ' + path)
  }
  const { react, Component } = await loadBundle(fetchMock)
  react.render(Component({ view: 'detail', t }))
  await new Promise(r => setTimeout(r, 0))
  const tree = react.render(Component({ view: 'detail', t }))
  assert.match(texts(tree).join(' | '), /正在同步额度/)
  assert.deepEqual(calls, ['/plugins/agy-cli/status'])

  firstStatus.resolve(null)
  await new Promise(r => setTimeout(r, 0))
  const settled = react.render(Component({ view: 'detail', t }))
  const text = texts(settled).join(' | ')
  assert.ok(!text.includes('读不到额度状态'), text)
  assert.ok(text.includes('72%'), text)
  assert.ok(text.includes('45%'), text)
  assert.ok(text.includes('上次刷新：'), text)
  assert.deepEqual(calls, [
    '/plugins/agy-cli/status',
    '/plugins/agy-cli/pool/refresh-quota',
    '/plugins/agy-cli/status',
  ])
})

test('额度查询超时且无数据时显示真实错误，不画空的 100% 进度条', async () => {
  const fetchMock = async (path) => {
    if (path === '/plugins/agy-cli/status') return { ok: true, status: 200, json: async () => ({
      quotaError: 'timeout',
      auth: { message: '额度查询超时：10 秒内未完成，请检查代理是否可达' },
      pool: { accounts: [] },
    }) }
    throw new Error('unexpected path: ' + path)
  }
  const { react, Component } = await loadBundle(fetchMock)
  react.render(Component({ view: 'detail', t }))
  await new Promise(r => setTimeout(r, 20))
  const tree = react.render(Component({ view: 'detail', t }))
  const text = texts(tree).join(' | ')
  assert.ok(text.includes('额度查询超时'), text)
  assert.ok(!text.includes('—'), text)
})
