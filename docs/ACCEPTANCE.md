# AgentDeck Verification & Acceptance Contract

This document records merged work and the behavior each milestone must preserve.
The [design parity register](DESIGN-PARITY.md) tracks outstanding requirements and release evidence.

---

## 1. Current Implementation Audit Snapshot

**Merged baseline through `d67c8e5`.** Sections 2–4 retain the original commit references and pass criteria.
Section 5 tracks outstanding work. A merge records delivery. A release decision requires current evidence.

**Historical merge references** include Milestones A `1c78858`, B `fff1aaf`, C `fe41606`, D `594ef0d`, Debt Paydown Waves 1–3 `34bd056` / `7f90411` / `050b274` / `ec61e31`, Milestone E `80bbae3`, Neutral Status Bar spec `1adc23d`, Pre-Milestone G hardening `1218bf6`, Milestone F `0243721` + UI/account/Live refinements `a90ea18` / `3dd8a80` / `32157ca` / `eb2e3c9`, Milestone G `5859bf4`, and Milestone H `1d06c01` [H1] / `e0667b4` [H2] / `3f141f4` [H3] / `778d46b` [H4] / `6f228f0` [H5] / `d99a52b` [H6] / `268c330` [H7].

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
- **Antigravity Hooks**: `agentdeck hooks plan|apply|remove|rollback antigravity` writes into the owned **`"agentdeck"`** namespace in `~/.gemini/config/hooks.json` (and workspace `.agents/hooks.json` when selected), `--replace-legacy` cleans legacy `"snitch"` (including legacy `snitch.PreInvocation` beat handlers) and Notifier handlers while preserving unrelated `PreInvocation` handlers and sibling namespaces, and deduplicates when both scopes fire.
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

### Milestone F `[DONE]` (`0243721`, refined in `a90ea18`, `3dd8a80`, `32157ca`, `eb2e3c9`) — Option B UI Parity, Status Bar & First-Run Import
- Implements all visual components, tokens, interactions, and states specified in `docs/UI-DESIGN.md` and `docs/mockups/*.jpg`:
  - Immediate non-blocking `init` RPC flush followed by incremental `*:update` messages, with `body { padding: 0; }` matching Quota Nexus's compact outer gutters.
  - All 6 providers in `Quotas` rendering **one independent, collapsible card per saved account** via the OOP `QuotaCard` hierarchy (`src/webview/quota-cards/`) with live 5h/weekly bars, vertical pace ticks, hover tooltips, dropdown-style Usage Limit Reset Grants, 10-conv Context dropdown on verified active cards (including Antigravity Context `%` + model/effort/capacity and cached-reset active fallback), one-click `Switch` on non-active cards, drag/button provider reordering, and `Accounts` drawer for Add/Import/Rename/Lock/Auto-Switch/Backup.
  - Background refresh attempts to update **all saved accounts** under the provider's refresh and opt-in rules. Quotas and the status bar hover identify cached readings when only a previous observation is available, such as when a saved Antigravity account's hub disconnects or Claude usage-limit fetching is off. Accounts without a reading remain visible with an unavailable state.
  - All 6 providers in `Live` (chips, real chat titles, actual token context `Ctx <used> / <capacity>` reading `capacityTokens`, account badges, active/waiting-first sorting, 30-minute stale-active expiry across native and Fleet/shell rows, collapsed 1-line `↳` worker summary strip, expanded `WORKERS` multi-agent/subagent/cross-provider box with running-first sorting + >3 completed folding + `<=2` inline depth cap + detached survivor promotion, action trail drawer, `Remove this row`).
  - Instant-save `Alerts` toggles (all 7 categories) + filterable history + pinned bottom alert strip.
  - `Relay` tab (5-CLI MCP health pills, quota-aware advisory banner, durable job cards with log tail / quiescence / Cancel / Diff / Apply).
  - Unified Status Bar (`agentDeck.quotas`, neutral default background with **no** yellow/red `backgroundColor` tinting when an individual provider runs low or hits 0%, scoped `MarkdownString.isTrusted = { enabledCommands: [...] }` hover tooltip with escaped labels, live count, mute icon) + adjacent optional Context Window item (`agentDeck.contextWindow`).
  - One-shot non-destructive first-run import of `quotaNexus.*` settings & history (guarded by `globalState` migration marker so user-edited `agentDeck.*` values are never overwritten) + Diagnostics view reporting missing/unsupported capabilities and active legacy/coexisting extensions (`kamalpulaparthi.notifier`, `quota-nexus.quota-nexus`, `local.snitch`, `wannanbigpig.codex-accounts-manager`, and `growthjack.claude-code-usage` — specifically flagging duplicate log scanning & Claude OAuth token write-back conflicts, matched defensively by extension ID or `packageJSON.name`). Reserve the compact `Deep Usage` sidebar header button & card-footer link hook cleanly for Milestone H.
- **Pass criteria**: Webview DOM/RPC tests cover all 4 tabs, unified OOP `QuotaCard` rendering across Codex/Antigravity/Claude/Copilot (including collapsible Copilot, dedicated action rows, tight collapsed Context, and independent local/CLI fallback cards with zero duplicated bars), every error/empty/opt-in-off/reset-due state, instant alert toggle revert-on-error, Markdown escaping on untrusted account labels, ARIA/keyboard navigation, rendered visual layout verification against `docs/mockups/tab-quotas.jpg` & `docs/mockups/analytics-overview.jpg`, and VS Code extension-host smoke test (`test/vscode-smoke.cjs`) passes.

### Milestone G `[DONE]` (`5859bf4`, Pre-G hardening `1218bf6`) — CI, Hook Latency, Reliability & Release Verification

*(Pre-Milestone G runtime debt — shared `workspace-paths.ts` / `worker-support.ts`, cross-platform `processStartedAt` PID-reuse recovery, bounded internal reads, `kimi-kap.test.cjs` skip guards, and `npm run test:native` — completed in `1218bf6`.)*

