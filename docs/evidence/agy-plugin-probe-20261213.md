# agy-plugin-probe 实跑读数 — 2026-12-13
## 1 元信息
- 首轮实跑 2026-12-13 W6 13:58–14:06；fixer 修后复跑 15:53–15:58（本地时），下文读数取复跑。node v24.15.0；Edge `C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe`（探针自起 `--headless=new`）。
- 隔离实例 DSH_HOME `F:/AgentData/shared/_probehome`，web 端口由 `--port 0` 分配；交付仓 HEAD `f34d423`。
- 探针四件 sha256 前 12 位（复跑所用盘面字节，本 stage 未提交）：`agy-plugin-probe.mjs` 69498a74354e、`lib/dom-metrics.mjs` 33424a3bc10b、`tests/probe-dom-metrics.test.mjs` 84768e69f7ae、`README.md` 8adead1ad33e。

## 2 前置
- 起实例：`DSH_HOME='F:/AgentData/shared/_probehome' ELECTRON_RUN_AS_NODE=1 "D:/DSH/DeepSeek Harness.exe" "D:/DSH/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js" web --port 0 --no-open > web.log 2>&1`。DSH_HOME 必须是 Windows 风格路径，写成 `/f/...` 会在 `F:\f\...` 建出歪树。
- 该 profile 已装本仓：`profiles/web/package.json` 的 `dsh-agy-cli: link:F:/defws/dsh-agy-cli`，bundles 末尾列 `dsh-agy-cli`；`web.log` 只有一行 URL，token 由探针读文件，不进终端与文档。隔离的理由：不碰用户现役宿主（`127.0.0.1:62598`），配置写盘与保存动作只落 `_probehome`。
- 全新 profile 首开会弹「预览版说明」浮层，它吃掉后续全部真实点击（首轮 `navigation.row=false`、页面停首页）；探针已加前置：先点掉 `继续`/`知道了` 再导航。冷启动首跑仍可能拿不到插件页或控件，探针打印 `prereq-failed=` 并退 2，复跑一次即可。
## 3 命令与退出码
- `--mode all --log F:/AgentData/shared/_probehome/web.log --tag agy-fixer --out F:/AgentData/shared/_probehome` → **exit=0**（dark/light 各 13 checks、fails=0，saveChainOk=true）
- `--mode save --viewport 1600x900 --tag agy-fixer-900 --out …` → **exit=0**（pos=(699,450)、vh=900、saveChainOk=true）
- `--mode save --viewport 1600x300 --tag agy-fixer-300 --out …` → **exit=2**（前置失败 `NO_TABLIST`，打印 `prereq-failed=NO_TABLIST`；旧档写的 exit=0 与前者后补的 exit=1 两种口径均废）
- `--self-check` → **exit=0**（7/7 PASS）
## 4 读数表（键固定）
| mode | viewport | assertId | contrast | threshold | pos | vh | guard | saveChainOk | selectedAfterSave | hiddenSkipped | tablists |
|---|---|---|---|---|---|---|---|---|---|---|---|
| verify/dark | 1600x1200 | A2_save-button-contrast | 18.08 | 4.5 | – | – | pass | – | – | 0 | 4/4 |
| verify/dark | 1600x1200 | A3_tab-contrast（会话模式/图片输入/工具执行归属/模型自动发现，四值同） | 17.45 | 4.5 | – | – | pass | – | – | 0 | 4/4 |
| verify/dark | 1600x1200 | A4_input-contrast#0..#5 | 15.03 | 4.5 | – | – | pass | – | – | 0 | 4/4 |
| verify/light | 1600x1200 | A2_save-button-contrast | 18.9 | 4.5 | – | – | pass | – | – | 0 | 4/4 |
| verify/light | 1600x1200 | A3_tab-contrast（四值同） | 18.9 | 4.5 | – | – | pass | – | – | 0 | 4/4 |
| verify/light | 1600x1200 | A4_input-contrast#0..#5 | 18.9 | 4.5 | – | – | pass | – | – | 0 | 4/4 |
| save | 1600x1200 | 会话模式切段 → 保存 | – | – | (1176, 600) | 1200 | pass | true | full（每次新会话） | – | – |
| save | 1600x900 | 会话模式切段 → 保存 | – | – | (699, 450) | 900 | pass | true | resume（沿用会话） | – | – |
两档 save 都 `saveEnabled=ENABLED` / `saveClick=CLICKED` / `savedHint=true`，`selectedAfterSave` 恰好 1 项且等于所点段——保存链路真通，不是读假状态。`--mode all` 的 verdict `ok=true`，dark/light 各 13 条 check 全过。

