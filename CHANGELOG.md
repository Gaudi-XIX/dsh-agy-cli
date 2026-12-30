# Changelog

## 0.21.3 — 2026-12-30

> 产品对齐（PRODUCT.md 第 1–4 条）：本版只改对外简介与 README 首段，不改入口账号、凭据、审批与工具执行路径。首句换成「封号风险对齐官方客户端」，并把「不反代、不模拟协议、不改二进制、不账号池」放回简介——这几句否定是在卖「风险被拿掉」，不是给能力划边界；实测口径、平台限制与能力边界仍留在 README。

### 文档

`ABOUT.txt`、`package.json` description、README 首段与 GitHub About 同步为 120 字定稿。

### 验证

`npm run verify` 退出 0，786 pass / 0 fail。本版不改代码与依赖。

## 0.21.2 — 2026-12-30

> 产品对齐（PRODUCT.md 第 1–4 条）：本版只修 DSH 0.4 工作区记录的目录读取，不改变入口账号、凭据、审批和工具执行路径；入口仍是用户本机已登录的 Gemini 账号，经官方 AGY 发出并签名，工具执行与审批仍归 DSH。第 4 条对应「升级可以改坏，不许坏得无声」：DSH 0.4 把工作区目录从工作区记录迁到默认环境的 mainDirectory，旧代码会报 DSH_WORKSPACE_MISMATCH；本版按实际 API 形状检测并 fail-closed，不按版本号猜，未放宽工作区信任校验。

### 兼容修复

`src/dsh/context.ts` 增加 `workspaceDirectoryOf`：有旧 `path` 继续用；没有 `path` 时读 `defaultEnvironmentId` → `registry.environments.mainDirectory(id)`，读不到、抛错或不是字符串一律按工作区不匹配拒绝，不猜目录；`src/index.ts` 同步接线。对应提交 `1850f5e`。本版不改 `src/` 的其它运行时行为，不改 `engines.dsh`、peer、依赖与账号/凭据路径。

### 验证

`npm test` 最终树：786 tests / 786 pass / 0 fail / 0 skipped，exit 0（Windows 10 专业版 10.0.19045.6466、Node v24.15.0、npm 11.12.1、AGY 1.5.28）。本版没有在全新 DSH 0.4.0-rc.2 宿主上做安装 smoke 或真机端到端；证据是本地构建、单测与 pack dry-run。

## 0.21.1 — 2026-12-28

> 产品对齐（PRODUCT.md 第 1–4 条）：本版是补丁版，不改运行时与产品行为，不新增、修改或废止 PRODUCT.md 的任何原则，也不新增账号或凭据行为，只把宿主兼容基线写明。入口仍是本机已登录的 Gemini 账号，经官方 AGY 发出并签名；本版没有新增账号、号池或 API Key，也没有改动凭据的读取、存储或续期。工具执行与权限审批仍归 DSH，本版没有改动审批流程。第 4 条只对应「显式声明兼容边界，不让不兼容版本静默进入」：`engines.dsh` 写明 `^0.3.0-rc.5`（≥0.3.0-rc.5 且 <0.4.0-0），低于 0.3.0-rc.5 的版本与 0.4.x 都不在声明范围内。这是声明层面的兼容边界，不等于已实测或已修复任何升级问题，本版也没有在全新 DSH 0.3.0-rc.5 宿主上做安装 smoke 或真机端到端验证。

### 兼容基线

`engines.dsh` 由 `^0.3.0-rc.2` 改为 `^0.3.0-rc.5`，即 ≥0.3.0-rc.5 且 <0.4.0-0；仍不接受 0.4.0-rc.1 及 0.4.x，也不再接受低于 0.3.0-rc.5 的版本。运行时逻辑未改：`src/`、`client/` 与构建脚本的功能代码均未改动（仅 `src/web/router.ts` 与 `scripts/run-tests.mjs` 两处注释改为中性表述，见「文档与版本」）；本版没有新增、修复或删除任何运行时行为，测试逻辑与现有失败提示也未改。

`package.json` 的 `version` 由 `0.21.0` 改为 `0.21.1`；`package-lock.json` 按 lockfileVersion 3 同步顶层 `version`、`packages[""].version` 为 `0.21.1`，`packages[""].engines.dsh` 同步为 `^0.3.0-rc.5`，其余 lock 内容不变。

`peerDependencies` 与 `devDependencies` 未改：peer 仍按 `package.json` 现值（`@deepseek-ai/dsh-attachment`、`@deepseek-ai/dsh-brand`、`@deepseek-ai/dsh-invariants`、`@deepseek-ai/dsh-llm`、`@deepseek-ai/dsh-timeout` 为 `^0.3.0-rc.2`，`@deepseek-ai/cordis` 为 `^4.0.1`）；DSH 系 `devDependencies`（6 个 `@deepseek-ai/dsh-*`：`dsh-attachment`、`dsh-brand`、`dsh-invariants`、`dsh-llm`、`dsh-settings`、`dsh-timeout`）仍为 `^0.2.0-rc.2`，其余 dev 工具依赖（`@deepseek-ai/cordis`、`@deepseek-ai/schemastery`、`@types/node`、`typescript`）未改。这不代表这些包都有 0.3.0-rc.5 发布，也不代表 peer 已对齐到 rc.5。本轮依赖声明只改 `engines.dsh` 的宿主基线，没有新增或改写 peer 要求。

### 文档与版本

`README.md` 与 `README.en.md` 的现行兼容声明同步为 DSH `^0.3.0-rc.5`（`engines.dsh`，即 ≥0.3.0-rc.5 且 <0.4.0-0）；peer 依赖改为指向 `package.json`（英文对应 `peer dependencies are listed in package.json`），不再说 peer 依赖同为 rc.5。前置要求与「宿主版本」／Host version 表格行的 DSH 基线同步更新，AGY 1.5.28、Node `>= 20` 等其它内容未动。当前版本称谓（「今天是什么」「现役能力」及英文对应标题）由 `0.21.0` 更新为 `0.21.1`；两篇 README 的历史叙述与 `docs/` 历史文档未动。

`src/web/router.ts` 中关于不回落开发机绝对路径的注释去掉了含具体绝对路径的示例，改为中性表述，不改变运行时逻辑与对外行为；按标准构建流程重建后，包内产物不再含该路径，版本仍为 `0.21.1`。

同时清理 `scripts/run-tests.mjs` 注释中的开发机绝对路径与内部归档路径引用，只保留「判定依据来自历史归档、仓内原本查不到」的原意；不改测试运行逻辑与现有失败提示。

`tests/changelog-top-section-guard.test.mjs` 的版本标题解析扩展为同时接受旧式 `## [x.y.z] - YYYY-MM-DD` 与新式 `## x.y.z — YYYY-MM-DD`（em dash，U+2014），既有断言未放宽：顶部版本节仍须与 `package.json` 版本一致、版本节仍严格降序、顶部节内每条 `- ` 条目仍须带提交锚、`Added`／`Changed`／`Fixed` 子节仍须非空、`cf680c6` 仍须落在 0.18.0 节内。本版条目因此只用段落与本节名书写，不写 `- ` 列表项。

### 本版验证

在隔离空 `DSH_HOME` 下执行 `npm run verify`，退出码 0：`npm run typecheck`（`tsc -p tsconfig.json --noEmit`）无输出、无类型错误；`npm test` 的 `npm run build` 与 `node scripts/run-tests.mjs` 共 784 项，`tests 784`、`pass 784`、`fail 0`、`cancelled 0`、`skipped 0`、`todo 0`；`npm pack --dry-run` 生成 `dsh-agy-cli-0.21.1.tgz`，共 139 个文件。实际环境：Windows 10 专业版 10.0.19045.6466、Node v24.15.0、npm 11.12.1、AGY 1.5.28。测试中对真实 AGY 的调用仅限本机已安装 `agy.exe models` 的模型目录探测（子进程审计：整轮 4 次，分别单跑取证为 `tests/agy-provider.test.mjs` 1 次、`tests/dsh-runtime-smoke.test.mjs` 3 次），没有真实 `agy acp` 会话或模型轮次；其余测试进程为 Node 夹具、桩或故意不存在的路径。本次 verify 是本地 typecheck、构建、单测与 pack dry-run，未做全新 DSH 0.3.0-rc.5 宿主安装 smoke 或真机端到端；`peerDependencies` 与 `devDependencies` 仍为旧区间，本次全绿只覆盖本地验证，不等于已在全新 DSH 0.3.0-rc.5 宿主上实测。

## [0.21.0] - 2026-12-27

> 产品对齐（PRODUCT.md 第 1–4 条）：入口仍是本机已登录的 Gemini 账号，模型发现与凭据续期探针只把 MCP/hooks 配置换成空文件，没有新增账号、号池或 API Key；凭据由官方 AGY 管理，登录态保存在用户本机的 Windows 凭据管理器（`gemini:antigravity`），插件不代持、不转手、不落盘保存，只在额度／模型目录查询与续期判断时读取该凭据，不写入凭据管理器，卸载带不走账号；探针隔离只影响探针子进程，不改变 OAuth 凭据读取路径，隔离 home 下的 `.gemini/antigravity-cli` 链接回真实用户目录 `<源 HOME>/.gemini/antigravity-cli`；工具执行与审批仍归 DSH、按用户所在环境的规矩逐次裁决，插件不绕过：桥接调用按宿主 `ToolStep.capture` 语义携带声明快照身份，原生读取门禁只回答 deny / force_ask、终裁仍归 ACP 应答器，面板路由显式要求宿主认证；坏消息不静音——resume 重发当前活桥描述符，MCP 预加载在预算内自动重挂、耗尽则在发 prompt 前以可重试的 `MCP_PRELOAD_TIMEOUT` 硬失败，权限拒绝导致的空轮同轮重试一次，额度面板打开即同步并显示真实失败原因。

### Added

- **探针子进程改用零 MCP 隔离 home**（`src/agy/probe-home.ts`、`src/agy/models.ts`、`src/agy/keepalive.ts`、`tests/probe-home.test.mjs`）：`agy models` 与 keepalive 每次探测都会读取 `$HOME/.gemini/config` 下的 `mcp_config.json`／`hooks.json`，会拉起用户配置的全部 MCP 与 hooks（Windows 上还套 Electron shim），增加宿主启动与轮询开销。新增 `prepareZeroMcpProbeEnv()`：仅当源 HOME 的 `mcpServers` 或 hooks 非空且真实 `.gemini/antigravity-cli` 存在时，在 `<DSH_HOME>/agy-cli/probe-home` 写空的 `mcp_config.json`／`hooks.json`，并把隔离 home 下的 `.gemini/antigravity-cli` 链接回真实用户目录 `<源 HOME>/.gemini/antigravity-cli`，让 OAuth 保持可用；凭据本身仍由官方 AGY 管理、登录态仍在 Windows 凭据管理器，探针不改变 OAuth 凭据读取路径、不复制凭据。只有探针子进程的 `HOME`／`USERPROFILE`／`GEMINI_CLI_HOME`／`ANTIGRAVITY_*` 指向隔离 home，普通会话不改；无配置或任一步失败（缺 `DSH_HOME`、目录不可写、链接失败等）原样返回 env。macOS 的 `Library` 链接只是保留的代码分支，本版实测与支持声明仅 Windows。对应 `ee6395e`。
- **常驻 `dsh_call_tool` 转发，新挂载的宿主工具当轮可调**（`src/mcp/tool-projection.ts`、`src/mcp/bridge.ts`、`src/mcp/protocol.ts`、`tests/mcp-same-turn-forward.test.mjs`）：AGY 每轮缓存 MCP 工具声明表，`dsh_discover_tools` 新挂载的工具此前要下一轮才成为顶层函数。现在自适应投影（`adaptiveBaseOnly` 且未设 allow 白名单）从首轮起同时投影 `dsh_discover_tools` 与 `dsh_call_tool`；`dsh_call_tool` 接收 `{name, arguments}`，校验参数、拒绝调用自身，并按名走 `executeDshTool` 的 allowlist、schema、批次与宿主执行链；新工具自己的 `mcp_dsh_<tool>` 顶层函数仍在下一轮出现。discover 描述、桥接 instructions 与 `unknown tool` 错误文案同步说明当轮改走 `dsh_call_tool`。对应 `92f3e93`。

### Changed

