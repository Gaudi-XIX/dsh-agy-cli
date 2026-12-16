# progress · apply-implementer-1（B1 / Task 1）

## 终点状态：部分完成，红的全部有名有姓（无「不知道归谁」）

- 施工目录 `F:\defws\dsh-agy-cli`，分支 `main`，**本地** commit 两笔：
  - `c62d681 feat(acp): add NDJSON transport, ACP client, session and turn runner`
  - `99b12ab refactor(agy): hand the provider to ACP and retire the stream-json transport`
  - 未 push；`PRODUCT.md` 与 `docs/release-0.14.0-report-20261118.md` 未入提交。
- 全量读数（07:00）：**tests 710 / pass 673 / fail 37**。
- 红按档：`tests/agy-provider.test.mjs` 20、`tests/error-classification.test.mjs` 8、`tests/observability.test.mjs` 4、`tests/mcp-adapter.test.mjs` 4、`tests/agy-tool-window-idle.test.mjs` 1。

## 归属（详见 `handoff/apply-implementer-1.md`）

- **B2**：14 条（send_message 载体 / permission / manage_task / AGY 内部工具事件）＋ `error-classification` 8 条。
- **B5**：6 条（图像桥 3、会话重放 3）＋ `mcp-adapter` 4 条 ＋ `observability` 2 条 usage 计费 ＋ `agy-tool-window-idle` 1 条。
- **B6**：`observability` 2 条（日志清洗）。
- **本批**：0 条仍红；已改写/退役的都在表里，且在最终读数里是绿或不存在。

## 已绿的关键证据

- `tests/acp-client.test.mjs` 8/8；`tests/acp-updates-real.test.mjs` 1/1（真 agy 捕获的 update 序列 → provider chunk 契约）。
- AC1.2 grep 命中 0；AC1.3 `tsc` exit 0；AC1.4 `session/prompt` 3 处。
- 真 agy 1.5.28 握手 + prompt 往返成功（`end_turn`，`inputTokens:11762`）。

## 卡条 / 未完成

- 图像桥三例在 ACP 形状下的 `view_file` 允许清单：需 B5 决定事件由谁产生（目前 ACP 只给 `agent_message_chunk`/`tool_call`/`permission`）。
- `src/provider/README.md` 仍是旧词表；`process.ts` 的 `--input-format stream-json` 常量随脚本保留。
- 若 LEAD 要 AC1.2 更绝对（`runAgyProcess` 从 `src/agy/process.ts` 彻底移除），需同时改 `scripts/{quota-experiment,tool-prompt-contract-experiment,tool-protocol-experiment}.mjs` 并删 `tests/{process,idle-timeout,stdin-mode}.test.mjs` —— 属扩范围，等你一句话。
