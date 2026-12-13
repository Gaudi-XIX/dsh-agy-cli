// probes/agy-plugin-probe.mjs —— 插件配置页核对探针的唯一入口（verify / save / all / --self-check）。
// 判据不在这里：可见性与视口守卫来自 ./lib/dom-metrics.mjs，用 fn.toString() 注入页内执行。
// 退出码：0 全过 / 1 断言失败 / 2 环境或前置失败（连不上 CDP、坐标被守卫拒绝、页面/控件未就绪）。
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { clickPoint, contrastRatio, isVisible, parseCssColor, relativeLuminance } from './lib/dom-metrics.mjs'

const EDGE = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find(file => fs.existsSync(file))
const THRESHOLD = 4.5
const METRICS_SOURCE = [parseCssColor, relativeLuminance, contrastRatio, isVisible, clickPoint].map(fn => fn.toString()).join('\n')
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
function parseArgs(argv) {
  const options = { mode: 'all', log: './web.log', url: null, token: null, cdpPort: 9333, tag: 'probe', out: process.cwd(), viewport: { width: 1600, height: 1200 }, selfCheck: false }
  const setters = {
    '--mode': value => { options.mode = value }, '--log': value => { options.log = value },
    '--url': value => { options.url = value }, '--token': value => { options.token = value },
    '--cdp-port': value => { options.cdpPort = Number(value) }, '--tag': value => { options.tag = value },
    '--out': value => { options.out = value },
    '--viewport': value => { const parts = value.split('x').map(Number); options.viewport = { width: parts[0], height: parts[1] } },
  }
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--self-check') options.selfCheck = true
    else if (!setters[argv[index]]) throw new Error('unknown argument: ' + argv[index])
    else setters[argv[index]](argv[(index += 1)])
  }
  if (!['verify', 'save', 'all'].includes(options.mode)) throw new Error('bad --mode: ' + options.mode)
  return options
}

// --self-check：不启浏览器，只跑判据本身。AC3 在拿不到隔离实例时按 design 降级到这条。
function selfCheck() {
  const same = (actual, expected) => JSON.stringify(actual) === JSON.stringify(expected)
  const checks = [
    { id: 'clickPoint-below-viewport', ok: same(clickPoint({ x: 1100, y: 1317, width: 200, height: 40 }, { vw: 1600, vh: 1200 }), { ok: false, reason: 'below-viewport' }) },
    { id: 'clickPoint-centered', ok: same(clickPoint({ x: 700, y: 500, width: 200, height: 40 }, { vw: 1600, vh: 1200 }), { ok: true, x: 800, y: 520 }) },
    { id: 'clickPoint-zero-size', ok: same(clickPoint({ x: 10, y: 10, width: 0, height: 0 }, { vw: 1600, vh: 1200 }), { ok: false, reason: 'zero-size' }) },
    { id: 'isVisible-hidden', ok: isVisible({ offsetWidth: 0, offsetHeight: 0, getClientRects: () => [] }) === false },
    { id: 'isVisible-shown', ok: isVisible({ offsetWidth: 120, offsetHeight: 32, getClientRects: () => [] }) === true },
    { id: 'contrast-21', ok: contrastRatio(parseCssColor('rgb(255,255,255)'), parseCssColor('rgb(0,0,0)')) === 21 },
    { id: 'contrast-454', ok: Math.abs(contrastRatio(parseCssColor('rgb(118,118,118)'), parseCssColor('rgb(255,255,255)')) - 4.54) <= 0.01 },
  ]
  for (const check of checks) console.log((check.ok ? 'PASS ' : 'FAIL ') + check.id)
  return checks.every(check => check.ok)
}
function resolveTarget(options) {
  if (options.url) return { url: options.url }
  const log = fs.readFileSync(options.log, 'utf8')
  const host = /127\.0\.0\.1:\d+/.exec(log)?.[0]
  const token = /token=([^\s&"']+)/.exec(log)?.[1]
  if (!host || !token) throw new Error('no base/token in ' + options.log)
  return { url: 'http://' + host + '/?token=' + token }
}
const probeVersion = async port => { try { return await (await fetch('http://127.0.0.1:' + port + '/json/version')).json() } catch { return null } }

async function connect(options) {
  let version = await probeVersion(options.cdpPort)
  if (!version) {
    if (!EDGE) throw new Error('Edge not found')
    spawn(EDGE, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=' + options.cdpPort, '--user-data-dir=' + path.join(options.out, 'edge-profile'), '--window-size=' + options.viewport.width + ',' + options.viewport.height, 'about:blank'], { stdio: 'ignore', detached: true }).unref()
    for (let attempt = 0; attempt < 40 && !version; attempt += 1) { await sleep(500); version = await probeVersion(options.cdpPort) }
  }
  if (!version) throw new Error('CDP unreachable on port ' + options.cdpPort)
  const targets = await (await fetch('http://127.0.0.1:' + options.cdpPort + '/json/list')).json()
  const page = targets.find(target => target.type === 'page')
  if (!page) throw new Error('CDP has no page target')
  const socket = new WebSocket(page.webSocketDebuggerUrl)
  let nextId = 0
  const pending = new Map()
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data)
    const slot = pending.get(message.id)
    if (!slot) return
    pending.delete(message.id)
    message.error ? slot.reject(new Error(JSON.stringify(message.error))) : slot.resolve(message.result)
  })
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve); socket.addEventListener('error', reject) })
  const send = (method, params = {}) => new Promise((resolve, reject) => { pending.set(++nextId, { resolve, reject }); socket.send(JSON.stringify({ id: nextId, method, params })) })
  const ev = async expression => { const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); return result.exceptionDetails ? { __error: JSON.stringify(result.exceptionDetails).slice(0, 400) } : result.result.value }
  const click = async (x, y) => { await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }); await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }) }
  const shot = async file => { const result = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(file, Buffer.from(result.data, 'base64')); return fs.statSync(file).size }
  await send('Page.enable')
  await send('Emulation.setDeviceMetricsOverride', { width: options.viewport.width, height: options.viewport.height, deviceScaleFactor: 1, mobile: false })
  return { send, ev, click, shot, close: () => socket.close() }
}

