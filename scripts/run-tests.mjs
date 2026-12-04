import { readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'

const testsDirectory = fileURLToPath(new URL('../tests/', import.meta.url))
const files = (await readdir(testsDirectory, { withFileTypes: true }))
  .filter(entry => entry.isFile() && entry.name.endsWith('.test.mjs'))
  .map(entry => fileURLToPath(new URL(`../tests/${entry.name}`, import.meta.url)))
  .sort()

if (files.length === 0) {
  console.error('No test files found')
  process.exitCode = 1
} else {
  // 【依据出处】
  // F:/defws/.agents/flow/agy-round2-orchestration-20261201.md §4.1（已归档文档；仓内原本
  // 查不到这个依据，所以钉在这个数字旁边）。
  //
  // 【同 HEAD 下 node --test tests/*.test.mjs 实测读数】
  // 单路（隔离 DSH_HOME）：536 pass / 0 fail，36.3s。
  // 2 路并行（隔离或共享 DSH_HOME）：双双 536 pass / 0 fail。
  // 4 路并行必红：共享 DSH_HOME 时 3/4/5 fail；各进程独立 DSH_HOME 时 5/5/3/3 fail；
  // 四进程共用同一个新建冷 DSH_HOME 时 3/4/3/5 fail。
  //
  // 【4 路假红的机制】
  // 并行 node 子进程抢核，transport 测试把 readyTimeoutMs 钉在 2_000（生产默认
  // DEFAULT_READY_TIMEOUT_MS = 5_000），超时报 WORKER_START_FAILED /
  // "Persistent AGY worker did not become ready in time"；与 DSH_HOME 是否隔离无关。
  //
  // 【前置】缺 DSH_HOME 会硬失败：插件运行态（hook 门禁沙箱、历史图片缓存、
  // 会话映射、运行态配置）一律落在 <DSH_HOME>/agy-cli 下，不再回落 ~/.dsh。
  // 跑测试请显式给一个隔离数据根：DSH_HOME=$(mktemp -d) npm test。
  //
  // 【口径】
  // 4 是「不追求并发、把并发压到不会因抢核假红的低值」的保守选择，不是已验证的安全
  // 上限；2 路绿只是本机经验读数，不构成允许 2 路并发的依据；真修法（按核数自适应 /
  // 提高 ready 超时 / 沙箱隔离）属 realworker 卡。
  const child = spawn(process.execPath, ['--test', '--test-concurrency', '4', ...files], {
    stdio: 'inherit',
    shell: false,
    windowsHide: true,
  })
  await new Promise(resolve => {
    let settled = false
    const finish = value => {
      if (settled) return
      settled = true
      process.exitCode = value
      resolve()
    }
    child.once('error', () => finish(1))
    child.once('close', (code, signal) => finish(code ?? (signal === null ? 1 : 1)))
  })
}
