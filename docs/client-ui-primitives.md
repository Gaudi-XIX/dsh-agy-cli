# 客户端 UI 原语与主题 token 核对

本仓的浏览器半边（`client/`）有两个宿主来源可用：**控件包** `@deepseek-ai/dsh-client-ui-primitives` 和**主题 token** `--dsw-alias-*`。

判据只有一条：**能用宿主控件就用宿主控件；宿主没控件的地方才手写，手写的部分只保留布局（宽度、间距、字体），不写未经核对的取色。**

写这份文件的原因：`2026-12-11` 之前，插件详情页的配置表单把「取色」写在自绘样式里，其中 3 个变量名在宿主里根本不存在（`--dsw-alias-bg-l1`、`--dsw-alias-label-on-brand`、`--dsw-alias-label-error`），深色主题下变成保存按钮白底白字、下拉弹层白底白字。

## 1. 宿主控件清单（本机实测 `@deepseek-ai/dsh@0.2.2-rc.5`）

引入方式（CommonJS，与文件里 `require('react')` 同形；构建链 `scripts/build-client.mjs` 的 `EXTERNALS` 已含 `/^@deepseek-ai\//`，产物保留 `require("@deepseek-ai/dsh-client-ui-primitives")`，运行时落到宿主 `require`）：

```ts
type PrimitiveComponent = (props: Record<string, unknown> | null, ...children: unknown[]) => unknown;
type UiPrimitives = { Button: PrimitiveComponent; Input: PrimitiveComponent; SegmentedControl: PrimitiveComponent };
const { Button, Input, SegmentedControl } = require('@deepseek-ai/dsh-client-ui-primitives') as UiPrimitives;
```

`package.json` 的 `dsh.client.inject` 已声明 `@deepseek-ai/dsh-client-ui-primitives`；**不加 npm 依赖、不用 ESM import**。

**有**：`Button`、`Input`、`SegmentedControl`、`Switch`、`Tag`、`SettingsForm`、`Menu`、`Modal`、`Toast`、`Tooltip`，以及图标族。
**没有**：`Select`、`Combobox`、`Textarea`、`Radio`。2~3 项枚举就是分段控件的形状，用 `SegmentedControl`；不要为了「像下拉」去写原生 `<select>`。

三个已用控件的契约（实测，不是猜的）：

- **`SegmentedControl`**：`{ id, value, options, onChange, label, disabled = false, className }`。
  `options` 每项 `{ value, label, disabled?, title? }`；根节点 `role="tablist"` + `aria-label={label}`，每个按钮 `role="tab"`、`id={`${id}-${value}`}`、`aria-selected`、`tabIndex`（选中 0，其余 -1）；`onChange(value)` 传值，方向键可切换。选中指示块由 CSS 变量 `--dsh-segment-index`（`options.findIndex(...)`）驱动——**值不在 options 里时得 `-1`，指示块飞出、整组 tab 都不可键盘进入**，所以「当前值不在候选里」必须补一个空值段（`{ value: '', label: '—' }`）。
- **`Button`**：变体表 `button` / `md` / `sm` / `primary` / `ghost` / `outline` / `toolbar` / `icon`，默认 `variant='ghost'`、`size='md'`，根元素 `<button type="button">`；`:disabled` 自带 `cursor:not-allowed; opacity:.4`。**不要再手写禁用态样式。**
- **`Input`**：外层 `span.wrap` + 内层 `input{flex:1;min-width:0}`；`id` 等 props 透传到内层 `<input>`，`onChange` 是原生事件（取 `event.target.value`）。作为 `display:flex; flex-direction:column` 的 flex item 会被 blockify 并默认 `align-self:stretch`，天然撑满整行，不需要 wrapper 或宽度样式。

**盲区**：`tsconfig.json` 的 `include` 只有 `src/**/*.ts`，`client/` 不经 `npm run typecheck`。控件名、props 名写错不会在 typecheck 里报错，只会在实机渲染时炸——改控件层必须走实机截图验收。

## 2. 138 个 alias token 的提取与核对方法

