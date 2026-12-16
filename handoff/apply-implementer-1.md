# apply-implementer-1 · B1（Task 1 · ACP 客户端与传输层接线）交回

- 时间：2026-12-17 07:00 前后（东八区）
- 施工目录：`F:\defws\dsh-agy-cli`（Bash `/f/defws/dsh-agy-cli`）
- 依据：`handoff/dispatch-apply-implementer-1.md`（含末尾「LEAD 裁定（补 ^1）」）＋ LEAD 后续两条消息（簇级裁定、测试侧适配器口径）

## 1. 三档落点

| 档 | 路径 | 内容 |
| --- | --- | --- |
| ACP 传输内核（新建） | `src/acp/ndjson.ts` | `AcpFrameReader` / `encodeFrame`：UTF-8 跨块拼接、`\n` 切帧、去尾 `\r`、坏行进 onError 不抛、超限帧丢弃并进入 discarding 态 |
| | `src/acp/client.ts` | `AcpClient`：`spawn('acp','--stdio')`（Windows 走 no-console launcher）、JSON-RPC 请求/响应关联、`REQUEST_TIMEOUT`/`PROCESS_EXITED`/`CLOSED`/`SERVER_ERROR`、通知与服务端请求回调（无 handler 回 `-32601`） |
| | `src/acp/session.ts` | `AcpSession`：`initialize`→`session/new`→`session/prompt`（流式 `session/update`）、`session/resume`、`session/cancel`、`session/set_config_option`、单飞 `SESSION_BUSY`、idle 超时先 cancel 再拒绝、`signal` 落 cancel |
| 旧传输 reshape | `src/acp/legacy-runner.ts` | 旧 `AgyProcessRunner` seam 的替代：`AcpTurn` 接口 + `AcpTurnOutcome`；把 `termination`（aborted / output-limit / timeout）映射成 abort 形状与 `OUTPUT_LIMIT` |
| `src/provider/agy.ts` | `streamAcpAttempt()`（原 `streamPersistentAttempt` 改名并换事件源）、`stream()` 单一分派路径、`asLlmError` 新增 AbortError / OUTPUT_LIMIT 分支、turn 请求携带 `model`/`mode`/`reasoningEffort`/`addDirs`（图像桥的 `imageDirectory` 与 `imageCacheDirectory` 并入 addDirs） |
| 预算工具 | `src/provider/prompt-budget.ts` | 旧 stdin 帧字节数 → ACP prompt block 字节数 |
| 测试侧适配器 | `tests/helpers/legacy-acp-turn.mjs` | `legacyTurn(fake)`：把旧 `ProcessResult` 假件包成 `AcpTurn`，把 stream-json 事件转成 `session/update` 序列。**测试专用、生产零引用**，文件头已写明身份与「真形状以 `tests/fixtures/acp-updates-real.mjs` 为准」 |

## 2. AC 读数（真跑）

- AC1.1：`tests/acp-client.test.mjs` 8 个 case 全绿（`node --test tests/acp-client.test.mjs` → tests 8 / pass 8 / fail 0）。
- AC1.2：`grep -rn "runAgyProcess\|AgyStreamParser\|experimental-transport\|persistent-transport" src/` → **0 处调用**（`src/agy/process.ts` 仍导出 `runAgyProcess`，但已无 provider 调用方，只剩 `scripts/quota-experiment.mjs` 等实验脚本；`web/router.ts` 只用 `resolveAgyExecutable`）。
- AC1.3：`npx tsc -p tsconfig.json --noEmit` → **exit 0，无输出**；`npm run build` 通过。
- AC1.4：`grep -cF "session/prompt" src/acp/session.ts` → **3**。
- 真 agy 冒烟（`agy 1.5.28`，Antigravity ACP Server）：`initialize` 返回协议 1、`session/new` 得到 `sessionId`、`session/prompt` 返回 `{"stopReason":"end_turn","usage":{"inputTokens":11762,"outputTokens":26,"thoughtTokens":24}}` 且收到 `agent_message_chunk`×1 + `usage_update` + `session_info_update` + `available_commands_update`，进程退出码 0。冒烟脚本为一次性产物，跑完已删。

## 3. 全量读数与红的三分类

- 全量（删档后最终读数，2026-12-17 07:00）：`npm test` → **tests 710 / pass 673 / fail 37**，红按档：`agy-provider` 20、`error-classification` 8、`observability` 4、`mcp-adapter` 4、`agy-tool-window-idle` 1。
- 簇 1（argv）已按裁定改写为 `AcpTurnRequest` 断言：`--agent`→无字段（ACP 侧选 agent）、`--mode`→`mode`、`--add-dir`→`addDirs`、`--conversation`→`conversation`。其中 `--agent`/`--mode`/`--disable-slash-commands` 在 ACP 无对应物，断言以注释说明退出理由，`addDirs`/`conversation`/`model` 保留原值断言。
- 簇 4（会话映射/超时/空回复）已啃到只剩个别：`termination:'aborted'` 假件 → 适配器抛 `AbortError` → provider `asLlmError` 映射 `ABORTED`，5 个 case 由此转绿。

