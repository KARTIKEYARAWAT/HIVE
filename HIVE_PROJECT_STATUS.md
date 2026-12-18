# HIVE 3.0 — Project Status

## Current Phase
- **Phase 10B — Evidence Reliability, Verifiable Answers & Code Presentation** (Implemented and verified with 54-case grounding benchmark, Webview UI/XSS/navigation tests, and packaged-bundle verification; live Electron Extension Development Host `F5` GUI & real-microphone audio walkthrough remains manual and pending before production sign-off)

### Deferred Validation Record (Phase 06 Boundary)
- **Phase 06–10B automated validation:** PASS (`npm run lint`, `npm run typecheck`, `npm test`, `npm run build`, and `npm run verify:bundle`).
- **Phase 06–10B manual F5 integration validation:** PENDING.
- **Reason:** Local `.vscode/launch.json` root cause diagnosed and fixed (paired `--extensionDevelopmentPath=${workspaceFolder}` with portable `.vscode/hive-dev-host.code-workspace` to avoid VS Code's duplicate single-folder stripping; verified via automated isolated `Code.exe` Electron launches), while the interactive Desktop VS Code GUI F5 walkthrough across Phases 05–10B remains manual.
- **Required follow-up:** Complete manual end-to-end Extension Development Host validation across Phases 05–10B before declaring HIVE production-ready.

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
  - **9 Narrow Typed HIVE Tools (`src/agent/hiveTools.ts`, `src/agent/toolPermissions.ts`)**: `.strict()` Zod-validated `searchWorkspace`, `searchSymbol`, `retrieveSnippet`, `getFileContents`, `getSelectedCode`, `findUsages`, `retrieveImports`, permission-gated `openSourceLocation`, and `retrievePreviousInvestigation` (connected in Phase 09 to `InvestigationMemoryManager.lookupForAgentTool` with live workspace/hash/index-version revalidation), enforcing workspace root containment, canonical `realpath` symlink checks, `O_NOFOLLOW` file-descriptor verification, sensitive/excluded/oversized (`maxFileSizeKb`)/binary rejection, and central per-run `maxToolCalls` limits.
  - **Coordinator & Routing Split (`src/agent/investigationCoordinator.ts`, `src/agent/graphWorkflows.ts`)**: Deterministic `search` (0 LLM calls via `HybridRetriever`), single-call grounded `explain` (1 model call), and multi-step `investigate` ADK/Direct trace workflows with monotonic stale-run guards, `AbortSignal` cancellation, and `AgentCard` / `hive.investigate` UI recovery on `error:protocol`.
- **Phase 07**: Unified Conversation & Personality (`src/conversation/`, `src/storage/conversationStore.ts`, `src/storage/migrations.ts` schema v4, `src/contracts/messages.ts`, `src/config/settings.ts`, `src/core/messageRouter.ts`, `src/extension/commands.ts`, `src/webview/components/ConversationCard.tsx`):
  - **Unified Conversation Store & Schema v4 (`SqliteConversationStore`, `InMemoryConversationStore`)**: Persistent SQLite tables (`conversations`, `conversation_messages`) storing session IDs, active workspace metadata, active editor context, pinned source files, investigation status/summary, personality config, rolling humour window, and unified `modality: "text" | "voice"` messages in one shared store.
  - **Context-Aware `ConversationManager` (`src/conversation/conversationManager.ts`)**: Reuses Phase 06 `InvestigationCoordinator` (no duplicated agent/retrieval pipelines), enriches deictic follow-ups (`this`/`that`/`it`/`there`) using active file, cursor line, innermost indexed AST symbol, selected code, pinned files, and recent turns, supports session creation/switching/cancellation, and surfaces actionable provider errors while preserving conversation history. Includes atomic latest-store read-merge persistence (`persistMessageUpdateFromRun`), abort-checked completion handling, and `runSequence` invalidation across session creation/switching so outdated/cancelled/late-failing turns cannot overwrite newer messages, active session selection, or concurrent personality updates.
  - **5 Personality Modes & Dynamic Humour (`src/conversation/personalityEngine.ts`)**: Implements `best_friend`, `roast`, `professional`, `senior_developer`, and `teaching` with `off`/`low`/`medium`/`high` humour levels (`hive.companion.personalityMode`, `hive.companion.humourLevel`, `hive.newConversation`, `hive.switchPersonality`). Technical accuracy always comes first in the same single model call; humour automatically suppresses for security inquiries, critical debugging/outages, user frustration, sensitive topics, `off`, and `professional` mode, while similarity checks against a rolling 15-item history allow at most 1 regeneration attempt.
- **Phase 08**: Local Voice Interaction (`src/voice/`, `dist/voice/moonshine-wasm/`, `src/webview/voice/webAudioEngine.ts`, `src/webview/components/VoiceControls.tsx`, `src/contracts/messages.ts`, `src/config/settings.ts`, `src/extension/commands.ts`, `src/core/messageRouter.ts`):
  - **Stage 1 Feasibility & Licensing**:
    - Rejected `@moonshine-ai/moonshine-js@0.1.29` (unresolvable local `file:../vad-moonshine/packages/web` dependency) and `@mintplex-labs/piper-tts-web@1.0.5` / `@diffusionstudio/piper-wasm` (relies on GPL-3.0 `espeak-ng` WASM and hardcodes external jsDelivr URLs).
    - Pinned **`@moonshine-ai/moonshine-wasm@0.1.6`** (**MIT**, zero npm dependencies, `13.2 MB` `moonshine.wasm` + `156.5 KB` `moonshine.mjs`, Node `>=18` + `worker_threads` support). Verified C ABI `30000` inside packaged `dist/voice/moonshine-wasm/index.js`, English streaming & non-streaming Moonshine STT (`MIT`), and Moonshine G2P (`MIT` — no GPL `espeak-ng`) + Kokoro-82M (`Apache-2.0`).
    - Verified upstream Moonshine `0.1.6` Piper WASM currently throws `PiperTTS: voices_dir is not a directory: /en_us/piper-voices` when loaded in memory, and verified VS Code Webviews enforce Chromium `Permissions-Policy: microphone=()` and lack `crossOriginIsolated` headers (`SharedArrayBuffer`), dictating Extension Host WASM execution + automatic host capture fallback + Webview `<audio>` playback.
    - **Measured Windows x64 (`win32/x64`, 16 cores, `Node v24.20.0`) Stage 1 Cold/Warm Latency**:
      - Moonshine WASM runtime load: `579 ms`; `TinyStreaming` (`51.4 MB`) load: `622 ms`; STT inference (`3.73s` speech): `1950 ms` cold / `1572 ms` warm / `2729 ms` chunked streaming (`4` partials, verbatim `"Trace the checkout button, click handler to the payment service."`), peak RSS `1085 MB` when paired with Kokoro in memory.
      - Moonshine Kokoro (`kokoro_af_heart`, `~108.9 MB` w/ MIT G2P) CPU WASM load: `2227 ms`; synthesis: `4395 ms` (`1.3s` `"Got it."`), `13245 ms` cold (`3.73s` audio), `12678 ms` warm (`3.83s` audio) — exceeds `<2s` on CPU WASM.
      - Windows built-in SAPI (`System.Speech`) offline WAV TTS: `503 ms` cold in-process / `20 ms` warm in-process (`1627 ms` total incl. one-shot PowerShell spawn) — meets `<2s` first-response target locally with `0` extra downloads.
  - **Stage 2 & 3 Implementation**:
    - Pure `src/voice/audioProcessing.ts` (`PcmRollingBuffer` 400 ms pre-roll, linear 16 kHz resampler, `VoiceActivityDetector` RMS + adaptive noise floor, `AudioInputConditioner` DC/hum high-pass + noise-floor suppression + RMS AGC, `BargeInDetector`, `isLikelySelfEchoTranscript`, RIFF WAVE PCM16 encoder, strict `parseRiffWavPcm` in parity with C# `HiveWinMmPlay.ParseWav`—only intentional difference is C#'s signed `int.MaxValue` 2 GB `data` bound for `Marshal.AllocHGlobal(int)`—`sliceWavFromElapsedMs`, `generateTestToneWav`).
    - `MoonshineEngine` (`src/voice/moonshineEngine.ts`) with persistent disk cache (`globalStorageUri/voice-models/`), file size validation, download progress, and `AbortSignal` cancellation.
    - `LocalTtsSynthesizer` (`src/voice/ttsSynthesizer.ts`) with Markdown/code-fence stripping (`sanitizeTextForSpeech`), `os` fast offline WAV synthesis (`win32` `System.Speech`, `darwin` `/usr/bin/say`, `linux` `pico2wave`/`espeak-ng`/`espeak`) plus optional `moonshine_kokoro` WASM neural synthesis.
    - `HostAudioCaptureService` (`src/voice/hostAudioCapture.ts`) + `WebviewAudioEngine` (`src/webview/voice/webAudioEngine.ts`) providing Web Audio `getUserMedia` (AEC/NS/AGC + `getSupportedConstraints` / `getSettings` capability detection, VAD, `setSinkId` output selection, `devicechange` hot-plug refresh, `MediaStreamTrack` disconnect detection, `visibilitychange` backgrounding) with independent simultaneous OS host input + output fallback (`winmm.dll` `waveInOpen` + `waveOutOpen` on Windows, `paplay` on Linux, `rec`/`ffmpeg`/`parec`/`pw-record`/`arecord` CLI on macOS/Linux) and conservative directional label mapping (`src/voice/deviceMapping.ts`).
    - `VoiceManager` + `VoiceControls` (`src/webview/components/VoiceControls.tsx`) integrated into `ConversationCard` and unified `ConversationManager` (`modality: "voice"`), with push-to-talk, live partials, editable transcript confirmation, per-message `Speak` replay, separate simultaneous Mic/Speaker testing, mid-speech output device switching, presenter barge-in interruption, self-echo rejection, disconnect recovery, and 16 `hive.voice.*` settings.
- **Phase 09**: Memory & Investigation Continuity (`src/memory/`, `src/storage/memoryStore.ts`, `src/storage/migrations.ts` schema v5, `src/contracts/messages.ts`, `src/config/settings.ts`, `src/core/messageRouter.ts`, `src/extension/commands.ts`, `src/webview/components/MemoryCard.tsx`):
  - **SQLite Schema v5 & Dedicated Memory Categories (`SqliteMemoryStore`, `InMemoryMemoryStore`)**: Keeps conversation history (`conversations`/`conversation_messages` v4) and codebase retrieval separate from persisted `project_summaries`, `investigations`, `investigation_sources`, `investigation_tool_runs`, approved `memory_notes`, and `investigation_research`.
  - **Investigation Continuity & Live Stale Validation (`InvestigationMemoryManager`)**: Records completed, interrupted/cancelled, and failed investigations with goals, steps, progress, findings, SHA-256 baseline file hashes, tool execution summaries, and `index_version` counters bumped by `PersistentIndexer`. On resumption, validates active workspace identity (`computeWorkspaceIdentity`), disk file SHA-256 hashes, index version, and indexed symbols (`valid`, `moved`, `modified_hash`, `missing_file`, `workspace_mismatch`), never silently reusing stale evidence and surfacing `clarificationPrompt` when essential evidence changed.
  - **Agent Recall, Privacy & Optional Research**: Connects `retrievePreviousInvestigation` to live revalidated workspace recall, exposes `MemoryCard` plus `hive.resumeInvestigation` and `hive.clearMemoryHistory` for inspection, deletion, and retention pruning (`hive.memory.maxInvestigations`, `hive.memory.retentionDays`), and provides a local-first `ExternalResearchProvider` abstraction (`allowExternalResearch: false` default) storing `sourceTitle`, `sourceUrl`, `retrievedAt`, and `publishedAt` cleanly apart from local code evidence.
- **Phase 10**: Advanced Codebase Intelligence (`src/analysis/codebaseAnalyzer.ts`, `src/storage/architectureExtractor.ts`, `src/storage/migrations.ts` schema v6, `src/retrieval/semanticReranker.ts`, `src/contracts/messages.ts`, `src/core/messageRouter.ts`, `src/extension/commands.ts`, `src/webview/components/IntelligenceCard.tsx`):
  - **SQLite Schema v6 & Structured Cross-Layer Extraction (`architectureExtractor.ts`)**: Persists `architecture_nodes` and `architecture_edges` alongside symbols/relationships (`PersistentIndexer.rebuildArchitectureEdges()`). Extracts React/JS/TS UI events, `fetch`/`axios`/`apiClient` HTTP calls, Express routes & router mount prefixes, Prisma/TypeORM/raw SQL queries, Java Spring Boot (`@RestController`, `@Controller`, `@RequestMapping`, `@GetMapping`..`@PatchMapping`, `@Service`, `@Component`, `@Repository`/`JpaRepository`, `@Entity`/`@Table`, `@Query`/JDBC SQL, field/constructor DI bindings), and test-suite references with explicit `"confirmed"` vs `"probable"` certainty. Preserves Python basic structural parsing cleanly without framework overclaiming.
  - **Deterministic Codebase Intelligence (`CodebaseAnalyzer`)**: Computes call hierarchy (callers & callees), bounded import/dependency graphs, frontend-to-backend-to-database cross-layer feature traces, change impact analysis (direct references, dependent modules, affected features, discoverable test files, explicit `completenessNotes` caveats), and selected-code understanding (innermost symbol, calls, callers, imports, architectural roles) with zero `vscode`/DOM imports, wired to `MessageRouter`, `hive.traceFeature`, `hive.analyzeImpact`, `IntelligenceCard`, and enriched ADK tool handlers (`getSelectedCode`, `findUsages`, `retrieveImports`).
  - **Local Embeddings, Reranking & Measured Retrieval Ablations (`semanticReranker.ts`, `tests/retrieval/phase10RetrievalComparison.test.ts`)**: Evaluates 7 retrieval strategies (`ripgrep`, `fts5`, `structural`, `hybrid`, `hybrid_embeddings`, `hybrid_rerank`, `hybrid_embeddings_rerank`) using an in-memory 256-dim `LocalHashedSubwordEmbedder` + optional `OllamaEmbeddingAdapter` with zero vector DB. Default remains `hybrid` because `hybrid` matched or outperformed embeddings/reranking on External OSS (`nDCG@5=0.988` vs `0.973`/`0.981`) while keeping `hybrid_embeddings` and `hybrid_rerank` available opt-in.

- **Phase 10A**: Fast Cross-Layer Investigation Intelligence (`src/analysis/investigationPlanner.ts`, `src/analysis/compactContextBuilder.ts`, `src/analysis/fastInvestigationEngine.ts`, `src/storage/hiveIndexRepository.ts` `IndexedRepositorySnapshot` cache, `src/agent/investigationCoordinator.ts`, `src/storage/architectureExtractor.ts`, `src/parser/adapters/ecmaAdapter.ts`):
  - **Mutation-Invalidated Snapshot Cache (`HiveIndexRepository.getIndexSnapshot`, `findSymbolsByNameFast`)**: Eliminates repeated full-table SQLite scans across `CodebaseAnalyzer` (`traceFeature`, `getCallHierarchy`, `getDependencyGraph`, `analyzeChangeImpact`, `analyzeSelectedCode`) with automatic invalidation on file/relationship/architecture writes.
  - **Layer A -> Layer B -> Layer C Progressive Architecture**: Typed planner extracts symbols, filenames, API routes, HTTP verbs, and feature keywords, skips LLM calls for symbol/usage/dependency/clear deterministic lookups, executes independent retrieval steps concurrently (`Promise.all`), streams immediate deterministic matches before optional Layer C reasoning, deduplicates identical concurrent in-flight runs, and records explicit `"directly_established"`, `"strongly_inferred"`, and `"unverified"` trace hops without inventing missing steps.
  - **Compact Context Builder**: Enforces configurable budgets (`simple` 1,000–2,000 / default 1,500; `multi_file` 3,000–5,000 / default 4,000; `complex` 6,000–8,000 / default 7,000) with bounded function/symbol line slices and per-item SHA-256 `contentHash` source tracking.
- **Phase 10B**: Evidence Reliability, Verifiable Answers & Code Presentation (`src/analysis/evidenceValidation.ts`, `src/webview/components/syntaxHighlight.tsx`, `src/webview/components/CodeEvidenceBlock.tsx`, `src/webview/components/ExecutionFlowTrace.tsx`, `src/webview/components/VerifiableAnswerView.tsx`, `src/contracts/messages.ts`, `src/core/messageRouter.ts`):
  - **Typed Evidence & Validation (`EvidenceValidator`)**: Validates evidence records against workspace containment boundaries, sensitive-path redaction, live disk existence/rename hashes, line range bounds, indexed symbols, and SHA-256 content hashes into explicit `"VERIFIED" | "INFERRED" | "UNVERIFIED" | "STALE"` statuses, downgrading unsupported/conflicting claims and never elevating LLM-generated assumptions to `VERIFIED`.
  - **Code Display, Execution Path & Progressive 6-Section UI**: CSP-safe pure React syntax tokenizer (`syntaxHighlight.tsx`, zero `dangerouslySetInnerHTML`), memoized `CodeEvidenceBlock` (language pill, line numbers, relevant-line highlighting, expand/collapse, Copy, Reveal Line, Open in VS Code, Revalidate on `STALE`), clickable vertical `ExecutionFlowTrace`, and 6-section `VerifiableAnswerView` integrated into `IntelligenceCard` and `App.tsx` via progressive `analysis:verifiableInvestigate` / `analysis:revalidateEvidence` messages.

## Existing Architecture
```text
src/
├── contracts/          # Typed Webview <-> Extension messages (retrieval:*, navigation:*, agent:*, conversation:*, voice:*, memory:*, analysis:*)
├── config/             # Pure settings schema, defaults & normalization (incl. llm/agent, personality, voice, memory settings)
├── logging/            # Structured logger, error types & sink abstraction
├── core/               # Pure domain services (HiveService, MessageRouter)
├── workspace/          # Workspace discovery, path normalization, filtering, watching, scheduling
├── parser/             # WASM Tree-sitter runtime, language adapters (incl. dynamic subscript call extraction), incremental parsing
├── storage/            # SQLite connection, v1->v6 migrations, repository + snapshot cache, ConversationStore, MemoryStore, architectureExtractor, indexer, CrossFileResolver
├── analysis/           # CodebaseAnalyzer + Phase 10A InvestigationPlanner, CompactContextBuilder & progressive FastInvestigationEngine
├── retrieval/          # Hybrid retrieval pipeline (normalizer, classifier, ripgrep, sqlite, ranker, assembler, formatter, semanticReranker)
│   ├── contextAssembler.ts
│   ├── evidenceFormatter.ts
│   ├── hybridRetriever.ts
│   ├── index.ts
│   ├── queryClassifier.ts
│   ├── queryNormalizer.ts
│   ├── rankingAndDeduplication.ts
│   ├── ripgrepSearcher.ts
│   ├── semanticReranker.ts
│   ├── sqliteCandidateRetriever.ts
│   └── types.ts
├── agent/              # Controlled ADK & direct model orchestration (zero vscode/DOM imports)
│   ├── adkSidecarEntry.ts         # Isolated @google/adk@2.6.0 ESM sidecar -> dist/adk-sidecar.mjs
│   ├── graphWorkflows.ts          # Workflow definitions & deterministic vs 1-call vs agent routing
│   ├── hiveTools.ts               # 9 narrow Zod-validated HIVE tools (enriched by CodebaseAnalyzer) & audit log
│   ├── investigationCoordinator.ts# Orchestrator, execution state, streaming & AbortSignal cancellation
│   ├── modelProviders.ts          # Ollama & Mock providers with text-JSON/NDJSON tool fallback
│   ├── runtimeAdapters.ts         # AdkSidecarRuntimeAdapter & DirectModelRuntimeAdapter
│   ├── toolPermissions.ts         # Path containment, sensitive/excluded & symlink boundary guards
│   └── types.ts
├── conversation/       # Unified multi-turn ConversationManager & PersonalityEngine (zero vscode/DOM imports)
│   ├── conversationManager.ts     # Session state, follow-up enrichment, streaming/cancel, <=1 repetition retry
│   └── personalityEngine.ts       # 5 personality modes, humour suppression guards & rolling similarity checks
├── voice/              # Local voice audio math, Moonshine STT/Kokoro, OS TTS & host mic fallback (zero vscode/DOM imports)
│   ├── audioProcessing.ts         # PCM16 conversion, linear 16kHz resampler, RIFF WAV encoder, rolling pre-roll & VAD
│   ├── hostAudioCapture.ts        # OS microphone enumeration & PCM capture fallback (WinMM / POSIX CLI)
│   ├── moonshineEngine.ts         # @moonshine-ai/moonshine-wasm@0.1.6 STT/Kokoro loader + disk asset cache
│   ├── ttsSynthesizer.ts          # Markdown speech sanitization, sentence chunker, OS WAV & Kokoro TTS
│   └── voiceManager.ts            # Capture/STT/confirmation/TTS coordinator wired into ConversationManager
├── memory/             # Cross-session investigation continuity & stale validation (zero vscode/DOM imports)
│   ├── externalResearch.ts        # Optional ExternalResearchProvider abstraction (DisabledExternalResearchProvider default)
│   └── investigationMemoryManager.ts # Record, resume, hash/workspace/index-version revalidation, notes, summaries & retention
├── extension/          # VS Code API adapters & source navigation
│   ├── commands.ts                # 17 VS Code commands (incl. hive.traceFeature, hive.analyzeImpact)
│   ├── hiveViewProvider.ts        # Strict nonce CSP + media-src blob: for local synthesized WAV playback
│   ├── navigationService.ts   # Validated workspace-contained navigation, rootId matching, symlink/sensitive checks, symbol revalidation, stale clamping
│   ├── outputChannelSink.ts
│   ├── vscodeSettings.ts
│   └── vscodeWorkspaceWatcher.ts
├── extension.ts        # Thin VS Code activation/deactivation entry point
└── webview/            # React 19 + Tailwind CSS sidebar UI (SearchCard, IntelligenceCard, ConversationCard, VoiceControls, AgentCard, MemoryCard, WebviewAudioEngine)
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

### 4. HIVE Own-Source Benchmark (`tests/retrieval/realRepoEvaluation.test.ts`, `src/`, 88 files, 26 queries)
Measured after Phase 10 (`OracleMaxP@5 = 0.355`, `r25` negative query updated from `PostgreSQL pgvector cosine similarity table` to `ClickHouseDistributedMergeTree` after Phase 10 implemented `cosineSimilarity` in `src/retrieval/semanticReranker.ts`):
- **Strict Precision@5** (`/ 5`): `0.318` (**Returned Precision@5**: `0.441`)
- **Recall@5 / Recall@10**: `0.932` / `0.955`
- **MRR / nDCG@5 / nDCG@10**: `0.898` / `0.873` / `0.882`
- **Duplicates / Negative Insufficient**: `0` / `4/4`

### 5. Phase 10 Retrieval Strategy Ablation (`tests/retrieval/phase10RetrievalComparison.test.ts`)
Evaluated across 7 deterministic strategies (plus optional `OllamaEmbeddingAdapter`) on both the Controlled Multi-Project Fixture (30 queries) and External OSS Slices (`zustand` + `spring-petclinic`, 33 queries):
- **Controlled TS/React + Java/Spring (`30` queries)**: `ripgrep` (`R@5=0.944, MRR=0.926, nDCG@5=0.904`), `fts5` (`R@5=0.889, MRR=0.981, nDCG@5=0.908`), `structural` (`R@5=0.944, MRR=0.981, nDCG@5=0.943`), `hybrid` (`R@5=0.944, MRR=0.981, nDCG@5=0.944`), `hybrid_embeddings` (`R@5=0.944, MRR=0.981, nDCG@5=0.944`), `hybrid_rerank` (`R@5=0.944, MRR=0.981, nDCG@5=0.944`), `hybrid_embeddings_rerank` (`R@5=0.944, MRR=0.981, nDCG@5=0.944`).
- **External OSS Slices (`33` queries)**: `ripgrep` (`R@5=0.951, MRR=0.907, nDCG@5=0.880`), `fts5` (`R@5=0.809, MRR=0.889, nDCG@5=0.823`), `structural` (`R@5=0.877, MRR=0.907, nDCG@5=0.866`), `hybrid` (`StrictP@5=0.311, RetP@5=0.494, R@5=1.000, R@10=1.000, MRR=1.000, nDCG@5=0.988`), `hybrid_embeddings` (`R@5=1.000, MRR=0.981, nDCG@5=0.973`), `hybrid_rerank` (`R@5=0.988, MRR=1.000, nDCG@5=0.981`), `hybrid_embeddings_rerank` (`R@5=0.988, MRR=1.000, nDCG@5=0.979`). All 7 strategies achieved `NegInsufficient=6/6`; default stays `hybrid` because embeddings/reranking did not outperform it on external repositories, and zero external vector database was added.

### 6. Phase 10A 54-Task Cross-Layer Benchmark & Before/After Latency Report (`tests/analysis/phase10aBenchmark.test.ts`, `tests/analysis/phase10aEdgeCases.test.ts`)
Evaluated across 54 tasks spanning 10 categories (`symbol_discovery`, `function_usage`, `frontend_to_api`, `api_to_controller`, `controller_to_service`, `service_to_repository`, `frontend_to_database`, `ambiguous`, `missing_symbol`, `incomplete_path`) over React+Express TS/JS and Java Spring Boot:
- **Accuracy & Grounding**: `ExactPathAcc=1.000 (49/49)`, `PartialPathAcc=1.000 (49/49)`, `MissingSymbolDet=5/5`, `AmbiguousDet=5/5`, `IncompleteGapDet=4/4`, `UnsupportedRelationshipRate=0.000`, `RetrievalOps=124`, `ModelCalls=17` (zero model calls on direct deterministic lookups; `MockModelProvider` used offline for CI measurement = `796` total tokens).
- **Before vs After Speedup & Cold/Warm Latencies**:
  - `UncachedSQLiteSym p95 = 4.12 ms` → `CachedSym p95 = 0.62 ms` (target `< 20 ms`).
  - `UncachedTrace+Impact p95 = 18.38 ms` → `WarmSnapshotTrace+Impact p95 = 0.62 ms`.
  - `IndexedSearch p95 = 12.34 ms` (target `< 50 ms`), `ColdRetrieval p95 = 4.95 ms`, `ColdFirstResult p95 = 23.58 ms` (target `< 300 ms`), `WarmCache p95 = 0.26 ms`.
  - `Navigation p95 = 8.12 ms` (target `< 150 ms`), `Search+Open p95 = 16.93 ms` (target `< 300 ms`).

### 7. Phase 10B 54-Case Evidence Grounding & UI Render Benchmark (`tests/analysis/phase10bBenchmark.test.ts`, `tests/analysis/phase10bUiAndSecurity.test.tsx`)
Evaluated across 54 validation cases spanning 10 categories (`correct_reference`, `incorrect_line`, `deleted_file`, `renamed_file`, `modified_function`, `unsupported_claim`, `incorrect_relationship`, `duplicate_symbol`, `partial_evidence`, `ambiguous_path`):
- **Grounding & Navigation**: `SupportAcc = 1.000 (54/54)` (target `>= 0.95`), `NavCorrect = 12/12 (1.000)` (target `100%` of valid displayed refs resolve), `UnsupportedClaimRate = 0.000` (`0` fabricated/unverified claims accepted as `VERIFIED`).
- **UI Code Display Latency & Security (`jsdom`)**: `CodeEvidenceBlock p95 = 4.69 ms` across 20 excerpts (target `< 100 ms`), `<script>` HTML/instruction escaping verified with zero injected DOM `<script>` elements, path traversal rejected on `analysis:revalidateEvidence`, and progressive loading → validated state verified end-to-end.

## Important Files
- `src/analysis/`: `codebaseAnalyzer.ts`, `investigationPlanner.ts`, `compactContextBuilder.ts`, `fastInvestigationEngine.ts`, `evidenceValidation.ts`, `index.ts`.
- `src/memory/`: `externalResearch.ts`, `investigationMemoryManager.ts`, `index.ts`.
- `src/voice/`: `audioProcessing.ts`, `moonshineEngine.ts`, `ttsSynthesizer.ts`, `hostAudioCapture.ts`, `voiceManager.ts`.
- `src/webview/`: `App.tsx`, `components/IntelligenceCard.tsx`, `components/ConversationCard.tsx`, `components/VoiceControls.tsx`, `components/MemoryCard.tsx`, `voice/webAudioEngine.ts`.
- `src/conversation/`: `conversationManager.ts`, `personalityEngine.ts`.
- `src/storage/`: `architectureExtractor.ts`, `memoryStore.ts`, `conversationStore.ts`, `migrations.ts` (v6), `hiveIndexRepository.ts`, `persistentIndexer.ts`, `crossFileResolver.ts`, `sqliteDatabase.ts`.
- `src/agent/`: `adkSidecarEntry.ts`, `graphWorkflows.ts`, `hiveTools.ts`, `investigationCoordinator.ts`, `modelProviders.ts`, `runtimeAdapters.ts`, `toolPermissions.ts`, `types.ts`.
- `src/retrieval/`: Query normalization + `stemQueryToken`, classification, Ripgrep search, SQLite/FTS5/relationship retrieval, ranking/deduplication, context assembly (`TokenEstimator` support), formatting, and opt-in `semanticReranker.ts`.
- `tests/analysis/`: `phase10Analysis.test.ts`, `intelligenceCard.test.tsx`, `phase10aBenchmark.test.ts`, `phase10aEdgeCases.test.ts`, `phase10bBenchmark.test.ts`, `phase10bUiAndSecurity.test.tsx`.
- `tests/memory/`: `memoryAndContinuity.test.ts`, `memoryCard.test.tsx`.
- `tests/voice/`: `voiceEngineAndManager.test.ts`, `winmmAndWavParity.test.ts`.
- `tests/conversation/`: `personalityEngine.test.ts`, `conversationManagerAndPersistence.test.ts`.
- `tests/webview/`: `App.test.tsx`, `voiceControlsAndAudio.test.tsx`.
- `tests/agent/`: `ensureSidecar.ts`, `toolPermissionsAndTools.test.ts`, `modelProvidersAndCoordinator.test.ts`, `flagshipWorkflowAndBenchmark.test.ts`, `sidecarLifecycleAndSecurity.test.ts`.
- `tests/retrieval/`: `hybridRetriever.test.ts`, `ripgrepReliability.test.ts`, `rankingAndContext.test.ts`, `phase10RetrievalComparison.test.ts`, `evalMetrics.ts`, `evalDataset.ts`, `evaluation.test.ts`, `realRepoEvaluation.test.ts`, `independentBenchmark.test.ts`, and `externalRepoBenchmark.test.ts`.
- `tests/fixtures/`: Controlled multi-project fixtures (`independent-benchmark/`) and pinned external OSS slices (`external-repos/` with `PROVENANCE.json` and `queries.json`).
- `.github/workflows/ci.yml`: CI matrix covering `ubuntu-latest`, `windows-latest`, and `macos-latest`.
- `esbuild.config.mjs` & `.vscodeignore`: Stages host Ripgrep, Tree-sitter/SQLite WASM bundles, `dist/voice/moonshine-wasm/*`, `dist/extension.js`, `dist/webview.js`, `dist/webview.css`, and `dist/adk-sidecar.mjs` while excluding `src/`, `tests/`, `scripts/`, `node_modules/`, and lockfiles from VSIX packaging.
- `scripts/verify-packaged-bundle.mjs`: Verifies compiled `dist/extension.js`, `dist/adk-sidecar.mjs`, `dist/voice/moonshine-wasm/*`, platform assets, `.target`, POSIX executable bits, 17 command registrations, Webview HTML/CSP (`media-src blob:`), bridge validation/search/navigation/analysis/agent/conversation/voice/memory round-trips, `hive.searchCode`, and persisted SQLite v6 restart.

## Commands to Build and Test
- `npm ci`: Clean install of dependencies.
- `npm run lint`: Run ESLint across the repository.
- `npm run typecheck`: Run strict TypeScript type-checking (`tsc --noEmit`).
- `npm test`: Run Vitest suite (`43` test files, `159` tests).
- `npm run build`: Build production extension bundle (`1002.4 kb`), Webview bundle (`305.0 kb`), ADK sidecar (`4.1 mb`), Tailwind CSS, and copy WASM + Moonshine voice WASM + Ripgrep binaries into `dist/`.
- `npm run verify:bundle`: Verify compiled `dist/extension.js`, `dist/adk-sidecar.mjs`, `dist/voice/moonshine-wasm/*`, WASM assets, `rg` binary, `17` commands, search, navigation, analysis, agent, conversation, voice & memory round-trips, and SQLite v6 persistence.

## Known Issues & Limitations
- Static codebase intelligence (`architectureExtractor.ts`, `CodebaseAnalyzer`) focuses on JS/TS (React, Express routes/mounts, `fetch`/`axios`, Prisma/TypeORM/raw SQL, DI constructor/field calls) and Java Spring Boot (`@RestController`, `@Service`, `@Repository`, `@Entity`, `@Query`/JDBC, DI annotations); Python keeps initial structural parsing without framework routing/ORM tracing. Dynamic runtime dispatch, reflection, meta-programming, external microservices, and non-indexed runtime templates remain invisible and are surfaced explicitly via `completenessNotes` and `"confirmed"` vs `"probable"` certainty labels; full compiler type resolution remains future LSP work.
- Hybrid retrieval uses deterministic lexical/structural signals by default; `hybrid_embeddings`, `hybrid_rerank`, and `hybrid_embeddings_rerank` remain opt-in because measured ablations showed deterministic `hybrid` matched or outperformed them on external OSS slices (`nDCG@5=0.988` vs `0.973`/`0.981`). No external vector database was added.
- `@vscode/ripgrep` optionalDependencies install only the host OS/CPU binary; Windows ARM64 and Linux ARM64 remain unverified.
- `node-sqlite3-wasm` operates in `delete` journal mode rather than `WAL` because its Node VFS lacks `-shm` mmap support.
- `hive.memory.allowExternalResearch` defaults to `false` (`DisabledExternalResearchProvider`); when explicitly enabled by a host provider, external web research metadata is kept cleanly segregated from local codebase evidence.
- Live Electron Desktop VS Code (`F5`, tested against installed `1.150.0` target) UI & physical external USB/Bluetooth multi-device hardware walkthrough across Search/Navigation/IntelligenceCard/AgentCard/ConversationCard/VoiceControls remains manual and pending before production sign-off; on the Windows `win32/x64` host, `HostAudioCaptureService` live WinMM duplex execution verified built-in `host:0` + `host-out:0` simultaneous capture/playback (`9` PCM chunks) and mid-stream interruption (`222 ms`), while external USB/Bluetooth multi-device pairs remain mocked until tested on physical peripherals.
- Local Ollama accuracy depends on the active local model tag (`qwen2.5-coder:3b` sometimes outputs schema-wrapped or NDJSON tool calls, mitigated by `tryExtractTextToolCalls` and budget termination).
- Phase 08 Voice constraints: VS Code Webviews enforce Chromium `Permissions-Policy: microphone=()` and lack `crossOriginIsolated`, so `auto` mode uses host microphone fallback (`winmm.dll` on Windows; `rec`/`ffmpeg`/`parec`/`pw-record`/`arecord` CLI on macOS/Linux); Moonshine `0.1.6` bundled Piper WASM fails memory loading (`/en_us/piper-voices` directory check); CPU WASM Kokoro takes ~4.4–13.2s so `os` WAV synthesis (~503ms cold / ~20ms warm on Windows `System.Speech`) is the default `<2s` engine.

## Next Phase
- Manual Desktop VS Code (`F5`) end-to-end GUI walkthrough and release readiness validation across Phases 05–10.

## Outstanding Decisions
1. **Default Ollama model recommendations — Implemented (Phase 06)**:
   - Settled on `qwen2.5-coder:3b` at loopback `http://127.0.0.1:11434` (`DEFAULT_LLM_SETTINGS` in `src/config/settings.ts` and `package.json` `hive.llm.*` / `hive.agent.*`), restricted to loopback unless `application`-scoped `hive.llm.allowRemoteEndpoint` is `true`, with `tryExtractTextToolCalls` and budget termination mitigating small-model JSON quirks.
2. **Streaming bridge protocol — Implemented (Phase 06–10)**:
   - Settled on validated `PROTOCOL_VERSION = 1` Webview messages (`agent:*`, `conversation:*`, `voice:*`, `memory:*`, and `analysis:*` in `src/contracts/messages.ts` / `src/core/messageRouter.ts`) backed by NDJSON stdio sidecar IPC (`dist/adk-sidecar.mjs`) and Extension Host Moonshine WASM + WAV playback transport (`voice:playAudio` / `voice:stopAudio`).
3. **Unified text/voice conversation storage — Implemented (Phase 07–08)**:
   - Settled on SQLite v4 tables (`conversations` + `conversation_messages` storing `modality: "text" | "voice"` in `src/storage/conversationStore.ts`) shared by `ConversationManager` and `VoiceManager`, kept cleanly separate from Phase 09 investigation memory tables.
4. **Local voice STT & TTS stack — Implemented (Phase 08)**:
   - Settled on `@moonshine-ai/moonshine-wasm@0.1.6` (MIT) in Extension Host (`MoonshineEngine`, disk-cached under `globalStorageUri/voice-models/`) for streaming/batch STT, fast `os` local WAV TTS by default (`<2s` target), optional `moonshine_kokoro` WASM TTS (`Apache-2.0` + MIT G2P), Web Audio playback + `setSinkId` output selection, and cross-platform host mic fallback for VS Code Webview `Permissions-Policy`.
5. **Optional per-model context token budgets — Deliberately deferred**:
   - Not exposed in user settings yet (`src/config/settings.ts` / `package.json`); fixed bounded defaults remain in `hiveTools.ts`, `investigationCoordinator.ts`, `toolPermissions.ts`, and `modelProviders.ts`.
6. **Cross-session investigation memory continuity — Implemented (Phase 09)**:
   - Settled on SQLite schema v5 (`project_summaries`, `investigations`, `investigation_sources`, `investigation_tool_runs`, `memory_notes`, `investigation_research`), SHA-256 + workspace + index-version live revalidation (`InvestigationMemoryManager`), wired `retrievePreviousInvestigation` tool recall, retention pruning, and opt-in `ExternalResearchProvider` abstraction (`allowExternalResearch: false` by default).
7. **Vector database vs deterministic/in-memory semantic retrieval — Implemented (Phase 10)**:
   - Settled on zero external vector database: SQLite schema v6 (`architecture_nodes` + `architecture_edges`) powers deterministic cross-layer graph analysis (`CodebaseAnalyzer`), while opt-in `LocalHashedSubwordEmbedder` / `OllamaEmbeddingAdapter` + `applyLocalEmbeddingsAndReranking` remain optional strategies (`hybrid` stays default based on measured External OSS ablations).