## 5 对照实验与前置失败语义
- design 预期 900 档复现 `clickSkipped=below-viewport`，**实测不复现**：`scrollIntoView` 后等两帧再取 rect，目标段落在 y=450（vh=900）内，守卫放行、点击命中、保存成功。旧缺陷的 y=1317 / vh=1200 来自「滚动后立刻取 rect」读到滚动前布局（仓外 `probe-save.mjs:57-58`）；该预期只对**旧码**成立，本卡不再复现，越界形态由 `tests/probe-dom-metrics.test.mjs` 的 AC1 用例锚定。
- 再降到 300 档：目标 tablist 未渲染（`NO_TABLIST`，labels=[null]），拿不到坐标。这类「拿不到目标控件」按前置失败走：写 `error: NO_TABLIST`、打印 `prereq-failed=NO_TABLIST`、退 2，不落成形似产品不合格的断言失败。
- 前置失败与断言失败的分界：`runVerify` 在 `navigation.pluginButton=false` 或 `navigation.row=false` 时写 `prereqFailed`、跳过主题取样、不产 check、退 2；`runSave` 在 `NO_TABLIST`/`NO_UNSELECTED`/`NO_MEASURE`（含兜底 `NO_SEGMENT`）时退 2；`clickSkipped` 维持退 2；真正断言失败仍退 1。
- 受控验证退出码（非真宿主读数，只验代码分支）：`--url about:blank` → verdict `prereqFailed: plugin-button`、exit 2；`--url file:///F:/AgentData/shared/_probehome/prereq-fixture.html`（有「插件」按钮、无 dsh-agy-cli 行）→ `prereqFailed: plugin-row`、exit 2。
- 结论：守卫的正面证据在单测与 `--self-check`；真宿主这一侧证明的是「不再误点」，不证明「越界会被拦」。
## 6 未取项与原因
1. `clickSkipped` 的真机实例：未取。1200/900 两档坐标都在视口内，300 档控件未渲染，用户现役宿主不碰——没有真实排布能造出越界中心点。
2. 旧码在越界下的原始输出：未在本卡重跑旧脚本，只引用源件与父卡记录，不冒充本卡读数。
3. 全新 profile 冷启动的真例复现：本轮未取（未重建新 DSH_HOME，避免动到可用的隔离 profile）；exit 2 的两条前置分支改由 §5 的受控页面验证，冷启动真实首跑仍未取。
## 7 复现步骤
```bash
# 1 起隔离实例（同一 profile 已装本仓）
cd /f/AgentData/shared/_probehome && DSH_HOME='F:/AgentData/shared/_probehome' ELECTRON_RUN_AS_NODE=1 \
  "D:/DSH/DeepSeek Harness.exe" "D:/DSH/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js" web --port 0 --no-open > web.log 2>&1 &
# 2 实跑（产物：<tag>-dark/light-assess.json、<tag>-verdict.json、<tag>-dark/light.png、<tag>.json + <tag>.png）
cd /f/defws/dsh-agy-cli && node probes/agy-plugin-probe.mjs --mode all --log F:/AgentData/shared/_probehome/web.log --tag agy-fixer --out F:/AgentData/shared/_probehome
# 3 无宿主时只跑判据
node probes/agy-plugin-probe.mjs --self-check
```