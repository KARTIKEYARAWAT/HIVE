# HIVE 3.0 — Project Status

## Current Phase
- **Phase 04 — Hybrid Retrieval and Basic RAG** (Completed and verified)

## Completed Work
- **Phase 00**: Extension host foundation, React 19 + Tailwind CSS Webview, typed message bridge, structured logging, settings normalization, ESLint, Vitest, and GitHub Actions CI.
- **Phase 01**: Workspace discovery (`O(1)` directory queue, single-root & multi-root, Windows drive-letter path normalization), language detection, sensitive/binary/oversized filtering, incremental stat reuse, cancellation/progress, debounced watchers, and `ScanScheduler`.
- **Phase 02**: Tree-sitter WASM syntax parsing (`web-tree-sitter@0.25.10` + `@vscode/tree-sitter-wasm@0.3.1`, CommonJS bundling via `tree-sitter.cjs` alias) with JS/JSX/TS/TSX, Java, and Python adapters, error recovery, incremental `tree.edit` parsing, bounded LRU tree cache, and structured extraction of imports, exports, heritage, and references.
- **Phase 03**: Persistent incremental SQLite + FTS5 index (`node-sqlite3-wasm@0.8.61`, schema v3 with `ON DELETE SET NULL` relationship target preservation), lock-safe `queryOne` draining, verified backups, corruption recovery, write serialization, shutdown drain, and conservative `CrossFileResolver`.
- **Phase 04**: Hybrid retrieval and token-aware RAG context assembly in `src/retrieval/`:
  - Query normalization (`src/retrieval/queryNormalizer.ts`) with camelCase/snake_case splitting, path hints, quoted literals, and stop-word filtering.
  - Deterministic query classification (`src/retrieval/queryClassifier.ts`) across `symbol`, `file_path`, `dependency`, `class_function`, `text`, and `hybrid` intents without LLM calls.
  - Multi-channel candidate retrieval combining Ripgrep (`src/retrieval/ripgrepSearcher.ts` with platform-aware `dist/bin/<platform>-<arch>/rg(.exe)` resolution, bounded root concurrency, `AbortSignal`/`CancellationToken` process termination, stdout caps, stderr/exit diagnostics, and sensitive-file globs), SQLite FTS5 (`symbols_fts`), Tree-sitter symbol index, file-path matching, and cross-file relationships (`src/retrieval/sqliteCandidateRetriever.ts` keeping `unresolved` below confirmed confidence).
  - Intent-weighted scoring, low multi-term coverage penalties, doc/test file weighting, distinct-symbol preservation, and cross-case identifier normalization (`src/retrieval/rankingAndDeduplication.ts`).
  - Token-aware context assembly (`src/retrieval/contextAssembler.ts`) with pluggable `TokenEstimator`, match-preserving truncation, per-file diversity caps, window-subsumption deduplication, sensitive-path re-checks, stale-file skipping, and insufficient-evidence detection.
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
├── storage/            # SQLite connection, v1->v3 migrations, repository, incremental indexer, CrossFileResolver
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

## Retrieval Evaluation Results (Phase 04 Final Audit)

### 1. Synthetic Regression Dataset (`tests/retrieval/evaluation.test.ts`, 50 queries)
46 positive queries across `symbol`, `class_function`, `file_path`, `dependency`, `text`, `hybrid`, `ambiguous`, and `partial` categories + 4 `negative` queries on the 11-file multi-language synthetic corpus:
- **Strict Precision@5** (`/ 5`): `0.235`
- **Recall@5 / Recall@10**: `0.982` / `0.982`
- **Mean Reciprocal Rank (MRR)**: `1.000`
- **nDCG@5 / nDCG@10**: `0.985` / `0.985`
- **Mean Context Size**: `132.9` estimated tokens (`0` duplicate windows)
- **Negative Insufficient Evidence**: `4/4`

### 2. HIVE Real-Repository Evaluation (`tests/retrieval/realRepoEvaluation.test.ts`, HIVE `src/`, 56 files, 26 queries)
Comparison after Phase B ranking, morphological stemming, dependency coverage, and diversity improvements:
- **Strict Precision@5** (`/ 5`): `0.255` -> `0.291`
- **Recall@5 / Recall@10**: `0.780 / 0.830` -> `0.864 / 0.920`
- **Mean Reciprocal Rank (MRR)**: `0.865` -> `0.852` (natural-language MRR: `0.692` -> `0.781`; natural-language R@10: `0.625` -> `0.938`)
- **nDCG@5 / nDCG@10**: `0.769 / 0.792` -> `0.815 / 0.840`
- **Negative Insufficient Evidence**: `4/4` (`0` duplicate windows)

