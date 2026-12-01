# AgentDeck Software Architecture

This document defines the unified target architecture for **AgentDeck** (`D:\Projects\AgentDeck`) so SOL 6.2 can extend the existing TypeScript scaffold cleanly without contradicting working contracts or bolting four separate extensions together.

> **Design rule:** Preserve SOL 6.2's strict TypeScript (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`), vanilla ES2022 webview DOM/CSS, `node:test` suite, and zero-runtime-dependency discipline (only narrowly justified vendored helpers: `smol-toml` and Frenemy 2.0.0's minimal C# Windows Job Object supervisor compiled on-demand via built-in .NET `csc.exe`, zero `node-gyp`).

---

## 1. Terminology Disambiguation (Mandatory)

To prevent naming collisions across schemas, settings, alerts, and UI copy, use these exact terms everywhere:

| Term | Meaning | Canonical Key / Storage | Example |
| :--- | :--- | :--- | :--- |
| **Window Reset** (`WindowResetSchedule`) | The automatic periodic rollover of a provider's 5-hour or weekly quota bucket, plus the optional desktop alert when that deadline arrives. | `~/.agentdeck/quota-resets.json` · alert category & setting key **`quotaReset`** (preserved verbatim for backward compat with `alerts.json` & existing tests) | `"5-hour window reached its scheduled reset"` |
| **Usage Limit Reset Grant** (`UsageResetGrant`) | A redeemable voucher/coupon granted by Codex or Claude Code that resets a 5-hour/weekly limit on demand, with an expiration timestamp. **Read-only — never auto-redeemed.** | Inside provider quota snapshot `resetGrants[]` · UI label `"Usage limit resets"` | `"Full reset (Weekly + 5 hr) · Expires Dec 13, 2026, 12:58 AM GMT+2"` |
| **Account Profile** (`AccountRecord`) | One saved login identity for a multi-account provider (`codex`, `claude`, `antigravity`). | `~/.agentdeck/accounts/{provider}/` | `"Juho (Work)"` (`acct_...`) |
| **Provider Home** (`profileHash`) | SHA-256 hash of the resolved provider config dir (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, etc., or `'default'` when no per-profile dir exists). | Used with `accountId` to key caches & reset schedules | `codex-{profileHash}.json` (`default`) or `codex-{profileHash}-{accountId}.json` |
| **Live Session** (`LiveSession`) | A user-facing parent chat or nested subagent session tracked from hooks, local log readers, or `~/.fleet`. | `~/.agentdeck/sessions/{hash}.json` + `~/.fleet/jobs/` | `"Implement AgentDeck hook migration"` |
| **Durable Relay Job** (`DurableJob`) | An independently supervised cross-agent delegation run (`*_start` / `*_write_start`) with `timeout_seconds = 0` default and `verified_stopped` quiescence. | `{project}/.worker-state/durable-jobs/` + `~/.fleet/jobs/` discovery pointer | `agy → codex work [gpt-6.2-sol · high]` |

---

## 2. Layer Boundaries & Dependency Direction

AgentDeck has **two entry points** (`extension` and `runtime`) sharing pure domain code (`shared`). The companion runtime **must remain 100% usable with VS Code closed**.