const OPEN_DETAILS = "document.querySelectorAll('details').forEach(detail => { detail.open = true }); true"
const ROW_SCRIPT = "(() => { for (const element of document.querySelectorAll('li,div')) { const text = element.textContent || ''; if (text.startsWith('dsh-agy-cli') && text.length < 260) { const box = element.getBoundingClientRect(); if (box.width > 300 && box.height > 30) return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) } } } return null })()"
const BUTTON_SCRIPT = "[...document.querySelectorAll('button')].map(button => { const box = button.getBoundingClientRect(); return { t: (button.textContent || '').trim().slice(0, 20), x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2), w: Math.round(box.width) } }).filter(entry => entry.w > 0)"

// 全新 profile 首次打开会弹「预览版说明」浮层，它吃掉后续所有真实点击——先关掉再导航。
const DISMISS_OVERLAY = "(() => { const button = [...document.querySelectorAll('button')].find(entry => ['继续', '知道了'].includes((entry.textContent || '').trim())); if (!button) return false; button.click(); return true })()"

async function openPluginPage(session, url) {
  await session.send('Page.navigate', { url })
  await sleep(9000)
  if (await session.ev(DISMISS_OVERLAY)) await sleep(1500)
  const pluginButton = ((await session.ev(BUTTON_SCRIPT)) || []).find(entry => entry.t === '插件')
  if (pluginButton) await session.click(pluginButton.x, pluginButton.y)
  await sleep(9000)
  const row = await session.ev(ROW_SCRIPT)
  if (row) await session.click(row.x, row.y)
  await sleep(6000)
  return { pluginButton: !!pluginButton, row: !!row }
}

