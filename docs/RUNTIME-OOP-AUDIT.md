# Runtime OOP audit and proposed fixes

This is a draft implementation backlog based on `main` at `a19a975`. It covers
the shipped runtime. The analytics work in #28 and the webview and UI work in
#30 have their own reviews.

The runtime already uses typed adapters or capability contracts for hook
dispatch, quota collectors, account vaults, and Relay workers. Keep those
interfaces and follow the existing hook subsystem where a new provider
boundary is needed. Keep pure parsers and projections as functions.
[Hooks](../src/runtime/hooks/registry.ts) ·
[Quotas](../src/runtime/quotas/registry.ts) ·
[Accounts](../src/runtime/accounts/registry.ts) ·
[Relay](../src/runtime/relay/providers/registry.ts)

## Proposed backlog

### 1. Derive MCP migration targets from the shared Relay routes

**Finding.** `configure` and `inspect` use a local route array.
`removeAll` takes its driver list from the injected config registry. The
local array duplicates the shared route catalog. A new route can be accepted
by Relay and have a config adapter while its registrations are skipped by
planning, inspection, and removal. The config adapter registry already
owns config syntax, paths, and registration defaults.
[MCP migration](../src/runtime/relay/mcp-migration.ts#L30) ·
[Relay routes](../src/shared/relay.ts#L14)

**Proposed fix.** Derive target enumeration from the shared catalog and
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

**Finding.** The stable launcher repeats the response payload rules for
Codex, Antigravity, and Cursor that the hook adapters own during normal
dispatch. A provider change can update the adapter and leave the installed
launcher's response behind when a release cannot load. The launcher
needs to be able to answer before any release code is available.
[Launcher](../src/runtime/launcher.ts#L26) ·
[Codex](../src/runtime/hooks/codex.ts#L30) ·
[Antigravity](../src/runtime/hooks/antigravity.ts#L33) ·
[Cursor](../src/runtime/hooks/cursor.ts#L51) ·
[Installer](../src/runtime/install.ts#L78)

**Proposed fix.** Give the affected adapters a small shared response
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

**Finding.** The quota-reset watcher manages renewal deadlines, retry
counts, and the watched release inside a lock callback. The same module
spawns the detached worker and routes due alerts. The loop binds directly
to the clock, timer, lease, and persistence functions, so the lifecycle
is hard to exercise without real timing or replacing module functions.
[Quota-reset watcher](../src/runtime/quota-reset-watcher.ts#L26) ·
[Quota reset storage](../src/runtime/quota-resets.ts)

**Proposed fix.** Introduce a watcher service with injectable clock,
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

**Finding.** The Relay registry and platform supervisors already provide
dispatch strategies. Inside `DurableRelayJobs.run`, a closure owns
handoff status, heartbeat timestamps, worker activity, and the metadata
it publishes. The same lock callback reads the one-shot launch record,
invokes the supervisor, normalizes the answer, cleans up, and writes the
terminal result. Verifying transition order requires driving the whole
runner.
[Durable runner](../src/runtime/relay/durable-jobs.ts#L325) ·
[Supervisor contract](../src/runtime/relay/process-supervisor.ts)

**Proposed fix.** Extract a per-run object for starting, recording worker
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

**Finding.** The supplemental readers already implement
`LiveSessionSource`. The top-level `readSessions` function constructs
default collaborators, loads the stored projection, merges supplemental
activity, reconciles Relay ownership, and clears stored dismissals. Its
callers can pass supplemental rows and a fallback reader, while storage
reads and dismissal writes remain bound to concrete module functions.
[Live sessions](../src/runtime/live.ts#L9) ·
[Session store](../src/runtime/session-store.ts) ·
[Extension caller](../src/extension/activity.ts#L437)

**Proposed fix.** Define a small live-session service that receives a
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

## Implementation order and review

Start with the MCP catalog and hook response fixes in separate PRs. Take
the reset watcher next. Keep Relay execution and live-session projection
in separate changes and preserve the shared job record format in both.

Each implementation PR should verify its normal entry point with fixture
homes and run the relevant existing tests plus the architecture check.
The current check enforces import boundaries, reachability, and cycles.
Review the ownership of provider rules and state through the affected
entry points and behavior tests.
[Architecture](ARCHITECTURE.md#object-oriented-provider--service-architecture-mandatory) ·
[Architecture checker](../scripts/check-architecture.cjs)
