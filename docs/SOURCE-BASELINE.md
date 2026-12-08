# AgentDeck source baseline

AgentDeck bundles `smol-toml` for Kimi Code hook configuration and Codex
`config.toml` credential-store parsing. Its
BSD-3-Clause license accompanies the parser in the VSIX, runtime archive,
and installed companion at `dist/runtime/vendor/smol-toml/LICENSE`.
AgentDeck also bundles the MIT-licensed `jsonc-parser` to preserve unrelated
JSON configuration text during MCP migration. Its license ships at
`dist/runtime/vendor/jsonc-parser/LICENSE`.

The installed versions below are the behavioral references for integration.
Use local builds when verifying parity, especially where they differ from an
upstream release. The initial scaffold and Codex quota reader contain original
AgentDeck code and artwork.

| Installed reference | License in the installed package | Behavior to carry forward |
| --- | --- | --- |
| Quota Nexus 1.2.10 | MIT, Quota Nexus | Quotas, context, Antigravity hub discovery, Copilot, pace ticks, and reset grants. |
| Frenemy 2.0.0 and Snitch 0.1.1 | MIT, Zakariya Syed | Local live feeds, native hooks, delegation adapters, and durable workers. The installed Frenemy files differ from their manifest at 17 of 109 entries. |
| Notifier 0.3.1 | MIT, Kamal Pulaparthi | Provider hooks, desktop alerts, sound, and notification preferences. |
| Codex Accounts Manager 0.1.22 | MIT, wannanbigpig | Account imports, switching, per-account usage and resets, and backup/restore. |
| Claude Code Usage 2.5.2 | MIT, GrowthJack | Incremental local log indexing (Claude JSONL, Codex `.jsonl`/`.jsonl.zst`, Antigravity transcripts), provider-truthful token/cache/pricing semantics, multi-scope drill-downs, Project Usage Matrix, content/structural insights, opt-in BYOK advice, non-summing Compare, preview-first SVG/Markdown/CSV/JSON exports, vector milestones, and Local Data Controls (excluding raster PNG artwork and Claude OAuth token write-back). |
| `smol-toml` 1.9.1 (vendored dependency) | BSD-3-Clause, Cynthia Rey | TOML parsing for Kimi Code hooks and Codex credential-store configuration (`dist/runtime/vendor/smol-toml/`). |
| `jsonc-parser` 3.3.1 (vendored dependency) | MIT, Microsoft Corporation | Targeted user MCP JSON edits that preserve unrelated literals (`dist/runtime/vendor/jsonc-parser/`). |

## Modified Frenemy baseline for Relay and Snitch

Use the files in the modified local `~/.local/share/frenemy/2.0.0`
installation as the primary comparison. The upstream release and
`MANIFEST.json` identify the install but do not replace its modified files.
The SHA-256 comparison on 2026-12-03 found all 109 manifest entries present,
with 17 differing from the manifest.

| Area | Compare against the installed files |
| --- | --- |
| Provider command lines and environment | `tools/ask-*-mcp.mjs`, `tools/ask-*-wrapper.mjs`, `tools/platform.mjs`, `tools/wrapper-common.mjs`, `ask-agy.mjs`, `ask-kimi.mjs` |
| Tool contracts, retries, and cancellation | `tools/relay-core.mjs`, `tools/durable-jobs.mjs`, `tools/durable-runner.mjs` |
| Live projection and native hooks | `snitch/extension/extension.js`, `snitch/extension/lib/`, `snitch/hooks/beat-lib.mjs` |

