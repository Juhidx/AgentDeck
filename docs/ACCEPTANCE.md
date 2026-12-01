# AgentDeck Verification & Acceptance Contract

This document tracks what SOL 6.2 has already completed and verified, lists concrete defects found in the codebase audit to fix immediately, and defines objective **pass/fail acceptance gates** for each remaining milestone.

---

## 1. Current Implementation Audit Snapshot

**Already completed & well-tested by SOL 6.2** (35 `node:test` cases across 7 suites + `test/vscode-smoke.cjs`):
- Strict TypeScript dual-entry scaffold (`src/shared/`, `src/runtime/`, `src/extension/`, `media/`), VSIX + runtime tarball packaging.
- Stable per-user launcher (`~/.agentdeck/launcher.cjs`), hashed immutable releases, 7-day release pruning, version-downgrade guard.
- Resilient Windows file primitives (`files.ts`: `fs.link` fallback on restricted FS, `renameWithRetry` on `EPERM`/`EACCES`/`EBUSY`) and directory-rename locks (`locks.ts`) with dead-PID recovery.
- Safe hook migration (`plan` / `apply` / `remove` / `rollback`, base64 backups, concurrent-edit guard) for **Codex**, **Claude Code** (including `substart`/`subdone`), **Cursor** (user + `--workspace`), and **Kimi Code** (BOM/CRLF/comment-preserving TOML via vendored `smol-toml`).
- Shared Codex rollout quota reader (`mtime` sorting, progressive `256KB → 1MB → 8MB` tail, `Reset due` summary) and passive zero-credential Claude `statusLine` collector.
- Shared alert store (`alerts.json`), router (Claude 3s permission coalescing, min turn duration, editor focus lease), detached OS toast delivery, and detached `watch-quota-resets` scheduler.
- Live session projection (`sessions.ts`), nested subagent tree, and sanitized chat titles (`session-titles.ts`).

---

## 2. Immediate Audit Fixes Required (Milestone A — Before Adding New Providers)

Fix these concrete defects discovered in the current codebase before building new subsystems on top of them:

| ID | Severity | Location | Concrete Defect | Acceptance Test |
| :--- | :--- | :--- | :--- | :--- |
| **A1** | `BLOCKER` | `src/extension/extension.ts:79`, `src/runtime/install.ts:139-145` | `syncInstalledRuntime()` exits immediately when no runtime is installed yet; VSIX-only users never get `launcher.cjs` or detached watchers. | Installing VSIX on a clean `AGENTDECK_HOME` detects standalone Node (or prompts cleanly), installs `launcher.cjs` + `current.json`, and `agentdeck uninstall` / `agentDeck.uninstall` cleanly removes owned hooks/MCP entries. |
| **A2** | `BLOCKER` | `src/runtime/alerts/desktop.ts:13-19` | `queueDesktopAlert()` spawns `process.execPath`, which inside VS Code extension host is `Code.exe` (spawns a rogue VS Code window!). | `queueDesktopAlert()` resolves `installedRuntime(home).node` + `launcherPath(home)` (never raw Electron `process.execPath`); test asserts Electron-like `process.execPath` is rejected/bypassed. |
| **A3** | `BLOCKER` | `src/runtime/quota-cache.ts:25`, `claude-quotas.ts:12`, `quota-resets.ts:52,59` | Caches and window-reset schedules are keyed only by `hash(providerHome)`, colliding when switching accounts inside the same `~/.codex` or `~/.claude`. | Key caches & `ScheduledQuotaReset` by `(provider, profileHash, accountId)`: preserve/fallback-read `{provider}-{profileHash}.json` for `accountId === 'default'`, use `{provider}-{profileHash}-{accountId}.json` for named accounts; switching accounts preserves independent caches/schedules. |
| **A4** | `BLOCKER` | `src/extension/activity.ts:94,149-157`, `src/runtime/event-store.ts:29`, `files.ts:57-58` | Polling NTFS directory `lstat(events/)` can miss events published within the same 15.6ms tick as `.tmp` creation. | Add optional `tempDir` to `writeAtomically()` (keeping default `dirname(path)` to avoid cross-drive `EXDEV` on Windows!), stage `events/` temp files in `AGENTDECK_HOME/.tmp/`, and atomically write a lock-free unique token (`${Date.now()}-${randomUUID()}`) to `events/.seq` after publish; `ActivityPanel` watches `.seq`. |
| **A5** | `BLOCKER` | `src/runtime/event-store.ts:21`, `src/runtime/alerts/router.ts:53` | Non-tool events on multi-turn subagents without `turnId` hash `[..., parentSessionId, ..., undefined]`, silently dropping 2nd+ turns/alerts for 7 days. | Test sends two `Stop` events (without `turnId`) on the same subagent; both are stored and alerted independently. `SubagentStart`/`SubagentStop` still deduplicate cleanly. |
| **A6** | `HIGH` | `src/runtime/locks.ts:20-32` | On attempt 2 contention, raw `EPERM`/`EEXIST` escapes instead of `LockBusyError`, breaking retry loops in `alerts/store.ts`, `quota-resets.ts`, `claude-quotas.ts`. | Contended lock exhaustion always throws `LockBusyError`; callers retry with jittered backoff without failing spuriously. |
| **A7** | `HIGH` | `src/runtime/live.ts:6`, `alerts/router.ts:75` | `readSessions()` reads only latest 300 events and `turnDuration()` only latest 100 — one chatty session evicts active/24h-silent sessions and breaks `minimumDurationSeconds`. | Store per-session projections in `~/.agentdeck/sessions/{sha256(provider:sessionId)}.json` (no global index lock!); test fires 350 `PostToolUse` events on session A and verifies active session B + its turn duration remain intact. |
| **A8** | `HIGH` | `src/runtime/session-titles.ts:17,40-116`, `package.json:50`, `docs/HOOK-MIGRATION.md:65`, `test/activity.test.cjs`, `test/vscode-smoke.cjs` | Chat titles default `false`; Codex `response_item` prompts ignored; leading `<system-reminder>`/`<environment_context>` discards entire prompt; misses `<ide_opened_file>`/`<permissions instructions>`; rescans 30 Codex day folders + all Claude dirs every 5s. | Flip `agentDeck.live.showChatTitles` default to **`true`** (opt-out) and update `package.json:50`, `docs/HOOK-MIGRATION.md:65`, `test/activity.test.cjs`, and `test/vscode-smoke.cjs` accordingly; strip leading wrapper tags before extracting text; parse Codex `response_item` + `event_msg`; cache transcript lookups **strictly in-memory** (never on disk!); redact JWT/`AIza`/`AKIA`/`xox*`. |
| **A9** | `HIGH` | `src/runtime/hooks/legacy.ts`, `src/runtime/hooks/adapter.ts` (`GroupedJsonHookAdapter.planConfig`), `src/runtime/hooks/cursor.ts`, `src/runtime/hooks/kimi.ts` | Legacy matcher misses double-quoted Windows node paths (`"C:\Program Files\nodejs\node.exe"`) and unquoted POSIX Notifier paths; re-applying hooks reorders arrays (breaking Codex `[hooks.state]` trust hash). | Token-based legacy matching in `LegacyHookMatcher` handles double/single/unquoted node paths; idempotent re-apply keeps AgentDeck's existing array index unchanged when already present. |
| **A10** | `HIGH` | `src/runtime/quota-reset-watcher.ts:33-74`, `quota-resets.ts:59` | Watcher loops forever after alerts disabled, crashes on transient I/O, blocks sibling alerts during 8s delivery, and duplicates alerts on 1–2s `resets_in_seconds` jitter. | Watcher checks `alerts.json` settings each cycle and exits when disabled; transient read errors retry; delivery spawns non-blockingly; `resetsAt` bucketed to 60s window for dedupe; fires for all tracked saved accounts with optional masked `accountLabel`. |
| **A11** | `HIGH` | `package.json:32-40,92`, `src/runtime/install.ts:81-101`, `THIRD-PARTY-NOTICES.md` | `npm run build` does not clean `dist/`; vendored `smol-toml` (BSD-3-Clause) and upstream MIT notices missing from root/VSIX/runtime releases. | `npm run build` cleans compiled `dist/` subtrees; add `THIRD-PARTY-NOTICES.md` to repo & `package.json#files`; verify `LICENSE`, `THIRD-PARTY-NOTICES.md`, and `dist/runtime/vendor/smol-toml/LICENSE` exist in VSIX, `.tgz`, AND `~/.agentdeck/runtime/releases/{sha256}/`. |
| **A12a** | `MEDIUM` | `src/runtime/focus.ts:55-56`, `src/extension/focus.ts:32-40` | Focus `age >= 0` fails on `-1ms` NTFS clock skew; 3s `fsync`+rename churn in every open VS Code window. | Allow `-2000ms <= age <= maxFocusAge`; cache `suppressWhenEditorFocused` and use `utimes` on existing per-window lease file. |
| **A12b** | `MEDIUM` | `src/runtime/input.ts:1-12` | Unbounded `for await` on `process.stdin` can hang Codex `SessionEnd`/`Interrupt` past its 3s hard timeout. | Add bounded stdin timeout (`1500ms` default, `1000ms` for 3s-capped hooks); test hanging pipe exits neutrally within budget. |
| **A12c** | `MEDIUM` | `src/runtime/command-line.ts:18-26`, `src/runtime/hooks/cursor.ts`, `src/runtime/hooks/kimi.ts`, `claude-statusline.ts:38` | Windows `powershell.exe -EncodedCommand` wrapper adds ~250–600ms CLR startup overhead on every hook call. | Prefer direct argv or native Windows quoting wherever safe, reserving PowerShell encoding only where mixed-shell quoting requires it. |
| **A12d** | `MEDIUM` | `src/runtime/claude-quotas.ts:36,88-89` | `resets_at` assumes epoch seconds only (rejects ISO strings & epoch ms); stale windows linger if Claude stops reporting one window. | Normalize ISO strings, epoch seconds, and epoch milliseconds; expire/replace stale windows cleanly. |
| **A12e** | `MEDIUM` | `src/runtime/alerts/desktop.ts:47` | Hardcoded `/usr/bin/notify-send` fails on NixOS/Homebrew/non-standard Linux `PATH`. | Resolve `notify-send` via `PATH` with `/usr/bin/notify-send` fallback. |
| **A12f** | `MEDIUM` | `src/runtime/rollouts.ts:26` | Counts empty day folders toward `dayLimit = 7`. | Increment `days` only when a day folder contains at least one `rollout-*.jsonl` file. |
| **A12g** | `MEDIUM` | `src/runtime/session-titles.ts:17` | `supportsTitle` regex excludes `.` and `:`, disagreeing with `eventIdentifier`. | Align `supportsTitle` sessionId regex with `eventIdentifier` (`src/shared/events.ts:16`). |

