# dsh-agy-cli 0.14.0 定稿报告（2026-11-18）

本 change `2026-11-18-fix-agy-transport-retry-and-readme` 从零重做完成。上一轮 `session-c051f57a` 假完成已被派单方回退；本轮所有产物均落盘并实测，无一条靠自报。

## 1. 结果

- 基线 HEAD：`da7a2e6`（fix(mcp): restore ops file tools and allow DSH-MCP subagent delegation）
- 终点 HEAD：`67fac867ee3c97c8fc2f2896ec8cca4fd5f92372`（short `67fac86`）
- 工作树：clean（`git status --short` 空输出）
- 版本：`0.13.1` → `0.14.0`（minor）
- verify：`npm run verify` 退出码 0，352 例全过、0 fail、0 skip；pack 产出 `dsh-agy-cli-0.14.0.tgz`

## 2. 两个本地 commit

| # | hash | 内容 |
|---|---|---|
| 1 | `d875df2` | `fix(agy): classify slow-subscriber stream drops as retryable TRANSPORT` — `src/agy/errors.ts`（+2 行）+ `tests/error-classification.test.mjs`（+18 行）|
| 2 | `67fac86` | `docs(agy): restructure README by five axes, release 0.14.0` — `README.md` / `README.en.md` / `CHANGELOG.md` / `package.json` |

`git log --oneline -3` 实测：

```
67fac86 docs(agy): restructure README by five axes, release 0.14.0
d875df2 fix(agy): classify slow-subscriber stream drops as retryable TRANSPORT
da7a2e6 fix(mcp): restore ops file tools and allow DSH-MCP subagent delegation
```

说明：commit 2 曾以 `e5bacf4` 落盘，随后发现 README.md 里原有的 `351 例` 因本轮新增的一条测试变为 `352 例`，为保持文档与实测一致做了本地 `--amend`（reflog 可回退），终态为 `67fac86`。两 commit 均为本地，未 push / 未 tag / 未 publish / 未建 release。

## 3. 改动文件与行号

| 文件 | 改动 | 关键行号 |
|---|---|---|
| `src/agy/errors.ts` | +2 行 TRANSPORT 判据 | `L73` subscriber fell behind / killing slow subscriber；`L74` conversation update stream lost（均返回 `'TRANSPORT'`）|
| `tests/error-classification.test.mjs` | +18 行回归测试 | `L46` 用例起始；`L53` `Publish killing slow subscriber … stalled for 7s`；`L54` `conversation update stream lost`；`L60` 未知文案→AGY_EXIT fallback；`L61` 未知文案→CUSTOM_FALLBACK |
| `README.md` | +24 行（含 amend 的 1 行修订）| `L8` 市场简介逐字引文；`L20/24/28/32/36` 五轴标题；`L91` 测试数 352 |
| `README.en.md` | +24 行 | `L8` 英文对译简介；`L20/24/28/32/36` 五轴英文标题 |
| `CHANGELOG.md` | +11 行 | `L2` `## [0.14.0] - 2026-11-18`，Fixed / Changed 分条 |
| `package.json` | 1 行 | `L3` version `0.14.0` |

### errors.ts 关键判据（commit 1 原文）

```diff
@@ -70,6 +70,8 @@ export function classifyAgyFailure(detail: string, fallback: string): string {
   if (/\bEOF\b|wsarecv|forcibly\s+closed|connection\s+(?:reset|aborted|closed)|broken\s+pipe|EPIPE|ECONNRESET|stream\s+was\s+interrupted/i.test(value)) {
     return 'TRANSPORT'
   }
+  if (/subscriber\s+fell\s+behind\s+updates|killing\s+slow\s+subscriber/i.test(value)) return 'TRANSPORT'
+  if (/conversation\s+update\s+stream\s+lost/i.test(value)) return 'TRANSPORT'
   if (/(?:model|deployment).{0,48}(?:not\s+found|unknown|invalid|unavailable|does\s+not\s+exist)|no\s+such\s+model/i.test(value)) {
     return 'MODEL_NOT_FOUND'
   }
```

diff 中除两行新增外零变化——既有 `\s`/`\b` 全是单反斜杠，没有被写成 `\\s`/`\\b`。

