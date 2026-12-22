# Design parity and release milestones

The audit baseline is [main at d67c8e5](https://github.com/Juhidx/AgentDeck/tree/d67c8e5).
Milestones A–H7 delivered the foundation. The open items below track the work
between that baseline and the [product requirements](../REQUIREMENTS.md).
The [acceptance contract](ACCEPTANCE.md) retains the original regression gates.

Work in order I → J → K → L. Each checkbox names an observable result. Close it
with a merged PR, the build or commit tested, and a link to the test or other
evidence. Record unavailable live checks separately. Keep the corresponding
GitHub milestone open until its exit criteria pass.

| GitHub milestone | Original gates | Exit criterion |
| --- | --- | --- |
| [I — Account ownership and privacy controls](https://github.com/Juhidx/AgentDeck/milestone/1) | H1, H3, H4, H7 | Independent profiles reconcile safely and sensitive actions require explicit consent. |
| [J — Analytics accuracy and provider coverage](https://github.com/Juhidx/AgentDeck/milestone/2) | H2–H5, H7 | Every supported period, provider and comparison uses the correct unit and scope. |
| [K — Explorer and export parity](https://github.com/Juhidx/AgentDeck/milestone/3) | F, H3–H5 | The designed controls work through the packaged Explorer and produce verifiable artifacts. |
| [L — Release verification and design sign-off](https://github.com/Juhidx/AgentDeck/milestone/4) | A–H7, I–K | Every requirement has a recorded disposition and the release candidate passes the applicable gates. |

## Milestone I — Account ownership and privacy controls

Delivered in [PR #71](https://github.com/Juhidx/AgentDeck/pull/71). The findings below describe the
original audit baseline. The [self-review](https://github.com/Juhidx/AgentDeck/pull/71#issuecomment-7937309490)
and [follow-up commit](https://github.com/Juhidx/AgentDeck/commit/1c25917) record the corrections.

| Gates | Verification evidence |
| --- | --- |
| I1, I2 | [Independent vaults and CLI/Explorer reconciliation](../test/analytics-privacy.test.cjs), [session attribution and account switches](../test/wave5-portable-identity-and-explorer-parity.test.cjs), [foreign ledger partitions](../test/analytics-h7-portable-matrix-projects.test.cjs) |
| I3 | [Legacy preference migration](../test/analytics-core.test.cjs) and [opt-in insight projections](../test/analytics-insights-and-advice.test.cjs) |
| I4, I7 | [Scoped history races](../test/analytics-privacy.test.cjs) and [modal cancellation, reload and reset](../test/analytics-settings-and-background.test.cjs) |
| I5 | [Delayed sample reads, redaction and revocation](../test/analytics-privacy.test.cjs) and [exact preview bytes](../test/analytics-insights-and-advice.test.cjs) |
| I6 | [Request validation](../test/rpc.test.cjs), [file contents and stale ownership](../test/analytics-h7-portable-matrix-projects.test.cjs) and [CLI selectors](../test/wave5-portable-identity-and-explorer-parity.test.cjs) |

Provider records can omit immutable identity fields. Those sessions stay visible in local home-wide usage.
They cannot establish ownership for project exports, personal imports or ledger writes. Older machine-specific
archive keys are reported as unmatched. Rebuild an older index to recover evidence present in source logs.
Live credentials, external advice endpoints and third-party accounts were outside the isolated fixture runs.

- [x] **I1. Portable ownership across installations.** The default [ownership resolver](../src/runtime/analytics/project-identity.ts)
  hashes saved account IDs. The [vault](../src/runtime/accounts/index-store.ts) derives those IDs with a local random key.
  At the baseline, the same fixture identity with two different vault keys produced different owner keys.
  Derive the portable key from verified, immutable provider identity at the adapter boundary. Preserve workspace and user
  distinctions, local vault IDs and existing archives. Describe how older keys are matched or reported as unresolved.
  Test two independently initialized homes with different vault keys, salts and origins through the production resolver.
  Import an overlapping backup twice, keep distinct work, and reject a foreign account. Exercise both CLI and Explorer.
- [x] **I2. Ownership of mixed history.** The [extractor](../src/runtime/analytics/portable-extractor.ts)
  chooses one owner per provider snapshot using the sole or active saved account. Require evidence for each attributed
  entry. Switching accounts must never reassign historical work. Keep unresolved records out of shared personal totals,
  explain skipped records in the preview and retain H7's personal backup rules for account-less providers. Verify
  a mixed home, a logout, a switch, and a shared ledger with a foreign partition. Preserve foreign entries on sync.
- [x] **I3. Opt-in defaults.** [Shared defaults](../src/shared/analytics-preferences.ts) and
  [insight fallbacks](../src/shared/analytics-insights.ts) enable usage diagnostics and costliest-session analysis.
  Default Usage Diagnostics and Costliest Turns to off in every entry point. Test a new profile, missing fields,
  explicit choices, upgrade from automatically saved defaults, and reset. Where prior consent is ambiguous,
  require a fresh choice. Keep BYOK, prompt samples and local snippets independently controlled.
- [x] **I4. Clear Quota History.** The [RPC union](../src/shared/analytics-rpc.ts) names the action but the
  parser, Settings and maintenance dispatcher omit it. Show the provider, account and targeted history categories
  before native modal confirmation. Distinguish native, imported Quota Nexus and Copilot histories. Recheck scope
  at commit, coordinate with writers, invalidate affected views and report partial failures. Verify cancel, retry,
  concurrent recording and isolation of unrelated accounts, reset schedules, credentials and provider logs.
- [x] **I5. Optional advice samples.** The [advice host](../src/extension/analytics-panel-actions.ts)
  passes the checkbox value without sample content. Keep default previews aggregate-only. With explicit sample
  consent, resolve bounded, redacted excerpts in memory, report unavailable samples, and show exactly what will
  be sent. Verify that preview performs zero network requests, sent bytes equal preview bytes and changing consent,
  selection, endpoint or data invalidates the seal. Test that logs, state files, feedback, exports and backups
  contain no prompt samples or secrets. Keep the CLI local-only.
- [x] **I6. Enforce backup scope.** The [project export handler](../src/extension/analytics-panel-actions.ts)
  falls back to Overall when the parser accepts project scope without a key. Require a valid, available project
  for project exports. Reject a missing, stale or unknown key before showing the save dialog or writing bytes.
  Verify that a two-project fixture exports only the selected project's eligible entries, including imported
  fallback cells. Check that explicit Overall exports still work and skip foreign owners.
- [x] **I7. Reset UI and sharing state.** The [maintenance controller](../src/extension/analytics-maintenance.ts)
  currently targets shared preferences for `resetUi`. Define the exact affected settings and transient sharing
  state in the confirmation. Invalidate pending previews and restore the documented defaults after confirmation.
  Verify cancel, reload, preservation of BYOK keys and provider logs, and independent clearing of imported backups.

## Milestone J — Analytics accuracy and provider coverage

[PR #72](https://github.com/Juhidx/AgentDeck/pull/72) records the verified build and checks.
[Accuracy fixtures](../test/analytics-accuracy.test.cjs) cover incremental turn attribution,
retained activity and amount exports. [Explorer tests](../test/analytics-panel.test.cjs)
cover calendar navigation, separate Copilot series and weekly comparisons. Kimi evidence
uses fixtures because a live account was unavailable.

- [x] **J1. Claude Costliest Turns.** [Ranking](../src/shared/analytics-insights.ts) uses distinct user prompts.
  Define turn boundaries and aggregate deduplicated usage by turn. Show timestamp, model, priced coverage, estimate
  and cost driver. Test a session with many cheap turns against a single expensive turn, repeated assistant records,
  a missing boundary and an unknown price. Show a short redacted snippet only on separate local opt-in. Preserve
  numeric-only storage and the distinct whole-session view.
- [x] **J2. Cursor and Kimi activity.** The [hook reader](../src/runtime/analytics/hook-activity.ts) retains bounded session evidence.
  Retain deduplicated timestamps, safe workspace basenames and available lineage for hourly, daily and monthly
  activity, active days, streaks, Sessions and Projects. Label retention limits and missing coverage. Test duplicate
  Kimi callbacks, session boundaries, unavailable labels and daylight-saving transitions. Use fixture evidence
  for Kimi where a live account is unavailable. Emit no inferred tokens or USD.
- [x] **J3. Copilot trends.** [Copilot](../src/runtime/analytics/copilot.ts) supplies premium observations and
  session counts. Show Today, 30 Days and All Time trends, with independent credential series and honest reset,
  unit and missing-data labels. Cover request and credit readings, rotations and partial history. Never convert
  quota percentages into invented requests, turns or costs.
- [x] **J4. Weekly Value in Compare.** [Compare](../src/webview/analytics/compare-view.ts) includes KPI
  cards and activity bars. Add each eligible provider's weekly timeline using the existing evidence rules.
  Verify boundaries, coverage, both Antigravity pools and saturation, unsupported providers and unverified accounts.
  Keep provider estimates and quotas separate. Preserve H7's explicitly labeled whole-project aggregate.
- [x] **J5. Seven-day usage.** The CLI and projection already support `7d`. Expose Last 7 Days alongside
  Last 30 Days in the Explorer, using a range control or tab. Check seven civil dates including today,
  zero-filled gaps, timezone changes, hourly drill-down with zero source reads, and daily spill notices.
  Verify that 30 Days, All Time and saved navigation still work.
- [x] **J6. Amount heatmap pricing.** The [renderer](../src/runtime/analytics/exporter.ts) prices daily
  model usage independently. The catalog defines a distinct heatmap policy, while interactive Claude estimates can use
  family fallback. Verify and enforce Exact Codex and Strict Claude/Antigravity heatmap prices through CLI
  and Explorer. Test a family-only match, custom rate, ignored model and zero-priced model. Show coverage
  and keep genuinely unpriced observations distinct from zero usage. Preserve interactive pricing.

## Milestone K — Explorer and export parity

[PR #73](https://github.com/Juhidx/AgentDeck/pull/73) records the verified commit, checks and review.
[Panel fixtures](../test/analytics-panel.test.cjs) exercise account selection, time boundaries and controls.
[Explorer parity tests](../test/analytics-explorer-parity.test.cjs) cover local metadata, pricing tiers and SVG files.
[Portable matrix tests](../test/analytics-h7-portable-matrix-projects.test.cjs) verify ownership and ledger writes.
The visual checks use synthetic local records. Live GitHub publication is outside these checks.

- [x] **K1. Account and provider controls.** The [account strip](../src/webview/analytics/explorer.ts) renders labels
  and selection. Show the verified active login separately from the viewed account, plus fresh weekly percentages
  per saved account and pool. Label stale and unavailable evidence. Verify two accounts, active-login changes,
  late replies and the home-wide scope annotation. Include the designed timezone, currency and auto-refresh state
  in the utility strip. Selecting an account must never switch credentials.
- [x] **K2. Calendar details.** [Today](../src/webview/analytics/usage-views.ts) includes the Claude attribution,
  efficiency and Weekly Pace specified in the [view matrix](UI-DESIGN.md#71-two-level-navigation--view-availability).
  Reuse Insights projections, enforce the 5% attribution threshold and enabled preferences, and show unavailable
  pace honestly. Check Codex limits and data-quality flags. Show factual streaks and peaks in All Time independently
  of milestone badges. Test midnight rollover and partial indexing.
- [x] **K3. Session metadata.** [Sessions](../src/webview/analytics/sessions-view.ts) retains opaque IDs as fallbacks.
  Resolve Codex titles in memory using the existing visibility, credential-redaction and masking rules.
  Clear cached titles on privacy changes and disposal. Keep the ID fallback. Verify Antigravity role and
  checkpoint evidence where available, including unknown roles. Test both narrow and wide layouts.
- [x] **K4. Export controls.** [Export](../src/webview/analytics/export-view.ts) offers quantile, log and linear scales.
  Wire the existing linear renderer into the picker. Add share-card section toggles to the validated contract,
  preview and renderer. Exercise each scale, range, theme and section choice, including an empty selection.
  Verify preview invalidation, saved byte equality, zero network on local paths and explicit GitHub confirmation.
- [x] **K5. Local milestones.** [Badges](../src/webview/analytics/milestones-view.ts) render as SVG.
  Add individual SVG export through a user-selected destination. Verify effort breadth and API-equivalent
  tiers alongside existing model and token badges. Test disabled milestones, partial pricing, escaping,
  cancellation and byte read-back. Keep rendering local and independent of indexing.
- [x] **K6. Portable data controls.** Verify Export and Data & Settings against H7. Provide the designed
  overall backup and preview-first import entry points, project selection, explicit ledger enable/disable and sync.
  Reuse the current backup and ledger handlers. Show ownership exclusions and overlap choices before a sealed
  commit. Disabling sync must prevent repository writes. Test cancellation, stale previews and foreign partitions.

## Milestone L — Release verification and design sign-off

[PR #74](https://github.com/Juhidx/AgentDeck/pull/74) records the release review and final checks.
[Release verification](RELEASE-VERIFICATION.md) maps requirements to tests, identifies the candidate
and archives, and separates fixture results from historical live checks and unverified operations.

- [x] **L1. Trace the full design.** Start this checklist during I and complete it against the release candidate.
  Review every provider row, requirement and flow against [UI design](UI-DESIGN.md),
  [architecture](ARCHITECTURE.md), [flows](FLOWS.md), [source comparisons](SOURCE-BASELINE.md) and
  [acceptance](ACCEPTANCE.md). Include sidebar, accounts, hooks, alerts, Relay and runtime upgrades as well as
  analytics. For each requirement record the entry point, test or manual steps, platform, result and evidence.
  Assign uncovered work to a milestone. Resolve conflicts with an explicit design decision before closing the gate.
  Reconcile the command and settings tables with the manifest, the two RPC tables with their parsers and
  dispatchers, and the CLI reference with actual help and fixture runs.
- [x] **L2. Verify the packaged UI.** Compare all binding mockups at full and ~500 px editor widths and
  expanded, collapsed and narrow sidebar widths. Cover keyboard navigation, screen-reader labels, light, dark
  and forced colors, loading, empty and error states. Measure cached initialization under 100 ms, scroll deferral
  at 120/500 ms and preservation of focus, selection, scroll and open details. Record the rendering environment.
- [x] **L3. Verify runtime and release artifacts.** Run the checks in [AGENTS.md](../AGENTS.md), hosted Node 20/22
  CI and CodeQL, both package builds, archive verification and isolated packaged smoke on Windows, macOS and Linux.
  Include H6 warm scans, idle and disabled indexing, cancellation, Zstd fallback, credential immutability, privacy
  scans, attribution, hook migration and rollback, and notification delivery with VS Code closed. Identify the
  tested commit and artifact hashes. Use temporary provider homes throughout automated checks.
- [x] **L4. Record the release decision.** Link I–K results, H7 independent-home evidence and live checks
  including Claude resume and optional publishing. Distinguish fixture passes from actual provider results.
  Record unavailable credentials or platforms as unverified, including live Kimi without an account. Keep open
  failures visible until fixed or explicitly accepted by the maintainer. Update the release notes and status tables
  only after reconciling the evidence. The documentation checker covers local links, diagram structure
  and manifest registration. Functional sign-off requires the results above.