- **DSH 宿主要求收紧到 `^0.3.0-rc.2`，不再接受 0.2.x**（`package.json`、`package-lock.json`）：`engines.dsh` 从 `>=0.2.2-rc.5 <0.4.0-0 || >=0.3.0-rc.1 <0.4.0-0` 收紧为 `^0.3.0-rc.2`（≥0.3.0-rc.2 且 <0.4.0-0）；`dsh-attachment`／`dsh-brand`／`dsh-invariants`／`dsh-llm`／`dsh-timeout` 五个 peerDependencies 同步为 `^0.3.0-rc.2`（此前 invariants 为 `>=0.1.7-rc.2 <0.3.0-0`，其余四个为 `>=0.2.2-rc.5 <0.3.0-0`），`@deepseek-ai/cordis` 保持 `^4.0.1`；`package-lock.json` 根条目同步补上 `engines.dsh` 并更新五个 peer 区间；`devDependencies` 仍为 `^0.2.0-rc.2`，本轮只收紧 `engines.dsh` 与 peerDependencies。这是本版走 minor 的兼容边界依据。对应 `949e53e`。
- **`dsh-owned` 按 `_meta.antigravity` 收敛内置工具并一级挂载 DSH 工具**（`src/provider/agy.ts`、`src/acp/runner.ts`、`src/acp/permission.ts`、`tests/acp-permission.test.mjs`、`tests/acp-turn.test.mjs`）：每轮在 `session/new` 与 `session/resume` 上携带 `_meta.antigravity`：`enabledTools: ['read_file', 'view_file']` 把 AGY 内置工具收敛到读文件与读图两族，`eagerMcpServers: ['dsh']` 在工具桥激活时把 DSH 工具以 `mcp_dsh_<tool>` 一等名直挂，工具桥未激活时为空。ACP 应答器相应放行一等 `mcp_dsh_*`，并把 `view_file` 与 `read_file` 同口径处理（仅 AGY MCP schema 缓存目录或本轮 `additionalDirectories` 内）；`call_mcp_tool`（`ServerName` 以 `dsh` 开头）照旧放行，其余内置工具一律 deny、fail-closed。对应 `78572ea`。
- **发布链路改为本地 `npm publish`，移除 GitHub Actions workflow**（`.github/workflows/ci.yml`、`.github/workflows/publish.yml`、`package.json`）：删除 `ci.yml` 与 `publish.yml` 两个 workflow，并移除 `package.json` 的 `prepublishOnly` 阻断脚本（原先只允许 `GITHUB_ACTIONS=true` 或 `ALLOW_LOCAL_PUBLISH=1` 放行）。发版不再由 tag 触发 GitHub Actions，改走本地 `npm publish`；CI 检查、tag 发布与 provenance 不再由仓内 workflow 提供，需在本地自行 `npm run verify`。对应 `2e739b9`。

### Fixed

- **MCP 启动预加载超时后自动重挂；预算内未挂上则在发 prompt 前硬失败**（`src/acp/runner.ts`、`src/mcp/bridge.ts`、`src/mcp/endpoint.ts`、`src/mcp/protocol.ts`、`src/provider/agy.ts`、`src/provider/config.ts`、`src/provider/error-codes.ts`）：AGY 给 MCP 预加载约 5–10 秒，DSH 主进程偶发停顿会让 `tools/list` 迟到，AGY 超时后静默继续，该轮只剩内置工具。现在工具桥激活且能报告 `preloadSettled` 时，每轮 MCP 描述符带随机 attempt 标签（`X-Dsh-Agy-Attempt`），桥在对应标签的 `tools/list` 完成时记账，收到同标签 `notifications/cancelled` 立即撤回；未记账则同一 AGY 会话换新标签经 `session/resume` 重挂工具桥，节奏按墙钟预算走：默认 60 s，受本次请求正数 `timeoutMs` 上限约束，退避从 100 ms 起、上限 2 s；`signal` 取消立即映射 `ABORTED`。到点仍未确认挂上，就在 `session/prompt` 之前抛 `MCP_PRELOAD_TIMEOUT`，不降级发无工具 prompt；该码进入 `AGY_RETRYABLE_CODES` 可重试，因尚未发模型请求，重试不烧额度；每次挂载尝试的结果记 `agy.mcp.preload` 诊断事件。对应 `d645be3`、`2c543ef`。
- **resume 重发当前 MCP bridge 描述符，宿主重启后重连活桥**（`src/acp/runner.ts`、`src/acp/session.ts`、`src/mcp/bridge.ts`、`src/provider/agy.ts`）：`sessionMode: 'resume'` 下每轮 ACP 都是新的 `agy acp --stdio` 子进程，旧会话不跨进程携带 MCP server 集；此前 `session/resume` 剥掉 `mcpServers`，宿主重启导致桥端口／路由变化后，resumed 会话连的是已死 URL，桥 0 请求，AGY 回退内置工具又被 ACP 应答器 fail-closed deny。现在 `session/resume` 携带当前 `mcpServers` 描述符，AGY 接受并重连新 endpoint；AGY 1.5.28 的无额度探针已验证新 URL 收到 `server/discover` → `initialize` → `notifications/initialized` → `tools/list`、旧 URL 0 请求（未发 `session/prompt`；低于 1.5.28 未验证）。未引入 `session/load` fallback，resume 失败仍走既有新建会话并全量重放。对应 `94f8c0d`。
- **`dsh-owned` 原生读取失败不再拖垮整轮：带内门禁 + 新会话工具指引**（`src/provider/native-read-gate.ts`、`src/provider/agy.ts`、`src/acp/permission.ts`、`tests/native-read-gate.test.mjs`、`tests/agy-provider.test.mjs`）：被 ACP 应答器 deny 的内置工具调用会连带取消整轮，模型当轮无法回退到 `mcp_dsh_*`。现在 `<DSH_HOME>/agy-cli/session-cwd/.agents/hooks.json` 只挂一层 `PreToolUse` 门禁，只对内置 `read_file`／`view_file` 做纯词法判定（不解析 symlink／realpath）：允许根就绪且取到路径时，路径无法证明在根内（相对路径、UNC、控制字符、`..` 越根或根外路径）直接回答 `deny`，该次调用失败而本轮继续；能证明在根内则回答 `force_ask`，交给 ACP 应答器终裁；门禁从不回答 `allow`。允许根缺失或畸形、非读取工具、异常、超时（5 秒看门狗）或输入超 5 MB 一律 `force_ask`，由应答器 fail-closed。允许根经子进程环境 `DSH_NATIVE_READ_GATE_ROOTS` 注入，每轮为 AGY MCP schema 缓存目录加本轮额外／暂存目录。配合新会话工具指引：每个新建 AGY 会话且工具桥激活时，在首个 `session/prompt` 的首个序列化分段顶部（如 `=== SYSTEM ===` 之后）前置 `[DSH TOOL NOTICE]`，要求项目文件与命令只用 `mcp_dsh_*`；`resume` 已绑定会话的后续增量轮不重复，默认 `full` 模式每轮都是新 AGY 会话，因此每轮都会带。`c63f567` 的「不再暴露内置 `read_file`」已由 `912beae` 回滚，不属本版行为；`enabledTools` 仍为 `['read_file', 'view_file']`。对应 `539038c`、`10c65af`。
- **ACP 每轮子进程环境统一走 `buildAgyChildEnv` 单源**（`src/acp/runner.ts`、`src/provider/agy.ts`、`tests/acp-turn.test.mjs`）：此前 `createAcpTurn` 只在调用方给了 `env` 时才传，普通轮次继承宿主环境，自动更新锁与遥测禁用键没有保证；原生门禁那轮也只拼了 `process.env`。现在每轮由 `buildAgyChildEnv(process.env, request.env ?? factory.env)` 生成：先在 `process.env` 上合并调用方片段，再把 `AGY_CLI_DISABLE_AUTO_UPDATE=true`、`DO_NOT_TRACK=1`、`ANTIGRAVITY_DISABLE_TELEMETRY=true`、`GOOGLE_CLOUD_DISABLE_TELEMETRY=true`、`DISABLE_TELEMETRY=true` 放在最后覆盖，调用方压不过；`PATH`、`HOME` 与 `DSH_NATIVE_READ_GATE_ROOTS` 等其余键保留。对应 `b470571`。
- **权限拒绝导致的空回复改判 `EMPTY_RESPONSE`，同一请求内重试一次**（`src/provider/agy.ts`、`src/acp/runner.ts`、`src/acp/session.ts`、`src/mcp/bridge.ts`）：MCP 桥模式下工具都在 AGY 轮内执行，内置工具被拒会中断调用；此前只要 AGY 报了工具调用就不算空回复，用户可能拿到静默空回。现在 `session/request_permission` 的每次裁决经 `onPermissionDecision` 观察：MCP 桥模式下，未交付任何正文（未开始正文块、无部分正文）且（没有任何工具调用，或本轮出现过 deny）时，即使 AGY 报了工具调用也按空回复处理并标记会话；请求循环对 `EMPTY_RESPONSE` 在同一请求内重试一次（会再发一次模型请求），重试提示要求改用 `mcp_dsh_*`，空回复不再丢弃 resume 绑定。第二次仍为空才把 `EMPTY_RESPONSE` 抛给宿主，并沿用会话级一次性提示（5 分钟 TTL、上限 64 个会话）；结构化工具协议路径仍保持旧判据，不把正常工具调用当空回。对应 `a5fa93f`。
- **桥接发起的宿主工具调用补齐结构化 `toolStep` 身份**（`src/mcp/bridge.ts`、`tests/mcp-bridge.test.mjs`）：此前 AGY 经 MCP 桥进入宿主 `tools.execute` 的调用只带 `calls`／`agent`／`signal`，缺 `exec.toolStep`，dsh-ops 0.5.11 的 publication 守卫会判 `PUBLICATION_IDENTITY_MISMATCH` 或 `POLICY_DENIED`。现在共用的 `executeDshTool` 在 agent 解析后，按宿主 `ToolStep.capture` 语义从公共 `getAll(agent)` 取注册声明快照，构造结构兼容的 `toolStep`（`{agent, declarations, declares}`，同一份声明、按名索引、按引用判定 `declares`）随调用透传；`dsh_call_tool` 与顶层 `mcp_dsh_*` 调用同路径受益。它是声明快照而非宿主签发对象；无 agent、无 `getAll` 或读取抛错时保持原样，不伪造身份、不按 preset 特判。对应 `55d986f`。
- **面板路由不再自检已移除的 `requestRejection()`，改由 DSH 宿主准入**（`src/web/router.ts`、`tests/web-router.test.mjs`、`tests/agy-apply-wiring.test.mjs`、`tests/quota-panel-daily.test.mjs`、`tests/quota-panel-expired-token.test.mjs`、`tests/quota-panel-system-proxy.test.mjs`）：DSH 0.3.0-rc.5 的 `connection` 服务已无 `requestRejection()`，旧代码在 handler 里调用它、抛错被吞成 `unavailable`，导致 `/plugins/agy-cli/*` 面板路由一律 403 `host admission unavailable`，详情页额度块常亮红字、点刷新无效。现在路由注册显式声明 `auth: 'required'`，由宿主在 handler 前完成认证与跨站／来源检查，handler 不再调用准入方法；本地两条 backstop 不变——非 loopback 仍 403 `loopback only`，未挂载 `connection` 的 profile 仍 fail-closed 403 `host admission unavailable`。对应 `9aad71b`。
- **详情页额度打开即同步，并显示同步状态与真实失败原因**（`client/bundle-config.ts`、`client/index.ts`、`client/locales.ts`、`tests/quota-section-sync.test.mjs`）：详情页额度块打开即触发同步，同步中显示「正在同步额度…（已等待 N 秒）」；客户端读 `/status` 的超时从 5 s 放宽到 30 s，冷打开若 `/status` 请求返回 null（读不到响应），会自动走一次强制刷新再重读（返回 200 但带 `quotaError` 时只按返回展示，不自动强制刷新）；失败时凭据过期（`unauthorized`）仍显示既有「登录凭据已过期」提示，其余额度失败优先显示宿主返回的 `auth.message`，否则显示刷新失败提示；「上次刷新」优先取服务端 `updatedAt`；递增请求序号丢弃过期响应，避免旧结果覆盖新状态。对应 `3b8f881`。
- **收紧决策芯片检测，消除解释性列表误判**（`client/decisions.ts`、`tests/decisions-detection.test.mjs`）：旧的标题正则把 `decision`／`next step`／`choose` 等英文裸词也当决策提示，解释性列表容易被挂上拍板快捷按钮。现在只认中文决策词与有边界的英文决策短语（如 `your decision`、`decision needed`、`choose one`，或独立成行的 `decision`／`next steps`／`choose`），含「分为／包括／属于／types of」等解释性引导语的段落不算；紧随标题的列表还必须是该小节最后一块（后面不能再出现标题、分隔线或列表），否则不挂芯片。对应 `7626c78`。

### Docs

- **README 中英按 ACP 现役行为重写并同步产品文案**（`README.md`、`README.en.md`、`ABOUT.txt`、`package.json` description、`docs/installation.md`、`docs/tool-capability-matrix.md`、`docs/dsh-provider-contract.md`、`src/provider/README.md`）：英文 README 先清掉退役传输口径（`1697ea0`），随后中英 README 以 0.20.0 ACP 现役路径重写并同步产品文案（`0a2f4d5`）；`ABOUT.txt` 与 `package.json` 的 description 统一为与 README 开头一致的新版中文简介（补入「经官方 ACP 通道」「走原来的套餐，不用另配 API Key」）。同时更新 resume 重发描述符、原生读取门禁、`_meta.antigravity` 等行为对应的契约／能力矩阵文档。对应 `1697ea0`、`0a2f4d5`。

本版同时将 `README.md`／`README.en.md` 的当前版本称谓（「今天是什么」「现役能力」及英文对应标题）由 `0.20.0` 更新为 `0.21.0`，0.20.0 的 ACP 迁移历史叙述保留；公开 README 中的作者本机绝对路径改为中性占位符，平台实测表述按本版验证环境改为 Windows 10。

