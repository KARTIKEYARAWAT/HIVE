# HIVE 3.0 — Project Status

## Current Phase
- **Phase 04 — Hybrid Retrieval and Basic RAG** (Completed and verified)

## Completed Work
- **Phase 00**: Extension host foundation, React 19 + Tailwind CSS Webview, typed message bridge, structured logging, settings normalization, ESLint, Vitest, and GitHub Actions CI.
- **Phase 01**: Workspace discovery (`O(1)` directory queue, single-root & multi-root, Windows drive-letter path normalization), language detection, sensitive/binary/oversized filtering, incremental stat reuse, cancellation/progress, debounced watchers, and `ScanScheduler`.
- **Phase 02**: Tree-sitter WASM syntax parsing (`web-tree-sitter@0.25.10` + `@vscode/tree-sitter-wasm@0.3.1`, CommonJS bundling via `tree-sitter.cjs` alias) with JS/JSX/TS/TSX, Java, and Python adapters, error recovery, incremental `tree.edit` parsing, bounded LRU tree cache, and structured extraction of imports, exports, heritage, and references.
- **Phase 03**: Persistent incremental SQLite + FTS5 index (`node-sqlite3-wasm@0.8.61`, schema v2), lock-safe `queryOne` draining, verified backups, corruption recovery, write serialization, shutdown drain, and conservative `CrossFileResolver`.
- **Phase 04**: Hybrid retrieval and token-aware RAG context assembly in `src/retrieval/`:
  - Query normalization (`src/retrieval/queryNormalizer.ts`) with camelCase/snake_case splitting, path hints, quoted literals, and stop-word filtering.
  - Deterministic query classification (`src/retrieval/queryClassifier.ts`) across `symbol`, `file_path`, `dependency`, `class_function`, `text`, and `hybrid` intents without LLM calls.
  - Multi-channel candidate retrieval combining Ripgrep (`src/retrieval/ripgrepSearcher.ts` using `@vscode/ripgrep@1.18.0` / `ripgrep 15.0.0`, excluding generated & sensitive files), SQLite FTS5 (`symbols_fts`), Tree-sitter symbol index, file-path matching, and cross-file relationships (`src/retrieval/sqliteCandidateRetriever.ts`).
  - Intent-weighted scoring, low-coverage penalties, and overlapping range/symbol deduplication (`src/retrieval/rankingAndDeduplication.ts`).
  - Token-aware context assembly (`src/retrieval/contextAssembler.ts`) with sensitive-path re-checks, stale-file skipping, configurable `maxResults`/`maxTokens`/`maxSnippetLines`, and insufficient-evidence detection.
  - Citation-preserving RAG formatter (`src/retrieval/evidenceFormatter.ts`), `hive.searchCode` VS Code command, `retrieval:search` / `retrieval:result` bridge messages, and Webview `SearchCard`.

## Existing Architecture
```text
src/
├── contracts/          # Typed Webview <-> Extension messages (incl. retrieval:search / retrieval:result)
├── config/             # Pure settings schema, defaults & normalization
├── logging/            # Structured logger, error types & sink abstraction
├── core/               # Pure domain services (HiveService, MessageRouter)
├── workspace/          # Workspace discovery, path normalization, filtering, watching, scheduling
├── parser/             # WASM Tree-sitter runtime, language adapters, incremental parsing
├── storage/            # SQLite connection, v1->v2 migrations, repository, incremental indexer, CrossFileResolver
├── retrieval/          # Hybrid retrieval pipeline (normalizer, classifier, ripgrep, sqlite, ranker, assembler, formatter)
│   ├── contextAssembler.ts
│   ├── evidenceFormatter.ts
│   ├── hybridRetriever.ts
│   ├── index.ts
│   ├── queryClassifier.ts
│   ├── queryNormalizer.ts
│   ├── rankingAndDeduplication.ts
│   ├── ripgrepSearcher.ts
│   ├── sqliteCandidateRetriever.ts
│   └── types.ts
├── extension/          # VS Code API adapters (commands, settings, OutputChannel, watcher, WebviewViewProvider)
├── extension.ts        # Thin VS Code activation/deactivation entry point
└── webview/            # React 19 + Tailwind CSS sidebar UI (incl. SearchCard)
```

## Baseline Evaluation Results (44-Question Dataset)
Measured via `tests/retrieval/evaluation.test.ts` across `44` queries (`40` positive across symbol, class/function, file-path, dependency, text, and hybrid categories + `4` negative/no-evidence queries):
- **Precision@5**: `0.708`
- **Recall@5**: `1.000`
- **Recall@10**: `1.000`
- **Mean Reciprocal Rank (MRR)**: `1.000`
- **Mean Search Latency**: `67.2ms` (`P95`: `89ms`)
- **Mean Context Size**: `139.9` estimated tokens
- **Duplicate Results**: `0`
- **Negative / Insufficient Evidence Detection**: `4/4`

## Important Files
- `src/retrieval/`: Separated query normalization, classification, Ripgrep search, SQLite/FTS5/relationship retrieval, ranking/deduplication, context assembly, and formatting.
- `tests/retrieval/hybridRetriever.test.ts`: Unit & integration tests for exact, partial, symbol, path, dependency, ambiguous, excluded, stale, no-result, deduplication, and token limits.
- `tests/retrieval/evalDataset.ts` & `tests/retrieval/evaluation.test.ts`: 44-question retrieval benchmark harness.
- `esbuild.config.mjs`: Copies `rg(.exe)` into `dist/bin/` alongside `dist/wasm/` and `dist/node-sqlite3-wasm.wasm`.

## Commands to Build and Test
- `npm install`: Install dependencies.
- `npm run lint`: Run ESLint across the repository.
- `npm run typecheck`: Run strict TypeScript type-checking (`tsc --noEmit`).
- `npm test`: Run Vitest suite (`19` test files, `56` tests).
- `npm run build`: Build production extension bundle, Webview bundle, Tailwind CSS, and copy WASM + Ripgrep binaries into `dist/`.
- `npm run verify:bundle`: Verify compiled `dist/extension.js`, WASM assets, `rg` binary, and SQLite persistence.

## Known Issues & Limitations
- Retrieval uses lexical/structural signals (Ripgrep, SQLite FTS5, Tree-sitter symbols, static relationships) without vector embeddings or semantic re-ranking; synonym-heavy conceptual queries with zero overlapping tokens or sub-tokens will report insufficient evidence.
- `node-sqlite3-wasm` operates in `delete` journal mode rather than `WAL` because its Node VFS lacks `-shm` mmap support.
- Local LLM inference (Ollama), agent orchestration (Google ADK), and local voice remain deferred to Phase 05+.

## Next Phase
- **Phase 05**: Local LLM inference & grounded explanation (Ollama integration consuming `HybridRetriever` context — scope to be defined at Phase 05 kickoff).

## Outstanding Decisions
- Confirm default local Ollama model recommendations and streaming bridge protocol for Phase 05.
- Confirm whether Phase 05 should support optional user-configurable context token budgets per model window.
