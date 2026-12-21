# WeCode — Plan

Desktop app (Tauri 2 + Rust + React/TS) to understand code as a graph, with click-to-explain local coding agents.

## Three layers

1. **Index (facts, deterministic)** — Rust engine (`src-tauri/crates/core`), modeled on CodeGraph:
   - tree-sitter extraction per language (v1: TS/JS) → nodes + unresolved references
   - two-pass resolution (imports, name matching, confidence, provenance) → edges
   - SQLite (WAL, FTS5) per project in the app-data dir
   - incremental sync via file watcher (later milestone)
2. **Explain / Ask (meaning, agent-powered)** — `src-tauri/crates/explain`:
   - local coding-agent CLI only (Claude Code / Codex / opencode), headless + read-only, no API keys
   - structured `Brief` per node or folder (purpose, inputs, outputs, side effects, steps, caveats, citations, confidence)
   - grounded via graph context; citations validated; streamed
   - cached in `annotations` keyed by `content_hash` of the described source → automatic staleness
   - follow-up Q&A threads anchored to a target, persisted
3. **Read (human UI)** — React + React Flow:
   - search palette, symbol page (callers | code | callees), interactive neighborhood graph, module Map, Flow between two symbols
   - Brief panel + Ask box in the inspector; citations jump to code/graph

## Milestones

- **M0** Scaffold: Tauri + React + TS, Rust workspace, CI-ready commands.
- **M1** Indexer MVP (TS/JS) + SQLite store + progress events.
- **M2** Resolution + query API (search, node, callers/callees, impact, path, map, file tree).
- **M3** Vertical slice: search → symbol page + streamed Brief + citations + Ask.
- **M4** Graph views: neighborhood graph, module Map, Flow.
- **M5** Live sync: watcher, incremental re-index, stale briefs.
- **M6** More languages behind the extractor trait: done for Python, Go and C/C++ (Rust still pending).
- **Later** PR review overlay, multi-agent workspace.

## Contracts

See `docs/CONTRACTS.md`, `src/types/wire.ts`, `src/lib/ipc.ts`.
