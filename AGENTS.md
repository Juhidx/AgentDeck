# AgentDeck development guide

AgentDeck has two entry points. The VS Code extension owns views, commands,
status bar items, and editor settings. The companion runtime owns provider
hooks, desktop notifications, and CLI or MCP delegation. Keep the runtime
usable with VS Code closed. Keep shared event types and logic independent of
the VS Code API.

## Write code people can follow

- Use names that explain what a value represents or what a function does.
  Follow provider terminology at the adapter boundary and use consistent
  AgentDeck terms in shared code.
- Prefer straightforward control flow. Use early returns for invalid input or
  unavailable providers. Keep success and failure paths easy to find.
- Keep each module focused on a responsibility a reader can name. Split code
  when it clarifies ownership, isolates provider quirks, or makes behavior
  easier to test. Use judgment about file and function length.
- Keep provider-specific payloads, config syntax, and hook responses in the
  provider adapter. Convert to shared types at the boundary so callers can
  work with quotas, sessions, jobs, and notifications consistently.
- Reuse existing code when it represents the same behavior. Add an abstraction
  when it makes the callers easier to understand or prevents a shared rule
  from drifting.
- Comment on constraints that the code cannot express, such as why a hook
  needs a particular stdout response or why an event can arrive twice. Keep
  comments and names current when behavior changes.

## Build extensible, reusable OOP architecture

- Use real object-oriented design in TypeScript wherever there is provider
  polymorphism, shared lifecycle orchestration, or encapsulated mutable state.
  Avoid scattering `if (provider === ...)` branches across orchestrators or CLI
  handlers.
- Model multi-provider subsystems (`hooks`, `quotas`, `accounts`, `relay`) with
  an abstract base class or interface (Template Method / Strategy) plus a typed
  registry. Put shared lifecycle logic (locking, backups, caching, dispatch,
  rollback) in the base class or coordinating service, and keep provider quirks
  in concrete subclasses so adding a provider requires registering one new
  class without editing core orchestrators.
- Keep inheritance hierarchies shallow (at most 2 levels, such as
  `HookProviderAdapter` -> `JsonHookAdapter` / `GroupedJsonHookAdapter` ->
  concrete provider) and use composition for independent helpers (command
  matchers, TOML/JSON planners, stores).
- Encapsulate state (`private` / `protected`) and accept collaborators
  (registries, path resolvers, clocks, I/O stores) via constructor injection
  with production defaults so classes are reusable and easy to unit-test
  without mutating globals.
- Keep `src/shared/` lightweight: pure data contracts, discriminated unions,
  and stateless formatting/math helpers stay plain types and functions rather
  than boilerplate DTO classes.
- Follow `src/runtime/hooks/` (`HookProviderAdapter`, `HookProviderRegistry`,
  `HookMigrationService`, `HookDispatcher`) as the reference OOP pattern for
  new subsystems and refactors.

## Preserve behavior across boundaries

- Keep commands and settings predictable. When changing a stored format,
  support existing data or provide a migration.
- Make hook setup repeatable. Identify entries by ownership, preserve user
  hooks and matchers, and account for interrupted or concurrent updates.
  Verify the provider's stdout and exit-code contract.
- Keep raw credentials, prompts, and transcripts out of shared events and
  routine logs. Keep provider credentials within their owning adapter.
- Point installed hooks and MCP entries at a stable per-user runtime launcher
  path rather than a versioned VS Code extension directory so extension
  updates never break registered hooks.
