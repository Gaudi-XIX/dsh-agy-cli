# dsh-agy-cli

[![npm](https://img.shields.io/npm/v/dsh-agy-cli)](https://www.npmjs.com/package/dsh-agy-cli)
[![license](https://img.shields.io/github/license/Gaudi-XIX/dsh-agy-cli)](LICENSE)

Run your own Gemini account inside DSH — on your existing subscription, no separate API key — through the Google Antigravity CLI (`agy`) already signed in on this machine, hosted by [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness).

> **First, does this fit you?** Install and sign in the official `agy` on this machine and you are set; tested on Windows 11. If you have no Antigravity account or want multi-account rotation, this plugin is not for you.
>
> **Your account safety, which matters most:** every request is sent and signed by the official `agy.exe` itself — no reverse proxy, no protocol spoofing, no binary patching — so the account side is just like using the official client directly; credentials stay on this machine. Tool execution, approvals, and the workspace sandbox remain with DSH, visible and interceptable at every step. A run that goes silent is cleaned up after 30 minutes by default (a wall-clock ceiling applies only when explicitly configured), so it never stalls or leaves orphan processes.

**What this plugin does, in three points:**

1. **Generation is signed by the official binary.** Every model request goes out through the official `agy.exe`; the plugin does not sign it, proxy it, or replace its generation path, so the model-side risk surface matches the official client.
2. **Spends your Antigravity quota.** Requests draw on your own subscription under the same pool and rules as the official client. No API key.
3. **AGY is only the model; DSH owns the harness.** Tool execution, approvals, sandbox, and context budgeting stay 100% inside DSH; AGY's own agent loop is stripped via public preset parameters.

> **Want the deeper mechanics?** The four-dimension framework below walks through the problems, trade-offs and source references one by one; installation steps, config tables and troubleshooting follow. The two blocks above are enough to decide whether to install.

---

## Product positioning: the four dimensions

### Dimension 1 · Why this exists

Three practical problems drove this plugin:
- **Account-ban exposure**: reverse proxies and protocol spoofing alter request fingerprints and channel shape, leaving the account risk on the user.
- **Opaque wrapper shells**: hidden model generation and tool loops leave you guessing when turns stall or fail silently.
- **Long-task bloat and short-turn latency**: unpruned logs exhaust context quickly, while one-tool-per-turn round trips, offline Clearcut telemetry retry storms, and hung child processes inflate end-to-end latency.

### Dimension 2 · Route and deliberate trade-offs

A **native local-CLI channel**: every turn is issued and signed by the official `agy.exe`; the plugin only bridges (`src/acp/`, `src/provider/agy.ts`). To make the trade-offs explicit, five things are given up on purpose:

- Giving up **cloud one-click sign-in and zero-friction setup** → traded for credentials that stay inside Windows Credential Manager and a channel matching the official client.
- Giving up **turning the web UI into an API or driving it with cookie crawlers** → traded for zero reverse-engineering risk.
- Giving up **patching the generation mechanism or official binary** → traded for an intact official signature.
- Giving up **account pools and account rotation** → traded for single-account compliance with no multi-account correlation surface.
- Giving up **opaque out-of-process automation** → traded for DSH owning the harness with fully auditable tool execution.

### Dimension 3 · Unique advantage (the moat)

Under this route, eight mechanism boundaries are verifiable directly in source:

| # | Boundary | Source implementation |
|---|---|---|
| 1 | No web-to-API reverse engineering | Talks ACP as shipped by AGY itself (`agy acp --stdio`, JSON-RPC over stdio, `src/acp/`); no browser traffic or cookie scraping. |
| 2 | Zero binary tampering | Only spawns the official `agy.exe` (launched via `bin/win32-x64/agy-launcher.exe` on Windows to suppress console flashes without altering the target binary). |
| 3 | Single-account compliance | Uses only the locally signed-in account; no pooling or rotation, one active turn per AGY process. |
| 4 | Compliant takeover via public parameters | `dsh-owned` runs the default agent and decides every built-in tool call through the ACP permission responder (`src/acp/permission.ts`), allowing only DSH MCP tools and staged-image reads; an in-band `PreToolUse` hook (`src/provider/native-read-gate.ts`) only denies or defers native `read_file`/`view_file` so a doomed call cannot cancel the turn. The `agents/dsh-agy-mcp-executor.md` template (`excludeDefaultComponents: true`) is kept as a fallback. |
| 5 | Local credential isolation | Reads `gemini:antigravity` from Windows Credential Manager only for keep-alive and quota checks (`src/agy/keepalive.ts`); never injected into prompts or logs. |
| 6 | Full telemetry cutoff | Injects all 4 telemetry-disable env vars on every ACP child spawn, blocking Clearcut's 5s offline retry storm (`src/agy/child-env.ts`). |
| 7 | Tiered timeout termination (wall clock optional) | A wall-clock `timeoutMs` is off by default and applies only when explicitly set: stdin EOF + terminate signal, 3s grace (`WATCHDOG_GRACEFUL_MS`), then `taskkill /pid <pid> /t /f` (or POSIX process-group `SIGKILL`); with no wall clock the idle budget is the backstop (30 min of silence by default), so no orphan holds a port or file lock (`src/agy/process.ts`). |
| 8 | History fingerprint chain | In `resume` mode, verifies a DSH history prefix fingerprint before reusing a conversation; edits or compactions rebuild cleanly from full history (`src/provider/agy.ts`). |

### Dimension 4 · Hardened strengths

- **Minimal initial toolset (adaptive on-demand projection)**: Exposes only essential terminal/file tools plus `dsh_discover_tools` by default, keeping schemas compact and letting the model discover and mount additional host tools by keyword when needed (`src/mcp/tool-projection.ts`, `src/mcp/bridge.ts`).
- **Transactional batch tools (`apply_edits` / `read_slices`)**: `apply_edits` validates all edits in memory (All-or-Nothing) before touching disk so failed matches leave zero dirty files; `read_slices` extracts file outlines and specific line ranges in one call (`src/mcp/batch-tools.ts`). Write targets are additionally bounded by the session workspace: every target path (including its symlink-resolved real path) must stay inside it, and an escape is rejected as a whole with zero files changed; setting `DSH_AGY_ALLOW_OUTSIDE_CWD=1` explicitly turns that boundary off.
- **8.8KB output folding & ANSI sanitization**: Folds tool outputs at 8800 bytes (preserving head and tail) to avoid upstream 10KB temp-file spills, while stripping ANSI escape sequences and `\r` progress noise (`src/mcp/output-filter.ts`).
- **Historical output folding & prompt cloak**: Folds historical tool results exceeding `toolResultFoldThresholdBytes` (default 2048 bytes) and softens blunt trigger patterns via `promptCloak` (`src/provider/prompt-budget.ts`, `src/provider/prompt-cloak.ts`).
- **Non-rollback streaming state machine**: `stdinMode: 'hold'` keeps stdin open until the closing `result` line arrives so AGY never cancels delivered text mid-turn.
- **Harness tag & cancellation-noise scrubbing in the text stream**: an incremental sanitizer (`src/provider/transform/sanitizer.ts`) sits between parsing and output, stripping harness-internal tags leaked into model text (`<system_message>`, `<task_notification>`, `<subagents>` and 11 others) along with their bodies, plus stitched `context canceled` / `The request was cancelled by the client.` noise. Tag names and phrases split across deltas are recovered across chunks, while legitimate text like `a < b` and `<div>` is preserved verbatim (`tests/sanitizer.test.mjs`).

---

## Capabilities (through 0.19.5)

1. **Timeout termination (optional wall clock + idle backstop + tree-kill escalation)** (`src/agy/process.ts`): `timeoutMs` is off by default; omitted or `0` means no ceiling. The idle budget defaults to `1_800_000` ms (30 minutes without output), re-armed on every output line, and `0` disables it. On a hit the run gets stdin EOF + a terminate signal, a 3s grace window (`WATCHDOG_GRACEFUL_MS = 3_000`), then process-tree termination. The idle clock pauses while the host runs a tool and re-arms on the full budget afterwards.
2. **Local no-login quota sniffer (`npm run quota`)** (`src/quota/`, `scripts/check-quota.mjs`): Reads ports from local CLI logs and `csrf_token` from the running `language_server` process to query local ConnectRPC quota endpoints.
3. **Live MCP batch-tool wiring**: `apply_edits` and `read_slices` are wired into `src/mcp/bridge.ts` for real execution, not schema projection alone. Local execution is bounded by the session workspace: a session without a resolvable workspace root fails closed (the call never reaches the batch executor), an escaping target is rejected as a whole, and setting `DSH_AGY_ALLOW_OUTSIDE_CWD=1` explicitly turns that boundary off.
4. **Telemetry cutoff across all ACP spawns**: `src/agy/child-env.ts` injects `DO_NOT_TRACK=1`, `ANTIGRAVITY_DISABLE_TELEMETRY=1`, `GOOGLE_CLOUD_DISABLE_TELEMETRY=1`, and `DISABLE_TELEMETRY=1` on every `agy acp --stdio` spawn, wiping out Clearcut's 5s offline retry storm and attaching `spawnStderrDetail` on launch failures.
5. **A cost-trimmed tool table, and search before concluding anything is missing**: the projection layer ships only base execution/file/search actions (one `isBaseDshTool` predicate — no product knowledge, no tool-name list), and both `DISCOVER_TOOLS_DESCRIPTOR` and the structured tool-protocol body state as hard rules that this table is intentionally incomplete by design, that a missing capability must first be searched for with `dsh_discover_tools`, and that only an empty search result licenses saying the host lacks it; the `unknown tool` text carries the same pointer.
6. **`EMPTY_RESPONSE` same-turn retry + one-shot session hint**: A turn that produced no text (no tool calls, or a bridge turn whose tool confirmation was denied) is retried once inside the same request with a one-shot tail hint pointing at the `mcp_dsh_*` tools; only a second empty turn throws `EMPTY_RESPONSE` and records the session (5-minute TTL, max 64 entries) for one more hint on the next request, without invalidating the prompt prefix cache.
7. **Full skills passthrough**: `ensureAgyGlobalSkills()` (`src/agy/skills-config.ts`) idempotently adds `~/.agents/skills` to `~/.gemini/config/skills.json` while preserving user entries; workspace `.agents/skills` rely on native `cwd` discovery with no allowlist, and non-preset main turns omit `--disable-slash-commands`.
8. **Quota-refresh catalog sync**: `refresh-quota` invokes `discover(..., { force: true })` to bypass the 5-minute cache and cooldown and adopts the returned catalog in the UI; the retired transport's `--disable-slash-commands` / `--mode` argv conflicts disappeared with that transport, and ACP model and thought-level options go through `session/set_config_option`.
9. **Discovery deadline, hide-list removal & turn-scoped image staging**: Removes the hardcoded 4s `DISCOVERY_AWAIT_MS` deadline in favor of `modelDiscoveryTimeoutMs` (default 10s, min 100 / max 30000), uses peek-first `/status` + startup warm-up, removes `hiddenModels` completely (discovered models are always visible), and keeps image-bearing turns on the default agent (see item 10) so history images no longer lock a turn into image-inspection mode.
10. **`dsh-owned` default agent + ACP permission responder**: `dsh-owned` sessions no longer pass `--agent dsh-agy-mcp-executor` (since AGY 1.5.17, `--agent` sessions are billed at 4x quota) and run on the default agent (1x quota); tool boundaries are decided in one place by the ACP `session/request_permission` responder (`src/acp/permission.ts`), which allows `call_mcp_tool` for servers named `dsh` and `read_file` inside the AGY MCP cache or the turn's `additionalDirectories`, and denies every other built-in tool (fail-closed). Each adapter pins `cwd` to `<DSH_HOME>/agy-cli/session-cwd`; a dsh-owned turn lands `.agents/hooks.json` there whose `PreToolUse` hook only gates native reads in-band (`read_file`/`view_file` → `deny` outside the allow roots, `force_ask` when provably inside), with the final say still in `src/acp/permission.ts` (`src/provider/native-read-gate.ts`). Image-bearing turns also run the default agent: the model opens this turn's staged image directory (name tagged `dsh-agy-image-`) through the built-in `view_file` tool, which the responder allows only for staged paths — so image turns no longer cost 4x quota and no `image-view` template is required.
11. **Harness tag & cancellation-noise scrubbing in the text stream** (`src/provider/transform/sanitizer.ts`): ACP streaming text deltas pass through an incremental sanitizer before output, stripping 14 harness-internal tags and `context canceled` / `The request was cancelled by the client.` noise leaked into model text, recovering tags and phrases split across deltas while preserving legitimate text verbatim.
12. **Per-turn usage only** (`src/provider/agy.ts`, `src/agy/log.ts`): both usage paths now read only `step_update.usage`. When a stream carries usage solely on the `result` event, no usage event is emitted at all — missing means unknown, never zero — while the cumulative figure still goes to `cumulativeUsage` telemetry. This stops the host from charging the whole conversation's cumulative usage as a single turn (28x inflation was measured in the upstream implementation).
13. **Quota panel follows the Windows system proxy and classifies failures** (`src/web/quota-proxy.ts`, `src/web/quota-failure.ts`, `src/web/router.ts`): proxy resolution is `HTTPS_PROXY` / `https_proxy` → Windows WinINET (`ProxyEnable` / `ProxyServer`, 30s cache; `DSH_AGY_SYSTEM_PROXY_DISABLE=1` opts out). Failures are classified into `unauthorized`, `forbidden`, `timeout`, `proxy-connect`, `dns`, `proxy-unreachable`, `upstream`, and `network`, with a classified reason in the status endpoint instead of one generic error.
14. **MCP registration root matches what AGY actually reads** (`src/mcp/agy-registration.ts`): `agy mcp list` reads only `~/.gemini/config/mcp_config.json` and `agy agents` scans only `~/.gemini/config/agents`, so the registration root now defaults to that real path; `settings.json` falls back to `agySettingsRoot()` (`~/.gemini/antigravity-cli/settings.json`) instead of landing beside the MCP config. No more reliance on coincidental symlinks.
15. **Provider settings right on the plugin detail page** (`client/bundle-config.ts`, `src/provider/config.ts`): the host renders the package description and the plugin registers `plugins.bundle.config` (key `dsh-agy-cli`) and `plugins.row.config` through the host configForms service; the form reads and writes the profile patch via `settings/describe` / `settings/mutate` and applies live. Only fields marked `.volatile()` are projected, and the controls are host primitives, so the dark theme no longer shows white-on-white.
16. **Quota panel understands count-metered buckets** (`src/quota/summary.ts`, `src/web/router.ts`): since AGY 1.5.29 some buckets report only `remaining_amount` (an integer count) and no fraction, which used to drop the whole row silently. Both `remainingAmount` and `remaining_amount` are accepted now, and a count-only bucket renders as “N left” instead of a fabricated 0%.
17. **Upfront tool guidance on the first prompt** (`src/provider/agy.ts`): a fresh `dsh-owned` MCP-bridge session starts its first `session/prompt` with a `DSH TOOL NOTICE` telling the model to read project files and run commands only through the `mcp_dsh_*` tools (for example `mcp_dsh_read_slices` and `mcp_dsh_pwsh`), so fewer first attempts hit the ACP permission responder's deny path and waste a turn; later turns send only their delta prompt and do not repeat the notice.

---

## Installation & Host Mounting

### Standard DSH profile install

```powershell
npx @deepseek-ai/dsh plugin --profile desktop add dsh-agy-cli
```

Requires Windows, Node ≥ 20, and a locally signed-in official `agy` CLI. The build is pinned at `PINNED_AGY_VERSION = 1.5.28`; `npm run agy:pin` checks it (0 in sync / 1 drifted / 2 unreadable).

### Local development via Junction / `link:`

For local checkout development, link the repository into the DSH profile (`node_modules\dsh-agy-cli` becomes a Windows Junction pointing to your repo), then rebuild and restart DSH:

```powershell
npm run build
npx @deepseek-ai/dsh plugin --profile desktop add link:F:/defws/dsh-agy-cli
```

### Install bundled Agent templates (optional)

`dsh-owned` runs the default AGY agent behind the ACP permission responder for every turn, image-bearing ones included, so it needs neither the `mcp-executor` nor the `image-view` template; both remain available for an explicit `agent`/fallback. Installing them is optional: only an explicitly named template must exist on disk, and the shipped bundle names none.

```powershell
npx dsh-agy-cli agents install mcp-executor --apply
npx dsh-agy-cli agents install image-view --apply
```

Templates write into `~/.gemini/config/agents` (use `--backup` to keep existing files). Run `npx dsh-agy-cli doctor --profile desktop` to verify setup without spending quota.

---

## `npm run quota` usage

```powershell
cd F:\defws\dsh-agy-cli
npm run quota
```

Scans the latest `cli-*.log` files under `~/.gemini/antigravity-cli/log/` (override via `AGY_QUOTA_LOG_DIR`) for HTTP ports, extracts `csrf_token` from the running `language_server` process on Windows, and queries local ConnectRPC `GetUserStatus` / `RetrieveUserQuotaSummary`. Quota RPCs need an HTTPS CONNECT tunnel: proxy resolution is `HTTPS_PROXY` / `https_proxy` → Windows WinINET system proxy (30s cache, `DSH_AGY_SYSTEM_PROXY_DISABLE=1` to disable). Failures are classified as `unauthorized`, `forbidden`, `timeout`, `proxy-connect`, `dns`, `proxy-unreachable`, `upstream`, or `network`, with a classified reason in the status endpoint.

> **Verification boundary**: Log/token/ConnectRPC parsing is covered by unit test fixtures; end-to-end execution against a live port requires an active signed-in `agy` process and has not been verified in headless CI.

---

## Configuration reference

Defaults below reflect `src/provider/config.ts` and `cordis.patch.yml` (Bundle enables `enabled: true`, `toolPolicy: 'dsh-owned'`):

| Key | Type / Values | Default (Bundle) | Notes |
|---|---|---|---|
| `enabled` | `boolean` | `true` (`false` in library) | Enable AGY provider. |
| `model` | `string` | `'gemini-3.1-pro'` | Default base model ID. |
| `modelDiscovery` | `'auto' \| 'off'` | `'auto'` | Discover models via `agy models`; `off` uses static config only. |
| `modelDiscoveryTtlMs` | `number` (1000–3600000) | `300000` | In-memory discovery cache TTL in ms. |
| `modelDiscoveryTimeoutMs` | `number` (100–30000) | `10000` | Timeout for `agy models` discovery (and forced refresh). |
| `toolPolicy` | `'reject' \| 'agy-owned' \| 'dsh-owned'` | `'dsh-owned'` | `dsh-owned` delegates tools to DSH via the default AGY agent, decided by the ACP permission responder (`src/acp/permission.ts`) with an in-band native-read `PreToolUse` hook (`src/provider/native-read-gate.ts`); the `dsh-agy-mcp-executor` template is kept as a fallback/experimental option. |
| `mcpBridge` | `boolean` | `true` | Expose DSH tools to AGY over local MCP. |
| `mcpAdaptiveBaseOnly` | `boolean` | `true` | Project base tools + `dsh_discover_tools` initially. |
| `toolResultFoldThresholdBytes` | `number` (256–1048576) | `2048` | Fold historical tool outputs larger than this threshold. |
| `promptCloak` | `boolean` | `true` | Soften blunt trigger patterns before sending. |
| `imageInput` | `'off' \| 'experimental'` | `'experimental'` | `experimental` stages images only when the current turn carries them; the default agent reads them via `view_file` (the ACP permission responder allows staged paths only). |
| `sessionMode` | `'resume' \| 'full'` | `'full'` | `full` sends history; `resume` reuses AGY conversation with fingerprint check. |
| `stdinMode` | `'hold' \| 'close'` | `'hold'` | Keep stdin open until `result` arrives to avoid premature turn cancellation. |
| `transport` | `'one-shot' \| 'persistent'` | `'one-shot'` | Legacy field kept only for existing profile compatibility; the live transport is fixed to ACP (`agy acp --stdio`, one child per turn, continued within a session via `session/resume`), so the value no longer switches implementations. |
| `timeoutMs` | `number` (0–3600000) | unset (omitted or `0`) | Optional wall-clock ceiling; a positive value enables tiered termination, omitted or `0` means no ceiling. |
| `idleTimeoutMs` | `number` (0–3600000) | `1800000` (30 min) | Inactivity budget re-armed per output line; `0` disables it; no longer required to stay below `timeoutMs`. |
| `tokenKeepaliveMs` | `number` (0–3600000) | `60000` | Credential Manager expiry check interval; `0` disables keep-alive. |

---

## Troubleshooting

- **Discovery timeouts**: `/status` uses `peekCatalog()` (non-blocking) and warms up at startup. If cold `agy models` takes longer than 10s, increase `modelDiscoveryTimeoutMs` (up to `30000`), click Refresh in the quota panel (`force: true`), or set `modelDiscovery: 'off'`.
- **What is `EMPTY_RESPONSE`?**: In print mode, AGY soft-denies unapproved built-in tool confirmations and exits without text or tool calls. From `0.17.0`, the plugin records the session (5m TTL) and appends a one-shot hint at the tail of the next request in that session so the model replies directly or uses confirmation-free tools without breaking prefix cache.
- **Why can't `agy` see DSH's skills directory?**: Global skills rely on `~/.gemini/config/skills.json` containing `~/.agents/skills` (auto-bootstrapped unless the file is malformed JSON — check DSH logs for `could not ensure AGY global skills config`). Project `.agents/skills` rely on workspace `cwd` and are only scanned by AGY when `--disable-slash-commands` is omitted; preset-backed modes (`dsh-owned` / `agentPreset`) pass `--disable-slash-commands` intentionally so DSH owns skills and tools.
- **What are `history` image placeholders?**: Only images in the current turn are staged; the default agent reads them via `view_file` (the ACP permission responder allows staged paths only). Earlier turns' images are cached under `<DSH_HOME>/agy-cli/image-cache` (14-day retention) and rendered as `[IMAGE_ATTACHMENT file=... media_type=... width=... height=... earlier_turn=cached]` (or `earlier_turn=unavailable` if unreadable/unsupported), keeping follow-up turns in text mode without failing on an old missing attachment.

---

## Development

```bash
npm ci --ignore-scripts
npm run typecheck
npm test        # full tsc build + test suite
npm run verify  # typecheck + test + npm pack --dry-run
npm run agy:pin # check the installed agy build: 0 in sync / 1 drifted / 2 unreadable
```

---

## Baseline parity

| Item | Status |
|---|---|
| Models | Discovered at runtime from `agy models` (`src/agy/models.ts`); all discovered models visible |
| Reasoning effort | Effort sets are discovered from `agy models`, and `--effort` is passed per model; no `--effort` when a model advertises none (`src/provider/agy.ts`) |
| Platform | Windows only (Windows Credential Manager, `taskkill /T`, console-free launcher) |
| Credentials | Uses locally signed-in official AGY CLI quota; no API key required |
| License | MIT (original copyright and git history preserved in `LICENSE`) |
