# Runtime OOP audit and implementation

This audit records eleven runtime findings and their implementations in
PR #31. The findings were rechecked against `main` at `a90ea18`. PR #30 added webview OOP and visual
verification guidance. PR #32 applied the card hierarchy and improved
Antigravity transcript context. Those changes address sidebar rendering
and transcript presentation. All 11 runtime findings remained actionable
at that baseline. PR #28 tracks the analytics foundation separately.

The runtime already uses typed adapters or capability contracts for hook
dispatch, quota collectors, account vaults, and Relay workers. Keep those
interfaces and follow the existing hook subsystem where a new provider
boundary is needed. Keep pure parsers and projections as functions.
[Hooks](../src/runtime/hooks/registry.ts) ·
[Quotas](../src/runtime/quotas/registry.ts) ·
[Accounts](../src/runtime/accounts/registry.ts) ·
[Relay](../src/runtime/relay/providers/registry.ts)

## Audit findings and fixes

### 1. Derive MCP migration targets from the shared Relay routes

**Status.** Implemented. Plan, apply, inspection, and
removal use the Relay route catalog. Uninstall still opens only
driver configurations with a registered config adapter.

**Original finding.** `configure` and `inspect` use a local route array.
`removeAll` takes its driver list from the injected config registry. The
local array duplicates the shared route catalog. A new route can be accepted
by Relay and have a config adapter while its registrations are skipped by
planning, inspection, and removal. The config adapter registry already
owns config syntax, paths, and registration defaults.
[MCP migration](../src/runtime/relay/mcp-migration.ts) ·
[Relay routes](../src/shared/relay.ts)

**Design.** Derive target enumeration from the shared catalog and
keep the set of writable driver configs in the config adapter registry.
Make that distinction explicit in the service. Reuse the same target
enumeration for plan, apply, inspect, and removal. Preserve the current
rules for unavailable targets, same-driver entries, and legacy ownership.

**Acceptance.** Exercise the `agentdeck mcp` entry points with temporary
JSON and TOML configs. Check that the catalog and migration agree, an
unavailable target keeps its legacy entry, unrelated servers survive,
repeated apply is a no-op, and rollback restores the original file.
[Migration tests](../test/relay-migration.test.cjs)

### 2. Give hook response payloads one source of truth

**Status.** Implemented. The hook adapters and the
standalone launcher use the same response policy.

**Original finding.** The stable launcher repeats the response payload rules for
Codex, Antigravity, and Cursor that the hook adapters own during normal
dispatch. A provider change can update the adapter and leave the installed
launcher's response behind when a release cannot load. The launcher
needs to be able to answer before any release code is available.
[Launcher](../src/runtime/launcher.ts) ·
[Codex](../src/runtime/hooks/codex.ts) ·
[Antigravity](../src/runtime/hooks/antigravity.ts) ·
[Cursor](../src/runtime/hooks/cursor.ts) ·
[Installer](../src/runtime/install.ts)

**Design.** Give the affected adapters a small shared response
policy keyed by provider and event. Inline the matching data in the
packaged launcher at build time so `launcher.cjs` stays standalone.
Keep parsing, dispatch, and provider I/O in the adapters.

**Acceptance.** Compare exact stdout and exit status from a working
installed runtime and its launcher with a missing or invalid runtime
release. Cover Codex `Stop` and `SubagentStop`, Antigravity
`PostToolUse`, Cursor `subagentStart`, `stop`, and `subagentStop`,
and an event that stays silent. Verify the packaged launcher and run the
existing hook benchmark to check startup cost.
[Hook tests](../test/hooks.test.cjs) ·
[Hook benchmark](../scripts/benchmark-hooks.cjs)

### 3. Encapsulate the quota-reset watcher's lifecycle

**Status.** Implemented. `QuotaResetWatcher` owns the
leased run and accepts a clock, wait function, and storage and startup
collaborators.

**Original finding.** The quota-reset watcher manages renewal deadlines, retry
counts, and the watched release inside a lock callback. The same module
spawns the detached worker and routes due alerts. The loop binds directly
to the clock, timer, lease, and persistence functions, so the lifecycle
is hard to exercise without real timing or replacing module functions.
[Quota-reset watcher](../src/runtime/quota-reset-watcher.ts) ·
[Quota reset storage](../src/runtime/quota-resets.ts)

