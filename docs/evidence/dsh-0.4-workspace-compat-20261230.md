# DSH 0.4 工作区形状与 resolveDshContext 兼容实测（2026-12-30）

本件是 `src/dsh/context.ts` 工作区信任判据改版（DSH 0.4 `environments.mainDirectory` + 旧版 `path`/`status()` 双形状）的取证与复现记录。读数只来自只读解包、只读存储与本地测试，未重启宿主、未改 `workspace.json`／profile。

## 1. 元信息

- 实测时点：2026-12-30 00:55–01:09（本机时，星期三）
- 运行中宿主：DeepSeek Harness 0.4.0-rc.2（`engines.dsh` 已接受 0.4 预发布；本次未改版本号）；`DSH_HOME=D:\AgentData\dsh\data`，profile `desktop`
- 宿主包取证源：`D:/DSH/resources/app.asar`（按 asar header 只读解包到 `D:/work-session/_drafts/20261230-dsh-agy-cli-04/asar`，未写宿主目录）
- 被改代码：`src/dsh/context.ts`（唯一改动点是 workspace 判据与新增 `workspaceDirectoryOf`）；`src/index.ts` 只加一个类型导出
- 现场故障读数（未重启前的宿主产生）：
  - AGY 侧 `%TEMP%\dsh-agy-cli-diagnostic.jsonl:596,598`：`"event":"agy.request.failed"`，`"bridgeOutcome":"context-rejected"`，`"errorCode":"DSH_WORKSPACE_MISMATCH"`，`toolSchemaCount` 141 与 25，`toolCallCount:0`，`processAttemptCount:0`（未拉起 AGY 子进程）
  - DSBOT 侧 `D:\AgentData\dsh\data\bot\logs\diagnostics.jsonl:1466,1473`：`DSH session workspace is not trusted`，`code=DSH_WORKSPACE_MISMATCH`，`sessionId=session-85bbe006-2bbc-472a-8436-3540e2adb524`，时间 2026-12-30 00:23:44 与 00:48:12

## 2. 宿主 0.4 真实形状（app.asar 内源码 + 活存储）

| 事实 | 出处（解包后路径，行号为包内 `src`） |
|---|---|
| 包版本 `0.4.0-rc.2`，描述为 “Workspace entity registry (ctx.workspaceRegistry)” | `@deepseek-ai/dsh-workspace/package.json` |
| `Workspace` 公开接口只有 `id`／`defaultEnvironmentId`／`title`／`createdAt`／`updatedAt`／`sessionIds`／`getSessionHeaders`…，**无 `path`、无 `status()`** | `dsh-workspace/src/types.ts:180-262` |
| 目录在环境里：`Environment.resources` 至少一项，第一项就是主目录；`mainDirectory(id)` 是唯一读法 | `src/types.ts:41-96`、`src/environments.ts:76-78,163-165` |
| `resolveByPath(path)` = `startingIn(realpath(path))[0]`，按“默认环境的 mainDirectory 与 canonical path 字符串相等”匹配 | `src/index.ts:961-1004` |
| 记录迁移：任何仍带 `path` 的旧记录会在启动重写时被拒绝，实体不再有该字段 | `src/entity.ts:78-90` |
| 活存储 6 条 workspace：`tables.workspaces[<id>]` 键集合恒为 `title`／`defaultEnvironmentId`／`sessionIds`／`createdAt`／`updatedAt`；`tables.environments[<envId>].resources[0].path` 才是目录 | `D:\AgentData\dsh\data\storages\workspace.json`（6 workspace / 6 environment） |

## 3. 修复前的失败判据

旧 `resolveDshContext` 在 `workspaceRegistry.resolveByPath(canonicalCwd)` 之后先要求 `typeof workspace.path === 'string'`，再 `canonicalDirectory(workspace.path) === canonicalCwd`，最后可选 `workspace.status() === 'ok'`。0.4 记录上没有 `path`（也没有 `status`），第一道判据即 `DSH_WORKSPACE_MISMATCH`，与 §1 的两处现场错误码一致。探针把这条旧判据同时打印为 `oldPredicateWouldThrowMismatch`。

## 4. 只读探针与实测读数

探针：`probes/dsh-workspace-shape.mjs`（只读 `storages/workspace.json` 与给定会话日志，不写宿主状态）。命令：

```bash
cd D:/defws/dsh-agy-cli
npm run build
DSH_HOME=D:/AgentData/dsh/data node probes/dsh-workspace-shape.mjs \
  --session-file D:/AgentData/dsh/data/sessions/--D-DSBOT--/session-85bbe006-2bbc-472a-8436-3540e2adb524/session.v4.jsonl.zstd
```

读数（原样，退出码 0）：