## 4. 修复机制（承重事实）

- 根因：agy 上游 Go `pubsub.go:79` 对超过 7s 的慢订阅者直接 kill，`conversation_manager.go:476` 的 AddStep 失败落为纯 stderr 文本，且无 `retryable` 尾标；`classifyAgyFailure()` 旧逻辑对这两类文本落到默认 `AGY_EXIT`。
- 通道核实：`src/provider/agy.ts:840-841`，`const stderr = result.stderr.trim()` → `classifyAgyFailure(stderr, 'AGY_EXIT')`；stderr 来自 `src/agy/process.ts:512-521` 的 `child.stderr.on('data')` 累加。修复放在 `classifyAgyFailure()` 内部，覆盖全部调用点，与具体通道无关。
- 重试判定：`AGY_RETRYABLE_CODES`（`src/provider/config.ts:182-190`）含 `TRANSPORT`（`L187`）、不含 `AGY_EXIT`；经 `resolveAgyRetryPolicy`（`src/provider/agy.ts:1042-1070`）进入 `retryableCodes`；宿主 `dsh-llm` 只认 `HarnessError.code`（`node_modules/@deepseek-ai/dsh-llm/lib/types/adapter-failure.js:105-106`）。因此归入 `TRANSPORT` 即可触发既有的一次有界重试。
- 未把 `AGY_EXIT` 加入白名单——否则全部未知错误都会变成可重试、浪费额度。未知文案仍走原 fallback。

## 5. 版本决定理由

`0.13.1` → `0.14.0`（minor）：新增了可重试错误分类这一对外行为（原本当轮直接失败的慢订阅者掉流现在会重试一次），属于向后兼容的功能性变更，不是纯补丁；同时含对外文档五轴重构。未做 breaking change，不动 major。

## 6. verify 实际输出摘要（终态 tree，`67fac86`）

```
> dsh-agy-cli@0.14.0 verify
> npm run typecheck && npm test && npm pack --dry-run

> tsc -p tsconfig.json --noEmit          # typecheck 通过
> npm run build && node scripts/run-tests.mjs
✔ bundled Agent presets expose separated tool capabilities ...
✔ classifyAgyFailure maps slow-subscriber stream drops to retryable TRANSPORT (0.2938ms)
ℹ tests 352
ℹ suites 0
ℹ pass 352
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms ~10.5s
> npm pack --dry-run
npm notice package: dsh-agy-cli@0.14.0
npm notice version: 0.14.0
npm notice filename: dsh-agy-cli-0.14.0.tgz
npm notice package size: 269.7 kB
npm notice total files: 93

VERIFY_EXIT=0
```

原始完整输出留在 `docs/verify-0.14.0-final.log`（gitignore，不进 commit）。

## 7. 对外发布命令与撤回路径（供用户点名时使用，本轮未执行）

- 发布（需用户明确点名，本轮严禁）：`npm publish --registry <用户指定 registry>`，发布前确认 npm 登录态与 registry。
- 撤回：npm 不允许覆盖已发版本号，误发后按 `npm deprecate dsh-agy-cli@0.14.0 "<原因>"` 标记弃用，并发 `0.14.1` 修正版；不要尝试重发同版本。
- 本地回退：`git revert 67fac86`（撤文档/版本）、`git revert d875df2`（撤代码），或 `git reset --hard da7a2e6`（本地硬回退，需用户点名）。两者均不动远端。

---

## 逐条盘上核验（E 节判据 1-6）

每条均附实际命令与输出；无一条凭自报。工作目录 `F:\AgentData\dsh-agy-cli`。

**判据 0 — 重置假完成标记**：`tasks.md` 与 `design.md` 全部 `[x]` → `[ ]`，Status `DRAFT` → `IN_PROGRESS`。开工第一步完成，见两文件当前正文。

**判据 1 — errors.ts 最小改动**：
```
$ git diff -- src/agy/errors.ts
（见本报告第 3 节 diff 原文：仅 +2 行，index bfffd63..6c19209，既有正则零变化）
$ 单反斜杠核验：Get-Content 后逐行 replace '\'→'<BS>'
L73 : if (/subscriber<BS>s+fell<BS>s+behind<BS>s+updates|killing<BS>s+slow<BS>s+subscriber/i...)
L74 : if (/conversation<BS>s+update<BS>s+stream<BS>s+lost/i...)
```