```mermaid
flowchart TD
  subgraph EXT["VS Code Extension (src/extension + media)"]
    EX_MAIN["extension.ts (activation, status bar, commands)"]
    EX_DASH["dashboard.ts + activity.ts (Webview RPC)"]
    EX_FOCUS["focus.ts (Editor focus lease)"]
    EX_WEB["media/ (Option B Tabbed Webview DOM and CSS)"]
    EX_WEB <-->|"Typed RPC envelopes"| EX_DASH
    EX_MAIN --> EX_DASH
    EX_MAIN --> EX_FOCUS
  end

  subgraph RT["Companion Node.js Runtime (src/runtime, Node >=20)"]
    RT_CLI["cli.ts + launcher.cjs (stable per-user entry)"]
    RT_HOOKS["hooks/ (Codex, Claude, Antigravity, Cursor, Kimi)"]
    RT_QUOTA["quotas/ (Codex, Claude, Antigravity, Copilot, Pace and History)"]
    RT_ACCTS["accounts/ (Codex, Claude, Antigravity vault and auto-switch)"]
    RT_LIVE["live/ (Per-session state, In-memory titles, Fleet, Log readers)"]
    RT_ALERTS["alerts/ (Unified router, store, detached OS delivery)"]
    RT_RELAY["relay/ (5-CLI stdio MCP, Durable no-kill supervisor, Workspaces)"]
    RT_CORE["Core (files.ts, locks.ts, paths.ts, install.ts)"]
  end

  subgraph SH["Pure Shared Domain (src/shared — zero vscode, zero fs)"]
    SH_TYPES["events.ts · sessions.ts · quotas.ts · alerts.ts · accounts.ts · relay.ts · rpc.ts"]
  end

  EX_MAIN --> RT_QUOTA
  EX_MAIN --> RT_ACCTS
  EX_DASH --> RT_LIVE
  EX_DASH --> RT_ALERTS
  EX_DASH --> RT_RELAY
  EX_MAIN --> RT_CORE
  EX_FOCUS --> RT_CORE

  RT_CLI --> RT_HOOKS
  RT_CLI --> RT_QUOTA
  RT_CLI --> RT_ACCTS
  RT_CLI --> RT_LIVE
  RT_CLI --> RT_ALERTS
  RT_CLI --> RT_RELAY
  RT_HOOKS --> RT_LIVE
  RT_HOOKS --> RT_ALERTS
  RT_QUOTA --> RT_ALERTS
  RT_ACCTS --> RT_QUOTA
  RT_ACCTS --> RT_ALERTS
  RT_RELAY --> RT_LIVE
  RT_RELAY --> RT_ALERTS

  EXT --> SH
  RT --> SH
```

### Hard Boundary Rules
1. `src/shared/` **never** imports `vscode`, `node:fs`, `node:child_process`, or OS APIs.
2. `src/runtime/` **never** imports `vscode`. Whenever any code spawns a detached background process (`deliver-alert`, `watch-quota-resets`, `durable-runner`), it **must** spawn the standalone Node executable via `installedRuntime(home).node` + `launcherPath(home)` — **never `process.execPath`** (which inside VS Code is Electron / `Code.exe`).
3. **One provider reader per data source**: One Codex rollout reader feeds quotas, context (up to 10 recent sessions), chat titles, and forked-rollout subagents; one Antigravity reader feeds `agy` hub quotas, transcript context, chat titles, and `AgyFeed` subagents.

### Object-Oriented Provider & Service Architecture (Mandatory)

AgentDeck uses idiomatic, extensible TypeScript OOP for all multi-provider subsystems and stateful runtime/extension services. New code must follow these patterns rather than adding `if (provider === ...)` branches across orchestrators:

| Subsystem | Abstract Base / Interface | Concrete Subclasses | Registry & Coordinating Services |
| :--- | :--- | :--- | :--- |
| **Hooks** (`src/runtime/hooks/`, `[REFERENCE]`) | `HookProviderAdapter` -> `JsonHookAdapter` -> `GroupedJsonHookAdapter` | `CodexHookAdapter`, `ClaudeHookAdapter`, `CursorHookAdapter`, `KimiHookAdapter`, and (Milestone D) `AntigravityHookAdapter extends JsonHookAdapter` | `HookProviderRegistry` (`createDefaultHookRegistry()`), `HookMigrationService`, `HookDispatcher` |
| **Quotas** (`src/runtime/quotas/`, Milestone B) | `QuotaCollector` (shared TTL cache keying, lock deduplication, reset-schedule sync, history sampling) | `CodexQuotaCollector`, `ClaudeQuotaCollector`, `AntigravityQuotaCollector`, `CopilotQuotaCollector` | `QuotaCollectorRegistry`, `QuotaRefreshCoordinator` |
| **Accounts** (`src/runtime/accounts/`, Milestone C) | `AccountVault` (shared redacted index, rolling 10-backup retention, atomic pre-switch backup/rollback, auto-switch policy & lock) | `CodexAccountVault`, `ClaudeAccountVault`, `AntigravityAccountVault` | `AccountVaultRegistry`, `AutoSwitchCoordinator` |
| **Relay** (`src/runtime/relay/`, Milestone E) | `RelayProviderAdapter` (shared durable job lifecycle, quiescence gate, `~/.fleet/jobs/` pointer, alert routing) + `ProcessSupervisor` (`WindowsJobObjectSupervisor` / `PosixProcessGroupSupervisor`) | `CodexRelayAdapter`, `ClaudeRelayAdapter`, `AgyRelayAdapter`, `CopilotRelayAdapter`, `KimiRelayAdapter` | `RelayAdapterRegistry`, `DurableJobRunner`, `McpMigrationService` |

