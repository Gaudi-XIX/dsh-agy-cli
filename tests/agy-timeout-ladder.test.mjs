import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

// 超时阶梯数据化：平台差异只体现在计划里，结算前的树杀由同一份计划驱动。

test('watchdogPlan 在 Windows 上只做「关 stdin + 宽限后树杀」', async () => {
  const { watchdogPlan } = await import('../lib/agy/process.js')
  assert.deepEqual(watchdogPlan('win32', 3_000), [
    { kind: 'end-stdin' },
    { kind: 'tree-kill', delayMs: 3_000 },
  ])
})

test('watchdogPlan 在 POSIX 上多一步 SIGTERM 直接子进程', async () => {
  const { watchdogPlan } = await import('../lib/agy/process.js')
  for (const platform of ['linux', 'darwin', 'freebsd']) {
    assert.deepEqual(
      watchdogPlan(platform, 3_000),
      [
        { kind: 'end-stdin' },
        { kind: 'signal-child', signal: 'SIGTERM' },
        { kind: 'tree-kill', delayMs: 3_000 },
      ],
      `${platform} plan must signal the direct child before the tree kill`,
    )
  }
})

test('watchdogPlan 结构不变量：先关 stdin、末步树杀、宽限期即入参', async () => {
  const { watchdogPlan } = await import('../lib/agy/process.js')
  for (const platform of ['win32', 'linux', 'darwin']) {
    for (const gracefulKillMs of [0, 200, 3_000]) {
      const plan = watchdogPlan(platform, gracefulKillMs)
      assert.equal(plan[0].kind, 'end-stdin')
      assert.equal(plan[plan.length - 1].kind, 'tree-kill')
      assert.equal(plan[plan.length - 1].delayMs, gracefulKillMs)
    }
  }
})

test('classifyTermination：显式终止原因优先，缺省按 exitCode/signal 推导', async () => {
  const { classifyTermination } = await import('../lib/agy/process.js')
  assert.equal(classifyTermination('timeout', null, 'SIGTERM'), 'timeout')
  assert.equal(classifyTermination('timeout', 0, null), 'timeout')
  assert.equal(classifyTermination('aborted', null, 'SIGKILL'), 'aborted')
  assert.equal(classifyTermination('idle-timeout', null, 'SIGKILL'), 'idle-timeout')
  assert.equal(classifyTermination(undefined, 0, null), 'completed')
  assert.equal(classifyTermination(undefined, 1, null), 'non-zero')
  assert.equal(classifyTermination(undefined, null, 'SIGTERM'), 'signaled')
})

test('源码锚：阶梯成文、SIGTERM 只来自计划、结算前必发树杀', async () => {
  const src = await readFile(fileURLToPath(new URL('../src/agy/process.ts', import.meta.url)), 'utf8')
  assert.ok(src.includes('watchdogPlan(process.platform, gracefulKillMs)'), '时间阶梯必须由 watchdogPlan 驱动')
  assert.ok(src.includes('terminateProcessTree(child)'), '孙进程兜底树杀必须保留')
  assert.equal(
    src.split('if (gracefulTimer !== undefined) sweepTree()').length - 1,
    2,
    'error 与 close 两个结算路径各需补一次树杀',
  )
  assert.ok(!src.includes("child.kill('SIGTERM')"), 'SIGTERM 只能来自计划里的 signal-child 动作')
})
