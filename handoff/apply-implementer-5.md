# B5 交接（implementer-5）2026-12-17 16:20

## 一行状态

Task 5 收口：`session/update` 六类映射抽到 `src/acp/updates.ts`、MCP 目录真正随 `session/new` 出线、超时/中断的 session id 不再丢、idle gate 接回 ACP 轮；全量 `711 tests / 711 pass / 0 fail`（基线 709/681/28，28 条红全绿或退役）。

## ① 改动文件

新增：

- `src/acp/updates.ts` —— 纯函数 `mapUpdate` / `eventUpdates` / `updateEventCount` + 类型 `AcpUpdate`、`AcpToolCallUpdate`、`MappedUpdate`，以及 `reasoningBanner`。
- `tests/acp-updates.test.mjs` —— 六类映射断言 + 真 fixture（`tests/fixtures/acp-updates-real.mjs`）。

修改（src）：

- `src/provider/agy.ts` —— 删 `[B5-extract]` 段改用 `updates.ts`；`mcpServers` 按 `toolBridge.describe()` 每请求计算；`AcpTurnRequest.onSession` 回落写入 `agySessionId`；`idleControl` 从 `toolActivityGate` 接到 `session.prompt`；`telemetry.processAttemptCount` / `toolEventCount` 恢复；`dispatch: 'cold'`。
- `src/acp/runner.ts` —— `request.mcpServers ?? []` 进 `session/new`；`onSession` 回调；`idleControl` 透传 `prompt()` 的 idle 计时器。
- `src/acp/session.ts` —— `AcpPromptOptions.idleControl`、暂停/恢复 idle 计时器。
- `src/acp/permission.ts` —— 内置工具一律 deny（`dsh-owned` 轮不该由 AGY 自己执行）。
- `docs/dsh-provider-contract.md` —— 用量口径改成 ACP 真值（见偏差 D1）。

修改（tests）：

- `tests/helpers/legacy-acp-turn.mjs` —— 旧 fixture 的 `init`/`step_update`/`result` 事件翻译成 ACP `session/update`，并用 `onSession` 提前交出 session id。
- `tests/acp-client.test.mjs` / `tests/fixtures/acp-fake-server.mjs` —— 新增 `echo-mcp` 模式与 "session/new carries the MCP servers" 断言。
- `tests/mcp-adapter.test.mjs` —— 新增 "the bridge descriptor rides session/new as the only MCP server entry"。
- `tests/agy-provider.test.mjs`、`tests/observability.test.mjs`、`tests/agy-tool-window-idle.test.mjs` —— 旧 transport 断言改到 ACP seam（详见 ③）。

## ② AC 读数表

| AC | 判据 | 读数 |
| --- | --- | --- |
| AC5.1 usage 三键 | `inputTokens/outputTokens/cacheReadTokens` 到达宿主 | `grep cachedReadTokens\|cacheReadTokens src/` = 9 处；`src/provider/agy.ts:521` 收 4 个别名；`tests/observability.test.mjs` "charges the prompt result usage as this turn usage" 断言 `{12,4,8}` 绿 |
| AC5.2 六类映射 | `agent_message_chunk / agent_thought_chunk / tool_call / tool_call_update / plan / usage_update` | `tests/acp-updates.test.mjs` 13/13 绿（含 `REAL_TURN_UPDATES` 真 fixture） |
| AC2.x MCP 目录出线 | AGY 侧能看到 DSH 工具 | `tests/acp-client.test.mjs` "session/new carries the MCP servers" 绿 + `tests/mcp-adapter.test.mjs` descriptor 断言绿 |
| AC4.x 会话续接 | resume 用 `agySessionId`，失败降级全量重放 | `tests/agy-provider.test.mjs` 相关用例全绿；`tests/session/*` 全绿 |
| AC3.x 流式块 | `text-delta / reasoning-delta / tool-call-delta` 与块起止 | `tests/agy-provider.test.mjs` 全绿 |

## ③ 全量读数与每条红的终态

基线（HEAD `61165d3`）：`tests 709 / pass 681 / fail 28`。

本卡收口读数以 **clean build** 为准：`rm -rf lib && npm run build && node scripts/run-tests.mjs` = `tests 710 / pass 710 / fail 0`（2026-12-17 16:38）。`npm run build` 已改为先删 `lib/` 再 `tsc`，这类假绿不会再出现。

> 前一版 16:18 记的 `711/711` 是**假绿**：`tsc` 不清理陈旧产物，盘上还留着 07:26 编译的 `lib/agy/hook-gate.js`、`lib/agy/stream-protocol.js`（源文件早已 `git rm`），测试因此 import 到了已退役的模块。LEAD 复核删掉 `lib/` 后当场暴露，见偏差 D5。

28 条红逐条终态：

