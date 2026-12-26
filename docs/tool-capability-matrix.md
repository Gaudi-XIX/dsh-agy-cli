# 工具能力矩阵（0.6 legacy / 0.7 DSH-owned）

> **现状提示（2026-12-27）**：0.6/0.7 两节与末尾 0.6 预设表是历史决策留痕。现役传输为 ACP（0.20.0）；当前工具边界见下文「dsh-owned 隔离机制（默认 Agent + ACP 权限应答器）」「dsh-owned 内置工具收敛与 DSH 工具一级直挂（`_meta.antigravity`）」两节与仓根 [README.md](../README.md)。

## 0.6.x legacy 决策

V1 采用 **AGY 自治 Agent + DSH 文本外壳**：

```text
DSH messages/system
        ↓
dsh-agy-cli（只输出文本）
        ↓
AGY deepseek-proxy Agent
        ├─ AGY 内部工具执行
        └─ AGY 内部权限/工具结果
```

Provider 不把 AGY 内部工具重新包装成 DSH `tool-call`，也不让 DSH Agent loop 同时执行同一工具。

0.6.1 registry 包仍使用上述 AGY-owned profile bundle。直接调用库的 `Config({})` 仍是 `reject`；用户显式通过 0.6.1 `dsh plugin add` 安装 profile bundle 后，`cordis.patch.yml` 默认选择 `agy-owned`。

## 0.7.0 已发布决策

0.7.0 bundle 默认使用 `dsh-owned`：AGY 只接收 bounded prompt contract 并返回经本地严格校验的 DSH tool call，文件、shell、网络和 MCP 仍由 DSH ToolRuntime、sandbox 与 approval 执行。Provider 不直接调用 `ctx.tools.execute()`，也不复制 DSH 权限开关。

## dsh-owned 隔离机制（默认 Agent + ACP 权限应答器）

`dsh-owned` 不挂自定义 Agent 模板（AGY ≥ 1.5.17 起 `--agent` 会话按 4 倍配额计费），跑 AGY 默认 Agent（1x 配额）。工具边界改由 ACP 权限应答器单点裁决：AGY 以 `agy acp --stdio` 起会话后，每个需要确认的工具调用都走 `session/request_permission`，`src/acp/permission.ts` 的应答器按白名单回答——`call_mcp_tool` 且 `ServerName` 以 `dsh` 开头时 allow；`read_file` 落在 AGY MCP 缓存目录（`<agy 数据根>/mcp/`）或会话 `additionalDirectories`（图片暂存目录走这里）内时 allow；其余 AGY 内置工具（shell、浏览器、subagent 等）一律 deny，fail-closed，不把决定权交回 AGY 默认放行。adapter 把会话 `cwd` 钉到 `<DSH_HOME>/agy-cli/session-cwd`，该目录在 dsh-owned 轮次会生成 `.agents/hooks.json`：其 PreToolUse hook 只做原生读取的带内门控（`read_file`/`view_file` 在允许根外 deny、可证明在允许根内则 force_ask），最终放行权仍在 ACP 权限应答器（`src/provider/native-read-gate.ts`）。DSH 工具调用仍全部经 MCP bridge 落到 DSH ToolRuntime——桥以 `session/new` 与 `session/resume` 的 `mcpServers`（server 名固定 `dsh`）in-band 传入，不再写 `~/.gemini/config/mcp_config.json`。

## dsh-owned 内置工具收敛与 DSH 工具一级直挂（`_meta.antigravity`）

`dsh-owned` 每轮（`session/new` 与 `session/resume` 都带，且 resume 也重发当前 `mcpServers` 描述符——AGY 1.5.28 接受并重连新 endpoint）在 ACP 请求上携带 `_meta.antigravity`：`enabledTools: ['read_file','view_file']` 把 AGY 默认 Agent 的内置工具收敛到只剩读文件与读图两族（图片暂存目录经 `view_file` 读取），`eagerMcpServers: ['dsh']` 让 DSH MCP bridge 的工具以 `mcp_dsh_<tool>` 一等名直挂、模型无需先走 `call_mcp_tool` 懒加载。`call_mcp_tool`（`ServerName` 前缀 `dsh`）继续保留为懒加载与 `dsh_discover_tools` 动态挂载新工具的兜底路径；应答器对 `mcp_dsh_*` 一等名与 `view_file` 一并放行到会话 `additionalDirectories`。

