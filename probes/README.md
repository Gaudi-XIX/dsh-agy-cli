# probes/ —— 插件配置页核对探针（内部工具）

验的事：dsh-agy-cli 插件详情页在深/浅两套主题下，保存按钮与各 tablist 选中段的对比度是否够；改一段会话模式配置再点保存，保存链路是否真的通。

## 用法

```bash
node probes/agy-plugin-probe.mjs --mode all --log <隔离实例 web.log> --tag agy
node probes/agy-plugin-probe.mjs --mode verify --url "http://127.0.0.1:PORT/?token=..." --tag agy
node probes/agy-plugin-probe.mjs --mode save --viewport 1600x900 --tag agy-guard   # 降视口复现越界
node probes/agy-plugin-probe.mjs --self-check                                     # 不启浏览器，只跑判据
```

参数：`--mode verify|save|all`、`--log`（默认 `./web.log`）、`--url` / `--token`（覆盖无 log 场景）、`--cdp-port`（默认 9333，上一轮 attach 常占住它）、`--tag`（默认 `probe`）、`--out`（默认 cwd）、`--viewport`（默认 1600x1200）、`--self-check`。

## dsh-workspace-shape.mjs —— DSH 0.4 工作区形状只读探针

验的事：在**运行中**宿主的工作区记录（`storages/workspace.json` 的 `workspaces`／`environments` 表）上跑 `lib/dsh/context.js` 的 `resolveDshContext`，确认 0.4 的 `defaultEnvironmentId` + `environments.mainDirectory` 形状能被信任，且不可信环境仍以 `DSH_WORKSPACE_MISMATCH` fail closed。

```bash
npm run build   # 探针 import 仓内 lib/dsh/context.js
DSH_HOME=D:/AgentData/dsh/data node probes/dsh-workspace-shape.mjs \
  --session-file D:/AgentData/dsh/data/sessions/--D-DSBOT--/session-<uuid>/session.v4.jsonl.zstd
# 不给 --session-file 时用 --cwd（默认 process.cwd）与 workspace.sessionIds[0] 合成会话头
```

只读：仅读取 `workspace.json` 与给定的会话日志（zstd 解压首行取 header），不写宿主状态、不重启宿主。退出码：0 = 修复后 `ready` 且旧判据会失败且负面控制为 mismatch / 1 = 断言失败 / 2 = 环境不足。读数归档见 `docs/evidence/dsh-0.4-workspace-compat-20261230.md`。

## 前置

- 一个**隔离**的 DSH 实例（别打用户现役宿主）：`DSH_HOME=F:/AgentData/shared/_probehome`，装本仓 `link:F:/defws/dsh-agy-cli`，`dsh web --port 0 --no-open` 后从 stdout / web.log 取 `http://127.0.0.1:<port>/?token=...`。DSH_HOME 必须是 Windows 风格路径。
- Edge：`C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe`（或 `Program Files`），探针自己起 `--headless=new`；也可先手动起好再复用同一 `--cdp-port`。
- 全新 profile 首开会弹「预览版说明」浮层，探针会先点掉它再导航。
- 冷启动首跑仍可能拿不到插件页或会话模式控件（浮层未吃完/页面未就绪），探针打印 `prereq-failed=<原因>` 并退 2；复跑一次即可，这不是产品不合格。

## 产物（`--out` 下，`<tag>` 前缀）

`<tag>-dark-assess.json` / `<tag>-light-assess.json`（逐条 checks + `hiddenSkipped` + `tablists`）、`<tag>-verdict.json`（ok / darkOk / lightOk）、`<tag>-dark.png` / `<tag>-light.png`、`<tag>.json` + `<tag>.png`（保存链路）。

## 边界

- 判据只有一份源码 `probes/lib/dom-metrics.mjs`：node 测试直接 import，探针用 `fn.toString()` 注入页内执行，页内页外不可能漂移。
- 不进 npm 包（`package.json` 的 `files` 白名单没有 `probes/`），不进 typecheck（`tsconfig` include 只有 `src/**/*.ts`）；正确性只由 `tests/probe-dom-metrics.test.mjs` 与 `--self-check` 锚。
- 退出码三档：0 全过 / 1 断言失败 / 2 环境或前置失败（含 `clickSkipped`、连不上 CDP、页面没到插件详情页、拿不到「会话模式」tablist）。坐标被守卫拒绝时**不点**，写 `clickSkipped: { reason, pos, vh }` 并退 2——「环境不足」与「按钮真的 disabled」从此是两件事。