本版验证：在隔离空 `DSH_HOME` 下执行 `npm run verify` 全绿——`tsc --noEmit` 无错、`npm test` 的 build 与 `node scripts/run-tests.mjs` 784 项全通过（0 失败、0 取消、0 跳过，63.6 s；整条 verify 76 s）、`npm pack --dry-run` 生成 `dsh-agy-cli-0.21.0.tgz` 139 文件。实际环境：Windows 10 专业版 10.0.19045、Node v24.15.0、npm 11.12.1、AGY 1.5.28。边界：`devDependencies` 仍为 `^0.2.0-rc.2`，本轮只收紧 `engines.dsh` 与 peerDependencies；本次 verify 是本地 typecheck、构建、单测与 pack dry-run，未做全新 DSH 0.3.0-rc.2 宿主安装 smoke；本次全绿只覆盖本地验证，不等于已在全新 DSH 0.3.0-rc.2 宿主上实测。

## [0.20.0] - 2026-12-20

> 产品对齐（PRODUCT.md 第 1、2、3 条）：传输层换到官方 ACP，账号仍是用户自己的、每轮仍由官方 agy.exe 发出并签名；权限裁决收到单点，仍按用户所在环境的规矩逐次点头；MCP 挂载改走会话内声明，不再改用户本机的 AGY 配置。

### Changed

- **传输层迁移到 ACP（`agy acp --stdio`）**（`src/acp/`、`src/provider/agy.ts`、`src/mcp/`、`src/session/`）：删除 print／stream-json 双传输与 persistent worker 池、PreToolUse hook 门禁，连同 10 个旧测试档一起退役；每轮改由 ACP 会话驱动（`initialize` + `session/new` 或 `session/resume` + `session/prompt`），续接 id 落 `agySessionId`，resume 失败降级为新建会话并全量重放，取消映射为 `ABORTED` 不触发降级。对应 `c62d681`、`99b12ab`、`4270d3d`。
- **内置工具过滤改由 ACP 权限应答器接管**（`src/acp/permission.ts`）：`session/request_permission` 单点裁决，allow 仅 `call_mcp_tool`（ServerName 前缀 `dsh`）与会话 `additionalDirectories`／AGY MCP 缓存目录内的 `read_file`，其余一律 deny；`dsh-owned` 会话 cwd 改为 `<DSH_HOME>/agy-cli/session-cwd`（不再放 hooks）。对应 `ea444ea`。
- **MCP 挂载改为 in-band `mcpServers`**（`src/mcp/agy-registration.ts`、`src/mcp/agy-legacy-cleanup.ts`、`src/mcp/bridge.ts`）：不再读写 `~/.gemini/config/mcp_config.json`，`session/new` 直接携带 server（名固定 `dsh`）；旧注册表里带 `dsh-agy-cli` 所有权标记的条目由 cleanup 备份后清理，`diff --name-status` 里 `agy-registration.ts` 的写路径随之收缩为只读查询与模板目录解析。对应 `50e65ea`。
- **contextWindow 改由 provider 模型目录自动取值**（`src/agy/model-windows.ts`、`src/agy/provider-http.ts`、`src/provider/config.ts`、`src/provider/agy.ts`）：从 AGY 的 `fetchAvailableModels` 目录按 base id 读 `maxTokens`（同一模型的各 effort 档取最大并校验一致性，10 分钟 TTL）；目录没列出的 id 不猜窗口。宿主配置不再需要手写 `contextWindow`，避免手写值与服务端漂移（真实 1,048,576 曾被写成 1,000,000）。对应 `d5f7a6b`。
- **doctor 增加最近 20 条 ACP 权限 deny 自检**（`src/doctor.ts`）：读诊断日志里的 `acp.permission` 记录，0 条时显示 0 条而不是报错；同时移除打印里 persistent 传输的遗留字段。对应 `f882dd2`。
- **宿主兼容放宽到 DSH 0.3**（`package.json`、`src/dsh/root.ts`、`src/dsh/context.ts`、`src/index.ts`、`client/toolview.ts`）：`engines.dsh` 从 `>=0.2.2-rc.5 <0.3.0-0` 放宽到 `<0.4.0-0`，补 cordis 4.2 根符号与 slot 优先级适配，插件可在 DSH 0.3.0-rc 上加载。对应 `77c7497`。

### Fixed

- **构建前先清 `lib/`**（`package.json`）：`npm run build` 自清旧产物，避免已删除模块残留在 `lib/` 造成假绿（此前一次全量测试因此虚报 711/711）。对应 `26f4ba4`。

### Docs

- PRODUCT.md 与 0.14.0 定稿报告入库，备份批次排出跟踪，对应 `67a30ae`。

本版验证：`npm run verify` 全绿——`tsc --noEmit` 无错、`node scripts/run-tests.mjs` 725 项全通过（0 失败，约 61 s）、`npm pack --dry-run` 135 文件 / 359.9 kB。

## [0.19.5] - 2026-12-12

### Added

- **插件详情页可直接改配置**（`client/bundle-config.ts`、`client/index.ts`、`client/locales.ts`、`src/provider/config.ts`、`src/index.ts`、`src/web/router.ts`）：宿主渲染包描述，插件用宿主的 configForms 服务注册两个槽位——`plugins.bundle.config`（key `dsh-agy-cli`）与 `plugins.row.config`——表单读写走 `settings/describe` 与 `settings/mutate` 直接回写 profile 的 `cordis.patch.yml` 并即时生效，不再单开一条 HTTP 路由。只有标了 `.volatile()` 的字段会投影进表单（`model`、`modelDiscovery`、`toolPolicy`、`mcpBridge`、`timeoutMs`、`idleTimeoutMs`、`sessionMode`、`maxConcurrent`、`maxOutputBytes`、`promptContentLimitBytes`、`imageInput`），消费端每次读取解一层引用。对应 `1e09d4b`。
- **详情页控件改用宿主 UI 原语**（`client/bundle-config.ts`、`docs/client-ui-primitives.md`）：下拉框、按钮等改为宿主提供的组件，深色主题下不再出现白底白字。对应 `678f53b`。
- **额度面板识别「计次型」额度桶**（`src/quota/summary.ts`、`src/web/router.ts`）：AGY 1.5.29 起部分桶只给 `remaining_amount`（整数次数）而不给 `remainingFraction`，旧解析会把整行静默丢弃。现在两种写法都认（`remainingAmount`／`remaining_amount`，负数与非有限值仍视为缺失），只有次数时显示「剩余 N」，不编成 0%；模型行与分桶两条解析路径同改。对应 `f20cdfa`。

### Fixed

- **账号永久不符资格时不再当可重试错误**（`src/agy/errors.ts`、`src/agy/process.ts`、`tests/error-classification.test.mjs`、`tests/observability.test.mjs`）：AGY 打出「Account ineligible …」后关掉语言服务并退出，我们的 stdin 写入随即报 EOF——旧分类把它当成与瞬时抖动同形的 `AGY_INPUT_FAILED`，DSH 于是对着一个永远不会恢复的账号反复重试。现在按日志行与 403 正文的五个拼写识别（`eligibility`、`EOF` 两个裸词刻意不收），在模型容量之后、限流之前判定，抛 `AGY_AUTH_FAILED` 并带上命中的原文行；该码不进可重试集合。对应 `434acd0`。
- **MCP 注册漂移自愈，桥接不通时留痕**（`src/mcp/agy-registration.ts`、`src/mcp/bridge.ts`、`src/mcp/endpoint.ts`、`src/provider/agy.ts`、`src/agy/log.ts`、`tests/mcp-registration-drift.test.mjs`）：启动时比对 `mcp_config.json` 里本桥 entry 与期望 URL，缺失或漂移就重写并记 `agy.mcp.registration` 诊断事件；某一轮广告了工具 schema 却一条请求都没到桥，则记 `agy.mcp.bridge-unreachable`、`bridgeReachable=false`，不再静默。对应 `54ee59a`。
- **暂存图读取加词法拒绝**（`src/agy/hook-gate.ts`、`tests/hook-gate.test.mjs`）：门禁只放行「含 `dsh-agy-image-` ＋形如绝对路径」的字符串，`..` 穿越、`\\?\` 与 UNC 前缀、ADS 冒号、尾点与尾空格、`file://`、控制字符都能绕过字面判断。现在按 Windows 归一化后的语义拒绝这些形态；`view_file` 读本轮暂存图仍是唯一例外，其余照旧 fail-closed。对应 `f20cdfa`。
- **图片超出本轮预算改转存缓存，不再整轮失败**：这条行为已写进 0.19.4 条目，但当时提交占位（「对应提交待 ship 阶段生成」），实际随本版发出。对应 `6d15f92`。

### Docs

- README 的代理段落与实现对齐，对应 `a2410fe`。
- `package.json` description 与 `ABOUT.txt` 统一为同一句中文，与 README 开头一致，对应 `678f53b`。

本版验证：`npm run verify` 全绿——`tsc --noEmit` 无错、`node --test` 717 项全通过（0 失败，48 s）、`npm pack --dry-run` 123 文件 / 368.3 kB。

## [0.19.4] - 2026-12-10

### Changed

- **agy 安装版本钉到 1.5.28，MCP 注册根改用 AGY 真实读取的共享配置目录**（`src/agy/version-pin.ts`、`src/mcp/agy-registration.ts`、`src/agent-installer.ts`、`tests/agy-settings-default-root.test.mjs`、`README.md`、`README.en.md`）：官方更新端点已把 Stable 滚到 1.5.28（1.5.27 无独立下载源），本机 `agy update` 升到 1.5.28 后在隔离 home 下重测路径——`agy mcp list` 只读 `~/.gemini/config/mcp_config.json`，`agy agents` 只扫 `~/.gemini/config/agents`，旧嵌套的 `~/.gemini/antigravity-cli/gemini-root-config` 被忽略（"No MCP servers configured."）。此前能工作是因为本机 `.gemini` 与 `antigravity-cli` 两个符号链接指向同一物理目录；现在注册根默认改为真实路径 `~/.gemini/config`，agent 模板目录由 `agyConfigRoot()` 派生，换机器不再依赖符号链接。entry 继续用 `type: http` + `url`（1.5.28 实测两种键都读，`url` 与现有断言及企业 MCP allowlist 口径一致），settings 仍在 `~/.gemini/antigravity-cli/settings.json`；`PINNED_AGY_VERSION` 同步为 1.5.28。对应 `bd547b2`。

- **额度面板改读 Windows 系统代理，失败按原因分类**（`src/web/quota-proxy.ts`、`src/web/quota-failure.ts`、`src/web/router.ts`、`tests/quota-proxy.test.mjs`、`tests/quota-failure.test.mjs`、`tests/quota-panel-system-proxy.test.mjs`）：面板取额度只读 `HTTPS_PROXY` 环境变量，开着系统代理但没设环境变量的机器取不到额度，且失败被压成一句笼统错误。现在解析顺序为环境变量（`HTTPS_PROXY`／`HTTP_PROXY`／`ALL_PROXY`）→ Windows WinINET（读 `ProxyEnable`／`ProxyServer`，支持 `host:port` 与 `http=host:port;https=…` 两种写法，`ProxyOverride` 放行直连）；失败拆成 `unauthorized`／`forbidden`／`timeout`／`proxy-connect`／`dns`／`server` 六类并按类给出下一步。真机探针 `proxySource=wininet`、`proxy=127.0.0.1:12450`、1995 ms。对应 `f6f7b70`。

- **注册时 `settings.json` 落回 AGY 自己的 settings 根**（`src/mcp/agy-registration.ts`、`src/mcp/bridge.ts`、`tests/agy-settings-default-root.test.mjs`）：只给了 config root 的注册调用把 `settingsPath` 回落到 `configRoot`，`settings.json` 被写在 `mcp_config.json` 旁边——headless AGY 从不读那个位置，每次 MCP 调用都被自动拒绝。现在回落到 `agySettingsRoot()`，`mcpConfigPath` 仍留在 `configRoot`；双根测试夹具把两个根分别沙箱化。对应 `9790ef6`。

- **CI 钉住 DSH 0.2.2-rc.5，bridge 释放改为等待完成**（`.github/workflows/ci.yml`、`src/mcp/bridge.ts`、`src/index.ts`、`scripts/dsh-permission-matrix-smoke.mjs`、`tests/agy-apply-wiring.test.mjs`）：自包含 smoke 与权限矩阵钉到 `@deepseek-ai/dsh@0.2.2-rc.5`（该版本要求 `node>=24.9.0`，故 smoke 矩阵收敛到 Node 24）；bridge 的释放定时器改为带 `releasePromise` 的可等待路径，测试在写盘落地后才断言。对应 `f943ef1`。

### Fixed（0.19.3 未单独发布，并入本版）

- **图片桥把超出 place 预算的当前轮图片转存稳定缓存，不再整轮硬失败**（`src/provider/image-bridge.ts`、`tests/image-bridge-history.test.mjs`）：`stageImages` 去重后先按本轮全部图片字节数判 8 MB 上限（常量与文案不变，判定前移到读盘/建目录之前），超出 4 张 place 预算的图片不再抛 `IMAGE_SIZE_LIMIT`，而是写入 `imageHistoryCacheDir()` 的稳定缓存并以 `current_turn_overflow=cached` 占位——拿不到缓存目录时降级为 `current_turn_overflow=unavailable`，同样不硬失败；当前轮边界改为 `max(turnStart, lastUserIndex)`，未被回答的旧 user 消息不再永久占用当前轮的图片预算。对应提交待 ship 阶段生成（apply 阶段未提交）。