**OOP Design Rules:**
- **Open-Closed extensibility**: Adding a new provider means implementing one concrete adapter subclass and registering it in its registry; orchestrators (`HookMigrationService`, `HookDispatcher`, `cli.ts`, refresh/switch coordinators) dispatch polymorphically.
- **Shallow inheritance + composition**: Limit inheritance to at most 2 levels; compose focused helpers (e.g., `LegacyHookMatcher`, `KimiTomlPlanner`, file/lock stores) where behavior varies orthogonally.
- **Constructor dependency injection**: Stateful services accept collaborators (registries, clocks, streams, stores) via constructor options with production defaults so unit tests can inject fakes without monkey-patching globals.
- **Lazy heavy imports on hot paths**: Adapters must lazy-load heavy optional dependencies (such as `smol-toml`, alert delivery, or network clients) inside the methods that use them — never at module top level — so hook dispatch stays under the `<150ms` budget.
- **Pure shared domain**: Keep `src/shared/` as plain TypeScript interfaces, discriminated unions, and pure helper functions (no ceremonial getter/setter wrapper classes around JSON payloads).

---

## 3. Current-vs-Target Module Map & Canonical Contracts

Statuses reflect the verified codebase audit of `D:\Projects\AgentDeck`: `[DONE]` (implemented & tested), `[EXTEND]` (exists, needs targeted fixes/extensions), `[NEW]` (not yet built).

### `src/shared/` (Pure Types & Projections)
| Module | Status | Responsibility & Canonical Contract |
| :--- | :--- | :--- |
| `events.ts` | `[EXTEND]` | Keep `AgentEvent` strictly sanitized (zero paths, prompts, emails, or tool inputs). Add Antigravity/Copilot prompt helpers. |
| `sessions.ts` | `[EXTEND]` | Keep out-of-order/late-event guards. Extend `LiveSession` with `last` (1 latest action) + `trail` (up to **5 prior actions** = 6 total, never duplicating `last`), `projectLabel` (**workspace basename only**), optional `toolName` (allowlisted tool identifier only, no args/paths), `contextPercent`, `accountLabel`, `source` (`hook \| rollout \| agyfeed \| fleet \| shell`), and `dismissedAt`. |
| `quotas.ts` | `[EXTEND]` | Generalize to `ProviderQuotaSnapshot` across all 6 providers: `provider`, `accountId` (default `'default'`), `profileHash`, `status` (`available \| no-data \| unavailable \| auth-required \| unreadable`), `source` (`rollout \| statusline \| oauth-api \| local-server \| gh-cli \| hook-activity`), `windows[]`, `resetGrants?: UsageResetGrant[]`, `context?: { active, conversations[] /* <=10 */ }`, `observedAt`. Add pure pace/burn-rate helpers (`windowElapsedPercent`, `burnRatePerHour`, `forecast`) and keep `summarizeQuotaWindows`. |
| `alerts.ts` | `[EXTEND]` | Keep **`quotaReset`** as the canonical category & setting key for scheduled 5h/weekly window resets. Add categories **`lowQuota`**, **`autoSwitch`**, **`relayJob`**, plus `snoozedUntil?: string`. Extend `AlertEvent` union with `LowQuotaEvent`, `AutoSwitchEvent`, and `RelayJobEvent` (carrying `provider: Provider`, `route`, `jobId` — do NOT add `'relay'` to `Provider`). |
| `accounts.ts` | `[NEW]` | Pure redacted types: `AccountSummary` (never holds tokens!), `ProviderAccountsState`, `AutoSwitchPolicy`, `DesktopRestartMode` (`off \| manual \| auto`). |
| `relay.ts` | `[NEW]` | Pure types: `McpAdapterStatus`, `DurableJobSummary`, `QuiescenceState`, `QuotaAdvisory`. |
| `rpc.ts` | `[NEW]` | Single discriminated-union Webview ↔ Extension protocol (`ExtensionToWebview` / `WebviewToExtension`). |