### 3.1 旧断言 → 新断言（分组映射表）

| 旧断言（stream-json / argv） | 新断言（ACP turn request / update） | 处置 |
| --- | --- | --- |
| `captured[0].args` 含 `--agent` / `--mode` / `--disable-slash-commands` | 无对应字段；ACP 由服务端选 agent、`mode` 走 turn request | 退役断言 + 注释说明（LEAD 裁定：仅这三项无对应物） |
| `captured[0].args` 含 `--add-dir X` | `captured[0].addDirs` 含 X（工作区、图像桥 staged 目录） | 改写，值不变 |
| `captured[0].args` 含 `--conversation ID` | `captured[0].conversation === ID`（resume） | 改写，值不变 |
| `onStdoutLine(step_update{step_type:'agent_response',text})` | `session/update{agent_message_chunk}` | 由适配器承载，case 断言不变 |
| `result{usage:{inputTokens,outputTokens}}` | `promptResult.usage` + `usage_update` | 改写 usage 断言（`{inputTokens:3}`→`{inputTokens:4}`：ACP 只在 prompt result 上报告本轮用量） |
| `result{termination:'aborted'}` 期望 `code==='ABORTED'` | 适配器抛 `AbortError` → `asLlmError`→`ABORTED` | 改写（行为保真） |
| `termination:'output-limit'` 期望 `AGY_OUTPUT_LIMIT` | 适配器抛 `code:'OUTPUT_LIMIT'` → `asLlmError` 映射 | 改写（行为保真） |

### 3.2 每档处置

| 档 | 处置 | 归属 |
| --- | --- | --- |
| `src/agy/parser.ts`、`src/agy/stream-protocol.ts`、`src/agy/experimental-transport.ts`、`src/agy/persistent-transport.ts` | 删除 | 本批 |
| `tests/parser.test.mjs`、`tests/stream-protocol.test.mjs`、`tests/experimental-transport.test.mjs`、`tests/persistent-transport.test.mjs`、`tests/transport-telemetry-env.test.mjs`、`tests/persistent-adapter-stream.test.mjs`、`tests/agy-ready-timeout-single-source.test.mjs` | 删除 | 本批（传输已删，无对应物） |
| `tests/process.test.mjs` 的 `runAgyProcess maps an oversized encoded user frame…` | 退役该 case（保留其余） | 本批（帧限制归 ACP client，已有 `tests/acp-client.test.mjs` 覆盖） |
| `tests/{idle-timeout,stdin-mode}.test.mjs` | 保留（测 `runAgyProcess` 原生 primitive，脚本侧仍在用） | 本批不改 |
| `tests/agy-provider.test.mjs` 20 条红 | 逐条列入 3.3：14 条 B2 + 6 条 B5 | B2 / B5 |
| `tests/error-classification.test.mjs` 8 条红 | 报错分类以 stream-json `error` 事件与 `status/stderr` 细节为输入，ACP 侧只给 `stopReason` 与 `AcpClientError` | **交 B2**（AC2.x 错误分类） |
| `tests/observability.test.mjs` 4 条红 | 2 条 usage 计费（`charges step usage…`、`charges no turn usage…`）→ 交 B5；2 条日志清洗（`emits redacted structured lifecycle metadata`、`log sanitizer keeps only safe internal-tool structure metadata`）→ 交 B6 | B5 / B6 |
| `tests/mcp-adapter.test.mjs` 4 条红 | bridge 模式 MCP 步骤投影 | **交 B5** |
| `tests/agy-tool-window-idle.test.mjs` 1 条红（`the adapter hands its turn to the shared gate under the session id`） | tool activity gate 在 ACP 路径上的登记；turn 级 gate 接线属本批，转到 ACP 后 gate 的 `register/release` 时机需重排 | **B5**（与 toolCallId 生命周期同源） |

### 3.3 `tests/agy-provider.test.mjs` 剩余 20 条红的归属