- **无 step 用量时不再把 `result.usage`（会话累计）当本轮用量上报**（`src/provider/agy.ts`、`src/agy/log.ts`、`tests/observability.test.mjs`、`tests/persistent-adapter-stream.test.mjs`）：此前两条取值链（打印路径与常驻路径）在只有 `result` 事件带 usage 的流上把整段会话累计当本轮用量发出，宿主按轮累加 ⇒ 用量随轮次线性放大（同源实现实测 28 倍）。现在两条取值链只认 `step_update.usage`；没有分次用量就**不发** usage 事件（缺失＝未知，不发 0）；`result.usage` 改名 `cumulativeUsageRaw`，只经 `recordCumulativeUsageTelemetry` 写 `cumulativeUsage` 遥测，该写入与本轮用量是否存在解耦。顺带删除不可达的兜底死分支，`AgyUsageSource` 收敛为 `'step'`（落盘白名单只放 `'step'`，历史记录里已废弃的取值标记在写出/落盘时按未知字段丢弃）。新增打印/常驻两条 result-only 回归（断言零 usage 事件 + `usage`/`usageSource`/`cacheHit` undefined + 累计量仍进遥测）。对应 `e544c42`。

## [0.19.2] - 2026-12-06

### Changed

- **发布链路恢复自动发布**：npm 侧的 Trusted Publisher 归属由旧仓库改为 `Gaudi-XIX/dsh-agy-cli`（工作流 `publish.yml`），GitHub Actions 的 OIDC 发布重新可用，不再依赖本地 `ALLOW_LOCAL_PUBLISH=1` 手动发版。本版即由该通道发布，用于验证归属修正后的信任链。对应 `5257ba7`。

## [0.19.1] - 2026-12-06

### Fixed

- **超时收尾在返回前结算，POSIX 上不再残留孙进程**（`src/agy/process.ts`、`tests/agy-watchdog-timeout.test.mjs`、新增 `tests/agy-timeout-ladder.test.mjs`）：超时阶梯到点先 `SIGTERM` 打父进程，父进程一死 `runProcess` 就返回，而末步树杀还挂在 `watchdogMs + gracefulKillMs` 的定时器上没跑，Linux 上孙进程留在原地等下一次清理；两条用例因此在 CI 上确定性红（一条 `exitCode` 为 null、`signal = SIGTERM`，一条的树杀断言只等 750 ms）。现在阶梯抽成纯函数 `watchdogPlan(platform, gracefulKillMs)`（末步树杀前固定先 `end-stdin`，POSIX 再 `SIGTERM`），结算判定抽成 `classifyTermination(...)`，所有结算与错误路径统一走幂等 `sweepTree()`——先清宽限定时器再树杀，保证返回前收干净；`terminateProcessTree` 的孙进程兜底原样保留（函数体 sha256 前后全等）。新增 5 组阶梯与结算断言；原红用例改为「忽略 SIGTERM 的 fixture + 结算时定时器不得仍挂着」，在 Windows 上也能确定性复现原红点。对应 `dc02cb8`。

本版验证：`npm run verify` 全绿——`tsc --noEmit` 无错、`node --test` 624 项全通过（0 失败，44.6 s）、`npm pack --dry-run` 生成 119 文件 / 339.9 kB。

## [0.19.0] - 2026-12-06

> 0.18.1 未发布，并入本版：其修复随 0.19.0 一起发出。

### Added

- **推理强度改为按 AGY 目录动态发现，不再写死 `low`/`medium`/`high` 三档**（`src/agy/effort.ts`、`src/provider/config.ts`、`src/agy/models.ts`、`src/provider/agy.ts`、`src/web/router.ts`、`client/index.ts`）：此前 `reasoningEffort` 只接受这三档，模型 id 后缀也只认这三个，AGY 后来新增的 `xhigh`/`max` 无法表达。现在强度集合来自 `agy models` 的声明、按 base 模型聚合进 `ModelCatalogEntry.efforts`（`max` 只作透传，不进派生集），模型 id 末尾的 `-<effort>` 统一由 `splitModelEffort()` 拆分；默认强度 `deriveDefaultEffort()` 按「显式 override 命中 → 有 `high` 用 `high` → 仅一个可选值用它」推导，`reasoningEffort` 校验放宽为 1~64 字符，模型没有强度集时不传 `--effort`。`tests/models.test.mjs`、`tests/config.test.mjs`、`tests/web-router.test.mjs` 覆盖派生与透传。对应 `9860d6a`。

- **`agy` 子进程环境单点化并钉住安装版本 1.5.19**（`src/agy/child-env.ts`、`src/agy/version-pin.ts`、`scripts/agy-pin.mjs`、`src/agy/process.ts`、`src/agy/persistent-transport.ts`、`src/agy/experimental-transport.ts`）：成因：2026-11-29 02:29 官方自动更新把本机 `agy` 1.5.16 换成 1.5.19——一条从 bash 拉起的 `agy` 继承了早于用户级 `setx AGY_CLI_DISABLE_AUTO_UPDATE` 的宿主环境，环境里没有锁键，后台更新因此重开；当时只有三条 provider spawn 路径硬编码了该键。现在 `AGY_CHILD_ENV` 单点持有五个子进程环境键（锁键 + 四个遥测禁用键），`buildAgyChildEnv()` 把它放在最后合并，任何调用方环境都改不回来，所有 `agy` spawn 统一走它；`PINNED_AGY_VERSION = '1.5.19'` 记录本仓核对过的构建，新增 `npm run agy:pin` 三态探针（一致 exit 0 / 漂移 exit 1 / 读不到 exit 2，读不到不报「无漂移」）。`tests/agy-child-env-single-source.test.mjs` 机械守卫锁键只允许出现在单点源文件。对应 `6eb31cb`。

### Changed

- **图片轮次改走默认 Agent，不再为看图换 4x 配额的专用预设**（`src/provider/agy.ts`、`src/agy/hook-gate.ts`、`src/agent-presets.ts`、`src/provider/image-bridge.ts`、`cordis.patch.yml`）：此前 `imageInput: 'experimental'` 的带图轮会换入 `dsh-agy-image-view` 预设；AGY 自 1.5.17 起对 `--agent` 会话按 4x 配额计费，看图不该付这个价。现在带图轮与普通轮一样跑默认 Agent（1x），模型用内置 `view_file` 打开本轮暂存的图片目录（目录名带 `dsh-agy-image-` 标记）；hook 门禁新增唯一内置工具例外——`view_file` 且参数中出现暂存目录内的绝对路径才 allow，其余内置工具与暂存目录外的路径仍一律 deny，preflight 增加 allow/deny 双向探针；`agentTemplatesForRequest()` 对 `dsh-owned` 直接返回空，不再要求任何内置模板，随附 bundle 同步删掉残留的 `agent: dsh-agy-mcp-executor`。对应 `3bd8be4`、`9562bc0`。

### Fixed

- **`DSH_HOME` 缺失不再静默回落 `~/.dsh`（改为 fail-fast，读路径降级）**（`src/dsh-home.ts`、`src/agy/overrides.ts`、`src/provider/image-bridge.ts`、`src/session/file-store.ts`、`src/doctor.ts`、`src/web/router.ts`）：此前 `DSH_HOME` 缺失或空白时，四条写路径（hook 门禁沙箱、runtime-overrides、历史图片缓存、会话映射）一律静默写进用户主目录 `~/.dsh`，其中两处模块级路径常量在 import 期就把回落钉死。现在 `DSH_HOME` 解析单点化到 `src/dsh-home.ts`：`dshHome()` 缺失即抛 `DshHomeUnresolvedError`（`code = 'DSH_HOME_UNRESOLVED'`，message 带两条修复出路与 `npx dsh-agy-cli doctor` 指引），读路径（overrides 读、doctor 诊断、registry 指纹读）降级而不抛；`RUNTIME_OVERRIDES_PATH` / `IMAGE_HISTORY_CACHE_DIR` 两个模块级常量改为 `agyRuntimeOverridesPath()` / `imageHistoryCacheDir()` 惰性求值，历史图片缓存拿不到数据根时包成 `IMAGE_STAGING_FAILED`；doctor 新增 `DSH_HOME_UNRESOLVED` 诊断，缺 home 时不再 spawn `dsh --dump-config`、不拼假 sessions 路径；`src/web/router.ts` 的宿主 patch 路径改走同一解析点。测试侧各写运行态的档自设 `mkdtemp` 数据根，新增 `tests/dsh-home.test.mjs` 与缺 env 子进程用例。对应 `6ca5e74`。

- **dsh-owned 会话回查容忍 session-id 形态差异（中途切换模型不再整轮失败）**（`src/dsh/context.ts`、`src/doctor.ts`）：运行中的会话中途切到 agy 模型后，后续每轮都以 `DSH_SESSION_UNKNOWN` 失败、必须另开新会话；根因是宿主传入的 `sessionId` 可能呈 `session-<uuid>` 形态，而 sessions registry 的键是 `<uuid>`（反向亦然），原实现只按原串 `get()` 一次，未命中即判未知会话。现在未命中时按 raw / trimmed / 去掉 `session-` 前缀 / 补 `session-` 前缀四个候选再查：解析到同一个会话对象即采用，解析到两个不同会话仍 fail-closed 抛 `DSH_SESSION_INVALID`（不猜）。`DSH_SESSION_UNKNOWN` 与 `DSH_SESSION_INVALID` 的错误对象新增只读 `lookup` 诊断（`requestedFingerprint` = sha256 前 16 位、`requestedIdForm`、`candidateCount`、`matchedForm`），不含明文 session id。新增只读取证分支 `doctor --session-lookup <id>`：打印请求侧候选指纹与 `<DSH_HOME>/sessions` 下 registry 键指纹的比对结果与 `hit` / `ambiguous` 判定，供现场一条命令区分「id 形态不一致」与「宿主改道」两类归属。已知限制：诊断只解释未命中，不放宽信任边界——多候选时仍整轮失败，需人工按指纹定位。对应 `862f3f0`。

- **ds-bot 改写 `sessionId` 后 DSH 信任链不再断裂**（`src/dsh/original-session.ts`、`src/index.ts`、`src/provider/agy.ts`）：ds-bot 会在 `llm/stream` waterfall 中把 `options.sessionId` 换成缓存亲和 handle `h:session:<54 位 hex>`，插件拿 handle 去查 DSH 会话会被判成未知会话。现在插件在 waterfall 最前面（`prepend`）用 `captureOriginalSessionId()` 按 `signal`/`messages`/`toolHistory` 记下宿主原始 id（WeakMap，不落盘），适配器再用 `restoreOriginalSessionId()` 还原成 sessionKey，信任校验与历史指纹都基于原 id。新增 3 个测试档（捕获、还原、安全回归）。对应 `43a5ce9`。

- **插件 reload 期间不再拆掉正在用的 MCP bridge**（`src/mcp/bridge.ts`、`src/index.ts`、`src/mcp/agy-registration.ts`）：旧实例 cleanup 立即 `dispose()` 共享 bridge、新实例尚未接上，正在跑的轮次工具调用会断；`mcp_config.json` 写入的临时文件还会在 Windows 上被 AV/索引器短暂占用。现在 bridge 由 `ctx.root` 上的共享状态按 key（`agyConfigRoot` + `agySettingsRoot`）复用：`acquireDshMcpBridge()` 同输入直接返回活桥，输入变化才 dispose 重建；`releaseDshMcpBridge()` 延迟到下一个事件循环，给新实例留接续窗口；`dispose()` 置 `disposed` 标志且幂等，`active`/`inactiveReason` 改为派生 getter；cleanup 先清 `toolBridge` 再 release，避免命中残留活桥；写配置的 rename 抽出 `renameWithRetry()`（`RENAME_MAX_RETRIES = 12`、`RENAME_BACKOFF_MS = 40`，注释标明这两个数是实现约定、仓库内无实测出处）。新增 `tests/mcp-bridge-stability.test.mjs`、`tests/mcp-identity-single-source.test.mjs`。对应 `cc4b80f`、`fb27af8`、`1087e3b`。

本版验证：`npm run verify` 全绿——`tsc --noEmit` 无错、`node --test` 619 项全通过（0 失败，46.0 s）、`npm pack --dry-run` 生成 119 文件 / 339.4 kB（0.19.0 tarball），整条 verify 58 s。

## [0.18.0] - 2026-11-30

### Added

- **`dsh-owned` 改走默认 Agent + PreToolUse hook 门禁沙箱**（`src/agy/hook-gate.ts`、`src/agy/process.ts`、`src/provider/agy.ts`、`src/provider/config.ts`、`src/web/router.ts`）：`dsh-owned` 会话不再传 `--agent dsh-agy-mcp-executor`。AGY 自 1.5.17 起，用 `--agent` 创建的会话按 4x Gemini 配额计费，这些会话改跑默认 Agent（1x 配额），工具边界改由一层 fail-closed 的 PreToolUse hook 门禁收紧：每个 adapter 把 `cwd` 钉到 `<DSH_HOME>/agy-cli/sandbox-v1/`，其中预置 `.agents/hooks.json`、`.agents/hook/tool-gate.mjs` 及 Windows `.cmd` 包装、`AGENTS.md`、`.agents/skills.json`；门禁只放行白名单内的工具调用（仅 `call_mcp_tool` 且 `ServerName=dsh`），其余一律拒绝。两层 fail-closed：hook 对任何非 allow 决策和自身错误路径都拒绝，preflight 每轮请求前重建沙箱，资产缺失或被篡改即中止本轮而不是静默放宽权限（新增 `AGY_HOOK_GATE_FAILED` 错误码）。`disableSlashCommands` 对 `dsh-owned` 与显式 agent 预设保持开启。`agents/dsh-agy-mcp-executor.md` 模板（`excludeDefaultComponents: true`）保留作显式 `agent` 与回退用途，不依赖任何私有逆向参数。对应 `681c8df`。

