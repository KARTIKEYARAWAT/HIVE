# HIVE 3.0 — Project Status

## Current Phase
- **Phase 05 — VS Code Source Navigation** (Implemented & automated checks verified; live Electron Extension Development Host `F5` checklist remains manual before release sign-off)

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
- **Phase 05**: VS Code Source Navigation milestone (`src/extension/navigationService.ts`, `src/contracts/messages.ts`, `src/core/messageRouter.ts`, `src/extension/commands.ts`, `src/webview/components/SearchCard.tsx`):
  - Typed `navigation:open` / `navigation:result` bridge contracts carrying opaque `rootId` identifiers alongside readable `rootName` labels, rejecting traversal (`..`), absolute/scheme paths, sensitive files, intra-workspace sensitive symlinks, and external symlink escapes.
  - Exact line and column navigation to files, functions, classes, and nested symbols with `TextEditorRevealType.InCenter` centering, range selection highlighting, `rootId`-pinned disambiguation across duplicate-named multi-root folders, `stale_adjusted` clamping, `missing_file` errors, and QuickPick / Webview candidate choosers.
  - Pre-navigation revalidation against live workspace files and `HiveIndexRepository` (`findSymbolsByName`) to handle moved symbol ranges, clamp stale line/column positions (`stale_adjusted`), surface clear errors for deleted/missing files (`missing_file`), and disambiguate multi-root or multi-match symbols (`ambiguous` + QuickPick / Webview candidate chooser).
  - Enhanced `SearchCard` result items displaying symbol/result title, file path, line/column range, code snippet preview, and relevance explanation with click-to-open navigation, plus `hive.navigateToSymbol` and `hive.searchCode` QuickPick editor jumping.

## Existing Architecture
```text
src/
├── contracts/          # Typed Webview <-> Extension messages (incl. retrieval:* / navigation:*)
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
├── extension/          # VS Code API adapters & source navigation
│   ├── commands.ts
│   ├── hiveViewProvider.ts
│   ├── navigationService.ts   # Validated workspace-contained navigation, rootId matching, symlink/sensitive checks, symbol revalidation, stale clamping
│   ├── outputChannelSink.ts
│   ├── vscodeSettings.ts
│   └── vscodeWorkspaceWatcher.ts
├── extension.ts        # Thin VS Code activation/deactivation entry point
└── webview/            # React 19 + Tailwind CSS sidebar UI (incl. clickable SearchCard)
```

## Retrieval Evaluation Results (Phase 04 Improvements & Quality Gate)

*(Note: Baseline CI run `48599377649` reported HIVE-source `StrictP@5=0.291, Recall@5=0.860, Recall@10=0.920, MRR=0.852`; Ripgrep now runs with `--sort=path`, per-file matched-term body aggregation, expanded stopwords/concept hints, test-file & tail-noise suppression, deterministic code-unit sorting across workspace/SQLite/ranker, and Pass-1 unique-file diversity in `assembleContext`. The 4 evaluation suites are reported strictly separately.)*

### 1. Synthetic Regression Benchmark (`tests/retrieval/evaluation.test.ts`, 50 queries)
46 positive + 4 negative queries on the 11-file multi-language synthetic corpus (`OracleMaxP@5 = 0.243`):
- **Strict Precision@5** (`/ 5`): `0.239` (**Returned Precision@5**: `0.870`)
- **Recall@5 / Recall@10**: `0.989` / `0.989`
- **MRR / nDCG@5 / nDCG@10**: `1.000` / `0.992` / `0.992`
- **Duplicates / Negative Insufficient**: `0` / `4/4`