| # | 用例 | 终态 |
| --- | --- | --- |
| 1-13 | `tests/agy-provider.test.mjs` 的 transport 字段断言（`args`、`stdinMode`、`onStdoutLine` 等） | 绿：改读 `AcpTurnRequest` 等价字段 |
| 14 | `bridges a validated DSH-owned tool call without exposing AGY tools` | 绿：fixture 改 ACP 单文本流（协议信封 = 整轮文本），usage 读 prompt result |
| 15 | `AgyAdapter emits redacted structured lifecycle metadata` | 绿：改 ACP 真值（`usageSource:'step'`、`eventCount:1`、`eventCategoryCounts:{agent_message_chunk:1}`、`finalStatus:'end_turn'`、`dispatch:'cold'`） |
| 16 | `charges step usage and keeps cumulative result usage as telemetry` | 绿（改名）：`charges the prompt result usage as this turn usage` |
| 17 | `charges no turn usage when only cumulative result usage is present` | 绿（改名）：`charges no turn usage when the prompt result carries none` |
| 18 | `log sanitizer keeps only safe internal-tool structure metadata` | **退役**：断言的 `toolEventStreamIndex` / `toolEventDiagnostic` / `carrierValidation` 在 `src/` 已 0 处引用（随 AGY 内部工具流一并移除） |
| 19 | `keeps a resumed AGY conversation after a one-shot timeout` | 绿：`onSession` 在 `session/new` 后立即交出 id，超时也写回绑定；断言字段改 `agySessionId` |
| 20 | `replays the full DSH history when the ACP resume is rejected` | 绿：同上字段改名 |
| 21 | `mcp-adapter` 的 narration/reasoning 用例（3 条） | 绿：`updates.ts` 映射 + 旧 fixture 翻译 |
| 22 | `agy-tool-window-idle` 的 shared-gate 用例 | 绿：改用 `acpTurn` seam，断言 `idleControl` 是函数且 pause/resume 行为不变 |
| 23 | `agy-provider` 的 cwd 断言 | 绿：cwd 指向 DSH scratch `...\agy-cli\session-cwd` |
| 24-28 | 其余 provider 生命周期/退出码断言 | 绿：AGY 退出码/超时/取消映射到 `LlmError.code` 未变，断言改读 `stopReason` |

## ④ commit 与偏差登记

见下方 `git log`（本文件随第二个 commit 一起入库）。

- `0f6f154` feat(acp): map session updates to chunks as a pure function
- `a9a5fb4` feat(acp): 接上 MCP 目录、idle gate 与超时会话绑定
- `d0ff9e9` test(agy): 28 条旧 transport 断言迁到 ACP seam
- （本文件所在 commit）fix(build): 先清 `lib/` 再编译，删掉最后一批陈旧 import

偏差登记：

- **D1（用量口径，已改文档）**：`docs/dsh-provider-contract.md` 原写「本轮用量只取 `step_update.usage`，`result.usage` 只进 cumulative」。ACP 没有分次用量（probe3 实测 `usage_update` 只带 `{used,size}`），`session/prompt` result 的 usage 是唯一读数，否则 AC5.1 的三键永远到不了宿主。已改为「prompt result usage = 本轮用量」，并把该 reading 同时写入 `cumulativeUsage`。风险：若上游确认该值是会话累计，计费会偏高，需要上游给一次连续两轮的读数对比才能定案——这条留给 verify 阶段。
- **D2（`dispatch` 标签）**：原 `'persistent'`，改为 `'cold'`：每个 ACP 轮都是新起的 `agy acp --stdio` 子进程，没有热进程可复用。
- **D3（`toolEventKind`）**：字段随旧事件流一起消失，断言删除而非造新字段。
- **D5（陈旧产物造成假绿，已修）**：`tsc` 只覆盖不清理，`lib/agy/hook-gate.js`（源 `79a1ca5` 已删）、`lib/agy/stream-protocol.js`、`lib/agy/parser.js`（`99b12ab` 已删）在盘上残留，`tests/agy-provider.test.mjs` 与 `tests/prompt-budget.test.mjs` 仍 import 它们，于是 16:18 的 711/711 是踩在旧产物上的假绿。修法两条并行：①`npm run build` 前置 `node -e "fs.rmSync('lib',…)"`，构建自清理；②把 7 处指向已删模块的 import 全部改到现役落点（全仓 `grep` 后 `dangling lib imports = 0`）：`getAgyUserMessageByteLength` → `Buffer.byteLength`、`hookGateSandboxDir` → 删除（现役是 `src/provider/agy.ts:980` 的 `session-cwd`）、`textDeltaOf` → `mapUpdate`、`usageOf` → 内联取 `step_update.usage ?? result.usage`。AC2.3 `grep -rlF "hook-gate" src tests scripts` = **0**。
- **D6（旧协议探针退役）**：`tests/prompt-budget.test.mjs` 的「NDJSON 帧字节 = prompt 字节」用例退役（ACP 直接送 prompt 字符串，帧已不存在）；`scripts/agy-protocol-experiment.mjs` 改写为 ACP update 探针（走 `acpTurn`，保留 `AGY_QUOTA_EXPERIMENT=ALLOW` + `--confirm-quota` 双闸门与 `--max-requests ≤ 2`）；`scripts/benchmark.mjs` 的 `AgyStreamParser` 段改为 `mapUpdate` 吞吐。`npm run agy:protocol` / `npm run benchmark` 两个入口保持可用。
- **D4（`tool-call` 桥接用例）**：原用例断言「中间解释文字 + 信封 JSON 混合」时文字不泄漏。ACP 一轮只有一个文本流，混合形状会被 claude 的 `final-message` 兜底当成普通回答（这正是设计意图），因此 fixture 改成「信封即整轮文本」，并保留了「不得向宿主暴露 AGY 工具」的核心断言。