全量来源：宿主包 `@deepseek-ai/dsh-client-ui-theme` 的 `src/styles/*.css`，共 **138 个** `--dsw-alias-*`（另有 `--dsw-static-*` 等底层色阶，不直接对外承诺）。本机实测载体是安装态 `D:/DSH/resources/app.asar`（与该 `src/styles/*.css` 同源，读数同为 138）。

复核输出件：`docs/evidence/alias-token-count-20261212.md`（2026-12-12 21:39:07 实测，源 `D:/DSH/resources/app.asar`，含 138 条去重清单、五个 token 的命中读数与复算命令）。

静态核对（写代码前）：

```bash
grep -ho -- '--dsw-alias-[a-z0-9-]*' <theme>/src/styles/*.css | sort -u | wc -l   # 138
grep -ho -- '--dsw-alias-[a-z0-9-]*' <theme>/src/styles/*.css | sort -u | grep -x -- '--dsw-alias-bg-layer-1'
```

运行时核对（怀疑某个 token 不存在时）：在插件详情页对 `document.body` 取

```js
getComputedStyle(document.body).getPropertyValue('--dsw-alias-bg-layer-1')
```

**空字符串 = 该 token 在这一主题下没有定义**。深色主题下 `body` 带 `data-ds-dark-theme` 属性，浅色去掉了它。

## 3. 五个不存在的 token（不要再用）

| 写法 | 宿主里有吗 | 后果 |
|---|---|---|
| `--dsw-alias-bg-l1` | 没有 | 声明失效 ⇒ 透明底；原生 `<select>` 弹层底色落回默认白 |
| `--dsw-alias-bg-l2` | 没有 | 同上，靠 fallback 兜着 |
| `--dsw-alias-bg-hover` | 没有 | 同上，靠 fallback 兜着 |
| `--dsw-alias-label-on-brand` | 没有 | 走 fallback `#fff`，深色下与近白底同色 |
| `--dsw-alias-label-error` | 没有（宿主 CSS 自己也引用了它，但没定义） | 走 fallback `#b91c1c`，深色底上偏暗 |

五个 token 在宿主定义集中的精确命中数（各 0）与旧源 `132` 的口径说明见 `docs/evidence/alias-token-count-20261212.md`：`132` 来自 `design-platform*.css` 旧源，是历史读数，不与当前 `138` 混用。

替换用的真 token（深浅两套都有定义）：`--dsw-alias-bg-layer-1`（卡片/输入底）、`--dsw-alias-button-primary-fill` + `--dsw-alias-label-primary-foreground`（primary 按钮一对）、`--dsw-alias-state-error-primary`（浅 red-600 / 深 red-400）。

本仓 `client/` 里继续在用的真 token：`label-primary`、`label-secondary`、`label-tertiary`、`border-l2`、`brand-primary`。

**原生 `<select>` 的展开弹层不受我们 CSS 变量控制**：面板底色取元素自身的 `background-color`、文字色取元素自身的 `color`，两个来源分开取。调 `option{background/color}` 在 Windows/Edge 上属于赌 UA 行为——这条路不要再走，2~3 项枚举换 `SegmentedControl`。

## 4. 后续待办

- **同族写法还剩 10 处** `bg-l1` / `bg-l2` / `bg-hover`（本单已清掉 `client/bundle-config.ts` 里的 2 处，原共 12 处）：
  - `client/decisions.ts:13,34,53`
  - `client/images.ts:27,66,85,94`
  - `client/toolview.ts:1617,1626,1717`
  每处都带不透明 fallback（`rgba(127,127,127,0.07)` 一类），深/浅主题下都可读，所以优先级低；真要动，先按 §2 核一遍再换真 token，别顺手批量替换。
- 自绘控件（「恢复默认」按钮、「已覆盖」badge、「刷新额度」按钮、布尔字段的原生 checkbox）用的都是真 token，双主题可读，暂不换宿主控件——外观统一不是目标，改动面越小越好。
- 本单只换控件层：`GROUPS` 字段定义、`stage()`、`save()`、`form.mutate()`、`revision` 链路一字未动。
