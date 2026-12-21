# WeCode

Desktop app (Tauri 2 + Rust + React/TS) for understanding code as a graph — and asking a local coding agent about any symbol, folder, or flow.

## Layers

- **Index** — `src-tauri/crates/core`: tree-sitter extraction (TypeScript/JavaScript, Python, Go, C/C++), two-pass resolution, SQLite (WAL + FTS5) graph store, deterministic queries (search, callers/callees, impact, paths, module map).
- **Explain / Ask** — `src-tauri/crates/explain`: runs local coding-agent CLIs (`claude`, `codex`, `opencode`) headless & read-only to produce structured briefs (purpose, inputs, outputs, side effects, steps, caveats, citations) cached by content hash, plus follow-up Q&A threads. No API keys.
- **Read** — `src/`: React UI (React Flow graph, symbol view, module map, flow finder) with the Brief / Ask inspector.

See `docs/PLAN.md` and `docs/CONTRACTS.md`.

## Develop

```bash
npm install
npm run tauri dev        # desktop app (builds Rust + Vite)
cargo test -p wecode-core -p wecode-explain -p wecode --manifest-path src-tauri/Cargo.toml
npm run build            # typecheck + frontend build
```

UI-only development without the Rust backend: `npm run dev` and open `http://localhost:1420/?mock=1`
(in-browser fixture backend, dev builds only).

Real-agent smoke test (uses your installed CLI, ignored by default):

```bash
WECODE_REAL_AGENT=claude cargo test -p wecode --test core_explain real_agent_smoke -- --ignored --nocapture
```

Requires Node 22+, Rust 1.85+, and Tauri prerequisites for your OS.