const ASSESS_SCRIPT = `(() => {
${METRICS_SOURCE}
  const background = element => { let node = element; while (node && node !== document.documentElement) { const color = parseCssColor(getComputedStyle(node).backgroundColor); if (color && color.a > 0.95) return color; node = node.parentElement } return parseCssColor(getComputedStyle(document.body).backgroundColor) || { r: 21, g: 21, b: 23, a: 1 } }
  const info = (element, note) => { const style = getComputedStyle(element); const color = parseCssColor(style.color); const bg = background(element); const box = element.getBoundingClientRect(); return { note, text: (element.textContent || '').trim().slice(0, 16), color: style.color, bg: 'rgb(' + bg.r + ',' + bg.g + ',' + bg.b + ')', contrast: color ? contrastRatio(color, bg) : null, w: Math.round(box.width), h: Math.round(box.height) } }
  const checks = []
  const saveButton = [...document.querySelectorAll('button')].find(button => (button.textContent || '').trim() === '保存')
  let scope = saveButton || document.body
  for (let guard = 0; guard < 12; guard += 1) { if (scope.querySelectorAll('input,select,[role=tablist]').length >= 3) break; scope = scope.parentElement || document.body }
  const selects = [...scope.querySelectorAll('select')]
  checks.push({ id: 'A1_no-native-select', ok: selects.length === 0, detail: 'selects=' + selects.length })
  if (saveButton) { const save = info(saveButton, 'save-button'); checks.push({ id: 'A2_save-button-contrast', ok: save.contrast >= ${THRESHOLD}, detail: 'contrast=' + save.contrast + ' fg=' + save.color + ' bg=' + save.bg, el: save }) } else checks.push({ id: 'A2_save-button-contrast', ok: false, detail: 'no button with text 保存' })
  const allTablists = [...scope.querySelectorAll('[role="tablist"]')]
  const tablists = allTablists.filter(entry => isVisible(entry))
  const hiddenSkipped = allTablists.length - tablists.length
  const tabs = []
  tablists.forEach((tablist, index) => { const selected = tablist.querySelector('[role="tab"][aria-selected="true"]'); const label = tablist.getAttribute('aria-label') || '#' + index; if (!selected) { checks.push({ id: 'A3_tab-contrast:' + label, ok: false, detail: 'tablist without aria-selected tab' }); return } const tab = info(selected, 'tab ' + label); tabs.push(tab); checks.push({ id: 'A3_tab-contrast:' + label, ok: tab.contrast >= ${THRESHOLD}, detail: 'contrast=' + tab.contrast + ' fg=' + tab.color + ' bg=' + tab.bg, el: tab }) })
  checks.push({ id: 'A5_tablists-rendered', ok: tablists.length >= 1, detail: 'tablists=' + tablists.length + ' hiddenSkipped=' + hiddenSkipped })
  const allInputs = [...scope.querySelectorAll('input')].filter(input => input.type !== 'checkbox' && input.getBoundingClientRect().width > 40)
  const inputs = allInputs.filter(entry => isVisible(entry)).map(entry => info(entry, 'input'))
  inputs.forEach((input, index) => checks.push({ id: 'A4_input-contrast#' + index, ok: input.contrast >= ${THRESHOLD}, detail: 'contrast=' + input.contrast + ' fg=' + input.color + ' bg=' + input.bg, el: input }))
  if (inputs.length === 0) checks.push({ id: 'A4_input-contrast', ok: false, detail: 'no wide non-checkbox input found' })
  return { dark: document.body.hasAttribute('data-ds-dark-theme'), checks, tabs, inputs, hiddenSkipped, tablistCount: tablists.length, tablistsTotal: allTablists.length, save: saveButton ? info(saveButton, 'save-button') : null, pageText: (document.body.innerText || '').slice(0, 300) }
})()`

// 取样前先把 details 全部展开：折叠区的布局缓存不重算，正是旧码假读数的来源。
async function assessTheme(session, options, theme) {
  await session.ev(theme === 'dark' ? "document.body.setAttribute('data-ds-dark-theme',''); true" : "document.body.removeAttribute('data-ds-dark-theme'); true")
  await session.ev(OPEN_DETAILS)
  await sleep(1200)
  const assess = await session.ev(ASSESS_SCRIPT)
  if (assess && assess.__error) return assess
  fs.writeFileSync(path.join(options.out, options.tag + '-' + theme + '-assess.json'), JSON.stringify(assess, null, 1))
  assess.shotBytes = await session.shot(path.join(options.out, options.tag + '-' + theme + '.png'))
  return assess
}

