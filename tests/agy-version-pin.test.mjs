import assert from 'node:assert/strict'
import test from 'node:test'
import { PINNED_AGY_VERSION, checkAgyVersionPin } from '../lib/agy/version-pin.js'

// 版本钉住：钉住值是本检出验证过的 agy 构建，升版本必须改 src/agy/version-pin.ts
// 里的常量并提交，让漂移永远在 git log 与源码里看得见。

test('钉住值是受支持的语义版本号', () => {
  assert.match(PINNED_AGY_VERSION, /^\d+\.\d+\.\d+$/)
})

test('版本与钉住值一致时不漂移', () => {
  const pin = checkAgyVersionPin(PINNED_AGY_VERSION)
  assert.equal(pin.pinned, PINNED_AGY_VERSION)
  assert.equal(pin.actual, PINNED_AGY_VERSION)
  assert.equal(pin.drifted, false)
})

test('版本与钉住值不同即漂移', () => {
  assert.equal(checkAgyVersionPin('0.0.1').drifted, true)
  assert.equal(checkAgyVersionPin('9.9.9').drifted, true)
})

test('读不到版本是未知态（null），不是未漂移的假绿', () => {
  const pin = checkAgyVersionPin(undefined)
  assert.equal(pin.actual, undefined)
  // null = 探针必须给非零退出码；false 会把「二进制缺失」误报成「未漂移」。
  assert.equal(pin.drifted, null)
})