**判据 2 — 回归测试真执行**：`npm test` 输出逐行含
```
✔ classifyAgyFailure maps slow-subscriber stream drops to retryable TRANSPORT (0.2938ms)
ℹ tests 352 / pass 352 / fail 0 / skipped 0
```
用例 `tests/error-classification.test.mjs:46-62`，非 skip。

**判据 3 — README 五维**：
```
$ grep -c "痛点\|技术路线\|人无我有\|人有我优\|人有我有" README.md README.en.md
README.md:5   README.en.md:0
```
PowerShell 等价 `Select-String` 在 README.md 命中 5 行（L20/24/28/32/36）；README.en.md 用英文轴名（Pain & Trigger / Tech Route & Trade-offs / Unique / Better / Table Stakes，L20/24/28/32/36），中文模式命中 0 属预期，英文版结构独立核对通过。合计命中数 > 0。

**判据 4 — 版本与 CHANGELOG**：
```
$ node -p "require('./package.json').version"
0.14.0
$ CHANGELOG.md 第 2 行
## [0.14.0] - 2026-11-18
```

**判据 5 — verify 实测**：见本报告第 6 节，typecheck / test / pack 三段读数齐全，pass 352，`VERIFY_EXIT=0`，原始输出 `docs/verify-0.14.0-final.log`。

**判据 6 — 两个 commit**：
```
$ git log --oneline -3
67fac86 docs(agy): restructure README by five axes, release 0.14.0
d875df2 fix(agy): classify slow-subscriber stream drops as retryable TRANSPORT
da7a2e6 fix(mcp): restore ops file tools and allow DSH-MCP subagent delegation
$ git status --short
（空）
```
两 commit 真实存在、hash 已写入本报告，终点仍为本地，未 push / tag / publish。

补充：市场简介逐字核验——工单 `F:\DSBOT\docs\handoff-dsh-agy-cli-readme-and-release-20261118.md` 第 17 行去掉 `> ` 前缀后 139 字，与 `README.md:8` 引用块内容机械比对 `Contains == True`，一字未改。README 原有 Windows 前置要求、安装步骤、凭据与网络行为、开发门禁等段落全部保留（diff 为纯新增，无删除）。

---

## 9. 发布执行结果（用户 2026-11-18 点名「对外发布」后补记）

本节为发版执行后追加，第 7 节的「本轮未执行」以本节为准。

- **推送**：`git push origin main` → `da7a2e6..67fac86`；`git push origin v0.14.0` → 新 tag。
- **tag**：annotated `v0.14.0` = `746e2363d5d900a19385962c2b2247f848306ae7`，指向 `67fac86`。
- **npm**：CI 的 Trusted Publishing 报 `E404 PUT https://registry.npmjs.org/dsh-agy-cli`（v0.12.1 起每次如此，npm 侧未配 trusted publisher），改本地 `npm publish --access public` 成功；registry 回读 `dist-tags.latest = 0.14.0`、`shasum 1fce5353f5a09b62e3748ac5ca2378d81c17131b`、`gitHead 67fac86`，与 pack 产物一致。
- **GitHub Release**：`v0.14.0 — 慢订阅者掉流重试修复 + README 五轴重构`，已置 Latest，published `2026-11-18T13:04:42Z`。
- **About**：仓库 description 更新为工单 139 字定稿文案，回读 `[...desc].length = 139`。
- **已知未收口**：`package-lock.json` 两个 `version` 字段仍为 `0.13.1`（不影响 npm 包内容，lock 不进 tarball）；`publish.yml` 的 Trusted Publishing 通道仍是坏的，后续发版仍需本地 publish。
- **补记（lock 同步）**：`package-lock.json:3` 与 `:9` 已改 `0.14.0`，单独提交 `e8f32fd chore: align package-lock version to 0.14.0`（依赖图零变化，不重发 npm、不动 tag）。该提交截至本行仍只在本地，`main...origin/main [ahead 1]`。
