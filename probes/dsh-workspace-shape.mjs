// probes/dsh-workspace-shape.mjs —— 只读探针：在活的 DSH 工作区/环境记录上跑 resolveDshContext（DSH 0.4 形状）。
// 判据不在这里：被测函数是仓内 lib/dsh/context.js 的 resolveDshContext。
// 前置：先 `npm run build`；DSH_HOME 指向运行中的宿主（默认取环境变量或 ~/.dsh）。
// 用法：node probes/dsh-workspace-shape.mjs [--workspace-json <path>] [--cwd <dir>] [--session-file <session.v4.jsonl.zstd>]
// 只读：仅读取 storages/workspace.json 与给定的会话日志；不写任何宿主状态，不重启宿主。
// 退出码：0 = 修复后 ready 且旧代码判定会失败（两条都成立）/ 1 = 断言失败 / 2 = 环境不足。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { realpath } from 'node:fs/promises'
import { resolveDshContext, DshContextError } from '../lib/dsh/context.js'

function parseArgs(argv) {
  const options = { workspaceJson: null, cwd: null, sessionFile: null }
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index]
    if (key === '--workspace-json') options.workspaceJson = argv[(index += 1)]
    else if (key === '--cwd') options.cwd = argv[(index += 1)]
    else if (key === '--session-file') options.sessionFile = argv[(index += 1)]
    else throw new Error('unknown argument: ' + key)
  }
  return options
}

function defaultWorkspaceJson() {
  const home = process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
  return path.join(home, 'storages', 'workspace.json')
}

/** First line of a stored session log: the host's own header record. */
function readSessionHeader(file) {
  const text = zlib.zstdDecompressSync(fs.readFileSync(file)).toString('utf8')
  return JSON.parse(text.split('\n')[0])
}

function lookup(services) {
  return { get: name => services[name] }
}

const options = parseArgs(process.argv.slice(2))
const statePath = options.workspaceJson ?? defaultWorkspaceJson()
if (!fs.existsSync(statePath)) {
  console.error('prereq-failed: workspace state not found: ' + statePath)
  process.exit(2)
}
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
const workspaces = state.tables?.workspaces ?? {}
const environments = state.tables?.environments ?? {}

let sessionHeader
if (options.sessionFile !== null) {
  sessionHeader = readSessionHeader(options.sessionFile)
  if (typeof sessionHeader.id !== 'string' || typeof sessionHeader.cwd !== 'string') {
    console.error('prereq-failed: session header carries no id/cwd')
    process.exit(2)
  }
}
const cwd = await realpath(sessionHeader?.cwd ?? options.cwd ?? process.cwd())

const environmentMainDirectory = id => {
  const record = environments[id]
  if (record === undefined) throw new Error('environment record missing')
  return record.resources[0].path
}

let matchedWorkspaceId
let matchedWorkspace
for (const workspaceId of state.global?.workspaceIds ?? []) {
  const record = workspaces[workspaceId]
  if (record === undefined) continue
  const directory = await realpath(environmentMainDirectory(record.defaultEnvironmentId))
  if (directory === cwd) { matchedWorkspaceId = workspaceId; matchedWorkspace = record; break }
}
if (matchedWorkspace === undefined) {
  console.error('prereq-failed: no workspace starts in ' + cwd)
  process.exit(2)
}

const recordKeys = Object.keys(matchedWorkspace)
const hasPath = typeof matchedWorkspace.path === 'string'
const hasStatus = typeof matchedWorkspace.status === 'function'
const environmentPath = environmentMainDirectory(matchedWorkspace.defaultEnvironmentId)
// 旧代码的第一道 workspace 判据就是 `typeof workspace.path !== 'string'` ⇒ mismatch。
const oldPredicateWouldThrowMismatch = !hasPath

const sessionId = sessionHeader?.id ?? matchedWorkspace.sessionIds[0]
if (typeof sessionId !== 'string') {
  console.error('prereq-failed: no session id to bind')
  process.exit(2)
}
const session = { id: sessionId, header: { id: sessionId, cwd }, events: [] }
const registry = {
  resolveByPath: async requested => {
    const canonical = await realpath(requested)
    if (canonical !== cwd) return undefined
    return { ...matchedWorkspace, id: matchedWorkspaceId }
  },
  environments: { mainDirectory: environmentMainDirectory },
}
const baseServices = {
  sessions: { get: id => id === sessionId ? session : undefined },
  workspaceRegistry: registry,
  sandboxPolicy: { resolve: () => ({ mode: 'workspace-write', workspaceRoot: cwd }) },
  permissionPresets: { current: () => 'workspace-write' },
  approval: { config: { policy: 'ask' }, overrideOf: () => undefined },
}

const readings = {
  statePath,
  cwd,
  sessionSource: sessionHeader === undefined ? 'workspace.sessionIds[0] (synthetic header)' : options.sessionFile,
  sessionHeaderCwd: sessionHeader?.cwd ?? null,
  workspaceId: matchedWorkspaceId,
  workspaceRecordKeys: recordKeys,
  workspaceHasPath: hasPath,
  workspaceHasStatus: hasStatus,
  defaultEnvironmentId: matchedWorkspace.defaultEnvironmentId,
  environmentMainDirectory: environmentPath,
  oldPredicateWouldThrowMismatch,
}

let snapshot
try {
  snapshot = await resolveDshContext(lookup(baseServices), { sessionId, toolSchemaCount: 1 })
  readings.afterFix = snapshot
} catch (error) {
  readings.afterFix = { error: error instanceof DshContextError ? error.code : String(error) }
}

let negativeControl
try {
  await resolveDshContext(lookup({
    ...baseServices,
    workspaceRegistry: {
      resolveByPath: registry.resolveByPath,
      environments: { mainDirectory: () => { throw new Error('environment record missing') } },
    },
  }), { sessionId, toolSchemaCount: 1 })
  negativeControl = { error: 'none' }
} catch (error) {
  negativeControl = { error: error instanceof DshContextError ? error.code : String(error) }
}
readings.negativeControl = negativeControl

console.log(JSON.stringify(readings, null, 2))
const ok = snapshot?.state === 'ready' && oldPredicateWouldThrowMismatch && negativeControl.error === 'DSH_WORKSPACE_MISMATCH'
process.exit(ok ? 0 : 1)