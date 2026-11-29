import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { runProcess } from '../lib/agy/process.js'

// agy 的后台自更新每约 15 分钟派生 --bg-updater，其子进程自带可见控制台窗口，
// 就是间歇闪出的黑框。官方开关 AGY_CLI_DISABLE_AUTO_UPDATE 只认字面小写字符串
// 'true'（'1' / 'TRUE' / 布尔 true 都不生效），且在读取 TTL 之前就检查。
//
// 2026-11-29 那次自动更新没被拦住，成因是有 spawn 路径没带这个键（那个进程
// 的环境里根本没有它），不是值写错。于是注入方式收敛到单源：
// src/agy/child-env.ts 组装 env，所有 agy spawn 点都调它；字面键不许再出现在别处
// （由 tests/agy-child-env-single-source.test.mjs 守住）。这里用真实子进程验证
// 锁键确实进了 child env，且调用方传入其它值也压不住。

const srcDir = fileURLToPath(new URL('../src/agy/', import.meta.url))

test('单源模块以字面小写 \'true\' 声明锁键', async () => {
  const source = await readFile(`${srcDir}child-env.ts`, 'utf8')
  const values = [...source.matchAll(/AGY_CLI_DISABLE_AUTO_UPDATE:\s*('[^']*'|"[^"]*"|[^,\s}]+)/g)]
    .map(match => match[1])
  assert.ok(values.length > 0, 'child-env.ts 缺少 AGY_CLI_DISABLE_AUTO_UPDATE 声明')
  for (const value of values) {
    assert.equal(value, "'true'", `锁键的值必须是字面小写 'true'，实际为 ${value}`)
  }
})

test('runProcess 把 AGY_CLI_DISABLE_AUTO_UPDATE 以小写 true 传给子进程', async () => {
  const result = await runProcess({
    executable: process.execPath,
    args: ['-e', 'console.log(String(process.env.AGY_CLI_DISABLE_AUTO_UPDATE))'],
  })
  assert.equal(result.termination, 'completed')
  assert.equal(result.exitCode, 0)
  assert.deepEqual(result.stdoutLines, ['true'])
})

test('调用方传入其它值仍强制为小写 true', async () => {
  const result = await runProcess({
    executable: process.execPath,
    args: ['-e', 'console.log(String(process.env.AGY_CLI_DISABLE_AUTO_UPDATE))'],
    env: { AGY_CLI_DISABLE_AUTO_UPDATE: '1' },
  })
  assert.equal(result.termination, 'completed')
  assert.equal(result.exitCode, 0)
  assert.deepEqual(result.stdoutLines, ['true'])
})