**Design.** Introduce a watcher service with injectable clock,
wait, lease, and schedule collaborators, with production defaults.
Give the service ownership of a watch run and keep persistence and
alert delivery behind existing collaborators. Keep
`watch-quota-resets` and the detached launch path as entry points.

**Acceptance.** Drive lease loss, retry exhaustion, release replacement,
and the final recheck with a fake clock and lease. Verify the detached
entry point with an installed runtime and fixture homes. Preserve
five-hour and weekly deadlines, catch-up, account and pool scoping,
and alert deduplication.
[Reset tests](../test/quota-resets.test.cjs) ·
[Saved-account tests](../test/saved-account-quotas.test.cjs)

### 4. Give each durable Relay run its own state owner

**Status.** Implemented. `RelayRunLifecycle` owns the
handoff, worker activity, heartbeat cadence, and terminal publication.
It serializes heartbeats with terminal writes and commits lifecycle state
after metadata publication. `DurableRelayJobs` keeps runner locking, supervisor execution, and alert
routing after publication.

**Original finding.** The Relay registry and platform supervisors already provide
dispatch strategies. Inside `DurableRelayJobs.run`, a closure owns
handoff status, heartbeat timestamps, worker activity, and the metadata
it publishes. The same lock callback reads the one-shot launch record,
invokes the supervisor, normalizes the answer, cleans up, and writes the
terminal result. Verifying transition order requires driving the whole
runner.
[Durable runner](../src/runtime/relay/durable-jobs.ts) ·
[Run lifecycle](../src/runtime/relay/run-lifecycle.ts) ·
[Supervisor contract](../src/runtime/relay/process-supervisor.ts)

**Design.** Extract a per-run object for starting, recording worker
activity, and finishing. Inject a clock and a publication interface for
run metadata. Keep validation, runner lock ownership, and supervisor selection
in the existing coordinator. Keep durable filenames and record formats.

**Acceptance.** Confirm the launch spec is consumed once, the starting
handoff is persisted before worker launch, and heartbeats and final
records retain their ordering. Check cancellation, unusable provider
output, and recovery on Windows and POSIX. Verify that staged changes
remain gated on existing quiescence proof and that notification follows
terminal publication.
[Durable Relay tests](../test/relay-durable.test.cjs) ·
[Windows supervisor tests](../test/relay-windows-supervisor.test.cjs) ·
[Stage apply tests](../test/relay-stage-apply.test.cjs)

### 5. Separate live-session composition from storage and projection

**Status.** Implemented. `LiveSessionService` takes the
supplemental source, fallback, session store, and clock. The extension
shares its clock with the service for stale-session expiry. The CLI uses
the same projection and keeps its clock override.

**Original finding.** The supplemental readers already implement
`LiveSessionSource`. The top-level `readSessions` function constructs
default collaborators, loads the stored projection, merges supplemental
activity, reconciles Relay ownership, and clears stored dismissals. Its
callers can pass supplemental rows and a fallback reader, while storage
reads and dismissal writes remain bound to concrete module functions.
[Live sessions](../src/runtime/live.ts) ·
[Session store](../src/runtime/session-store.ts) ·
[Extension caller](../src/extension/activity.ts)

**Design.** Define a small live-session service that receives a
supplemental source, an event fallback, and a session store through its
constructor. Keep row comparison and Relay reconciliation as pure
functions. Route the existing CLI and extension-host calls through the
service and preserve the current supplemental read cadence.

**Acceptance.** Exercise the CLI and the activity controller with
fixture homes. Preserve source precedence, ambiguous Relay claim
handling, dismissal across both native and Fleet identities, reopening
on a new turn, and detachment from hidden or finished parents.
[Activity tests](../test/activity.test.cjs) ·
[Live source tests](../test/live-sources.test.cjs) ·
[Session store tests](../test/session-store.test.cjs)

### 6. Share the saved-account refresh scheduler

**Status.** Implemented. Both collectors now use
`SavedAccountQuotaCollectorBase.refreshAccounts`.

