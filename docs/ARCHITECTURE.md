# AgentDeck Software Architecture

This document defines the unified target architecture for **AgentDeck** so SOL 6.2 can extend the existing TypeScript scaffold cleanly without contradicting working contracts or bolting five separate extensions together.

> **Design rule:** Preserve SOL 6.2's strict TypeScript (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`), vanilla ES2022 webview DOM/CSS, `node:test` suite, and zero-runtime-dependency discipline. The vendored helpers are `smol-toml`, `jsonc-parser`, and the Frenemy 2.0.0 C# Windows Job Object supervisor, compiled on demand via built-in .NET `csc.exe`.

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
| **Deep Usage Snapshot** (`ProviderAnalyticsSnapshot`) | Multi-scope historical token, cache, API-equivalent cost, session, project, and insight projection produced from local provider logs or hook/quota history. | `~/.agentdeck/analytics/{provider}-{homeHash}.index.json` (UTC-hour buckets) | `Today / 7 Days / 30 Days / All Time · 118.4M processed · $248.40 est.` |
| **API-Equivalent Cost** (`ApiEquivalentCost`) | Non-billing USD estimate computed from indexed tokens at current/configured API rates, paired with explicit `pricingCoverage` (`0..1`). Never an invoice or subscription charge. | Pure USD in memory/exports; optional display-only currency (`≈`) via bundled reference rates | `$248.40 (est.) · Coverage 99% · Not a bill` |
| **Prepared AI Invocation** (`PreparedAiInvocation`) | Host-owned `WeakMap`-sealed exact HTTP request (`endpoint`, `bodyBuffer`, `sha256`, `consentGeneration`, `sourceRevision`) for opt-in BYOK AI Advice / Usage Optimizer. | In-memory `WeakMap` only; `advice.apiKey` strictly in VS Code `SecretStorage` | `Aggregates only · 21 metrics · exact-byte preview sealed` |

---

## 2. Layer Boundaries & Dependency Direction

AgentDeck has **two entry points** (`extension` and `runtime`) sharing pure domain code (`shared`). The companion runtime **must remain 100% usable with VS Code closed**.

```mermaid
flowchart TD
  subgraph EXT["VS Code Extension (src/extension + media)"]
    EX_MAIN["extension.ts (activation, status bar, commands)"]
    EX_DASH["dashboard.ts + activity.ts (Simple Sidebar Webview RPC)"]
    EX_ANAL["analytics-panel.ts + conversation-viewer.ts (Main Editor WebviewPanel + Scriptless Viewer)"]
    EX_FOCUS["focus.ts (Editor focus lease)"]
    EX_WEB["media/ (Option B Sidebar + media/analytics/ Deep Explorer)"]
    EX_WEB <-->|"Scoped Typed RPC"| EX_DASH
    EX_WEB <-->|"Analytics Typed RPC"| EX_ANAL
    EX_MAIN --> EX_DASH
    EX_MAIN --> EX_ANAL
    EX_MAIN --> EX_FOCUS
  end

  subgraph RT["Companion Node.js Runtime (src/runtime, Node >=20)"]
    RT_CLI["cli.ts + launcher.cjs (stable per-user entry)"]
    RT_SRC["sources/ (ONE reader per source: codex, claude, antigravity)"]
    RT_HOOKS["hooks/ (Codex, Claude, Antigravity, Cursor, Kimi)"]
    RT_QUOTA["quotas/ (Codex, Claude, Antigravity, Copilot, Pace and History)"]
    RT_ANAL["analytics/ (UTC-hour Indexer, Worker, Pricing, Insights, Export, Advice, Milestones)"]
    RT_ACCTS["accounts/ (Codex, Claude, Antigravity vault and auto-switch)"]
    RT_LIVE["live/ (Per-session state, In-memory titles, Fleet, Log readers)"]
    RT_ALERTS["alerts/ (Unified router, store, detached OS delivery)"]
    RT_RELAY["relay/ (5-CLI stdio MCP, Durable no-kill supervisor, Workspaces)"]
    RT_CORE["Core (files.ts, locks.ts, paths.ts, install.ts)"]
  end

  subgraph SH["Pure Shared Domain (src/shared — zero vscode, zero fs)"]
    SH_TYPES["providers.ts · events.ts · sessions.ts · quotas.ts · alerts.ts · accounts.ts · relay.ts · analytics.ts · rpc.ts"]
  end

  EX_MAIN --> RT_QUOTA
  EX_MAIN --> RT_ACCTS
  EX_DASH --> RT_LIVE
  EX_DASH --> RT_ALERTS
  EX_DASH --> RT_RELAY
  EX_ANAL --> RT_ANAL
  EX_MAIN --> RT_CORE
  EX_FOCUS --> RT_CORE

  RT_CLI --> RT_HOOKS
  RT_CLI --> RT_QUOTA
  RT_CLI --> RT_ANAL
  RT_CLI --> RT_ACCTS
  RT_CLI --> RT_LIVE
  RT_CLI --> RT_ALERTS
  RT_CLI --> RT_RELAY
  RT_QUOTA --> RT_SRC
  RT_LIVE --> RT_SRC
  RT_ANAL --> RT_SRC
  RT_ANAL --> RT_QUOTA
  RT_ANAL --> RT_LIVE
  RT_HOOKS --> RT_LIVE
  RT_HOOKS --> RT_ALERTS
  RT_QUOTA --> RT_ALERTS
  RT_QUOTA --> RT_ACCTS
  RT_ACCTS --> RT_ALERTS
  RT_RELAY --> RT_LIVE
  RT_RELAY --> RT_ALERTS

  EXT --> SH
  RT --> SH
```

### Hard Boundary Rules
1. `src/shared/` **never** imports `vscode`, `node:fs`, `node:child_process`, or OS APIs.
2. `src/runtime/` **never** imports `vscode`. Whenever any code spawns a detached background process (`deliver-alert`, `watch-quota-resets`, `durable-runner`), it **must** spawn the standalone Node executable via `installedRuntime(home).node` + `launcherPath(home)` — **never `process.execPath`** (which inside VS Code is Electron / `Code.exe`).
3. **One provider reader per data source**: Unified readers under `src/runtime/sources/` own raw file discovery and parsing once per provider — one Codex rollout reader feeds quotas, context (up to 10 recent sessions), chat titles, forked-rollout subagents, and Deep Usage Analytics; one Claude transcript reader feeds titles and Deep Usage Analytics; one Antigravity reader feeds `agy` hub quotas, transcript context, chat titles, `AgyFeed` subagents, and Deep Usage Analytics.

### Object-Oriented Provider & Service Architecture (Mandatory)

AgentDeck uses idiomatic, extensible TypeScript OOP for all multi-provider subsystems and stateful runtime/extension services. New code must follow these patterns rather than adding `if (provider === ...)` branches across orchestrators:

| Subsystem | Abstract Base / Interface | Concrete Subclasses | Registry & Coordinating Services |
| :--- | :--- | :--- | :--- |
| **Hooks** (`src/runtime/hooks/`, `[REFERENCE]`) | `HookProviderAdapter` -> `JsonHookAdapter` -> `GroupedJsonHookAdapter` | `CodexHookAdapter`, `ClaudeHookAdapter`, `CursorHookAdapter`, `AntigravityHookAdapter extends JsonHookAdapter`, and `KimiHookAdapter extends HookProviderAdapter` | `HookProviderRegistry`, `HookMigrationService`, `HookDispatcher` |
| **Quotas** (`src/runtime/quotas/`, Milestone B) | `QuotaCollector` (shared TTL cache keying, lock deduplication, reset-schedule sync, history sampling) | `CodexQuotaCollector`, `ClaudeQuotaCollector`, `AntigravityQuotaCollector`, `CopilotQuotaCollector` | `QuotaCollectorRegistry`, `QuotaObservations`, `QuotaRefreshScheduler` |
| **Accounts** (`src/runtime/accounts/`, Milestone C) | `AccountVault` + capability interfaces (`BackupCapableVault`, `AutoSwitchCapableVault`, `DesktopRestartVault`, `HubAccountVault`) | `FileAccountVault` (composed with `CodexCredentialFile` / `ClaudeCredentialFile`), `AntigravityAccountVault` | `AccountVaultRegistry`, `AutoSwitchService`, `AccountManager` |
| **Relay** (`src/runtime/relay/`, Milestone E) | `RelayProviderAdapter` (shared durable job lifecycle, quiescence gate, `~/.fleet/jobs/` pointer, alert routing) + `ProcessSupervisor` (`WindowsWorkerSupervisor` / `PosixWorkerSupervisor`) | `CodexRelayAdapter`, `ClaudeRelayAdapter`, `AgyRelayAdapter`, `CopilotRelayAdapter`, `KimiRelayAdapter` | `RelayAdapterRegistry`, `DurableRelayJobs`, `StagedRelayWorkspaces`, `McpMigrationService` |
| **Analytics** (`src/runtime/analytics/`, Milestone H) | `UsageAnalyticsCollector` -> `IncrementalLogAnalyticsCollector` & `HookActivityAnalyticsCollector` (shared UTC-hour index, locks, HMAC salt, manifest diffing, bounded budgets) | `ClaudeAnalyticsCollector`, `CodexAnalyticsCollector`, `AntigravityAnalyticsCollector`, `CopilotAnalyticsCollector`, `CursorAnalyticsCollector`, `KimiAnalyticsCollector` | `UsageAnalyticsRegistry`, `UsageAnalyticsCoordinator`, `PricingCatalog`, `WeeklyValueService`, `UsageInsightEngine`, `SvgArtifactExporter`, `AdviceOrchestrator`, `MilestoneEvaluator`, `AnalyticsWorkerClient` |
| **Webview Quotas** (`src/webview/quota-cards/`) | `QuotaCard` (shared collapsible card shell, badge/header/controls, dedicated action row, reset grants, footer, feedback) | `CodexQuotaCard`, `ClaudeQuotaCard`, `CopilotQuotaCard`, `AntigravityQuotaCard` | `QuotaCardRegistry`, `QuotaBarRenderer`, `ContextSectionRenderer` |

**OOP Design Rules:**
- **Open-Closed extensibility**: Adding a new provider means implementing one concrete adapter subclass and registering it in its registry; orchestrators (`HookMigrationService`, `HookDispatcher`, `cli.ts`, refresh/switch coordinators) dispatch polymorphically.
- **Shallow inheritance + composition**: Limit inheritance to at most 2 levels; compose focused helpers (e.g., `LegacyHookMatcher`, `KimiTomlPlanner`, file/lock stores) where behavior varies orthogonally.
- **Constructor dependency injection**: Stateful services accept collaborators (registries, clocks, streams, stores) via constructor options with production defaults so unit tests can inject fakes without monkey-patching globals.
- **Lazy heavy imports on hot paths**: Adapters must lazy-load heavy optional dependencies (such as `smol-toml`, alert delivery, or network clients) inside the methods that use them — never at module top level — so hook dispatch stays under the `<150ms` budget.
- **Pure shared domain**: Keep `src/shared/` as plain TypeScript interfaces, discriminated unions, and pure helper functions (no ceremonial getter/setter wrapper classes around JSON payloads).