### Canonical Alert Event Variants & Deduplication Keys
| Category | `AlertEvent` Variant | Required Fields | Deduplication Key |
| :--- | :--- | :--- | :--- |
| `completion` / `input` / `failure` | `AgentEvent` | `provider, kind, sessionId, sourceEvent, occurredAt, turnId?, toolCallId?, parentSessionId?` | Tool events: `(provider, sessionId, kind, toolCallId)`. Lifecycle-once (`SubagentStart`/`SubagentStop`): `(provider, sessionId, parentSessionId, kind)`. Multi-turn events: `(provider, sessionId, kind, turnId)` (never suppress 2nd turn without `turnId`!). Claude permission overlap: 3s window across `PermissionRequest` & `Notification(permission_prompt)`. |
| `quotaReset` | `QuotaResetEvent` | `kind: 'quota.reset', provider, window, resetsAt, occurredAt, accountId?, accountLabel?` | `(provider, profileHash, accountId, window, bucketedResetsAt /* 60s bucket */)` |
| `lowQuota` | `LowQuotaEvent` | `kind: 'quota.low', provider, accountId, accountLabel?, window, thresholdLeft, usedPercent, resetsAt?, occurredAt` | Once per `(provider, profileHash, accountId, window, bucketedResetsAt, thresholdLeft)` cycle |
| `autoSwitch` | `AutoSwitchEvent` | `kind: 'account.switched', provider, switchId, fromAccountLabel?, toAccountLabel, reason: 'manual' \| 'auto', occurredAt` | Once per `switchId` |
| `relayJob` | `RelayJobEvent` | `kind: 'relay.job', provider, jobId, route, model?, status: 'completed' \| 'failed' \| 'cancelled', durationSeconds?, occurredAt` | Once per `(jobId, status)` |