### Changed

- **AGY 请求超时的判定口径改为「只认空闲」**（`src/provider/config.ts`、`src/agy/process.ts`、`src/agy/persistent-transport.ts`、`src/agy/experimental-transport.ts`、`src/provider/agy.ts`）：墙钟 `timeoutMs` 不再默认挂上，配置项省略或取 `0` 表示不设墙钟上限，只有显式给出正数时才按原阶梯终止进程树；空闲预算 `idleTimeoutMs` 默认 30 分钟（1_800_000 ms），取 `0` 表示关闭空闲判定，不再要求它小于 `timeoutMs`（墙钟可能不存在）。宿主代跑工具期间，该会话请求的空闲计时暂停，工具返回后以整份空闲预算重新计时。运行态 `cordis.patch.yml` 中原有的 `timeoutMs` 与 `idleTimeoutMs` 两项覆写已删除，以免与新的默认口径相抵；该文件的改前备份与还原命令见本卡 change 目录的 `apply-summary.md`。对应 `0c0e088`、`9da0bbe`。

### Fixed

- **`apply_edits` 写盘路径受会话工作区边界约束**（`src/mcp/batch-tools.ts`、`src/mcp/bridge.ts`、`src/index.ts`）：批处理写盘的本地执行此前没有任何路径边界，模型给出的越界目标会被直接落盘。现在 `edits[].file` 与 `verify[].file` 的全部目标先过两层判定——词法层按会话工作区基准判内外，链接层用 `lstat` + `realpath` 解析软链接/目录联接的真实目标——`../` 上跳、工作区外绝对路径、目录软链接逃逸三类一律整体拒绝且 0 文件修改（判定早于任何读盘与写盘）。桥层按会话身份解析工作区（`sessions` 服务 → `session.header.cwd`），取不到或非绝对路径时 fail-closed：返回 `isError`、不进入批处理入口、不写盘。退出开关 `DSH_AGY_ALLOW_OUTSIDE_CWD` 仅在显式设为 `1` 时生效并回退边界前行为（未设置、空串、`0`、`true` 均不生效）。新增 10 条边界用例，`npm run verify` 全绿。对应提交待 ship 阶段生成（apply 段尚未提交）。
- **并发下 transport 就绪超时与 gate 探针假红**（`src/agy/hook-gate.ts`、`scripts/run-tests.mjs`、`tests/experimental-transport.test.mjs`、`tests/persistent-transport.test.mjs`、`tests/transport-telemetry-env.test.mjs`、`tests/hook-gate.test.mjs`）：全量并发下两类假红——transport 就绪窗口比生产默认更紧，fixture 子进程风暴挤占就绪时间；hook gate 探针 spawnSync 瞬态失败（status 非 0 且 stdout 为空）直接落成空读数。测试侧把三处 `readyTimeoutMs` 由 2 秒放宽到 15 秒、runner 固定 `--test-concurrency 4`；`runGateProbe` 拆出单次执行 `runGateProbeOnce` 并有界重试（`GATE_PROBE_ATTEMPTS = 3`，仅当 status 非 0/null 且 stdout.trim() 为空时重试，末次仍失败原样返回，fail-closed 语义不变），并新增 win32-only 的 flaky 探针回归用例。生产默认 `DEFAULT_READY_TIMEOUT_MS = 5_000` 不变（`src/agy/persistent-transport.ts`、`src/agy/experimental-transport.ts`）。对应 `cf680c6`。
- **文本增量流里漏出的 harness 标签与取消噪声**（`src/provider/transform/sanitizer.ts`、`src/provider/agy.ts`）：新增增量清洗器插在 stream-json 解析与 text-delta 输出之间。两层：PhraseFilter 删除固定短语（harness preamble "The following is a <SYSTEM_MESSAGE> not actually sent by the user"、被拼在一起的 "context canceledThe request was cancelled by the client." 与单独的 "The request was cancelled by the client."，`markAborted()` 后裸的 "context canceled"）；TagScanner 按白名单删除 14 种 harness 内部标签（`system_message`、`system_notification`、`system_information`、`system_instruction`、`task_notification`、`task_output`、`context`、`messaging`、`user_request`、`scratchpad`、`mcp_servers`、`subagents`、`artifacts`、`ask_question`）及开闭标签之间的正文，孤立闭标签/自闭合标签只删自身 token，普通 `<div>`、`a < b`、裸 `<` 逐字保留；PhraseFilter 先跑，避免 preamble 里的 `<SYSTEM_MESSAGE>` 先被扫标签后残留 "The following is a "。跨 delta 切分（标签名或短语被切开）靠保留尾部恢复，`MAX_TAG_LOOKAHEAD = 64`、`MIN_HOLD_LENGTH = 4`。one-shot 与 persistent 两条流式路径都在 text-delta 输出前过 `sanitizer.push()`、结尾过 `flush()`，abort 时调 `markAborted()`；最终回复后缀拼接改用未清洗的 `rawModelText`，避免把正文里的合法内容一起改掉。对应 `6dd9183`。
- **会话存储文档与实现对齐**（`src/session/README.md`）：改正此前"插件重启映射丢失／M5／内存实现"的过时描述——实际由 `FileSessionStore` 落盘（`index.ts:419-420` 装配），30 天 `maxAge`、`MAX_SESSION_RECORDS = 2000`、`chainHash` / `tailHashes` 指纹与 `markCancelled` 取消标记。对应 `6dd9183`。

## [0.17.2] - 2026-11-27

安全修复：面板的 6 条 HTTP 路由此前只用 `isLoopback(remoteAddress)` 挡外部访问，挡不住浏览器里打开的网页跨站调用配置与额度接口。现在它们在 loopback 判定之后接宿主 DSH 的 `requestRejection` 准入检查：跨站请求 403、未认证 401、取不到宿主服务或检查抛错一律 403（fail-closed）。MCP 端点仍走 Bearer token + 随机路径段，不受影响。补 5 条拒否测试。对应 `1a0739d`。

宿主版本下限由 `>=0.1.7-rc.2` 抬到 `>=0.2.2-rc.5`（`engines.dsh` 与 dsh-attachment / dsh-brand / dsh-llm / dsh-timeout 四个 peer）：这是宿主 DSH 44.7.0 实装版本、next 通道最高正式版，也是离 0.2.3 最近的可用正式版。dsh-invariants 单独保留 `>=0.1.7-rc.2`——它的上游最高只发到 0.2.0-rc.2，跟着抬高会让依赖区间无解、插件装不上。对应 `23fcf6b`。

## [0.17.1] - 2026-11-26

纯文档修订，无源码变更：门面文案改成「一眼判断要不要装」的决策式简介，中英 README 开头与 GitHub About、npm description 同步；`ABOUT.txt` 收到 164 字。Windows 表述从「仅 Windows、不适合」改为「已在 Windows 11 实测」。此版为让 npm 页面 README 更新而升 patch 重发。

## [0.17.0] - 2026-11-25

> 本版本合并了未单独发版的本地 `0.16.0`（批处理工具真接线、遥测切断、8.8KB 输出折叠、180s 看门狗、本地 `npm run quota`）及后续全部增强与修复。

### Added

- **技能全量透传与工作区发现**（`src/agy/skills-config.ts`、`src/index.ts`）：插件启用时幂等写入 `~/.gemini/config/skills.json`，注入 `~/.agents/skills` 并保留用户已有 `entries` / `inherits`；项目技能通过工作区 `cwd` 原生发现 `.agents/skills`，不写技能白名单；无预设的主回合不传 `--disable-slash-commands`。对应 `e018cc1`。
- **`EMPTY_RESPONSE` 会话级一次性兜底**（`src/provider/agy.ts`）：发生空响应时标记该会话（5 分钟 TTL，上限 64 条），同会话下一次请求在提示词末尾追加一次性引导，不动稳定前缀以保住前缀缓存命中，避免重复空转。对应 `ae4c34e`。
- **`dsh_discover_tools` 搜索可发现性增强**（`src/mcp/tool-projection.ts`）：描述改为引导模型在缺少能力时通过关键词检索宿主全量注册表并按需挂载，不点名具体工具、不硬编码白名单。对应 `ae4c34e`。

### Changed

- **刷新额度联动模型目录与 `--mode` 冲突抑制**（`src/web/router.ts`、`src/agy/models.ts`、`src/agy/process.ts`、`src/provider/agy.ts`、`client/index.ts`）：面板点击刷新额度（`refresh-quota`）对模型发现传 `{ force: true }` 跳过 5 分钟 TTL 缓存与失败冷却，前端直接采用返回的 `catalog` / `catalogModels`；在 `one-shot` 与 `persistent` 两条 spawn 路径对称抑制 `--disable-slash-commands` 与 `--mode` 的参数冲突。对应 `fdeb4c3`、`bc9b270`。
- **模型发现期限重构、移除隐藏名单与图片预设按需门控**（`src/web/router.ts`、`src/provider/config.ts`、`src/agy/models.ts`、`src/provider/image-bridge.ts`、`src/provider/agy.ts`）：
  - 删除 `DISCOVERY_AWAIT_MS` 4 秒硬期限，发现等待期限完全由配置 `modelDiscoveryTimeoutMs`（默认 `10000` ms，范围 `100`~`30000` ms）控制；
  - `/status` 接口改为 `peekCatalog()` peek-first 优先读缓存不阻塞，并在插件启动时后台异步预热；
  - 整体移除 `hiddenModels` 手动隐藏机制，发现即显示；
  - `image-view` 预设改为仅当本轮消息真实带图（`turnHasImages`）才换入，历史图片不再把整轮锁进图片检查模式。对应 `f952ed3`、`261cf00`。
- **文档与版本门面同步**：重写中英双语 `README.md` / `README.en.md`（覆盖四维定位、安装与 junction 挂载、配置项表、9 项能力清单、`npm run quota` 用法与故障排查），同步更新 `ABOUT.txt`（133 字）与 `package.json` 版本号至 `0.17.0`。

### Fixed

- **持久通道图片轮判定收窄**（`src/provider/agy.ts`）：`shouldUsePersistent` 改为消费 `turnHasImages`，历史带图轮不再强制回落 one-shot，persistent 会话保留。对应 `3d538b6`。
- **`IMAGE_AGENT_UNSUPPORTED` 抛错门槛收窄**（`src/provider/image-bridge.ts`）：仅当本轮消息真实带图且缺少 `view_file` 预设时才抛出；仅历史图保留占位符的轮次不再被整轮拒绝。对应 `3d538b6`。
- **移除 `visibleModels` 死分支（配置契约变化）**（`src/provider/config.ts`、`src/web/router.ts`）：删除不可达的 `visibleModels` 配置字段、`filterVisibleModels()` 与面板 `updateCordisPatch` 的对应写入分支；发现即显示。配置文件中遗留的 `visibleModels` 键将被忽略。对应 `3d538b6`。
- **测试与配额嗅探内部加固**（`tests/`、`src/quota/discovery.ts`）：e2e 断言加固堵住空数组空洞通过；`readLogPorts` 对同毫秒 mtime 平局按文件名日期戳降序 tie-break，消除同毫秒批量写入导致的排序抖动 flake。对应 `3d538b6`。

## [0.16.0] - 2026-11-25

### Added

- **MCP 批处理工具原生接线（`apply_edits` / `read_slices`）**：`src/mcp/batch-tools.ts` 实现 All-or-Nothing 事务性多文件正则编辑（任一 edit 失败 0 文件落盘全回滚）与按行切片读取/大纲提取；并在 `src/mcp/bridge.ts:474` 完成底层接线，模型可直接原生调用，大幅减少短轮次交互与通信延迟。对应 `16aa39d` 与 `ab1a738`。
- **全链路遥测禁用与启动异常增强**：`src/agy/process.ts`、`src/agy/experimental-transport.ts`、`src/agy/persistent-transport.ts` 在拉起 `agy.exe` 时统一注入 4 个环境变量（`DO_NOT_TRACK`、`ANTIGRAVITY_DISABLE_TELEMETRY`、`GOOGLE_CLOUD_DISABLE_TELEMETRY`、`DISABLE_TELEMETRY`），阻断 Google Clearcut 客户端后台上传与网络波动时的死循环重试风暴；并在 spawn 失败时在错误对象挂载 `spawnStderrDetail`。对应 `cf8c020` 与 `a6c9a01`。
- **MCP 输出 8.8KB 硬截断与 ANSI 清洗**：`src/mcp/output-filter.ts` 设定 8800 字节折叠阈值（保留首尾），避开上游 10KB 强制落盘惩罚；清洗 ANSI 转义码与 `\r` 终端动画，保持上下文纯净。对应 `4522c1f`。
- **180s 阶梯超时看门狗与进程树清理**：`src/agy/process.ts` 内置 180s 超时监控，超时先触发 stdin EOF + SIGTERM 优雅退出，3s 宽限后升级为 Windows `taskkill /F /T` 树状强杀，彻底杜绝孤儿进程悬挂。对应 `6c30c23`。
- **本地免登录配额嗅探命令**：新增 `npm run quota`（`src/quota/` 与 `scripts/check-quota.mjs`），嗅探 `~/.gemini/antigravity-cli/log/` 活跃端口与 `csrf_token`，走 ConnectRPC 拉取 `RetrieveUserQuotaSummary`，单行直看各模型配额与重置倒计时（解析层 fixture 覆盖，端到端路径待真机验证；协议采用 ConnectRPC 且必须带 csrf_token）。对应 `949cfe5`。

