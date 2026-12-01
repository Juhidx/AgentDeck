# AgentDeck Research — Extra Capabilities Analysis

> **Branch:** `docs/analyzing-extra-capabilities`  
> **Subject:** Analyzing the installed **Claude Code Usage** extension (`growthjack.claude-code-usage` v2.5.2, MIT) and designing how AgentDeck can deliver full analytical depth while keeping its Activity Bar usage panel simple, fast, and uncluttered.

## Documents

1. **[01-claude-code-usage-analysis.md](./01-claude-code-usage-analysis.md)** *(Subagent 1 — Extension Capabilities & Engine Analyst)*  
   Read-only code-level audit of `C:\Users\juhid\.vscode\extensions\growthjack.claude-code-usage-2.5.2`: full feature matrix across Claude Code, OpenAI Codex, Antigravity, and Compare; incremental indexing engines; Zstd & worker-pool mechanics; opposite token-accounting semantics; 4-mode pricing; privacy/security boundaries; and 4-tier triage.
2. **[02-agentdeck-integration-architecture.md](./02-agentdeck-integration-architecture.md)** *(Subagent 2 — AgentDeck Integration & UX Architect)*  
   UX progressive-disclosure design (dedicated Main Editor `WebviewPanel` vs stretched sidebar), extensible OOP class hierarchy (`src/shared/analytics.ts`, `src/runtime/analytics/`, `src/runtime/sources/`), typed RPC, minimal VS Code commands/settings, standalone CLI surface, and Milestone H phasing.
3. **[03-critic-synthesis-and-blueprint.md](./03-critic-synthesis-and-blueprint.md)** *(Critic / Examiner — Authoritative Combined Synthesis)*  
   Independent verification against AgentDeck's live post-Milestone-A codebase (`1c78858`), cross-examination of both subagent reports, resolution of 8 concrete technical/privacy/UX tensions (including unifying on UTC-hour indices, blocking Claude OAuth write-back, sandboxing transcript previews, and reusing AgentDeck's existing `calculateQuotaPace` & hook session project labels), and the final recommended blueprint for SOL 6.2.

> **Authority Notice:** The files in `research/` preserve the analysis trail that informed AgentDeck's Deep Usage Analytics design. Wherever later product decisions expanded or refined scope (such as full capability parity including opt-in BYOK advice, vector-only Local Milestones, explicit public-only GitHub publish, and **one independent collapsible card per saved account** in `Quotas`), **[REQUIREMENTS.md](../REQUIREMENTS.md)** and **`docs/`** (`ARCHITECTURE.md`, `FLOWS.md`, `UI-DESIGN.md`, `ACCEPTANCE.md`, `SOURCE-BASELINE.md`) are the authoritative implementation contracts for SOL 6.2.

## TL;DR Final Decisions (Synced with `docs/`)

- **Keep the sidebar simple + show every saved account:** AgentDeck's Activity Bar `WebviewView` (`Quotas | Live | Alerts | Relay`) remains compact and zero-overhead — no charts, tables, or cold-start log indexing. Multi-account providers render **one independent collapsible card per saved account** (e.g., 2× Codex, 2× Antigravity, 2× Claude Code cards — zero account-hiding dropdowns) and refresh all saved accounts so browser-used accounts stay live at all times.
- **Open deep usage in a dedicated Main Editor `WebviewPanel`:** Matching how Claude Code Usage opens `"Show Usage Details"`, clicking the sidebar's `Analytics` icon or an account card's inline `Deep Usage ↗` link opens/reveals a singleton full-width editor tab (`"AgentDeck: Usage Analytics"`), with clean disposal on `Ctrl+W` and full standalone CLI parity (`agentdeck analytics ...`).
- **Build full capability parity the AgentDeck way:** Unified timezone-agnostic **UTC-hour incremental index** (`~/.agentdeck/analytics/{provider}-{homeHash}.index.json`), shallow OOP adapters (`UsageAnalyticsCollector` + `UsageAnalyticsRegistry`), unified `src/runtime/sources/` readers, zero runtime dependencies, strictly read-only Claude credentials, opt-in `WeakMap`-sealed BYOK Advice, programmatic **vector-only** Local Milestones (replacing 17 MB of raster PNGs), optional explicit `public_repo` GitHub publish, and strict exclusion of Claude OAuth token write-back and session delete-to-trash.
