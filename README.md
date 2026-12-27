# dsh-agy-cli

[![npm](https://img.shields.io/npm/v/dsh-agy-cli)](https://www.npmjs.com/package/dsh-agy-cli)
[![license](https://img.shields.io/github/license/Gaudi-XIX/dsh-agy-cli)](LICENSE)

在 [DSH](https://github.com/deepseek-ai/deepseek-harness) 里直接用你本机已登录的 Gemini 账号跑模型：每一轮请求由官方 Antigravity CLI 的 `agy.exe` 经官方 ACP 通道自己发出并签名，不反代、不模拟协议、不改二进制，凭据留在你本机的 Windows 凭据管理器；工具执行、权限审批和工作区沙箱仍归 DSH，每一步可见可拦；额度在面板里直接看，常用项在插件详情页里改；无输出默认 30 分钟自动收尾。走原来的套餐，不用另配 API Key。

> **先看你符不符合**：本机装好并登录官方 `agy` 就能用，已在 Windows 10 实测。没有 Antigravity 账号、想多账号轮换、或要在 macOS / Linux 上跑的，这插件不做。
>
> **账号侧和你直接用官方客户端一样**：只走官方 CLI 自己发布的 ACP 通道，插件不解析网页流量；无输出时由空闲预算收尾，显式配置墙钟时按墙钟阶梯终止，不卡死、不留孤儿进程。

**这个插件只做三件事：**

1. **生成流量由官方二进制自己签名** —— 每一轮模型请求都经官方 `agy.exe`（`agy acp --stdio`）发出，插件不代签名、不替换生成链路，模型侧风控面与官方客户端一致。
2. **消耗 Antigravity 账号官方额度，账号始终归用户** —— 请求走本机已登录账号套餐，与官方客户端同池同规则；插件不代持、不转手、不建号池，卸载也带不走你的账号与凭据。
3. **AGY 只做模型推理，DSH 接管 Harness** —— 工具执行、权限审批、工作区沙箱与上下文预算由 DSH 负责；工具边界由 ACP 权限应答器逐次裁决，按用户所在环境的规矩走，插件不绕过。

---

## 今天是什么（0.21.0，ACP 传输）

0.20.0 把传输层整体换成了官方 ACP。旧的 print / stream-json 双传输、persistent worker 池，以及 0.18–0.19 那层 PreToolUse 工具门禁沙箱（`src/agy/hook-gate.ts`）已随迁移退役；下面写的都是当前源码里正在生效的路径。

- **一轮一个 ACP 子进程**：`agy acp --stdio`（JSON-RPC over stdio），按 `initialize` → `session/new` 或 `session/resume` → `session/prompt` 驱动（`src/acp/`、`src/provider/agy.ts`）。
- **续接靠 `agySessionId`**：`sessionMode: 'resume'` 时每轮记录 DSH 历史前缀指纹，绑定复用 AGY 会话；resume 失败降级为新建会话并全量重放，续接时重发当前 MCP 描述符；取消映射为 `ABORTED`，不触发降级（`src/provider/agy.ts`、`src/session/`）。
- **MCP 挂载在会话内声明**：DSH 工具桥以 `mcpServers`（server 名固定 `dsh`）随 `session/new` / `session/resume` 带内下发，不再读写 `~/.gemini/config/mcp_config.json`；旧版注册表里带 `dsh-agy-cli` 所有权标记的条目由 cleanup 备份后清理（`src/mcp/agy-registration.ts`、`src/mcp/agy-legacy-cleanup.ts`）。
- **dsh-owned 跑默认 Agent**：AGY 自 1.5.17 起对 `--agent` 会话按 4x 配额计费，`dsh-owned` 不挂自定义 Agent 模板，跑默认 Agent（1x 配额）。每轮在 ACP 请求上带 `_meta.antigravity`：`enabledTools: ['read_file', 'view_file']` 把内置工具收敛到读文件与读图两族，`eagerMcpServers: ['dsh']` 把 DSH 工具以 `mcp_dsh_<tool>` 一等名直挂（`src/provider/agy.ts`）。
- **工具边界单点裁决**：`session/request_permission` 全部由 `src/acp/permission.ts` 应答——放行 `mcp_dsh_*` 一等工具、`call_mcp_tool`（`ServerName` 以 `dsh` 开头）、以及落在 AGY MCP schema 缓存目录或本轮 `additionalDirectories` 内的 `read_file` / `view_file`；其余内置工具（shell、浏览器、subagent 等）一律 deny，fail-closed，每次裁决记 `acp.permission` 诊断事件。
- **带内原生读取门禁**：`dsh-owned` 的 cwd 钉在 `<DSH_HOME>/agy-cli/session-cwd`，其中 `.agents/hooks.json` 只挂一层 `PreToolUse` 门禁（`src/provider/native-read-gate.ts`）。被 ACP 应答器 deny 的内置工具会连带取消整轮，所以门禁先对 `read_file` / `view_file` 做纯词法判定：允许根外直接 `deny`（该次调用失败、本轮继续，模型当轮可回退到 `mcp_dsh_*`），能证明在允许根内则 `force_ask` 交给 ACP 应答器终裁。它从不回答 allow；允许根经子进程环境 `DSH_NATIVE_READ_GATE_ROOTS` 注入，每轮为 AGY MCP 缓存目录加本轮暂存目录。

---

## 为什么这样设计

三类实际工程痛点促成这个插件：

- **账号风控暴露**：反代服务与协议模拟会改变请求指纹和通道形态，代价最终落在使用者账号上。
- **黑盒套壳失控**：模型生成与内部工具调用不透明，卡死、空回或权限拒批时只能靠猜。
- **长任务失稳与短轮次空耗**：历史日志和工具大返回迅速撑爆上下文；单次工具频繁往返、断网遥测重试风暴与子进程假死挂起，大幅拉长端到端耗时。

路线是**本机官方 CLI 原生直通**：每轮生成均由官方 `agy.exe` 发出并签名，插件只做协议桥接与宿主托管。路线成立必须先承认代价，插件主动放弃以下五项：

- 放弃**云端免配与一键开箱** → 换取凭据永驻本机 Windows Credential Manager，通道特征与官方客户端对齐。
- 放弃**逆向网页 API 或 Cookie 爬虫** → 换取不引入非官方协议逆向风险。
- 放弃**篡改官方二进制或内存补丁** → 换取官方数字签名完整无损。
- 放弃**多账号号池与轮换调度** → 换取单账号原生合规，单一进程同一时刻只执行一个活跃 turn。
- 放弃**外挂黑盒全自动循环** → 换取 DSH 宿主级透明调度，每一步工具调用可审计、可拦截。

产品原则第 4 条落在工程上：**升级可以改坏，不许坏得无声**。所以每条失败路径都有稳定错误码、可读原因与下一步；`doctor` 能零额度自检；权限拒绝、桥接不可达、额度失败都有可查的留痕。

---

## 现役能力（0.21.0）

1. **超时阶梯终止（墙钟可选 + 空闲兜底 + 树杀）**：墙钟 `timeoutMs` 默认不挂，省略或 `0` 表示不设上限；空闲预算 `idleTimeoutMs` 默认 `1_800_000`（30 分钟无输出），每收到一行输出重新计时，`0` 关闭。命中后先关 stdin 并发送终止信号，等 `WATCHDOG_GRACEFUL_MS = 3_000` 后升级为进程树强杀（Windows `taskkill /pid <pid> /t /f`，POSIX 进程组 `SIGKILL`）。宿主代跑工具期间空闲计时暂停，工具返回后整份重计（`src/agy/process.ts`、`src/agy/idle-gate.ts`）。
2. **历史指纹防错乱（resume 模式）**：每轮记录 DSH 历史前缀指纹，失配时三态裁决——历史被编辑 ⇒ 丢弃绑定、用完整历史重建；DSH 上下文压缩（消息数严格变小且旧尾摘要在新历史中唯一连续命中）⇒ 保留绑定、继续增量；宿主原地裁剪 tool 结果文本（消息数不降、裁剪投影哈希不变且 tool 结果文本长度严格变小）⇒ 保留绑定、继续增量；其余形态一律丢弃绑定（`src/provider/agy.ts`）。
3. **按成本投影工具，缺什么先搜**：默认只向模型暴露基础执行/文件/检索动作与 `dsh_discover_tools`，其余宿主工具按关键词检索后按需挂载到当前会话（`src/mcp/tool-projection.ts`、`src/mcp/bridge.ts`）。工具表本就不完整属设计：描述与 `unknown tool` 错误文本都明确要求先搜一次，搜过为空才可以说宿主没有。新建 `dsh-owned` 会话第一轮 `session/prompt` 顶部附 `DSH TOOL NOTICE`，明确项目文件与命令只用 `mcp_dsh_*`；后续轮只发增量提示，不重复。
4. **桥接健壮性**：MCP 启动预加载超时后自动重挂工具桥；工具桥没挂上时本轮硬失败并可重试，不降级成无工具 prompt（`src/acp/session.ts`、`src/mcp/bridge.ts`、`src/provider/agy.ts`）。
5. **`EMPTY_RESPONSE` 同轮重试 + 会话级一次性兜底**：无正文的轮次（无文本且无工具调用，或工具确认被 ACP 应答器 deny 导致整轮中断）先在同一请求内自动重试一次，并在重试提示词末尾附一次性引导（要求改用 `mcp_dsh_*`，内置 `read_file`/`run_command` 被拒）；仍为空才抛 `EMPTY_RESPONSE` 并标记该会话（5 分钟 TTL，上限 64 个会话），同会话下一次请求再带一次引导，不改稳定前缀以保住缓存命中（`src/provider/agy.ts`）。
6. **图片按需暂存（`imageInput: 'experimental'`）**：只有当前回合新发的图片才暂存到名字带 `dsh-agy-image-` 的临时目录，经会话 `additionalDirectories` 声明，默认 Agent 用内置 `view_file` 读取，应答器只放行该目录内的读；早先回合的图片物料化进 `<DSH_HOME>/agy-cli/image-cache`（默认保留 14 天），在历史里替换为 `[IMAGE_ATTACHMENT … earlier_turn=cached|unavailable]` 纯文本占位；超出本轮 place 预算的图转存缓存，不整轮硬失败（`src/provider/image-bridge.ts`）。
7. **上下文与输出预算**：历史工具结果超过 `toolResultFoldThresholdBytes`（默认 2048 字节）折成首尾摘要；`promptCloak` 对易误触发的短语温和脱敏；单次工具返回折叠在 8800 字节内并清洗 ANSI 与 `\r` 进度噪音，避开上游 10KB 落盘临时文件；ACP 正文流过增量清洗器，剥掉模型正文里漏出的 14 种 harness 内部标签及 `context canceled` / `The request was cancelled by the client.` 取消噪声，跨 delta 切开的标签与短语可跨片恢复，普通 `a < b`、`<div>` 逐字保留（`src/provider/prompt-budget.ts`、`src/provider/prompt-cloak.ts`、`src/mcp/output-filter.ts`、`src/provider/transform/sanitizer.ts`）。
8. **批处理工具与事务写盘**：`apply_edits` 在内存中先做全量匹配预检（All-or-Nothing），全部命中才统一落盘；`read_slices` 支持按行区间批量切片与顶层符号大纲。写盘目标（含软链接解析后的真实路径）必须落在会话工作区内，越界整体拒绝且 0 文件修改；取不到会话工作区时 fail-closed；显式 `DSH_AGY_ALLOW_OUTSIDE_CWD=1` 才关闭该边界（`src/mcp/batch-tools.ts`、`src/mcp/bridge.ts`）。
9. **模型发现与窗口自动取值**：`agy models` 运行时动态发现，无隐藏名单，发现即显示；`/status` 先读缓存不阻塞，启动时后台预热；等待上限由 `modelDiscoveryTimeoutMs`（默认 10000 ms，范围 100–30000）控制；推理强度集合按模型动态发现。`contextWindow` 自动取自 AGY 模型目录（按 base id 读 `maxTokens`，同一模型各 effort 档取最大并校验一致，10 分钟 TTL），目录没列出的 id 不猜（`src/agy/models.ts`、`src/agy/model-windows.ts`）。
10. **额度面板与本地查额**：面板直接看剩余额度，认「剩余次数」型额度桶（AGY 1.5.29 起部分桶只给 `remaining_amount`，`remainingAmount`／`remaining_amount` 两种写法都认，只有次数时显示「剩余 N」，不编成 0%）；打开详情页即同步并显示同步状态；取额度按 `HTTPS_PROXY`／`https_proxy` → Windows WinINET 系统代理解析，失败拆成 `unauthorized`／`forbidden`／`timeout`／`proxy-connect`／`dns`／`proxy-unreachable`／`upstream`／`network` 分类报因。本地终端可用 `npm run quota` 免浏览器查额（见下）（`src/quota/summary.ts`、`src/web/router.ts`、`src/web/quota-proxy.ts`、`src/web/quota-failure.ts`）。
11. **凭据自动续期**：`tokenKeepaliveMs`（默认 60 秒）检查 Windows 凭据管理器里 `gemini:antigravity` 的寿命，剩余寿命 ≤ `tokenKeepaliveLeadMs`（默认 60 秒）才启动一次 `agy -p . --model <id> --effort low --disable-slash-commands` 触发轮换，不消耗模型额度；同一 `expiry` 只尝试一次；结果分 `completed`／`not-rotated`／`rejected`／`failed` 进状态接口与面板，失败原因可见（`src/agy/keepalive.ts`）。
12. **遥测切断与零 MCP 探针**：每个 ACP 子进程由 `src/agy/child-env.ts` 单点注入禁用自动更新与 4 个遥测禁用变量（`DO_NOT_TRACK=1`、`ANTIGRAVITY_DISABLE_TELEMETRY=1`、`GOOGLE_CLOUD_DISABLE_TELEMETRY=1`、`DISABLE_TELEMETRY=1`），阻断断网时 Clearcut 每 5 秒无退避重试风暴；模型发现等探针子进程用隔离 home 起，不拉起用户全部 MCP 与 hooks（`src/agy/probe-home.ts`）。
13. **技能透传**：启用时幂等把 `~/.agents/skills` 写进 `~/.gemini/config/skills.json`，保留用户原有 `entries`/`inherits`；项目级 `.agents/skills` 靠会话 `cwd` 原生发现，不写白名单；ACP argv 固定 `agy acp --stdio`，不再有 `--disable-slash-commands` 之类预设开关（`src/agy/skills-config.ts`）。
14. **用量只取 `session/prompt` 结果**：ACP 没有分次用量，`usage_update` 携带的只是上下文占用（`{used,size}`），不进计费口径；计费读数来自 `session/prompt` 结果的 usage，没有就不发 usage 事件（缺失＝未知，不发 0）；同一份原始累计另写 `cumulativeUsage` 遥测。该结果是否为本轮增量而非会话累计尚未用两轮真实读数确认，未确认前不据此推断单轮成本（`src/provider/agy.ts`、`src/agy/log.ts`）。
15. **插件详情页改配置**：插件注册宿主 configForms 的 `plugins.bundle.config`（key `dsh-agy-cli`）与 `plugins.row.config` 槽位，表单经 `settings/describe`／`settings/mutate` 回写 profile 的 `cordis.patch.yml` 并即时生效；只投影标了 `.volatile()` 的字段，控件用宿主原语（`client/bundle-config.ts`、`src/provider/config.ts`）。

---

## 安装与宿主挂载

### 前置要求

- **操作系统**：Windows（已在 Windows 10 实测；本版验证环境为 Windows 10 专业版 10.0.19045）。依赖 Windows Credential Manager、`taskkill /T` 与随包的无窗口启动器 `bin/win32-x64/agy-launcher.exe`（透传句柄启动官方 `agy.exe`，不改写目标程序）。
- **Node.js**：`>= 20`，带 npm。
- **DSH 宿主**：`^0.3.0-rc.2`（`engines.dsh`，即 ≥0.3.0-rc.2 且 <0.4.0-0）；peer 依赖同为 `^0.3.0-rc.2`。
- **官方客户端**：本机已安装并登录 Google Antigravity CLI。插件按 `PINNED_AGY_VERSION = 1.5.28` 核对构建，用 `npm run agy:pin` 可自查（一致 exit 0／漂移 exit 1／读不到 exit 2）。

### 运行前置：`DSH_HOME`

`DSH_HOME` 指向 DSH 数据根，插件的运行态（`dsh-owned` 会话 cwd、历史图片缓存、会话映射、运行态配置覆写）一律落在 `<DSH_HOME>/agy-cli/` 下。它是**运行前置**：缺失或为空白时插件不猜 `~/.dsh`，写运行态的路径当场失败并给出修复指引。

在 DSH 宿主里运行不需要手工设置——宿主会把 `DSH_HOME` 注入插件进程。宿主外单独跑（`npm test`、脚本、编辑器终端）必须自己给，否则报：

```text
DshHomeUnresolvedError [DSH_HOME_UNRESOLVED]: DSH_HOME is not set (or is blank):
agy-cli cannot resolve its data root. Set it for this command
(DSH_HOME=<data root> <command>) or permanently (setx DSH_HOME <data root>),
then re-run. Diagnose with: npx dsh-agy-cli doctor
```

两种设置方式：

- 单条命令临时设置：`DSH_HOME=<你的 DSH 数据目录> npm test`（POSIX shell 可用 `DSH_HOME=$(mktemp -d)`）
- Windows 用户级持久设置：`setx DSH_HOME <你的 DSH 数据目录>`，新开终端生效

缺 `DSH_HOME` 时 `npx dsh-agy-cli doctor` 报 `DSH_HOME_UNRESOLVED` 并给出建议，不 spawn `dsh --dump-config`、也不读 sessions registry；读路径（如面板读 overrides）只降级为空，不会因此把界面打成 500。

### 方式一：标准 DSH Profile 安装（推荐普通用户）

必须安装到 DSH Profile 依赖目录，不要只在普通目录执行 `npm install`：

```powershell
npx @deepseek-ai/dsh plugin --profile desktop add dsh-agy-cli
```

（若使用 Web profile，将 `desktop` 替换为 `web`。）

### 方式二：Junction / 本地源码链接部署（本地开发调试推荐）

本地源码开发仓可通过本地路径链接（DSH / pnpm 会在目标 profile 的 `node_modules\dsh-agy-cli` 创建指向源码目录的 Windows **Junction**），改动代码并构建后重启宿主即可生效，无需反复打包安装：

```powershell
# 1. 在源码仓构建产物（生成 lib/ 与 dist/）
npm run build

# 2. 挂载本地源码仓到 DSH profile（自动写入 link: 依赖并建立 Junction）
npx @deepseek-ai/dsh plugin --profile desktop add link:<你的工作区>\dsh-agy-cli
```

或者手动确认 / 建立目录 Junction（以 `desktop` profile 为例）：

```powershell
# 查看是否已建立 Junction 指向本地开发仓
Get-Item "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-agy-cli" | Select-Object LinkType, Target
# 实际数据目录若位于 <DSH_HOME>\profiles\desktop\node_modules\dsh-agy-cli，
# 也可使用 cmd /c mklink /J <profile>\node_modules\dsh-agy-cli <你的工作区>\dsh-agy-cli
```

### 安装 Bundled Agent 预设（可选）

`dsh-owned` 默认走 AGY 默认 Agent + ACP 权限应答器，带图轮也一样，不需要 `mcp-executor` 或 `image-view` 模板；随包的 `agents/*.md` 模板保留作显式 `agent`／回退用途，安装是可选动作。仅安装插件不会自动把内置 Agent 模板写入 AGY 目录，显式指定 `agent` 时才需要执行一次模板安装，否则 AGY 会报未知 Agent：

```powershell
npx dsh-agy-cli agents list
npx dsh-agy-cli agents install mcp-executor --apply
npx dsh-agy-cli agents install image-view --apply
```

默认写入 `~/.gemini/config/agents`（可通过 `--dir` 指定目录，加 `--backup` 可先备份同名旧模板）。

### 诊断自检（零额度消耗）

```powershell
npx dsh-agy-cli doctor --profile desktop
```

检查安装状态、Bundle 声明、Agent 预设、配置解析与凭据有效期，并列出最近 20 条 ACP 权限 deny 记录；全程不发送模型请求。会话回查排障可用 `npx dsh-agy-cli doctor --session-lookup <id>`（只读，打印请求侧与 registry 键的指纹比对，不打印明文 id）。

---

## `npm run quota` 用法

在本地终端直接探测运行中的 AGY Language Server 端口与模型配额，无需打开浏览器网页登录：

```powershell
cd <你的工作区>\dsh-agy-cli
npm run quota
```

**工作原理**：
1. 扫描 `~/.gemini/antigravity-cli/log/` 下最新的 `cli-*.log`（最多 3 份），提取 `Language server listening on random port at <port> for HTTP` 监听端口（可通过环境变量 `AGY_QUOTA_LOG_DIR` 覆盖日志目录）。
2. 在 Windows 上通过 `Win32_Process` 查询 `language_server` 进程命令行中的 `csrf_token`。
3. 以 ConnectRPC 协议携带 `X-Codeium-Csrf-Token` 请求本地 `127.0.0.1:<port>` 的 `GetUserStatus` 与 `RetrieveUserQuotaSummary`，格式化打印各模型剩余配额百分比或剩余次数与重置倒计时。
4. **出口代理**：配额 RPC 要经 HTTPS CONNECT 隧道出网，解析顺序为 `HTTPS_PROXY`／`https_proxy` 环境变量 → Windows WinINET 系统代理（读注册表 `ProxyEnable`／`ProxyServer`，30 秒缓存，`DSH_AGY_SYSTEM_PROXY_DISABLE=1` 可关、`DSH_AGY_SYSTEM_PROXY_RAW` 可注入测试值）。
5. **失败分类**：`unauthorized`（凭据失效，重新登录 `agy`）／`forbidden`（账号或区域受限）／`timeout`（网络慢或代理挂起）／`proxy-connect`（代理 CONNECT 被拒）／`dns`（解析不了上游域名）／`proxy-unreachable`（代理端口不可达）／`upstream`（上游 5xx）／`network`（一般网络异常），状态接口按类返回原因。

> **验证边界说明**：`src/quota/` 解析层（日志端口提取、token 提取、ConnectRPC 分段响应解析与报表渲染）由单元测试 fixture 覆盖；真实端口连通场景需本机存在活跃的 `agy` / `language_server` 进程，未在无活跃进程的 CI 环境下端到端跑通。若探测报错找不到端口或 `csrf_token`，请先确认本机 `agy` 处于启动并已登录状态。

---

## 核心配置项表

以下配置字段与默认值对应 `src/provider/config.ts` 与 `cordis.patch.yml`（Bundle 默认启用 `enabled: true`、`toolPolicy: 'dsh-owned'`、`imageInput: 'experimental'`、`sessionMode: 'full'`；库的 `Config({})` 默认仍为 `enabled: false`、`toolPolicy: 'reject'`）：

| 配置项 | 类型 / 可选值 | 默认值（Bundle） | 说明 |
|---|---|---|---|
| `enabled` | `boolean` | `true`（库默认 `false`） | 是否启用 AGY Provider。 |
| `model` | `string` | `'gemini-3.1-pro'` | 默认基础模型 ID（不带 `-low`/`-medium`/`-high`/`-xhigh`/`-max` 等强度后缀；可选强度由 AGY 目录决定）。 |
| `modelDiscovery` | `'auto' \| 'off'` | `'auto'` | 是否通过 `agy models` 自动发现可用模型；`off` 仅用静态配置。 |
| `modelDiscoveryTtlMs` | `number`（1000 ~ 3600000） | `300000`（5 分钟） | 模型发现结果内存缓存有效期（毫秒）。 |
| `modelDiscoveryTimeoutMs` | `number`（100 ~ 30000） | `10000`（10 秒） | 单次 `agy models` 发现超时上限；刷新额度时以 `{ force: true }` 直接受此项约束。 |
| `toolPolicy` | `'reject' \| 'agy-owned' \| 'dsh-owned'` | `'dsh-owned'` | 工具归属策略。`dsh-owned` 由 DSH 执行工具：走 AGY 默认 Agent + ACP 权限应答器（`src/acp/permission.ts` 单点裁决，不挂 `dsh-agy-mcp-executor` 预设，模板保留作回退/实验用途）。 |
| `mcpBridge` | `boolean` | `true` | 是否经由本地 MCP Server 向 AGY 暴露 DSH 工具（推荐开启）。 |
| `mcpAdaptiveBaseOnly` | `boolean` | `true` | 是否开启首轮仅下发基础工具 + `dsh_discover_tools` 按需挂载。 |
| `mcpToolAllowlist` | `string[]` | `[]` | 投影到 MCP 的工具白名单；空数组暴露全部 DSH 工具。 |
| `toolResultFoldThresholdBytes` | `number`（256 ~ 1048576） | `2048` | 历史工具输出超过此字节数时触发首尾折叠摘要。 |
| `promptCloak` | `boolean` | `true` | 下发前对易命中上游误拦截的短语与标识进行温和脱敏。 |
| `imageInput` | `'off' \| 'experimental'` | `'experimental'` | 图片输入模式。`experimental` 仅在当前回合真带图时暂存图片，由默认 Agent 以 `view_file` 读取（应答器只放行会话 `additionalDirectories` 内暂存图的读）。 |
| `sessionMode` | `'resume' \| 'full'` | `'full'` | 会话模式：`full` 每轮发送完整上下文；`resume` 复用 AGY 会话并校验历史指纹。 |
| `timeoutMs` | `number`（0 ~ 3600000） | 不设（省略或 `0`） | 可选墙钟上限；仅显式正数时按阶梯终止，省略或取 `0` 表示不设上限。 |
| `idleTimeoutMs` | `number`（0 ~ 3600000） | `1800000`（30 分钟） | 无输出静默预算，每收到一行输出重新计时；取 `0` 关闭；不要求小于 `timeoutMs`。 |
| `tokenKeepaliveMs` | `number`（0 ~ 3600000） | `60000`（1 分钟） | 检查 Credential Manager 凭据寿命的周期；`0` 为禁用。 |
| `transport` | `'one-shot' \| 'persistent'` | `'one-shot'` | 旧传输的遗留字段，仅为既有 profile 兼容保留；现役传输固定为 ACP，该值不再切换实现。 |
| `stdinMode` | `'hold' \| 'close'` | `'hold'` | 旧传输的遗留字段，仅为既有 profile 兼容保留；ACP 传输下不再生效（stdin 由 ACP 客户端随会话生命周期管理）。 |

---

## 失败边界与明确不做的事

### 失败边界

- **权限**：`dsh-owned` 会话里 AGY 内置工具（shell、浏览器、subagent 等）一律 deny；`read_file` / `view_file` 只允许 AGY MCP schema 缓存目录与本轮 `additionalDirectories`（暂存图目录）。项目文件与命令只走 `mcp_dsh_*`，由 DSH 按当前会话的 sandbox / approval 规矩执行。内置工具被拒可能让一轮没有正文，按 `EMPTY_RESPONSE` 同轮重试一次，仍空则报错并给会话留标记。
- **超时**：默认不设墙钟，只认空闲（30 分钟无输出）；宿主代跑工具期间不计空闲。要硬上限请显式配 `timeoutMs`。
- **额度与凭据**：额度读取失败按八类报因；凭据过期且自动续期失败时面板显示「自动续期失败」与原因，需手动重新登录 `agy`。
- **用量**：`session/prompt` 结果没有 usage 就不上报（未知，不报 0）；是否为单轮增量尚未经两轮真实读数确认，不据此推断单轮成本。
- **会话回查**：带工具清单的 `dsh-owned` 请求先回查 live DSH 会话；`DSH_SESSION_UNKNOWN`（未命中）或 `DSH_SESSION_INVALID`（多候选歧义）整轮失败，AGY 进程不会启动。
- **桥接**：需要工具桥的轮次在桥不可用时硬失败（可重试），不降级为无工具 prompt；MCP 预加载超时会自动重挂一次。
- **环境**：缺 `DSH_HOME` 时写运行态路径当场失败（`DSH_HOME_UNRESOLVED`），不猜 `~/.dsh`。
- **兼容字段**：`transport` 与 `stdinMode` 为旧传输遗留，仅为既有 profile 兼容保留；`workspaceRoot` 在 `dsh-owned` 下已废弃，工作区一律取 DSH 会话的 `cwd`。

### 明确不做

- 不做多账号号池、轮换、代持或转手账号。
- 不逆向网页 API、不爬 Cookie、不模拟协议、不反代、不改官方二进制。
- 不支持 macOS / Linux 运行（仅 Windows）。
- 不做无审批的自动放行：不传 `--dangerously-skip-permissions`，不自动批准 DSH 工具，不绕过用户所在环境的审批与沙箱。
- 不把 `agy-owned` 当作工具桥接：它只让 AGY 自己跑内部工具，不产生 DSH tool-call。
- 不保证 AGY 上游行为稳定：`PINNED_AGY_VERSION = 1.5.28` 是本仓核对过的构建，官方更新后需重新核对。

---

## 故障排查

### 1. 模型发现超时怎么办？

- **机制说明**：插件已删除旧版 4 秒硬截断，`/status` 接口改为 `peekCatalog()` 优先读取内存缓存（0 等待），并在插件启动时后台异步预热；若冷启动时 `agy models` 拉起较慢，唯一等待上限取决于 `modelDiscoveryTimeoutMs`（默认 10,000 ms，上限 30,000 ms）。
- **排查做法**：
  1. 在终端手动执行 `agy models` 确认官方向导是否能正常秒回，若报错请先检查本机代理或登录状态；Windows 下插件会自动读取系统代理；若设置了 `HTTPS_PROXY` 则以它为准。
  2. 若本机磁盘/进程冷启动固定偏慢，在配置中将 `modelDiscoveryTimeoutMs` 调大（如 `20000` 或 `30000`）；
  3. 打开详情页额度面板或点击「刷新 / 同步」，该操作会传 `force: true` 跳过 5 分钟缓存和失败冷却重新发现；
  4. 若长期无需动态列表，可将 `modelDiscovery` 设为 `'off'` 并通过 `model` / `models` 固定目录。

### 2. `EMPTY_RESPONSE` 是什么意思？

- **成因**：当模型试图调用一个被 ACP 权限应答器 deny 的 AGY 内置工具时（`session/request_permission` 返回 reject），本轮既没有生成正文也没有通过有效工具推进，插件将其捕获并抛出 `EMPTY_RESPONSE`。
- **现行兜底**：触发 `EMPTY_RESPONSE` 时先在同一请求内自动重试一次并附一次性引导（明确要求使用 `mcp_dsh_*` 工具；内置 `read_file`/`run_command` 被权限应答器拒绝）；仍为空才记录该会话（5 分钟 TTL），同会话下一次请求再附着一次引导语，同时不破坏前缀缓存，避免连续空转。若高频出现，请确认 `toolPolicy` 为 `'dsh-owned'`（默认 AGY Agent + ACP 权限应答器已把内置工具挡在 deny；`dsh-agy-mcp-executor` 预设模板保留作回退用途）。

### 3. 为什么 `agy` 看不到 DSH 的技能目录？

请按两条技能发现路径逐项核对：
1. **全局技能目录（`~/.agents/skills`）**：插件启用时会自动调用 `ensureAgyGlobalSkills()` 向 `~/.gemini/config/skills.json` 幂等写入 `{"path": "~/.agents/skills"}`（不覆盖原有条目）。若该文件此前被手动改坏（不是合法 JSON 对象或缺少 `entries` 数组），插件不会强行覆盖，而是在 DSH 日志打印 `could not ensure AGY global skills config` 警告；修复或删去损坏文件后重启宿主即可自动重建。
2. **项目级技能目录（`<workspace>/.agents/skills`）**：AGY 原生要求以当前工作区为 `cwd` 发现项目技能。ACP 子进程 argv 固定为 `agy acp --stdio`，不再有 `--disable-slash-commands` 这类开关；`dsh-owned` 会话的 `cwd` 是 `<DSH_HOME>/agy-cli/session-cwd`，项目级技能不靠 AGY 在会话 cwd 发现，工作区技能由 DSH 宿主端挂载提示词与工具接管。

### 4. `history` 图占位符是什么？

- **机制说明**：在 `imageInput: 'experimental'` 下，只有**当前这一轮新发的消息**带有的图片才会被临时落盘，由默认 Agent 用 `view_file` 读取（应答器只放行会话 `additionalDirectories` 内暂存目录的 `read_file`/`view_file`）。早先历史回合发过的图片不会每轮重复拷贝，也不会再把纯文本续聊轮次锁死在图片检查模式里。
- **占位符格式**：历史图片会被物料化进稳定缓存目录 `<DSH_HOME>/agy-cli/image-cache`（默认保留 14 天），并在历史消息上下文中替换为纯文本占位符：
  - 缓存可用时：`[IMAGE_ATTACHMENT file=<绝对路径> media_type=<类型> width=<宽> height=<高> earlier_turn=cached]` —— 后续模型确实需要回看早先某张图时，仍可按需读取该路径；
  - 当某张早期附件已失效、被删或格式不受支持时：`[IMAGE_ATTACHMENT media_type=<类型> width=<宽> height=<高> earlier_turn=unavailable]` —— 仅标记该图不可用，不会拖垮后续整段对话的正常推进。

---

## 开发与自测

```powershell
npm ci --ignore-scripts
npm run typecheck
npm test        # 完整 tsc 构建后执行全量测试
npm run verify  # 依次执行 typecheck + test + npm pack --dry-run
npm run agy:pin # 校验本机 agy 版本：一致 exit 0 / 漂移 exit 1 / 读不到 exit 2
```

---

## 附录：基线支持与兼容性矩阵

| 项目 | 现行状态 |
|---|---|
| 传输 | 仅 ACP：`agy acp --stdio`，一轮一个子进程，会话内 `session/resume` 续接（`src/acp/`）；旧 print / stream-json / persistent 已退役 |
| 模型发现 | 运行时由 `agy models` 动态发现（`src/agy/models.ts`），无隐藏屏蔽名单，发现即显示 |
| 推理强度 | 强度集合由 `agy models` 动态发现，ACP 下经 `session/set_config_option` 下发；模型没有强度集时不设（`src/provider/agy.ts`） |
| 运行平台 | 仅 Windows：依赖 Windows Credential Manager、`taskkill /T` 及无窗口启动器 |
| 宿主版本 | DSH `^0.3.0-rc.2`（Node `>= 20`）；AGY 核对基线 1.5.28（`PINNED_AGY_VERSION`） |
| 账号凭据 | 复用本机已登录官方 AGY CLI 账号配额，无需额外 API Key |
| 开源协议 | MIT（保留原作者版权声明与完整 Git 提交历史） |

## 延伸阅读

- [docs/dsh-provider-contract.md](docs/dsh-provider-contract.md)：Provider 与 DSH 宿主之间的契约细节。
- [docs/tool-capability-matrix.md](docs/tool-capability-matrix.md)：工具能力矩阵；前半的 0.6/0.7 决策属历史留痕，现行 ACP 边界见该文顶部与本文。
- [docs/installation.md](docs/installation.md)：0.10 时期的安装与排障记录，部分字段（`transport`、`agent: deepseek-proxy`、`--disable-slash-commands`、DSH 0.2 基线）已被 0.20.0 取代，安装与配置以本文为准。