The Codex Relay adapter was compared against the locally modified
`tools/ask-codex-mcp.mjs`, `tools/ask-codex-wrapper.mjs`,
`tools/relay-core.mjs`, and `tools/durable-jobs.mjs`. It retains the
read-only sandbox, stdin prompt, `CODEX_BIN` override, and model and effort
flags. AgentDeck uses ephemeral sessions, sets approval to never, skips the
Codex user configuration and local command rules, and disables Apps,
lifecycle hooks, and subagents. The Windows Codex CLI 0.174.0 fixture found
that `--ignore-user-config` still loaded a saved `.rules` file and aborted
on its parse error. Both consultations and staged writes now use
`--ignore-rules`. The consultation fixture also verifies that the
read-only sandbox refuses a requested write to the assigned file.
[Codex non-interactive mode](https://learn.chatgpt.com/docs/non-interactive-mode)

The separate Windows staged-write fixture uses the installed Relay runner
and real Codex CLI 0.174.0. The native workspace-write sandbox allowed an
edit in the stage and refused writes to the original path and a file in
the fixture's separate temporary directory. AgentDeck reviewed the change
after verifying worker exit, then applied the reviewed revision. Both
fixtures use a synthetic key and a loopback model.

Read-only consultations mark the working directory untrusted for the current
invocation to prevent project-defined MCP startup. Windows overrides must
resolve to a native executable. AgentDeck accepts the same 200,000 UTF-8
prompt bytes for Codex stdin. It returns opted-in, bounded completed stdout
instead of Frenemy's broader output and log-tail response.

The Claude consult route uses the locally modified `tools/ask-claude-mcp.mjs`
and `tools/ask-claude-wrapper.mjs` as its comparison. It retains
`CLAUDE_BIN`, stdin, model and effort overrides, safe mode, and JSON
answer validation. AgentDeck restricts the available built-in tools to Read,
Glob, and Grep, explicitly denies MCP tools, and appends the local
no-delegation instruction as a system instruction. It also requires Claude's
restricted mode for the working-directory boundary. It stores a bounded,
redacted completed answer separately from the private provider envelope.
The native loopback fixture verifies that the consult leaves saved user,
project, and local hooks inactive and omits their custom request headers.
The modified Frenemy write wrapper uses `acceptEdits` and loads user
settings. On Windows, AgentDeck's Claude Code 2.1.332 fixture combined
`dontAsk`, `--safe-mode`, `--restricted`, `--setting-sources ""`, and a
private settings file with hooks disabled. It allowed both `Edit` and `Write`
on their assigned files and denied unassigned siblings and outside files.
Claude matches both tools against `Edit` rules. An `Edit(./target file.txt)`
rule also allowed a nested file with the same basename. The fixture uses
`Edit(/staged/target file.txt)` to anchor the path to the settings file's
directory. A control run with user settings enabled allowed an unassigned
sibling and ran the harmless fixture hook.
[Claude Code CLI reference](https://code.claude.com/docs/en/cli-reference#cli-flags)
[Claude Code file permissions](https://code.claude.com/docs/en/permissions#read-and-edit)

Managed configuration can remain active in safe mode, and only managed
settings can disable managed hooks. On Windows, Claude Code documents
`C:\Program Files\ClaudeCode\` and `SOFTWARE\Policies\ClaudeCode` in HKLM and
HKCU as endpoint-managed sources. Eligible OAuth sessions and directly
configured API keys can receive server policy that is cached for startup.
The loopback fixture covers saved user, project, and local settings. On
Windows, the staged adapter runs the whole Claude process inside the
installed Codex CLI's unelevated filesystem sandbox. This provides a
write boundary for descendants independently of Claude's settings. The
Windows Job Object still contains the process tree for cancellation. The
native fixture verifies writes to the staged copy and denial for the
original and an outside temp file from a simulated managed hook process.
The fixture uses isolated configuration. Claude Code documents its Bash
sandbox for macOS, Linux, and WSL2. Its file tools and command hooks run
outside that sandbox.
[Claude Code sandbox coverage](https://code.claude.com/docs/en/sandboxing#what-runs-outside-the-sandbox)
[Claude Code hooks reference](https://code.claude.com/docs/en/hooks#disable-or-remove-hooks)
[Claude Code managed settings](https://code.claude.com/docs/en/managed-settings#where-each-mechanism-stores-the-policy)
[Claude Code server-managed settings](https://code.claude.com/docs/en/server-managed-settings#settings-delivery)

The modified Frenemy Antigravity consult wrapper uses print mode with the
prompt in its arguments. The AgentDeck native fixtures exercise stream JSON
and ACP with an isolated home and a loopback Gemini-compatible model. On
Windows, agy 1.5.25 sent the contents of an outside file to the model after
the client approved a different, assigned file once. The outside read did
not produce a second permission request or a client filesystem callback,
even with strict review, an explicit read-ask rule, plan mode, and the
terminal sandbox. Relay uses a private native CLI session and an owned
workspace reader for this route.
[Antigravity ACP reference](https://antigravity.google/docs/ide/extensions/acp/)

In Windows agy 1.5.25 stream JSON, a workspace allow rule let the model read
both a sibling directory and a link into it. An explicit deny for that
directory blocked both reads. A wildcard read deny also blocked the
assigned file, even when the scope hook returned `auto_approve`. A healthy
`PreToolUse` hook blocked both outside paths and allowed the assigned file.
When the same registered hook exited with an error, the CLI returned the
outside contents to the loopback model. These cases use fixture files and
synthetic authentication. The Relay profile omits the native reader and
the private home excludes the saved hook.
[Antigravity CLI permissions](https://antigravity.google/docs/permissions/#cli-fine-grained-permissions)
[Antigravity hook behavior](https://antigravity.google/docs/build-plugins/#lifecycle-hooks)

A separate Windows fixture used Google Antigravity SDK 0.1.24 with all
built-in tools disabled and one custom Python file reader. A loopback model
received the assigned file and only errors for a sibling directory, a link
into that directory, and a request for the disabled built-in reader. The
fixture's workspace check runs inside the registered reader. The SDK's own
`workspace_only` policy also covers its app data, skills, and OS temporary
directories. The SDK wheel adds Python and its bundled `localharness`.
Google documents Gemini API keys, Vertex credentials, and offline models
for SDK authentication. The fixture used a synthetic Gemini API key.
Relay uses the native CLI for existing-account authentication. The SDK
fixture remains a development comparison.
[Antigravity SDK tools](https://antigravity.google/docs/sdk/tools/)

A separate native CLI profile in a scratch directory connects to an
AgentDeck fixture reader over authenticated loopback. With a private CLI
home, the built-in file reader stays out of the model's tool list. The
fixture reader returns the assigned file and refuses direct and linked
reads outside the canonical workspace. No request reaches a global server
that the same profile connects to when using the ordinary fixture home.
The installed Relay worker uses the same workspace reader over stdio. Its
resource tools could neither reach the global server nor read a file URI.
The native worker fixture uses synthetic Gemini authentication. A separate
Windows CLI `/usage` run found four quota windows from a fresh private home
using the existing sign-in, without sending a model prompt.
Antigravity Relay availability and new consultations are enabled on Windows.
Existing-account sign-in from an isolated `HOME` and `XDG_*` environment
remains unverified on macOS and Linux, so the Relay adapter reports the route
as unavailable and refuses new jobs there before probing the CLI. This gate
applies to Relay consultations. Quota collection and hooks have their own
provider checks.
[Antigravity CLI MCP configuration](https://antigravity.google/docs/mcp/#global-and-workspace-server-configs)
[Antigravity SDK policies](https://antigravity.google/docs/sdk/policies/)
[Antigravity SDK authentication](https://antigravity.google/docs/sdk/authentication/)

The Copilot consult route follows the locally modified
`tools/ask-copilot-mcp.mjs` and `tools/ask-copilot-wrapper.mjs` for
`COPILOT_BIN`, piped stdin, model and effort flags, and the guard text before
and after the request. The 200,000-byte stdin budget includes that guard
text. AgentDeck restricts the available tools to view, glob, and grep and
resolves the standalone Windows or native npm executable directly.
In the Windows Copilot CLI 1.0.117 fixture, the default temp-directory grant
allowed a view of a sibling file. AgentDeck passes `--disallow-temp-dir` so
the native CLI kept in-workspace reads and searches available and refused
the tested outside targets, including a linked directory. The native test
uses offline mode and a synthetic key against a loopback model.
AgentDeck adds a session-only notification server through the installed launcher.
The server exposes only `notify` and checks the active Copilot run's workspace
and job ID. It records the notification kind with the Relay job identity and
discards supplied summary text and provider session IDs. Requests for input
use the normal alert policy. The durable runner owns completion and failure
alerts. [Copilot CLI command reference](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference)

When reusing upstream code or vendored dependencies, preserve each project's full license text and copyright notice in the repository, VSIX, runtime tarball, and staged `~/.agentdeck/runtime/releases/<sha256>/` bundles (`LICENSE` + `THIRD-PARTY-NOTICES.md`). Carry over applicable Frenemy third-party notices and check media rights before including any assets.

The Windows Job Object helper in `src/runtime/relay/native/` is derived from
`tools/windows-job-supervisor.cs` in the modified installation. AgentDeck passes
the launch token in a dedicated environment variable, clears it before launching
the worker, and records only its hash in the ready file. The final stop receipt
retains the token so recovery can verify it against the recorded hash. Its
source and upstream MIT license ship together in both
packages and installed releases. AgentDeck compiles it on demand through
`agentdeck runtime prepare-supervisor` and caches it by build hash.
On Windows the runtime starts the supervisor outside Node's default child Job
Object, so the helper can verify teardown and publish a receipt if the detached
runner crashes. The helper uses its own non-breakaway Job Object for workers.

Standalone Relay status reads Fleet summaries for the selected route and
workspace. The shared dashboard projection recognizes the stopped states
recorded by the modified Frenemy installation and by AgentDeck. It exposes
only the state and scope. Cancellation stays scoped to AgentDeck-owned runs.

The staging implementation follows the modified
`tools/worker-workspace.mjs` for exact-file claims, content and permission
baselines, overlap rejection, and drift inspection. The standalone
preparation command copies only the assigned files. Frenemy also copies
project context and supports applying reviewed changes through its own
workspace records.

The detached runner follows the modified Frenemy durable workspace linkage
by recording the job ID in the stage before spawn. AgentDeck verifies the
reciprocal stage ID and runs the fixture worker from the staged copy. The
public Relay consultation tools retain their read-only adapters.

The modified Frenemy guard verifies both the process tree and process group
on POSIX before operating on an attached stage. AgentDeck currently has
process-group evidence on POSIX. Attached stage review and abandonment
currently require Windows Job Object evidence.

The standalone Windows apply and recovery commands follow the modified
Frenemy workspace guard's backups, write-ahead journal, and explicit
deletion approval. AgentDeck freezes the intended file contents and checks
current fingerprints during rollback. Stage preparation requires existing
destination directories, and inspection checks that those directories still
exist before producing an apply revision.

The stage tool names follow the modified Frenemy interface. AgentDeck uses
separate `stage_id` and `job_id` arguments so the status, apply, abandonment,
and recovery tools can distinguish private stage claims from worker records.

The Windows Codex write start uses the installed wrapper's workspace-write
mode and stdin delivery. AgentDeck adds an explicit file claim, disables
hooks and subagent tools, requests zero additional writable roots, and
requires a separate verified apply. See the [Codex configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference)
and [Windows sandbox documentation](https://learn.chatgpt.com/docs/windows/windows-sandbox).

The Windows synchronous Codex write tool waits on the same detached job and
returns a stage receipt even if the answer cannot be read. The modified
Frenemy wrapper documents a foreground backstop. AgentDeck leaves the
detached job under its explicit timeout when the caller stops waiting.

The detached runner follows the modified Frenemy convention of a 24-hour
Fleet silence budget for unlimited jobs and a 60-second margin for explicit
timeouts. AgentDeck publishes the budget in run metadata and status. Its
`runner.log` records bounded lifecycle transitions using fixed event names.

The modified Frenemy Kimi wrapper reads stdin and passes the prompt into
Kimi Code's print-mode arguments alongside a Markdown consult profile.
An isolated probe of Kimi Code 2.9.0 confirmed that print mode exposes a
prompt argument and an explicit profile selector. Its ACP subcommand
accepts JSON-RPC on stdin and exposes no profile selector in its command
options.

The Kimi Agent Protocol (KAP) server in Kimi Code 2.9.0 accepted authenticated
loopback requests for session creation and prompt submission. The native
fixture verified that an unknown profile fails and a session bound to the
consult profile offers only Read, Grep, and Glob to the local fixture model.
The fixture retrieved the completed assistant reply from turn history.
A project profile with the same name took precedence over the profile in
the isolated Kimi home when the session used the project as its working
directory, even with a separate KAP workspace root. When both paths pointed
to a private directory, the same native Read tool successfully read an
absolute file path in the project and kept the consult allowlist. The
fixture also verified that the loopback model can be configured through
`KIMI_MODEL_*` environment variables without registering a persistent provider.

The detached Kimi adapter uses that isolated launch with explicit model
configuration or a file-backed Kimi Code sign-in. AgentDeck requires a private
permission rule for each consult tool and verifies the rules and working
directory through KAP before sending the prompt. Individual approvals allow
Read, Grep, and Glob only at resolved paths in the requested workspace.
The native Windows fixture confirmed that Grep and Glob skip a linked
directory during recursive searches. This is a provider tool permission
boundary. The runner removes Kimi session files after verified shutdown,
including recovery after runner loss. AgentDeck requires the
unmanaged Kimi launch path because organization-managed hooks and plugins
can run outside the consult profile. On Windows, staged writes use the
same isolated server with Read, Edit, and Write in the profile. Relay verifies
the bound stage and approves each file operation individually, then uses
the shared review and apply workflow for the original files.
[KAP documentation](https://moonshotai.github.io/kimi-code/en/customization/other-agents.html)
[Profile precedence](https://moonshotai.github.io/kimi-code/en/customization/agents.html)

The access-token fixture uses the native `kimi` model provider and a
loopback server. A private worker receives only a synthetic access token
from a fixture credential file, sends it as a bearer token, and returns
a reply. After an HTTP 401, the worker fails without requesting a token
refresh. The source credential file remains byte-identical. An installed
Relay fixture verifies discovery of supported native sign-in records,
checks expiry and the matching official endpoint, and sends only the
access token and selected model parameters to the child. These fixtures
satisfy Milestone E's Kimi account acceptance gate. An optional check
against the live service remains unverified.
[Kimi Code credential storage](https://moonshotai.github.io/kimi-code/en/configuration/data-locations.html)