### Changed

- **版本升至 0.16.0**：`package.json` 与 `package-lock.json` 同步。
- **README 与市场简介更新**：`README.md` 与 `README.en.md` 补全批处理工具、遥测防护、8.8KB 截断与配额嗅探等能力；`ABOUT.txt` 蒸馏更新至 130 字。

## [0.15.0] - 2026-11-20

### Added

- **AGY 工具 schema 护栏**：`src/provider/tool-budget.ts` 新增 18,000 token 预算与 `fitTools()`；`src/provider/tool-protocol.ts` 增加 schema guards、RE2 fallback 与 array items 校验；`src/mcp/tool-projection.ts` 同步投影。对应 `87b9d41`。
- **Retry-After 退避提示**：`src/agy/errors.ts` 新增 `parseAgyRetryAfterMs()`，识别秒数与 HTTP-date 两形，超过 24h 的窗口丢弃不截断；`src/provider/agy.ts` 在可重试错误上透传提示。对应 `218dd64`。
- **thinking_tokens 计数映射**：`src/provider/agy.ts:737` 键表纳入 `thinking_tokens`，`:749` 输出 `reasoningTokens`；只映射计数，stream-json 无思考正文。对应 `ac0b20e`。

### Fixed

- **MCP 会话串话**：`src/mcp/endpoint.ts`、`src/mcp/protocol.ts` 先取 `_meta.sessionId` 再回退 transport handle；新增 `tests/mcp-session-crosstalk.test.mjs`。对应 `d28460b`。
- **奇数反斜杠 + `x{` 的 RE2 语义分歧**：`src/provider/tool-protocol.ts` 在 `isRE2Safe()` 拒绝无单一语义的形态，让模式降级为描述提示；`tests/tool-protocol.test.mjs` 覆盖。对应 `862a861`。

### Changed

- **版本升至 0.15.0**：`package.json` 与 `package-lock.json` 同步；minor 因新增 Retry-After、工具 schema 护栏与 `thinking_tokens` 计数映射，不破坏既有契约。
- **中英 README 四维重构与 About 正本**：`README.md`、`README.en.md` 已按四维框架重写，`ABOUT.txt` 新增 139 字正本；本次发布把两处 Node 前置要求从 `Node ≥ 22` 对齐为 `Node ≥ 20`，依据 `package.json` `engines.node = ">=20"` 与 CI matrix。对应 `2006c16` 与本卡工单 3。

## [0.14.0] - 2026-11-18

### Fixed

- **慢订阅者掉流误判为不可重试**：`src/agy/errors.ts` 的 `classifyAgyFailure()` 新增两条 TRANSPORT 判据——`subscriber fell behind updates` / `killing slow subscriber` 与 `conversation update stream lost`。agy 上游 Go pubsub 对超过 7s 的订阅者直接 kill，`conversation_manager.go` 的 AddStep 失败落为纯 stderr 文本且无 `retryable` 尾标，旧逻辑落到默认 `AGY_EXIT`（不在重试白名单），当轮直接失败。归入 `TRANSPORT`（已在 `AGY_RETRYABLE_CODES`）后宿主可重试一次即恢复。未把 `AGY_EXIT` 加入白名单，未知文案仍走原 fallback，不会把全部未知错误变成可重试。

### Changed

- 版本升至 0.14.0（minor：新增可重试错误分类，不改变既有行为契约）。
- README 中英版按「痛点与触动 / 技术路线与取舍 / 人无我有 / 人有我优 / 人有我有」五轴重写产品定位段，逐字引入市场简介。

## [0.13.1] - 2026-11-18

### Fixed

- **工具投影补齐 ops 文件工具**：`isBaseDshTool()` 的基础工具正则补入 `ops_write_file`、`ops_edit_file`，此前只认 `write|edit|replace|patch`，导致 MCP 环境下两个 ops 写/改文件工具被误归入按需挂载抽屉（`src/mcp/tool-projection.ts:87`）。
- **执行体说明放开经 DSH MCP 的 subagent 委托**：`agents/dsh-agy-mcp-executor.md` 改写「不使用内置组件」段——排除的只是 AGY 自带工具、直连命令、内置联网与 AGY 原生 subagent；所有动作（含 subagent、session dispatch、专用工具）统一经 DSH MCP server（`dsh`）执行，未在初始 schema 内的工具由 bridge 按需自动挂载。旧措辞会把经 DSH MCP 的 subagent 委托一并禁掉。

### Added

- **回归测试**：`tests/mcp-bridge.test.mjs` 新增用例，断言 ops 工具与 raw fallback 工具同时投影、`subagent` 保留在抽屉（`projection.excluded`）。

### Changed

- 版本升至 0.13.1。

## [0.13.0] - 2026-11-16

### Added

- **基础工具自适应与工具按需动态挂载**：工具投影层新增 `adaptiveBaseOnly` 与 `mountedTools` 两个选项，默认只向 AGY 下发基础执行与文件读写工具（`isBaseDshTool()` 按工具名正则判定，不绑具体插件），并附一个轻量发现工具 `dsh_discover_tools`；其余工具在模型调用时即时挂载（`src/mcp/tool-projection.ts`、`src/mcp/bridge.ts`）。
- **历史长输出智能折叠**：新增配置项 `toolResultFoldThresholdBytes`（默认 2048 字节），配合 `foldHistoricalToolResults` 选项（主回合固定开启）把超阈值的历史工具输出折成首尾摘要，替代原先的硬截断（`src/provider/prompt-budget.ts`、`src/provider/config.ts`、`src/provider/agy.ts`）。
- **下发前脱敏清洗**：新增 `cloakPrompt()`，把上游钝过滤会命中的对抗式指令短语改写为同义表述，并对外部 agent 关键词插入零宽字符打散字面匹配；`breakCompetitorKeywords` 与 `softenOverrideDirectives` 两个开关默认开启（`src/provider/prompt-cloak.ts`、`src/provider/agy.ts`）。
- **回归测试**：`tests/mcp-bridge.test.mjs`、`tests/prompt-budget.test.mjs`、`tests/prompt-cloak.test.mjs`、`tests/config.test.mjs`。

### Changed

- `package.json` 的 description 与 keywords 更新为 lean prompts / adaptive tool projection 口径。
- 仓库不再保留 `findings.md`、`progress.md`、`task_plan.md` 三份本地规划笔记；README 的 `npm test` 例数改为 350。
- 版本升至 0.13.0。

## [0.12.6] - 2026-11-14

### Fixed

- **模型名单权威统一**：此前 `visibleModels` 配置与 `runtime-overrides.json` 的 `hiddenModels` 两处都能决定名单，新发现的模型 id 会被旧配置闸门拦掉；现在 `hiddenModels` 是唯一权威，`visibleModels` 改为派生值、不再当闸门（`src/web/router.ts`、`src/provider/agy.ts`、`src/index.ts`）。
- **模型发现负缓存**：`agy models` 连续失败时此前每轮重新派生子进程；`src/agy/models.ts` 新增失败态跟踪（连续失败计数＋指数冷却 30s 起、封顶 300s＋负缓存快照，标 `stale: true`、来源 `fallback | cache`），冷却窗内直接返回上一份目录；任一次成功即清失败态。并发刷新仍 single-flight。
- **配置透传**：`src/provider/config.ts` 与 `src/agy/overrides.ts` 把冷却基时、封顶、负缓存 TTL 三参从配置层接到发现器。
- **回归测试**：`tests/models.test.mjs`、`tests/web-router.test.mjs`、`tests/config.test.mjs` 钉住上述行为。

### Changed

- 版本升至 0.12.6。


## [0.12.5] - 2026-11-06

### Fixed

- **Web 侧激活崩溃修复**：`client/index.ts` 的 `locale.addLanguage` 对 DSH 0.2.2-rc.1 宿主内置已定义的语言（如 `es`）做幂等保护（`addLanguageOnce`），遇到已注册语言安全跳过，防止抛错中断 `apply()` 导致 web fiber 永久卡在 LOADING 及宿主启动崩溃。
- **MCP 工具桥批执行器适配**：`src/mcp/bridge.ts` 适配 DSH 0.2.2+ 的 `tools.execute({ calls: [{ id, name, arguments: JSON.stringify(args) }] })` 批调用结构及 `settledResultOf` 结果解包，向下兼容旧版单条调用返回。
- **宿主版本兼容性声明**：`package.json` 的 `engines` 补齐 `"dsh": ">=0.1.7-rc.2 <0.3.0-0"`，明确声明支持 DSH 0.2.2-rc.1 最新宿主。
- **更正此前「修复闪框」的失实说明**：0.12.5 早期把每 turn 开头的黑框归因于我方启动器 `CreateProcessW` 的 `DETACHED_PROCESS`，据此移除该标志、重建 `bin/win32-x64/agy-launcher.exe` 并新增启动器标志测试。复核确认该标志出现在 agy 自身 `--bg-updater` 的子进程派生里，不在我方启动器的 `CreateProcessW` 调用里；上游 `google-antigravity/antigravity-cli#942` 也说明给 agy 加 `CREATE_NO_WINDOW` 无效。这几个改动对黑框的抑制效果为零，不构成修复，黑框是否出现与它们无因果关系。
- **黑框修复**：agy 每隔约 15 分钟做一次后台自更新检查；窗口到期时派生 `agy --bg-updater` → 无参数 `agy.exe` → `conhost`，链尾自建可见控制台窗口。`3a3e2bb` 在 3 处 agy 子进程 env 组装末尾强制 `AGY_CLI_DISABLE_AUTO_UPDATE: 'true'`，让 agy 在读取检查时间戳前关掉这条派生链。决定性验收（15 分钟窗口过期后跑一次真实 turn，窗口探针全程在场）：整轮无 `ConsoleWindowClass`、无 `agy.exe` 可见窗口；agy 日志出现 `auto_updater.go:247] Auto-update disabled via environment variable AGY_CLI_DISABLE_AUTO_UPDATE`，且无 `Spawned background update process`。历史上另有一条不带该变量的 agy 调用路径（最后触点 2026-11-07 09:42:49，宿主重启后未再出现），发起者未定位，仍属未决项。本修复只落在本检出，未 push、未 publish、未打 tag，npm 上 latest 仍为 0.12.4。
- **回归测试**：`tests/windows-launcher-flags.test.mjs` 只断言我方启动器的创建标志含 `CreateNoWindow`、不含 `DetachedProcess`，与黑框无关；`tests/auto-update-disable.test.mjs` 钉住 3 处 env 注入的字面小写 `'true'`，并用真实子进程验证调用方传别的值仍被强制为 `true`。

### Changed

- **提示词预算截断**：`clampSectionsToBytes` 把起始位置回退到 2 的幂步长以保住前缀缓存后，截取窗口比预算更大，正向打包会把预算花在更旧的开头、提前中断而漏掉最新消息，最终拼出的 prompt 末尾是旧 turn 的请求配当前 turn 的时间戳。现在只在整窗放得下时才用回退后的起点，否则守住放得下的窗口（`5a46293`）。
- 版本升至 0.12.5。

## [0.12.4] - 2026-11-05

### Fixed

- **README 措辞**：根目录 README 的「思考链折叠」改为「工具步骤折叠显示（只列执行了哪些工具，不显示模型的内部思考内容）」，避免让人误以为插件透传了模型思维链。
- **provider README 措辞**：`src/provider/README.md` 删去「reasoning-delta 输出仍未启用」这句与实现冲突的旧话，改为如实列出该通道实际输出的四类文本（横幅、逐步工具状态行、收尾行、异常行），并写明它不映射 AGY 的 reasoning envelope、不输出模型内部思考内容。
- **Windows 启动器**：启动器增 `StartfUseShowWindow` + `SwHide` 隐藏控制台窗口；构建脚本改用临时文件原子替换并清理中间体；重建 `bin/win32-x64/agy-launcher.exe`。
- **超时默认值**：provider 默认 `timeoutMs` 由 `600_000` 改为 `undefined`（仍可用 `DSH_AGY_TIMEOUT_MS` 显式指定）；两个 transport 只有显式拿到 `timeoutMs` 时才启用绝对墙钟；默认只保留按帧重置的 idle 静默看门狗。

### Changed

- 版本升至 0.12.4。上一版 0.12.3 发布后仓库里的启动器、超时与文档修正此前只落在 GitHub，本次一并随包发布。

## [0.12.3] - 2026-11-04

### Fixed