Relay's provider registry supplies the same adapter contract to stdio, the
durable runner, and registration migration. The adapter validates overrides
before building native CLI arguments and can contribute tools through the stdio
tool interface. The process supervisor supplies its exit proof and staged-write
capability. Currently the Windows Job Object supervisor authorizes attached
stage operations after receipt verification.

---

## 3. Current-vs-Target Module Map & Canonical Contracts

Module status applies to the responsibility in each row. `[DONE]` means shipped, `[EXTEND]` identifies a known gap and `[NEW]` reserves a future module. The [design parity register](DESIGN-PARITY.md) records remaining work against the original contracts. Command and setting tags track manifest registration.

### `src/shared/` (Pure Types & Projections)
| Module | Status | Responsibility & Canonical Contract |
| :--- | :--- | :--- |
| `events.ts` | `[DONE]` | Keeps `AgentEvent` strictly sanitized (zero paths, prompts, emails, or tool inputs) plus `eventIdentifier` / `relayJobIdentifier` validation. |
| `sessions.ts` | `[DONE]` | Out-of-order/late-event guards, `LiveSession` (`last` + up to 5 prior `trail` actions, basename-only `projectLabel`, `accountLabel`, `source`, `lineage`), and `LiveTreeNode` projection in `live-tree.ts`. Dismissals live in `session-store.ts` and surface via `LiveRow.dismissibleAt` in `rpc.ts`. |
| `quotas.ts` | `[DONE]` | Shipped `UsageQuotaSnapshot`, `ProfileQuotaCardSnapshot`, `AccountQuotaCardSnapshot`, `UsageResetGrant`, `summarizeQuotaWindows`, and pure pace/burn-rate helpers (`calculateQuotaPace`). Cursor and Kimi render hook/activity cards without fabricating quota percentages. |
| `alerts.ts` | `[DONE]` | Shared alert categories, event and settings types, and active snooze evaluation. `AlertSettings.snoozedUntil` stores an ISO timestamp for timed snooze or `'indefinite'` for manual resume. |
| `accounts.ts` | `[DONE]` | Shared `AccountSummary`, `ProviderAccountsState`, `AutoSwitchPolicy`, and `DesktopRestartMode` types for redacted account state. |
| `providers.ts` | `[DONE]` | Provider names, capabilities, quota pools, and labels shared by the runtime and editor. |
| `relay.ts` | `[DONE]` | Shared Relay job, stage, adapter status, and quota advisory types plus model/prompt bounds. |
| `analytics.ts` | `[DONE]` | Pure contracts and helpers for Deep Usage Analytics, including provider capabilities, token totals, API-equivalent cost, indexing progress, period and session rows, project usage, Weekly Value, content attribution, comparison, preferences, and inventory. No `vscode` or `fs` dependency. |
| `analytics-timeline.ts`, `analytics-buckets.ts`, `analytics-utc-buckets.ts`, `analytics-currency.ts` | `[DONE]` | Pure calendar projection, aggregate math, and display currency formatting shared by the standalone CLI and Explorer. Explorer drill-down stays in the webview and uses the loaded snapshot. |
| `analytics-insights.ts`, `analytics-milestones.ts` | `[EXTEND]` | Shipped `ProviderInsightsReport`, `UsageInsightCard` and `LocalMilestoneBadge`. Claude turn ranking uses opaque prompt boundaries. Effort breadth uses three distinct recorded levels. The $100 and $1,000 API-equivalent tiers count only priced usage and mark partial coverage. |
| `rpc.ts`, `analytics-rpc.ts` | `[EXTEND]` | Separate sidebar and Explorer validation is live. The host validates quota history scope and backup requests before dispatch. See the [Explorer messages](UI-DESIGN.md#73-scoped-explorer-rpc-contract). |

### Canonical Alert Event Variants & Deduplication Keys
| Category | `AlertEvent` Variant | Required Fields | Deduplication Key |
| :--- | :--- | :--- | :--- |
| `completion` / `input` / `failure` | `AgentEvent` | `provider, kind, sessionId, sourceEvent, occurredAt, turnId?, toolCallId?, parentSessionId?` | Tool events: `(provider, sessionId, kind, toolCallId)`. Lifecycle-once (`SubagentStart`/`SubagentStop`): `(provider, sessionId, parentSessionId, kind)`. Multi-turn events: `(provider, sessionId, kind, turnId)` (never suppress 2nd turn without `turnId`!). Claude permission overlap: 3s window across `PermissionRequest` & `Notification(permission_prompt)`. |
| `quotaReset` | `QuotaResetEvent` | `kind: 'quota.reset', provider, window, resetsAt, occurredAt, pool?, accountId?, accountLabel?` | `(provider, profileHash, accountId, window, bucketedResetsAt /* 60s bucket */)` |
| `lowQuota` | `LowQuotaEvent` | `kind: 'quota.low', provider, accountId, accountLabel?, window, thresholdLeft, usedPercent, pool?, resetsAt?, occurredAt` | Once per `(provider, profileHash, accountId, window, bucketedResetsAt, thresholdLeft)` cycle |
| `autoSwitch` | `AutoSwitchEvent` | `kind: 'account.switched', provider, switchId, fromAccountLabel?, toAccountLabel, reason: 'manual' \| 'auto', occurredAt` | Once per `switchId` |
| `relayJob` | `RelayJobEvent` | `kind: 'relay.job', provider, jobId, route, status: 'completed' \| 'failed' \| 'cancelled' \| 'timed_out', occurredAt`. The alert carries only job identity and outcome metadata. | Once per `(jobId, status)` |

### `src/runtime/` (Standalone Companion Runtime & CLI)
| Module | Status | Responsibility & Key Fixes |
| :--- | :--- | :--- |
| `files.ts` | `[DONE]` | `writeAtomically` stages beside the destination by default and supports `tempDir` for watched directories. Includes bounded file reads, Windows rename retries, and private, bounded quarantine for corrupt JSON snapshots. |
| `locks.ts` | `[DONE]` | Directory-rename locks with bounded jittered retries, dead-owner recovery, Windows leader PID-reuse checks, and stale staging cleanup. The reset watcher renews a heartbeat so healthy leaders skip the Windows process probe. |
| `paths.ts` | `[DONE]` | Resolves provider homes from trimmed overrides. Claude discovery accepts comma-separated `CLAUDE_CONFIG_DIR` and includes an XDG fallback when the override is empty. Single-profile commands use the first configured path or `~/.claude`. Fleet honors `FLEET_DIR`, and Antigravity quota and Live readers share the configured roots. |
| `sources/*` | `[DONE]` | Codex, Claude, Antigravity, and Fleet source readers publish bounded local quota, title, and activity data. Codex streams `$CODEX_HOME/session_index.jsonl` for titles. Milestone H adds incremental Analytics streams, bounded `lstat` concurrency (`8`), and capability-detected native Zstd (`>=22.15`) with RFC 8878 header validation. |
| `input.ts`, `command-line.ts` | `[DONE]` | Bounded stdin read timeout (`1500ms` default; `1000ms` for 3s-capped hooks) and native Windows quoting where safe (reserving PowerShell `-EncodedCommand` strictly where mixed-shell quoting requires it). |
| `launcher.ts` & `install.ts` | `[DONE]` | Stable `launcher.cjs`, hashed immutable releases, 7-day pruning, downgrade protection, standalone Node bootstrap, bundled legal notices, provider-specific hook fallbacks (Codex, Antigravity, Cursor), and MCP/Relay launcher routes. |
| `event-store.ts` | `[DONE]` | Stages temp files in `~/.agentdeck/.tmp/`, publishes lock-free unique change token (`${Date.now()}-${randomUUID()}`) to `events/.seq`, and handles multi-turn subagent dedupe without suppressing 2nd+ turns. |
| `live.ts` + `session-store.ts` | `[DONE]` | Per-session files retain timelines and dismissals independently of event retention. Live reconciles Fleet/Relay jobs, Codex forked rollouts, and Antigravity `AgyFeed`, with worker lineage, breadcrumbs, detached survivor promotion, context, and masked account labels. |
| `session-titles.ts` | `[DONE]` | Keeps titles in memory and strips XML wrappers, secrets, and emails. Matches Live rows by provider and session. Reads the Codex thread index with transcript fallback, Claude Code user prompts, and Antigravity `USER_INPUT`. |
| `hooks/*` | `[DONE]` | The hook registry handles Codex, Claude, Antigravity, Cursor, and Kimi using owned entries, token-based legacy matching, and hash-checked rollback. Antigravity uses the `agentdeck` namespace and preserves unrelated `PreInvocation` handlers during cutover. Copilot uses the Relay notification endpoint. |
| `quotas/*` + `quota-cache.ts`, `quota-scope.ts`, `quota-history.ts`, `claude-statusline.ts` | `[DONE]` | The typed collector registry and shared cache scope readings by provider, profile and account. The default cache uses `{provider}-{profileHash}.json` and named accounts use `{provider}-{profileHash}-{accountId}.json`. The Codex source inventories rollouts, skips empty day folders, reads up to ten contexts, and supports opt-in reset grants. Claude merges passive `statusLine` with opt-in read-only OAuth usage and grants, including a `curl` transport retry and default-profile macOS Keychain lookup. The standalone saved-account commands read verified Codex and opt-in Claude OAuth accounts through separate cache namespaces and keep account-scoped history. Claude exposes the last saved quota observation with an opt-in hint when remote reads are disabled. Antigravity sorts daemon `hub_<port>.json` files by `mtimeMs` descending before capping discovery, verifies quota ownership for concurrent signed-in hubs, and retains each account's last verified reading. The profile keeps up to ten transcript contexts and offers an opt-in CLI fallback for unscoped reads. Copilot resolves VS Code GitHub sign-in, `gh` and local auth. Quota history keeps cycle boundaries for 180 days and drives `calculateQuotaPace`. |
| `quota-resets.ts`, `quota-reset-watcher.ts` | `[DONE]` | Scoped by `(provider, profileHash, accountId)`, 60s jitter dedupe bucket, settings re-check inside loop (exits when disabled), transient I/O retry, and non-blocking desktop delivery spawn. Verified Codex and Claude saved-account readings schedule active and inactive deadlines with masked labels. A verified active account takes ownership of a matching profile deadline and preserves its existing alert ID if delivery has started. |
| `alerts/{store,router,desktop}.ts` & `focus.ts` | `[DONE]` | The installed Node and launcher deliver detached desktop alerts, with `PATH` resolution for Linux `notify-send` and a focus heartbeat tolerant of Windows clock skew. Alert routing and delivery checks share the persisted mute and snooze settings. |
| `accounts/*` | `[DONE]` | The vault registry provides versioned indexes, atomic imports, saved-account rename (`AccountVault.rename` / `AccountIndexStore.rename`), manual switching, backup, and restore for file-based Codex and Claude profiles. Switch and restore share a validated replacement and recovery path. The ten-backup store supports listing and preserves a selected backup through failed restores. VS Code and the CLI import credential-bearing Shared JSON from Codex Accounts Manager and Codex sign-in backups. Codex browser onboarding runs the installed CLI's OAuth PKCE flow in a temporary file-based profile and adds the result through the same vault without switching. The quota collectors reuse vault identity checks before reading a saved account. VS Code refreshes and displays separate quota cards and evaluates opt-in automatic switching against fresh, account-specific readings. The vault rechecks the local identity, persists the lock with the credential replacement, and preserves it on recovery. Successful automatic switches use the shared alert router and desktop settings. Codex switch and restore entry points also apply the saved desktop restart mode for the default Codex profile. Antigravity uses a redacted index and a live hub identity check for guided sign-in, renaming, and switching. Opt-in Codex token renewal applies to eligible inactive vault credentials during quota collection. Diagnostics report unsupported switching for the default Claude macOS Keychain profile. |
| `relay/*` | `[DONE]` | Shipped OOP `RelayProviderAdapter` & `ProcessSupervisor` subsystem: unified 5-CLI stdio MCP servers (`codex`, `claude`, `agy` with workspace-scoped `read_workspace` MCP reader, `copilot` with piped stdin + session-only `relay-copilot-notify`, `kimi` KAP with read-only OAuth access-token projection), per-call `model`/`reasoning_effort`, `timeout_seconds = 0` + 24h silence + non-breakaway Windows Job Object supervisor cached ONCE under `~/.agentdeck/bin/` (compiled on-demand via `.NET csc.exe`) / POSIX PGID, Windows-only isolated write workspaces (`codex`, `claude` inside Codex's native Windows sandbox, `kimi`) with quiescence/scope/drift/rollback verification, `~/.fleet/jobs/` discovery pointers + child lineage propagation (`AGENTDECK_PARENT_*`, `AGENTDECK_RELAY_JOB_ID`), and MCP migration (`agentdeck mcp ...`). |
| `analytics/*` | `[EXTEND]` | Copilot keeps independent observation series. Cursor and Kimi use retained hook evidence. Provider collectors, registry, coordinator, worker and worker client, UTC indices under `~/.agentdeck/analytics/{provider}-{homeHash}.index.json`, provider-native token accounting, pricing and manual LiteLLM cache, local calendar projections, Weekly Value, per-provider Compare, and local data controls. Workers resolve relative to `__dirname`. |
| `analytics/quota-evidence.ts` | `[DONE]` | Read-only Explorer history and Weekly Value source. Use the same provider profile keys as quota recording, including the configured Antigravity data roots. A saved-account selection reads only that account's quota history. |
| `analytics/insights.ts`, `analytics/exporter.ts`, `analytics/advice.ts`, `analytics/milestones.ts` | `[EXTEND]` | Share cards filter metrics before sealing. Badge saves regenerate SVG from the selected local snapshot. Deterministic insights, preview-first SVG/Markdown/CSV/JSON exports, optional WeakMap-sealed BYOK advice, and decoupled vector-only milestones. |

### 3.1 Canonical Shared Domain Contracts (`src/shared/`)

Antigravity Relay execution is available on Windows. The `agy` route still
exposes job status on macOS and Linux, where migration retains existing legacy
Antigravity registrations.

Quota cards, accounts, worker lineage, and Relay blocks describe shipped contracts. Shipped worker projections use `LiveSession` in `src/shared/sessions.ts` and `LiveTreeNode` in `src/shared/live-tree.ts`. Default profile cards use `ProfileQuotaCardSnapshot` and keep conversation context with the provider reading.

```ts
// src/shared/quotas.ts — Multi-account quota snapshot & read-only reset grants
export interface UsageResetGrant {
  kind: UsageResetGrantKind;           // 'full' | 'five-hour' | 'weekly' | 'fable' | 'other'
  expiresAt: string | null;
  count: number;
}

export interface AccountQuotaCardSnapshot {
  schemaVersion: 1;
  provider: 'codex' | 'claude' | 'antigravity';
  accountId: string;                  // Stable opaque saved-account ID
  accountLabel: string;               // Display/masked label (never raw tokens)
  planTier?: string;                  // e.g. "Plus", "Max", "Pro", "Individual"
  isActive: boolean;                  // True for the currently active CLI/hub account
  profileHash: string;
  status: (CodexQuotaSnapshot | ClaudeQuotaSnapshot | AntigravityQuotaSnapshot)['status'];
  source: 'oauth-api' | 'local-hub' | 'cached-inactive';
  windows: QuotaWindow[];
  resetGrants?: UsageResetGrant[];    // Read-only vouchers; omitted/empty hides UI box
  observedAt?: string;                // ISO-8601 UTC when an underlying reading exists
  hint?: string;                      // Optional sanitized actionable guidance (e.g. opt-in off)
}

// src/shared/accounts.ts — Strictly redacted multi-account metadata (ZERO tokens)
export type MultiAccountProvider = 'codex' | 'claude' | 'antigravity';
export type DesktopRestartMode = 'off' | 'manual' | 'auto';

export interface AutoSwitchPolicy {
  enabled: boolean;                   // Default false (strictly opt-in)
  weeklyRemainingThreshold: number;   // Default 5 (%)
  fiveHourRemainingThreshold?: number;
  lockDurationMinutes: number;        // Default 30
  codexBackgroundTokenRefresh?: boolean; // Codex-only opt-in; NEVER exists for Claude
  codexDesktopRestart?: DesktopRestartMode; // Default 'manual'
}

export interface AccountSummary {
  accountId: string;
  provider: MultiAccountProvider;
  label: string;                      // Masked when privacy.maskEmails is true
  planTier?: string;
  isActive: boolean;
  storageMode: 'vault-file' | 'macos-keychain' | 'hub-managed';
  lastObservedAt?: string;
  resetGrantCount: number;
  authState: 'ok' | 'expired' | 'missing' | 'unsupported';
}

export interface ProviderAccountsState {
  schemaVersion: 1;
  provider: MultiAccountProvider;
  activeAccountId?: string;
  lockUntil?: string;                 // ISO-8601 UTC; suppresses auto-switch while now < lockUntil
  policy: AutoSwitchPolicy;
  accounts: AccountSummary[];
}

// src/shared/sessions.ts and src/shared/live-tree.ts — worker lineage and tree projection
export type LiveWorkerOrigin = 'subagent' | 'relay' | 'swarm';

export interface LiveWorkerLineage {
  origin: LiveWorkerOrigin;           // Native subagent, MCP Relay delegation, or swarm/workflow worker
  parentProvider: Provider;
  parentSessionId: string;
  parentJobId?: string;               // For chained delegation (Parent -> Child -> Grandchild)
  relayJobId?: string;                // Merges ~/.fleet/jobs pointer + child hook events into 1 node
  viaLabel?: string;                  // Breadcrumb when flattened beyond inline depth 2 (e.g. "via AG")
  detachedFromParent?: boolean;       // True when promoted to top-level after parent ended/dismissed
}

export interface LiveWorkerSummary {
  runningCount: number;
  waitingCount: number;
  completedCount: number;
  failedCount: number;
  activeProviders: Provider[];        // Distinct providers currently running/waiting under this parent
  latestAction?: string;              // Compact preview for collapsed parent card strip
}

// src/shared/relay.ts — Durable job summary, adapter health, and quota advisories
// Canonical shipped definitions live in src/shared/relay.ts (`RelayJobStatus`,
// `RelayQuiescence`, `RelayStageSummary`, `DurableJobSummary`, `RelayModelOverrides`).
// Note: `DurableJobSummary` uses `stageId` (not `workspaceJobId`) and intentionally
// omits raw `logTail` (logs open on demand in a redacted editor snapshot).

// Relay health contracts in src/shared/relay.ts:
export interface McpAdapterStatus {
  route: 'codex' | 'claude' | 'agy' | 'copilot' | 'kimi';
  provider: 'codex' | 'claude' | 'antigravity' | 'copilot' | 'kimi';
  state: 'ready' | 'degraded' | 'unavailable'; // Local readiness. A degraded adapter may have low weekly quota or lack staged write support.
  supportsWrite: boolean;
  remainingPercent?: number;
}

export interface QuotaAdvisory {
  provider: Provider;
  accountLabel: string;
  windowLabel: string;
  usedPercent: number;
  level: 'warn' | 'critical';         // warn >= 80% used, critical >= 90% used
}

// src/shared/analytics.ts — Timezone-agnostic UTC-hour index & Milestone H contracts (zero PII)
export interface UtcBucketAggregate {
  turns: number;
  sessions: number;
  inputTokens: number;                // Provider-native: Claude non-cached; Codex includes cached; Antigravity fresh-only
  outputTokens: number;
  cacheReadTokens: number;
  cacheWrite5mTokens?: number;        // Claude 5-minute TTL cache writes
  cacheWrite1hTokens?: number;        // Claude 1-hour TTL cache writes
  reasoningTokens?: number;           // Codex reasoning subset of outputTokens
  pricedTokens: number;
  totalTokens: number;
  costUsd: number;                    // USD storage invariant; display currencies multiply at render time
  byModel: Record<string, { tokens: number; costUsd: number; turns: number; effort?: string }>;
  byProjectHandle?: Record<string, { label: string; tokens: number; costUsd: number; turns: number }>; // HMAC handle -> basename label only
}

export interface AnalyticsUtcHourIndexV1 {
  schemaVersion: 1;
  provider: 'claude' | 'codex' | 'antigravity';
  homeHash: string;                   // One index file per canonical root (e.g. per claudeHomes() entry), merged in memory
  updatedAt: string;
  files: Record<string, {             // Keyed by HMAC-SHA256(salt, relPath) — never raw path
    dev: number;
    ino: number;
    size: number;
    mtimeMs: number;
    byteOffset: number;
    archived?: true;                 // Codex archived_sessions source
    content?: { offset: number; chain?: string; digest?: string }; // Codex resumable exact-copy proof
    zstdHeaderHex?: string;           // <= 18 bytes validated RFC 8878 header (Codex .zst)
    bucketGranularity: 'utc-hour' | 'utc-day'; // Spills to utc-day if >720 distinct hours
    buckets: Record<string, UtcBucketAggregate>; // 'YYYY-MM-DDTHH' or 'YYYY-MM-DD'
  }>;
}

export interface AnalyticsPreferences {
  schemaVersion: 1;
  timeZone: string;                   // 'local' or IANA timezone (e.g. 'Europe/Helsinki')
  displayCurrency: 'USD' | 'EUR' | 'GBP' | 'JPY' | 'CAD' | 'AUD' | 'CHF' | 'CNY' | 'INR';
  costDecimals: 2 | 3 | 4;
  compactNumbers: boolean;
  claudePricingBackend: 'anthropic' | 'bedrock';
  projectGrouping: 'repo' | 'folder' | 'flat';
  enableContentAnalysis: boolean;
  calibrateContentFigures: boolean;
  showEfficiency: boolean;
  showInsights: boolean;
  showUsageDiagnostics: boolean;
  showCostliestTurns: boolean;
  showWeeklyEquivalentValue: boolean;
  enableAchievements: boolean;
  autoRefreshExplorer: boolean;
  customModelPricingJson: string;     // Exact model ID match first, then prefix '*' wildcard; never applied in Exact mode
  advice: {
    enabled: boolean;                 // Default false; VS Code-only (API key in SecretStorage; CLI runs local insights only)
    provider: 'anthropic' | 'openai-compatible';
    model: string;
    baseUrl?: string;                 // Optional custom endpoint for openai-compatible
    maxTokens: number;                // Bounded output cap (default 1024)
  };
}

export interface ExportOptions {
  kind: 'activity-heatmap' | 'amount-heatmap' | 'share-card' | 'summary-table';
  format: 'svg' | 'md' | 'csv' | 'json';
  provider: 'claude' | 'codex' | 'antigravity' | 'copilot' | 'cursor' | 'kimi' | 'compare';
  period: 'today' | '7d' | '30d' | 'all';
  previewId?: string;                 // Immutable preview seal verified before writing/publishing
  rangeDays?: 30 | 90 | 365;
  scale?: 'quantile' | 'log' | 'linear';
  sections?: readonly ('tokens' | 'cost' | 'coverage')[];  // Nonempty, unique, share cards only
  palette?: 'ocean' | 'amber' | 'violet';
  theme?: 'dark' | 'light';
  timeZone?: string;
  currency?: AnalyticsPreferences['displayCurrency'];
  costDecimals?: AnalyticsPreferences['costDecimals'];
}

export interface AdviceRecommendation {
  id: string;
  title: string;
  category: 'cache' | 'model-effort' | 'workflow' | 'context' | 'tool-use';
  summary: string;
  estimatedImpact?: string;
  evidenceMetrics: Record<string, number | string>; // Numeric/enum metrics only — zero raw prompts/paths
}

export interface PortableUsageEntry {
  entryDigest: string;                // 24-hex SHA-256 of provider-native immutable session/rollout/cascade ID (unsalted so it matches across reinstalls/PCs; zero PII)
  ownerAccountKey: string;            // '<provider>:<24-hex sha256("agentdeck-account:v1:" + provider + ":" + canonicalAccountId)>' — matches across any PC logged into that account (zero raw email/token); 'unattributed' only for personal Overall backups without account ID
  originId: string;                   // 16-hex opaque random installation ID from ~/.agentdeck/analytics/origin.id (never hostname/username)
  provider: 'claude' | 'codex' | 'antigravity' | 'copilot' | 'cursor' | 'kimi';
  utcBucket: string;                  // 'YYYY-MM-DDTHH' or 'YYYY-MM-DD'
  model: string;
  projectKey: string;                 // 'git:<sha256(canonicalRemote)>' | 'git-root:<firstCommitSha>' | 'folder:<basename>' | 'unattributed'
  projectLabel: string;               // Sanitized repository/folder basename only — never full filesystem path
  turns: number;
  sessions: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWrite5mTokens?: number;
  cacheWrite1hTokens?: number;
  reasoningTokens?: number;
  pricedTokens: number;
  totalTokens: number;
  costUsd: number;
}

export interface AnalyticsPortableBundleV1 {
  schemaVersion: 1;
  scope: 'overall' | 'project';       // 'overall' for cloud/Git full transfer; 'project' for {project}/.agentdeck/usage.json or standalone project file
  exportedAt: string;                 // ISO-8601 UTC timestamp
  originId: string;                   // Exporting installation's opaque 16-hex originId
  project?: { projectKey: string; label: string }; // Required when scope === 'project'
  entries: PortableUsageEntry[];      // Primary digest-keyed matrix entries sorted by (ownerAccountKey, provider, utcBucket, model, entryDigest)
  bucketFallbacks?: Omit<PortableUsageEntry, 'entryDigest'>[]; // Optional pre-digest aggregate-only cells reconciled by (ownerAccountKey, originId, provider, utcBucket, model, projectKey)
}

export interface ReconciliationPreview {
  importSealId: string;               // Immutable preview seal verified before committing import
  scope: 'overall' | 'project';
  addedCells: number;                 // New sessions/buckets owned by local signed-in accounts
  updatedCells: number;               // Existing owned entries with higher monotonic counters
  skippedDuplicates: number;          // Already present locally — skipped with 0% duplication
  skippedForeignAccountCells: number; // Entries created by other accounts — NOT merged into personal analytics
  ambiguousOverlaps: number;          // Bucket-only overlaps across distinct originIds within owned accounts (policy: 'keep-higher' default | 'combine')
  providers: readonly string[];
  dateRange?: { oldest: string; newest: string };
}

export interface CrossProviderProjectSnapshot {
  projectKey: string;
  label: string;
  ledgerEnabled: boolean;
  // Personal analytics strictly filtered to accounts currently logged in / saved on this machine (ownerAccountKey ∈ myAccountKeys)
  myUsage: {
    combined: {
      turns: number;
      sessions: number;
      processedTokens: number;        // Combined processed token activity with explicit caveat
      activeDays: number;
      providersPresent: readonly string[];
    };
    byProvider: Partial<Record<'claude' | 'codex' | 'antigravity' | 'copilot' | 'cursor' | 'kimi', {
      turns: number;
      sessions: number;
      processedTokens: number;
      costUsd?: number;               // Provider-local API-equivalent USD (omitted for degraded providers)
      pricingCoverage?: number;
      buckets: Readonly<Record<string, UtcBucketAggregate>>;
    }>>;
  };
  // Optional whole-project aggregate across ALL accounts present in {project}/.agentdeck/usage.json (never exposes individual foreign developer breakdowns)
  wholeProjectCost?: {
    accountCount: number;             // Count of distinct ownerAccountKeys represented in the repo ledger
    byProviderCostUsd: Partial<Record<'claude' | 'codex' | 'antigravity', { costUsd: number; pricingCoverage: number }>>;
    combinedEstimatedCostUsd: number; // Explicitly labeled API-equivalent estimate across all accounts/providers (not a bill)
    hasUnpricedUsage: boolean;
  };
}
```

#### Milestone H Protocol & CLI Notes
- **Multi-root `CLAUDE_CONFIG_DIR` indexing:** Index one `claude-{homeHash}.index.json` per canonical directory returned by `claudeHomes()` and merge in memory so adding or removing a second root never invalidates existing indices.
- **Checkpoint lifecycle:** Writers hold the provider/root directory lock through atomic publication. Readers can use the last published checkpoint while a rebuild runs. Failed or cancelled rebuilds leave a valid checkpoint intact. Index reads and writes are bounded to 64 MiB per root. Inventory groups derived files by category and provider, omitting filenames and root handles. Clearing one provider preserves the shared salt and other providers' indices.
- **Worker scan boundary.** The standalone worker checks a bounded source manifest and streams JSONL in fixed-size chunks. It reports HMAC-keyed cursors, complete-line counts, and coalesced progress. Transcript bodies stay inside the worker. Provider adapters decode native token accounting and project UTC buckets. The caller publishes checkpoints after a successful pass.
- **Timezone projections:** `AnalyticsTimeline` reads an in-memory provider snapshot and keeps indexed UTC counts intact. It projects 24 civil-hour slots for Today, 7/30-day summaries, 30/90-day project series, and oldest-first monthly totals with day and hour drill-down. Daylight-saving gaps are zero-filled and repeated hours are combined. UTC buckets that cross local boundaries use their midpoint and flag affected days as approximate. A daily-only bucket disables hourly drill-down on every local day it overlaps. Compare reads the cached provider snapshots individually, including activity-only or quota-only snapshots.
- **Claude usage indexing:** Canonical `CLAUDE_CONFIG_DIR` roots have separate checkpoints for project and subagent transcripts. The worker emits local HMAC identifiers and numeric token vectors. Projection deduplicates by message and request across files and roots, keeps the whole vector with the largest token total, and matches an omitted request only when the message has one known request. Checkpoints retain per-file candidates so removing a copy can restore another candidate. Cache writes with 5-minute and 1-hour TTL evidence use their corresponding rates. Unspecified writes contribute to total usage and remain unpriced. Usage and estimate projections reuse checkpoints on an unchanged refresh. Session timestamps reflect observed assistant usage.
- **Claude project grouping:** The worker derives local HMAC folder and repository handles from transcript working directories and retains only safe basename labels. Git grouping resolves local repository roots and standard linked worktrees from bounded Git metadata, with a folder fallback. Folder grouping keeps distinct working directories. Flat grouping combines attributed usage under All projects and keeps Unattributed separate. Project totals carry token counts, priced-token counts, and API-equivalent estimates from the selected responses. Existing checkpoints backfill attribution once. Grouping and pricing changes then reuse the saved metadata and token categories.
- **Claude branch and workflow attribution:** Valid transcript branch labels are scoped to the resolved repository or folder. Native workflow run and agent directories supply opaque HMAC identities. Per-run and per-agent totals use the same deduplicated responses as the provider totals, including when a parent transcript holds the larger usage vector. Conflicting workflow locations leave that response unattributed to a run. The index stores sanitized branch labels, opaque workflow identities, timestamps, and numeric usage. Workflow metadata files are outside the scan.
- **Antigravity usage indexing:** Canonical transcript roots share the context reader's discovery and token field parser. Checkpoints retain the latest valid usage per step so an appended correction can replace its previous timestamp and counts. Copies across provider roots share a conversation handle, with the newest file supplying each overlapping step. Fresh input and cache reads remain separate, and normalized models and effort drive usage and pricing. Recognized Gemini and Claude/GPT usage stays available in separate UTC buckets for Weekly Value. Projects use sanitized basenames from matching Antigravity hook timelines. Without local project evidence, usage is Unattributed.
- **Claude numeric content attribution:** Opt-in analysis estimates visible prompt, tool result, assistant text, thinking, tool call, and Skill invocation tokens at four UTF-8 bytes per token. Input events deduplicate by a local HMAC of the transcript event ID. Assistant categories retain the largest observation per category for each deduplicated response, which avoids summing repeated snapshots but can undercount separate fragments in one category. Only counts, timestamps, and opaque event IDs cross the worker boundary. Enabling analysis backfills existing checkpoints on bounded passes. Disabling hides projections and stops collecting content. Unchanged numeric caches can still be reused on re-enable. Calibration uses indexed input (including cache activity) and output separately, scales estimates down when they exceed billed usage, and exposes the remaining tokens as estimated framework overhead and unattributed context. Calibration changes reuse the numeric index without reading transcripts.
- **Codex JSONL archives:** Discover plain JSONL and supported `.jsonl.zst` rollouts in `sessions` and `archived_sessions`. When archives are present, verify whole-file copies with a SHA-256 chain over fixed 64 KiB blocks. The worker persists the last full block's offset and hash, plus a final digest only when it has read the complete file. An append can re-read the previous partial block. Unchanged verified rollouts reuse their digest. Matching complete digests contribute usage once, using the copy with the greatest indexed offset.
- **Codex fork lineage:** The first `session_meta` defines the indexed session. Hash session identifiers within the home index namespace. Prefer `forked_from_id` when verifying copied history, and use the declared control parent for the session row when available. A child keeps pre-start activity in a separate aggregate and suppresses it only when the older parent's ordered token and structural events match its 16-byte SHA-256 prefix fingerprint. The worker can resume verification from a saved parent cursor. Inherited activity stays visible while lineage is unverified and is restored when the parent rollout disappears.
- **Codex session rows:** Project root, subagent, and Guardian approval-reviewer roles from native session metadata. Unknown roles remain `unknown`. Count observed tool invocations, including `apply_patch`, and track subsequent non-patch calls within the same observed turn. Count persisted `compacted` records once per occurrence. Session rows show only activity attributed to their own rollout, with no tool arguments, outputs, or compaction text. [Codex rollout record kinds](https://github.com/openai/codex/blob/main/codex-rs/rollout/src/persistence_metrics.rs) and [Guardian source metadata](https://github.com/openai/codex/blob/main/codex-rs/core/src/codex_delegate.rs).
- **Pricing catalog & custom overrides:** Manual-only LiteLLM refresh enforces a `15s` timeout, `<=16 MiB` response cap, and strict schema validation. `customModelPricingJson` resolves exact model IDs before prefix `*` wildcards and takes precedence over LiteLLM cache and the built-in table in `Strict`/`Estimated` modes (never in `Exact` mode).
  Override values are USD per million tokens. A rate object requires `input` and `output` and may add `cacheRead`, `cacheWrite5m`, or `cacheWrite1h`. Use `0` for explicitly free usage and `"ignore"` to leave a model unpriced by choice. Suffix `*` rules use the longest matching prefix after exact model IDs.
  The size limit applies to the decoded response, with a separate 16,384-entry limit. An oversized or unusable catalog leaves the last valid cache in place. Amount heatmaps reprice daily model totals using Exact prices for Codex and Strict prices for Claude and Antigravity, with separate totals and visible coverage.
- **Codex API-equivalent estimates:** Checkpoints retain fresh input, cache reads, and output by model. Reasoning is already part of output. Historical and session projections apply Strict prices from current local settings and catalog data. Coverage is the share of observed tokens with a known rate. Missing cache-read rates leave those tokens uncovered, including when fresh input and output are covered. Explicit zero rates count toward coverage. Older checkpoints rescan once to recover the token categories. Pricing changes then reuse the saved categories without rereading rollouts.
- **Copilot Premium trends:** Fresh quota readings populate a local history even when Copilot reports only a reset date or a usage percentage. The store keeps up to eight credential-scoped series for 180 days, with the latest 256 readings and the last earlier reading per UTC day in each series. Different credentials, including rotated credentials, remain separate because quota collection cannot verify that they belong to the same account. Analytics reads anonymous series and counts distinct sessions observed in stored Copilot events. It reports no token, cost, or inferred turn totals and makes no GitHub request.
- **BYOK AI Advice & GitHub `public_repo` isolation:** Both are strictly VS Code-only opt-in flows. BYOK Advice reads its key exclusively from VS Code `SecretStorage` and sends only the `WeakMap`-sealed UTF-8 preview over Anthropic Messages or OpenAI-compatible Chat Completions (standalone CLI `agentdeck analytics insights` runs deterministic local insights only). GitHub export requests `vscode.authentication.getSession('github', ['public_repo'], { createIfNone: true })` only on explicit publish click, separate from Copilot's read-only GitHub session.
- **Standalone `agentdeck analytics` CLI flags:** The original 13 subcommands (`summary`, `daily`, `monthly`, `sessions`, `projects`, `insights`, `compare`, `export`, `pricing`, `config`, `inventory`, `rebuild`, `clear`) accept `--json`; read/export commands accept `--provider <claude|codex|antigravity|copilot|cursor|kimi|all>`, `--period <today|7d|30d|all>`, `--tz <iana|local>`, and `--currency <code>`; `export` accepts `--kind <...> --format <svg|md|csv|json> --out <path>`; `clear` requires `--yes` (or prints targets dry-run without `--yes`). Milestone H7 extends this with `--combined` on `projects`, `archive <export|import>` (`--out`/`--in`, `--project`, `--dry-run`, `--overlap keep-higher|combine`), and `ledger <enable|disable|sync|status>` (`--repo <path>`).
- CLI reports default to all providers and all indexed time, with the shared timezone and currency preferences. Display amounts use the selected currency while numeric cost fields remain in USD. Session filters use the last observed activity and show whole-session usage. Activity-only providers report all observed activity in the `all` period. Copilot quota series retain independent, date-filtered observations.
- Run `analytics config set --tz <iana|local> --currency <code>` to update shared display preferences, and `--custom-pricing <json>` to change overrides. Use `analytics pricing refresh` to explicitly download the catalog. `analytics export --kind summary-table --format json` prints a summary or writes a new file via `--out`. The CLI also supports heatmaps, share cards, Markdown, CSV and local insights. See `agentdeck analytics --help` for the supported flags.
- `analytics rebuild` builds fresh checkpoints for current source roots. It resumes bounded passes privately under each root's writer lock and publishes only the completed root. `analytics clear` defaults to the index scope. Use `--scope <index|quarantine|preferences|pricing|advice|milestones|imported>` to select another category. Preview output groups the matching derived files without exposing filenames or paths.
- **Portable Archives, Account Ownership, Cross-Machine Project Identity & Matrix Compare Deduplication (Milestone H7):**
  - **Portable account ownership (I1–I2).** Derive `ownerAccountKey` as `<provider>:<24-hex sha256("agentdeck-account:v1:" + provider + ":" + canonicalAccountId)>` from verified provider identity, independent of local keys and origin. Codex binds workspace and user together. Claude uses an account UUID and Antigravity uses the OAuth subject when supplied. Account adapters retain only the portable digest alongside the local ID. Existing vault files can recover this metadata through a read-only identity check. Historical local-ID hashes remain unmatched when provenance cannot be established. See [the ownership and privacy rules](DESIGN-PARITY.md#milestone-i--account-ownership-and-privacy-controls).
  - **Required ownership boundary and whole-project cost split (H7 acceptance contract)**
    - Personal analytics merge (`Today`, `7d`, `30d`, `All Time`, `Sessions`, `Projects`, `Insights`, `Milestones`, personal `Compare`, and personal Overall backups) accepts **ONLY** entries whose `ownerAccountKey` belongs to an account currently logged in / saved on the local machine (`myAccountKeys`). Entries created by another developer (`ownerAccountKey ∉ myAccountKeys`) are counted in `skippedForeignAccountCells` and **never** merged into personal analytics or displayed as per-teammate breakdowns. (Personal Overall backups exported by the user may also carry `unattributed` entries for account-less providers such as Cursor/Kimi; shared repo `.agentdeck/usage.json` never merges `unattributed` entries into personal analytics.)
    - On shared Git repositories containing `{project}/.agentdeck/usage.json`, AgentDeck separately computes `wholeProjectCost` across **all** `ownerAccountKey`s in the file — exposing only whole-project per-provider API-equivalent cost, contributor account count, and a clearly labeled combined API-equivalent estimate (`not a bill`), without exposing any individual teammate's personal usage or schedule.
    - **Partition-preserving sync requirement** When syncing `{project}/.agentdeck/usage.json`, AgentDeck reads the existing file, **preserves all foreign `ownerAccountKey` entries verbatim**, updates only the current user's `myAccountKeys` partition via Matrix Compare, and sorts deterministically by `(ownerAccountKey, provider, utcBucket, model, entryDigest)` so each developer owns and edits only their own section cleanly in Git.
  - **Portable Git project identity (`projectKey`):** Resolved locally via `GitProjectResolver` as `git:<sha256(canonicalRemoteUrl)>` (stripped of credentials/scheme/`.git`, lowercased, hashed so private repo URLs are never exposed), falling back to `git-root:<firstCommitSha>` for local-only Git repos and `folder:<basename>` for non-Git directories. This unifies sessions across Windows/macOS/Linux paths (e.g. `D:\Projects\AgentDeck` and `/Users/.../AgentDeck`) without storing absolute paths.
  - **Two-tier Matrix Compare target (`AnalyticsReconciliationMatrix`)** Reconciles account-owned entries from imported Overall archives (`scope: 'overall'`) and Per-Project ledgers (`scope: 'project'`, `{project}/.agentdeck/usage.json`) against local live indices and previously imported archives in `~/.agentdeck/analytics/imported/`:
    1. *Tier 1 — Exact provider-session digest (`entryDigest`):* Unsalted 24-hex SHA-256 of provider-native immutable session/rollout/conversation IDs (matches across reinstalls even when `origin.id` changes). Within matching `ownerAccountKey`, matching digests take the component-wise maximum of monotonic counters (`turns`, token counts, `costUsd`) — **0% duplication** when re-importing an old backup while local logs still exist. Distinct digests from two computers logged into the same account on the same day union cleanly — **0% lost work**.
    2. *Tier 2 — Fallback aggregate matrix cell `(ownerAccountKey, originId, provider, utcBucket, model, projectKey)`:* For pre-digest aggregate-only records within owned accounts, matching `originId` takes component-wise max; different `originId` with an identical token vector skips as duplicate; different `originId` with a differing vector surfaces in `ReconciliationPreview.ambiguousOverlaps` with explicit `keep-higher` (default) or `combine` resolution.
  - **Non-destructive import isolation:** Imported cells persist under `~/.agentdeck/analytics/imported/` (atomic writes, `<=16 MiB` bounded import parse, strict schema & prototype-pollution checks, corrupt quarantine) and merge in memory with live indices without ever modifying provider source logs or Claude credentials. `{project}/.agentdeck/usage.json` is strictly opt-in per repo (with a clear privacy notice before enabling on public repos) and never auto-committed.

### `src/extension/`, `src/webview/` & `media/`
| Module | Status | Responsibility & Contracts |
| :--- | :--- | :--- |
| `extension.ts` | `[DONE]` | VSIX-first-run standalone Node bootstrap + runtime sync; single window-scoped refresh loop (`pauseWhenUnfocused`); legacy/coexisting extension detection via `vscode.extensions.getExtension(...)` for `kamalpulaparthi.notifier`, `quota-nexus.quota-nexus`, `local.snitch`, `wannanbigpig.codex-accounts-manager`, and `growthjack.claude-code-usage` (flagging duplicate log scanning & Claude OAuth token write-back conflicts); one-shot non-destructive `quotaNexus.*` import (guarded by migration marker in `globalState`); unified Status Bar (`agentDeck.quotas`) with neutral background and scoped `MarkdownString.isTrusted = { enabledCommands: [...] }` (including `agentDeck.openAnalytics`) + optional 2nd `agentDeck.contextWindow` status bar item. `agentDeck.refresh` returns `CodexQuotaSnapshot`. `agentDeck.refreshAll` returns the provider and account cards. |
| `dashboard.ts`, `activity.ts` | `[DONE]` | Use `src/shared/rpc.ts`, flush cached/in-memory state immediately (never blocking mount on remote OAuth or deep analytics), watch `events/.seq` token + `~/.fleet`, keep `titles` cache strictly in-memory, and forward `ui:openAnalytics` cleanly to `AnalyticsPanel`. |
| `quota-nexus-import.ts` | `[DONE]` | Import compatible user settings before the first quota fetch, preserving explicit AgentDeck globals. Delegate read-only history migration to the runtime. Set `agentDeck.quotaNexusImported` after the settings phase succeeds and the history phase completes or skips permanently unreadable source data. |
| `analytics-panel.ts` | `[EXTEND]` | Singleton VS Code editor `WebviewPanel` with `retainContextWhenHidden: false`, provider and account restoration, cached checkpoint hydration, and worker cancellation on hide or close. Navigation and maintenance are live. Compare loads weekly evidence per eligible provider. |
| `conversation-viewer.ts` | `[DONE]` | Separate scriptless editor for opt-in Claude conversation excerpts. The host checks snapshot membership before resolving a local transcript by its indexed handle. The viewer shows up to ten rounds of escaped and redacted text. |
| `claude-resume.ts` | `[DONE]` | Resume an authorized Claude session through the documented extension URI or an interactive terminal. Resolve its native session ID, profile, and project on the host. The extension route requires the project open in VS Code and the primary Claude profile. |
| `src/webview/*` → `media/modules/`, `media/analytics/*` | `[EXTEND]` | Strict TypeScript ES modules (`tsconfig.webview.json`) bundled into separate sidebar and Analytics Explorer assets. Both panels use strict CSP (`default-src 'none'`, zero inline scripts/handlers). The Explorer ships eleven tabs and a separate Compare view. |
| `src/webview/analytics/sessions-view.ts` | `[EXTEND]` | The host resolves Codex thread names and Antigravity roles only for the visible Sessions tab. The webview drops this display metadata on navigation and privacy changes. Older checkpoints can lack checkpoint counts. Period filters use civil days and last activity. Usage metrics retain whole-session scope. Recent Codex rows nest known children beneath their parent. |
| `src/webview/analytics/projects-view.ts`, `project-matrix.ts` | `[DONE]` | Project matrix and sortable summary for snapshots with project attribution. Range, time scale, chart mode, and opaque project filtering operate on the loaded snapshot. Claude grouping changes save to shared preferences and project the cached index. |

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
│       └── dist/{runtime,shared}/...            # Includes the vendored TOML and JSON parsers and their licenses
├── .tmp/                                        # Same-volume staging dir ONLY for AGENTDECK_HOME watched dirs
├── quotas/
│   ├── codex-{profileHash}.json                 # accountId === 'default' (backward-compat with existing files)
│   ├── codex-{profileHash}-{accountId}.json     # Named saved account
│   ├── claude-{profileHash}.json                # accountId === 'default'
│   ├── claude-{profileHash}-{accountId}.json    # Named saved account
│   ├── antigravity-{profileHash}.json          # Default profile, with bounded local hub slots
│   ├── antigravity-{profileHash}-{accountId}.json # Last verified hub reading per account
│   ├── copilot-{profileHash}.json              # Bounded credential-scoped readings and rate-limit cooldowns
│   ├── codex-{grantProfileHash}.json            # Opt-in reset inventory, normalized only
│   ├── claude-{usageProfileHash}.json           # Opt-in usage and reset inventory, separate from status line state
│   └── history/
│       ├── {provider}-{profileHash}[-{accountId}].jsonl  # Bounded quota history for pace and burn rate
│       └── copilot-premium.json                            # Credential-scoped Premium quota observations
├── quota-resets.json                            # Scheduled WindowResetSchedule[] (NOT UsageResetGrant!)
├── quota-reset-watcher.lock/                    # Leader lock for detached watch-quota-resets
├── quota-reset-claims/                           # Per-reset locks held during alert routing and queueing
├── events/
│   ├── .seq                                     # Lock-free unique change token: "{epochMs}-{uuid}"
│   ├── .retention                               # Pruning stamp (7d / 1000 cap)
│   └── {hash|uuid}.json                         # Strictly sanitized AgentEvent records (NO prompts/paths/tokens)
├── sessions/
│   └── {sha256(provider:sessionId)}.json        # Per-session LiveSession projection (no global lock contention; NO transcript paths)
├── alerts.json                                  # { settings (AlertSettings), history (AlertRecord[<=200]) }
├── diagnostics/                                 # One latest redacted failure per monitored background component
│   ├── hook.json                                # Provider, timestamp, optional OS error code
│   └── quota-reset-watcher.json                  # Start/watch phase, timestamp, optional OS error code
├── editor-focus/
│   └── {pid}-{uuid}.focus                       # Per-window heartbeat (utimes every 3s, 10s TTL, -2s skew tolerance)
├── hook-backups/                                 # Newest 25 across providers
│   └── {uuid}.json                              # Base64 pre-edit bytes + post-edit sha256 + mode
├── mcp-backups/                                 # Base64 pre-edit MCP driver config backups + sha256
├── agy-relay-runs/                              # Ephemeral private Antigravity CLI homes per Relay job (cleaned on stop)
├── analytics/                                   # Rebuildable indexes, preferences, local feedback and imported history
│   ├── salt.key                                 # 32-byte machine-local random hex salt (0600) for HMAC file/project handles
│   ├── origin.id                                # 16-hex opaque random installation ID (0600; never hostname/username) for H7 portable archives
│   ├── preferences.json                         # Shared AnalyticsPreferences (CLI + VS Code synced, like alerts.json)
│   ├── pricing-cache.json                       # Optional manual LiteLLM catalog cache + fetchedAt + entryCount
│   ├── advice-feedback.json                     # Optional bounded local advice ratings/snoozes/comparable-task pairs
│   ├── milestones.json                          # Optional bounded vector-only local milestone award IDs (<=32 KiB, no raw paths)
│   ├── imported/                                # H7 matrix-reconciled imported Overall archives & repo ledger baselines (merged in memory with live indices)
│   ├── claude-{homeHash}.index.json             # Unified timezone-agnostic UTC-hour index + cross-file dedupe + numeric content buckets
│   ├── claude-{homeHash}.index.lock/            # Directory mutex via locks.ts
│   ├── codex-{homeHash}.index.json              # Unified timezone-agnostic UTC-hour index + lineage hashes + Zstd header metadata
│   ├── codex-{homeHash}.index.lock/
│   ├── antigravity-{homeHash}.index.json        # Unified timezone-agnostic UTC-hour index + step_index cursors
│   └── antigravity-{homeHash}.index.lock/
└── accounts/                                    # Strictly local; NEVER logged or emitted in events/diagnostics
    ├── codex/
    │   ├── index.json                           # Redacted metadata: accounts[], activeAccountId, policy, lockUntil
    │   ├── identity.key                         # 0600 — local key for stable opaque account IDs
    │   ├── switch.pending.json                  # Versioned recovery record with opaque digests
    │   ├── secrets/{accountId}.json             # 0600 — auth.json snapshot (optional SecretStorage mirror in VS Code)
    │   └── backups/{YYYYMMDDTHHMMSSZ}-{shortId}.json  # Windows-safe name; keep newest 10
    ├── claude/
    │   ├── index.json
    │   ├── identity.key                         # 0600 — local key for stable opaque account IDs
    │   ├── switch.pending.json                  # Versioned recovery record with opaque digests
    │   ├── secrets/{accountId}.json             # 0600 — .credentials.json snapshot (or macOS Keychain ref)
    │   └── backups/{YYYYMMDDTHHMMSSZ}-{shortId}.json  # Keep newest 10
    └── antigravity/
        ├── identity.key                         # 0600 — local key for stable opaque account IDs
        └── index.json                           # Hub-managed accounts and labels (no copied secrets)

~/.fleet/                                        # Preserved Frenemy/Snitch interop (FLEET_DIR)
└── jobs/                                        # Relay/shell job records + { jobId, workdir, durableRunDir } discovery pointers

{project}/.agentdeck/                            # Opt-in per-repo portable analytics ledger (Milestone H7)
└── usage.json                                   # AnalyticsPortableBundleV1 (scope: 'project'); zero-PII ownerAccountKey-partitioned digest entries (NO prompts/paths/emails/secrets/hostnames); merges ONLY local signed-in accounts into personal analytics + computes whole-project API cost aggregate across all accounts; sync preserves foreign developer partitions verbatim

{project}/.worker-state/
├── durable-jobs/                                # Durable relay per-project run state (Frenemy 2.0.0 compatible)
│   └── runs/{16-hex-job-id}/                    # meta.json, stdout.log, stderr.log, runner.log, result.json
└── agentdeck-workspaces/                        # Isolated staged write workspaces, claims.lock, and apply journals (Windows)
```

---

## 5. Canonical CLI Surface & `agentDeck.*` Settings Reference

### CLI Commands (`agentdeck` / `launcher.cjs`)
| Command | Status | Purpose |
| :--- | :--- | :--- |
| `agentdeck --help` / `agentdeck analytics --help` | `[DONE]` | List routes and analytics report flags, respectively. |
| `agentdeck --version` | `[DONE]` | Print bundled/installed runtime version. |
| `agentdeck runtime <install\|status>` | `[DONE]` | Install/upgrade runtime behind `launcher.cjs` or inspect `current.json`. |
| `agentdeck runtime prepare-supervisor` | `[DONE]` | Compile or verify the cached Windows Job Object supervisor without launching a worker. |
| `agentdeck uninstall [--workspace <path>]` | `[DONE]` | Remove AgentDeck-owned hooks and user MCP registrations (plus workspace hooks when `--workspace` is passed). Preserve unrelated entries and report per-config failures with backup IDs for successful removals. |
| `agentdeck quotas [codex\|claude\|antigravity\|copilot] [--refresh]` or `agentdeck quotas <codex\|claude\|antigravity> <--account <id>\|--all-accounts> [--refresh]` | `[DONE]` | Bare `quotas [--refresh]` preserves the single-object Codex output. For Codex, Claude, and Antigravity, `--account` returns one redacted card and `--all-accounts` returns `AccountQuotaCardSnapshot[]`. |
| `agentdeck claude-statusline [config]` | `[DONE]` | Zero-credential Claude Code statusline feed & snippet generator. |
| `agentdeck events` / `agentdeck sessions` | `[DONE]` | Inspect recent sanitized events (<=50) or live session projections. |
| `agentdeck alerts [settings key=value ...]` | `[DONE]` | Inspect or update shared `~/.agentdeck/alerts.json`. |
| `agentdeck hooks <plan\|apply> <provider> [--replace-legacy]`, `hooks remove <provider>`, `hooks rollback <provider> <backup-id>` | `[DONE]` | Idempotent hook cutover with dry-run plan, backups, and hash-checked rollback. Providers are Codex, Claude, Antigravity, Cursor and Kimi. Use `--workspace <path>` for Antigravity and Cursor workspace scope. |
| `agentdeck mcp <codex\|claude\|agy\|copilot\|kimi>` | `[DONE]` | Run the stdio MCP Relay server for the selected provider route. |
| `agentdeck mcp <plan\|apply> <driver> [--replace-legacy]`, `mcp remove <driver>`, `mcp rollback <driver> <backup-id>` | `[DONE]` | Preview, apply, removal, and hash-checked rollback for user-level driver configs. Apply adds executable peer routes and keeps unrelated registrations and gated targets in place until their AgentDeck replacements are ready. |
| `agentdeck relay recover <route> <job-id> [working-directory]` | `[DONE]` | Recover an owned job after confirming its runner has exited. Verify the original POSIX process group is absent or match the Windows supervisor receipt confirming an empty non-breakaway Job Object (or verified pre-launch non-start). Return the scope of the proof. |
| `agentdeck relay status <route> [job-id] [working-directory]` | `[DONE]` | Read workspace-scoped Fleet summaries for the route, including the recorded stop scope when available. Omit the ID to list recent jobs in the current directory. |
| `agentdeck relay cancel <route> <job-id> [working-directory]` | `[DONE]` | Ask the detached runner to cancel an owned job in the specified workspace. Use status to see its final outcome. |
| `agentdeck relay stage <working-directory> <allowed-file> ...` | `[DONE]` | Claim explicit relative files and copy their existing contents to an AgentDeck staging directory. Record hashes, permissions, and absent targets. |
| `agentdeck relay inspect-stage <working-directory> <stage-id>` | `[DONE]` | Report scope violations and original drift. For linked jobs, inspect staged files after revalidating Windows Job Object evidence, or return the job ID and blocked reason. |
| `agentdeck relay abandon-stage <working-directory> <stage-id>` | `[DONE]` | Release an offline stage or a linked stage with revalidated Windows stop evidence (or verified pre-launch non-start). |
| `agentdeck relay apply-stage <working-directory> <stage-id> [--delete <allowed-file> ...]` | `[DONE]` | Apply an explicitly reviewed Windows stage after validating stop evidence, scope, and originals. Support file replacements, creations under existing directories, and explicit deletions. |
| `agentdeck relay recover-stage <working-directory> <stage-id>` | `[DONE]` | Restore originals from an interrupted apply after checking journal snapshots and current fingerprints. |
| `agentdeck accounts <list\|switch\|import\|import-legacy\|backup\|restore> <provider> [...]` | `[DONE]` | List, import, and switch saved accounts, verify Antigravity sign-in after switching in Antigravity, and back up or restore file-based sign-ins. |
| `agentdeck accounts sign-in codex [--label <label>]` | `[DONE]` | Add a saved account through the installed Codex CLI and local browser. Cancel with Ctrl+C. |
| `agentdeck accounts diagnostics` | `[DONE]` | Report credential storage compatibility and Windows vault placement as redacted JSON. |
| `agentdeck analytics <summary\|daily\|monthly\|sessions\|projects\|insights\|compare\|pricing\|config\|inventory\|rebuild\|clear> [...]` | `[DONE]` | Standalone usage analytics (including deterministic local insights with zero BYOK network calls) with aligned tables or `--json`. Runs with VS Code closed. |
| `agentdeck analytics export --kind summary-table --format json` | `[DONE]` | Writes the JSON summary to stdout by default. Use `--out` for a new local file. |
| `agentdeck analytics <export\|archive\|ledger> [...]` | `[DONE]` | Preview-first SVG/MD/CSV/JSON exports (H5) and H7 portable archives with matrix deduplication and opt-in repository ledger sync. |
| Internal launcher routes: `hook <provider> <event>`, `relay-run`, `relay-agy-worker`, `relay-agy-read`, `relay-claude-worker`, `relay-copilot-notify`, `relay-kimi-worker`, `deliver-alert <id>`, `watch-quota-resets` | `[DONE]` | Used for hooks, Relay runners and provider workers, and detached alert/reset delivery. |

After a committed Codex switch or restore, **Manual** mode can write restart
guidance to CLI stderr or offer a VS Code action. **Auto** mode uses the
companion restart service. The Windows adapter verifies the Store package,
executable, user, and process start time. The macOS adapter verifies the
signed Codex bundle and running instance. Both request a graceful quit
and reopen the app only after it exits. Restart failures leave the committed
account change intact.

### Master VS Code Commands (`package.json#contributes.commands`)
| Command ID | Title | Milestone / Status | Purpose |
| :--- | :--- | :--- | :--- |
| `agentDeck.open` | `AgentDeck: Open Dashboard` | `[DONE]` | Focus the AgentDeck Activity Bar sidebar webview. |
| `agentDeck.refresh` | `AgentDeck: Refresh Quotas` | `[DONE]` | Refresh quotas and return `CodexQuotaSnapshot` (preserves `test/vscode-smoke.cjs` contract). |
| `agentDeck.refreshAll` | `AgentDeck: Refresh All Providers & Accounts` | `[DONE]` | Force refresh across enabled providers and saved accounts. Returns a card array with saved-account readings for Codex, Claude, and Antigravity, and a `default` profile card if the provider has no active saved account. |
| `agentDeck.togglePercentMode` | `AgentDeck: Toggle Used / Left Display` | `[DONE]` | Toggle `agentDeck.display.percentMode` between `used` and `left` from the Command Palette or status bar tooltip. |
| `agentDeck.snoozeAlerts` | `AgentDeck: Mute / Snooze Alerts` | `[DONE]` | With no argument, clear an active snooze or toggle mute in `~/.agentdeck/alerts.json`. Pass a positive whole number of minutes for a timed snooze or `'indefinite'` to snooze until resumed. Both snooze modes preserve the mute setting. |
| `agentDeck.switchAccount` | `AgentDeck: Switch Provider Account…` | `[DONE]` | Quick-pick a saved account or switch from its quota card. Codex and Claude use the vault's atomic switch and backup. Antigravity guides the user through provider sign-in and verifies the selected account on the newest hub. |
| `agentDeck.showDiagnostics` | `AgentDeck: Show Diagnostics` | `[DONE]` | Open the redacted report from the sidebar or Command Palette. Reports runtime installation, recent quota status, account storage compatibility, user hook and MCP registrations, Quota Nexus import state, coexisting extension conflicts, and recent hook and quota-reset watcher failures in `backgroundFailures`. |
| `agentDeck.copilot.signIn` | `AgentDeck: Connect GitHub for Copilot Usage` | `[DONE]` | Request GitHub sign-in for Copilot quota usage. |
| `agentDeck.uninstall` | `AgentDeck: Remove Hook and MCP Registrations` | `[DONE]` | Remove AgentDeck-owned user and workspace hooks and user MCP registrations while preserving unrelated entries. |
| `agentDeck.openAnalytics` | `AgentDeck: Open Usage Analytics` | `[DONE]` | Opens or reveals the singleton editor panel with an optional provider, saved account, and view tab. |
| `agentDeck.analytics.rebuildIndex` | `AgentDeck: Rebuild Usage Analytics Index…` | `[DONE]` | Quick-pick provider (`Codex`, `Claude Code`, `Antigravity`, `All`) to rebuild derived UTC-hour index from read-only logs after modal confirmation. |
| `agentDeck.analytics.exportHeatmap` | `AgentDeck: Export Usage Heatmap…` | `[DONE]` | Opens Explorer directly on the `Export` tab with Activity Heatmap preview selected. |
| `agentDeck.analytics.refreshPricing` | `AgentDeck: Refresh Token Pricing Catalog` | `[DONE]` | Explicit manual single-flight LiteLLM pricing refresh (zero background network calls). |
| `agentDeck.analytics.clearDerivedData` | `AgentDeck: Clear Derived Usage Analytics…` | `[DONE]` | Lists exact targets under `~/.agentdeck/analytics/` and clears after modal confirmation (never deletes source logs). |
| `agentDeck.analytics.exportBackup` | `AgentDeck: Export Portable Analytics Backup…` | `[DONE]` | The command exports an Overall bundle. Compare → Projects, Export and Data & Settings supply the project key for a scoped export. The host rejects missing and unknown project keys. |
| `agentDeck.analytics.importBackup` | `AgentDeck: Import Portable Analytics Backup…` | `[DONE]` | Previews Matrix Compare reconciliation (`added`, `updated`, `skippedDuplicates`, `ambiguousOverlaps`) and imports reconciled entries. See I1 for independent-vault identity coverage. |

### VS Code Settings (`agentDeck.*`)
| Setting Key | Status | Type | Default | Scope | Purpose |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `agentDeck.display.percentMode` | `[DONE]` | `'used' \| 'left'` | `'used'` | application | Display quota as % used or % left. |
| `agentDeck.display.providerOrder` | `[DONE]` | `Provider[]` | `['codex','claude','antigravity','copilot','cursor','kimi']` | application | Display order for providers in the Quotas sidebar and status bar. |
| `agentDeck.privacy.maskEmails` | `[DONE]` | `boolean` | `true` | application | Mask email addresses in Live and Quotas conversation titles. Saved account labels and diagnostics keep their built-in redaction. |
| `agentDeck.live.showChatTitles` | `[DONE]` | `boolean` | **`true`** | application | Show sanitized first-prompt titles in Live (opt-out; default `true` shipped in Milestone A). |
| `agentDeck.live.maskChatTitleEmails` | `[DONE]` | `boolean` | `true` | application | Legacy fallback until `agentDeck.privacy.maskEmails` has an explicit global value. |
| `agentDeck.refresh.activeIntervalMs` | `[DONE]` | `number` | `60000` | application | Background refresh cadence (`30000`–`300000`). |
| `agentDeck.refresh.pauseWhenUnfocused` | `[DONE]` | `boolean` | `true` | application | Pause periodic polling while VS Code is unfocused. |
| `agentDeck.statusBar.show` | `[DONE]` | `boolean` | `true` | application | Show the primary quota status bar item with a neutral background. |
| `agentDeck.statusBar.format` | `[DONE]` | `'descriptive'\|'compact'\|'minimal'` | `'descriptive'` | application | Primary quota status bar text density. |
| `agentDeck.contextWindow.display` | `[DONE]` | `'auto'\|'antigravity'\|'claudeCode'\|'codex'\|'all'\|'off'` | `'auto'` | application | Optional second status bar item for active context windows. |
| `agentDeck.codex.fetchResetGrants` | `[DONE]` | `boolean` | `false` | application | Opt-in ChatGPT API fetch for Codex `UsageResetGrant[]`. |
| `agentDeck.claudeCode.fetchUsageLimits` | `[DONE]` | `boolean` | `false` | application | Opt-in Anthropic OAuth fetch for Claude 5h/7d usage + `UsageResetGrant[]` (strictly read-only on token). |
| `agentDeck.antigravity.enable` | `[DONE]` | `boolean` | `true` | application | Enable Antigravity local hub quota collection. |
| `agentDeck.copilot.enable` | `[DONE]` | `boolean` | `true` | application | Enable GitHub Copilot Premium quota collection. |
| `agentDeck.codex.enable` | `[DONE]` | `boolean` | `true` | application | Enable local and saved-account Codex quota and context collection in VS Code. |
| `agentDeck.claudeCode.enable` | `[DONE]` | `boolean` | `true` | application | Enable local and saved-account Claude Code quota and context collection in VS Code. |
| `agentDeck.antigravity.dataDirectory` | `[DONE]` | `string` | `""` | application | Optional single canonical Antigravity root override shared by Quotas, Live, and Analytics (empty = auto-detect `~/.gemini/antigravity` & `~/.gemini/antigravity-cli` / `ANTIGRAVITY_HOME`). |
| `agentDeck.antigravity.cliFallback` | `[DONE]` | `boolean` | `false` | application | Allow the installed Antigravity CLI to supply unscoped usage when the local hub cannot. |
| `agentDeck.analytics.enable` | `[DONE]` | `boolean` | `true` | application | Enable the Usage Analytics editor (`agentDeck.usageAnalytics`) and on-demand local log indexing. When `false`, closes the editor, hides the sidebar and status-bar links, and prevents analytics scans. |
| `agentDeck.analytics.backgroundIndex` | `[DONE]` | `'off' \| 'whenExplorerOpen' \| 'idle'` | `'whenExplorerOpen'` | application | Controls when incremental worker indexing runs; default `'whenExplorerOpen'` guarantees zero background CPU/disk overhead when only using the sidebar. |

*(Notification delivery settings and `lowQuota` percent-left thresholds (`[20, 5]`) live in shared `~/.agentdeck/alerts.json` — NOT VS Code `settings.json` — so VS Code and the standalone runtime stay identical when VS Code is closed, and `lowQuota` thresholds never tint the unified status bar yellow or red. Deep Usage Analytics display/pricing/feature preferences — `timeZone`, `displayCurrency`, `costDecimals`, `compactNumbers`, `claudePricingBackend`, `projectGrouping`, `enableContentAnalysis`, `calibrateContentFigures`, `showEfficiency`, `showInsights`, `showUsageDiagnostics`, `showCostliestTurns`, `showWeeklyEquivalentValue`, `enableAchievements`, `autoRefreshExplorer`, `customModelPricingJson`, `advice.enabled` — live in shared `~/.agentdeck/analytics/preferences.json`, NOT VS Code `settings.json`, so CLI and VS Code stay in sync. Optional BYOK `advice.apiKey` lives exclusively in VS Code `SecretStorage`.)*

---

## 6. Security, Privacy & Attribution Packaging

- **Strict Data Boundary**:
  - `events/*.json` and `alerts.json`: **zero** raw prompts, transcript paths, workspace paths, tokens, or tool arguments.
  - `sessions/*.json`: stores sanitized status, `projectLabel` (**basename only**, never full directory path), normalized action labels / optional allowlisted `toolName`, `contextPercent`, and masked `accountLabel`. Full workspace paths (if shown in VS Code Live drawer) are resolved locally in memory only, never persisted in `events/` or `alerts.json`.
  - `analytics/*.index.json`: stores strictly rebuildable numeric UTC-hour aggregates, HMAC-SHA256 file/project handles (`salt.key`), sanitized `projectLabel` basenames, model/effort/role counts, and allowlisted quality flag enums — **never** raw prompts, responses, full paths, repo URLs, titles, emails, or credentials. Any opt-in Conversation Viewer opens in a dedicated **`enableScripts: false`** WebviewPanel (capped at 10 recent turns, secret-redacted); opt-in BYOK AI Advice seals the exact previewed UTF-8 payload in a host `WeakMap` and stores its key strictly in `SecretStorage`.
  - **Claude OAuth Read-Only Boundary**: AgentDeck **never** refreshes or writes back `~/.claude/.credentials.json` or macOS Keychain during quota or analytics reads (adopting only `claude-code-usage`'s read-only `curl` JA3/JA4 `403` fallback and default-profile-only macOS Keychain lookup).
  - In-memory title cache: `session-titles.ts` caches `sessionId → { transcriptPath, mtimeMs, title }` **only in memory** and clears immediately when title visibility or effective masking changes.
- **Windows Vault & Backup Hygiene**: POSIX `0700`/`0600` modes are no-ops on Windows NTFS. Diagnostics must warn if `AGENTDECK_HOME` resolves outside the current user's profile (`USERPROFILE`/`HOME`). Backups use Windows-safe names (`YYYYMMDDTHHMMSSZ-{shortId}.json`) capped at the newest 10 per provider.
- **Clean Build & Legal Packaging**:
  - `npm run build` cleans compiled `dist/` subtrees before `tsc` so deleted files never linger in archives.
  - `npm run package:vsix` stages separate extension-host, companion CLI, hook dispatcher, and sidebar bundles with the launcher and native assets. `npm run package:runtime` retains the standalone module layout alongside its dispatcher bundle. Both layouts install behind the same launcher and release pointer, and the launcher uses the dedicated dispatcher for hook invocations when present.
  - Maintain a root `THIRD-PARTY-NOTICES.md` covering **Quota Nexus** (MIT), **Frenemy/Snitch** (MIT, Zakariya Syed + carried third-party notices), **Notifier** (MIT, Kamal Pulaparthi), **Codex Accounts Manager** (MIT, wannanbigpig), **Claude Code Usage** (`2.5.2`, MIT, GrowthJack — code/semantics attribution only; zero raster PNG assets reused), vendored **`smol-toml`** (`1.9.1`, **BSD-3-Clause**), and vendored **`jsonc-parser`** (`3.3.1`, **MIT**).
  - Keep `THIRD-PARTY-NOTICES.md` in the VSIX allowlist and the runtime packaging script. Both archives and each staged `~/.agentdeck/runtime/releases/{sha256}/` include the project license, third-party notices, the licenses for vendored `smol-toml` and `jsonc-parser`, and `dist/runtime/relay/native/windows-job-supervisor.cs` with its license.

---

## 7. Release & Production Reliability Standards

AgentDeck is engineered as a release-grade developer tool rather than a best-effort script collection. Every subsystem across Milestones B–H must enforce these reliability invariants:

1. **Schema Versioning & Corrupt-State Quarantine:**
   - All newly introduced persisted JSON files under `~/.agentdeck/` (`quotas/*.json`, `accounts/*/index.json`, `analytics/*.index.json`, `analytics/preferences.json`) carry an explicit `schemaVersion: number` and tolerate additive unknown fields from newer versions.
   - If a derived/cached file fails JSON parsing or structural validation, quarantine a copy to `{file}.corrupt-{epochMs}` (retaining at most 3 quarantined copies per target), fall back cleanly to defaults or rebuild, and record a sanitized diagnostic entry — never crash activation or leave the UI blank.
2. **Bounded External Boundaries & Backoff:**
   - Every external boundary enforces explicit timeouts and size ceilings: stdin reads (`<=1000–1500ms`), local `agy` hub probes (`<=3000ms`), OAuth/network API requests (`<=10000–15000ms`), streaming log reads (per-pass byte/time budget + `lstat` concurrency `8`), and directory locks (`LockBusyError` + jittered retry).
   - Repeated network failures, HTTP `429`/`5xx`, or stale `Reset due` windows use capped exponential backoff (with per-provider isolation so one failing provider never stalls sibling collectors).
3. **Deterministic Resource & Concurrency Hygiene:**
   - Zero unhandled promise rejections across extension and runtime entry points; every async command/RPC handler wraps failure paths in structured `RuntimeError` + `ui:feedback` so UI buttons (`Refresh`, `Switch`, `Apply`, `Export`) never stick disabled.
   - All timers, file watchers, webview listeners, and `worker_threads` instances register deterministic cleanup via `vscode.Disposable` / `onDidDispose` / `deactivate`; all in-memory caches (`session-titles.ts`, Explorer snapshots, preview seals) are strictly bounded and cleared on disposal or privacy-toggle changes.
4. **Structured Redacted Diagnostics (`agentDeck.showDiagnostics`):**
   - Provide a single copy-safe diagnostics report covering: extension & installed companion runtime versions, standalone Node version & native Zstd support, per-provider collector/account/hook/MCP health, active legacy/coexisting extension conflict warnings, Windows `AGENTDECK_HOME` profile check, and recent sanitized OS/HTTP error codes — strictly scrubbed of tokens, emails (when masked), prompts, and raw secret paths.