### `src/runtime/` (Standalone Companion Runtime & CLI)
| Module | Status | Responsibility & Key Fixes |
| :--- | :--- | :--- |
| `files.ts` | `[EXTEND]` | Keep `writeAtomically`, `renameWithRetry`, `readSnapshot`, `RuntimeError`, `errorCodeSuffix`. **Keep default temp staging in `dirname(path)`** (same mount, avoiding cross-drive `EXDEV` on Windows!) and add optional `tempDir?: string` used ONLY for same-home watched dirs (`AGENTDECK_HOME/events/` → `AGENTDECK_HOME/.tmp/`). |
| `locks.ts` | `[EXTEND]` | Always throw `LockBusyError` on contention exhaustion (never leak raw `EPERM`/`EEXIST` past retry loops), add jittered backoff, and guard long-lived leader locks against Windows PID reuse. |
| `paths.ts` | `[EXTEND]` | Keep `codexHome`, `claudeHome`, `cursorHome`, `kimiHome`, `agentDeckHome`; add `fleetDir()` (`FLEET_DIR` or `~/.fleet`) and `antigravityHome()`. |
| `input.ts` | `[EXTEND]` | Add bounded stdin read timeout (`1500ms` default; `1000ms` for 3s-capped hooks). |
| `command-line.ts` | `[EXTEND]` | Avoid wrapping every Windows hook in `powershell.exe -EncodedCommand` (~300–600ms CLR cold start) when direct argv or native quoting works; reserve PowerShell encoding strictly where mixed-shell quoting requires it. |
| `launcher.ts` & `install.ts` | `[EXTEND]` | Keep stable `launcher.cjs` + hashed releases + 7d pruning. Add Antigravity fallback in `launcher.ts`; bundle `LICENSE`, `THIRD-PARTY-NOTICES.md`, and `dist/runtime/vendor/smol-toml/LICENSE` in `readBundle()`; add standalone-Node auto-discovery for VSIX bootstrap; add `agentdeck uninstall`. |
| `event-store.ts` | `[EXTEND]` | Stage temp files in `~/.agentdeck/.tmp/` (same volume as `events/`), publish a **lock-free unique change token** (`${Date.now()}-${randomUUID()}`) atomically to `events/.seq` after storing an event (zero ABA race, zero hot-path lock!), and fix multi-turn subagent dedupe. |
| `live.ts` + `session-store.ts` | `[EXTEND]` / `[NEW]` | Store **one small file per session** (`~/.agentdeck/sessions/{sha256(provider:sessionId)}.json`) so concurrent subagent hooks never contend on a single global index lock and chatty sessions (>300 events) never evict sibling sessions or break `turnDuration()`. Reconcile `~/.fleet/jobs/`, Codex forked rollouts, and Antigravity `AgyFeed`. |
| `session-titles.ts` | `[EXTEND]` | Keep resolved `sessionId → { transcriptPath, mtimeMs, title }` cache **strictly in-memory** (never persist transcript paths or titles on disk under `~/.agentdeck/`!). Strip leading XML/system wrapper blocks (`<environment_context>`, `<system-reminder>`, `<ide_opened_file>`, `<ide_selection>`, `<permissions`, `<collaboration_mode>`, `# AGENTS.md`, `<USER_REQUEST>`) before extracting text; parse Codex `response_item` + `event_msg` and Antigravity `USER_INPUT`; expand secret redaction (`JWT`, `AIza`, `AKIA`, `xox*`, private keys). |
| `hooks/*` | `[EXTEND]` | OOP reference subsystem: `HookProviderAdapter` -> `JsonHookAdapter` -> `GroupedJsonHookAdapter` (`CodexHookAdapter`, `ClaudeHookAdapter`) & `CursorHookAdapter`, plus `KimiHookAdapter`, orchestrated via `HookProviderRegistry`, `HookMigrationService`, and `HookDispatcher`. Remaining work: token-based legacy command matching (supporting double-quoted Windows node paths & unquoted POSIX Notifier paths); preserve AgentDeck's existing array position on idempotent re-apply (don't shift to end and break Codex `[hooks.state]` trust hashes); add `AntigravityHookAdapter extends JsonHookAdapter` (`hooks/antigravity.ts`, registered in `HookProviderRegistry`) using owned `"agentdeck"` namespace while `--replace-legacy` cleans legacy `"snitch"` / Notifier entries and preserves `PreInvocation`; add Copilot best-effort MCP `notify`. |
| `codex.ts`, `sources/codex-source.ts`, `claude-quotas.ts`, `claude-statusline.ts`, `quota-cache.ts` | `[EXTEND]` | Keep caches and reset schedules scoped by `(provider, profileHash, accountId)`. Default account caches use `{provider}-{profileHash}.json`, and named accounts use `{provider}-{profileHash}-{accountId}.json`. The shared Codex source inventories rollouts for Quotas and Live, skips empty day folders, and parses the context readings for up to ten conversations. Keep rolling quota history and pace calculation. Add opt-in Codex and Claude `UsageResetGrant[]` and merge Claude's opt-in read-only OAuth limits with the passive `statusLine` feed. |
| `antigravity.ts`, `copilot.ts` | `[NEW]` | Antigravity local server/`agy` hub discovery, Gemini & Claude/GPT quotas, transcript context (10 convs), `AgyFeed` subagents. Copilot auth chain (VS Code GitHub sign-in → `gh` → local config) & Premium quota collector. |
| `quota-resets.ts`, `quota-reset-watcher.ts` | `[EXTEND]` | Scope by `(provider, profileHash, accountId)`, bucket `resetsAt` to 60s window for jitter dedupe, check alert settings inside loop (exit when disabled), retry transient I/O, fire alerts for all tracked saved accounts (including masked `accountLabel`), and spawn desktop delivery non-blockingly. |
| `alerts/{store,router,desktop}.ts` & `focus.ts` | `[EXTEND]` | Spawn detached `deliver-alert` strictly via `installedRuntime(home).node` + `launcherPath(home)` (never `process.execPath`!); fix multi-turn subagent suppression; add `lowQuota`, `autoSwitch`, `relayJob`, `snoozedUntil`; resolve `notify-send` via `PATH` on Linux; allow `-2000ms` NTFS clock skew in `focus.ts` and use `utimes` on existing lease file instead of 3s `fsync`+rename churn. |
| `accounts/*` | `[NEW]` | Per-provider credential vault (`~/.agentdeck/accounts/{provider}/`), Codex OAuth/import + `Codex Accounts Manager` import + optional Codex-only background token refresh + desktop restart modes, Claude `.credentials.json` atomic swap (plus macOS Keychain adapter or explicit unsupported diagnostic), Antigravity switch/sign-in, opt-in auto-switch + lock duration + rolling 10-backup retention. |
| `relay/*` | `[NEW]` | Unified Frenemy 5-CLI stdio MCP servers (`codex`, `claude`, `agy`, `copilot` piped stdin, `kimi` upgraded to durable parity), per-call `model`/`reasoning_effort`, `timeout_seconds = 0` + 24h silence + non-breakaway Windows Job Object supervisor cached ONCE under `~/.agentdeck/bin/` (compiled on-demand via built-in .NET `csc.exe`) / POSIX PGID, isolated write workspaces + `verified_stopped` quiescence + `crew_job_apply`, `~/.fleet/jobs/` discovery pointers for cross-workspace `Relay` tab visibility, and MCP config migration (`agentdeck mcp ...`). |

