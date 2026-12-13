import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

// .gitignore 的 lib/ 是未锚定目录规则，会连带吞掉 probes/lib/（探针判据的唯一源码，
// 由 tests/probe-dom-metrics.test.mjs 直接 import）。本档只锁行为：probes/lib 下任何文件
// （含将来新增件）不被忽略，且根 lib/ 构建产物仍被忽略——只锁一侧会让另一种改坏形态照样绿。
const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)))

function checkIgnore(target) {
  const result = spawnSync('git', ['check-ignore', '-v', '--no-index', '--', target], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
  return { status: result.status, stdout: (result.stdout ?? '').trim() }
}

test('probes/lib 已跟踪件不再被忽略', () => {
  const { status, stdout } = checkIgnore('probes/lib/dom-metrics.mjs')
  assert.equal(stdout, '')
  assert.equal(status, 1)
})

test('probes/lib 将来新增件同样不被忽略（--no-index 对不存在的路径也生效）', () => {
  const { status, stdout } = checkIgnore('probes/lib/future-guard-probe.mjs')
  assert.equal(stdout, '')
  assert.equal(status, 1)
})

test('根 lib/ 构建产物仍被忽略', () => {
  const { status, stdout } = checkIgnore('lib/index.js')
  assert.equal(status, 0)
  assert.equal(stdout.split(':')[0], '.gitignore')
})

test('probes/ 范围内不存在「已跟踪但被忽略」的件', () => {
  const result = spawnSync('git', ['ls-files', '-i', '-c', '--exclude-standard', '--', 'probes/'], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
  assert.equal(result.status, 0)
  assert.equal((result.stdout ?? '').trim(), '')
})
