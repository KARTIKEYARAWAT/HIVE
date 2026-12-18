# HIVE 3.0 — Project Status

## Current Phase
- **Phase 07 — Unified Conversation & Personality** (Implemented and verified with automated tests and packaged-bundle verification; live Electron Extension Development Host `F5` UI walkthrough remains manual and pending before production sign-off)

### Deferred Validation Record (Phase 06 Boundary)
- **Phase 06 automated validation:** PASS (`npm run lint`, `npm run typecheck`, `npm test`, `npm run build`, and `npm run verify:bundle`, verified across Windows, Ubuntu, and macOS CI).
- **Phase 06/07 manual F5 integration validation:** PENDING.
- **Reason:** Local `.vscode/launch.json` root cause diagnosed and fixed (paired `--extensionDevelopmentPath=${workspaceFolder}` with portable `.vscode/hive-dev-host.code-workspace` to avoid VS Code's duplicate single-folder stripping; verified via automated isolated `Code.exe` Electron launches), while the interactive Desktop VS Code GUI F5 walkthrough across Phases 05–07 remains manual.
- **Required follow-up:** Complete manual end-to-end Extension Development Host validation across Phases 05–07 before declaring HIVE production-ready.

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
- **Phase 06**: Google ADK & Agent Orchestration (`src/agent/`, `dist/adk-sidecar.mjs`, `src/contracts/messages.ts`, `src/config/settings.ts`, `src/core/messageRouter.ts`, `src/extension/commands.ts`, `src/webview/components/AgentCard.tsx`):
  - **Part A Feasibility**: Pinned `@google/adk@2.6.0` + `zod@4.6.7`. Proved CJS Extension Host bundling fails on 15+ dynamic optional `require(...)` calls (and would inflate `dist/extension.js` and risk `node-sqlite3-wasm` ESM incompatibilities), whereas isolating ADK into a minified Node ESM sidecar (`dist/adk-sidecar.mjs`, `4.1 MB`, launched via `ELECTRON_RUN_AS_NODE=1` / `process.execPath`) cleanly separates runtime dependencies, enables hard process cancellation, and keeps all workspace/SQLite/navigation permissions in the Extension Host.
  - **Model & Runtime Adapters (`src/agent/modelProviders.ts`, `src/agent/runtimeAdapters.ts`)**: `OllamaModelProvider` (streaming NDJSON + native `tool_calls` + text-JSON / multi-object NDJSON fallback + schema-wrapper unwrapping + malformed JSON/chunk isolation + loopback-by-default endpoint validation unless `allowRemoteEndpoint: true`) and `MockModelProvider`, powering `AdkSidecarRuntimeAdapter` (isolated ESM child process with `ELECTRON_RUN_AS_NODE` only under Electron, `EPIPE`/stream error handling, 512 KB line cap, listener cleanup, `SIGTERM->SIGKILL` cancellation escalation) alongside `DirectModelRuntimeAdapter`.
  - **9 Narrow Typed HIVE Tools (`src/agent/hiveTools.ts`, `src/agent/toolPermissions.ts`)**: `.strict()` Zod-validated `searchWorkspace`, `searchSymbol`, `retrieveSnippet`, `getFileContents`, `getSelectedCode`, `findUsages`, `retrieveImports`, `openSourceLocation` (explicitly permission-gated), and `retrievePreviousInvestigation` (honestly reports `{ available: false }` until Phase 08+ wires cross-session trace recall to persisted memory), enforcing workspace root containment, canonical `realpath` symlink checks, `O_NOFOLLOW` file-descriptor verification, sensitive/excluded/oversized (`maxFileSizeKb`)/binary rejection, and central per-run `maxToolCalls` limits.
  - **Coordinator & Routing Split (`src/agent/investigationCoordinator.ts`, `src/agent/graphWorkflows.ts`)**: Deterministic `search` (0 LLM calls via `HybridRetriever`), single-call grounded `explain` (1 model call), and multi-step `investigate` ADK/Direct trace workflows with monotonic stale-run guards, `AbortSignal` cancellation, and `AgentCard` / `hive.investigate` UI recovery on `error:protocol`.
- **Phase 07**: Unified Conversation & Personality (`src/conversation/`, `src/storage/conversationStore.ts`, `src/storage/migrations.ts` schema v4, `src/contracts/messages.ts`, `src/config/settings.ts`, `src/core/messageRouter.ts`, `src/extension/commands.ts`, `src/webview/components/ConversationCard.tsx`):
  - **Unified Conversation Store & Schema v4 (`SqliteConversationStore`, `InMemoryConversationStore`)**: Persistent SQLite tables (`conversations`, `conversation_messages`) storing session IDs, active workspace metadata, active editor context, pinned source files, investigation status/summary, personality config, rolling humour window, and unified `modality: "text" | "voice"` messages in one shared store.
  - **Context-Aware `ConversationManager` (`src/conversation/conversationManager.ts`)**: Reuses Phase 06 `InvestigationCoordinator` (no duplicated agent/retrieval pipelines), enriches deictic follow-ups (`this`/`that`/`it`/`there`) using active file, cursor line, innermost indexed AST symbol, selected code, pinned files, and recent turns, supports session creation/switching/cancellation, and surfaces actionable provider errors while preserving conversation history. Includes atomic latest-store read-merge persistence (`persistMessageUpdateFromRun`), abort-checked completion handling, and `runSequence` invalidation across session creation/switching so outdated/cancelled/late-failing turns cannot overwrite newer messages, active session selection, or concurrent personality updates.
  - **5 Personality Modes & Dynamic Humour (`src/conversation/personalityEngine.ts`)**: Implements `best_friend`, `roast`, `professional`, `senior_developer`, and `teaching` with `off`/`low`/`medium`/`high` humour levels (`hive.companion.personalityMode`, `hive.companion.humourLevel`, `hive.newConversation`, `hive.switchPersonality`). Technical accuracy always comes first in the same single model call; humour automatically suppresses for security inquiries, critical debugging/outages, user frustration, sensitive topics, `off`, and `professional` mode, while similarity checks against a rolling 15-item history allow at most 1 regeneration attempt.

## Existing Architecture
```text
src/
├── contracts/          # Typed Webview <-> Extension messages (retrieval:*, navigation:*, agent:*, conversation:*)
├── config/             # Pure settings schema, defaults & normalization (incl. llm/agent & personality settings)
├── logging/            # Structured logger, error types & sink abstraction
├── core/               # Pure domain services (HiveService, MessageRouter)
├── workspace/          # Workspace discovery, path normalization, filtering, watching, scheduling
├── parser/             # WASM Tree-sitter runtime, language adapters, incremental parsing
├── storage/            # SQLite connection, v1->v4 migrations, repository, ConversationStore, indexer, CrossFileResolver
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
├── agent/              # Controlled ADK & direct model orchestration (zero vscode/DOM imports)
│   ├── adkSidecarEntry.ts         # Isolated @google/adk@2.6.0 ESM sidecar -> dist/adk-sidecar.mjs
│   ├── graphWorkflows.ts          # Workflow definitions & deterministic vs 1-call vs agent routing
│   ├── hiveTools.ts               # 9 narrow Zod-validated HIVE tools & audit log
│   ├── investigationCoordinator.ts# Orchestrator, execution state, streaming & AbortSignal cancellation
│   ├── modelProviders.ts          # Ollama & Mock providers with text-JSON/NDJSON tool fallback
│   ├── runtimeAdapters.ts         # AdkSidecarRuntimeAdapter & DirectModelRuntimeAdapter
│   ├── toolPermissions.ts         # Path containment, sensitive/excluded & symlink boundary guards
│   └── types.ts
├── conversation/       # Unified multi-turn ConversationManager & PersonalityEngine (zero vscode/DOM imports)
│   ├── conversationManager.ts     # Session state, follow-up enrichment, streaming/cancel, <=1 repetition retry
│   └── personalityEngine.ts       # 5 personality modes, humour suppression guards & rolling similarity checks
├── extension/          # VS Code API adapters & source navigation
│   ├── commands.ts                # 11 VS Code commands (incl. hive.newConversation, hive.switchPersonality)
│   ├── hiveViewProvider.ts
│   ├── navigationService.ts   # Validated workspace-contained navigation, rootId matching, symlink/sensitive checks, symbol revalidation, stale clamping
│   ├── outputChannelSink.ts
│   ├── vscodeSettings.ts
│   └── vscodeWorkspaceWatcher.ts
├── extension.ts        # Thin VS Code activation/deactivation entry point
└── webview/            # React 19 + Tailwind CSS sidebar UI (SearchCard, ConversationCard, AgentCard, etc.)
```

## Phase 06 Evaluation (Flagship Trace: React CheckoutButton -> API -> Controller -> Service -> Repository)
- **Scripted Multi-Layer Trace (`tests/agent/flagshipWorkflowAndBenchmark.test.ts`)**:
  - `DirectModelRuntimeAdapter`: `status=completed`, `454ms`, `5/5` tools executed, `0` failed tools.
  - `AdkSidecarRuntimeAdapter` (`dist/adk-sidecar.mjs`, `Workflow` + `LlmAgent`): `status=completed`, `509ms`, `5/5` tools executed, `0` failed tools, parent RSS delta `+1 MB`.
- **Live Local Ollama (`qwen2.5-coder:3b`, 6-file full-stack checkout workspace)**:
  - `Direct Ollama`: `status=completed`, `5227ms`, `4` tool calls, `7` deduplicated evidence items, `380`-char grounded answer.
  - `ADK Sidecar + Ollama`: `status=completed`, `2128ms`, `3` tool calls, `5` deduplicated evidence items, `239`-char grounded answer.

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

### 4. HIVE Own-Source Benchmark (`tests/retrieval/realRepoEvaluation.test.ts`, `src/`, 70 files, 26 queries)
Measured after Phase 07 (`OracleMaxP@5 = 0.355`, `r24` negative query adjusted away from now-implemented `voice` modality keyword to `audio`):
- **Strict Precision@5** (`/ 5`): `0.318` (**Returned Precision@5**: `0.448`)
- **Recall@5 / Recall@10**: `0.932` / `0.943`
- **MRR / nDCG@5 / nDCG@10**: `0.920` / `0.886` / `0.892`
- **Duplicates / Negative Insufficient**: `0` / `4/4`

## Important Files
- `src/conversation/`: `conversationManager.ts`, `personalityEngine.ts`.
- `src/storage/`: `conversationStore.ts`, `migrations.ts` (v4), `hiveIndexRepository.ts`, `persistentIndexer.ts`, `crossFileResolver.ts`, `sqliteDatabase.ts`.
- `src/agent/`: `adkSidecarEntry.ts`, `graphWorkflows.ts`, `hiveTools.ts`, `investigationCoordinator.ts`, `modelProviders.ts`, `runtimeAdapters.ts`, `toolPermissions.ts`, `types.ts`.
- `src/retrieval/`: Query normalization + `stemQueryToken`, classification, Ripgrep search, SQLite/FTS5/relationship retrieval, ranking/deduplication (with fusion cap & `file_path` noise pruning), context assembly (`TokenEstimator` support), and formatting.
- `tests/conversation/`: `personalityEngine.test.ts`, `conversationManagerAndPersistence.test.ts`.
- `tests/agent/`: `ensureSidecar.ts`, `toolPermissionsAndTools.test.ts`, `modelProvidersAndCoordinator.test.ts`, `flagshipWorkflowAndBenchmark.test.ts`, `sidecarLifecycleAndSecurity.test.ts`.
- `tests/retrieval/`: `hybridRetriever.test.ts`, `ripgrepReliability.test.ts`, `rankingAndContext.test.ts`, `evalMetrics.ts`, `evalDataset.ts`, `evaluation.test.ts`, `realRepoEvaluation.test.ts`, `independentBenchmark.test.ts`, and `externalRepoBenchmark.test.ts`.
- `tests/fixtures/`: Controlled multi-project fixtures (`independent-benchmark/`) and pinned external OSS slices (`external-repos/` with `PROVENANCE.json` and `queries.json`).
- `.github/workflows/ci.yml`: CI matrix covering `ubuntu-latest`, `windows-latest`, and `macos-latest`.
- `esbuild.config.mjs` & `.vscodeignore`: Stages host Ripgrep, WASM bundles, `dist/extension.js`, `dist/webview.js`, `dist/webview.css`, and `dist/adk-sidecar.mjs` while excluding `src/`, `tests/`, `scripts/`, `node_modules/`, and lockfiles from VSIX packaging.
- `scripts/verify-packaged-bundle.mjs`: Verifies compiled `dist/extension.js`, `dist/adk-sidecar.mjs`, platform assets, `.target`, POSIX executable bits, 11 command registrations, Webview HTML/CSP, bridge validation/search/navigation/agent/conversation round-trips, `hive.searchCode`, and persisted SQLite restart.

## Commands to Build and Test
- `npm ci`: Clean install of dependencies.
- `npm run lint`: Run ESLint across the repository.
- `npm run typecheck`: Run strict TypeScript type-checking (`tsc --noEmit`).
- `npm test`: Run Vitest suite (`31` test files, `121` tests).
- `npm run build`: Build production extension bundle (`780.8 KB`), Webview bundle (`249.2 KB`), ADK sidecar (`4.1 MB`), Tailwind CSS, and copy WASM + Ripgrep binaries into `dist/`.
- `npm run verify:bundle`: Verify compiled `dist/extension.js`, `dist/adk-sidecar.mjs`, WASM assets, `rg` binary, 11 commands, search, navigation, agent & conversation round-trips, and SQLite persistence.

## Known Issues & Limitations
- Retrieval uses deterministic lexical/structural signals without vector embeddings or neural reranking (`HIVE natural_language` `MRR = 0.938`).
- `@vscode/ripgrep` optionalDependencies install only the host OS/CPU binary; Windows ARM64 and Linux ARM64 remain unverified.
- `node-sqlite3-wasm` operates in `delete` journal mode rather than `WAL` because its Node VFS lacks `-shm` mmap support.
- `retrievePreviousInvestigation` still returns `{ available: false }` until Phase 08+ cross-session investigation recall connects structured trace lookup to the shared SQLite persistence layer.
- Live Electron Desktop VS Code (`F5`) UI walkthrough for Search/Navigation/AgentCard/ConversationCard remains manual and pending before production sign-off.
- Local Ollama accuracy depends on the active local model tag (`qwen2.5-coder:3b` sometimes outputs schema-wrapped or NDJSON tool calls, mitigated by `tryExtractTextToolCalls` and budget termination).

## Next Phase
- **Phase 08+ — Local Voice Companion & Investigation Memory Recall**: Local speech-to-text / voice synthesis wired into `ConversationManager` (`modality: "voice"`) and structured cross-session recall for `retrievePreviousInvestigation`.

## Outstanding Decisions
1. **Default Ollama model recommendations — Implemented (Phase 06)**:
   - Settled on `qwen2.5-coder:3b` at loopback `http://127.0.0.1:11434` (`DEFAULT_LLM_SETTINGS` in `src/config/settings.ts` and `package.json` `hive.llm.*` / `hive.agent.*`), restricted to loopback unless `application`-scoped `hive.llm.allowRemoteEndpoint` is `true`, with `tryExtractTextToolCalls` and budget termination mitigating small-model JSON quirks.
2. **Streaming bridge protocol — Implemented (Phase 06–07)**:
   - Settled on validated `PROTOCOL_VERSION = 1` Webview messages (`agent:investigate`, `agent:cancel`, `agent:state`, and `conversation:send`, `conversation:cancel`, `conversation:newSession`, `conversation:switchSession`, `conversation:setPersonality`, `conversation:state` in `src/contracts/messages.ts` / `src/core/messageRouter.ts`) backed by NDJSON stdio sidecar IPC (`dist/adk-sidecar.mjs`).
3. **Unified text/voice conversation storage — Implemented (Phase 07)**:
   - Settled on SQLite v4 tables (`conversations` + `conversation_messages` storing `modality: "text" | "voice"` in `src/storage/conversationStore.ts`) shared by `ConversationManager`.
4. **Optional per-model context token budgets — Deliberately deferred (Open for Phase 08+)**:
   - Not exposed in user settings yet (`src/config/settings.ts` / `package.json`); Phases 06–07 use fixed bounded defaults (`maxTokens: 1600` in `hiveTools.ts` `searchWorkspace`, `maxTokens: 2200` in `investigationCoordinator.ts` `explain` mode, `maxFileLinesPerRead: 120` in `toolPermissions.ts`, and `num_ctx: 8192` in `modelProviders.ts` / `adkSidecarEntry.ts`).
5. **Phase 08+ Local Voice Architecture — Undecided / Open**:
   - Cross-platform local speech-to-text / voice synthesis runtime compatible with VS Code extension packaging, and structured trace recall indexing for `retrievePreviousInvestigation`.