- Support Windows natively alongside macOS and Linux: avoid POSIX-only shell
  assumptions, handle spaces in paths, `.exe`/`.cmd` shims, and Windows
  file-locking quirks, and honor `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, and similar
  overrides.
- Preserve MIT copyright notices and third-party attribution when porting code
  from Quota Nexus, Frenemy/Snitch, Notifier, Codex Accounts Manager, or Claude
  Code Usage (GrowthJack), and verify rights before reusing any third-party
  logos or audio assets (never copy raster PNG achievement emblems).

## Verify changes through their entry points

Run the relevant checks and test the normal entry point for the changed
behavior. Never let tests or development runs mutate real user config
directories (`~/.agentdeck`, `~/.codex`, `~/.claude`, `~/.gemini`, `~/.cursor`, `~/.fleet`,
`~/.vscode`) unless explicitly requested; isolate them with temporary
directories and env overrides. For hook changes, use fixture configs to cover
preservation of unrelated handlers, repeated installation, duplicate events,
and rollback after a failed migration.
Review the diff for unrelated changes and report which checks ran and what
remains unverified.

## Workspace and checks

- `src/extension/` owns VS Code activation and dashboard integration.
- `src/runtime/` owns the standalone CLI and local provider readers.
- `src/shared/` holds normalized data types, independent of VS Code.
- `media/` contains the dashboard's local webview assets.
- `test/` contains tests that run against temporary provider homes.

Run `npm ci` to install the pinned development dependencies. Use
`npm run typecheck`, `npm run lint`, `npm run check:arch`, `npm test`, and
`npm run build` for local checks.
Run `npm test -- test/accounts.test.cjs` to check a single suite. Pass more
`.test.cjs` paths to check several suites. `npm test` runs the full Node suite.
Use `npm run test:fast -- test/accounts.test.cjs` against an existing build.
Use the helpers in `test/helpers/fixture.cjs` for temporary directories,
provider environments, and bounded cleanup retries.
Use `npm run package:vsix`, `npm run package:runtime`, and
`npm run verify:packages` to produce and verify archives in
`dist/`. To try the CLI without reading real provider data, set `CODEX_HOME`
and `AGENTDECK_HOME` to temporary directories before running
`node dist/runtime/cli.js quotas`. Set `CLAUDE_CONFIG_DIR` as well for hook
tests. See `docs/HOOK-MIGRATION.md` for CLI setup and rollback commands.

The extension-host smoke test is `test/vscode-smoke.cjs`. Run it from an
isolated VS Code profile using `--extensionDevelopmentPath` for the built
extension and `--extensionTestsPath` for the test file. Point `CODEX_HOME` at
a fixture with a rollout that reports 42% usage. Set `agentDeck.copilot.enable`
to `false` in that profile so startup never uses a real GitHub sign-in.
Point `ANTIGRAVITY_HOME` and `ANTIGRAVITY_CONFIG_DIR` at temporary provider
roots. Set `AGENTDECK_HOME`, `CLAUDE_CONFIG_DIR`, `CURSOR_HOME`,
`KIMI_CODE_HOME`, and `FLEET_DIR` to isolated paths for the matching scenarios.
Enable fixture scenarios with `AGENTDECK_SMOKE_<NAME>=1`. The test file lists
the flags, including `BOOTSTRAP`, `SYNC`, `ACCOUNTS`, `SAVED_QUOTAS`,
`ACTIVITY`, `LIVE_SOURCES`, `CODEX_TITLES`, `CODEX_CONTEXT`, `CLAUDE`,
`ANTIGRAVITY`, `COPILOT`, `CURSOR`, `KIMI`, `PACE`, `LOW_QUOTA`,
`USAGE_GRANTS`, and `TITLES`. Use the scenario's fixture credentials and
local responses for quota-provider tests.

## Architecture & design references

Before implementing new features or modifying cross-cutting contracts, consult:
- `REQUIREMENTS.md` — canonical product requirements, provider × capability matrix, multi-account & Deep Usage Analytics scope.
- `docs/ARCHITECTURE.md` — target module map, OOP subsystem contracts, `~/.agentdeck/` & `~/.fleet/` schemas, CLI/settings/command tables, privacy & licensing rules.
- `docs/FLOWS.md` — Mermaid flowcharts and state machines (hooks, live sessions, quotas/resets, multi-account, durable no-kill relay, deep usage analytics & sealed advice/export flows).
- `docs/UI-DESIGN.md` & `docs/mockups/` — Option B simple sidebar (1 independent collapsible card per saved account), Main Editor Deep Usage Explorer (`agentDeck.usageAnalytics`), scoped typed RPC contracts, theme tokens, status bar tooltip, and visual layout references.
- `docs/ACCEPTANCE.md` — completed milestone regression gates (Milestones A–D) and pass/fail acceptance gates (Milestones E–H).
- `docs/DEBT-PAYDOWN.md` — scoped pre-Milestone E/F/H software debt paydown waves (`D1`–`D25`), contracts, non-goals, and verification gates.
- `research/` — archival analysis of `growthjack.claude-code-usage` v2.5.2 and Critic/Examiner synthesis (`REQUIREMENTS.md` and `docs/*.md` are authoritative wherever they supersede earlier research drafts).

## Git workflow

- Fetch `origin` and fast-forward local `main` before starting work. Create a
  dedicated `feat/<topic>`, `fix/<topic>`, or `docs/<topic>` branch from that
  base and publish it immediately with `git push -u origin <branch>`. Keep
  direct commits off `main` and use the branch for subsequent pushes.
- Keep commits focused. Use an imperative subject that describes the outcome.
  For substantive changes, add a body explaining what changed, why it was
  necessary, and any compatibility impact. Record relevant verification and
  gaps when they matter to the change.
- Open a pull request against `main` for completed work. Explain the problem,
  the changes, and the checks run, including any unverified behavior. Verify
  required checks and approvals before merging. Give the merge commit a
  descriptive subject and body that summarize the delivered work and its
  verification. Preserve both the pull request and merge commit as the record
  of the decision.
- Confirm the merged commit is reachable from `origin/main`, fast-forward
  local `main`, and delete the completed branch locally and on `origin`.
  Check for unmerged commits before deleting any branch. For an already
  published merge that lacks context, add a record to its pull request or
  GitHub commit discussion so the existing commit remains stable.