```json
{
  "statePath": "D:\\AgentData\\dsh\\data\\storages\\workspace.json",
  "cwd": "D:\\DSBOT",
  "sessionSource": "D:/AgentData/dsh/data/sessions/--D-DSBOT--/session-85bbe006-2bbc-472a-8436-3540e2adb524/session.v4.jsonl.zstd",
  "sessionHeaderCwd": "D:\\DSBOT",
  "workspaceId": "e82b4128-6d03-41a9-9537-d1b7553ac30a",
  "workspaceRecordKeys": ["title", "defaultEnvironmentId", "sessionIds", "createdAt", "updatedAt"],
  "workspaceHasPath": false,
  "workspaceHasStatus": false,
  "defaultEnvironmentId": "75777431-95a6-4a94-9c76-b06a0afa58ab",
  "environmentMainDirectory": "D:\\DSBOT",
  "oldPredicateWouldThrowMismatch": true,
  "afterFix": {
    "state": "ready",
    "sessionState": "trusted",
    "workspaceState": "trusted",
    "sandboxMode": "workspace-write",
    "permissionPreset": "workspace-write",
    "approvalPolicy": "ask",
    "toolSchemaCount": 1
  },
  "negativeControl": { "error": "DSH_WORKSPACE_MISMATCH" }
}
```

第二条读数（另一工作区，`D:\defws`，会话 `session-ab64619d-…`，`--session-file …/--D-defws--/session-ab64619d-6a40-430c-b5ac-6174993c3acf/session.v4.jsonl.zstd`）：`workspaceId=7c1def2b-08e0-4a56-94fe-866a0c9301b5`、`defaultEnvironmentId=8fcd750d-7386-438a-92f0-bf52b255bfe0`、`environmentMainDirectory=D:\defws`，`afterFix.state=ready`，`negativeControl.error=DSH_WORKSPACE_MISMATCH`，退出码 0。

负面控制的意思：同一路径与同一会话下，把 `environments.mainDirectory` 换成抛 `environment record missing`，`resolveDshContext` 仍以 `DSH_WORKSPACE_MISMATCH` 失败——修复没有把“环境不可信”放宽成“照发”。

## 5. 测试读数

- `npm run typecheck`：无输出、无类型错误（构建前置同一 `tsc -p tsconfig.json` 通过）。
- `npm test`（构建 + `node scripts/run-tests.mjs`）：`tests 786`、`pass 786`、`fail 0`、`cancelled 0`、`skipped 0`、`todo 0`，`duration_ms 63481.8`。改前基线 784 项，本次新增 2 项（0.4 形状信任成功、0.4 不可信记录 6 种失败分支）。
- 新增用例在 `tests/dsh-context.test.mjs`：`resolveDshContext trusts a DSH 0.4 workspace through its default environment`、`resolveDshContext fails closed for an untrustworthy DSH 0.4 workspace record`；旧形状（`path` + `status`）用例全部原样保留并通过。

## 6. 兼容策略与边界

- 按能力探测，不按版本号分支：`typeof workspace.path === 'string'` → 旧 0.3 判据（路径 canonical 比对 + 可选 `status()`）；否则要求 `workspace.defaultEnvironmentId` 是字符串且 `workspaceRegistry.environments.mainDirectory` 可调用 → 取目录后仍由本仓 `canonicalDirectory` 重新 realpath/stat 再与 canonical cwd 比对；两种形状都不成立 → `DSH_WORKSPACE_MISMATCH`。
- 校验强度未降：目录必须是绝对、存在、非盘根；canonical 比对仍是本仓自己算的，不采信 `resolveByPath` 的匹配结果；环境记录缺失或畸形一律 mismatch。
- 未改 `engines.dsh`、版本号、profile／`workspace.json`、宿主文件；生效需宿主重启（profile 里插件是 Junction 指向 `D:/defws/dsh-agy-cli`，运行中宿主加载的是旧 `lib`）。

## 7. 重启后真机核对（由用户执行重启，agent 不重启宿主）

1. 在 `D:\DSBOT`（或任一已有 workspace 的目录）新建/打开会话，模型选 AGY，开启工具发一条会用到工具的请求。
2. 预期：请求不再以 `DSH_WORKSPACE_MISMATCH` 失败；`%TEMP%\dsh-agy-cli-diagnostic.jsonl` 尾部不再出现 `"errorCode":"DSH_WORKSPACE_MISMATCH"`，且出现工具调用事件（`toolCallCount` 增长、`bridgeOutcome` 不再是 `context-rejected`）。
3. DSBOT 侧 `bot/logs/diagnostics.jsonl` 不再出现 `DSH session workspace is not trusted`。
4. 可复跑 §4 探针（不含重启）确认静态判据仍为 `ready`。

## 8. 未覆盖与风险

- 宿主未重启，本次是“同一 fail-closed 函数 + 真实 0.4 记录 + 真实会话头”的函数级实测，不是重启后的端到端 AGY 轮次。
- 设计内仍失败的场景：会话 `header.cwd` 与它所属 workspace 的默认环境主目录不一致（例如宿主把会话工作目录移出工作区）时依旧 `DSH_WORKSPACE_MISMATCH`；无 `workspaceRegistry` 的 headless profile 依旧 `DSH_WORKSPACE_UNAVAILABLE`；这些是原有安全边界，未放宽。
- 若会话所在目录在 0.4 里没有对应 workspace（历史 bootstrap 未覆盖的目录），仍按设计 mismatch；需在宿主里为该目录建 workspace，不在本次改动范围。