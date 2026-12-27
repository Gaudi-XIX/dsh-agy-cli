# dsh-agy-cli

[![npm](https://img.shields.io/npm/v/dsh-agy-cli)](https://www.npmjs.com/package/dsh-agy-cli)
[![license](https://img.shields.io/github/license/Gaudi-XIX/dsh-agy-cli)](LICENSE)

Run your own Gemini account inside [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) on your existing subscription, with no separate API key: every turn is issued and signed by the official Antigravity CLI `agy.exe` over its official ACP channel — no reverse proxy, no protocol spoofing, no binary patching — and credentials stay in your local Windows Credential Manager. Tool execution, approvals, and the workspace sandbox remain with DSH, visible and interceptable at every step; quota is shown right in the panel and common settings are edited on the plugin detail page; a run that goes silent is cleaned up after 30 minutes by default.

> **First, does this fit you?** Install and sign in the official `agy` on this machine and you are set; tested on Windows 10. If you have no Antigravity account, want multi-account rotation, or need macOS / Linux, this plugin is not for you.
>
> **The account side matches using the official client directly:** it only talks the ACP channel published by the official CLI itself; the plugin never parses web traffic. With no output, the idle budget closes the run; when a wall-clock ceiling is explicitly configured, it terminates along the tiered ladder — never a hang, never an orphan process.

**This plugin does exactly three things:**

1. **Generation is signed by the official binary.** Every model request goes out through the official `agy.exe` (`agy acp --stdio`); the plugin does not sign it, proxy it, or replace its generation path, so the model-side risk surface matches the official client.
2. **It spends your Antigravity quota, and the account stays yours.** Requests draw on the locally signed-in subscription under the same pool and rules as the official client. The plugin never holds, transfers, or pools accounts; uninstalling it takes nothing of yours away.
3. **AGY is only the model; DSH owns the harness.** Tool execution, approvals, the workspace sandbox, and context budgeting belong to DSH. Tool boundaries are decided per call by the ACP permission responder under the rules of the user's environment; the plugin does not bypass them.

---

## What it is today (0.21.1, ACP transport)

0.20.0 replaced the transport layer with official ACP. The old print / stream-json transports, the persistent worker pool, and the 0.18–0.19 PreToolUse tool-gate sandbox (`src/agy/hook-gate.ts`) were retired with that migration; everything below is the path that actually runs in current source.

- **One ACP child process per turn:** `agy acp --stdio` (JSON-RPC over stdio), driven as `initialize` → `session/new` or `session/resume` → `session/prompt` (`src/acp/`, `src/provider/agy.ts`).
- **Continuation via `agySessionId`:** in `sessionMode: 'resume'`, each turn records a DSH history prefix fingerprint and reuses the AGY session; a failed resume degrades to a fresh session with full replay, and a resumed session re-sends the current MCP descriptors. Cancellation maps to `ABORTED` and does not trigger the fallback (`src/provider/agy.ts`, `src/session/`).
- **MCP is mounted in-band:** the DSH tool bridge is passed as `mcpServers` (server name fixed to `dsh`) on `session/new` / `session/resume`; the plugin no longer reads or writes `~/.gemini/config/mcp_config.json`, and legacy entries carrying the `dsh-agy-cli` ownership marker are backed up and cleaned up (`src/mcp/agy-registration.ts`, `src/mcp/agy-legacy-cleanup.ts`).
- **dsh-owned runs the default agent:** since AGY 1.5.17, `--agent` sessions are billed at 4x quota, so `dsh-owned` attaches no custom agent template and runs the default agent (1x quota). Each turn carries `_meta.antigravity` on the ACP request: `enabledTools: ['read_file', 'view_file']` narrows the built-in tools to the file and image readers, and `eagerMcpServers: ['dsh']` mounts DSH tools as first-class `mcp_dsh_<tool>` tools (`src/provider/agy.ts`).
- **One gate decides tool boundaries:** every `session/request_permission` is answered by `src/acp/permission.ts` — it allows first-class `mcp_dsh_*` tools, `call_mcp_tool` whose `ServerName` starts with `dsh`, and `read_file` / `view_file` inside the AGY MCP schema cache or this turn's `additionalDirectories`; every other built-in tool (shell, browser, subagent, …) is denied, fail-closed, and each decision is recorded as an `acp.permission` diagnostic event.
- **In-band native read gate:** the `dsh-owned` cwd is pinned to `<DSH_HOME>/agy-cli/session-cwd`, whose `.agents/hooks.json` carries exactly one `PreToolUse` gate (`src/provider/native-read-gate.ts`). Because a built-in tool denied by the ACP responder also cancels the whole invocation, the gate first makes a purely lexical decision for `read_file` / `view_file`: outside the allow roots it answers `deny` (that one call fails, the turn continues, and the model can fall back to `mcp_dsh_*` in the same turn); when the path is provably inside an allow root it answers `force_ask` and leaves the final say to the ACP responder. It never answers allow. Allow roots arrive via the child env `DSH_NATIVE_READ_GATE_ROOTS` — the AGY MCP cache directories plus this turn's staging directories.

---

## Why it is designed this way

Three practical problems drove this plugin:

- **Account-ban exposure:** reverse proxies and protocol spoofing alter request fingerprints and channel shape, and the cost lands on the user's account.
- **Opaque wrapper shells:** hidden model generation and tool loops leave you guessing when turns stall, come back empty, or get a permission denial.
- **Long-task instability and short-turn waste:** history logs and large tool results blow up context quickly, while one-tool round trips, offline telemetry retry storms, and hung child processes inflate end-to-end latency.

The route is a **native local-CLI passthrough**: every turn is issued and signed by the official `agy.exe`; the plugin only bridges the protocol and hosts it in DSH. The route only holds if its costs are admitted up front, so five things are given up on purpose:

- Giving up **cloud one-click setup** → credentials stay in the local Windows Credential Manager and the channel matches the official client.
- Giving up **reverse-engineering web APIs or cookie scraping** → no unofficial protocol reverse-engineering risk.
- Giving up **patching the official binary or memory** → the official digital signature stays intact.
- Giving up **account pools and rotation** → single-account compliance, with one active turn per process at a time.
- Giving up **opaque out-of-process full automation** → DSH-level transparent scheduling where every tool call is auditable and interceptable.

Product principle 4 lands in engineering as: **an upgrade may break things, but never silently**. Every failure path has a stable error code, a readable reason, and a next step; `doctor` self-checks without spending quota; permission denials, bridge unreachability, and quota failures all leave a trace you can inspect.

---

## Live capabilities (0.21.1)

1. **Tiered timeout termination (optional wall clock + idle backstop + tree kill):** wall-clock `timeoutMs` is off by default; omitted or `0` means no ceiling. The idle budget `idleTimeoutMs` defaults to `1_800_000` ms (30 minutes without output), re-armed on every output line, and `0` disables it. On a hit the run gets stdin closed and a terminate signal, a 3s grace window (`WATCHDOG_GRACEFUL_MS = 3_000`), then process-tree termination (Windows `taskkill /pid <pid> /t /f`, POSIX process-group `SIGKILL`). The idle clock pauses while the host runs a tool and re-arms the full budget afterwards (`src/agy/process.ts`, `src/agy/idle-gate.ts`).
2. **History fingerprint protection (resume mode):** each turn records a DSH history prefix fingerprint and adjudicates a mismatch three ways — history edited ⇒ drop the binding and rebuild from full history; DSH context compaction (message count strictly smaller and the old tail summary uniquely and contiguously present in the new history) ⇒ keep the binding and continue incrementally; host in-place trimming of tool result text (message count unchanged, trim projection hash unchanged, tool result text strictly shorter) ⇒ keep the binding and continue incrementally; any other shape drops the binding (`src/provider/agy.ts`).
3. **Cost-trimmed tool projection, search before concluding anything is missing:** by default the model sees only base execution/file/search actions plus `dsh_discover_tools`; other host tools are mounted into the current session on demand by keyword (`src/mcp/tool-projection.ts`, `src/mcp/bridge.ts`). The table being incomplete is by design: both the descriptor and the `unknown tool` error text require searching first, and only an empty search licenses saying the host lacks it. A fresh `dsh-owned` session starts its first `session/prompt` with a `DSH TOOL NOTICE` stating that project files and commands go only through `mcp_dsh_*`; later turns send only the delta and do not repeat it.
4. **Bridge robustness:** if MCP startup preload times out, the tool bridge is re-mounted automatically; when the bridge is not attached, the turn fails hard and can be retried instead of degrading to a tool-less prompt (`src/acp/session.ts`, `src/mcp/bridge.ts`, `src/provider/agy.ts`).
5. **`EMPTY_RESPONSE` same-turn retry + one-shot session hint:** a turn with no text (no text and no tool calls, or a turn aborted because a tool confirmation was denied by the ACP responder) is retried once inside the same request with a one-shot hint at the tail of the retry prompt (use `mcp_dsh_*`; built-in `read_file`/`run_command` are denied). Only a second empty turn throws `EMPTY_RESPONSE` and marks the session (5-minute TTL, max 64 sessions); the next request in that session carries one more hint without disturbing the stable prefix cache (`src/provider/agy.ts`).
6. **Turn-scoped image staging (`imageInput: 'experimental'`):** only images newly sent in the current turn are staged into a temporary directory whose name carries `dsh-agy-image-`, advertised through the session's `additionalDirectories`, and read by the default agent via built-in `view_file`; the responder allows reads only inside that directory. Earlier turns' images are materialized into `<DSH_HOME>/agy-cli/image-cache` (14-day retention by default) and replaced in history by plain-text `[IMAGE_ATTACHMENT … earlier_turn=cached|unavailable]` placeholders. Images beyond the per-turn place budget are moved into the cache instead of failing the turn (`src/provider/image-bridge.ts`).
7. **Context and output budgets:** historical tool results above `toolResultFoldThresholdBytes` (default 2048 bytes) fold into head/tail summaries; `promptCloak` softens blunt trigger patterns; a single tool return is folded within 8800 bytes with ANSI and `\r` progress noise stripped, avoiding the upstream 10KB temp-file spill; ACP text deltas pass through an incremental sanitizer that strips 14 harness-internal tags leaked into model text plus `context canceled` / `The request was cancelled by the client.` noise, recovering tags and phrases split across deltas while preserving ordinary `a < b` and `<div>` verbatim (`src/provider/prompt-budget.ts`, `src/provider/prompt-cloak.ts`, `src/mcp/output-filter.ts`, `src/provider/transform/sanitizer.ts`).
8. **Batch tools and transactional writes:** `apply_edits` pre-validates every match in memory (all-or-nothing) before touching disk; `read_slices` extracts line ranges and top-level symbol outlines in one call. Every write target (including its symlink-resolved real path) must stay inside the session workspace; an escape is rejected as a whole with zero files changed; an unresolvable workspace fails closed; only explicitly setting `DSH_AGY_ALLOW_OUTSIDE_CWD=1` turns that boundary off (`src/mcp/batch-tools.ts`, `src/mcp/bridge.ts`).
9. **Model discovery and automatic context window:** `agy models` is discovered at runtime with no hidden list — discovered means shown; `/status` reads the cache first without blocking and warms up in the background at startup; the wait ceiling is `modelDiscoveryTimeoutMs` (default 10000 ms, range 100–30000); effort sets are discovered per model. `contextWindow` comes from the AGY model catalog (per base id `maxTokens`; across effort variants the max is taken and consistency checked; 10-minute TTL); ids the catalog does not list are never guessed (`src/agy/models.ts`, `src/agy/model-windows.ts`).
10. **Quota panel and local quota probe:** remaining quota is shown in the panel, including count-metered buckets (since AGY 1.5.29 some buckets report only `remaining_amount`; both `remainingAmount` and `remaining_amount` are accepted, a count-only bucket renders as “N left” and is never fabricated into 0%). Opening the detail page syncs immediately and shows sync status. Quota RPCs resolve proxies as `HTTPS_PROXY` / `https_proxy` → Windows WinINET system proxy, and failures are classified as `unauthorized` / `forbidden` / `timeout` / `proxy-connect` / `dns` / `proxy-unreachable` / `upstream` / `network`. `npm run quota` queries quota from a local terminal without a browser (see below) (`src/quota/summary.ts`, `src/web/router.ts`, `src/web/quota-proxy.ts`, `src/web/quota-failure.ts`).
11. **Automatic credential renewal:** `tokenKeepaliveMs` (default 60 s) checks the lifetime of `gemini:antigravity` in Windows Credential Manager; only when the remaining life is ≤ `tokenKeepaliveLeadMs` (default 60 s) does it start one `agy -p . --model <id> --effort low --disable-slash-commands` run to trigger rotation, spending no model quota. Each `expiry` is attempted once; outcomes are classified as `completed` / `not-rotated` / `rejected` / `failed` and surface in the status endpoint and panel with the reason (`src/agy/keepalive.ts`).
12. **Telemetry cutoff and zero-MCP probes:** every ACP child is built by the single source `src/agy/child-env.ts`, which injects the auto-update lock and four telemetry-disable variables (`DO_NOT_TRACK=1`, `ANTIGRAVITY_DISABLE_TELEMETRY=1`, `GOOGLE_CLOUD_DISABLE_TELEMETRY=1`, `DISABLE_TELEMETRY=1`), blocking Clearcut's 5-second unbacked-off offline retry storm; probe subprocesses such as model discovery run under an isolated home and do not pull in the user's MCP servers or hooks (`src/agy/probe-home.ts`).
13. **Skills passthrough:** on enable, `~/.agents/skills` is idempotently written into `~/.gemini/config/skills.json` while preserving the user's existing `entries`/`inherits`; project-level `.agents/skills` rely on native `cwd` discovery with no allowlist; the ACP argv is fixed to `agy acp --stdio` and no longer carries preset switches such as `--disable-slash-commands` (`src/agy/skills-config.ts`).
14. **Usage only from the `session/prompt` result:** ACP has no per-step usage; `usage_update` carries only context occupancy (`{used,size}`) and is not billed. Billing readings come from the `usage` in the `session/prompt` result; when absent, no usage event is emitted (missing means unknown, never 0). The same raw cumulative figure is written separately to `cumulativeUsage` telemetry. Whether that result is the per-turn increment rather than a session cumulative has not yet been confirmed with two real turns, so single-turn cost is not inferred from it until confirmed (`src/provider/agy.ts`, `src/agy/log.ts`).
15. **Provider settings on the plugin detail page:** the plugin registers the host configForms slots `plugins.bundle.config` (key `dsh-agy-cli`) and `plugins.row.config`; the form reads and writes the profile's `cordis.patch.yml` via `settings/describe` / `settings/mutate` and applies live. Only fields marked `.volatile()` are projected, and controls are host primitives (`client/bundle-config.ts`, `src/provider/config.ts`).

---

## Installation & host mounting

### Prerequisites

- **OS:** Windows (tested on Windows 10; this release's verification environment was Windows 10 Pro 10.0.19045). Relies on Windows Credential Manager, `taskkill /T`, and the bundled console-free launcher `bin/win32-x64/agy-launcher.exe` (starts the official `agy.exe` with inherited handles without altering the target binary).
- **Node.js:** `>= 20` with npm.
- **DSH host:** `^0.3.0-rc.5` (`engines.dsh`, i.e. ≥0.3.0-rc.5 and <0.4.0-0); peer dependencies are listed in `package.json`.
- **Official client:** Google Antigravity CLI installed and signed in on this machine. The build is checked against `PINNED_AGY_VERSION = 1.5.28`; `npm run agy:pin` reports 0 in sync / 1 drifted / 2 unreadable.

### Runtime prerequisite: `DSH_HOME`

`DSH_HOME` points at the DSH data root. All plugin runtime state (`dsh-owned` session cwd, history image cache, session map, runtime config overrides) lives under `<DSH_HOME>/agy-cli/`. It is a **runtime prerequisite**: when missing or blank the plugin does not guess `~/.dsh`; write paths fail on the spot with a fix hint.

Inside the DSH host nothing needs to be set by hand — the host injects `DSH_HOME` into the plugin process. Running outside the host (`npm test`, scripts, an editor terminal) requires setting it yourself, otherwise you get:

```text
DshHomeUnresolvedError [DSH_HOME_UNRESOLVED]: DSH_HOME is not set (or is blank):
agy-cli cannot resolve its data root. Set it for this command
(DSH_HOME=<data root> <command>) or permanently (setx DSH_HOME <data root>),
then re-run. Diagnose with: npx dsh-agy-cli doctor
```

Two ways to set it:

- Per command: `DSH_HOME=<your DSH data root> npm test` (POSIX shell: `DSH_HOME=$(mktemp -d)`).
- Persistent Windows user setting: `setx DSH_HOME <your DSH data root>`, effective in new terminals.

Without `DSH_HOME`, `npx dsh-agy-cli doctor` reports `DSH_HOME_UNRESOLVED` with advice, spawns no `dsh --dump-config`, and reads no sessions registry; read paths (such as the panel reading overrides) merely degrade to empty and never turn the UI into a 500.

### Option 1: standard DSH profile install (recommended for users)

Install into the DSH profile dependency directory; do not just run `npm install` in an ordinary directory:

```powershell
npx @deepseek-ai/dsh plugin --profile desktop add dsh-agy-cli
```

(For a Web profile, replace `desktop` with `web`.)

### Option 2: Junction / local source link (recommended for local development)

A local checkout can be linked through a local path (DSH / pnpm creates a Windows **Junction** at the target profile's `node_modules\dsh-agy-cli` pointing at the source directory). Rebuild and restart the host to pick up changes, with no packing and reinstalling:

```powershell
# 1. Build artifacts in the source checkout (lib/ and dist/)
npm run build

# 2. Mount the local checkout into the DSH profile (writes link: dependency and creates the Junction)
npx @deepseek-ai/dsh plugin --profile desktop add link:<your-workspace>\dsh-agy-cli
```

Or verify / create the directory Junction by hand (desktop profile shown):

```powershell
# Check whether the Junction already points at the local checkout
Get-Item "$env:USERPROFILE\.dsh\profiles\desktop\node_modules\dsh-agy-cli" | Select-Object LinkType, Target
# If the real data dir is <DSH_HOME>\profiles\desktop\node_modules\dsh-agy-cli,
# you can also use: cmd /c mklink /J <profile>\node_modules\dsh-agy-cli <your-workspace>\dsh-agy-cli
```

### Install bundled Agent templates (optional)

`dsh-owned` runs the default AGY agent behind the ACP permission responder, image-bearing turns included, so it needs neither the `mcp-executor` nor the `image-view` template. The shipped `agents/*.md` templates remain for explicit `agent` / fallback use, and installing them is optional. Installing the plugin alone does not write agent templates into the AGY directory; only an explicitly named `agent` needs one installed, otherwise AGY reports an unknown agent:

```powershell
npx dsh-agy-cli agents list
npx dsh-agy-cli agents install mcp-executor --apply
npx dsh-agy-cli agents install image-view --apply
```

Templates write into `~/.gemini/config/agents` (override with `--dir`, add `--backup` to back up existing same-name templates first).

### Diagnostic self-check (zero quota)

```powershell
npx dsh-agy-cli doctor --profile desktop
```

Checks install state, bundle declaration, agent presets, config resolution, and credential expiry, and lists the most recent 20 ACP permission denials; it sends no model request. For session lookup troubleshooting use `npx dsh-agy-cli doctor --session-lookup <id>` (read-only; prints fingerprint comparisons between the request side and registry keys, never a plaintext id).

---

## `npm run quota` usage

Probe the running AGY Language Server port and model quota from a local terminal without logging in to a web page:

```powershell
cd <your-workspace>\dsh-agy-cli
npm run quota
```

**How it works:**
1. Scans the newest `cli-*.log` files under `~/.gemini/antigravity-cli/log/` (up to 3) for `Language server listening on random port at <port> for HTTP` (override the log dir with `AGY_QUOTA_LOG_DIR`).
2. On Windows, reads `csrf_token` from the running `language_server` process command line via `Win32_Process`.
3. Calls local `127.0.0.1:<port>` ConnectRPC `GetUserStatus` and `RetrieveUserQuotaSummary` with `X-Codeium-Csrf-Token`, then prints remaining quota percentages or remaining counts per model plus reset countdowns.
4. **Egress proxy:** quota RPCs need an HTTPS CONNECT tunnel. Resolution order is `HTTPS_PROXY` / `https_proxy` env vars → Windows WinINET system proxy (`ProxyEnable` / `ProxyServer`, 30 s cache; disable with `DSH_AGY_SYSTEM_PROXY_DISABLE=1`, inject a test value with `DSH_AGY_SYSTEM_PROXY_RAW`).
5. **Failure classes:** `unauthorized` (credentials invalid; sign in to `agy` again) / `forbidden` (account or region restricted) / `timeout` / `proxy-connect` (proxy CONNECT refused) / `dns` / `proxy-unreachable` / `upstream` (5xx) / `network`; the status endpoint returns the classified reason.

> **Verification boundary:** the `src/quota/` parsing layer (log port extraction, token extraction, ConnectRPC segmented response parsing, report rendering) is covered by unit-test fixtures; live-port end-to-end requires an active `agy` / `language_server` process on this machine and has not been exercised in headless CI. If the probe cannot find a port or `csrf_token`, first confirm `agy` is running and signed in.

---

## Configuration reference

Defaults below reflect `src/provider/config.ts` and `cordis.patch.yml` (the Bundle enables `enabled: true`, `toolPolicy: 'dsh-owned'`, `imageInput: 'experimental'`, `sessionMode: 'full'`; the library `Config({})` still defaults to `enabled: false`, `toolPolicy: 'reject'`):

| Key | Type / Values | Default (Bundle) | Notes |
|---|---|---|---|
| `enabled` | `boolean` | `true` (`false` in library) | Enable the AGY provider. |
| `model` | `string` | `'gemini-3.1-pro'` | Default base model ID (no `-low`/`-medium`/`-high`/`-xhigh`/`-max` suffix; available efforts come from the AGY catalog). |
| `modelDiscovery` | `'auto' \| 'off'` | `'auto'` | Discover models via `agy models`; `off` uses static config only. |
| `modelDiscoveryTtlMs` | `number` (1000–3600000) | `300000` (5 min) | In-memory discovery cache TTL in ms. |
| `modelDiscoveryTimeoutMs` | `number` (100–30000) | `10000` (10 s) | Per-discovery timeout for `agy models`; a quota refresh passes `{ force: true }` and is bound by the same limit. |
| `toolPolicy` | `'reject' \| 'agy-owned' \| 'dsh-owned'` | `'dsh-owned'` | Tool ownership. `dsh-owned` runs the default AGY agent + ACP permission responder (`src/acp/permission.ts` as the single gate; no `dsh-agy-mcp-executor` preset attached; the template stays as a fallback/experimental option). |
| `mcpBridge` | `boolean` | `true` | Expose DSH tools to AGY over a local MCP server (recommended on). |
| `mcpAdaptiveBaseOnly` | `boolean` | `true` | Initially project only base tools + `dsh_discover_tools`, mounting more on demand. |
| `mcpToolAllowlist` | `string[]` | `[]` | Allowlist of tools projected to MCP; an empty array exposes all DSH tools. |
| `toolResultFoldThresholdBytes` | `number` (256–1048576) | `2048` | Historical tool outputs above this size fold into head/tail summaries. |
| `promptCloak` | `boolean` | `true` | Softly cloak phrases and identifiers prone to upstream false triggers before sending. |
| `imageInput` | `'off' \| 'experimental'` | `'experimental'` | `experimental` stages images only when the current turn carries them; the default agent reads them via `view_file` (the responder allows staged reads only inside the session's `additionalDirectories`). |
| `sessionMode` | `'resume' \| 'full'` | `'full'` | `full` sends the full context every turn; `resume` reuses the AGY session and verifies the history fingerprint. |
| `timeoutMs` | `number` (0–3600000) | unset (omitted or `0`) | Optional wall-clock ceiling; only a positive value enables tiered termination; omitted or `0` means no ceiling. |
| `idleTimeoutMs` | `number` (0–3600000) | `1800000` (30 min) | Inactivity budget re-armed on every output line; `0` disables it; no longer required to stay below `timeoutMs`. |
| `tokenKeepaliveMs` | `number` (0–3600000) | `60000` (1 min) | Credential Manager expiry check interval; `0` disables keep-alive. |
| `transport` | `'one-shot' \| 'persistent'` | `'one-shot'` | Legacy field of the retired transport, kept only for existing profile compatibility; the live transport is fixed to ACP and this value no longer switches implementations. |
| `stdinMode` | `'hold' \| 'close'` | `'hold'` | Legacy field of the retired transport, kept only for existing profile compatibility; it no longer takes effect under ACP (stdin is managed by the ACP client for the session's lifetime). |

---

## Failure boundaries and what this plugin deliberately does not do

### Failure boundaries

- **Permissions:** in a `dsh-owned` session AGY built-in tools (shell, browser, subagent, …) are always denied; `read_file` / `view_file` are allowed only inside the AGY MCP schema cache and this turn's `additionalDirectories` (staged image directories). Project files and commands go only through `mcp_dsh_*`, executed by DSH under the current session's sandbox / approval rules. A denied built-in tool can leave a turn without text; that is retried once in the same turn as `EMPTY_RESPONSE`, and only a second empty turn errors and leaves a session mark.
- **Timeouts:** no wall clock by default, only the idle budget (30 minutes without output); time spent running a host tool does not count as idle. Configure `timeoutMs` explicitly if you want a hard ceiling.
- **Quota and credentials:** quota read failures report one of eight classified reasons; when credentials have expired and automatic renewal fails, the panel shows “auto-renewal failed” with the reason and you need to sign in to `agy` again manually.
- **Usage:** no usage in the `session/prompt` result means nothing is reported (unknown, never 0); whether it is the per-turn increment is not yet confirmed by two real turns, so single-turn cost is not inferred.
- **Session lookup:** a `dsh-owned` request carrying a tool list first resolves the live DSH session; `DSH_SESSION_UNKNOWN` (no match) or `DSH_SESSION_INVALID` (ambiguous candidates) fails the whole turn and no AGY process is started.
- **Bridge:** a turn that needs the tool bridge fails hard (retryable) when the bridge is not attached instead of degrading to a tool-less prompt; an MCP preload timeout re-mounts the bridge automatically once.
- **Environment:** missing `DSH_HOME` fails write paths on the spot (`DSH_HOME_UNRESOLVED`) instead of guessing `~/.dsh`.
- **Compatibility fields:** `transport` and `stdinMode` are legacy fields kept for existing profile compatibility; `workspaceRoot` is deprecated under `dsh-owned` — the workspace always comes from the DSH session `cwd`.

### Deliberately out of scope

- No multi-account pools, rotation, holding, or transferring accounts.
- No web API reverse engineering, cookie scraping, protocol spoofing, reverse proxying, or patching the official binary.
- No macOS / Linux support (Windows only).
- No approval-free auto-allow: never passes `--dangerously-skip-permissions`, never auto-approves DSH tools, never bypasses the user's own approval and sandbox rules.
- `agy-owned` is not tool bridging: AGY runs its own internal tools and produces no DSH tool-call.
- No promise that AGY upstream behavior stays stable: `PINNED_AGY_VERSION = 1.5.28` is the build verified by this repo; re-verify after official updates.

---

## Troubleshooting

### 1. Model discovery times out

- **Mechanism:** the old hardcoded 4-second cutoff is gone; `/status` uses `peekCatalog()` (non-blocking, cache first) and the plugin warms up in the background at startup. If cold `agy models` is slow, the only wait ceiling is `modelDiscoveryTimeoutMs` (default 10,000 ms, max 30,000 ms).
- **What to do:**
  1. Run `agy models` manually in a terminal to confirm it answers quickly; if it errors, check the local proxy or sign-in state. On Windows the plugin reads the system proxy automatically; an explicit `HTTPS_PROXY` takes precedence.
  2. If cold start on this machine is consistently slow, raise `modelDiscoveryTimeoutMs` (e.g. `20000` or `30000`).
  3. Open the quota panel on the detail page or click Refresh / Sync; it passes `force: true`, bypassing the 5-minute cache and failure cooldown.
  4. If you do not need a dynamic list, set `modelDiscovery: 'off'` and pin the catalog via `model` / `models`.

### 2. What is `EMPTY_RESPONSE`?

- **Cause:** when the model tries to call an AGY built-in tool that the ACP permission responder denies (`session/request_permission` returns reject), the turn produces neither text nor effective tool progress; the plugin captures this and throws `EMPTY_RESPONSE`.
- **Current fallback:** on `EMPTY_RESPONSE` it first retries once inside the same request with a one-shot hint (use `mcp_dsh_*` tools; built-in `read_file` / `run_command` are denied by the responder). Only if it is still empty is the session recorded (5-minute TTL) so the next request in that session appends the hint once more, without breaking the prefix cache. If this happens often, confirm `toolPolicy` is `'dsh-owned'` (the default AGY agent + ACP responder already keeps built-ins on the deny path; the `dsh-agy-mcp-executor` preset template remains as a fallback).

### 3. Why can't `agy` see DSH's skills directory?

Check the two discovery paths:
1. **Global skills (`~/.agents/skills`):** on enable the plugin calls `ensureAgyGlobalSkills()` to idempotently write `{"path": "~/.agents/skills"}` into `~/.gemini/config/skills.json` without overwriting existing entries. If that file was hand-corrupted (not a valid JSON object, or missing the `entries` array), the plugin will not force-overwrite it and logs `could not ensure AGY global skills config` in the DSH log; fix or delete the broken file and restart the host to rebuild it.
2. **Project skills (`<workspace>/.agents/skills`):** AGY natively discovers project skills only when its `cwd` is the workspace. The ACP argv is fixed to `agy acp --stdio` with no `--disable-slash-commands`-style switch; a `dsh-owned` session's `cwd` is `<DSH_HOME>/agy-cli/session-cwd`, so project skills are not discovered by AGY in the session cwd — workspace skills are carried by the DSH host side through prompts and tools.

### 4. What are the `history` image placeholders?

- **Mechanism:** with `imageInput: 'experimental'`, only images attached to the **current turn's new messages** are staged, and the default agent reads them via `view_file` (the responder allows `read_file` / `view_file` only inside the session's `additionalDirectories` staging directories). Images from earlier turns are not copied again every turn and no longer lock plain-text follow-ups into image-inspection mode.
- **Placeholder format:** historical images are materialized into the stable cache `<DSH_HOME>/agy-cli/image-cache` (14-day retention by default) and replaced in history context with plain-text placeholders:
  - When cached: `[IMAGE_ATTACHMENT file=<abs path> media_type=<type> width=<w> height=<h> earlier_turn=cached]` — the model can still read that path on demand if it really needs to revisit an earlier image;
  - When an earlier attachment has expired, was deleted, or is unsupported: `[IMAGE_ATTACHMENT media_type=<type> width=<w> height=<h> earlier_turn=unavailable]` — only that image is marked unavailable and the rest of the conversation keeps going.

---

## Development

```powershell
npm ci --ignore-scripts
npm run typecheck
npm test        # full tsc build + test suite
npm run verify  # typecheck + test + npm pack --dry-run
npm run agy:pin # check the installed agy build: 0 in sync / 1 drifted / 2 unreadable
```

---

## Appendix: baseline support and compatibility

| Item | Current status |
|---|---|
| Transport | ACP only: `agy acp --stdio`, one child per turn, continued within a session via `session/resume` (`src/acp/`); print / stream-json / persistent are retired |
| Models | Discovered at runtime from `agy models` (`src/agy/models.ts`); no hidden list — discovered means shown |
| Reasoning effort | Effort sets discovered from `agy models`; under ACP sent via `session/set_config_option`; nothing set when a model advertises none (`src/provider/agy.ts`) |
| Platform | Windows only (Windows Credential Manager, `taskkill /T`, console-free launcher) |
| Host version | DSH `^0.3.0-rc.5` (Node `>= 20`); AGY verified baseline 1.5.28 (`PINNED_AGY_VERSION`) |
| Credentials | Uses the locally signed-in official AGY CLI quota; no API key required |
| License | MIT (original copyright and full Git history preserved) |

## Further reading

- [docs/dsh-provider-contract.md](docs/dsh-provider-contract.md): contract details between the provider and the DSH host.
- [docs/tool-capability-matrix.md](docs/tool-capability-matrix.md): tool capability matrix; the 0.6/0.7 decisions at the top are historical records, while the current ACP boundary is in the top section and this README.
- [docs/installation.md](docs/installation.md): installation and troubleshooting notes from the 0.10 era; several fields (`transport`, `agent: deepseek-proxy`, `--disable-slash-commands`, the DSH 0.2 baseline) were superseded by 0.20.0 — use this README for installation and configuration.