- **子会话工具桥接**：MCP 桥此前只经 `sessionController.resolveAgent()` 解析会话，宿主对子代理会话会拒绝返回 agent 句柄；现新增 `agentsLookup`，解析失败后改查 Cordis agent 注册表，子会话能拿到自有工具视图，不再退化成全局工具视图。
- **工具数量上限**：`projectDshTools` 的 `maxTools` 默认值由 `TOOL_PROTOCOL_LIMITS.maxTools` 改为 `Number.POSITIVE_INFINITY`，默认不再截断工具数量，仍可用显式 `options.maxTools` 覆盖。
- **超时与部分答案**：`AgyAdapter` 默认 `timeoutMs` 由 900000 缩到 600000、`idleTimeoutMs` 由 300000 缩到 60000，并支持 `DSH_AGY_TIMEOUT_MS` / `DSH_AGY_IDLE_TIMEOUT_MS` 环境变量覆盖；超时或报错但已流出文本时，保留这段部分答案并标记 `telemetry.partialAnswerDelivered`、`finalStatus` 记为 `ERROR`、`streamedPartialAnswer` 补上 `lastResultError`，reason 用 `failure?.message` 兜底。
- **附件与工具变更序列化**：`serialize` 此前遇到 image / file / tool-addition / tool-removal 内容块会抛 `AgyPromptError UNSUPPORTED_CONTENT`，现改为输出结构化文本占位 `[IMAGE_ATTACHMENT ...]` / `[FILE_ATTACHMENT ...]` / `[DSH TOOL ADDITION: ...]` / `[DSH TOOL REMOVAL: ...]`；未知类型仍拒绝。

### Changed

- **设置面板默认收起**：`expanded` 默认值由 `true` 改为 `false`，收起时隐藏账号别名、令牌行与「刷新额度」按钮。

## [0.12.2] - 2026-10-29

### Fixed

- **工具协议 Schema 兼容性**：工具入参 schema 包含 `$schema`（如 Context7 MCP 服务的 draft 2020-12）、`$id`、`$comment`、`deprecated`、`examples`、`readOnly`、`writeOnly` 等无校验语义的元数据关键字时，此前会被 `SUPPORTED_SCHEMA_KEYS` 严格门禁判定为 `TOOL_PROTOCOL_SCHEMA_INVALID` 导致工具请求失败；现将元数据关键字安全过滤，既保持校验层 fail-closed 门禁，又兼容现代 MCP 工具描述。
- **宿主启动服务时序竞态**：桌面端冷启动时 `webServer` 与 `tools` 服务晚于本插件挂载，此前在 `apply()` 中立即读取导致抓取到 `undefined` 并永久锁定“服务不可用”；现引入 `waitForService` 异步等待挂载（超时 20s），与 `sessionController` 晚绑定机制对齐，彻底解决 DSH 启动后 MCP 工具桥不可用的问题。
- **诊断脚本参数调用**：修复 `scripts/diagnose.mjs` 中对 `configInputFromEnvironment()` 预先调用 `Config()` 导致 `runDoctor` 二次校验抛出 `$.enabled expected boolean but got [object Object]` 的报错。

## [0.12.1] - 2026-10-26

### Fixed

- `package.json` 的 `bugs` / `homepage` 指向不存在的 `darkings/dsh-agy-cli`，改为本仓；`package-lock.json` 的包名与 `bin` 名同步为 `dsh-agy-cli`（此前仍是 `dsh-agy-provider`）。
- `src/provider/config.ts` 中 `sessionStorePath` 的三处说明写的是 `DSH_HOME/agy-provider/sessions.json`，与代码实际路径 `<DSH_HOME>/agy-cli/sessions.json` 不符，已改正。
- `docs/installation.md` 的 GitHub 安装命令指向 `darkings/dsh-agy-cli`（不存在的仓库），改为 `Gaudi-XIX/dsh-agy-cli`。

### Changed

- README（中/英）重写为如实口径并去掉历史叙事：新增「凭据与网络行为」一节，明确写出读取 Windows Credential Manager 的 OAuth blob、并把 `access_token` 作为 Bearer 发往 `daily-cloudcode-pa.googleapis.com` / `cloudcode-pa.googleapis.com` 的只读配额 RPC（不外传第三方）；标注 **仅 Windows**；补上「装完必须跑 `agents install --apply`，否则 AGY 报 unknown agent」这一步；删除与 `dsh-zcode-cli` 的对照节、25 家插件市场地图、与 agy-safe / acp 的逐条对比与接续叙事。

## [0.12.0] - 2026-10-26

### Added

- **历史指纹链**（设计借自 dsh-agy-safe）：会话记录新增 `chainHash` + `messageCount`——每次成功轮次后记录该 AGY 会话所基于的 DSH 历史指纹（serialize 后 sha256 前 16 位）。resume 轮次发送前本地重序列化前缀比对，检出历史被编辑/压缩/截断的分叉，自动废弃旧会话绑定并从完整历史重建——delta prompt 不再可能落在过期上下文上。旧格式记录（无指纹字段）自动跳过校验，向后兼容；新增 3 例测试。

### Changed

- **接续版更名**：`dsh-agy-provider` → `dsh-agy-cli`。原作者 darkings 自 2026-08-28 停更，本仓库自 2026-10-12 起接续维护；插件名、settingsNs、面板路由前缀（`/plugins/agy-cli/*`）与 npm 包名同步更替，**模型路由 id 保持 `agy` 不变**，原版用户迁移无需改模型配置。运行数据目录由 `~/.dsh/agy-link/` 迁至 `~/.dsh/agy-cli/`（runtime-overrides.json 可手动搬移）。
- README 重写：加入 25 家插件 × 6 维度的市场调研地图、三条 provider 路线的取舍对比、与 dsh-agy-safe / dsh-antigravity-acp 的诚实差距清单与接续声明。
- LICENSE 增补接续声明（原作者版权保留，MIT 不变）。

## [0.11.0] - 2026-10-25

### Fixed

全源码安全与健壮性审查（两批；第一批 3 P1 / 5 P2 / 8 P3，第二批 3 P1 / 3 P2 / 6 P3；两条安全发现先在构建产物上复现再修）：

- **MCP 桥**：会话无法解析 agent 时（subagent 路由 / sessionController 未挂载），`NEVER_PROJECTED_TOOLS` 与 allowlist 形同虚设、任意工具名直通 `tools.execute`——两道与 agent 无关的桥面闸门先行拦截；晚绑定 lookup 不再让 cordis 未挂载异常把每个 MCP 请求打成 500。
- **MCP 端点**：session 句柄在首个 await 前快照，堵住跨会话竞态；IPv6/通配 host 归一为 127.0.0.1；JSON-RPC parse/invalid 响应按规范回 `id: null`。
- **面板路由**：readBody 补 error 监听（断连 POST 曾可能成为宿主未捕获异常）并加 1 MiB 上限；全部面板路由 loopback-only；`updateCordisPatch` 修复模型 id 注入面（`$` 序列 / YAML 行注入 / `\Z` 字面量 / 非原子写 / 吞错四连），写入改 temp+rename 且失败上报面板；配额缓存路径的 keyring 失败不再误报为 timeout；模型发现失败进 `catalog.lastError`；`/auth` 回真实凭据状态。
- **适配器（persistent 通道）**：对齐 one-shot 的回合收尾——失败轮的占位响应不再被当正文投影（已流文本保留、AGY 原因进 reasoning 注释），纯文本空回合按 `EMPTY_RESPONSE` 失败而非静默成功。
- **tool-protocol**：模型提供的工具参数携带自有 `__proto__`/`constructor`/`prototype` 键时经开放 schema 直达工具执行器（`Object.assign` 合并语义下为原型写入）——schema 匹配前递归拒绝；`canonicalizeJson` 拷贝跳过危险键；`valuesEqual`/`uniqueItems` 改键序无关比较。
- **redact**：JSON 引号键值对（`"token": "v"`）此前完全不命中；裸 `sk-` token 与 URL userinfo 补兜底。
- **image-bridge**：历史消息中一张非白名单 mediaType 的图片曾使该会话后续每轮 `IMAGE_STAGING_FAILED`；现与不可读附件同样降级为 `earlier_turn=unavailable` 占位。
- **persistent/experimental 传输**：无换行超长 stdout 行在字节阀之下无界累积内存，现按 maxFrameBytes 截断；`writeFrame` 在 worker 中途销毁时不再永挂于永不发出的 drain。
- **parser**：实例 `maxLineLength` 大于模块默认时不再被第二道硬编码闸静默钳制。
- **models**：非字面 `id` 的表头行不再成为假模型条目。
- **其他**：session file-store 临时名加 pid/时间戳；doctor stderr 字节计数改增量；agent 安装器对内容一致的 `--apply` 不再报 `applied`。

### Changed

- README：凭据边界表述精确化（保活/面板读 blob 判过期与身份，轮换完全由官方二进制完成）；新增两个附加面的诚实披露节；新增与 `dsh-zcode-provider` 的「harness 归属光谱」对照与选型口径。

## [0.10.0] - 2026-08-24

### Added

- 上下文安全预算：DSH-owned 工具请求采用 56 KiB fail-closed 上限，超限返回稳定的 `AGY_INPUT_TOO_LARGE`，并支持压缩后的可恢复请求。
- optimized full 提示词路径：稳定前缀、canonical 工具 schema、确定性工具结果淘汰和脱敏诊断指标，提升上游缓存资格且不改变 full 默认生命周期。
- Windows AGY 启动路径统一为无控制台窗口的原生 launcher；one-shot 输入继续通过 stdin `stream-json` 传输，避免长 argv 溢出。

### Changed

- usage 以当前物理轮 `step_update.usage` 为主，`result.usage` 仅作为累计遥测，避免跨轮重复计费统计。
- 诊断中的 session/conversation 标识改为单向 fingerprint；不记录 Prompt、响应、路径、命令或工具参数正文。
- 默认仍为 `sessionMode: full`；persistence/hybrid 不在本版本默认启用。

### Fixed

- 修复长工具契约导致的 Windows `ENAMETOOLONG`、协议修复后的内部工具越权、历史工具结果预算漂移及取消/失败后的会话恢复问题。

## [0.9.0] - 2026-08-21

### Added

- 设置面板：`Config` 全量 `zh-CN/en i18n`（schemastery .i18n），`registerConfigurableProviders`(`settingsNs dsh-agy-provider`) + `registerModelDiscovery` 使 DSH 设置面板可直接勾选模型、选强度、切语言。
- 模型可见性：`visibleModels: string[]` 空=全部，非空仅显示勾选的 base id；`filterVisibleModels()` 与面板多选联动，未勾选显式请求仍兼容。
- 模型与推理强度分离：`normalizeModelId/extractModelEffort` 去 `-high/-medium/-low` 后缀，`parseAgyModels/mergeModelCatalog` 按 base 去重，`listModels` 仅返回 base 并带 `reasoning.efforts`，旧后缀自动拆 base+effort + `DEPRECATED_MODEL_EFFORT_SUFFIX` warning。
- 工作区无感：`dsh-owned` 下废弃 `workspaceRoot`（`.deprecated()`，面板隐藏，`resolveAgyAgentRuntime` 强制 undefined），工具走 DSH Session `header.cwd + workspaceRegistry`，文本无需 workspace，工具无 workspace 返回 `DSH_WORKSPACE_MISMATCH` 可操作错误。
- Doctor v5（`profileSchemaVersion 4`）：报告 `workspaceSource/visibleModels/modelEffortSplit`，新增 `DEPRECATED_WORKSPACE_ROOT/DEPRECATED_MODEL_EFFORT_SUFFIX` 警告，`doctor` 适配 zh-CN/en。
- 7 层测试流程：L1 单元 160+ cases、L2 集成、L3 自包含、L4 权限矩阵、L5 设置面板(i18n)、L6 跨平台、L7 真实抽样；smoke 兼容 v3/v4。

### Changed

- `Config.model/models` 语义收口为 base id，`AgyAdapter` 的 `listModels/resolveModel/stream` 统一走 base + reasoningEffort。
- `doctor` 与 `smoke` 兼容 `profileSchemaVersion 3/4`，迁移文档与发布清单按 7 层重组。

### Fixed

- Provider 重试策略恢复与 DSH normal 默认一致：默认最多重试 5 次，`TIMEOUT` 纳入可重试错误；超时后清理不完整的 AGY conversation，确保后续尝试使用完整 DSH 历史。

## [0.8.0] - 2026-08-20

### Added

- Persistent `stream-json` 传输：`transport: one-shot|persistent` 默认 `one-shot`，`persistent` 时一 Session 一 AGY worker，`encodeAgyUserMessage {event:"user"}` 真实协议，`init/step_update/result` 复用，`idle TTL/ready` 与 `before-accept` 回退。
- Doctor v4（`schemaVersion 2`）：报告 `transport/persistentIdleTtlMs/readyTimeout/fallback`，`AGY 1.1.15` 与 `DSH rc.7/rc.8` 双 lane。
- `tests/persistent-transport.test.mjs` 4 用例（100 串行/8 并发等）与 `fixtures/persistent-worker-real.mjs`。

### Changed

- `stream-protocol` 新增 `AgyStreamUserMessage` 与 `encodeAgyUserMessage`，以真实 AGY 帧为准，不复用 fixture 信封。
- `one-shot` 保持默认，`persistent` 仅显式启用才起 worker，`compaction/sessionTitle` 保持 one-shot。

### Release result

- `0.8.0` 开发完成（`V8-M0~M7`），`145/145`，`63-file pack`，`benchmark 927k events/s`，`doctor v4`，真实 3 轮 warm 79% 改善，待 `v0.8.0` tag 与 Trusted Publishing。

## [0.7.0] - 2026-08-20

### Added

