# dsh-agy-cli

[![npm](https://img.shields.io/npm/v/dsh-agy-cli)](https://www.npmjs.com/package/dsh-agy-cli)
[![license](https://img.shields.io/github/license/Gaudi-XIX/dsh-agy-cli)](LICENSE)

在 [DSH](https://github.com/deepseek-ai/deepseek-harness) 里直接用你本机已登录的 Gemini 账号跑模型：每轮请求由官方 Antigravity CLI 的 `agy.exe` 自己发出并签名，不反代、不模拟协议、不改二进制，凭据存在你本机的 Windows 凭据管理器；工具执行、权限审批和工作区沙箱仍归 DSH，每一步可见可拦；额度在面板里直接看，常用项在插件详情页里改；无输出默认 30 分钟自动收尾。走原来的套餐，不用另配 API Key。

> **先看你符不符合**：本机装好并登录官方 `agy` 就能用，已在 Windows 11 实测。没有 Antigravity 账号、想多账号轮换的，这插件不做。
>
> **账号侧和你直接用官方客户端一样**：只走官方 CLI 自己的本地通道，插件不解析网页流量；显式配置墙钟时按墙钟阶梯终止，不卡死、不留孤儿进程。

**这个插件的核心职责：**

1. **生成流量由官方二进制自己签名** —— 每一轮模型请求都通过官方 `agy.exe` 发出，插件不代签名、不替换生成链路，模型侧风控面与官方客户端一致。
2. **消耗 Antigravity 账号官方额度** —— 请求走本机已登录账号套餐，与官方客户端同池同规则，无需额外配置 API Key。
3. **AGY 只做模型推理，DSH 接管 Harness** —— 工具执行、权限审批、工作区沙箱与上下文预算由 DSH 负责，通过公开预设参数剥离 AGY 自带 agent 循环。

> **更多机制细节往下看**：四维框架逐条讲清立项痛点、路线取舍与源码依据；后面还有安装步骤、配置项表和故障排查，给要动手或要排障的人。只看上面两段就够判断要不要装。

---

## 产品定位：四维框架

### 维度一 · 立项痛点与触动

三类实际工程痛点促成这个插件：
- **账号风控暴露**：反代服务与协议模拟会改变请求指纹和通道形态，代价最终落在使用者账号上。
- **黑盒套壳失控**：模型生成与内部工具调用不透明，卡死、空回或权限拒批时只能靠猜。
- **长任务失稳与短轮次空耗**：历史日志和工具大返回迅速撑爆上下文；单次工具频繁往返加上断网遥测重试风暴、子进程假死挂起，大幅拉长端到端耗时。

### 维度二 · 路线与战略放弃

坚持**本机官方 CLI 原生直通**：每轮生成均由官方 `agy.exe` 发出并签名，插件只负责协议桥接与宿主托管（`src/acp/`、`src/provider/agy.ts`）。路线成立必须先承认代价，插件主动放弃以下五项：

- 放弃**云端免配与一键开箱** → 换取凭据永驻本机 Windows Credential Manager，通道特征与官方客户端对齐。
- 放弃**逆向网页 API 或 Cookie 爬虫** → 换取不引入非官方协议逆向风险。
- 放弃**篡改官方二进制或内存补丁** → 换取官方数字签名完整无损，不破坏客户端自身校验。
- 放弃**多账号号池与轮换调度** → 换取单账号原生合规，不存在单机多号并发关联风险。
- 放弃**外挂黑盒全自动循环** → 换取 DSH 宿主级透明调度，每一步工具调用可审计、可拦截。

### 维度三 · 独有壁垒（人无我有）

在本地官方 CLI 直通路线下，以下八条机制边界均可对照源码逐条验证：

| # | 机制边界 | 盘上实现依据 |
|---|---|---|
| 1 | 非网页逆向 | 通信走 AGY 自己发布的 ACP（`agy acp --stdio`，JSON-RPC over stdio，`src/acp/`），不解析网页流量。 |
| 2 | 零二进制篡改 | 仅直接 `spawn` 官方 `agy.exe`（Windows 下经无黑框启动器 `bin/win32-x64/agy-launcher.exe` 透传句柄，不改写目标程序）。 |
| 3 | 单账号原生合规 | 仅使用本机当前登录账号，不建号池、不做轮换，单一进程同一时刻只执行一个活跃 turn。 |
| 4 | 公开参数合规接管 | `dsh-owned` 走默认 Agent，内置工具由 ACP 权限应答器（`src/acp/permission.ts`）逐次裁决：只放行 DSH MCP 工具与本轮暂存图的 `read_file`，其余一律 deny；`agents/dsh-agy-mcp-executor.md` 模板（`excludeDefaultComponents: true`）保留作回退用途，不依赖私有逆向参数。 |
| 5 | 凭据本地沙箱驻留 | 仅在检查/续期与面板查额时从 Windows Credential Manager 读取 `gemini:antigravity`（`src/agy/keepalive.ts`），不外传、不写入提示词或日志。 |
| 6 | 全链路遥测切断 | 每个 ACP 子进程启动时统一注入 4 个禁用环境变量，阻断断网状态下的 Clearcut 每 5 秒无退避重试风暴（`src/agy/child-env.ts`）。 |
| 7 | 超时阶梯终止（墙钟可选） | 墙钟 `timeoutMs` 默认不挂、仅显式配置正数时生效：先发 stdin EOF 与取消信号并给 3s 优雅退出宽限，未退出则 `taskkill /t /f` 进程树强杀；没有墙钟时由空闲预算兜底（默认 30 分钟无输出），避免孤儿进程占住端口或文件锁（`src/agy/process.ts`）。 |
| 8 | 历史指纹防错乱 | `resume` 模式每轮记录 DSH 历史前缀指纹，指纹失配时按三态裁决：历史被编辑 ⇒ 丢弃绑定、用完整历史重建；DSH 上下文压缩（消息数严格变小且旧尾摘要在新历史中唯一连续命中）⇒ 保留绑定、继续走增量；宿主在原地裁剪 tool 结果文本（消息数不降、裁剪投影哈希不变且 tool 结果文本长度严格变小）⇒ 保留绑定、继续走增量；其余形态一律丢弃绑定（`src/provider/agy.ts`）。 |

### 维度四 · 深度加固（人有我优）

- **首轮只下发最小必要工具（动态按需投影）**：默认仅向模型暴露基础终端、文件读写工具及轻量发现入口 `dsh_discover_tools`，将全量 Schema 的上万 Token 占用压缩至极小集合；当任务需要额外能力时，模型自行按关键词检索并挂载对应工具到当前会话（`src/mcp/tool-projection.ts`、`src/mcp/bridge.ts`）。
- **复合批处理工具与事务写盘**：`apply_edits` 在内存中先做全量匹配预检（All-or-Nothing），全部命中才统一落盘，任意一处失败则 0 文件修改，彻底杜绝半成品脏工作区；`read_slices` 支持按行区间批量切片与顶层符号大纲提取，压降大文件读取轮次与上下文开销（`src/mcp/batch-tools.ts`）。写盘目标另受会话工作区边界约束：目标路径（含软链接解析后的真实路径）必须落在会话工作区内，越界即整体拒绝且 0 文件修改；显式设置 `DSH_AGY_ALLOW_OUTSIDE_CWD=1` 可关闭该边界。
- **8.8KB 输出安全折叠与 ANSI 清洗**：主动将单次工具返回折叠在 8800 字节内（保留首尾关键内容），避开上游 CLI 超过 10KB 强制落盘临时文件并迫使模型二次读取的额外开销；同步清洗 ANSI 颜色控制符与 `\r` 进度条刷新噪音（`src/mcp/output-filter.ts`）。
- **历史长输出自适应折叠与脱敏清洗**：超过 `toolResultFoldThresholdBytes`（默认 2048 字节）的历史工具结果折成首尾摘要；`promptCloak` 对敏感模式做温和脱敏以提升长程稳定性（`src/provider/prompt-budget.ts`、`src/provider/prompt-cloak.ts`）。
- **流式防回滚状态机**：默认 `stdinMode: 'hold'` 保持管道直到收到终止 `result` 帧，避免过早 EOF 触发官方 `store manager` 取消已输出的生成内容。
- **正文流 harness 标签与取消噪声清洗**：新增增量清洗器（`src/provider/transform/sanitizer.ts`）插在解析与输出之间，逐 delta 剥掉模型正文里漏出的 harness 内部标签（`<system_message>`、`<task_notification>`、`<subagents>` 等 14 种）及其正文，以及被拼在一起的 `context canceled` / `The request was cancelled by the client.` 取消噪声；跨 delta 切开的标签名与短语会跨片恢复，普通 `a < b`、`<div>` 等合法文本逐字保留（`tests/sanitizer.test.mjs`）。

---

## 能力清单（0.19.5）

1. **超时终止（墙钟可选 + 空闲兜底 + 树杀优雅终止）**：`src/agy/process.ts` 的墙钟 `timeoutMs` 默认不挂，省略或取 `0` 表示不设上限；空闲预算 `idleTimeoutMs` 默认 `1_800_000`（30 分钟无输出），每收到一行输出即重新计时，取 `0` 关闭；命中后先关闭 stdin 并发送终止信号，等待 `WATCHDOG_GRACEFUL_MS = 3_000`（3 秒）后升级为进程树强杀（Windows `taskkill /pid <pid> /t /f`，POSIX 进程组 `SIGKILL`），根治 `agy` 假死与孤儿进程残留。宿主代跑工具期间空闲计时暂停，工具返回后整份重计。
2. **本地免登录配额统计（`npm run quota`）**：`src/quota/`（`discovery.ts`、`summary.ts`）配合 `scripts/check-quota.mjs` 实现无浏览器查额，自动扫描日志端口与进程 `csrf_token` 并通过本地 ConnectRPC 读取各模型剩余配额与重置倒计时。
3. **批处理工具真接线（`apply_edits` / `read_slices`）**：批处理工具从原先仅在 Schema 投影层可见，已在 `src/mcp/bridge.ts` 接入真实调度执行路径，大模型可直接在单轮完成多文件原子替换或切片读取。本地执行受会话工作区写边界约束：取不到会话工作区时 fail-closed 拒写（不进入批处理入口），越界目标整体拒绝；显式设置 `DSH_AGY_ALLOW_OUTSIDE_CWD=1` 可关闭该边界。
4. **全链路 transport 遥测禁用**：`src/agy/child-env.ts` 在每次 `agy acp --stdio` spawn 时强制注入 `DO_NOT_TRACK=1`、`ANTIGRAVITY_DISABLE_TELEMETRY=1`、`GOOGLE_CLOUD_DISABLE_TELEMETRY=1`、`DISABLE_TELEMETRY=1`，彻底根除断网时 Clearcut 每 5 秒重试风暴，并在启动失败时附着 `spawnStderrDetail`。
5. **工具表按成本裁剪，缺什么先搜**：投影层只投基础执行/文件/检索动作（`isBaseDshTool` 单判据，不认识任何具体产品、不保存工具名清单），`DISCOVER_TOOLS_DESCRIPTOR` 与结构化工具协议正文两处都硬性写明「这张表本就不完整（属设计不是故障）、缺的能力先用 `dsh_discover_tools` 以关键词搜一次、搜过为空才可以说宿主没有」；表外名字的 `unknown tool` 错误文本同样带这条指路。
6. **`EMPTY_RESPONSE` 同轮重试 + 会话级一次性兜底**：无正文的轮次（无文本且无工具调用，或 MCP 桥下工具确认被 ACP 权限应答器 deny 导致整轮中断）先在同一请求内自动重试一次，并在重试提示词末尾追加一次性引导（明确要求用 `mcp_dsh_*` 工具，内置 `read_file`/`run_command` 被拒）；仍为空才抛 `EMPTY_RESPONSE` 并标记会话（5 分钟 TTL，上限 64 个会话），同会话下一次请求再带一次引导，不改动稳定前缀以保住缓存命中。
7. **技能全量透传与原生发现**：`src/agy/skills-config.ts` 在插件启用时幂等更新 `~/.gemini/config/skills.json`，注入 `~/.agents/skills` 全量全局技能目录且完整保留用户原有 `entries` / `inherits`；项目级技能依靠会话 `cwd` 原生发现 `.agents/skills`，不写技能白名单；ACP 子进程 argv 固定为 `agy acp --stdio`，不再有 `--disable-slash-commands` 这类预设开关。
8. **刷新额度联动模型目录**：面板刷新额度（`refresh-quota`）对模型发现传 `{ force: true }` 跳过 5 分钟 TTL 缓存与失败冷却，前端直接消费返回的新 `catalog` / `catalogModels` 字段；旧传输的 `--mode` / `--disable-slash-commands` argv 冲突随传输退役消失，ACP 的模型与强度选项走 `session/set_config_option`。
9. **模型发现期限、隐藏名单移除与图片按需暂存**：移除旧 `DISCOVERY_AWAIT_MS` 4 秒硬期限，等待上限统一由配置项 `modelDiscoveryTimeoutMs`（默认 `10000` ms，范围 `100`~`30000` ms）控制；`/status` 改为 `peekCatalog()` peek-first 优先读缓存不阻塞，插件启动时触发后台预热；彻底移除 `hiddenModels` 手动隐藏名单，发现即显示；带图轮不再换入专用预设，历史图也不会把整轮锁进图片检查模式（见第 10 条）。
10. **`dsh-owned` 默认 Agent + ACP 权限应答器**：ACP argv 固定为 `agy acp --stdio`，不挂自定义 Agent 模板（AGY 自 1.5.17 起对 `--agent` 会话按 4x 配额计费），跑默认 Agent（1x 配额）。工具边界由 ACP `session/request_permission` 的应答器单点裁决（`src/acp/permission.ts`）：只放行 `call_mcp_tool` 且 ServerName 以 `dsh` 开头的 DSH MCP 工具，以及落在 AGY MCP 缓存目录或会话 `additionalDirectories` 内的 `read_file`，其余内置工具一律 deny（fail-closed）。adapter 把 `cwd` 钉到 `<DSH_HOME>/agy-cli/session-cwd`（dsh-owned 轮次会在此生成 `.agents/hooks.json`，其 PreToolUse hook 只做原生读取的带内门控：`read_file`/`view_file` 在允许根外 deny、可证明在允许根内则 `force_ask`，最终放行权仍在 `src/acp/permission.ts`）。带图轮同样跑默认 Agent：模型用内置 `view_file` 打开本轮暂存的图片目录（目录名带 `dsh-agy-image-` 标记，经 `additionalDirectories` 声明），应答器放行这类暂存路径的 `read_file`，因此看图不再触发 4x 配额，也不再需要 `image-view` 模板。
11. **正文流 harness 标签与取消噪声清洗**（`src/provider/transform/sanitizer.ts`）：ACP 流式路径的 text-delta 在输出前过增量清洗器，剥掉模型正文里漏出的 14 种 harness 内部标签与 `context canceled` / `The request was cancelled by the client.` 取消噪声，跨 delta 切分的标签与短语会跨片恢复，合法文本逐字保留。
12. **用量只取 `session/prompt` 结果，`usage_update` 不进计费口径**（`src/provider/agy.ts`、`src/agy/log.ts`）：ACP 没有分次用量，`usage_update` 携带的只是上下文占用（`{used,size}`）；计费读数来自 `session/prompt` 结果里的 usage，没有就不发 usage 事件（缺失＝未知，不发 0）。该结果是否为本轮增量而非会话累计**尚未用两轮真实读数确认**——未确认前按宿主契约如实上报、不据此推断单轮成本；同一份 raw 同时写入 `cumulativeUsage` 遥测。
13. **额度面板走 Windows 系统代理并按原因报错**（`src/web/quota-proxy.ts`、`src/web/quota-failure.ts`）：解析顺序为 `HTTPS_PROXY`／`https_proxy` 环境变量 → WinINET 系统代理（`ProxyEnable`／`ProxyServer`，支持 `host:port` 与 `http=host:port;https=…` 两种写法）；失败拆成 `unauthorized`／`forbidden`／`timeout`／`proxy-connect`／`dns`／`proxy-unreachable`／`upstream`／`network` 八类，状态接口按类返回原因，不再只报一句笼统错误。
14. **MCP 注册根改为 AGY 真实读取的共享配置目录**（`src/mcp/agy-registration.ts`）：`agy mcp list` 只读 `~/.gemini/config/mcp_config.json`、`agy agents` 只扫 `~/.gemini/config/agents`，注册根默认改为该真实路径，agent 模板目录由 `agyConfigRoot()` 派生；`settings.json` 回落到 `agySettingsRoot()`（`~/.gemini/antigravity-cli/settings.json`），不再写进 MCP 配置目录旁边，换机器不再依赖符号链接。
15. **插件详情页直接改配置**（`client/bundle-config.ts`、`src/provider/config.ts`）：宿主渲染包描述，插件用宿主 configForms 服务注册 `plugins.bundle.config`（key `dsh-agy-cli`）与 `plugins.row.config` 两个槽位，表单经 `settings/describe`／`settings/mutate` 回写 profile 的 `cordis.patch.yml` 并即时生效；只投影标了 `.volatile()` 的字段，控件用宿主原语，深色主题下不会出现白底白字。
16. **额度面板认「剩余次数」型额度桶**（`src/quota/summary.ts`、`src/web/router.ts`）：AGY 1.5.29 起部分桶只给 `remaining_amount`（整数次数）不给百分比，旧解析会让整行静默消失。现在 `remainingAmount`／`remaining_amount` 两种写法都认，没有百分比时显示「剩余 N」，不编成 0%。
17. **首轮工具指引先于内置工具**（`src/provider/agy.ts`）：`dsh-owned` + MCP 桥的新会话在第一轮 `session/prompt` 顶部带一段 `DSH TOOL NOTICE`，明确项目文件与命令只用 `mcp_dsh_*`（如 `mcp_dsh_read_slices`、`mcp_dsh_pwsh`），减少模型先试内置 `read_file` 被权限应答器拒绝、白耗一轮的情况；后续轮次只发增量提示，不重复这段指引。

---

## 安装与宿主挂载

### 前置要求

- **操作系统**：Windows（实测 Windows 11）。
- **Node.js**：`>= 20`。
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

- 单条命令临时设置：`DSH_HOME=F:\AgentData\dsh\data npm test`（POSIX shell 可用 `DSH_HOME=$(mktemp -d)`）
- Windows 用户级持久设置：`setx DSH_HOME F:\AgentData\dsh\data`，新开终端生效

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
npx @deepseek-ai/dsh plugin --profile desktop add link:F:/defws/dsh-agy-cli
```

或者手动确认 / 建立目录 Junction（以 `desktop` profile 为例）：

```powershell
# 查看是否已建立 Junction 指向本地开发仓
Get-Item "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-agy-cli" | Select-Object LinkType, Target
# 实际数据目录若位于 F:\AgentData\dsh\data\profiles\desktop\node_modules\dsh-agy-cli，
# 也可使用 cmd /c mklink /J <profile>\node_modules\dsh-agy-cli F:\defws\dsh-agy-cli
```

### 安装 Bundled Agent 预设（可选）

`dsh-owned` 默认走 AGY 默认 Agent + ACP 权限应答器，带图轮也一样，不再需要 `mcp-executor` 或 `image-view` 模板；两个模板保留作显式 `agent`/回退用途，安装是可选动作。仅安装插件不会自动把内置 Agent 模板写入 AGY 目录，显式指定 `agent` 时才需要执行一次模板安装，否则 AGY 会报未知 Agent：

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

检查安装状态、Bundle 声明、Agent 预设、配置解析与凭据有效期，全程不发送模型请求。

---

## `npm run quota` 用法

在本地终端直接探测运行中的 AGY Language Server 端口与模型配额，无需打开浏览器网页登录：

```powershell
cd F:\defws\dsh-agy-cli
npm run quota
```

**工作原理**：
1. 扫描 `~/.gemini/antigravity-cli/log/` 下最新的 `cli-*.log`（最多 3 份），提取 `Language server listening on random port at <port> for HTTP` 监听端口（可通过环境变量 `AGY_QUOTA_LOG_DIR` 覆盖日志目录）。
2. 在 Windows 上通过 `Win32_Process` 查询 `language_server` 进程命令行中的 `csrf_token`。
3. 以 ConnectRPC 协议携带 `X-Codeium-Csrf-Token` 请求本地 `127.0.0.1:<port>` 的 `GetUserStatus` 与 `RetrieveUserQuotaSummary`，格式化打印各模型剩余配额百分比与重置倒计时。
4. **出口代理**：配额 RPC 要经 HTTPS CONNECT 隧道出网，解析顺序为 `HTTPS_PROXY`／`https_proxy` 环境变量 → Windows WinINET 系统代理（读注册表 `ProxyEnable`／`ProxyServer`，30 秒缓存，`DSH_AGY_SYSTEM_PROXY_DISABLE=1` 可关、`DSH_AGY_SYSTEM_PROXY_RAW` 可注入测试值）。开着系统代理但没导出环境变量的机器（Windows GUI 代理从不写环境变量）以前会直连失败，现在能走系统代理。
5. **失败分类**：`unauthorized`（凭据失效，重新登录 `agy`）／`forbidden`（账号或区域受限）／`timeout`（网络慢或代理挂起）／`proxy-connect`（代理 CONNECT 被拒，查代理状态）／`dns`（解析不了上游域名）／`proxy-unreachable`（代理端口不可达）／`upstream`（上游 5xx）／`network`（一般网络异常），状态接口按类返回原因，不再统一只有一句「操作未完成」。

> **验证边界说明**：`src/quota/` 解析层（日志端口提取、token 提取、ConnectRPC 分段响应解析与报表渲染）已由单元测试 fixture 完整覆盖；真实端口连通场景需本机存在活跃的 `agy` / `language_server` 进程，未在无活跃进程的 CI 环境下端到端跑通。若探测报错找不到端口或 `csrf_token`，请先确认本机 `agy` 处于启动并已登录状态。

---

## 核心配置项表

以下配置字段与默认值对应 `src/provider/config.ts` 与 `cordis.patch.yml`（Bundle 默认启用 `enabled: true`、`toolPolicy: 'dsh-owned'`）：

| 配置项 | 类型 / 可选值 | 默认值（Bundle） | 说明 |
|---|---|---|---|
| `enabled` | `boolean` | `true`（库默认 `false`） | 是否启用 AGY Provider。 |
| `model` | `string` | `'gemini-3.1-pro'` | 默认基础模型 ID（不带 `-low`/`-medium`/`-high`/`-xhigh`/`-max` 等强度后缀；可选强度由 AGY 目录决定）。 |
| `modelDiscovery` | `'auto' \| 'off'` | `'auto'` | 是否通过 `agy models` 自动发现可用模型；`off` 仅用静态配置。 |
| `modelDiscoveryTtlMs` | `number`（1000 ~ 3600000） | `300000`（5 分钟） | 模型发现结果内存缓存有效期（毫秒）。 |
| `modelDiscoveryTimeoutMs` | `number`（100 ~ 30000） | `10000`（10 秒） | 单次 `agy models` 发现超时上限；刷新额度时以 `{ force: true }` 直接受此项约束。 |
| `toolPolicy` | `'reject' \| 'agy-owned' \| 'dsh-owned'` | `'dsh-owned'` | 工具归属策略。`dsh-owned` 由 DSH 执行工具：走 AGY 默认 Agent + ACP 权限应答器（`src/acp/permission.ts` 单点裁决，不再挂载 `dsh-agy-mcp-executor` 预设，模板保留作回退/实验用途）。 |
| `mcpBridge` | `boolean` | `true` | 是否经由本地 MCP Server 向 AGY 暴露 DSH 工具（推荐开启）。 |
| `mcpAdaptiveBaseOnly` | `boolean` | `true` | 是否开启首轮仅下发基础工具 + `dsh_discover_tools` 按需挂载。 |
| `toolResultFoldThresholdBytes` | `number`（256 ~ 1048576） | `2048` | 历史工具输出超过此字节数时触发首尾折叠摘要。 |
| `promptCloak` | `boolean` | `true` | 下发前对易命中上游误拦截的短语与标识进行温和脱敏。 |
| `imageInput` | `'off' \| 'experimental'` | `'experimental'` | 图片输入模式。`experimental` 仅在当前回合真带图时暂存图片，由默认 Agent 以 `view_file` 读取（应答器只放行会话 `additionalDirectories` 内暂存图的 `read_file`）。 |
| `sessionMode` | `'resume' \| 'full'` | `'full'` | 会话模式：`full` 每轮发送完整上下文；`resume` 复用 AGY 会话并校验历史指纹。 |
| `stdinMode` | `'hold' \| 'close'` | `'hold'` | `hold` 保持 stdin 直到收到 `result` 结束帧（防中断回滚）；`close` 写完即关。 |
| `transport` | `'one-shot' \| 'persistent'` | `'one-shot'` | 旧传输的遗留字段，仅为既有 profile 兼容保留；现役传输固定为 ACP（`agy acp --stdio`，每轮一个子进程、会话内 `session/resume` 续接），该值不再切换实现。 |
| `timeoutMs` | `number`（0 ~ 3600000） | 不设（省略或 `0`） | 可选墙钟上限；仅显式正数时按阶梯终止，省略或取 `0` 表示不设上限。 |
| `idleTimeoutMs` | `number`（0 ~ 3600000） | `1800000`（30 分钟） | 无输出静默预算，每收到一行输出重新计时；取 `0` 关闭；不再要求小于 `timeoutMs`。 |
| `tokenKeepaliveMs` | `number`（0 ~ 3600000） | `60000`（1 分钟） | 检查 Credential Manager 凭据寿命的周期；`0` 为禁用。 |

---

## 故障排查

### 1. 模型发现超时怎么办？

- **机制说明**：插件已删除旧版 4 秒硬截断，`/status` 接口改为 `peekCatalog()` 优先读取内存缓存（0 等待），并在插件启动时后台异步预热；若冷启动时 `agy models` 拉起较慢，唯一等待上限取决于 `modelDiscoveryTimeoutMs`（默认 10,000 ms，上限 30,000 ms）。
- **排查做法**：
  1. 在终端手动执行 `agy models` 确认官方向导是否能正常秒回，若报错请先检查本机代理或登录状态；Windows 下插件会自动读取系统代理；若设置了 `HTTPS_PROXY` 则以它为准。
  2. 若本机磁盘/进程冷启动固定偏慢，在配置中将 `modelDiscoveryTimeoutMs` 调大（如 `20000` 或 `30000`）；
  3. 在设置面板点击「刷新 / 同步」，该操作会传 `force: true` 跳过 5 分钟缓存和失败冷却重新发现；
  4. 若长期无需动态列表，可将 `modelDiscovery` 设为 `'off'` 并通过 `model` / `models` 固定目录。

### 2. `EMPTY_RESPONSE` 是什么意思？

- **成因**：当模型试图调用一个被 ACP 权限应答器 deny 的 AGY 内置工具时（`session/request_permission` 返回 reject），本轮既没有生成正文也没有通过有效工具推进，插件将其捕获并抛出 `EMPTY_RESPONSE`。
- **现行兜底**：触发 `EMPTY_RESPONSE` 时先在同一请求内自动重试一次并附一次性引导（明确要求使用 `mcp_dsh_*` 工具；内置 `read_file`/`run_command` 被权限应答器拒绝）；仍为空才记录该会话（5 分钟 TTL），同会话下一次请求再附着一次引导语，同时不破坏前缀缓存，避免连续空转。若高频出现，请确认 `toolPolicy` 为 `'dsh-owned'`（默认 AGY Agent + ACP 权限应答器已把内置工具挡在 deny；`dsh-agy-mcp-executor` 预设模板保留作回退用途）。

### 3. 为什么 `agy` 看不到 DSH 的技能目录？

请按两条技能发现路径逐项核对：
1. **全局技能目录（`~/.agents/skills`）**：插件启用时会自动调用 `ensureAgyGlobalSkills()` 向 `~/.gemini/config/skills.json` 幂等写入 `{"path": "~/.agents/skills"}`（不覆盖原有条目）。若该文件此前被手动改坏（不是合法 JSON 对象或缺少 `entries` 数组），插件不会强行覆盖，而是在 DSH 日志打印 `could not ensure AGY global skills config` 警告；修复或删去损坏文件后重启宿主即可自动重建。
2. **项目级技能目录（`<workspace>/.agents/skills`）**：AGY 原生要求以当前工作区为 `cwd` 发现项目技能。ACP 子进程 argv 固定为 `agy acp --stdio`，不再有 `--disable-slash-commands` 这类开关；`dsh-owned` 会话的 `cwd` 是 `<DSH_HOME>/agy-cli/session-cwd`，工作区技能由 DSH 宿主端挂载提示词与工具接管。

### 4. `history` 图占位符是什么？

- **机制说明**：在 `imageInput: 'experimental'` 下，只有**当前这一轮新发的消息**带有的图片才会被临时落盘，由默认 Agent 用 `view_file` 读取（应答器只放行会话 `additionalDirectories` 内暂存图的 `read_file`）。早先历史回合发过的图片不会每轮重复拷贝，也不会再把纯文本续聊轮次锁死在图片检查模式里。
- **占位符格式**：历史图片会被物料化进稳定缓存目录 `<DSH_HOME>/agy-cli/image-cache`（默认保留 14 天），并在历史消息上下文中替换为纯文本占位符：
  - 缓存可用时：`[IMAGE_ATTACHMENT file=<绝对路径> media_type=<类型> width=<宽> height=<高> earlier_turn=cached]` —— 当后续模型确实需要回看早先某张图时，仍可按需读取该路径；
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
| 模型发现 | 运行时由 `agy models` 动态发现（`src/agy/models.ts`），无隐藏屏蔽名单，发现即显示 |
| 推理强度 | 强度集合由 `agy models` 动态发现，按模型透传 `--effort`；模型没有强度集时不传该参数（`src/provider/agy.ts`） |
| 运行平台 | 仅 Windows：依赖 Windows Credential Manager、`taskkill /T` 及无窗口启动器 |
| 账号凭据 | 复用本机已登录官方 AGY CLI 账号配额，无需额外 API Key |
| 开源协议 | MIT（保留原作者版权声明与完整 Git 提交历史） |
