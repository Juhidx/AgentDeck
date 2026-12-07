# AgentDeck Verification & Acceptance Contract

This document tracks completed milestones on `main`, retains completed milestone invariants as permanent regression gates, and defines objective **pass/fail acceptance gates** for each remaining milestone (Milestones F–H).

---

## 1. Current Implementation Audit Snapshot

**Already completed & well-tested on `main`** (Milestones A `1c78858`, B `fff1aaf`, C `fe41606`, D `594ef0d`, Debt Paydown Waves 1–3 `34bd056` / `7f90411` / `050b274` / `ec61e31`, Milestone E `80bbae3`, and Neutral Status Bar spec `1adc23d`):
- Strict TypeScript dual-entry scaffold (`src/shared/`, `src/runtime/`, `src/extension/`, `src/webview/` → `media/modules/`), clean `dist/` builds (`scripts/clean-build.cjs`), ESLint (`--max-warnings 0`), AST boundary/cycle verification (`scripts/check-architecture.cjs`), VSIX + runtime tarball packaging (`scripts/verify-packages.cjs`), and bundled `THIRD-PARTY-NOTICES.md`.
- Stable per-user launcher (`~/.agentdeck/launcher.cjs`), VSIX standalone-Node runtime bootstrap & `agentdeck uninstall`, hashed immutable releases, 7-day release pruning, version-downgrade guard.
- Resilient Windows file primitives (`files.ts`: `fs.link` fallback on restricted FS, `renameWithRetry` on `EPERM`/`EACCES`/`EBUSY`, optional `tempDir` for watched dirs) and directory-rename locks (`locks.ts` always throwing `LockBusyError` with dead-PID recovery).
- OOP hook migration (`HookProviderAdapter` → `JsonHookAdapter` → `GroupedJsonHookAdapter`, `HookProviderRegistry`, `HookMigrationService`, `HookDispatcher`) with token-based legacy matching, array-order preservation, base64 backups, and concurrent-edit guard for **Codex**, **Claude Code**, **Cursor** (user + `--workspace`), and **Kimi Code** (BOM/CRLF/comment-preserving TOML via vendored `smol-toml`).
- Shared Codex rollout quota reader (`mtime` sorting, skipping empty day folders, progressive `256KB → 1MB → 8MB` tail, `Reset due` summary) and passive zero-credential Claude `statusLine` collector with normalized `resets_at` and `(provider, profileHash, accountId)` cache/reset scoping.
- Shared alert store (`alerts.json`), router (Claude 3s permission coalescing, multi-turn subagent fix, min turn duration, `-2000ms` skew-tolerant `utimes` editor focus lease), detached OS toast delivery via `installedRuntime().node` (`PATH`-resolved `notify-send` on Linux), and self-exiting detached `watch-quota-resets` scheduler with 60s jitter bucketing.
- Per-session live projection files (`~/.agentdeck/sessions/{hash}.json`), lock-free `events/.seq` change tokens, nested subagent tree, and in-memory sanitized chat titles (`agentDeck.live.showChatTitles` default `true`).

---

## 2. Milestone A Regression Gates (`[DONE]` on `main` at `1c78858`)

All 18 Milestone A defects (`A1`–`A12g`) were resolved in `1c78858`. Preserve these invariants as permanent regression gates while implementing Milestones B–H:

| ID | Status | Severity | Area | Regression Acceptance Gate |
| :--- | :--- | :--- | :--- | :--- |
| **A1** | `[DONE]` | `BLOCKER` | `extension.ts`, `install.ts` | Installing VSIX on a clean `AGENTDECK_HOME` detects standalone Node (or logs setup steps cleanly), installs `launcher.cjs` + `current.json`, and `agentdeck uninstall` / `agentDeck.uninstall` cleanly removes owned hooks/MCP entries. |
| **A2** | `[DONE]` | `BLOCKER` | `alerts/desktop.ts` | `queueDesktopAlert()` resolves `installedRuntime(home).node` + `launcherPath(home)` (never raw Electron `process.execPath`); test asserts Electron-like `process.execPath` is rejected/bypassed. |
| **A3** | `[DONE]` | `BLOCKER` | `quota-cache.ts`, `claude-quotas.ts`, `quota-resets.ts`, `quota-scope.ts` | Caches and `ScheduledQuotaReset` remain keyed by `(provider, profileHash, accountId)`: preserve/fallback-read `{provider}-{profileHash}.json` for `accountId === 'default'`, use `{provider}-{profileHash}-{accountId}.json` for named accounts. |
| **A4** | `[DONE]` | `BLOCKER` | `activity.ts`, `event-store.ts`, `files.ts` | `writeAtomically()` keeps default `dirname(path)` (avoiding cross-drive `EXDEV`), stages `events/` temps in `AGENTDECK_HOME/.tmp/`, and writes a lock-free unique token (`${Date.now()}-${randomUUID()}`) to `events/.seq`; `ActivityPanel` watches `.seq`. |
| **A5** | `[DONE]` | `BLOCKER` | `event-store.ts`, `alerts/router.ts` | Multi-turn subagents emitting repeated `Stop` events without `turnId` are stored and alerted independently, while `SubagentStart`/`SubagentStop` still deduplicate cleanly. |
| **A6** | `[DONE]` | `HIGH` | `locks.ts` | Contended lock exhaustion always throws `LockBusyError`; callers retry with jittered backoff without failing spuriously. |
| **A7** | `[DONE]` | `HIGH` | `live.ts`, `session-store.ts`, `alerts/router.ts` | Per-session projections live in `~/.agentdeck/sessions/{sha256(provider:sessionId)}.json` (no global index lock); 350+ `PostToolUse` events on session A never evict active session B or break its `minimumDurationSeconds` calculation. |
| **A8** | `[DONE]` | `HIGH` | `session-titles.ts`, `package.json`, `docs/HOOK-MIGRATION.md`, tests | `agentDeck.live.showChatTitles` defaults to **`true`** (opt-out); leading XML/system wrappers are stripped; Codex `response_item` + `event_msg` parse cleanly; title cache stays **strictly in-memory** (never on disk); JWT/`AIza`/`AKIA`/`xox*` redact cleanly. |
| **A9** | `[DONE]` | `HIGH` | `hooks/legacy.ts`, `hooks/adapter.ts`, `hooks/codex.ts`, `hooks/cursor.ts`, `hooks/kimi.ts` | Token-based legacy matching handles double/single/unquoted Windows & POSIX node paths; idempotent re-apply preserves AgentDeck's existing array index so Codex `[hooks.state]` trust hashes do not churn. |
| **A10** | `[DONE]` | `HIGH` | `quota-reset-watcher.ts`, `quota-resets.ts` | Watcher checks `alerts.json` each cycle and exits when disabled; transient reads retry; desktop delivery spawns non-blockingly; `resetsAt` buckets to 60s window for jitter dedupe; scheduling is keyed per `(provider, profileHash, accountId)` (masked `accountLabel` propagation and `alertText()` rendering are tracked in Milestone C). |
| **A11** | `[DONE]` | `HIGH` | `package.json`, `scripts/clean-build.cjs`, `install.ts`, `THIRD-PARTY-NOTICES.md` | `npm run build` cleans compiled `dist/` subtrees; `LICENSE`, `THIRD-PARTY-NOTICES.md` (including GrowthJack MIT notice), and `dist/runtime/vendor/smol-toml/LICENSE` exist in repo, VSIX, `.tgz`, AND staged `~/.agentdeck/runtime/releases/{sha256}/`. |
| **A12a** | `[DONE]` | `MEDIUM` | `runtime/focus.ts`, `extension/focus.ts` | Focus lease tolerates `-2000ms <= age <= maxFocusAge` NTFS skew, caches `suppressWhenEditorFocused`, and renews via `utimes` on existing lease file. |
| **A12b** | `[DONE]` | `MEDIUM` | `input.ts` | Bounded stdin timeout (`1500ms` default, `1000ms` for 3s-capped hooks); hanging pipe exits neutrally within budget. |
| **A12c** | `[DONE]` | `MEDIUM` | `command-line.ts`, `hooks/cursor.ts`, `hooks/kimi.ts`, `claude-statusline.ts` | Direct argv / native Windows quoting used wherever safe, reserving PowerShell `-EncodedCommand` only when mixed-shell quoting requires it. |
| **A12d** | `[DONE]` | `MEDIUM` | `claude-quotas.ts` | `resets_at` normalizes ISO strings, epoch seconds, and epoch milliseconds; stale windows expire/replace cleanly. |
| **A12e** | `[DONE]` | `MEDIUM` | `alerts/desktop.ts` | Linux `notify-send` resolves via `PATH` with `/usr/bin/notify-send` fallback. |
| **A12f** | `[DONE]` | `MEDIUM` | `src/runtime/sources/codex-source.ts` | Empty Codex day folders do not consume `dayLimit`. |
| **A12g** | `[DONE]` | `MEDIUM` | `session-titles.ts` | `supportsTitle` sessionId regex matches `eventIdentifier` (`src/shared/events.ts`). |

---

## 3. Completed Milestone Regression Gates (`[DONE]` on `main`)