- **VSIX Bundling & Packaging Hygiene**: Bundle the extension and webview entry points (eliminating the ~190-file `vsce` warning) while preserving standalone runtime packaging (`package:runtime`), `verify:packages`, `LICENSE`, `THIRD-PARTY-NOTICES.md`, vendored parser licenses, and `windows-job-supervisor.cs` + license across both archives and staged `~/.agentdeck/runtime/releases/{sha256}/`.
- **Cross-OS Relay Auth & Supervision Verification**:
  - Verify how native `agy` authenticates on macOS and Linux when `AgyRelayAdapter` isolates `HOME`/`XDG_*` into `~/.agentdeck/agy-relay-runs/<jobId>`. Either project read-only auth (matching `KimiAccountCredentials` without copying rotating refresh tokens) or gate POSIX `isEnabled()` honestly and record the verified behavior in `docs/SOURCE-BASELINE.md`.
  - Verify `processStartedAt` / `recordedRunnerExited` PID-reuse recovery across Windows, macOS, and Linux in CI; replace `powershell.exe` in `windowsProcessStartedAt` if lock/job latency warrants it.
- **Hook Latency Benchmark Protocol**:
  - Benchmark `launcher.cjs hook <provider> <event>` across `codex`, `claude`, `cursor`, `kimi`, and `antigravity` beat events in an isolated temp home using **20 warm invocations** (and report cold first-run separately) on Windows and POSIX, targeting **`<150ms` median** for the Node launcher path.
  - On Windows, report Codex's PowerShell hook wrapper overhead separately from the Node launcher median so shell startup latency is transparent rather than conflated with dispatcher regressions.
  - Run `npm run build` then `npm run benchmark:hooks` on an idle host. Each row uses a fresh temporary AgentDeck home and measures subprocess start through exit. The first run measures fresh AgentDeck state with the host's normal filesystem cache. The next 20 runs use the same session and unique tool calls. The benchmark checks the provider stdout contract and confirms that every beat reached the event store. Only Node launcher medians determine the exit status.
  - Build the VSIX with `npm run package:vsix` and pass `npm run benchmark:hooks -- --vsix` to measure the companion from the compact extension distribution.
  - On Windows x64 with Node 22.23.5, the packaged launcher measured 138.0 ms (Codex), 143.7 ms (Claude), 138.7 ms (Cursor), 137.3 ms (Kimi), and 140.1 ms (Antigravity). First runs ranged from 195.8 to 237.8 ms. The separately measured Codex PowerShell wrapper had a 391.2 ms median.
  - The standalone launcher on the same host measured 138.3 ms (Codex), 132.3 ms (Claude), 137.8 ms (Cursor), 136.8 ms (Kimi), and 139.7 ms (Antigravity). First runs ranged from 124.2 to 155.1 ms. The separately measured Codex PowerShell wrapper had a 380.9 ms median.
  - Run the standalone launcher benchmark explicitly with `npm run benchmark:hooks` after functional tests exit. The benchmark reports timings and enforces the warm latency target independently of `npm test`. Hosted Node 22 jobs also measure the packaged launcher in a separate informational step. Use idle-host measurements to verify the release target.
  - Hosted Node 22.23.5 runs met the 150 ms target for all five providers. The macOS arm64 medians were 80.9 ms (Codex), 58.4 ms (Claude), 57.0 ms (Cursor), 60.8 ms (Kimi), and 59.0 ms (Antigravity). Linux x64 recorded 59.3, 59.0, 59.2, 57.2, and 59.2 ms in the same order. First invocations ranged from 46.0 to 67.4 ms on macOS and from 50.1 to 51.4 ms on Linux. See the [hosted benchmark run](https://github.com/Juhidx/AgentDeck/actions/runs/48183744169).
- **Final Cutover**: In an isolated profile, verify that AgentDeck operates after retiring the original extensions and Frenemy runtime. Confirm that no hook or MCP entry still points to a retired component and that unrelated registrations remain intact.
  - The packaged smoke scenario `cutover` migrates fixture Notifier and Frenemy registrations, retires their fixture files, and uses the installed launcher after the VS Code test instance exits. It checks that an unrelated handler and MCP server survive.
- **Release Reliability Check**: Verify corrupt derived JSON quarantine & graceful recovery (`{file}.corrupt-{epochMs}` capped at 3), bounded external timeouts & exponential backoff on failing endpoints, deterministic `Disposable` teardown of timers/watchers/workers, zero unhandled promise rejections, diagnostic logging for operational background failures (not silent `.catch(() => undefined)`), and redacted `agentDeck.showDiagnostics` report.
  - `AgentDeck: Show Diagnostics` includes the latest hook and quota reset watcher failures. The packaged smoke confirms that it ignores a damaged record and strips unknown fields from a readable one. The quota refresh scheduler test checks 15-second and 30-second retries after failures and confirms that disposal stops polling. The HTTP fixture stalls the response body and verifies that the default usage timeout still ends the request.
- **CI Pipeline**: Runs `npm run typecheck`, `npm run lint`, `npm run check:arch`, and `npm run check:docs` before the functional suite. It then runs `npm test`, `npm run test:native` with clean skips for unconfigured providers, `npm run package:vsix`, `npm run package:runtime`, and `npm run verify:packages`.
- **End-to-End Smoke**:
  - Verify desktop notification & window-reset alert delivery with **VS Code completely closed**. The `cutover` scenario exercises the detached delivery path for a migrated completion hook and both quota windows with a fixture for the OS notification executable. Native popup visibility and sound require an interactive check.
  - Close existing VS Code windows and run `npm run smoke -- --code <path-to-VS-Code-executable> --native-desktop cutover` from an external terminal. After the isolated VS Code instance exits, observe the Claude completion alert followed by the separate Codex 5-hour and weekly reset alerts. The scenario enables sound and checks delivery records in temporary provider homes.
  - On Windows, an interactive run from PowerShell started with zero VS Code processes. The native notification executable returned success for the Claude completion and both Codex reset alerts after the isolated host exited. The operator confirmed that each alert displayed a popup and played a sound. Zero VS Code processes remained after the run.
  - Run the packaged smoke scenario `upgrade` to verify that VS Code activation moves the installed release pointer behind `launcher.cjs` and preserves all five pre-existing provider hook configs byte-for-byte. The scenario also checks attribution and the native supervisor source in the new staged release.
  - Verify zero mutations to real `~/.agentdeck`, `~/.codex`, `~/.claude`, `~/.gemini`, `~/.cursor`, `~/.kimi-code`, `~/.fleet`, or `~/.vscode` during test runs.

---

## 4. Milestone H Acceptance & Regression Gates

### Pre-Milestone H Preparation `[DONE]`
Before implementing `src/runtime/analytics/` and the Main Editor Explorer, these focused prerequisites were completed so Milestone H started cleanly:
1. **Unify source reader caching** — completed in Milestone G. `AntigravitySubagentReader` (`src/runtime/sources/antigravity-transcripts.ts`) now uses `FileReadCache` (`src/runtime/read-cache.ts`), sharing the incremental reader pattern used by Codex and Claude.
2. **Confirm second webview bundle target**: `tsconfig.webview.json` and the bundler accept a separate analytics entry and emit `media/analytics/analytics.js`. In a temporary build, a TypeScript analytics fixture typechecked, appeared in the analytics bundle, and left `media/modules/dashboard.js` byte-identical.
3. **Follow the canonical Milestone H contracts pinned in `docs/ARCHITECTURE.md` (§3.1 & §5)**: `UtcBucketAggregate`, `AnalyticsPreferences`, `ExportOptions`, `AdviceRecommendation`, per-root `CLAUDE_CONFIG_DIR` indexing (`claude-{homeHash}.index.json` per root from `claudeHomes()`, merged in memory), VS Code-only `SecretStorage` BYOK Advice (Anthropic Messages & OpenAI-compatible Chat Completions; CLI runs deterministic local insights only), manual LiteLLM / `customModelPricingJson` precedence, VS Code-only `public_repo` GitHub session isolation, and the `agentdeck analytics` CLI subcommand flags.

### Milestone H `[MERGED]` — Deep Usage Analytics & Historical Insights

All seven sub-phases merged on `main`. Their scope and pass criteria below define the original contracts.
Known gaps affect H1 preferences, H2 provider coverage, H3 controls, H4 insights and consent,
H5 comparison and sharing, and H7 ownership. Recheck H6 on the release candidate.

| Sub-Phase | Status | PR Focus | Primary Modules | Depends On |
| :--- | :--- | :--- | :--- | :--- |
| **Pre-H** | `[DONE]` | Reader cache unification & second webview bundle target | `src/runtime/sources/antigravity-transcripts.ts`, build/bundle scripts | Milestone G |
| **H1** | `[MERGED]` (`1d06c01`) | Shared contracts, OOP engine base, pricing catalog, preferences/inventory & worker runtime | `src/shared/{analytics,rpc}.ts`, `src/runtime/analytics/{collector,registry,pricing,worker,worker-client,coordinator}.ts` | Pre-H |
| **H2** | `[MERGED]` (`e0667b4`) | 6-provider collectors, UTC-hour projections, Weekly Value & standalone CLI (`agentdeck analytics`) | `src/runtime/analytics/{claude,codex,antigravity,copilot,hook-activity}.ts`, `src/runtime/commands/analytics.ts`, `src/runtime/cli.ts` | H1 |
| **H3** | `[MERGED]` (`3f141f4`) | Main Editor Explorer shell, core views (`Today`/`30d`/`All Time`/`Sessions`/`Projects`/`Data & Settings`) & sandboxed `ConversationViewer` | `src/extension/{analytics-panel,conversation-viewer}.ts`, `src/webview/analytics/*` → `media/analytics/*`, `package.json` | H2 |
| **H4** | `[MERGED]` (`778d46b`) | Deterministic insights, Claude Content/Branches/Workflows & opt-in `WeakMap`-sealed BYOK AI Advice | `src/runtime/analytics/{insights,advice}.ts`, Explorer `Insights`/`Branches` views | H3 |
| **H5** | `[MERGED]` (`6f228f0`) | Non-summing Compare, preview-first SVG/MD/CSV/JSON Exports, optional `public_repo` GitHub publish & vector Local Milestones | `src/runtime/analytics/{exporter,milestones}.ts`, Explorer `Compare`/`Export`/`Milestones` views, `package.json` | H3 |
| **H6** | `[MERGED]` (`d99a52b`) | Native Node `>=22.15` Codex `.jsonl.zst` archives, benchmarks, security/a11y sweep & smoke verification | `src/runtime/sources/codex-source.ts`, `src/runtime/analytics/codex.ts`, `test/vscode-smoke.cjs`, packaging/verify scripts | H4, H5 |
| **H7** | `[MERGED]` (`268c330`) | Cross-Provider Git Project View, Portable Overall/Project Backups & Matrix Compare Deduplication | `src/runtime/analytics/{project-identity,reconciliation-matrix,portable-archive,project-aggregator}.ts`, Explorer `Compare` → `Projects` & Backup UI, `src/runtime/commands/analytics.ts` | H6 |

#### H1 `[MERGED]` (`1d06c01`) — Analytics Core, Pricing Catalog, Shared State & Worker Infrastructure
- **Scope**:
  - Define canonical pure contracts in `src/shared/analytics.ts` (`UtcBucketAggregate`, `AnalyticsUtcHourIndexV1`, `AnalyticsPreferences`, `AnalyticsCapabilities`, `ProviderAnalyticsSnapshot`, `CompareAnalyticsSnapshot`, `ExportOptions`, `AdviceRecommendation`, `LocalDataInventoryEntry`, `IndexingProgress`) and scoped Explorer RPC unions in `src/shared/rpc.ts` (`AnalyticsExtensionToWebview`, `AnalyticsWebviewToExtension`) per [`docs/ARCHITECTURE.md`](./ARCHITECTURE.md) §3.1 and [`docs/UI-DESIGN.md`](./UI-DESIGN.md) §7.3.
  - Build the OOP runtime foundation under `src/runtime/analytics/`: `UsageAnalyticsCollector` → `IncrementalLogAnalyticsCollector` / `HookActivityAnalyticsCollector`, `UsageAnalyticsRegistry`, and `UsageAnalyticsCoordinator` (single-flight refresh, generation fence, in-memory snapshot cache).
  - Persist shared derived state under `~/.agentdeck/analytics/` using `writeAtomically` + directory locks (`locks.ts`) + corrupt-JSON quarantine (`{file}.corrupt-{epochMs}`, cap 3): `salt.key` (`0600` 32-byte random hex for HMAC-SHA256 file/project handles), `preferences.json` (`schemaVersion: 1`), `pricing-cache.json`, and value-free `inventory` / granular `clear` / `rebuild` maintenance primitives (never touching provider source logs).
  - Implement `PricingCatalog` (`src/runtime/analytics/pricing.ts`) with all 4 explicit policies (`Exact`, `Strict`, `Estimated` with Anthropic direct + AWS Bedrock `+10%`, `Heatmap Estimate`), `customModelPricingJson` validation & precedence (exact model ID before prefix `*` wildcard; applied in `Strict`/`Estimated`, never in `Exact`), explicit manual single-flight LiteLLM catalog refresh (`15s` timeout, `<=16 MiB` cap, strict schema validation, zero background network calls), USD storage invariant, and display-only currency conversion (`≈` prefix, bundled reference rates, zero exchange-rate network calls).
  - Implement `worker.ts` and `worker-client.ts` (`node:worker_threads` resolved `__dirname`-relative, cancelable streaming passes leaving last atomic checkpoint intact, `lstat` concurrency `8`, symlink/root-escape guard, `250ms` coalesced progress events).
- **Non-goals**: No provider-specific log parsers, CLI subcommands, or VS Code UI panels yet.
- **Pass criteria**: Unit tests verify `salt.key` HMAC stability (zero raw paths in index keys), corrupt `preferences.json`/`index.json` quarantine & recovery, all 4 `PricingCatalog` modes + wildcard precedence + manual LiteLLM timeout/size guards, worker cancel/checkpoint recovery, and `npm run check:arch` reports zero boundary/cycle violations.

#### H2 `[MERGED]` (`e0667b4`) — 6-Provider Collectors, Timezone Projections, Weekly Value & Standalone CLI
- **Scope**:
  - Implement concrete collectors sharing `src/runtime/sources/{codex,claude,antigravity}-source.ts`:
    - `claude.ts`: 4 disjoint buckets (`input`, `cache_write 5m` @ `1.25x` & `1h` @ `2.0x`, `cache_read` @ `0.1x`, `output`), cross-file `(messageId, requestId)` max-vector dedup, per-root `CLAUDE_CONFIG_DIR` indexing (`claude-{homeHash}.index.json` per `claudeHomes()` root, merged in memory), numeric content buckets (never persisting prompt text), Git branch & workflow aggregates, strictly read-only on Claude credentials.
    - `codex.ts`: prefer `last_token_usage` (never attributing active-context `total_tokens`), `freshInput = max(0, input - cachedInput)`, `reasoning <= output`, `(total, last)` replay dedup + 16-byte SHA-256 fork-prefix lineage dedup + active/archive exact-copy reconciliation, `root`/`subagent`/`approval-reviewer` roles, effort badges, and structural patch/tool/compaction counts.
    - `antigravity.ts`: `inputTotal = input_tokens + cache_read_tokens`, `step_index` last-wins dedup, model effort/tier suffix parsing, read-only join against `~/.agentdeck/sessions/` `projectLabel` basenames (falling back honestly to `Unattributed`), and `gemini` / `claude-gpt` pool split excluding `>=99.5%` saturated paid-overage pools from Weekly Value.
    - `copilot.ts` and `hook-activity.ts` (`cursor`, `kimi`): honest degraded quota-trend & hook turn/session/streak projections with **zero** fabricated token or USD figures.
  - Implement in-memory UTC-hour projections (`Today` 24h zero-filled, `7d`/`30d` daily + zero-I/O click-to-24h drill-down with explicit notice when a file spills `>720` hours to `utc-day`, `All Time` oldest-first Monthly → Daily → 24h, **Weekly API-Equivalent Value** aligned to `~/.agentdeck/quotas/history/` via evidence-weighted median with verified account-attribution guard, and non-summing **Compare** snapshots).
  - Register `agentdeck analytics` in `src/runtime/commands/` and `src/runtime/cli.ts` supporting all 13 subcommands (`summary`, `daily`, `monthly`, `sessions`, `projects`, `insights` [local stub until H4], `compare`, `export` [stub/JSON until H5], `pricing`, `config`, `inventory`, `rebuild`, `clear`) with `--json`, `--provider`, `--period`, `--tz`, `--currency`, and `--yes` dry-run guard on `clear`.
- **Non-goals**: No `.jsonl.zst` decompression (deferred to H6), no VS Code `WebviewPanel` (H3), no BYOK Advice (H4), no SVG heatmap/GitHub publish (H5).
- **Pass criteria**: Fixture tests verify all 3 provider token/dedup accounting formulas, multi-root `CLAUDE_CONFIG_DIR` isolation, degraded Copilot/Cursor/Kimi zero-fabrication guards, warm unchanged refresh reading `0` JSONL bytes, in-memory `timeZone` re-projection reading `0` bytes, Weekly Value overage exclusion & account-attribution guard, and standalone `agentdeck analytics ...` CLI working with VS Code closed.

#### H3 `[MERGED]` (`3f141f4`) — Main Editor Explorer Shell, Core Views & Sandboxed `ConversationViewer`
- **Scope**:
  - Implement `src/extension/analytics-panel.ts`: singleton Main Editor `WebviewPanel` (`"AgentDeck: Usage Analytics"`, `viewType: 'agentDeck.usageAnalytics'`, `retainContextWhenHidden: false`, `WebviewPanelSerializer`, visibility-aware refresh pause, deterministic worker cancellation & memory cache disposal on `Ctrl+W`/`onDidDispose`).
  - Parse incoming Explorer messages before dispatch. Validate the message discriminator and each payload against `AnalyticsWebviewToExtension`, including the shared `AnalyticsPreferencesPatch`, and test that invalid messages cannot trigger actions or write preferences.
  - Wire VS Code manifest entries (`agentDeck.analytics.enable`, `agentDeck.analytics.backgroundIndex` default `'whenExplorerOpen'`, `agentDeck.openAnalytics`, `agentDeck.analytics.rebuildIndex`, `agentDeck.analytics.refreshPricing`, `agentDeck.analytics.clearDerivedData`) and connect entry points from the sidebar header icon, provider card `Deep Usage ↗` link, status bar hover tooltip, and Command Palette (with `agentDeck.analytics.enable === false` hiding links and performing zero scans).
  - Implement `src/webview/analytics/*` compiling cleanly to `media/analytics/*` using an OOP `AnalyticsView` abstract base class + typed `AnalyticsViewRegistry` and composable chart/KPI primitives (`KpiStrip`, `StackedBarChart`, `DrillDownChart`, `ProjectMatrix`, `DataTable`) matching `docs/mockups/analytics-overview.jpg` and `docs/mockups/analytics-projects-and-insights.jpg` (strict CSP `default-src 'none'`, CSSOM-only styles, zero external chart libraries, WCAG AA & `@media (forced-colors: active)` tokens, `@container` responsive layout down to `~500px`, scroll-deferred live DOM patching `120ms`/`500ms` preserving scroll/focus/`<details>`/selection):
    - Two-level navigation: Provider Switcher (`role="tablist"`) + always-visible Multi-Account Strip when a provider has `>1` saved accounts (`analytics:selectAccount` with transparent home-wide log scope annotation) + capability-gated secondary tabs.
    - Core views: **Today** (24h chart, 4 KPIs, composition, models/efforts), **30 Days** (6-metric bar & stacked composition + zero-I/O click-to-24h drill-down + `"Indexed subtotal"` progress), **All Time** (Monthly → Daily → 24h + Weekly API-Equivalent Value), **Sessions** (search/sort/7d-30d-All/model filters, role/effort badges, Claude resume in CLI/extension), **Projects** (Git/Folder/Flat table + 30/90d **Project × Day Matrix** with `Heatmap`/`Stacked Bars`/`Stacked Area` × `Day`/`Week`/`Month` & HMAC project filters), and **Data & Settings** (shared `preferences.json`, custom pricing JSON, currency `≈`, value-free inventory table, modal-confirmed Rebuild/Clear).
  - Implement `src/extension/conversation-viewer.ts`: separate **`enableScripts: false`** `WebviewPanel` for opt-in read-only transcript viewing (10-round cap, HTML-escaped, secret-redacted).
- **Non-goals**: No Insights/Branches/BYOK Advice views (H4) and no Compare/Export/Milestones views (H5).
- **Pass criteria**: Extension + webview unit tests verify `<100ms` cached `analytics:init` hydration, zero `UsageAnalyticsCoordinator` calls when opening the sidebar (`Quotas`), `Ctrl+W` disposal cancelling active workers, scroll-deferred DOM patching, `ConversationViewer` enforcing `enableScripts: false` + 10-round cap + redaction, strict CSP, `npm run check:docs` parity, OOP `AnalyticsView` + reusable chart/KPI component structure, and a **rendered visual verification** (in VS Code or headless browser — not JSDOM alone) confirming visual fidelity to `docs/mockups/analytics-overview.jpg` and `docs/mockups/analytics-projects-and-insights.jpg` at full editor width and `~500px` split width.

#### H4 `[MERGED]` (`778d46b`) — Deterministic Insights, Claude Content/Branches/Workflows & Opt-In BYOK AI Advice
- **Scope**:
  - Implement `src/runtime/analytics/insights.ts` (`UsageInsightEngine`):
    - **Codex**: all 5 purely numeric structural rules (`multi-agent-share`, `effort-comparison`, `post-patch-tool-intensity`, `cache-context`, `approval-reviewer-share`) with quantified evidence pills and paste-ready constraint prompts.
    - **Claude**: calibrated numeric Content Attribution (prompts, tool results, assistant text, thinking, tool calls, skills, framework overhead — zero persisted prompt text), Efficiency chips (`Cost/msg`, `Tokens/msg`, realized cache savings, empirical Cache Warmth TTL), Today's Usage Attribution (`>=5%`), 5 Experimental Insights (cache-churn bill, cache warmth by model, big one-shot turns `>4k`, 24h active hours, Skill ROI), numeric-first opt-in Costliest Turns (redacted memory-only snippet only on explicit opt-in), **Branches** & **Workflows** tables, and opt-in Usage Diagnostics (elapsed-hour throughput & closed-day deltas).
    - **Antigravity**: role/effort/checkpoint efficiency summary.
  - Implement `src/runtime/analytics/advice.ts` (`AdviceOrchestrator`): strictly opt-in (default **OFF**), VS Code-only BYOK AI Advice & Usage Optimizer using `SecretStorage`-only API key (preserved across ordinary settings resets), aggregates-only by default (separate opt-in for bounded prompt samples), host `WeakMap`-sealed `PreparedAiInvocation` guaranteeing transmitted UTF-8 bytes match the inspected preview byte-for-byte (rejecting modified consent or data revisions), supporting Anthropic Messages and OpenAI-compatible Chat Completions, and persisting bounded local `advice-feedback.json` (helpful/not-helpful/applied/snooze + comparable-task effectiveness tracking).
  - Wire Explorer **Insights** & **Branches** tabs (`analytics:prepareAdvice`, `analytics:sendAdvice`, `analytics:feedbackAdvice`) and complete `agentdeck analytics insights` CLI (deterministic local insights only; never invokes BYOK network calls).
- **Pass criteria**: Fixture tests cover all 5 Codex rules, Claude calibrated attribution/efficiency/branches/workflows, `WeakMap` seal rejection on tampered consent or stale `dataRevision`, `SecretStorage`-only key isolation (zero key bytes in `analytics/` or diagnostics), zero network calls when `advice.enabled === false` or via CLI, Explorer Insights/Branches registered through `AnalyticsViewRegistry` with DOM/RPC tests, and rendered visual verification against `docs/mockups/analytics-projects-and-insights.jpg`.

#### H5 `[MERGED]` (`6f228f0`) — Side-by-Side Compare, Preview-First Exports, GitHub Publish & Vector Local Milestones
- **Scope**:
  - Implement `src/runtime/analytics/exporter.ts` (`SvgArtifactExporter`): preview-first, **zero-network** materialization sealing an immutable `previewId` (`dataRevision + pricingRevision + specHash`) for Combined Activity Heatmap (processed tokens only with caveat — never summing USD), stacked-panel API-Equivalent Amount Heatmap (`30d`/`90d`/`1y`, quantile/log/linear scales, palettes), Share Card SVG (themes & section toggles), Markdown snippet, CSV, and JSON; local saves verify `previewId` freshness, write via `writeAtomically`, and confirm post-write `Buffer.equals` read-back.
  - Implement optional explicit **Publish Heatmap to GitHub** (VS Code-only): requests `vscode.authentication.getSession('github', ['public_repo'], { createIfNone: true })` isolated from Copilot's read-only session, verifies repository `private === false`, and requires exact `owner/repo/branch/path` modal confirmation before publishing the sealed preview bytes.
  - Implement `src/runtime/analytics/milestones.ts`: optional (`enableAchievements`) decoupled local-only milestone/streak badges (`milestones.json`, `<=32 KiB`, zero raw paths, zero indexer coupling) rendered exclusively as lightweight **programmatic vector SVGs** (zero raster PNGs; exportable as a milestone badge SVG).
  - Wire Explorer **Compare** (visible when `>=2` providers have indexed data; non-summing side-by-side KPI cards + per-provider Weekly Value timelines), **Export**, and **Milestones** tabs, add `agentDeck.analytics.exportHeatmap` command, and complete `agentdeck analytics compare` and `agentdeck analytics export` CLI parity.
- **Pass criteria**: Unit tests verify Compare never sums cross-provider USD or subscription quotas, preview/local export executes `0` network calls, stale `previewId` refuses save/publish, `Buffer.equals` read-back catches corrupted writes, GitHub publish rejects private repos and cancelled modals, Milestones produce vector-only SVG with zero raster PNGs, Compare/Export/Milestones views register through `AnalyticsViewRegistry`, rendered visual layout matches `docs/mockups/analytics-compare-and-export.jpg`, and `npm run check:docs` passes.

#### H6 `[MERGED]` (`d99a52b`) — Native Codex `.jsonl.zst` Archives, Benchmarks & Milestone H Release Verification
- **Scope**:
  - Add native Node `>=22.15` Codex `.jsonl.zst` streaming (`typeof zlib.createZstdDecompress === 'function'`) with 18-byte RFC 8878 header validation (single explicit-size frame, no dictionary ID, hard ceilings `2 GiB` compressed / `4 GiB` decoded / `64 MiB` window), graceful `zstd-unsupported-runtime` degradation on Node `20.x` (preserving `.jsonl` accuracy), and optional delegation to `installedRuntime().node` when the VS Code Electron host lacks Zstd.
  - Add automated large-corpus streaming & warm-zero-read benchmarks (500-file unchanged fixture + timezone switch + mid-backfill cancel).
  - Add Deep Usage Explorer coverage to `test/vscode-smoke.cjs` (isolated temp provider homes, opening Explorer from sidebar/command, verifying cached init, zero sidebar analytics coupling, and clean disposal).
  - Run full Milestone H security, accessibility (keyboard/ARIA/WCAG/HC), and packaging verification (`dist/runtime/analytics/worker.js` and GrowthJack MIT attribution in repo, VSIX, runtime tarball, and staged `~/.agentdeck/runtime/releases/{sha256}/`, zero raster PNG achievement emblems).
- **Pass criteria** for the release candidate, rechecked in Milestone L
  1. **Sidebar isolation**: Opening the `Quotas` sidebar executes `0` `UsageAnalyticsCoordinator` calls and adds `0px` vertical card height / `0` `<svg>` charts to the sidebar (`media/modules/*` stays analytics-free).
  2. **Accounting honesty**: Claude `(messageId, requestId)` dedup + `5m`/`1h` TTL pricing; Codex `last_token_usage` (excluding active-context `total_tokens`), `cachedInput ⊆ input`, `reasoning ⊆ output`, fork-prefix lineage dedup, unknown models unpriced (`pricingCoverage < 1`); Antigravity `inputTotal = input_tokens + cache_read_tokens`, `step_index` last-wins, `>=99.5%` saturated pools excluded from Weekly Value; Copilot/Cursor/Kimi emit zero fabricated tokens/USD; Compare never sums cross-provider USD or quotas.
  3. **Warm zero-read, timezone agility & Zstd safety**: Unchanged 500-file fixture reads `0` JSONL body bytes; switching `preferences.timeZone` re-projects all scopes with `0` source re-reads; mid-backfill cancel leaves last atomic checkpoint intact; `.jsonl.zst` validates RFC 8878 headers and degrades cleanly on Node `20.x`.
  4. **Zero-leakage & strict security**: Recursive grep over `AGENTDECK_HOME/analytics/` and exported SVGs asserts `0` raw prompts, secrets, emails, or full paths; Claude credentials stay strictly read-only (`mtime`/bytes untouched); BYOK send rejects modified consent/payloads; `ConversationViewer` enforces `enableScripts: false`; Explorer passes strict CSP (`default-src 'none'`).
  5. **Packaging & attribution**: `dist/runtime/analytics/worker.js` and GrowthJack MIT attribution (`THIRD-PARTY-NOTICES.md`) appear in repo, VSIX, runtime tarball, and staged `~/.agentdeck/runtime/releases/{sha256}/`, with zero raster PNG emblems bundled.

#### H7 `[MERGED]` (`268c330`) — Cross-Provider Git Project View, Account-Owned Portable Backups & Matrix Deduplication
- **Scope**:
  - **Portable Account Ownership & Cross-Machine Git Project Identity (`src/runtime/analytics/project-identity.ts` — `GitProjectResolver` & `AccountOwnershipResolver`)**:
    - Derive a deterministic, zero-PII portable `ownerAccountKey` (`<provider>:<24-hex sha256("agentdeck-account:v1:" + provider + ":" + canonicalAccountId)>`) from each provider's canonical immutable account identity (preferring opaque provider IDs such as Codex `account_id`/`sub`, Claude `account_uuid`, Antigravity OAuth `sub`, Copilot GitHub numeric ID; never persisting raw emails, usernames, or tokens). Because `ownerAccountKey` does not depend on machine-local `salt.key` or `origin.id`, logging into your account on any computer resolves the exact same `ownerAccountKey`.
    - Resolve any Git working tree to a portable `projectKey` (`git:<sha256(canonicalRemoteUrl)>` stripped of scheme/credentials/`.git`, falling back to `git-root:<firstCommitSha>` for local-only repos and `folder:<basename>` for non-Git folders) paired with a sanitized basename `label` so Windows, macOS, and Linux clones map to the same project with zero local paths or private URLs exposed.
  - **Account-Scoped Two-Tier Matrix Compare (`src/runtime/analytics/reconciliation-matrix.ts` — `AnalyticsReconciliationMatrix`)**:
    - **Strict Ownership Filter**: Personal analytics merge accepts **only** entries whose `ownerAccountKey` matches an account currently logged in / saved on this machine (`myAccountKeys`). Foreign `ownerAccountKey` entries created by teammates on the same Git repo are counted in `skippedForeignAccountCells` and **never** merged into personal analytics (`Today`, `30d`, `All Time`, `Sessions`, `Projects`, `Insights`, `Milestones`) or displayed as per-teammate breakdowns. (Personal Overall backups may include `unattributed` entries for account-less providers like Cursor/Kimi; shared `{project}/.agentdeck/usage.json` never merges `unattributed` entries into personal analytics.)
    - Reconcile owned entries against local live indices and previously imported archives without duplicating existing data or losing distinct multi-machine work:
      - *Tier 1 (Primary — exact provider-session digest):* Compare unsalted 24-hex SHA-256 `entryDigest`s derived from immutable provider session/rollout/conversation IDs (so they match even after reinstalling AgentDeck when `origin.id` changes). Within matching `ownerAccountKey`, matching `entryDigest`s take the component-wise maximum of monotonic counters (`turns`, token buckets, `costUsd`) — **0% duplication** when importing an old backup while local logs still exist. Distinct `entryDigest`s from two computers logged into the same account on the same day union cleanly — **0% lost work**.
      - *Tier 2 (Fallback — aggregate bucket matrix cell `(ownerAccountKey, originId, provider, utcBucket, model, projectKey)`):* For pre-digest aggregate-only entries within owned accounts, matching `originId` takes component-wise max; different `originId` with identical token vector skips as duplicate; different `originId` with differing vector is surfaced in `ReconciliationPreview.ambiguousOverlaps` with explicit `keep-higher` (default) or `combine` policy.
    - Build an immutable sealed `ReconciliationPreview` (`addedCells`, `updatedCells`, `skippedDuplicates`, `skippedForeignAccountCells`, `ambiguousOverlaps`, `providers`, `dateRange`, `importSealId`) before any import writes to disk.
  - **Portable Overall & Per-Project Archive Store (`src/runtime/analytics/portable-archive.ts` — `AnalyticsArchiveStore`)**:
    - Generate opaque 16-hex `~/.agentdeck/analytics/origin.id` (`0600`, random — never hostname/username).
    - **Overall backup file (`AnalyticsPortableBundleV1`, `scope: 'overall'`)**: Export the user's owned analytics across all providers and projects to any user-chosen JSON file (written atomically + `Buffer.equals` verified) for upload to cloud storage (OneDrive, Google Drive, iCloud, Dropbox, S3, USB) or a private Git repo, and import later on another computer or after reinstall into `~/.agentdeck/analytics/imported/` (`<=16 MiB` bounded read, strict schema & prototype-pollution validation, corrupt quarantine).
    - **Partition-preserving Per-Project ledger (`scope: 'project'`, `{project}/.agentdeck/usage.json`)**: Strictly opt-in per repository (with an explicit privacy notice before enabling). When syncing `{project}/.agentdeck/usage.json`, AgentDeck reads any existing ledger, **preserves all foreign `ownerAccountKey` partitions untouched (verbatim)**, updates only the current user's `myAccountKeys` partition via Matrix Compare, and writes entries sorted deterministically by `(ownerAccountKey, provider, utcBucket, model, entryDigest)` so multiple developers on the same repo own their own partitions cleanly in Git.
    - Keep `~/.agentdeck/analytics/imported/` strictly separate from live provider source logs, surfaced in value-free `inventory` and clearable via `clearImportedBackups` / `clearAllDerived`.
  - **Cross-Provider Git Project Aggregator & Explorer UI (`src/runtime/analytics/project-aggregator.ts`, `Compare` → `Projects`, `Export`, `Data & Settings`)**:
    - Produce `CrossProviderProjectSnapshot` with two strictly separated layers:
      1. **`myUsage` (Account-Owned Personal Analytics)**: Combines all providers (`claude`, `codex`, `antigravity`, `copilot`, `cursor`, `kimi`) for the user's own accounts (`ownerAccountKey ∈ myAccountKeys`) across live indices + reconciled imported/ledger entries, showing a combined overview + individual per-provider breakdowns.
      2. **`wholeProjectCost` (All-Accounts Project API Cost Aggregate)**: Aggregates API-equivalent cost across **all** `ownerAccountKey`s in `{project}/.agentdeck/usage.json` — displaying per-provider whole-project API-equivalent cost, contributor account count, and a clearly labeled combined API-equivalent estimate (`not a bill`), **never exposing individual teammates' personal analytics, timelines, or per-person breakdowns**.
    - Register the **Compare → Projects** view through `AnalyticsViewRegistry`, plus opt-in `Sync to .agentdeck/usage.json` and `Export Project File…` actions.
    - Wire `agentDeck.analytics.exportBackup` and `agentDeck.analytics.importBackup` commands plus `Export Overall Backup…` and Matrix-Preview `Import Backup…` controls in Explorer `Export` / `Data & Settings`, with strict runtime validation on all new `AnalyticsWebviewToExtension` RPC messages.
  - **Standalone CLI parity (`src/runtime/commands/analytics.ts`)**:
    - `agentdeck analytics projects --combined [--project <name>] [--json]`
    - `agentdeck analytics archive export --out <file> [--project <path-or-name>]`
    - `agentdeck analytics archive import --in <file> [--dry-run] [--overlap keep-higher|combine]`
    - `agentdeck analytics ledger <enable|disable|sync|status> [--repo <path>]`
- **Non-goals**: Never merge another developer's `ownerAccountKey` entries into the user's personal analytics; never display per-teammate personal breakdowns; never delete or mutate foreign developers' partitions when syncing `.agentdeck/usage.json`; never auto-commit, auto-push, or modify `.gitignore` automatically; never silently write `{project}/.agentdeck/usage.json` in repositories that have not opted in; never require cloud API integrations inside AgentDeck.
- **Pass criteria**:
  1. **Strict account-ownership isolation on shared Git repos**: Fixture with Developer A and Developer B entries in `{project}/.agentdeck/usage.json` verifies that when logged in as Developer A (on any machine with Developer A's account), `myUsage` and personal analytics merge **only** Developer A's entries (`skippedForeignAccountCells === B's count`), **0** tokens/sessions from Developer B leak into Developer A's personal views, and `wholeProjectCost` accurately reports the combined whole-project API-equivalent cost across both accounts (`accountCount === 2`) without exposing Developer B's individual usage breakdown.
  2. **Partition-preserving multi-developer sync**: Running `ledger sync` as Developer A against a `.agentdeck/usage.json` already containing Developer B's entries updates only Developer A's entries and leaves Developer B's entries byte-for-byte / semantically intact.
  3. **Zero-duplication Matrix Compare on reinstall / old backup**: Fixture simulating reinstall on another PC logged into the same account (new `origin.id`, overlapping local logs + older Overall archive containing earlier months + overlapping recent days) merges historical months and yields **0 duplicate tokens/turns** on overlapping sessions (`skippedDuplicates > 0`, exact monotonic max on updated sessions).
  4. **Multi-computer union without data loss (same account)**: Fixture with PC 1 and PC 2 logged into the same account working on the same Git project (`D:\Projects\AgentDeck` vs `/Users/dev/AgentDeck` resolving to the same `projectKey`) on the **same UTC day** with the same provider unions both machines' distinct `entryDigest`s accurately without dropping either machine's work; re-importing the same bundle a second time is a strict no-op (`addedCells === 0`, `updatedCells === 0`).
  5. **Fallback overlap handling**: Pre-digest bucket-only overlap across distinct `originId`s within owned accounts surfaces in `ReconciliationPreview.ambiguousOverlaps`, defaults to `keep-higher`, and respects explicit `combine` only when confirmed with a valid `importSealId`.
  6. **Opt-in & zero-leakage security**: Disabled repos write `0` files to `.agentdeck/usage.json`; recursive grep over exported Overall archives, `.agentdeck/usage.json`, and `~/.agentdeck/analytics/imported/` asserts `0` raw prompts, transcripts, credentials, emails, usernames, hostnames, or absolute filesystem paths; oversized (`>16 MiB`) or prototype-polluted imports fail closed; `npm run check:arch` and `npm run check:docs` pass.

## 5. Design parity milestones and release evidence

Use the [I–L acceptance checklists](DESIGN-PARITY.md) to track implementation and verification.
Each milestone depends on the preceding one. Link the merged work and evidence there as each gate passes.

| Milestone | Status | Required outcome |
| --- | --- | --- |
| I | [PR #71](https://github.com/Juhidx/AgentDeck/pull/71) | Prove account ownership across independent vaults, protect mixed history and enforce consent and deletion scope. |
| J | [PR #72](https://github.com/Juhidx/AgentDeck/pull/72) | Verify turn-level costs, provider-specific histories, seven-day drill-downs and weekly comparisons. |
| K | [PR #73](https://github.com/Juhidx/AgentDeck/pull/73) | Complete the Explorer, privacy-aware session metadata, sharing, badges and portable data controls. |
| L | [PR #74](https://github.com/Juhidx/AgentDeck/pull/74) | [Release verification](RELEASE-VERIFICATION.md) records the trace, candidate hashes, platform checks, visual results and live limitations. |