### 3. Independent Repository Benchmark (`tests/retrieval/independentBenchmark.test.ts`, `independent-bench-v1.0.0`, 30 queries)
Pinned external fixtures (`ts-react-taskflow`: 12 files, 15 queries; `java-spring-inventory`: 9 files, 15 queries) covering all 9 query categories (`symbol`, `file_path`, `class_function`, `dependency`, `natural_language`, `architectural`, `ambiguous`, `partial`, `negative`):
- **Combined Strict Precision@5**: `0.296` (`ts-react`: `0.300`, `java-spring`: `0.292`)
- **Combined Recall@5 / Recall@10**: `0.944` / `0.944` (`ts-react`: `0.940`, `java-spring`: `0.949`)
- **Combined MRR**: `1.000`
- **Combined nDCG@5 / nDCG@10**: `0.940` / `0.940`
- **Architectural Multi-Layer (`n=4`)**: `R@5 = 0.833`, `nDCG@5 = 0.806`, `MRR = 1.000`
- **Negative Insufficient Evidence**: `3/3` (`0` duplicate windows)

## Important Files
- `src/retrieval/`: Query normalization + `stemQueryToken`, classification, Ripgrep search, SQLite/FTS5/relationship retrieval, ranking/deduplication, context assembly (`TokenEstimator` support), and formatting.
- `tests/retrieval/`: `hybridRetriever.test.ts`, `ripgrepReliability.test.ts`, `rankingAndContext.test.ts`, `evalMetrics.ts`, `evalDataset.ts`, `evaluation.test.ts`, `realRepoEvaluation.test.ts`, and `independentBenchmark.test.ts` + `tests/fixtures/independent-benchmark/benchmark-v1.json`.
- `.github/workflows/ci.yml`: CI matrix covering `ubuntu-latest`, `windows-latest`, and `macos-latest` (`darwin-arm64`).
- `esbuild.config.mjs`: Stages `dist/bin/<platform>-<arch>/rg(.exe)` and target `dist/bin/rg(.exe)` (`.target`), `dist/wasm/`, and `dist/node-sqlite3-wasm.wasm`.
- `scripts/verify-packaged-bundle.mjs`: Verifies compiled `dist/extension.js`, platform assets, POSIX executable bits, Webview HTML/CSP, `retrieval:search` bridge round-trips, `hive.searchCode`, and persisted SQLite restart.

## Commands to Build and Test
- `npm ci`: Clean install of dependencies.
- `npm run lint`: Run ESLint across the repository.
- `npm run typecheck`: Run strict TypeScript type-checking (`tsc --noEmit`).
- `npm test`: Run Vitest suite (`23` test files, `75` tests).
- `npm run build`: Build production extension bundle, Webview bundle, Tailwind CSS, and copy WASM + Ripgrep binaries into `dist/`.
- `npm run verify:bundle`: Verify compiled `dist/extension.js`, WASM assets, `rg` binary, search round-trips, and SQLite persistence.

## Known Issues & Limitations
- Retrieval uses deterministic lexical/structural signals (Ripgrep, SQLite FTS5, Tree-sitter symbols, static relationships) without vector embeddings or semantic re-ranking; queries whose core technical concepts do not share lexical stems show lower recall (`partial` queries when half the query names absent tech).
- `@vscode/ripgrep` npm optionalDependencies install only the host platform binary unless built per target platform (`--target=<platform>-<arch>` or CI platform matrix across Ubuntu, Windows, and macOS).
- `node-sqlite3-wasm` operates in `delete` journal mode rather than `WAL` because its Node VFS lacks `-shm` mmap support.
- `verify-packaged-bundle.mjs` and Vitest exercise a mocked `vscode` API host; interactive Electron sidebar rendering and manual UI testing in a live VS Code Extension Development Host (`F5`) remain a manual checklist step (`README.md`).
- Local LLM inference (Ollama), agent orchestration (Google ADK), and local voice remain deferred to Phase 05+.

## Next Phase
- **Phase 05**: Local LLM inference & grounded explanation (Ollama integration consuming `HybridRetriever` context — scope to be defined at Phase 05 kickoff).

## Outstanding Decisions
- Confirm default local Ollama model recommendations and streaming bridge protocol for Phase 05.
- Confirm whether Phase 05 should support optional user-configurable context token budgets per model window.