### `src/extension/` & `media/`
| Module | Status | Responsibility & Contracts |
| :--- | :--- | :--- |
| `extension.ts` | `[EXTEND]` | VSIX-first-run standalone Node bootstrap + runtime sync; single window-scoped refresh loop (`pauseWhenUnfocused`); legacy extension detection via `vscode.extensions.getExtension(...)` for `kamalpulaparthi.notifier`, `quota-nexus.quota-nexus`, `local.snitch`, `wannanbigpig.codex-accounts-manager`; one-shot non-destructive `quotaNexus.*` import (guarded by migration marker in `globalState`); unified Status Bar (`agentDeck.quotas`) with scoped `MarkdownString.isTrusted = { enabledCommands: [...] }` + optional 2nd `agentDeck.contextWindow` status bar item; keep `agentDeck.refresh` returning the Codex `CodexQuotaSnapshot` (or update `test/vscode-smoke.cjs` explicitly if returning a map — **recommended: keep returning `CodexQuotaSnapshot` from `agentDeck.refresh` and add internal/command `agentDeck.refreshAll` for full-map callers** so existing smoke tests stay green!). |
| `dashboard.ts`, `activity.ts` | `[EXTEND]` | Adopt `src/shared/rpc.ts`, flush `init` immediately from cached/in-memory state (never blocking mount on remote OAuth), watch `events/.seq` token + `~/.fleet`, keep `titles` cache strictly in-memory. |
| `media/*` | `[EXTEND]` | Implement `docs/UI-DESIGN.md` with semantic `--vscode-*` tokens, strict CSP, and full ARIA/keyboard support. |

---

## 4. Canonical On-Disk Layout (`~/.agentdeck/` & `~/.fleet/`)

```text
~/.agentdeck/                                    # AGENTDECK_HOME (0700 on POSIX; warn in Diagnostics if outside user profile on Windows)
├── launcher.cjs                                 # Stable registered path for ALL hooks & MCP servers
├── bin/
│   └── windows-job-supervisor-{hash}.exe        # Cached ONCE per user (compiled on-demand via .NET csc.exe; Windows only)
├── runtime/
│   ├── current.json                             # { version, release (sha256), node }
│   ├── install.lock/                            # Directory mutex (locks.ts)
│   └── releases/{sha256}/                       # Immutable staged releases (7d grace prune)
│       ├── package.json
│       ├── LICENSE
│       ├── THIRD-PARTY-NOTICES.md
│       └── dist/{runtime,shared}/...            # Includes vendor/smol-toml/{index.js,LICENSE}
├── .tmp/                                        # Same-volume staging dir ONLY for AGENTDECK_HOME watched dirs
├── quotas/
│   ├── codex-{profileHash}.json                 # accountId === 'default' (backward-compat with existing files)
│   ├── codex-{profileHash}-{accountId}.json     # Named saved account
│   ├── claude-{profileHash}.json                # accountId === 'default'
│   ├── claude-{profileHash}-{accountId}.json    # Named saved account
│   ├── antigravity-{profileHash}-{accountId}.json
│   ├── copilot-{profileHash}-{accountId}.json
│   └── history/{provider}-{accountId}.jsonl     # Bounded rolling quota samples for pace/burn-rate
├── quota-resets.json                            # Scheduled WindowResetSchedule[] (NOT UsageResetGrant!)
├── quota-reset-watcher.lock/                    # Leader lock for detached watch-quota-resets
├── events/
│   ├── .seq                                     # Lock-free unique change token: "{epochMs}-{uuid}"
│   ├── .retention                               # Pruning stamp (7d / 1000 cap)
│   └── {hash|uuid}.json                         # Strictly sanitized AgentEvent records (NO prompts/paths/tokens)
├── sessions/
│   └── {sha256(provider:sessionId)}.json        # Per-session LiveSession projection (no global lock contention; NO transcript paths)
├── alerts.json                                  # { settings (AlertSettings), history (AlertRecord[<=200]) }
├── editor-focus/
│   └── {pid}-{uuid}.focus                       # Per-window heartbeat (utimes every 3s, 10s TTL, -2s skew tolerance)
├── hook-backups/
│   └── {uuid}.json                              # Base64 pre-edit bytes + post-edit sha256 + mode
└── accounts/                                    # Strictly local; NEVER logged or emitted in events/diagnostics
    ├── codex/
    │   ├── index.json                           # Redacted metadata: accounts[], activeId, policy, lockUntil
    │   ├── secrets/{accountId}.json             # 0600 — auth.json snapshot (optional SecretStorage mirror in VS Code)
    │   └── backups/{YYYYMMDDTHHMMSSZ}-{shortId}.json  # Windows-safe name; keep newest 10
    ├── claude/
    │   ├── index.json
    │   ├── secrets/{accountId}.json             # 0600 — .credentials.json snapshot (or macOS Keychain ref)
    │   └── backups/{YYYYMMDDTHHMMSSZ}-{shortId}.json  # Keep newest 10
    └── antigravity/
        └── index.json

~/.fleet/                                        # Preserved Frenemy/Snitch interop (FLEET_DIR)
└── jobs/                                        # Relay/shell job records + { jobId, workdir, durableRunDir } discovery pointers

{project}/.worker-state/durable-jobs/            # Durable relay per-project run state (Frenemy 2.0.0 compatible)
└── runs/{16-hex-job-id}/                        # meta.json, stdout.log, stderr.log, runner.log, result.json
```