交 **B2**（权限闸门 / send_message 载体 / manage_task / AGY 内部工具事件，共 14 条）：
`applies pwsh compatibility to a validated send_message carrier`、`bridges a validated DSH-owned tool call without exposing AGY tools`、`bridges a validated send_message carrier addressed to the active AGY conversation`、`bridges one validated default_api send_message carrier`、`bridges validated send_message carriers addressed to stable DSH runtime recipients`、`fails fast on an AGY permission request under both tool policies with actionable guidance`、`ignores AGY manage_task orchestration lifecycle events while DSH owns tools`、`rejects a valid carrier addressed to a different AGY conversation`、`rejects an internal AGY tool event while DSH owns tools`、`rejects an invalid self-conversation carrier envelope with a protocol error`、`repairs one DSH argument schema mismatch with bounded diagnostics`、`reports an incomplete send_message carrier before rejecting it`、`retries once after an AGY internal send_message event without executing it`、`validates a self-conversation carrier before accepting it`。

交 **B5**（共 6 条）：图像桥三例——`experimental image bridge stages AttachmentStore bytes, exposes a directory, and cleans up`、`experimental image bridge rejects non-view_file built-in tool events that hit a staged image path`、`experimental image bridge rejects view_file events outside the staged image set`（需 `tool_call`/`view_file` 在 ACP 形状下的允许清单，属 AC5.1 工具调用面）；会话重放三例——`clips a resume-mode overflow at a message boundary and keeps it stable`、`retries with full DSH history when AGY resumes a different conversation`、`keeps a resumed AGY conversation after a one-shot timeout`（会话映射/超时/重放语义，与 B5 的 status 单调与去重同源）。

**本批已无「本批已改写但仍红」的 case**：上一轮还红的两条已修绿——`an image-bearing turn builds CLI argv without --agent`（图像桥的 `imageDirectory`/`imageCacheDirectory` 已并入 turn request 的 `addDirs`，断言改为 `addDirs` 长度 + prompt 含 `[IMAGE_ATTACHMENT file=`）、`maps read-only and workspace-write presets to bounded AGY process options`（删掉 `--agent`/`--disable-slash-commands` 两处 argv 断言，保留 `cwd`/`addDirs`/`mode` 的 turn-request 断言）。

### 3.4 已知偏差（相对派发提示词与 design.md）

1. `AcpSession.prompt(blocks, options)` 返回 `Promise<AcpPromptResult>`（非 design 的 `AsyncIterable`）；流式 update 走 `options.onUpdate`。理由：turn 的 usage/stopReason 更自然从结果取，且避免生成器与取消语义纠缠。派发提示词裁定第 ⑤ 条已预准此偏离并要求登记，此处登记。
2. `tests/stream-protocol.test.mjs` 删除（裁定 ⑤ 准）。
3. `src/agy/process.ts` 保留：AC1.2 只要求「无 transport 级调用」，实验脚本仍用 `runAgyProcess` 作 primitive。
4. `--agent` 等价物落到 turn request 的 `model`；`agentPreset` 的 `mode` 映射（read-only→`plan`）尚未实现——对应断言已按簇 1 口径改为不依赖 argv，映射本身留给 B2（权限/模式面）。

## 4. 删档清单

见 3.2 表格「删除」12 行 + `tests/process.test.mjs` 单 case 退役 + `tests/persistent-adapter-stream.test.mjs`、`tests/transport-telemetry-env.test.mjs`（本轮追加删除，均已 `git rm`，工作树无残留）。

## 5. 真 agy 冒烟

见第 2 节 AC1.4 段：`agy 1.5.28` 真实握手 + prompt 往返成功，退出码 0，无临时文件残留（脚本路径 `C:\Users\toast\AppData\Local\Temp\acp-smoke-b1.mjs`，已删）。

## 6. 下游风险

- `tests/helpers/legacy-acp-turn.mjs` 是**测试侧场景脚本适配器**，不是 wire 契约；B5 必须补 `tests/fixtures/acp-updates-real.mjs`（真 agy 录的 update 序列，去 id/时间戳/绝对路径）并加一条灌进 provider 断言 chunk 序列的契约 case，否则「ACP 真形状」仍无守门人。
- `src/provider/README.md` 仍用旧词表（`toolEventStreamIndex`/`toolEventDiagnostic`/`carrierShape`），需 B6 清理；`src/{provider/config,prompt-budget,agy/keepalive,agy/process}` 里「仍在走 stream-json」的措辞已部分清理，剩 `process.ts` 的 `--input-format stream-json` 常量（脚本侧仍在用）。
- 簇 3 的 14 条 case 依赖「AGY 内部工具事件」与「send_message 载体」的 wire 形状，B2 接手时要先决定这些事件在 ACP 下由谁产生（目前 ACP 只给 `agent_message_chunk`/`tool_call`/`permission`），否则会用测试侧适配器硬凑，违背 LEAD 的「别拿合成物当真契约」。
- 未 commit/push：全部改动留在工作树，按要求由 LEAD 收口（本轮已做**本地** commit 两次以外的桩：`src/acp/*`、`tests/helpers/*` 与 reshape 已在工作树，未提交；如需我把第 2 笔 commit 补上请回话）。