**Original finding.** The two subclasses of `SavedAccountQuotaCollectorBase`
independently start the active read and batch the remaining accounts. The
file-backed subclass reserves a slot for its active read. The Antigravity
subclass batches by positions in the full account list. With four inactive
accounts before a still-running active account, Antigravity starts five
reads against a batch size of four. A fixture with delayed reads measured
peaks of four and five respectively.
[File-backed refresh](../src/runtime/quotas/saved-accounts.ts) ·
[Antigravity refresh](../src/runtime/quotas/antigravity-saved.ts) ·
[Antigravity batching](../src/runtime/quotas/antigravity-saved.ts)

**Design.** Put active-read reuse, concurrency, ordering, and the
check before starting a new batch in one scheduler shared by the existing
subclasses. Keep credential reads, hub discovery, live-versus-cached
selection, and active account verification with their respective strategies.

**Acceptance.** Use delayed fake readers for an active account in the first
and last positions, and for a list with no active account. Assert at most
four simultaneous reads, one read per account, stable card order, early
availability of the active result, and no new batches after collection is
disabled. Keep the existing profile mirroring and reset tests.
[Saved-account tests](../test/saved-account-quotas.test.cjs) ·
[Antigravity tests](../test/antigravity-quotas.test.cjs)

### 7. Use one Relay staged-write availability policy

**Status.** Implemented. Relay health and the stdio tool
registry use the same staged-write availability policy.

**Original finding.** Health reporting and stdio tool registration calculate staged
write availability separately. Health uses a Windows-platform default
and catches rejected asynchronous write probes. Stdio asks its selected
supervisor about staged writes and lets a rejected provider write probe fail
server startup. An injected adapter with a rejecting write probe reproduced
degraded health and a rejected stdio initialization for the same provider.
[Health probe](../src/runtime/relay/health.ts) ·
[Stdio tool registration](../src/runtime/relay/stdio.ts) ·
[Process supervisor](../src/runtime/relay/process-supervisor.ts)

**Design.** Resolve availability from the provider's write capability
and the selected supervisor in one policy used by discovery and tool
registration. Treat a failed optional write probe as read-only availability
when read execution is available. Keep execution-time checks for
environment changes, scope verification, and supervisor enforcement.

**Acceptance.** Compare health results with stdio tool listings for adapters
with no write support, a disabled write path, and a throwing probe. Verify
that the read tools remain available on write-probe failure and that
staged writes still require the existing containment and approval checks.
[Health tests](../test/relay-health.test.cjs) ·
[Claude Relay tests](../test/relay-claude.test.cjs)

### 8. Register account actions with the provider that implements them

**Status.** Implemented. The account CLI resolves optional
sign-in, legacy import, and post-switch actions from `AccountActionRegistry`.
The Codex registrations compose the existing implementations with the vault.

**Original finding.** The vault registry exposes shared capabilities, but the
account CLI selects Codex by name and constructs the sign-in and legacy
import workflows directly. It also checks a generic desktop restart
capability and always invokes Codex's restart implementation on a match.
The credential import capability only describes persistence. It cannot
establish which provider supports a browser login or accepts a particular
legacy format.
[Account command](../src/runtime/commands/accounts.ts) ·
[Account actions](../src/runtime/accounts/actions.ts) ·
[Vault capability contract](../src/runtime/accounts/capabilities.ts) ·
[Vault registry](../src/runtime/accounts/registry.ts)

**Design.** Register browser sign-in, legacy import, and post-switch
actions as separately typed optional operations. Register the existing
Codex implementations in one composition root. Keep signal handling,
argument parsing, and prompting with the CLI. Preserve the existing
vault API for reading and importing credentials.

**Acceptance.** Run the current Codex sign-in, legacy import, switch, and
restore tests. Exercise an injected provider that supports an operation
and one that lacks it. Verify the supported operation dispatches through
the registry and that providers without a post-switch action never
receive a Codex restart check.
[Account tests](../test/accounts.test.cjs) ·
[Desktop restart tests](../test/codex-desktop.test.cjs)

### 9. Put desktop delivery behavior behind platform senders

