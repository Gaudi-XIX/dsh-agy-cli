# alias token 计数证据（2026-12-12）

本件是 `docs/client-ui-primitives.md` §2 的 138 与 §3 的 5 的提取输出件。正文数字不改，读数以本件为准。

## 1. 元信息

- 实测时点：2026-12-12 21:39:07（本机时，星期六）
- 提取源：`D:/DSH/resources/app.asar`（209,110,061 字节；mtime `2026-12-10 12:29:20 +0800`）
- 提取口径：抓宿主包内带冒号的 `--dsw-alias-*` 定义（`--dsw-alias-<name>:`），去冒号与行尾空白后 `sort -u` 去重计数
- 与旧读数的关系：`132` 来自 `design-platform*.css` 旧源，是历史读数；当前以本件的 138 为准，两者不混用（见 §5）

## 2. 提取命令（138）

```bash
LC_ALL=C grep -ao -- '--dsw-alias-[a-z0-9-]*[[:space:]]*:' D:/DSH/resources/app.asar \
  | sed 's/[[:space:]]*:$//' | sort -u | wc -l
# 输出：138
```

## 3. 138 条去重定义（`sort -u` 顺序，逐行）

```text
--dsw-alias-bg-base
--dsw-alias-bg-document-preview
--dsw-alias-bg-document-selection
--dsw-alias-bg-layer-1
--dsw-alias-bg-layer-2
--dsw-alias-bg-layer-3
--dsw-alias-bg-mask-1
--dsw-alias-bg-mask-2
--dsw-alias-bg-mask-3
--dsw-alias-bg-mask-drop
--dsw-alias-bg-mask-photo
--dsw-alias-bg-module-platform
--dsw-alias-bg-multi-select
--dsw-alias-bg-overlay
--dsw-alias-bg-skeleton
--dsw-alias-border-inverted
--dsw-alias-border-inverted2
--dsw-alias-border-l1
--dsw-alias-border-l2
--dsw-alias-border-l2-darkmode-thin
--dsw-alias-border-l3
--dsw-alias-border-l4
--dsw-alias-border-selected
--dsw-alias-brand-primary
--dsw-alias-brand-primary-invert
--dsw-alias-brand-primary-new-colorprimary-new-color
--dsw-alias-brand-text
--dsw-alias-button-contrast-fill
--dsw-alias-button-elevated-fill
--dsw-alias-button-floating-fill
--dsw-alias-button-floating-hover
--dsw-alias-button-ghost-active-border
--dsw-alias-button-ghost-active-fill
--dsw-alias-button-ghost-active-hover
--dsw-alias-button-info-fill
--dsw-alias-button-info-hover
--dsw-alias-button-primary-dimmed
--dsw-alias-button-primary-fill
--dsw-alias-button-primary-hover
--dsw-alias-button-tool-bar-fill
--dsw-alias-button-tool-bar-fill-invisible
--dsw-alias-button-tool-bar-hover
--dsw-alias-card-fill
--dsw-alias-card-fill-hover
--dsw-alias-card-tile-fill
--dsw-alias-chart-messages
--dsw-alias-chart-system
--dsw-alias-chart-tools
--dsw-alias-code-diff-added
--dsw-alias-code-diff-deleted
--dsw-alias-file-diff-added-bg
--dsw-alias-file-diff-added-gutter
--dsw-alias-file-diff-added-marker
--dsw-alias-file-diff-deleted-bg
--dsw-alias-file-diff-deleted-gutter
--dsw-alias-file-diff-deleted-marker
--dsw-alias-hovercard-bg
--dsw-alias-hovercard-label-primary
--dsw-alias-hovercard-label-secondary
--dsw-alias-hovercard-label-tertiary
--dsw-alias-hovercard-state-done
--dsw-alias-hovercard-state-error
--dsw-alias-illustration-background
--dsw-alias-illustration-backing
--dsw-alias-illustration-detail
--dsw-alias-illustration-inset
--dsw-alias-illustration-shadow
--dsw-alias-illustration-surface
--dsw-alias-interactive-bg-active
--dsw-alias-interactive-bg-hover
--dsw-alias-interactive-bg-hover-accent
--dsw-alias-interactive-bg-hover-danger
--dsw-alias-interactive-bg-hover-solid
--dsw-alias-json-tree-hover
--dsw-alias-json-tree-icon
--dsw-alias-json-tree-keyword
--dsw-alias-json-tree-number
--dsw-alias-json-tree-property
--dsw-alias-json-tree-punctuation
--dsw-alias-json-tree-string
--dsw-alias-label-caption
--dsw-alias-label-deep-diving
--dsw-alias-label-deep-diving-shimmer
--dsw-alias-label-dimmed
--dsw-alias-label-document-preview
--dsw-alias-label-on-color
--dsw-alias-label-primary
--dsw-alias-label-primary-bluish
--dsw-alias-label-primary-dimmed
--dsw-alias-label-primary-foreground
--dsw-alias-label-primary-inverted
--dsw-alias-label-secondary
--dsw-alias-label-shimmer
--dsw-alias-label-tertiary
--dsw-alias-link
--dsw-alias-markdown-citation
--dsw-alias-markdown-code-block
--dsw-alias-markdown-code-block-banner
--dsw-alias-markdown-code-segment-selected
--dsw-alias-markdown-code-segment-unselected
--dsw-alias-markdown-inline-code
--dsw-alias-markdown-placeholder
--dsw-alias-markdown-tag
--dsw-alias-menu-group-header-fill
--dsw-alias-menu-icon
--dsw-alias-onboarding-accent
--dsw-alias-onboarding-card-fill
--dsw-alias-onboarding-checkbox-border
--dsw-alias-onboarding-secondary-fill
--dsw-alias-scrollbar-bg-l1
--dsw-alias-scrollbar-bg-l2
--dsw-alias-scrollbar-hover-l1
--dsw-alias-scrollbar-hover-l2
--dsw-alias-settings-card-fill
--dsw-alias-settings-card-stroke
--dsw-alias-state-business-primary
--dsw-alias-state-business-tertiary
--dsw-alias-state-done-primary
--dsw-alias-state-error-primary
--dsw-alias-state-error-secondary
--dsw-alias-state-idle-primary
--dsw-alias-state-success-primary
--dsw-alias-state-success-secondary
--dsw-alias-state-success-tertiary
--dsw-alias-state-warn-label
--dsw-alias-state-warn-primary
--dsw-alias-state-warn-secondary
--dsw-alias-state-warn-tertiary
--dsw-alias-switch-thumb
--dsw-alias-toast-action
--dsw-alias-toast-bg
--dsw-alias-toast-label
--dsw-alias-tooltip-bg
--dsw-alias-tooltip-key-bg
--dsw-alias-tooltip-label
--dsw-alias-trajectory-accent
--dsw-alias-turn-trigger-bg
--dsw-alias-turn-trigger-bg-hover
```