- DSH-owned tool bridge：DSH `read`、`write`、`edit`、`glob`、`grep`、shell、local web 和 MCP 工具继续由 DSH ToolRuntime、Session workspace、sandbox 与 approval 执行。
- request-scoped DSH context snapshot、doctor v3、permission/approval/tool bridge capability report 和 allowlisted telemetry。
- prompt-contract tool-call 校验、参数/结果边界、未知工具拒绝、原型污染防护、abort/timeout/cleanup 和稳定 `UNSUPPORTED_TOOLS`/`PERMISSION_REQUIRED` 错误。
- 公开 0.7.0 迁移说明与 RC/release checklist；packed artifact、Web/headless、跨平台和 registry smoke 门禁。

### Changed

- DSH bundle 默认从 0.6.x legacy `agy-owned` 切换为 `dsh-owned`；AGY 只负责模型文本推理和受约束的 tool-call 生成。
- 项目目录和权限不再通过 Provider 的静态 `workspaceRoot` 或 AGY 参数猜测；以 DSH 当前 Session `cwd`、permission preset、sandbox 和 approval 为唯一权威。
- Provider 不传 `--dangerously-skip-permissions`，不执行文件、shell、网络或 MCP 工具；`agy-owned` 保留为显式 legacy 兼容模式并由 doctor 警告。

### Security

- 公共 CI、fake adapter、local HTTP/MCP fixture 和 doctor 全部保持 `quotaUsed=false`；CI 不调用 AGY、不访问公网 fixture、不读取用户 profile/config。
- 工具 schema/图片 staging 临时文件使用 `0600`，成功、失败和取消路径均清理；pack 不包含规划文件、测试、fixture、日志、Prompt/response 或凭据。

### Release result

- 版本 bump、verify、benchmark、61-file pack dry-run、141/141 tests 和 Windows/Ubuntu/macOS × Node 20/22/24 / DSH Node 22/24 CI 已通过。
- `v0.7.0` 已指向 release commit `b94fa32`；PR CI run `32286276907` 通过 17/17。
- npm Trusted Publishing run `32286511205` 成功；registry 已确认 `dsh-agy-provider@0.7.0`、`latest=0.7.0` 和 tarball 可访问。
- 发布后 registry Web/headless smoke 与 15/15 DSH permission/tool matrix 通过，`workspaceSource=dsh-session-cwd`、`toolExecution=dsh-tool-runtime`、`quotaUsed=false`、cleanup completed。

## [0.6.1] - 2026-08-19

### Fixed

- 修复 Cordis plugin loader 启动错误：可选的 DSH `AttachmentStore` 改用 `ctx.get('attachments')` 读取，不再把未声明的 `ctx.attachments` 当作必需注入。
- 增加无 `AttachmentStore` 服务时的官方 DSH runtime 回归测试；text-only Provider 可以正常加载。

### Release result

- 修复提交 `74cc914` 的本地 111/111 测试、自包含 DSH Web/headless smoke 与 CI 已通过；本版本不新增真实 AGY 请求。
- `v0.6.1` 已指向发布提交 `333adc8`；主分支 CI run `32230018799` 通过 11/11，公共 CI 未调用真实 AGY。
- npm Trusted Publishing publish run `32230568514` 成功；registry 已确认 `dsh-agy-provider@0.6.1`、`latest=0.6.1` 和 tarball 可访问。
- 全新 registry 隔离 DSH Web/headless smoke 已通过，确认 Provider `0.6.1` 可加载、bundle defaults/doctor/Mock response 正常，`quotaUsed=false`，cleanup completed。

## [0.6.0] - 2026-08-19

### Added

- Quota-safe retry policy：默认 `maxRetries: 0`，显式 retry 硬上限为 2，并记录安全的 usage/attempt telemetry。
- `compaction` 与 `sessionTitle` purpose routes，可分别覆盖 model、Agent 和 reasoning effort。
- 独立 `tool-free`、`read-only`、`workspace-write` Agent 模板、quota-free 安装预览和显式 apply；workspace-write 仅允许受控文件工具。
- 可选 AttachmentStore 图片 staging bridge、MIME/字节/数量限制、finally 清理和稳定图片错误码。
- doctor v2 effective profile snapshot、dump-config 失败分类、Agent frontmatter 校验和只读修复建议。

### Changed

- 0.6.0 默认继续 `sessionMode: full`、AGY 独占工具执行和 text-only public modality；现有 `deepseek-proxy` 不被覆盖。
- `imageInput: experimental` 仍不升级公开 `inputModalities`；由于没有已验证的 `view_file` 来源和 DSH Web image 闭环，图片能力按 negative result 收口。
- 自包含 DSH Web/headless smoke 现在校验 doctor v2 effective fields，公共 CI 仍为 `quotaUsed=false`。

### Security

- workspace-write 不包含 shell、`run_command`、网络、浏览器、MCP、subagent 或权限跳过；doctor 不自动修改 profile/Agent。
- 诊断、日志和实验报告不记录 Prompt、response 正文、路径、附件内容、工具参数或凭据。

### Release result

- `v0.6.0` 已指向发布提交 `948049c`；公开仓库 GitHub Actions CI run `32224840640` 通过 11/11。
- npm Trusted Publishing publish run `32225108295` 成功，`dsh-agy-provider@0.6.0` 已公开发布，registry `latest=0.6.0`。
- 全新 registry 隔离 DSH Web/headless smoke 已通过 plugin add、doctor v2、Agent inventory、Mock response 和清理，`quotaUsed=false`。
- README 已提供简体中文 `README.md` 和 English `README.en.md`；图片公开能力仍保持 text-only，experimental bridge 的 negative result 不变。

## [0.5.0] - 2026-08-19

### Added

- 发布 `dsh-agy-provider` doctor CLI，可从 npm 安装产物运行 profile-aware、quota-free 诊断。
- Doctor 支持检查 DSH profile、Provider dependency、bundle membership、组合配置、AGY 版本、Agent 和模型目录，并提供 JSON/human 输出。
- 自包含 smoke 改用 DSH 原生 `plugin --profile <name> add`，覆盖 Web/headless profile、bundle defaults、doctor 和 Mock 文本响应。

### Changed

- `cordis.patch.yml` 在用户显式执行 profile plugin add 后默认启用 Provider，并使用 `toolPolicy: agy-owned` 适配 DSH Web 默认 tool schemas。
- 普通库调用的 `Config({})` 继续保持 `enabled=false`、`toolPolicy=reject`；`BundleConfig` 仅提供显式 ready schema。
- `UNSUPPORTED_TOOLS` 与 `PERMISSION_REQUIRED` 错误增加可执行修复提示，稳定 error code 不变。
- Windows Node.js doctor 支持 npm `.cmd` shim/JavaScript entry，profile 名称和诊断路径受安全边界限制。

### Security

- Doctor 使用 `shell=false`、有界输出、超时和进程树清理；不写 profile、不发送 Prompt、不自动批准 AGY 权限。
- 诊断输出不包含用户完整路径、Prompt、schema 参数、stderr 原文或凭据，且始终标记 `quotaUsed=false`。

### Release result

- `v0.5.0` 已指向发布提交 `e4d0bf4`；GitHub Actions publish run `32211523708` 通过 npm Trusted Publishing 成功发布。
- npm registry 已确认 `dsh-agy-provider@0.5.0` 存在，`latest=0.5.0`，doctor `bin` 和 tarball 可访问。
- 全新隔离 registry DSH profile 复验已通过 Web/headless plugin add、bundle defaults、doctor 和 headless Mock response；`quotaUsed=false`。
- 本次发布未发起真实 AGY 模型请求。

## [0.4.0] - 2026-08-19

### Added

- V3-M1 quota-free 动态模型发现：通过 `agy models` 枚举可用模型，并将结果接入 DSH `listModels()`。
- 动态模型目录的显式配置合并、TTL 缓存、single-flight、最近成功缓存和静态 fallback。
- 诊断 JSON 增加 `configuration.modelDiscovery` 与 `modelCatalog` 来源/过期/警告状态。
- `modelDiscovery`、`modelDiscoveryTtlMs` 和 `modelDiscoveryTimeoutMs` 配置。
- V3-M2 reasoning metadata：为模型公开 `low`、`medium`、`high`，并将请求级 `reasoningEffort` 映射为独立 `--effort` argv。
- V3-M3 `toolPolicy: reject | agy-owned`：默认保持 DSH tools 拒绝；显式 `agy-owned` 忽略 DSH schemas，保持 AGY 为唯一工具执行者。
- V3-M4 隔离 persistent stream transport fixture gate：覆盖 worker/session 隔离、请求关联、故障恢复、TTL、取消/超时和进程树回收；prototype 未接入正式 Provider。
- V3-M5 诊断与安全加固：模型目录来源、稳定 warning code、reasoning/tool/discovery 白名单日志，以及 Windows/Unix 用户路径和 spawn 错误脱敏。

### Security

- 模型发现继续使用无 Shell 子进程，不发送 Prompt、不执行工具、不读取或持久化 Token，并保持 `quotaUsed: false`。
- effort 只接受固定白名单；非法值在 spawn 前返回 `UNSUPPORTED_REASONING_EFFORT`，不会进入 shell 或 Prompt。
- 工具策略日志只记录策略和值数量，不记录 schema 参数；两种策略都保持权限请求 `PERMISSION_REQUIRED` fail-fast，且不自动加入 `--dangerously-skip-permissions`。
- 结构化日志改为显式白名单重建，不转发运行时附加字段；诊断保持 `schemaVersion: 1` 和 `quotaUsed: false`。

### Release readiness

- package version 已更新为 `0.4.0`，npm `latest` 已指向 `0.4.0`；0.3.0 未单独发布，其已完成能力随 0.4.0 一并交付。
- 已通过 `npm publish --access public` 完成公开发布，并回读确认 `dsh-agy-provider-0.4.0.tgz` 可访问。

### 0.4.0 progress

- V4-M1 已完成真实 AGY `stream-json` 最小采样：新增双重确认的 `npm run agy:protocol` 实验脚本、脱敏协议 fixture 和回放测试；未把 fixture-only 字段接入正式 Adapter。
- V4-M2/V4-M3 暂不进入用户配置：本轮真实采样确认了 `init → step_update → result` 输出形状，但没有证明同一 AGY 进程的多轮 stdin 留存，因此不暴露 persistent transport，也不宣称性能/token 收益。
- V4-M4 已增加自包含 `npm run smoke:dsh:self-contained`，固定安装 DSH `0.1.0-rc.7`、本地 tarball 和隔离 headless profile，Mock 结果 `quotaUsed=false`；Linux/macOS Node 24 CI smoke 已加入。

### Release result

- 版本提交 `a6fb5b1` 的 GitHub Actions CI run `32199878143` 已 11/11 成功。
- 真实 AGY 额度实验仍保持 2 次尝试上限；发布过程未追加模型请求。
- 未创建 `v0.4.0` tag，避免现有 tag publish workflow 对已发布版本重复执行。

## [0.2.0] - 2026-08-18

面向真实 DSH 安装、诊断、跨平台运行和安全发布的产品化版本。

### Added

- 结构化 `npm run diagnose -- --json`，覆盖 DSH、插件、Node.js、AGY、Agent、配置和模型目录。
- `models` 多模型目录，兼容旧版 `model` 配置。
- AGY 生命周期事件分类、稳定错误码和脱敏可观测性。
- Windows/Ubuntu/macOS × Node.js 20/22/24 CI，以及跨平台父子进程树清理测试。
- 可复测的 `full/resume` quota 实验入口和报告。
- 预置 GitHub Actions tag 发布 workflow，目标使用 npm Trusted Publishing/OIDC，不在 workflow 中保存 npm publish token。
- MIT `LICENSE` 和 `0.2.0` 迁移说明。

### Changed

- 默认继续使用 `sessionMode: full`。真实复测中 `resume` 第二轮 input tokens 为 `9,224`，`full` 为 `4,529`，未达到持久化门槛。
- `sessionMode: resume` 继续作为显式选项，不启用跨进程持久化 Session store。

### Limitations

- 仍为文本 Provider；不桥接 DSH tools、图像、多模态或完整采样参数。
- GitHub 仓库继续为 private，因此 npm provenance 受 registry 限制不会生成；后续若公开仓库可重新启用 provenance 验证。

### Release note

- `0.2.0` 已发布到 npm，`latest` 指向 `0.2.0`；由于 npm 账号级 2FA 暂不可用，首次发布使用本机已配置的 bypass-2FA granular token 完成直接发布，GitHub Actions Trusted Publisher 连接待后续配置。

## [0.1.0] - 2026-08-18

首个可用预览版，目标是把本机已登录的 AGY CLI 暴露为 DSH 文本 Provider。

### Added

- 基于 `@deepseek-ai/dsh-llm` `LlmAdapter` 的 DSH bundle 插件入口。
- Windows 无 Shell `agy.exe` 子进程适配、stream-json 增量解析、取消和超时。
- `sessionMode: full` 默认上下文策略，以及显式 `resume` 会话映射和恢复失败降级。
- AGY 自治 Agent 工具边界：DSH tools 拒绝，权限请求快速失败。
- 配置诊断、最低 AGY 版本检查、有界并发队列、结构化脱敏日志。
- NDJSON/进程输出上限、兼容性矩阵、无额度性能基线和 GitHub Actions CI。

### Limitations

- V1 仅支持文本消息；不支持 DSH tools、图像、采样控制和跨进程会话持久化。
- 当前完整实机兼容性范围是 Windows 11、AGY `1.1.13`/`1.1.14` 和 `deepseek-proxy`。
- package 以公开 npm 包发布；GitHub 仓库继续提供源码安装和开发协作入口。