---

## 5. Canonical CLI Surface & `agentDeck.*` Settings Reference

### CLI Commands (`agentdeck` / `launcher.cjs`)
| Command | Status | Purpose |
| :--- | :--- | :--- |
| `agentdeck --version` | `[DONE]` | Print bundled/installed runtime version. |
| `agentdeck runtime <install\|status>` | `[DONE]` | Install/upgrade runtime behind `launcher.cjs` or inspect `current.json`. |
| `agentdeck uninstall` | `[NEW]` | Cleanly remove AgentDeck-owned hooks & MCP registrations (preserving unrelated entries). |
| `agentdeck quotas [codex\|claude\|antigravity\|copilot] [--refresh]` | `[EXTEND]` | Read shared quota snapshot(s); bare `quotas [--refresh]` preserves existing Codex JSON output. |
| `agentdeck claude-statusline [config]` | `[DONE]` | Zero-credential Claude Code statusline feed & snippet generator. |
| `agentdeck events` / `agentdeck sessions` | `[DONE]` | Inspect recent sanitized events (<=50) or live session projections. |
| `agentdeck alerts [settings key=value ...]` | `[DONE]` | Inspect or update shared `~/.agentdeck/alerts.json`. |
| `agentdeck hooks <plan\|apply\|remove\|rollback> <codex\|claude\|antigravity\|cursor\|kimi> [--replace-legacy] [--workspace <path>]` | `[EXTEND]` | Idempotent hook cutover with dry-run plan, backups, and hash-checked rollback. |
| `agentdeck mcp <plan\|apply\|remove\|rollback> <codex\|claude\|antigravity\|copilot\|kimi> [--replace-legacy]` | `[NEW]` | Migrate Frenemy/legacy MCP entries to `launcher.cjs mcp <agent>`. |
| `agentdeck accounts <list\|switch\|import\|refresh\|lock\|backup\|restore> <codex\|claude\|antigravity> [...]` | `[NEW]` | CLI multi-account management usable with VS Code closed. |
| Internal launcher routes: `hook <provider> <event>`, `mcp <agent>`, `deliver-alert <id>`, `watch-quota-resets` | `[EXTEND]` | Invoked by hooks, MCP hosts, and detached supervisors. |

