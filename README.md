# HIVE 3.0

**HIVE** is an open-source, free-to-use, local-first AI coding companion for Visual Studio Code.

HIVE is designed to understand a developer's repository locally, index code structure incrementally, trace relationships across files and layers, and support grounded, evidence-backed code comprehension without exfiltrating source code to cloud services.

> **Current Stage:** Phases 00–04 completed (Extension Foundation, Workspace Scanner, Tree-sitter Code Intelligence, SQLite Persistent Indexing with cross-file relationships, and Hybrid Retrieval / Basic RAG). Local LLM inference, agent orchestration, and voice features are planned for subsequent phases and are not yet implemented.

---

## Architecture Overview

HIVE enforces strict boundaries between pure domain/infrastructure modules and VS Code host/Webview adapters (see [AGENTS.md](./AGENTS.md)):

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ VS Code Extension Host (src/extension.ts, src/extension/)               │
│  • Activation, commands, OutputChannel logging, FileSystemWatcher       │
│  • HiveViewProvider (CSP-hardened WebviewViewProvider)                  │
└───────────────┬─────────────────────────────────────────┬───────────────┘
                │ Typed Bridge (src/contracts/messages.ts) │
                ▼                                         ▼
┌───────────────────────────────┐     ┌───────────────────────────────────┐
│ React Webview UI (src/webview)│     │ Core & Local Engine               │
│  • Header & Bridge Status     │     │  • Core (src/core/)               │
│  • Workspace & Scan Summary   │     │  • Config & Logging (src/config/, │
│  • Architecture Modules       │     │    src/logging/)                  │
│  • Bridge Diagnostics         │     │  • Workspace Scanner              │
└───────────────────────────────┘     │    (src/workspace/)               │
                                      │  • Tree-sitter WASM Parser        │
                                      │    (src/parser/)                  │
                                      │  • SQLite + FTS5 Persistent Index │
                                      │    (src/storage/)                 │
                                      │  • Hybrid Retrieval & RAG         │
                                      │    (src/retrieval/)               │
                                      └───────────────────────────────────┘
