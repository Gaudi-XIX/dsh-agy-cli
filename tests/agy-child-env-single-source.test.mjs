import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'

// agy 的后台自更新在 agy 进程里派生 --bg-updater 子进程；官方开关
// AGY_CLI_DISABLE_AUTO_UPDATE 只认字面小写 'true'，且在读取更新 TTL 之前检查。
// 2026-11-29 那次 1.5.16 → 1.5.19 的自动更新之所以没被拦住，成因就是有一条
// spawn 路径没带这个键（该进程环境里根本没有它），不是值格式不对。
//
// 所以这里的守卫不是「再钉一次值」，而是钉住「带键的方式只有一个」：
//   1. 字面键只许出现在单源模块 src/agy/child-env.ts；
//   2. 任何既 spawn 又解析 agy 可执行文件的源文件，必须经单源函数拼 env。
// 任何新增的 agy spawn 点若复制一份 env 字面量或自己拼 env，这里立即转红。

const repoRoot = fileURLToPath(new URL('../', import.meta.url))
const scanRoots = ['src', 'scripts']
const sourceExtensions = new Set(['.ts', '.mjs'])
const singleSourceFile = 'src/agy/child-env.ts'
const lockKey = 'AGY_CLI_DISABLE_AUTO_UPDATE'

async function collectSourceFiles(dir) {
  const out = []
  const entries = await readdir(join(repoRoot, dir), { withFileTypes: true })
  for (const entry of entries) {
    const relative = `${dir}/${entry.name}`
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'lib') continue
      out.push(...await collectSourceFiles(relative))
      continue
    }
    const dot = entry.name.lastIndexOf('.')
    if (dot < 0) continue
    if (!sourceExtensions.has(entry.name.slice(dot))) continue
    out.push(relative)
  }
  return out
}

const allSourceFiles = (await Promise.all(scanRoots.map(collectSourceFiles))).flat().sort()

test('锁键字面量只出现在单源模块 src/agy/child-env.ts', async () => {
  const hits = []
  for (const file of allSourceFiles) {
    const source = await readFile(join(repoRoot, file), 'utf8')
    const lines = source.split('\n')
    lines.forEach((line, index) => {
      if (line.includes(lockKey)) hits.push(`${file}:${index + 1}`)
    })
  }
  assert.deepEqual(
    hits,
    [`${singleSourceFile}:${(await lockKeyLineInSingleSource())}`],
    `锁键字面量出现在单源之外：${hits.join(', ')}`,
  )
})

async function lockKeyLineInSingleSource() {
  const source = await readFile(join(repoRoot, singleSourceFile), 'utf8')
  const lines = source.split('\n')
  const index = lines.findIndex(line => line.includes(lockKey))
  assert.ok(index >= 0, '单源模块缺少锁键定义')
  return index + 1
}

test('既 spawn agy 又解析可执行文件的源文件必须经单源拼 env', async () => {
  const offenders = []
  for (const file of allSourceFiles) {
    const source = await readFile(join(repoRoot, file), 'utf8')
    const spawns = /\bspawn\s*\(/.test(source)
    if (!spawns) continue
    const touchesAgy = source.includes('resolveAgyExecutable') || file.startsWith('src/agy/')
    if (!touchesAgy) continue
    if (!source.includes('buildAgyChildEnv(')) offenders.push(file)
  }
  assert.deepEqual(offenders, [], `以下源文件 spawn agy 但未走单源 env：${offenders.join(', ')}`)
})

test('单源模块导出 AGY_CHILD_ENV 与 buildAgyChildEnv', async () => {
  const source = await readFile(join(repoRoot, singleSourceFile), 'utf8')
  assert.match(source, /export const AGY_CHILD_ENV/)
  assert.match(source, /export function buildAgyChildEnv/)
  assert.match(source, /Object\.freeze\(/)
})

test('单源函数把锁键放在末位：调用方传入其它值也强制为 true', async () => {
  const { buildAgyChildEnv } = await import('../lib/agy/child-env.js')
  const env = buildAgyChildEnv({ SOME: 'x' }, { AGY_CLI_DISABLE_AUTO_UPDATE: '1' })
  assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true')
  assert.equal(env.SOME, 'x')
})

test('宿主 env 为 false/TRUE 时也强制为 true（02:29 成因的对称面）', async () => {
  const { buildAgyChildEnv } = await import('../lib/agy/child-env.js')
  for (const hostile of ['false', '1', 'TRUE', 'no']) {
    const env = buildAgyChildEnv({ AGY_CLI_DISABLE_AUTO_UPDATE: hostile })
    assert.equal(
      env.AGY_CLI_DISABLE_AUTO_UPDATE,
      'true',
      `宿主 env=${hostile} 未被单源覆盖`,
    )
  }
  // base 与 extra 同时给相反值时，末位锁键仍胜出。
  const both = buildAgyChildEnv(
    { AGY_CLI_DISABLE_AUTO_UPDATE: 'false' },
    { AGY_CLI_DISABLE_AUTO_UPDATE: '1' },
  )
  assert.equal(both.AGY_CLI_DISABLE_AUTO_UPDATE, 'true')
})
