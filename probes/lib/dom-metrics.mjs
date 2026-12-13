// 判据的唯一源码：node 测试直接 import 这几个函数，探针用 fn.toString() 把它们注入页内执行，
// 页内页外不存在第二份实现。全部纯函数、零 import、无模块级状态——注入后不能闭包引用本模块。
// 出处：change 2026-12-12-merge-qa-agy-probes design「关键决策 2」。

export function parseCssColor(value) {
  const match = /rgba?\(([^)]+)\)/.exec(value || '')
  if (!match) return null
  const parts = match[1].split(',').map(part => Number.parseFloat(part.trim()))
  if (parts.length < 3 || parts.slice(0, 3).some(part => Number.isNaN(part))) return null
  return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 }
}

export function relativeLuminance(color) {
  const channel = value => {
    const scaled = value / 255
    return scaled <= 0.03928 ? scaled / 12.92 : Math.pow((scaled + 0.055) / 1.055, 2.4)
  }
  return 0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b)
}

// 两位小数：旧探针用 Math.round(ratio * 100) / 100，读档口径照旧，重跑时新老数字才对得上。
export function contrastRatio(foreground, background) {
  const first = relativeLuminance(foreground)
  const second = relativeLuminance(background)
  const ratio = (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05)
  return Math.round(ratio * 100) / 100
}

// 可见性只有这一条判据。旧码的 getClientRects().length > 0 是它的一部分，但只认它会被
// 折叠 details 的样式缓存骗过（probe-verify.mjs:84 的假读数来源）。
export function isVisible(element) {
  if (!element) return false
  return !!(element.offsetWidth || element.offsetHeight || element.getClientRects().length)
}

// 视口守卫：先判矩形整体是否已越出视口（越界先于取中心点），再判中心点。
// 零尺寸与非有限数排在最前：它们不是「点不到」，是「没得点」。
export function clickPoint(rect, viewport) {
  const values = [rect?.x, rect?.y, rect?.width, rect?.height, viewport?.vw, viewport?.vh]
  if (values.some(value => !Number.isFinite(value))) return { ok: false, reason: 'non-finite' }
  if (rect.width <= 0 || rect.height <= 0) return { ok: false, reason: 'zero-size' }
  if (rect.y >= viewport.vh) return { ok: false, reason: 'below-viewport' }
  if (rect.y + rect.height <= 0) return { ok: false, reason: 'above-viewport' }
  if (rect.x >= viewport.vw) return { ok: false, reason: 'right-of-viewport' }
  if (rect.x + rect.width <= 0) return { ok: false, reason: 'left-of-viewport' }
  const x = Math.round(rect.x + rect.width / 2)
  const y = Math.round(rect.y + rect.height / 2)
  if (y >= viewport.vh) return { ok: false, reason: 'below-viewport' }
  if (y < 0) return { ok: false, reason: 'above-viewport' }
  if (x >= viewport.vw) return { ok: false, reason: 'right-of-viewport' }
  if (x < 0) return { ok: false, reason: 'left-of-viewport' }
  return { ok: true, x, y }
}