```

### Implemented Modules

1. **Extension Host & Typed Bridge (`src/contracts/`, `src/core/`, `src/config/`, `src/logging/`, `src/extension/`, `src/webview/`)**
   - Strict runtime validation of all Webview-to-Extension payloads (`parseWebviewMessage`, `ALLOWED_BRIDGE_COMMANDS`), strict nonce-scoped Content Security Policy, and structured `OutputChannel` logging.
   - React 19 + Tailwind CSS sidebar UI rendered with VS Code `--vscode-*` theme tokens.

2. **Workspace Scanner (`src/workspace/`)**
   - Single-root and multi-root recursive discovery using bounded concurrency and event-loop yields.
   - Detects Java (`.java`), JavaScript (`.js`, `.mjs`, `.cjs`), TypeScript (`.ts`, `.mts`, `.cts`), JSX (`.jsx`), TSX (`.tsx`), and Python (`.py`, `.pyi`).
   - Excludes generated directories (`node_modules`, `dist`, `build`, `target`, `.git`, `vendor`, `coverage`, `.venv`/`venv`/`env`/`__pycache__`), binary files, oversized files, and sensitive filenames/paths (`.env`, `.env.*`, `*.pem`, `*.key`, `*credentials*`, `*secret*`, `.ssh/`, `.aws/`) before reading file contents.
   - Debounced, deduplicated `WorkspaceWatchCoordinator` and `ScanScheduler` supporting creation, modification, deletion, rename, progress reporting, and cancellation.

3. **Tree-sitter Code Intelligence (`src/parser/`)**
   - Pure WebAssembly runtime (`web-tree-sitter` + `@vscode/tree-sitter-wasm`) for cross-platform portability across Windows, Linux, and macOS without native C++ `.node` rebuilds.
   - Language adapters for JS/JSX/TS/TSX, Java, and Python extracting functions, methods, classes, interfaces, type aliases, enums, namespaces, imports, exports, heritage (`extends`/`implements`), and call/constructor references with 1-based line/column ranges.
   - Syntax error recovery (`partial` status on malformed/incomplete code), incremental `tree.edit(...)` re-parsing, and bounded LRU syntax tree cache.

4. **SQLite Persistent Index & Cross-File Resolution (`src/storage/`)**
   - File-backed WASM SQLite (`node-sqlite3-wasm` with `ENABLE_FTS5`) stored in VS Code's per-workspace `context.storageUri` (`hive-index.sqlite`).
   - Versioned schema (`v1 -> v3` via sequential transactional migrations) with pre-migration backups, corruption quarantine/recovery, write serialization, `ON DELETE SET NULL` preservation on external relationship targets, and graceful shutdown interruption handling.
   - Incremental SHA-256 content-hash indexing to skip unchanged files across restarts, clean up deleted files, and reconcile renames.
   - Conservative `CrossFileResolver` resolving relative/index/`tsconfig.json` alias/ESM `.js`->`.ts`/Python/Java imports, barrel re-exports, inheritance, and qualified/direct calls into `confirmed`, `ambiguous`, and `unresolved` relationship edges.

5. **Hybrid Retrieval & Basic RAG (`src/retrieval/`)**
   - Deterministic query normalization and intent classification (`symbol`, `file_path`, `dependency`, `class_function`, `text`, `hybrid`) without LLM calls.
   - Multi-channel candidate retrieval combining Ripgrep (`@vscode/ripgrep` with bounded root concurrency, active cancellation/timeout cleanup, stderr & exit-status diagnostics, and buffer caps), SQLite FTS5 (`symbols_fts`), Tree-sitter symbol index, file-path matching, and cross-file relationships.
   - Intent-weighted ranking, low multi-term coverage penalties, overlapping window preservation without merging distinct symbol IDs, configurable `TokenEstimator` context assembly with per-file diversity caps, match-preserving truncation, insufficient-evidence detection, and citation-formatted output.

---

## Available VS Code Commands & Settings

### Commands
- `HIVE: Open Companion` (`hive.openView`) — Focuses the HIVE Activity Bar sidebar view.
- `HIVE: Scan Workspace` (`hive.scanWorkspace`) — Runs a workspace scan with progress and cancellation support.
- `HIVE: Cancel Workspace Scan` (`hive.cancelScan`) — Cancels an active scan.
- `HIVE: Search Codebase` (`hive.searchCode`) — Prompts for a query, runs hybrid retrieval, and prints cited evidence to the HIVE Output Channel.
- `HIVE: Refresh Workspace Status` (`hive.refreshStatus`) — Refreshes workspace and scan summary state in the Webview.
- `HIVE: Show Output Logs` (`hive.showLogs`) — Reveals the `HIVE` Output Channel.
- `HIVE: Open Settings` (`hive.openSettings`) — Opens VS Code settings filtered to `hive.`.

### Configuration Settings
- `hive.logLevel` (`"debug" | "info" | "warn" | "error"`, default `"info"`)
- `hive.autoRefreshOnFocus` (`boolean`, default `true`)
- `hive.scanner.includePatterns` (`string[]`, default `[]`)
- `hive.scanner.excludePatterns` (`string[]`, default `[]`)
- `hive.scanner.maxFileSizeKb` (`number`, default `1024`)
- `hive.scanner.concurrency` (`number`, default `8`)
- `hive.scanner.debounceMs` (`number`, default `300`)

---

## Prerequisites & Local Setup

- **Node.js**: `>= 20.0.0` (verified on `v24.20.0`)
- **npm**: `>= 10`
- **Visual Studio Code**: `>= 1.90.0` (to run the extension locally)

### Install, Build, and Verify

```bash
npm install
npm run lint
npm run typecheck
npm test
npm run build
npm run verify:bundle
```

### Run in VS Code (Extension Development Host)

1. Run `npm run build` (or `npm run watch` during active development).
2. Open this repository in VS Code and press `F5` (or launch with `code --extensionDevelopmentPath=/path/to/HIVE`).
3. Click the **HIVE** icon in the Activity Bar to open the companion view.

#### Live Extension Development Host Validation Checklist (Manual)

Automated Vitest tests and `npm run verify:bundle` validate compiled artifacts, Webview HTML/CSP, bridge contracts, retrieval quality, and SQLite persistence against a mocked VS Code host, while CI verifies `ubuntu-latest`, `windows-latest`, and `macos-latest` (`darwin-arm64`). When validating interactive Electron rendering in Desktop VS Code (`F5`):

1. Confirm HIVE activates without error notifications or OutputChannel `[ERROR]` entries.
2. Confirm the **HIVE** Activity Bar icon opens the **HIVE Companion** sidebar cleanly.
3. Confirm the Webview renders Workspace metadata, Scan Summary, Code Retrieval, and Diagnostics panels using active VS Code theme colors.
4. Click **Scan Workspace** (or run `HIVE: Scan Workspace`) and verify progress updates and indexed counts populate.
5. Reload the Extension Development Host window (`Developer: Reload Window`) and verify persisted SQLite state survives restart.
6. Run `HIVE: Search Codebase` from the Command Palette and confirm cited context renders in the `HIVE` Output Channel.
7. Submit valid queries in the Webview **Code Retrieval** box and verify source paths, line ranges, scores, and snippets match source files.
8. Submit an unknown query (e.g., `NonexistentQuantumRouter99`) and confirm an understandable insufficient-evidence banner appears.
9. Verify malformed bridge payloads or backend errors display an alert without freezing or locking the **Search** button, and repeated searches update cleanly.

---

## Development Scripts

| Script | Purpose |
| --- | --- |
| `npm run lint` | Run ESLint across `src/`, `tests/`, `esbuild.config.mjs`, and `scripts/`. |
| `npm run typecheck` | Run strict TypeScript type-checking (`tsc --noEmit`). |
| `npm test` | Run the Vitest unit, integration, storage, parser, retrieval, benchmark, and Webview suite. |
| `npm run build` | Build `dist/extension.js`, `dist/webview.js`, `dist/webview.css`, WASM assets, and Ripgrep binaries (supports `--target=<platform>-<arch>`). |
| `npm run verify:bundle` | Smoke-test the compiled `dist/extension.js` bundle, binary permissions, Webview HTML/CSP, `retrieval:search` bridge round-trip, and persisted SQLite restart. |
| `npm run watch` | Rebuild extension and Webview bundles on file changes. |

---

## Retrieval Evaluation Methodology & Metrics

HIVE separates **synthetic regression evaluation** (`tests/retrieval/evaluation.test.ts`, 50 queries on an 11-file multi-language corpus), **HIVE source evaluation** (`tests/retrieval/realRepoEvaluation.test.ts`, 26 multi-layer queries across HIVE's 56 `src/` files), and an **independent benchmark** (`tests/retrieval/independentBenchmark.test.ts`, 30 queries across pinned standalone TypeScript/React `ts-react-taskflow` and Java/Spring `java-spring-inventory` fixtures in `tests/fixtures/independent-benchmark/benchmark-v1.json`):

- **Strict Precision@5**: Unique relevant files in top 5 results divided strictly by `k = 5` (never shrinks the denominator when fewer than 5 results are returned).
- **Recall@5 / Recall@10**: Fraction of expected relevant files retrieved within top 5 / top 10 evidence items.
- **Mean Reciprocal Rank (MRR)**: Mean `1 / rank` of the first relevant file across positive queries.
- **nDCG@5 / nDCG@10**: File-level normalized discounted cumulative gain using deduplicated binary relevance per expected file.
- **Insufficient-Evidence Accuracy**: Fraction of out-of-scope negative queries correctly flagged `insufficientEvidence = true`.
- **Context Tokens**: Estimated character-based tokens (`ceil(chars / 4)` by default, or pluggable `TokenEstimator`); these are budget estimates rather than model-specific BPE token counts.

Run `npm test` to view the latest synthetic regression and real-repo per-category metrics. Lexical/structural retrieval performs strongly on exact symbols, paths, and static cross-file dependencies, while natural-language and conceptual phrasing without shared tokens has lower recall prior to Phase 05 LLM query/explanation integration.

---

## Current Limitations

- **SQLite Journal Mode (`DELETE`)**: `node-sqlite3-wasm` uses a Node file-descriptor VFS without `-shm` shared-memory `mmap` support, so `PRAGMA journal_mode = WAL` falls back to `delete` journal mode. Multi-connection safety relies on `busy_timeout`, draining prepared statement reads cleanly, and serialized write transactions.
- **Ripgrep Cross-Platform Packaging**: `@vscode/ripgrep` installs only the host platform's optional binary by default. `esbuild.config.mjs` bundles all present `@vscode/ripgrep-*` binaries into `dist/bin/<platform>-<arch>/rg(.exe)` plus the target binary into `dist/bin/rg(.exe)` stamped with `.target` (`--target=<platform>-<arch>`). Cross-OS VSIX distribution requires building per target platform (`vsce package --target ...`) or staging target optional packages; missing binaries are surfaced explicitly as retrieval diagnostics while SQLite search continues operating.
- **Cross-File Semantic Scope**: Cross-file resolution is syntax-driven (static imports, re-exports, inheritance, and direct/namespace/class-static calls). Dynamic runtime dispatch, CommonJS `require(...)`, instance property type inference, and full compiler type-checking are not inferred as confirmed edges (`unresolved` or `ambiguous` is recorded instead); deeper semantic resolution belongs to future VS Code LSP integration.
- **Retrieval Semantics**: Phase 04 is deterministic lexical + structural retrieval (no vector embeddings, semantic rerankers, or LLM calls).
- **Bundle vs Live VS Code Desktop Verification**: Automated Vitest tests use a structured `vscode` mock (`tests/mocks/vscode.ts`) and `npm run verify:bundle` executes the compiled `dist/extension.js` bundle against a mocked VS Code API host; they verify bundling, WASM loading, CSP HTML generation, bridge validation, and SQLite restart persistence, but do not substitute for interactive UI/Activity Bar testing inside a live VS Code Electron Extension Development Host (`F5`).

---

## Roadmap

- **Phase 00 — Foundation & Project Initialization** (Completed)
- **Phase 01 — Workspace Scanner** (Completed)
- **Phase 02 — Tree-sitter Code Intelligence** (Completed)
- **Phase 03 — SQLite Persistent Indexing & Cross-File Relationships** (Completed)
- **Phase 04 — Hybrid Retrieval & Basic RAG** (Completed)
- **Phase 05+ — Local LLM Reasoning, Agent Orchestration & Local Voice** (Planned: Ollama, Google ADK, local speech)