新建 AGY 会话的第一轮 `session/prompt` 顶部另附 `DSH TOOL NOTICE`（项目文件与命令只用 `mcp_dsh_*`）：实测仅有 MCP server instructions 时模型仍会先试内置 `read_file`，被权限应答器 deny 后整轮取消、白耗一次调用；该指引只在首轮出现，后续增量轮不重复。

## dsh-owned 会话回查契约（session id 形态规范化）

带工具清单的 `dsh-owned` 请求在启动 AGY 之前必须先把宿主传入的 `sessionId` 解析成 live DSH Session（`src/dsh/context.ts` 的 `resolveDshContext`）：`toolSchemaCount === 0` 的 text-only 请求不回查，直接返回 `text-only`；带工具 schema 的请求一律回查，未命中即整轮失败、AGY 进程不会启动。

**触发条件**：`toolPolicy: 'dsh-owned'` 且本轮携带 DSH 工具 schema。运维含义是「同一会话切到 agy 模型后能不能继续」由这一步决定——失败即 `DSH_SESSION_UNKNOWN`，与模型、配额、AGY 进程均无关。

**候选解析**：宿主传入的 id 与 registry 键可能不同形（实测并存 `<uuid>` 与 `session-<uuid>` 两种会话目录命名）。未命中时按 raw / trimmed / 去掉 `session-` 前缀 / 补 `session-` 前缀的顺序各查一次，去重后逐一 `get()`：

| 命中情况 | 结果 |
|---------|------|
| 0 个会话 | 抛 `DSH_SESSION_UNKNOWN`（fail-closed） |
| 1 个会话（不同候选指向同一对象也算 1 个） | 采用该会话，继续 workspace/sandbox/permission 解析 |
| ≥2 个不同会话对象 | 抛 `DSH_SESSION_INVALID`（歧义不猜，猜错等于套用另一个会话的权限） |

**诊断字段**：`DSH_SESSION_UNKNOWN` / `DSH_SESSION_INVALID` 的 `DshContextError` 带只读 `lookup` 对象——`requestedFingerprint`（sha256 前 16 位，与 `src/agy/log.ts` 的指纹同式）、`requestedIdForm`（`uuid` / `session-uuid` / `other` / `empty`）、`candidateCount`（去重后候选数）、`matchedForm`。不含明文 session id，可直接跨日志对账。

**取证命令**：`dsh-agy-cli doctor --session-lookup <id>`（只读，JSON 输出，顶层键 `sessionLookup`）打印请求侧各候选的指纹、`hit` / `ambiguous` / `matchedForm`，以及 `<DSH_HOME>/sessions` 下 registry 键指纹与各候选的比对（`registry.candidateMatches`）。它不发模型请求、不写盘、不打印明文 id：用 `requested.idForm` 与 `registry.candidateMatches` 就能区分「宿主 id 形态不一致」（`session-uuid` 请求、`uuid` 键命中）与「请求根本没走到会话服务」两类归属。

## 能力边界

| 能力 | DSH 输入/事件 | AGY 行为 | V1 处理 | 执行所有者 |
|------|---------------|----------|---------|------------|
| 普通文本 | `messages`、`system` | 生成文本 | 映射为 `text-delta` | AGY |
| DSH 原生工具 schema（程序化/严格模式） | `GenerateOptions.tools` | 可能与 AGY 工具重复 | `toolPolicy: reject` 时返回 `UNSUPPORTED_TOOLS`，提示切换策略 | 无，避免双 loop |
| DSH 原生工具 schema（0.5.0 profile bundle 默认） | `GenerateOptions.tools` | DSH Web 默认携带 schema | `toolPolicy: agy-owned` 时忽略 schema，只发送文本 | AGY |
| DSH 原生工具 schema（0.7.0 dsh-owned bundle 默认） | `GenerateOptions.tools` | AGY 只做文本推理 | bounded prompt contract → 本地 allowlist/参数校验 → DSH tool chunk | DSH ToolRuntime |
| DSH 原生工具 schema（显式 AGY-owned） | `GenerateOptions.tools` | schema 仅属于 DSH 上下文入口 | 忽略 schema，只发送文本，不生成 DSH tool chunk | AGY |
| AGY 内置工具调用 | `step_update.step_type=tool` | AGY 自己调用工具 | 作为内部事件透传给解析层，不生成 DSH tool chunk | AGY |
| AGY 工具结果 | AGY `tool` step 后续状态 | AGY 内部消费 | 不暴露为 DSH tool result | AGY |
| 权限请求 | ACP `session/request_permission` | 等待批准 | 应答器按白名单 allow / deny 并回 `selected`，不终止会话 | Provider（`src/acp/permission.ts`） |
| 工具错误 | tool step `state=ERROR` | AGY 继续或结束 | 保留 AGY 状态，最终按 result/exit 映射 | AGY |
| 会话并发 | DSH `sessionId` | AGY conversation | 同 Session 串行，不同 Session 并发 | Provider |