### 2. Controlled Multi-Project Fixture Benchmark (`tests/fixtures/independent-benchmark/benchmark-v1.json`, `independent-bench-v1.0.0`, 30 queries)
Hand-authored standalone multi-file fixtures (`ts-react-taskflow`: 12 files, 15 queries; `java-spring-inventory`: 9 files, 15 queries; `OracleMaxP@5 = 0.326`):
- **Combined Strict Precision@5** (`/ 5`): `0.296` (**Returned Precision@5**: `0.613`)
- **Combined Recall@5 / Recall@10**: `0.944` / `0.944` (`ts-react`: `0.940`, `java-spring`: `0.949`)
- **Combined MRR / nDCG@5 / nDCG@10**: `0.981` / `0.944` / `0.944`
- **Duplicates / Negative Insufficient**: `0` / `3/3`

### 3. Real External Repository Benchmark (`tests/retrieval/externalRepoBenchmark.test.ts`, `ext-oss-v1.0.0`, 33 queries)
Pinned unmodified upstream OSS slices executed 100% offline (`pmndrs/zustand`@`e76346b3` [MIT, 32 files, 15 queries] + `spring-projects/spring-petclinic`@`1a87d298` [Apache-2.0, 50 files, 18 queries]; `OracleMaxP@5 = 0.311`):
- **Combined Strict Precision@5** (`/ 5`): `0.311` (**Returned Precision@5**: `0.494`, up from `0.259` / `0.462`)
- **Combined Recall@5 / Recall@10**: `1.000` / `1.000` (`zustand`: `1.000`/`1.000`, `spring-petclinic`: `1.000`/`1.000`, up from `0.827`/`0.870`)
- **Combined MRR / nDCG@5 / nDCG@10**: `1.000` / `0.988` / `0.988` (`natural_language` `R@5=1.000`, `MRR=1.000`; `architectural` `R@5=1.000`, `MRR=1.000`)
- **Duplicates / Negative Insufficient**: `0` / `6/6`

### 4. HIVE Own-Source Benchmark (`tests/retrieval/realRepoEvaluation.test.ts`, `src/`, 57 files, 26 queries)
Measured after Phase 05 additions (`OracleMaxP@5 = 0.355`):
- **Strict Precision@5** (`/ 5`): `0.318` (**Returned Precision@5**: `0.448`, up from `0.291` Strict P@5; `RetP@5` decreased from `0.544` under comparable conditions because Pass-1 unique-file diversity spreads top-5 across distinct files on single-file queries while `bodyMatchedTerms` boosts bystander Ripgrep matches, increasing the unique-returned denominator toward `5`)
- **Recall@5 / Recall@10**: `0.932` / `0.966` (up from CI baseline `0.860`/`0.920`)
- **MRR / nDCG@5 / nDCG@10**: `0.955` / `0.905` / `0.919` (natural-language `R@5`: `0.938`, `MRR`: `0.938`, `nDCG@5`: `0.861`; dependency `R@5`: `1.000`, `MRR`: `1.000`)
- **Duplicates / Negative Insufficient**: `0` / `4/4`

## Important Files
- `src/retrieval/`: Query normalization + `stemQueryToken`, classification, Ripgrep search, SQLite/FTS5/relationship retrieval, ranking/deduplication (with fusion cap & `file_path` noise pruning), context assembly (`TokenEstimator` support), and formatting.
- `tests/retrieval/`: `hybridRetriever.test.ts`, `ripgrepReliability.test.ts`, `rankingAndContext.test.ts`, `evalMetrics.ts`, `evalDataset.ts`, `evaluation.test.ts`, `realRepoEvaluation.test.ts`, `independentBenchmark.test.ts`, and `externalRepoBenchmark.test.ts`.
- `tests/fixtures/`: Controlled multi-project fixtures (`independent-benchmark/`) and pinned external OSS slices (`external-repos/` with `PROVENANCE.json` and `queries.json`).
- `.github/workflows/ci.yml`: CI matrix covering `ubuntu-latest`, `windows-latest`, and `macos-latest`.
- `esbuild.config.mjs` & `.vscodeignore`: Stages host Ripgrep + WASM bundles in `dist/` while excluding `src/`, `tests/`, `scripts/`, `node_modules/`, and lockfiles from VSIX packaging.
- `scripts/verify-packaged-bundle.mjs`: Verifies compiled `dist/extension.js`, platform assets, `.target`, POSIX executable bits, 8 command registrations, Webview HTML/CSP, bridge validation/search/navigation round-trips, `hive.searchCode`, and persisted SQLite restart.