async function runVerify(session, options, url) {
  const navigation = await openPluginPage(session, url)
  const prereqFailed = !navigation.pluginButton ? 'plugin-button' : !navigation.row ? 'plugin-row' : null
  const dark = prereqFailed ? null : await assessTheme(session, options, 'dark')
  const light = prereqFailed ? null : await assessTheme(session, options, 'light')
  await session.ev("document.body.setAttribute('data-ds-dark-theme',''); true")
  const fails = theme => (!theme || theme.__error) ? 1 : theme.checks.filter(check => !check.ok).length
  const summarize = (label, theme) => (theme && !theme.__error) ? label + ': dark=' + theme.dark + ' tablists=' + theme.tablistCount + '/' + theme.tablistsTotal + ' hiddenSkipped=' + theme.hiddenSkipped + ' saveContrast=' + (theme.save ? theme.save.contrast : 'n/a') + ' checks=' + theme.checks.length + ' fails=' + fails(theme) : label + ': ' + (prereqFailed ? 'PREREQ-FAILED ' + prereqFailed : 'ERROR ' + (theme ? theme.__error : 'no-assess'))
  const verdict = { tag: options.tag, viewport: options.viewport, navigation, prereqFailed, ok: !fails(dark) && !fails(light), darkOk: !fails(dark), lightOk: !fails(light), hiddenSkipped: ((dark && !dark.__error) ? dark.hiddenSkipped : 0) + ((light && !light.__error) ? light.hiddenSkipped : 0), tablists: (dark && !dark.__error) ? dark.tablistCount : 0 }
  fs.writeFileSync(path.join(options.out, options.tag + '-verdict.json'), JSON.stringify(verdict, null, 1))
  console.log(summarize('DARK', dark))
  console.log(summarize('LIGHT', light))
  for (const [label, theme] of [['DARK', dark], ['LIGHT', light]]) if (theme && !theme.__error) for (const check of theme.checks.filter(entry => !entry.ok)) console.log('  FAIL ' + label + ' ' + check.id + ' :: ' + check.detail)
  console.log('verdict=' + JSON.stringify({ ok: verdict.ok, hiddenSkipped: verdict.hiddenSkipped, tablists: verdict.tablists }))
  return prereqFailed ? 2 : (verdict.ok ? 0 : 1)
}

const FIND_TABLIST = "const tablist = [...document.querySelectorAll('[role=\"tablist\"]')].find(entry => (entry.getAttribute('aria-label') || '') === '会话模式');"
const LOCATE_SEGMENT = "(() => { " + FIND_TABLIST + " if (!tablist) return { err: 'NO_TABLIST', labels: [...document.querySelectorAll('[role=\"tablist\"]')].map(entry => entry.getAttribute('aria-label')) }; const tabs = [...tablist.querySelectorAll('[role=\"tab\"]')]; const target = tabs.find(entry => entry.getAttribute('aria-selected') !== 'true'); if (!target) return { err: 'NO_UNSELECTED' }; target.scrollIntoView({ block: 'center' }); return { label: (target.textContent || '').trim(), tabs: tabs.map(entry => (entry.textContent || '').trim() + (entry.getAttribute('aria-selected') === 'true' ? '*' : '')) } })()"
// scrollIntoView 与取 rect 拆成两段：滚动后等两帧再量，否则量到的是滚动前的布局（旧码 :57-58 的假坐标）。
const MEASURE_SEGMENT = "(async () => { await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))); " + FIND_TABLIST + " if (!tablist) return { err: 'NO_TABLIST' }; const target = [...tablist.querySelectorAll('[role=\"tab\"]')].find(entry => entry.getAttribute('aria-selected') !== 'true'); if (!target) return { err: 'NO_UNSELECTED' }; const box = target.getBoundingClientRect(); return { x: box.x, y: box.y, width: box.width, height: box.height, vw: window.innerWidth, vh: window.innerHeight } })()"
const SELECTED_AFTER = "(() => { " + FIND_TABLIST + " if (!tablist) return null; return [...tablist.querySelectorAll('[role=\"tab\"]')].filter(entry => entry.getAttribute('aria-selected') === 'true').map(entry => (entry.textContent || '').trim()) })()"
const SAVE_BUTTON = "(() => { const button = [...document.querySelectorAll('button')].find(entry => (entry.textContent || '').trim() === '保存'); if (!button) return 'NO_BUTTON'; return button.disabled ? 'DISABLED' : 'ENABLED' })()"
const CLICK_SAVE = "(() => { const button = [...document.querySelectorAll('button')].find(entry => (entry.textContent || '').trim() === '保存'); if (!button) return 'NO_BUTTON'; if (button.disabled) return 'DISABLED'; button.click(); return 'CLICKED' })()"