### VS Code Settings (`agentDeck.*`)
| Setting Key | Type | Default | Scope | Purpose |
| :--- | :--- | :--- | :--- | :--- |
| `agentDeck.display.percentMode` | `'used' \| 'left'` | `'used'` | application | Display quota as % used or % left. |
| `agentDeck.privacy.maskEmails` | `boolean` | `true` | application | Mask emails in headers, tooltips, accounts, and diagnostics. |
| `agentDeck.live.showChatTitles` | `boolean` | **`true`** | application | Show sanitized first-prompt titles in Live (opt-out; requires updating `package.json:50`, `docs/HOOK-MIGRATION.md:65`, `test/activity.test.cjs`, and `test/vscode-smoke.cjs` from prior `false` default). |
| `agentDeck.live.maskChatTitleEmails` | `boolean` | `true` | application | Mask emails inside Live chat titles. |
| `agentDeck.refresh.activeIntervalMs` | `number` | `60000` | application | Background refresh cadence (`30000`–`300000`). |
| `agentDeck.refresh.pauseWhenUnfocused` | `boolean` | `true` | application | Pause periodic polling while VS Code is unfocused. |
| `agentDeck.statusBar.show` / `format` | `boolean` / `'descriptive'\|'compact'\|'minimal'` | `true` / `'descriptive'` | application | Primary quota status bar visibility and density. |
| `agentDeck.contextWindow.display` | `'auto'\|'antigravity'\|'claudeCode'\|'codex'\|'all'\|'off'` | `'auto'` | application | Optional 2nd status bar item for active context windows. |
| `agentDeck.alerts.thresholds` | `number[]` | `[20, 5]` | application | Percent-left warning (yellow) & critical (red) thresholds for `lowQuota` alerts & status bar color. |
| `agentDeck.codex.fetchResetGrants` | `boolean` | `false` | application | Opt-in ChatGPT API fetch for Codex `UsageResetGrant[]`. |
| `agentDeck.claudeCode.fetchUsageLimits` | `boolean` | `false` | application | Opt-in Anthropic OAuth fetch for Claude 5h/7d usage + `UsageResetGrant[]` (strictly read-only on token). |
| `agentDeck.antigravity.enable` / `agentDeck.copilot.enable` / `agentDeck.codex.enable` / `agentDeck.claudeCode.enable` | `boolean` | `true` | application | Per-provider enable toggles. |

*(Notification delivery settings — `desktopEnabled`, `muted`, `sound`, `suppressWhenEditorFocused`, `minimumDurationSeconds`, category toggles, `snoozedUntil` — live in shared `~/.agentdeck/alerts.json`, NOT VS Code `settings.json`, so CLI hooks and VS Code stay in sync.)*

---

## 6. Security, Privacy & Attribution Packaging

- **Strict Data Boundary**:
  - `events/*.json` and `alerts.json`: **zero** raw prompts, transcript paths, workspace paths, tokens, or tool arguments.
  - `sessions/*.json`: stores sanitized status, `projectLabel` (**basename only**, never full directory path), normalized action labels / optional allowlisted `toolName`, `contextPercent`, and masked `accountLabel`. Full workspace paths (if shown in VS Code Live drawer) are resolved locally in memory only, never persisted in `events/` or `alerts.json`.
  - In-memory title cache: `session-titles.ts` caches `sessionId → { transcriptPath, mtimeMs, title }` **only in memory** and clears immediately when `showChatTitles` or `maskChatTitleEmails` changes.
- **Windows Vault & Backup Hygiene**: POSIX `0700`/`0600` modes are no-ops on Windows NTFS. Diagnostics must warn if `AGENTDECK_HOME` resolves outside the current user's profile (`USERPROFILE`/`HOME`). Backups use Windows-safe names (`YYYYMMDDTHHMMSSZ-{shortId}.json`) capped at the newest 10 per provider.
- **Clean Build & Legal Packaging**:
  - `npm run build` cleans compiled `dist/` subtrees before `tsc` so deleted files never linger in archives.
  - Maintain a root `THIRD-PARTY-NOTICES.md` covering **Quota Nexus** (MIT), **Frenemy/Snitch** (MIT, Zakariya Syed + carried third-party notices), **Notifier** (MIT, Kamal Pulaparthi), **Codex Accounts Manager** (MIT, wannanbigpig), and vendored **`smol-toml`** (`1.9.1`, **BSD-3-Clause**).
  - Add `"THIRD-PARTY-NOTICES.md"` to `package.json#files` and bundle the exact same legal set (`LICENSE`, `THIRD-PARTY-NOTICES.md`, `dist/runtime/vendor/smol-toml/LICENSE`) into the repository, `dist/agentdeck.vsix`, `dist/agentdeck-*.tgz`, AND every staged `~/.agentdeck/runtime/releases/{sha256}/` (`install.ts#readBundle()`).
