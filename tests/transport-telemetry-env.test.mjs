import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { ExperimentalAgyTransport as Experimental } from '../lib/agy/experimental-transport.js'
import {
  DEFAULT_READY_TIMEOUT_MS,
  ExperimentalAgyTransport as Persistent,
} from '../lib/agy/persistent-transport.js'

// 4 个遥测禁用变量的字面值只在 src/agy/child-env.ts 声明一次；两处 transport
// spawn 把调用方 env 作为 extra 交给单源组装，由单源把禁用值放在最后。
const TELEMETRY_ENV = {
  DO_NOT_TRACK: '1',
  ANTIGRAVITY_DISABLE_TELEMETRY: 'true',
  GOOGLE_CLOUD_DISABLE_TELEMETRY: 'true',
  DISABLE_TELEMETRY: 'true',
}

const SPAWN_SOURCES = ['experimental-transport.ts', 'persistent-transport.ts']

test('两处 transport spawn 经单源组装 env，且调用方 env 在单源禁用值之前', async () => {
  const singleSource = await readFile(fileURLToPath(new URL('../src/agy/child-env.ts', import.meta.url)), 'utf8')
  for (const [key, value] of Object.entries(TELEMETRY_ENV)) {
    assert.ok(singleSource.includes(`${key}: '${value}'`), `child-env.ts 缺少 ${key}: '${value}' 声明`)
  }
  const baseIndex = singleSource.indexOf('...base')
  const extraIndex = singleSource.indexOf('...extra')
  const mergeIndex = singleSource.indexOf('...AGY_CHILD_ENV')
  assert.ok(baseIndex >= 0 && extraIndex >= 0 && mergeIndex >= 0, 'child-env.ts 必须以 ...base、...extra、...AGY_CHILD_ENV 顺序合并')
  assert.ok(baseIndex < extraIndex && extraIndex < mergeIndex, 'child-env.ts 的禁用值必须最后展开，否则调用方 env 能覆盖')
  for (const name of SPAWN_SOURCES) {
    const source = await readFile(fileURLToPath(new URL(`../src/agy/${name}`, import.meta.url)), 'utf8')
    const callerEnvIndex = source.indexOf('...this.options.env')
    assert.ok(callerEnvIndex >= 0, `${name} 缺少 ...this.options.env 展开`)
    const singleSourceIndex = source.indexOf('buildAgyChildEnv(process.env,')
    assert.ok(singleSourceIndex >= 0, `${name} 的 spawn env 必须经 buildAgyChildEnv 组装`)
    assert.ok(
      source.indexOf('...AGY_CHILD_ENV') < 0,
      `${name} 不得自行拼禁用值，字面键只许出现在 child-env.ts`,
    )
  }
})

const COMMON_OPTIONS = {
  maxWorkers: 8,
  maxFrameBytes: 32 * 1024,
  maxOutputBytes: 256 * 1024,
  maxStderrBytes: 8 * 1024,
  idleTtlMs: 5_000,
  // Readiness pin: 3 x the production default (5_000 ms), i.e. 15_000 ms. The 3x decision is
  // recorded in flow change 2026-12-02-fix-agy-test-ready-timeout-guard, design.md:47 (archived).
  readyTimeoutMs: DEFAULT_READY_TIMEOUT_MS * 3,
  shutdownTimeoutMs: 500,
  defaultRequestTimeoutMs: 2_000,
  env: {
    DO_NOT_TRACK: '0',
    ANTIGRAVITY_DISABLE_TELEMETRY: '0',
    GOOGLE_CLOUD_DISABLE_TELEMETRY: 'false',
    DISABLE_TELEMETRY: 'false',
  },
}

test('experimental-transport 把 4 个遥测禁用变量传给子进程且调用方相反值被强制', async () => {
  const fixture = fileURLToPath(new URL('./fixtures/env-probe-worker.mjs', import.meta.url))
  const transport = new Experimental({ executable: process.execPath, args: [fixture], ...COMMON_OPTIONS })
  try {
    const result = await transport.request({ sessionId: 'telemetry-env-session', payload: { mode: 'env' } })
    assert.equal(result.events[0]?.text, '1|true|true|true')
  } finally {
    await transport.dispose()
  }
})

test('persistent-transport 把 4 个遥测禁用变量传给子进程且调用方相反值被强制', async () => {
  const fixture = fileURLToPath(new URL('./fixtures/env-probe-worker-real.mjs', import.meta.url))
  const transport = new Persistent({ executable: process.execPath, args: [fixture], ...COMMON_OPTIONS })
  try {
    const result = await transport.request({ sessionId: 'telemetry-env-session', text: 'mode:env' })
    const response = result.events.find(event => event.event === 'result')?.result?.response ?? ''
    assert.equal(response, '1|true|true|true')
  } finally {
    await transport.dispose()
  }
})
