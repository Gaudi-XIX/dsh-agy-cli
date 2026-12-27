import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// 守护 CHANGELOG 顶部版本节的结构：版本节可解析、版本号与 package.json 对齐、
// 每条条目都指得回一个提交、并发修复的 ship 提交绑定在 0.18.0 版本节内。
// 只读盘断言：无网络、无子进程、无外部依赖。仓根按本文件位置推，不依赖进程 cwd。
const repoRoot = fileURLToPath(new URL('../', import.meta.url))

// 现行标题用 em dash（U+2014）：`## x.y.z — YYYY-MM-DD`；历史条目仍是旧式
// `## [x.y.z] - YYYY-MM-DD`。两种写法产出同样顺序的捕获组，后面的断言一律不放宽。
const LEGACY_VERSION_HEADING = /^## \[(\d+)\.(\d+)\.(\d+)\] - (\d{4})-(\d{2})-(\d{2})$/
const EM_DASH_VERSION_HEADING = /^## (\d+)\.(\d+)\.(\d+) — (\d{4})-(\d{2})-(\d{2})$/
const SUBSECTION_HEADING = /^### (Added|Changed|Fixed)$/
const ENTRY_LINE = /^- /
const SHA_ANCHOR = /对应 `([0-9a-f]{7})`(?:、`([0-9a-f]{7})`)*。$/
const PENDING_ANCHOR = /对应提交待 ship 阶段生成（[^）]*）。$/
const SHIP_COMMIT = 'cf680c6'
const SHIP_VERSION = '0.18.0'
const SHIP_ANCHOR = '对应 `' + SHIP_COMMIT + '`'

const changelog = await readFile(resolve(repoRoot, 'CHANGELOG.md'), 'utf8')
const manifest = JSON.parse(await readFile(resolve(repoRoot, 'package.json'), 'utf8'))

function parseVersionSections(text) {
  const sections = []
  let current = null
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const heading = LEGACY_VERSION_HEADING.exec(line) ?? EM_DASH_VERSION_HEADING.exec(line)
    if (heading) {
      current = { version: heading[1] + '.' + heading[2] + '.' + heading[3], line: index + 1, body: [] }
      sections.push(current)
      continue
    }
    if (current) current.body.push({ line: index + 1, text: line })
  }
  return sections
}

const sections = parseVersionSections(changelog)
const topSection = sections[0]

test('CHANGELOG 首行是 # Changelog 且存在可解析的版本节', () => {
  assert.equal(changelog.split(/\r?\n/)[0], '# Changelog')
  assert.ok(topSection, 'CHANGELOG 内没有任何版本节')
})

test('顶部版本节版本号与 package.json 版本一致', () => {
  assert.equal(topSection.version, manifest.version)
})

test('版本节按 semver 严格降序排列', () => {
  const versions = sections.map(section => section.version.split('.').map(Number))
  for (let index = 1; index < versions.length; index += 1) {
    const previous = versions[index - 1]
    const current = versions[index]
    const order = previous[0] - current[0] || previous[1] - current[1] || previous[2] - current[2]
    assert.ok(order > 0, '版本节顺序不是严格降序：' + sections[index - 1].version + ' 之后是 ' + sections[index].version)
  }
})

test('顶部版本节每条条目都以提交锚结尾', () => {
  const missing = topSection.body
    .filter(entry => ENTRY_LINE.test(entry.text))
    .filter(entry => !SHA_ANCHOR.test(entry.text) && !PENDING_ANCHOR.test(entry.text))
    .map(entry => String(entry.line) + ': ' + entry.text.slice(0, 60))
  assert.deepEqual(missing, [], '条目缺少提交锚（对应 sha 或 对应提交待 ship 阶段生成（…））：\n' + missing.join('\n'))
})

test('顶部版本节的每种子节都非空', () => {
  const empty = []
  topSection.body.forEach((entry, index) => {
    const heading = SUBSECTION_HEADING.exec(entry.text)
    if (!heading) return
    const rest = topSection.body.slice(index + 1)
    const next = rest.findIndex(item => /^#{2,3} /.test(item.text))
    const scope = next < 0 ? rest : rest.slice(0, next)
    if (!scope.some(item => ENTRY_LINE.test(item.text))) empty.push(heading[1] + '（第 ' + entry.line + ' 行起）')
  })
  assert.deepEqual(empty, [], '以下子节没有任何条目：' + empty.join('、'))
})

test('并发修复提交 cf680c6 的条目落在 0.18.0 版本节内', () => {
  const allHits = changelog.split(/\r?\n/)
    .map((text, index) => ({ line: index + 1, text }))
    .filter(entry => ENTRY_LINE.test(entry.text))
    .filter(entry => entry.text.includes(SHIP_ANCHOR))
  assert.equal(allHits.length, 1, 'CHANGELOG 全文以 "- " 开头且含 ' + SHIP_COMMIT + ' 锚的条目应恰好 1 条，实际 ' + allHits.length + ' 条：' + allHits.map(entry => '第 ' + entry.line + ' 行').join('、'))

  const shipSection = sections.find(section => section.version === SHIP_VERSION)
  assert.ok(shipSection, 'CHANGELOG 内没有 ' + SHIP_VERSION + ' 版本节')
  const hits = shipSection.body
    .filter(entry => ENTRY_LINE.test(entry.text))
    .filter(entry => entry.text.includes(SHIP_ANCHOR))
    .map(entry => '第 ' + entry.line + ' 行')
  assert.equal(hits.length, 1, SHIP_COMMIT + ' 的条目不在 ' + SHIP_VERSION + ' 版本节 body 内：' + hits.join('、'))
})