### Milestone B `[DONE]` (`fff1aaf`) — Complete Quota, Context, Pace & Usage Limit Reset Grants
- **Antigravity collector**: Discovers local Antigravity/`agy` hub (using safe Windows `.cmd`/`.bat` `cmd.exe /d /s /c` invocation with metacharacter rejection), parses Gemini (5h + Weekly) and Claude/GPT (5h + Weekly) quotas, reads local transcript context + 10 most recent conversations with sanitized titles via unified `src/runtime/sources/antigravity-source.ts`.
- **GitHub Copilot collector**: Resolves auth via VS Code GitHub sign-in → `gh` → local config; parses Premium quota (`used`, `limit`, `resetsAt`) and degrades cleanly (`auth-required` / `unavailable`) without errors.
- **Codex & Claude enrichments**:
  - Codex: extracts active context window + 10 recent conversations via unified `src/runtime/sources/codex-source.ts`; opt-in `agentDeck.codex.fetchResetGrants` fetches ChatGPT `UsageResetGrant[]` sorted soonest-expiring first, hiding cleanly when off or empty.
  - Claude Code: keeps passive `statusLine` always working; opt-in `agentDeck.claudeCode.fetchUsageLimits` fetches OAuth 5h/7d usage + `UsageResetGrant[]` (**strictly read-only on Claude's token** — never refreshing/mutating it; includes read-only `curl` fallback on Anthropic JA3/JA4 `403` and default-profile-only macOS Keychain scoping) and merges cleanly with statusline context.
- **Pace & History**: Rolling bounded history (`quotas/history/`, 180d boundary-preserving compaction) computes window elapsed % (pace tick), burn rate (`%/hr` only when `>=2` samples & `>=5m` elapsed; `<=0` shows `"Stable at current pace"`, with staleness withdrawal & counter-drop discontinuity reset), and forecast (`lasts until the reset` vs `runs out in X`), plus cycle-deduplicated `lowQuota` alerts.
- **Unified Polling & Command Contract**: Single window scheduler pauses when unfocused (`pauseWhenUnfocused`), re-reads at window reset deadlines with backoff, deduplicates across 2+ VS Code windows via shared cache TTL + lock, and keeps `agentDeck.refresh` returning `CodexQuotaSnapshot` (preserving `test/vscode-smoke.cjs`) while exposing `agentDeck.refreshAll` for full multi-provider refresh.
- **Pass criteria**: Mocked unit tests for all 4 quota providers + Cursor/Kimi graceful rows; zero network calls when opt-ins are off; multi-window contention test proves only 1 collector invocation runs.

### Milestone C `[DONE]` (`fe41606`) — Multi-Account Management (Codex, Claude Code, Antigravity)
- **Vault & Switching**: Isolated per-provider vault under `~/.agentdeck/accounts/{provider}/` with Windows-safe backup names (`YYYYMMDDTHHMMSSZ-{shortId}.json`, keep newest 10) and Diagnostics warning if `AGENTDECK_HOME` is outside the user's profile on Windows. Atomic credential swaps with automatic pre-switch backup and rollback on failure for Codex (`auth.json`) and Claude Code (`.credentials.json` on Windows/Linux + macOS Keychain adapter or explicit unsupported diagnostic), plus hub-managed guided sign-in & snapshot tracking for Antigravity (`accounts/antigravity/index.json`, zero copied secret files).
- **Features**: Add via OAuth PKCE (Codex) / guided sign-in (Antigravity), import current active credential, import legacy `Codex Accounts Manager` backups/shared JSON, `Refresh All` quotas across **all saved accounts** (Codex OAuth usage for non-active accounts, strictly read-only Claude OAuth when `fetchUsageLimits` is on or honest cached-inactive hint when off, concurrent Antigravity `agy` hubs + last captured snapshot), optional **Codex-only** background token refresh, opt-in auto-switch on low 5h/weekly remaining quota with temporary lock duration, and Codex desktop app restart modes (`off` / `manual` / `auto`).
- **Cutover & Security**: Detects active `wannanbigpig.codex-accounts-manager` via `vscode.extensions.getExtension(...)` in Diagnostics and warns before enabling auto-switch; test verifies zero raw tokens appear in `events/`, `alerts.json`, `sessions/`, `quotas/`, or diagnostics output.
- **Pass criteria**: Fixture tests cover import, atomic switch, corrupted-target abort, failed-write rollback, non-active account refresh & Claude opt-in-off degradation, auto-switch threshold ranking, lock suppression, backup retention cap, and zero-token-leakage grep assertions.

### Milestone D `[DONE]` (`594ef0d`) — Antigravity Hooks, `~/.fleet` Interop & Unified Live Correlation
- **Antigravity Hooks**: `agentdeck hooks plan|apply|remove|rollback antigravity` writes into the owned **`"agentdeck"`** namespace in `~/.gemini/config/hooks.json` (and workspace `.agents/hooks.json` when selected), `--replace-legacy` cleans legacy `"snitch"` / Notifier handlers while preserving `PreInvocation` and unrelated namespaces, and deduplicates when both scopes fire.
- **Log Readers & `~/.fleet`**: Reads existing `~/.fleet/jobs/` (`FLEET_DIR`), Antigravity `AgyFeed` subagents (without duplicating hook rows), and Codex forked-rollout subagents (preserving `ordinal: 0` subagent `session_meta` against `ordinal: 1` parent `session_meta`).
- **Correlation & Multi-Agent Worker Tree**: Live session rows surface `last` + `trail` (up to 5 prior actions = 6 total), `projectLabel` (basename only), `contextPercent`, masked `accountLabel`, `Remove this row` dismissal, and unified parent→child `children[]` nesting for both same-provider subagents/swarms (`SubagentStart`, Codex forked rollouts, `AgyFeed`) and cross-provider AgentDeck Relay jobs (`parentProvider`, `parentSessionId`, `parentJobId`, `relayJobId` dedupe). Active children are promoted to top-level (`detachedFromParent: true`) if their parent ends or is dismissed, while independent peer sessions without verified parent lineage remain sibling top-level cards.
- **Pass criteria**: Fixture tests verify zero duplicate subagent or Relay+hook rows across Antigravity, Codex forked rollouts, and `~/.fleet/jobs/`, deterministic parent-child and 2-level depth-cap lineage, detached survivor promotion, preserved `~/.fleet` compatibility, and real chat titles across Antigravity, Codex, and Claude Code.

### Pre-Milestone E/F/H Software Debt Paydown `[DONE]` (`34bd056`, `7f90411`, `050b274`, `ec61e31`, see [`docs/DEBT-PAYDOWN.md`](./DEBT-PAYDOWN.md))
- **Wave 1 (`D1`–`D12`)**: Hardened `locks.ts` Windows contention/legacy-race/PID-reuse recovery, extracted shared corrupt-JSON quarantine (`files.ts`), added looped `O_NOFOLLOW` `readBoundedFile()`, decoupled nested alert/reset locks, fixed Claude macOS Keychain precedence & `curl` fallback, lazy-loaded `antigravity-source.ts` off the hot hook path, fixed `ActivityPanel` & `QuotaRefreshScheduler` re-entrancy/disposal bugs, tightened `tsconfig.json`, and stabilized test fixture cleanup.
- **Wave 2 (`D13`–`D20`)**: Added `src/shared/providers.ts` & `src/shared/rpc.ts`, extracted `ConfigFileMigrator` & CLI router, unified `QuotaCollector` base + `AccountVaultRegistry` capabilities + `AccountManager` UI adapters, added cross-OS GitHub Actions CI + ESLint + `check:arch` + `.gitattributes`, and isolated runtime tarball packaging.
- **Wave 3 (`D21`–`D25`)**: Migrated `media/*.js` to strict TypeScript ES modules (`src/webview/*.ts`) with keyed CSSOM DOM patching & WCAG/HC support, added webview + extension controller tests, split `antigravity-source.ts` / added `sources/claude-source.ts` / `FileReadCache`, and split `test/vscode-smoke.cjs` into scripted modular scenarios.

### Milestone E `[DONE]` (`80bbae3`) — Frenemy 5-CLI MCP Runtime & Durable No-Kill Workers (`Relay`)
- **Read-only discovery**: The Relay tab follows existing Fleet pointers across
  workspaces, supports Frenemy 2.0.0 and per-run metadata, and shows job status
  and reported timing without exposing prompts, logs, or absolute paths.
- **Stdio status foundation**: Each launcher route negotiates the MCP session
  and advertises workspace-scoped status reads for its provider. Validate this
  through the installed launcher with isolated Fleet metadata.
- **Windows supervisor prerequisite**: Verify the bundled native source and
  MIT license in both archives. Through the installed runtime, compile and
  reuse the cached supervisor, then verify kernel-confirmed process-tree
  cancellation against a fixture worker and its descendant.
- **Detached worker lifecycle**: Verify a fixture worker survives submitter
  exit with no default deadline, carries Relay lineage through its environment,
  and publishes Fleet status and verified quiescence after cancellation or an
  explicit timeout. Verify a submission from the packaged VS Code host runs
  through the stable launcher using the installed standalone Node executable.
  The packaged `runtime` smoke scenario checks the completed job in Relay
  and its single completion record in Alerts. It also starts a silent job
  and releases it only after the VS Code host exits. Verify that the job
  was still running after exit and then published verified completion.
- **POSIX supervision**: Verify the runner starts a new session and process
  group, signals the group on cancellation, escalates when SIGTERM is ignored,
  and confirms its original group is absent. POSIX process-group evidence
  covers that group. A descendant can exit the group, so this evidence alone
  cannot authorize staged writes.
- **Codex read-only adapter**: Verify the native exec arguments and prompt
  stdin through a fixture. Repeated start requests with the same workspace
  and idempotency key refer to one job. Cancellation requires matching
  AgentDeck ownership, workspace, and provider. Completed stdout is returned
  on request, with a size bound and credential redaction.
  Run `npm run test:fast -- test/native/codex-relay.test.cjs` with
  `AGENTDECK_TEST_CODEX` set to the absolute native executable path. The
  loopback fixture verifies that the installed CLI reads stdin, applies
  model and effort overrides, and skips user configuration, project
  configuration, and local command rules. On Windows, it also verifies
  that a requested write to an assigned fixture file is refused.
- **Claude read-only adapter**: Verify stdin, the read-tool allowlist, model
  and effort overrides, native Windows npm discovery, and the scoped job
  lifecycle. A completed answer exposes only the redacted result. An error
  or malformed envelope must fail the job even after a zero exit code.
  Run the opt-in native check with `AGENTDECK_TEST_CLAUDE` set to an absolute
  executable path and `npm run test:fast -- test/native/claude-permissions.test.cjs`.
  The loopback fixture verifies that restricted mode permits a workspace
  read and denies an outside-workspace read. With saved user, project, and
  local settings present, verify the consult runs without their hook or
  request header. A separate fixture session uses
  `--setting-sources ""`, restricted and safe modes, and a private settings file.
  Verify that anchored `Edit` path rules authorize the assigned `Edit` and
  `Write` calls, refuse unassigned files including a nested same-name file,
  and leave saved user, project, and local rules and hooks inactive. The
  control run confirms the fixture's saved user rule and hook work when enabled.
- **Claude staged writes**: Windows advertises `ask_claude_write_start`
  and `ask_claude_write` when Claude Code and a compatible Codex Windows
  sandbox are installed. Run `test/native/claude-permissions.test.cjs` with
  both `AGENTDECK_TEST_CLAUDE` and `AGENTDECK_TEST_CODEX` set. Verify that
  the real Claude CLI edits the assigned staged copy and refuses unassigned
  files. A separate descendant fixture simulates a managed hook: it can
  write inside the stage while the OS sandbox refuses writes to the original
  and system temporary workspace. Confirm that only reviewed apply updates
  the original. The test uses isolated homes and the loopback model.
- **Copilot read-only adapter**: Verify framed stdin, the byte limit including
  the consult guard, the read-tool allowlist, native Windows npm discovery,
  cancellation, and redacted results. An empty answer fails the job.
  Run `npm run test:fast -- test/native/copilot-consult.test.cjs` with
  `AGENTDECK_TEST_COPILOT` set to the absolute standalone executable path.
  The offline loopback fixture verifies `view`, `grep`, and `glob` in the
  workspace and refusal of direct and linked reads and searches outside it.
  Keep `--disallow-temp-dir` in the adapter so the CLI's default permission
  for system temporary files does not extend the consultation's scope.
- **Synchronous read-only consults**: Codex, Claude, Antigravity, and Copilot advertise
  `ask_{agent}` alongside the durable start tool, as does Kimi with explicit
  model credentials or an active supported sign-in. Verify that a consult waits
  for the redacted answer, and that stopping the wait leaves the job running
  until the caller explicitly requests job cancellation or it reaches a
  terminal outcome.
- **Relay outcomes**: Verify that the detached runner records completed, failed,
  cancelled, and timed-out jobs in alert history with only job metadata.
  Concurrent routing of the same job status produces one history entry and
  permits one desktop delivery. Verify the category switch and history filter.
- **Standalone job controls**: Inspect a job through the installed launcher and
  request cancellation. Verify that a different workspace or provider cannot
  cancel it, and that the status response and sidebar show the recorded stop
  scope without exposing raw metadata.
- **Relay sidebar cancellation**: Active AgentDeck cards can request
  cancellation without sending a workspace path from the webview. A moved
  Fleet pointer cannot redirect a request from the displayed card. Verify
  that the card shows `Cancelling` until the runner publishes an outcome.
- **Relay timing**: Active cards update elapsed time and heartbeat age locally
  without polling for metadata or moving keyboard focus. A terminal card with
  a finish time keeps its elapsed duration fixed.
- **Relay requested overrides**: Persist explicit model and reasoning overrides
  for owned jobs through runner completion. Show supplied values on the Relay
  card. Keep unknown defaults absent and omit model values that look like
  absolute paths or credentials.
- **Standalone write staging**: Prepare explicit file copies and record
  their original content digests and permission bits. Verify that overlapping
  claims, traversal, links, and extra files in staging are refused. A copy
  that still shares its publication link never receives a file claim. Inspection
  reports changed targets and original drift. Abandon releases the claim and
  removes the private copies.
- **Runner attachment**: Link a stage to one durable job before spawn. The
  installed runtime fixture must edit the staged copy from the staged
  directory, preserve the original, and publish the stage ID with job status.
  Verify that duplicate job submissions remain idempotent and that the
  abandon command refuses an active stage.
- **Attached stage review**: On Windows, match the linked job and recheck
  the native Job Object receipt before inspecting or abandoning a stage.
  Verify that a missing or invalid receipt preserves the claim and staged
  files. A POSIX process-group record alone provides insufficient evidence
  for attached stage review and abandonment.
- **Pre-launch abandonment**: Release a linked file claim after a failed
  runner spawn, a verified failure to start the supervisor or native worker,
  a verified cancellation before worker launch, or recovery of a runner that
  crashed before handing off to the supervisor. Recheck a
  native pre-launch receipt when one was recorded. Refuse review and apply
  on never-launched stages and preserve claims if supervision may have begun
  without verified stop evidence. After a Windows runner exits before
  publishing its result, verify that recovery accepts a pre-launch receipt
  only if it matches the persisted handoff digest and no ready file exists.
- **Relay sidebar diff**: Use Review Diff to select a changed file and open
  read-only original and staged snapshots in the editor. Verify that a
  stale card, an invalid stop receipt, an unassigned path, or unsupported
  text cannot open a diff. A diff for a drifted file identifies the current
  original as its comparison source. The webview exchanges opaque
  request IDs and results without receiving file contents or workspace paths.
- **Stage apply and recovery**: On Windows, apply verified staged file
  replacements, creations under existing directories, and explicitly
  reviewed deletions. Verify that an omitted deletion, original drift, or
  extra staged file prevents changes. Inject a mid-apply failure and verify
  rollback, including when a new file retains its temporary publication link.
  Verify that recovery preserves interrupted journals and refuses
  to overwrite an original that has changed since the attempted apply.
- **Relay sidebar apply**: List the original workspace and exact files to
  write or delete in an editor confirmation. Declining or moving the Fleet
  pointer before confirming leaves originals untouched. Freeze and compare
  the confirmed revision before publishing the apply transaction. Reject a
  modified stage and require another confirmation.
- **Relay sidebar abandonment**: Confirm discarding the specified stage and
  recheck its linked job before releasing file claims. Verify that dismissing
  the confirmation, a moved Fleet pointer, an active worker, or invalid stop
  proof preserves the stage. Preserve applied backups and interrupted
  transactions. Remove stage actions from a job once its stage is closed.
  When stop evidence records that the worker never launched, offer Abandon
  and refuse diff or apply requests by rechecking the current job and stage.
- **Stage tool registration**: All five Relay routes list `crew_job_status`,
  `crew_job_apply`, `crew_job_abandon`, and `crew_job_recover`. Verify
  that live workers cannot invoke mutations, stage recovery and worker
  recovery select distinct ID types, and apply refuses a held stage lock.
  Verify that a review revision from stage status blocks apply if the staged
  changes have changed since inspection.
- **Codex staged write start**: Windows advertises `ask_codex_write_start`.
  Require an absolute workspace and exact allowed files. Check that the
  Codex command requests the workspace-write sandbox for the staged copies,
  keeps user configuration out of the launch, and passes the prompt and scope
  over stdin. Verify keyed submissions return the same job and stage IDs,
  and that only a separate reviewed apply changes the original.
  The opt-in `test/native/codex-relay.test.cjs` fixture also starts an
  installed-runtime job with the real Windows CLI. Verify the staged copy
  changes, the sandbox refuses writes to the original and a separate temp
  file, review succeeds after verified worker exit, and applying the
  reviewed revision changes the original.
- **Synchronous Codex staged write**: Windows advertises `ask_codex_write`.
  Verify that the result includes both IDs and bounded output when available.
  Cancelling the call's wait must leave the detached job and stage active
  until the worker finishes or the caller separately cancels the job.
- **All 5 CLI Adapters**: Stdio MCP servers via `launcher.cjs mcp {codex|claude|agy|copilot|kimi}` with per-call `model` and `reasoning_effort` overrides, Copilot piped-stdin support + best-effort MCP `notify` tool, and Kimi upgraded to full durable async parity.
  - **Antigravity native compatibility**. Set `AGENTDECK_TEST_AGY` to an absolute
    native `agy` executable path and run
    `npm run test:fast -- test/native/agy-stream.test.cjs`. The test uses an
    isolated CLI home and a Gemini-compatible fixture on loopback. It verifies
    one stdin turn, a native read by absolute path, the tool declarations sent
    to the model, and rejection of an unknown profile before any model request.
    The startup event reports the CLI tool registry. Inspect model requests
    to verify the selected profile's actual tools.
    Run the opt-in `test/native/agy-acp.test.cjs` with the same executable to
    evaluate ACP's approval boundary. On Windows with agy 1.5.25, the fixture
    observed one approval for an assigned file and then a native read outside
    the workspace with no second approval and no client filesystem callback.
    The fixture uses plan mode, strict review, an explicit read-ask rule, and
    the terminal sandbox. The outside file contains only synthetic data.
    The stream JSON fixture also checks the CLI's allow, deny, and
    `PreToolUse` behavior. On Windows with agy 1.5.25, a targeted deny
    refused direct and linked reads of the named outside directory, and a
    wildcard deny refused every read, including the assigned file. A
    workspace allow alone and a hook that exited unsuccessfully both let
    outside contents reach the loopback model. The installed Relay worker
    uses a private home and its owned reader to avoid this native read path.
    The same fixture also checks a separate CLI home and a scratch profile
    with an authenticated, workspace-scoped reader. The model sees the
    reader and the CLI's task and resource tools. The reader returns the
    assigned file and refuses both direct and linked outside paths. The
    private home keeps the global fixture server disconnected. The installed
    worker exposes the same reader through the stable launcher. Verify that
    resource tools cannot reach the global server or read a file URI through
    the owned server. The worker test uses a synthetic Gemini key. On Windows,
    a separate native `/usage` check with a fresh private home found four
    quota windows using the existing sign-in without sending a model prompt.
    Verify tool discovery and migration when Antigravity CLI 1.5.25 or newer
    is available. If unavailable, keep existing Frenemy registrations.
  - **Antigravity SDK compatibility**. Install `google-antigravity==0.1.24`
    in a dedicated Python environment and set `AGENTDECK_TEST_AGY_SDK_PYTHON`
    to its absolute Python executable path. Run
    `npm run test:fast -- test/native/agy-sdk-scope.test.cjs`. The loopback
    model sees only the fixture's workspace reader. Verify an assigned file
    read, refusal of direct and linked outside paths, and rejection of the
    disabled built-in reader. The SDK test uses a synthetic Gemini API key.
    The native CLI worker is the transport used for existing-account Relay.
  - **Kimi native compatibility**. Set `AGENTDECK_TEST_KIMI` to an absolute Kimi Code executable path or an unpacked Kimi Code npm `dist/main.mjs` path. Run `npm run test:fast -- test/native/kimi-kap.test.cjs`. The probe uses an environment-configured fixture model on loopback. It checks request authentication, rejects missing profiles, verifies workspace-profile precedence, and checks that a private working directory keeps the consult profile while reading a project file by absolute path and returning a completed reply. It uses temporary homes and runs only when explicitly selected.
  - **Kimi detached consults**. Verify that the explicitly configured route
    sends prompts through private stdin and a bearer-authenticated loopback
    session and retains only a bounded redacted answer. Verify that AgentDeck
    checks the private working directory and the required Read, Grep, and Glob
    permission rules before sending the prompt. Approve an in-workspace read,
    refuse direct and linked reads outside the workspace and outside search
    roots, and confirm recursive Grep and Glob skip a linked directory in the
    native fixture. With the npm build,
    verify discovery from a global npm prefix on PATH without `KIMI_BIN`.
    Verify provider state
    cleanup after completion, cancellation, and recovery after verified
    worker exit.
  - **Kimi access-token transport**. The native loopback fixture verifies
    bearer authentication and failure on HTTP 401 with only a synthetic
    access token in the worker home. Verify that no refresh is attempted
    and the source credential file stays byte-identical. An installed Relay
    fixture verifies account discovery, the managed model and endpoint
    projection into the private child, secret redaction, and refusal of
    expired credentials. The native loopback and installed Relay fixtures
    satisfy this gate. A check against the live service is optional when a
    Kimi Code account is available.
  - **Kimi staged writes**. The configured Windows route offers
    `ask_kimi_write_start` and `ask_kimi_write`. Verify that the private Kimi
    session requests one approval per file operation and that Relay approves only
    regular, unshared files from the linked stage's exact file list. An
    unassigned target or a linked staged file fails the job. Verify that only
    a separate reviewed apply changes the original.
- **No-Kill Supervision Contract**:
  - `*_start` / `*_write_start` default to `timeout_seconds = 0` (no watchdog kill) and a 24h Fleet silence budget. Verify that owned runs publish `max_silence_s` in metadata and `maxSilenceSeconds` in status. With an explicit timeout the silence budget is the timeout plus 60 seconds. Only the worker timeout governs termination.
  - Verify that the Relay Logs editor can preview a detached run's bounded `runner.log` while the job is active. The log records lifecycle transitions and the outcome without including prompts, worker output, command arguments, or paths.
  - Detached runner survives MCP client disconnect/timeout and VS Code close; uses non-breakaway Windows Job Object cached **once** under `~/.agentdeck/bin/windows-job-supervisor-{hash}.exe` (compiled on-demand via built-in .NET `csc.exe`, zero `node-gyp`) on Windows and `-pgid` process group on POSIX.
  - Durable jobs write `{ jobId, workdir, durableRunDir, parentProvider?, parentSessionId?, parentJobId? }` discovery pointers into `~/.fleet/jobs/` and propagate `AGENTDECK_PARENT_PROVIDER`, `AGENTDECK_PARENT_SESSION_ID`, `AGENTDECK_PARENT_JOB_ID`, and `AGENTDECK_RELAY_JOB_ID` to spawned workers so the `Relay` tab discovers jobs across workspaces and the `Live` tab nests cross-provider & multi-agent children cleanly without duplicate hook rows.
  - `crew_job_apply` refuses to apply unless `quiescence.state === 'verified_stopped'`, files are within `allowed_files` (no path traversal or symlink escape), and original files have not drifted (`drift_blocked` preserves staging non-destructively); `crew_job_recover` verifies dead OS processes and unlocks `orphaned` runs.
  - **POSIX recovery**: Verify the runner has exited and the persisted worker
    process group is absent before recording `runner_lost`. Live or
    unverifiable jobs stay blocked. Evidence is process-group scoped.
  - **Windows recovery**: Verify the runner has exited and the native receipt
    confirms the original non-breakaway Job Object is empty. Match the receipt
    against the supervisor and worker identities and launch-token digest
    recorded by the runner. Compare the runner's recorded creation time if
    its PID now belongs to another process. Verify that missing or mismatched
    receipts and nonzero process counts leave the run unchanged. A failed
    job with unknown quiescence can be recovered as `runner_lost` once the
    same stop evidence is verified. Its linked edits can be reviewed or
    abandoned, and apply stays blocked. Verify that the sidebar's Recover
    Job action uses the current owned job record and rejects a moved Fleet
    pointer. The webview sends only the job ID and its scoped action ID.
  - Durable job completion/failure routes through the unified Alert Router (`relayJob` category, deduplicated by `(jobId, status)`), and Copilot's best-effort MCP `notify` tool writes sanitized `AgentEvent` records without blocking the worker.
  - Verify the Copilot worker receives a session-only server that exposes only
    `notify`. The endpoint requires an active owned Copilot run, ignores supplied
    message text and session IDs, and records each notification kind once per job.
- **MCP Migration**: `agentdeck mcp plan|apply|remove|rollback` migrates legacy Frenemy MCP registrations in `~/.codex/config.toml` and equivalent Claude/Antigravity/Copilot/Kimi configs to `launcher.cjs` while preserving unrelated servers.
  - **Codex config**: Preview and migrate eligible peer registrations through
    the installed launcher. Verify nested legacy settings, same-name user
    entries, exact-byte rollback, and refusal after config drift.
    Plan and apply report unavailable peers that still use Frenemy in
    `retainedLegacy`. Verify those registrations survive migration and that
    they do not require `--replace-legacy` for a subsequent apply.
  - **JSON driver configs**: Verify the equivalent lifecycle for Claude,
    Antigravity, Copilot, and Kimi user configs. Keep unrelated values and
    numeric literals intact and preserve user-supplied server options.
  - **Uninstall**: Verify owned hook and user MCP removal together. Preserve
    unrelated entries and report malformed configs while completing cleanup
    of the other files. Keep backup IDs available for rollback.
- **Pass criteria**: Automated tests verify a silent detached worker survives parent MCP exit and VS Code host shutdown, `cancel` terminates the entire child process tree, `crew_job_recover` handles orphaned runs, `crew_job_apply` rejects active workers / out-of-scope edits / drifted files, Copilot `notify` routes cleanly, cross-workspace discovery finds the job, and completion fires exactly one `relayJob` alert.

---

## 4. Remaining Work & Acceptance Gates

### Milestone F — Option B UI Parity, Status Bar & First-Run Import
- Implements all visual components, tokens, interactions, and states specified in `docs/UI-DESIGN.md` and `docs/mockups/*.jpg`:
  - Immediate non-blocking `init` RPC flush followed by incremental `*:update` messages.
  - All 6 providers in `Quotas` rendering **one independent, collapsible card per saved account** (e.g., 2x Codex cards, 2x Antigravity cards, 2x Claude Code cards — zero account-hiding dropdowns!) with live 5h/weekly bars, vertical pace ticks, hover tooltips, Usage Limit Reset Grants dropdown, 10-conv Context dropdown on active cards, one-click `Switch` on non-active cards, and `Accounts` drawer for Add/Import/Lock/Auto-Switch/Backup.
  - Background refresh keeps **all saved accounts** updated (so accounts used in another browser/device remain live in `Quotas` and the status bar hover tooltip at all times).
  - All 6 providers in `Live` (chips, real chat titles, context/account badges, collapsed 1-line `↳` worker summary strip, expanded `WORKERS` multi-agent/subagent/cross-provider box with running-first sorting + >3 completed folding + `<=2` inline depth cap + detached survivor promotion, action trail drawer, `Remove this row`).
  - Instant-save `Alerts` toggles (all 7 categories) + filterable history + pinned bottom alert strip.
  - `Relay` tab (5-CLI MCP health pills, quota-aware advisory banner, durable job cards with log tail / quiescence / Cancel / Diff / Apply).
  - Unified Status Bar (`agentDeck.quotas`, neutral default background with **no** yellow/red `backgroundColor` tinting when an individual provider runs low or hits 0%, scoped `MarkdownString.isTrusted = { enabledCommands: [...] }` hover tooltip with escaped labels, live count, mute icon) + adjacent optional Context Window item (`agentDeck.contextWindow`).
  - One-shot non-destructive first-run import of `quotaNexus.*` settings & history (guarded by `globalState` migration marker so user-edited `agentDeck.*` values are never overwritten) + Diagnostics view reporting missing/unsupported capabilities and active legacy/coexisting extensions (`kamalpulaparthi.notifier`, `quota-nexus.quota-nexus`, `local.snitch`, `wannanbigpig.codex-accounts-manager`, and `growthjack.claude-code-usage` — specifically flagging duplicate log scanning & Claude OAuth token write-back conflicts, matched defensively by extension ID or `packageJSON.name`). Reserve the compact `Deep Usage` sidebar header button & card-footer link hook cleanly for Milestone H.
- **Pass criteria**: Webview DOM/RPC tests cover all 4 tabs, every error/empty/opt-in-off/reset-due state, instant alert toggle revert-on-error, Markdown escaping on untrusted account labels, ARIA/keyboard navigation, and VS Code extension-host smoke test (`test/vscode-smoke.cjs`) passes.

### Milestone G — CI, Hook Latency, Reliability & Release Verification

*(Pre-Milestone G runtime debt — shared `workspace-paths.ts` / `worker-support.ts`, cross-platform `processStartedAt` PID-reuse recovery, bounded internal reads, `kimi-kap.test.cjs` skip guards, and `npm run test:native` — is tracked separately so Milestone G focuses directly on release hardening and cutover.)*

- **VSIX Bundling & Packaging Hygiene**: Bundle the extension and webview entry points (eliminating the ~190-file `vsce` warning) while preserving standalone runtime packaging (`package:runtime`), `verify:packages`, `LICENSE`, `THIRD-PARTY-NOTICES.md`, vendored parser licenses, and `windows-job-supervisor.cs` + license across both archives and staged `~/.agentdeck/runtime/releases/{sha256}/`.
- **Cross-OS Relay Auth & Supervision Verification**:
  - Verify how native `agy` authenticates on macOS and Linux when `AgyRelayAdapter` isolates `HOME`/`XDG_*` into `~/.agentdeck/agy-relay-runs/<jobId>`. Either project read-only auth (matching `KimiAccountCredentials` without copying rotating refresh tokens) or gate POSIX `isEnabled()` honestly and record the verified behavior in `docs/SOURCE-BASELINE.md`.
  - Verify `processStartedAt` / `recordedRunnerExited` PID-reuse recovery across Windows, macOS, and Linux in CI; replace `powershell.exe` in `windowsProcessStartedAt` if lock/job latency warrants it.
- **Hook Latency Benchmark Protocol**:
  - Benchmark `launcher.cjs hook <provider> <event>` across `codex`, `claude`, `cursor`, `kimi`, and `antigravity` beat events in an isolated temp home using **20 warm invocations** (and report cold first-run separately) on Windows and POSIX, targeting **`<150ms` median** for the Node launcher path.
  - On Windows, report Codex's PowerShell hook wrapper overhead separately from the Node launcher median so shell startup latency is transparent rather than conflated with dispatcher regressions.
- **Final Cutover**: In an isolated profile, verify that AgentDeck operates after retiring the original extensions and Frenemy runtime. Confirm that no hook or MCP entry still points to a retired component and that unrelated registrations remain intact.
- **Release Reliability Check**: Verify corrupt derived JSON quarantine & graceful recovery (`{file}.corrupt-{epochMs}` capped at 3), bounded external timeouts & exponential backoff on failing endpoints, deterministic `Disposable` teardown of timers/watchers/workers, zero unhandled promise rejections, diagnostic logging for operational background failures (not silent `.catch(() => undefined)`), and redacted `agentDeck.showDiagnostics` report.
- **CI Pipeline**: Runs clean `npm run typecheck`, `npm run lint`, `npm run check:arch`, `npm run check:docs`, `npm test`, `npm run package:vsix`, `npm run package:runtime`, and `npm run verify:packages` (plus `npm run test:native` cleanly skipping unconfigured providers). Add explicit `npm run check:arch` and `npm run check:docs` fast-fail steps to `.github/workflows/ci.yml` when pushing with `workflow` scope.
- **End-to-End Smoke**:
  - Verify desktop notification & window-reset alert delivery with **VS Code completely closed**.
  - Verify VSIX upgrade atomically updates runtime behind `launcher.cjs` without altering any provider hook file.
  - Verify zero mutations to real `~/.agentdeck`, `~/.codex`, `~/.claude`, `~/.gemini`, `~/.cursor`, `~/.kimi-code`, `~/.fleet`, or `~/.vscode` during test runs.

### Pre-Milestone H Preparation (Complete Before Starting H1)
Before implementing `src/runtime/analytics/` and the Main Editor Explorer, complete these focused prerequisites so Milestone H starts cleanly:
1. **Unify source reader caching**: Migrate `AntigravitySubagentReader` (`src/runtime/sources/antigravity-transcripts.ts`) from its hand-rolled cache onto `FileReadCache` (`src/runtime/read-cache.ts`) so `sources/{codex,claude,antigravity}-*` share one consistent incremental reader pattern before `analytics/` consumes them.
2. **Confirm second webview bundle target**: Ensure `tsconfig.webview.json` / the bundler configured in Milestone G cleanly emits a separate `media/analytics/*` bundle without adding any analytics code to the sidebar webview (`media/modules/*`).
3. **Follow the canonical Milestone H contracts pinned in `docs/ARCHITECTURE.md` (§3.1 & §5)**: `UtcBucketAggregate`, `AnalyticsPreferences`, `ExportOptions`, `AdviceRecommendation`, per-root `CLAUDE_CONFIG_DIR` indexing (`claude-{homeHash}.index.json` per root from `claudeHomes()`, merged in memory), VS Code-only `SecretStorage` BYOK Advice (Anthropic Messages & OpenAI-compatible Chat Completions; CLI runs deterministic local insights only), manual LiteLLM / `customModelPricingJson` precedence, VS Code-only `public_repo` GitHub session isolation, and the `agentdeck analytics` CLI subcommand flags.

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