## Commands to Build and Test
- `npm ci`: Clean install of dependencies.
- `npm run lint`: Run ESLint across the repository.
- `npm run typecheck`: Run strict TypeScript type-checking (`tsc --noEmit`).
- `npm test`: Run Vitest suite (`25` test files, `87` tests).
- `npm run build`: Build production extension bundle, Webview bundle, Tailwind CSS, and copy WASM + Ripgrep binaries into `dist/`.
- `npm run verify:bundle`: Verify compiled `dist/extension.js`, WASM assets, `rg` binary, 8 commands, search & navigation round-trips, and SQLite persistence.

## Phase 06 Prerequisite Readiness Audit (No Phase 06 Implemented)
- **Retrieval & Navigation Foundations**: `HybridRetriever.retrieve(...)` returns typed `RetrievalResult` with `query`, `evidence`, `insufficientEvidence`, `totalTokens`, `durationMs`, and `formattedContext`, while `NavigationService` and `RetrievalEvidenceItem` (`rootId`, `rootName`, `startColumn`, `endColumn`) allow a future generator to attach click-to-source citations cleanly.
- **Context Assembly**: `assembleContext(...)` enforces `maxTokens`, per-file diversity, subsumption deduplication, sensitive-file guards, and pluggable `TokenEstimator`.
- **Extension & Bridge**: `MessageRouter` supports action injection (`scanActions`, `retrievalActions`, `navigationActions`) over validated `PROTOCOL_VERSION = 1` unions; Webview stays sandboxed behind `default-src 'none'` + nonce CSP without Node/network access.
- **Configuration & Security**: `normalizeSettings` / `onDidChangeHiveSettings` handle validated settings; zero outbound network calls exist today. Remaining Phase 06 additions (intentionally out of scope now): `hive.llm.*` settings, streaming/abort bridge messages, system/history prompt token reservation, and Webview transport-error vs. transient-inference-error state separation.

## Known Issues & Limitations
- Retrieval uses deterministic lexical/structural signals (Ripgrep `--sort=path`, SQLite FTS5, Tree-sitter symbols, static relationships, and conservative domain concept hints) without vector embeddings or semantic re-ranking; abstract conceptual paraphrases without overlapping stems/hints can still miss or rank lower (`HIVE natural_language` `MRR = 0.938`).
- `@vscode/ripgrep` optionalDependencies install only the host OS/CPU binary; cross-target builds via `--target=<platform>-<arch>` fail fast unless target binaries are staged manually or built on native OS runners. Windows ARM64 and Linux ARM64 remain unverified.
- `node-sqlite3-wasm` operates in `delete` journal mode rather than `WAL` because its Node VFS lacks `-shm` mmap support.
- `verify-packaged-bundle.mjs` and Vitest exercise a mocked `vscode` API host; the interactive 20-point Desktop VS Code Extension Development Host (`F5`) checklist in `README.md` remains manual and pending before release sign-off.
- Local LLM inference and grounded explanation (Ollama) remain deferred to **Phase 06**; agent orchestration (Google ADK) and local voice remain deferred to **Phase 07+**.

## Next Phase
- **Phase 06**: Local LLM inference & grounded explanation (Ollama integration consuming retrieval context and verified source references — scope to be defined at Phase 06 kickoff; **Phase 07+** covers Agent Orchestration & Local Voice).

## Outstanding Decisions
- Confirm default local Ollama model recommendations and streaming bridge protocol for Phase 06.
- Confirm whether Phase 06 should support optional user-configurable context token budgets per model window.