---

## 3. Milestone Acceptance Gates (Remaining Work)

### Milestone B — Complete Quota, Context, Pace & Usage Limit Reset Grants
- **Antigravity collector**: Discovers local Antigravity/`agy` hub (using safe Windows `.cmd`/`.bat` `cmd.exe /d /s /c` invocation with metacharacter rejection), parses Gemini (5h + Weekly) and Claude/GPT (5h + Weekly) quotas, reads local transcript context + 10 most recent conversations with sanitized titles via unified `src/runtime/sources/antigravity-source.ts`.
- **GitHub Copilot collector**: Resolves auth via VS Code GitHub sign-in → `gh` → local config; parses Premium quota (`used`, `limit`, `resetsAt`) and degrades cleanly (`auth-required` / `unavailable`) without errors.
- **Codex & Claude enrichments**:
  - Codex: extracts active context window + 10 recent conversations via unified `src/runtime/sources/codex-source.ts`; opt-in `agentDeck.codex.fetchResetGrants` fetches ChatGPT `UsageResetGrant[]` sorted soonest-expiring first, hiding cleanly when off or empty.
  - Claude Code: keeps passive `statusLine` always working; opt-in `agentDeck.claudeCode.fetchUsageLimits` fetches OAuth 5h/7d usage + `UsageResetGrant[]` (**strictly read-only on Claude's token** — never refreshing/mutating it; includes read-only `curl` fallback on Anthropic JA3/JA4 `403` and default-profile-only macOS Keychain scoping) and merges cleanly with statusline context.
- **Pace & History**: Rolling bounded history (`quotas/history/`, 180d boundary-preserving compaction) computes window elapsed % (pace tick), burn rate (`%/hr` only when `>=2` samples & `>=5m` elapsed; `<=0` shows `"Stable at current pace"`, with staleness withdrawal & counter-drop discontinuity reset), and forecast (`lasts until the reset` vs `runs out in X`), plus cycle-deduplicated `lowQuota` alerts.
- **Unified Polling & Command Contract**: Single window scheduler pauses when unfocused (`pauseWhenUnfocused`), re-reads at window reset deadlines with backoff, deduplicates across 2+ VS Code windows via shared cache TTL + lock, and keeps `agentDeck.refresh` returning `CodexQuotaSnapshot` (preserving `test/vscode-smoke.cjs`) while exposing `agentDeck.refreshAll` for full multi-provider refresh.
- **Pass criteria**: Mocked unit tests for all 4 quota providers + Cursor/Kimi graceful rows; zero network calls when opt-ins are off; multi-window contention test proves only 1 collector invocation runs.

### Milestone C — Multi-Account Management (Codex, Claude Code, Antigravity)
- **Vault & Switching**: Isolated per-provider vault under `~/.agentdeck/accounts/{provider}/` with Windows-safe backup names (`YYYYMMDDTHHMMSSZ-{shortId}.json`, keep newest 10) and Diagnostics warning if `AGENTDECK_HOME` is outside the user's profile on Windows. Atomic credential swaps with automatic pre-switch backup and rollback on failure for Codex (`auth.json`), Claude Code (`.credentials.json` on Windows/Linux + macOS Keychain adapter or explicit unsupported diagnostic), and Antigravity.
- **Features**: Add via OAuth / sign-in, import current active credential, import legacy `Codex Accounts Manager` backups/shared JSON, `Refresh All` quotas across saved accounts, optional **Codex-only** background token refresh, opt-in auto-switch on low 5h/weekly remaining quota with temporary lock duration, and Codex desktop app restart modes (`off` / `manual` / `auto`).
- **Cutover & Security**: Detects active `wannanbigpig.codex-accounts-manager` via `vscode.extensions.getExtension(...)` in Diagnostics and warns before enabling auto-switch; test verifies zero raw tokens appear in `events/`, `alerts.json`, `sessions/`, `quotas/`, or diagnostics output.
- **Pass criteria**: Fixture tests cover import, atomic switch, corrupted-target abort, failed-write rollback, auto-switch threshold ranking, lock suppression, backup retention cap, and zero-token-leakage grep assertions.

### Milestone D — Antigravity Hooks, `~/.fleet` Interop & Unified Live Correlation
- **Antigravity Hooks**: `agentdeck hooks plan|apply|remove|rollback antigravity` writes into the owned **`"agentdeck"`** namespace in `~/.gemini/config/hooks.json` (and workspace `.agents/hooks.json` when selected), `--replace-legacy` cleans legacy `"snitch"` / Notifier handlers while preserving `PreInvocation` and unrelated namespaces, and deduplicates when both scopes fire.
- **Log Readers & `~/.fleet`**: Reads existing `~/.fleet/jobs/` (`FLEET_DIR`), Antigravity `AgyFeed` subagents (without duplicating hook rows), and Codex forked-rollout subagents (preserving `ordinal: 0` subagent `session_meta` against `ordinal: 1` parent `session_meta`).
- **Correlation**: Live session rows surface `last` + `trail` (up to 5 prior actions = 6 total), `projectLabel` (basename only), `contextPercent`, and masked `accountLabel`, and support `Remove this row` dismissal.
- **Pass criteria**: Fixture tests verify zero duplicate subagent rows for Antigravity and Codex forked rollouts, preserved `~/.fleet` compatibility, and real chat titles across Antigravity, Codex, and Claude Code.

### Milestone E — Frenemy 5-CLI MCP Runtime & Durable No-Kill Workers (`Relay`)
- **All 5 CLI Adapters**: Stdio MCP servers via `launcher.cjs mcp {codex|claude|agy|copilot|kimi}` with per-call `model` and `reasoning_effort` overrides, Copilot piped-stdin support + best-effort MCP `notify` tool, and Kimi upgraded to full durable async parity.
- **No-Kill Supervision Contract**:
  - `*_start` / `*_write_start` default to `timeout_seconds = 0` (no watchdog kill) and `maxSilenceS = 86400` (24h).
  - Detached runner survives MCP client disconnect/timeout and VS Code close; uses non-breakaway Windows Job Object cached **once** under `~/.agentdeck/bin/windows-job-supervisor-{hash}.exe` (compiled on-demand via built-in .NET `csc.exe`, zero `node-gyp`) on Windows and `-pgid` process group on POSIX.
  - Durable jobs write `{ jobId, workdir, durableRunDir }` discovery pointers into `~/.fleet/jobs/` so the `Relay` tab works across any open VS Code workspace.
  - `crew_job_apply` refuses to apply unless `quiescence.state === 'verified_stopped'`, files are within `allowed_files`, and original files have not drifted.
  - Durable job completion/failure routes through the unified Alert Router (`relayJob` category, deduplicated by `(jobId, status)`).
- **MCP Migration**: `agentdeck mcp plan|apply|remove|rollback` migrates legacy Frenemy MCP registrations in `~/.codex/config.toml` and equivalent Claude/Antigravity/Copilot/Kimi configs to `launcher.cjs` while preserving unrelated servers.
- **Pass criteria**: Automated tests verify a silent detached worker survives parent MCP exit, `cancel` terminates the entire child process tree, `crew_job_apply` rejects active workers / out-of-scope edits / drifted files, cross-workspace discovery finds the job, and completion fires exactly one `relayJob` alert.

### Milestone F — Option B UI Parity, Status Bar & First-Run Import
- Implements all visual components, tokens, interactions, and states specified in `docs/UI-DESIGN.md` and `docs/mockups/*.jpg`:
  - Immediate non-blocking `init` RPC flush followed by incremental `*:update` messages.
  - All 6 providers in `Quotas` rendering **one independent, collapsible card per saved account** (e.g., 2x Codex cards, 2x Antigravity cards, 2x Claude Code cards — zero account-hiding dropdowns!) with live 5h/weekly bars, vertical pace ticks, hover tooltips, Usage Limit Reset Grants dropdown, 10-conv Context dropdown on active cards, one-click `Switch` on non-active cards, and `Accounts` drawer for Add/Import/Lock/Auto-Switch/Backup.
  - Background refresh keeps **all saved accounts** updated (so accounts used in another browser/device remain live in `Quotas` and the status bar hover tooltip at all times).
  - All 6 providers in `Live` (chips, real chat titles, context/account badges, nested subagents, action trail drawer, `Remove this row`).
  - Instant-save `Alerts` toggles (all 7 categories) + filterable history + pinned bottom alert strip.
  - `Relay` tab (5-CLI MCP health pills, quota-aware advisory banner, durable job cards with log tail / quiescence / Cancel / Diff / Apply).
  - Unified Status Bar (`agentDeck.quotas`, threshold colors, scoped `MarkdownString.isTrusted = { enabledCommands: [...] }` hover tooltip with escaped labels, live count, mute icon) + adjacent optional Context Window item (`agentDeck.contextWindow`).
  - One-shot non-destructive first-run import of `quotaNexus.*` settings & history (guarded by `globalState` migration marker so user-edited `agentDeck.*` values are never overwritten) + Diagnostics view reporting missing/unsupported capabilities and active legacy/coexisting extensions (`kamalpulaparthi.notifier`, `quota-nexus.quota-nexus`, `local.snitch`, `wannanbigpig.codex-accounts-manager`, and `growthjack.claude-code-usage` — specifically flagging duplicate log scanning & Claude OAuth token write-back conflicts, matched defensively by extension ID or `packageJSON.name`). Reserve the compact `Deep Usage` sidebar header button & card-footer link hook cleanly for Milestone H.
- **Pass criteria**: Webview DOM/RPC tests cover all 4 tabs, every error/empty/opt-in-off/reset-due state, instant alert toggle revert-on-error, Markdown escaping on untrusted account labels, ARIA/keyboard navigation, and VS Code extension-host smoke test (`test/vscode-smoke.cjs`) passes.

### Milestone G — CI, Hook Latency & Release Verification
- **Hook Latency Check**: Benchmark hook dispatcher (`codex`, `claude`, `cursor`, `kimi`, `antigravity` beat events) on Windows & POSIX targeting `<150ms` median.
- **CI Pipeline**: Runs clean `npm run typecheck`, `npm test`, `npm run package:vsix`, `npm run package:runtime`, and asserts `LICENSE`, `THIRD-PARTY-NOTICES.md`, and `dist/runtime/vendor/smol-toml/LICENSE` exist in repo, VSIX, runtime tarball, and staged `~/.agentdeck/runtime/releases/{sha256}/`.
- **End-to-End Smoke**:
  - Verify desktop notification & window-reset alert delivery with **VS Code completely closed**.
  - Verify VSIX upgrade atomically updates runtime behind `launcher.cjs` without altering any provider hook file.
  - Verify zero mutations to real `~/.agentdeck`, `~/.codex`, `~/.claude`, `~/.gemini`, `~/.cursor`, `~/.kimi-code`, `~/.fleet`, or `~/.vscode` during test runs.

### Milestone H — Deep Usage Analytics & Historical Insights (`Claude Code Usage 2.5.2` Parity)
- **H1 — Unified UTC-Hour Engine, Pricing & Standalone CLI**:
  - OOP subsystem in `src/runtime/analytics/` (`UsageAnalyticsCollector` → `IncrementalLogAnalyticsCollector` / `HookActivityAnalyticsCollector`, `UsageAnalyticsRegistry`, `UsageAnalyticsCoordinator`, `PricingCatalog`, `AnalyticsWorkerClient`) sharing `src/runtime/sources/{codex,claude,antigravity}-source.ts`.
  - Timezone-agnostic `{provider}-{homeHash}.index.json` under `~/.agentdeck/analytics/` (zero `{tzHash}` rebuilds, zero separate 30d sidecar, atomic writes + locks, `salt.key` HMAC handles, `lstat` concurrency `8`).
  - Full `agentdeck analytics ...` CLI usable with VS Code closed.
- **H2 — Full-Width Editor Explorer & Core Depth**:
  - Singleton Main Editor `WebviewPanel` (`"AgentDeck: Usage Analytics"`, `src/extension/analytics-panel.ts`, `media/analytics/*`), reveal-or-create from sidebar header icon / card footer `Deep Usage ↗` link / status bar tooltip / Command Palette, visibility pause, deterministic disposal on `Ctrl+W`, and `WebviewPanelSerializer`.
  - Views: **Today (24h)**, **30 Days** (zero-I/O click-to-hour), **All Time** (Month → Day → Hour + Weekly API-Equivalent Value aligned to `quotas/history/`), **Sessions**, **Projects** (+ 30/90d Matrix with Antigravity hook-session `projectLabel` join), and **Data & Settings** (value-free local inventory + Rebuild / Clear).
- **H3 — 6-Provider Parity, Insights, Opt-In BYOK Advice, Compare, Exports & Vector Milestones**:
  - Graceful degraded views for **Copilot**, **Cursor**, and **Kimi** (never fabricating tokens/costs).
  - `UsageInsightEngine` (Codex's 5 deterministic numeric rules + paste constraints; Claude's numeric Content Attribution, cache-churn, cache warmth TTL, active hours, skill ROI, numeric-first Costliest Turns, Branches & Workflows; opt-in Usage Diagnostics).
  - Separate **`enableScripts: false`** `ConversationViewer` (opt-in, 10-round cap, secret-redacted).
  - Opt-in **BYOK AI Advice & Usage Optimizer** (`AdviceOrchestrator`, default OFF, `WeakMap`-sealed exact preview bytes, `SecretStorage`-only key, local feedback/snooze/comparable-task pairing).
  - Non-summing **Compare**, preview-first **SvgArtifactExporter** (Combined Activity Heatmap, stacked-panel Amount Heatmap, Share Card, Markdown/CSV/JSON with post-write byte read-back + optional explicit `public_repo` GitHub publish), and optional lightweight **programmatic vector SVG Local Milestones** (`enableAchievements`, zero raster PNG assets).
- **H4 — Zstd Archive Support, Benchmarks & Release Verification**:
  - Native Node `>=22.15` Codex `.jsonl.zst` support (RFC 8878 18-byte header validation, hard size caps, graceful Node `20.x` fallback + optional standalone-Node delegation when Electron lacks Zstd).
  - Scroll-preserving live DOM patching (`120ms`/`500ms`), large-corpus streaming benchmarks, Axe/ARIA keyboard verification, and `test/vscode-smoke.cjs` Deep Explorer coverage.
- **Pass criteria**:
  1. **Sidebar isolation**: Opening the `Quotas` sidebar executes `0` `UsageAnalyticsCoordinator` calls and adds `0px` vertical card height / `0` `<svg>` charts to the sidebar.
  2. **Accounting honesty**: Claude `(messageId, requestId)` dedup + `5m`/`1h` TTL pricing; Codex `last_token_usage` (excluding active-context `total_tokens`), `cachedInput ⊆ input`, `reasoning ⊆ output`, fork-prefix lineage dedup, unknown models unpriced (`pricingCoverage < 1`); Antigravity `inputTotal = input_tokens + cache_read_tokens`, `step_index` last-wins, `>=99.5%` saturated pools excluded from Weekly Value; Compare never sums cross-provider USD or quotas.
  3. **Warm zero-read & timezone agility**: Unchanged 500-file fixture reads `0` JSONL body bytes; switching `preferences.timeZone` re-projects all scopes with `0` source re-reads; mid-backfill cancel leaves last atomic checkpoint intact.
  4. **Zero-leakage & strict security**: Recursive grep over `AGENTDECK_HOME/analytics/` and exported SVGs asserts `0` raw prompts, secrets, emails, or full paths; Claude credentials stay strictly read-only (`mtime`/bytes untouched); BYOK send rejects modified consent/payloads; `ConversationViewer` enforces `enableScripts: false`; Explorer passes strict CSP (`default-src 'none'`).
  5. **Packaging & attribution**: `dist/runtime/analytics/worker.js` and GrowthJack MIT attribution (`THIRD-PARTY-NOTICES.md`) appear in repo, VSIX, runtime tarball, and staged `~/.agentdeck/runtime/releases/{sha256}/`, with zero raster PNG emblems bundled.
