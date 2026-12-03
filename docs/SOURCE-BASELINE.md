# AgentDeck source baseline

AgentDeck bundles `smol-toml` for Kimi Code hook configuration and Codex
`config.toml` credential-store parsing. Its
BSD-3-Clause license accompanies the parser in the VSIX, runtime archive,
and installed companion at `dist/runtime/vendor/smol-toml/LICENSE`.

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

When reusing upstream code or vendored dependencies, preserve each project's full license text and copyright notice in the repository, VSIX, runtime tarball, and staged `~/.agentdeck/runtime/releases/<sha256>/` bundles (`LICENSE` + `THIRD-PARTY-NOTICES.md`). Carry over applicable Frenemy third-party notices and check media rights before including any assets.

The Windows Job Object helper in `src/runtime/relay/native/` comes from
Frenemy 2.0.0. Its source and upstream MIT license ship together in both
packages and installed releases. AgentDeck compiles it on demand through
`agentdeck runtime prepare-supervisor` and caches it by build hash.