合计 138 条（与本件 §2 命令输出一致）。

## 4. 五个不存在的 token：定义集精确命中数

判定命令（每个 token 单跑一次，`grep -x -c` 计精确匹配行数）：

```bash
LC_ALL=C grep -ao -- '--dsw-alias-[a-z0-9-]*[[:space:]]*:' D:/DSH/resources/app.asar \
  | sed 's/[[:space:]]*:$//' | sort -u | grep -x -c -- '<token>'
```

| token | 定义集精确命中 | 实测时点 |
|---|---|---|
| `--dsw-alias-bg-l1` | 0 | 2026-12-12 21:39:07 |
| `--dsw-alias-bg-l2` | 0 | 2026-12-12 21:39:07 |
| `--dsw-alias-bg-hover` | 0 | 2026-12-12 21:39:07 |
| `--dsw-alias-label-on-brand` | 0 | 2026-12-12 21:39:07 |
| `--dsw-alias-label-error` | 0 | 2026-12-12 21:39:07 |

五个 token 均不在当前宿主的定义集内，引用它们必然落到 fallback（现象见正文 §3 表的「后果」列）。

## 5. 132 旧源说明

`132` 是更早一次在 `design-platform*.css` 上的读数，不是当前宿主的读数，也不能用来反推当前定义数。复查以本件 §2/§3 为准；旧读数只作历史对照。

## 6. 复算步骤（一次跑全）

```bash
LC_ALL=C grep -ao -- '--dsw-alias-[a-z0-9-]*[[:space:]]*:' D:/DSH/resources/app.asar \
  | sed 's/[[:space:]]*:$//' | sort -u > /tmp/alias-tokens.txt
wc -l < /tmp/alias-tokens.txt   # 138
for t in --dsw-alias-bg-l1 --dsw-alias-bg-l2 --dsw-alias-bg-hover \
         --dsw-alias-label-on-brand --dsw-alias-label-error; do
  printf '%s %s\n' "$t" "$(grep -x -c -- "$t" /tmp/alias-tokens.txt)"
done
# 五行输出，命中数均为 0
rm -f /tmp/alias-tokens.txt
```

## 7. 边界

- 本读数绑定宿主安装包 `D:/DSH/resources/app.asar` 的当前 содержимое；宿主升级后须重跑 §6。
- 读数是定义集去重计数，不是引用次数，也不是运行时 `getComputedStyle` 的可用性判定（后者见正文 §2 的运行时核对）。