async function runSave(session, options, url, navigate) {
  if (navigate) await openPluginPage(session, url)
  const segment = await session.ev(LOCATE_SEGMENT)
  const result = { tag: options.tag, viewport: options.viewport, segment, clickSkipped: null, saveEnabled: null, saveClick: null, savedHint: null, selectedAfterSave: null, saveChainOk: false }
  if (!segment || segment.err) result.error = segment ? segment.err : 'NO_SEGMENT'
  else {
    const measure = await session.ev(MEASURE_SEGMENT)
    if (!measure || measure.err) result.error = measure ? measure.err : 'NO_MEASURE'
    else {
      const guard = clickPoint(measure, { vw: measure.vw, vh: measure.vh })
      const pos = { x: Math.round(measure.x + measure.width / 2), y: Math.round(measure.y + measure.height / 2) }
      result.pos = { x: pos.x, y: pos.y, vw: measure.vw, vh: measure.vh }
      if (!guard.ok) result.clickSkipped = { reason: guard.reason, pos, vh: measure.vh }
      else {
        await session.click(guard.x, guard.y)
        await sleep(1500)
        result.saveEnabled = await session.ev(SAVE_BUTTON)
        result.saveClick = await session.ev(CLICK_SAVE)
        await sleep(4000)
        result.savedHint = await session.ev("/已保存/.test(document.body.innerText || '')")
        result.selectedAfterSave = await session.ev(SELECTED_AFTER)
        result.saveChainOk = result.saveClick === 'CLICKED' && result.savedHint === true && Array.isArray(result.selectedAfterSave) && result.selectedAfterSave.length === 1
      }
    }
  }
  result.shotBytes = await session.shot(path.join(options.out, options.tag + '.png'))
  fs.writeFileSync(path.join(options.out, options.tag + '.json'), JSON.stringify(result, null, 1))
  console.log(JSON.stringify(result, null, 1))
  if (result.error) { console.log('prereq-failed=' + result.error); return 2 }
  if (result.clickSkipped) { console.log('clickSkipped=' + result.clickSkipped.reason + ' pos.y=' + result.clickSkipped.pos.y + ' vh=' + result.clickSkipped.vh); return 2 }
  console.log('save-chain-ok=' + result.saveChainOk)
  return result.saveChainOk ? 0 : 1
}

const options = parseArgs(process.argv.slice(2))
if (options.selfCheck) process.exit(selfCheck() ? 0 : 1)
let target
try { target = resolveTarget(options) } catch (error) { console.error(error.message); process.exit(2) }
let session
try { session = await connect(options) } catch (error) { console.error(error.message); process.exit(2) }
let code = 1
try {
  const codes = []
  if (options.mode === 'verify' || options.mode === 'all') codes.push(await runVerify(session, options, target.url))
  if (options.mode === 'save' || options.mode === 'all') codes.push(await runSave(session, options, target.url, options.mode === 'save'))
  code = codes.every(entry => entry === 0) ? 0 : (codes.includes(2) ? 2 : 1)
} catch (error) {
  console.error('probe failed:', error && error.message)
  code = 2
} finally {
  session.close()
}
process.exit(code)