## 安全规则

1. Provider 不自动传 `--dangerously-skip-permissions`。
2. 默认 `toolPolicy: reject` 时，DSH 传入非空 `tools` 在启动 AGY 前失败；显式 `dsh-owned` 才启用桥接，`agy-owned` 仅是 legacy AGY 执行路径。
3. 权限请求由 ACP `session/request_permission` 应答器单点裁决：只有 DSH MCP 工具与会话附加目录内的 `read_file` 放行，其余 deny；不终止 AGY 子进程，也不靠 hook 拦截。
4. AGY 工具事件只作为外部数据解析，不信任其中的路径、命令或参数。
5. `agy-owned` 不等于工具桥接；不能通过“把 AGY 工具名伪装成 DSH tool-call”实现。

## 0.7.0 bridge 门禁状态

V7-M2b 已完成 prompt-contract 可靠性与 disposable DSH ToolRuntime round-trip 门禁；V7-M3–M6 已完成生产 context、权限矩阵、doctor v3、安全审计、packed artifact、跨平台 CI 和 registry smoke：

- DSH tool call、permission、tool result 的脱敏 fixture 和完整 schema 已通过。
- 每个工具的唯一执行所有者和幂等/重试策略已由 DSH ToolRuntime/Provider bridge 边界固定。
- 权限 UI/headless 审批由 DSH profile 服务控制；Provider 不自动批准。
- 工具参数、工作区路径和取消信号的双向校验已通过；Provider argv 不包含 `--dangerously-skip-permissions`。

## DSH permission preset 行为

| DSH preset | 文件/搜索 | shell | web/MCP | 越界写入 |
|---|---|---|---|---|
| `read-only` | read/search 可用，write/edit 被拒绝 | 写入被拒绝 | 由 DSH profile/approval 决定 | 拒绝 |
| `workspace-write` | workspace 内 write/edit 可用 | workspace 内命令受 DSH 控制 | 由 DSH profile/approval 决定 | 拒绝或要求 DSH approval |
| `danger-full-access` | 由 DSH 明确选择后可越过 workspace | 由 DSH 明确选择后执行 | 由 DSH profile 控制 | 允许范围由 DSH 选择决定 |

三种模式的项目目录均来自 live Session `cwd`，不是 Provider 配置、AGY prompt 或 `process.cwd()`。完整 packed-artifact 证据见 [0.7.0 release checklist](v0.7.0-release-checklist.md)。

## 0.6.0 Agent capability presets

| Preset | 工具白名单 | 工作区要求 | 适用范围 |
|--------|------------|------------|----------|
| `tool-free` | `[]` | 无 | 默认文本请求；保留 `deepseek-proxy` 兼容路径 |
| `read-only` | `find_by_name`、`grep_search`、`view_file`、`list_dir` | 可选 existing workspace | 查找/读取；experimental image 的唯一推荐前置档位 |
| `workspace-write` | read-only + `multi_replace_file_content`、`replace_file_content`、`write_to_file` | 必须是显式 existing non-root `workspaceRoot` | 受控文件编辑 |

0.6.0 的 write preset 不包含 `run_command`、网络、浏览器、MCP、subagent 或 `--dangerously-skip-permissions`。Agent 安装默认 preview，只有显式 `--apply` 才写入；doctor v2 只校验 frontmatter/白名单，不自动覆盖用户 Agent。

## 0.6.0 图片结论

Provider 可以从 DSH `AttachmentStore` 读取经过校验的 raster bytes 并按请求 staging 到临时目录，但当前没有足够的 AGY `view_file` 来源事件和 DSH Web attachment 闭环证据。因此 `imageInput: experimental` 只提供受控实验错误/清理路径，公开模型 metadata 继续为 `inputModalities: ['text']`；不把图片伪装成 DSH tool-call 或 Prompt 内路径。
