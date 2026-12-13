import assert from 'node:assert/strict'
import test from 'node:test'

import {
  clickPoint,
  contrastRatio,
  isVisible,
  parseCssColor,
  relativeLuminance,
} from '../probes/lib/dom-metrics.mjs'

// 锚定 probes/lib/dom-metrics.mjs 的判据：探针把这几个函数 fn.toString() 注入页内执行，
// 所以这里的断言就是页内断言的同一份口径。纯函数断言，无网络、无浏览器、无子进程。

test('clickPoint 拒绝视口下方的坐标（AC1：y=1317 / vh=1200）', () => {
  const result = clickPoint({ x: 1100, y: 1317, width: 200, height: 40 }, { vw: 1600, vh: 1200 })
  assert.deepEqual(result, { ok: false, reason: 'below-viewport' })
})

test('clickPoint 对居中矩形返回中心点', () => {
  const result = clickPoint({ x: 700, y: 500, width: 200, height: 40 }, { vw: 1600, vh: 1200 })
  assert.deepEqual(result, { ok: true, x: 800, y: 520 })
})

test('clickPoint 拒绝零尺寸与四向越界，非有限数先于几何判定', () => {
  assert.deepEqual(clickPoint({ x: 10, y: 10, width: 0, height: 0 }, { vw: 1600, vh: 1200 }), { ok: false, reason: 'zero-size' })
  assert.deepEqual(clickPoint({ x: 10, y: -80, width: 200, height: 40 }, { vw: 1600, vh: 1200 }), { ok: false, reason: 'above-viewport' })
  assert.deepEqual(clickPoint({ x: 1700, y: 10, width: 200, height: 40 }, { vw: 1600, vh: 1200 }), { ok: false, reason: 'right-of-viewport' })
  assert.deepEqual(clickPoint({ x: -300, y: 10, width: 200, height: 40 }, { vw: 1600, vh: 1200 }), { ok: false, reason: 'left-of-viewport' })
  assert.deepEqual(clickPoint({ x: Number.NaN, y: 10, width: 200, height: 40 }, { vw: 1600, vh: 1200 }), { ok: false, reason: 'non-finite' })
})

test('isVisible 三态：零尺寸不可见、有尺寸可见、只有 client rects 也算可见', () => {
  assert.equal(isVisible({ offsetWidth: 0, offsetHeight: 0, getClientRects: () => [] }), false)
  assert.equal(isVisible({ offsetWidth: 120, offsetHeight: 32, getClientRects: () => [] }), true)
  assert.equal(isVisible({ offsetWidth: 0, offsetHeight: 0, getClientRects: () => [{}] }), true)
  assert.equal(isVisible(null), false)
})

test('contrastRatio 白黑为 21，#767676 对白 ≈4.54', () => {
  const white = parseCssColor('rgb(255, 255, 255)')
  const black = parseCssColor('rgb(0, 0, 0)')
  const gray = parseCssColor('rgb(118, 118, 118)')
  assert.equal(relativeLuminance(white), 1)
  assert.equal(contrastRatio(white, black), 21)
  assert.ok(Math.abs(contrastRatio(gray, white) - 4.54) <= 0.01, '实测 ' + contrastRatio(gray, white))
})