**Status.** Implemented. A typed registry selects the sender.
Platform senders own command arguments and fallbacks, and desktop delivery
still owns the alert claim and final state.

**Original finding.** Desktop command construction branches by platform, but Linux
retry behavior lives in the common delivery path and is selected by the
literal executable name `notify-send`. The Windows builder reads
`SystemRoot` directly even when the caller provides a platform. Platform
selection alone therefore cannot isolate the backend in tests or carry
its own retry policy.
[Delivery lifecycle](../src/runtime/alerts/desktop.ts) ·
[Platform senders](../src/runtime/alerts/desktop-senders.ts)

**Design.** Select a sender strategy at the composition boundary.
Keep command arguments and fallbacks with the platform sender, with an
injected command runner and environment where used. Keep claim and
completion in the delivery service so all platforms use the same
delivery-state rules.

**Acceptance.** Verify Windows sound flags and XML escaping with a
fixture environment, macOS argument passing, and Linux fallback on a
missing executable. Use a failing fake runner to confirm a failed
delivery is recorded. Keep the existing packaged delivery test.
[Alert tests](../test/alerts.test.cjs)

### 10. Share detached companion startup between alerts and reset watching

**Status.** Implemented. Both callers use
`DetachedCompanionLauncher` and retain their own failure handling.

**Original finding.** Alert delivery and reset watching each resolve the installed
Node executable and launcher, check the launcher, and repeat the same
detached spawn options, sanitized environment, spawn acknowledgement,
and unref sequence. Both must honor the same standalone companion
contract, but changes to that contract require edits in both callers.
Their failure handling serves different purposes and should stay with
the callers.
[Alert launch](../src/runtime/alerts/desktop.ts) ·
[Reset watcher launch](../src/runtime/quota-reset-watcher.ts) ·
[Child environment](../src/runtime/child-environment.ts)

**Design.** Share an injectable detached launcher for these two
background entry points. Let it own process startup through spawn
acknowledgement. Keep the caller's decision to spawn and its failure
reporting outside the launcher. Pass this collaborator into the watcher
from item 3.

**Acceptance.** With fixture runtime metadata, verify both routes use
the installed Node and the stable launcher, propagate the selected
AgentDeck home, handle paths with spaces, and retain their distinct
behaviors for a missing launcher and a spawn error.
[Alert tests](../test/alerts.test.cjs) ·
[Reset watcher tests](../test/quota-resets.test.cjs)

### 11. Own file lease policy in an injectable lock service

**Status.** Implemented. `FileLockService` owns the staging
sweep cache and uses injectable clocks, wait, randomness, and process
probes. Existing callers use the default service through the same exports.

**Original finding.** The file lock module owns process-wide mutable sweep state
alongside retry timing, owner identity probes, and lease renewal. An
instance cannot supply its own monotonic clock, wall clock, or process
probe. The Windows stale-owner test replaces Node's `execFile` on the
shared module to drive the PID-identity case.
[Lock service](../src/runtime/locks.ts) ·
[Lock tests](../test/runtime-files.test.cjs)

**Design.** Give a lock service ownership of the sweep cache and
lease policy. Inject time, wait, randomness, and the process identity probe.
Keep the existing exported lock functions as wrappers around a default
instance. Preserve directory layout, legacy PID-file recovery, and
cross-process ownership checks.

**Acceptance.** Exercise retry and lease expiry with a fake clock and
process probe. Preserve existing tests for atomic publication, PID reuse,
live owners, newer heartbeats, and Windows sharing errors. Keep a
multi-process fixture to verify mutual exclusion on real storage.
[Runtime file tests](../test/runtime-files.test.cjs)

## Implementation order and review

PR #31 implements all eleven audit items. Account actions, durable Relay
execution, and live-session projection each have a dedicated implementation
commit. The Relay and session changes preserve the shared job record format.

Each implementation PR should verify its normal entry point with fixture
homes and run the relevant existing tests plus the architecture check.
The current check enforces import boundaries, reachability, and cycles.
Review the ownership of provider rules and state through the affected
entry points and behavior tests.
[Architecture](ARCHITECTURE.md#object-oriented-provider--service-architecture-mandatory) ·
[Architecture checker](../scripts/check-architecture.cjs)
