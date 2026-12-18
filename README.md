# HIVE 3.0

**HIVE** is an open-source, free-to-use, local-first AI coding companion for Visual Studio Code.

HIVE is designed to understand a developer's repository locally, index code structure incrementally, trace relationships across files and layers, and support grounded, evidence-backed code comprehension without exfiltrating source code to cloud services.

> **Current Stage:** Phases 00–09 and **Phase 10 (Advanced Codebase Intelligence)** are implemented and verified with automated unit, storage/migration, cross-layer architecture/impact, retrieval ablation, continuity/revalidation, audio/VAD, contract, security, conversation/personality, voice, sidecar lifecycle, UI, benchmark, and packaged-bundle checks passing; interactive Desktop VS Code (`F5`) Electron validation remains manual and pending.

---

## Architecture Overview

HIVE enforces strict boundaries between pure domain/infrastructure modules, VS Code host/Webview adapters, and the isolated Google ADK sidecar (see [AGENTS.md](./AGENTS.md)):

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ VS Code Extension Host (src/extension.ts, src/extension/)                  │
│  • Activation, 17 commands (searchCode, navigateToSymbol, investigate,     │
│    traceFeature, analyzeImpact, newConversation, switchPersonality,        │
│    toggleVoiceCapture, stopVoice, resumeInvestigation, clearMemoryHistory) │
│  • OutputChannel logging, FileSystemWatcher, settings & editor adapters    │
│  • HiveViewProvider (CSP-hardened WebviewViewProvider)                     │
│  • NavigationService (src/extension/navigationService.ts) ──► VS Code Editor
│  • Spawns dist/adk-sidecar.mjs on demand (ELECTRON_RUN_AS_NODE in VS Code) │
└───────────────┬───────────────────────────────────┬────────────────────────┘
                │ Typed Bridge                      │ Host-Owned Engine:
                │ (src/contracts/messages.ts:       │  • Core, Config, Logging
                │  retrieval:*, navigation:*,       │  • Workspace Scanner (src/workspace/)
                │  analysis:*, agent:*,             │  • Tree-sitter WASM (src/parser/)
                │  conversation:*, voice:*, memory:*) │  • SQLite v6 + FTS5 + Architecture Graph
                ▼                                   │    (src/storage/, architectureExtractor.ts)
┌───────────────────────────────────┐               │  • CodebaseAnalyzer (src/analysis/)
│ React Webview UI (src/webview/)   │               │  • Hybrid Retrieval & Optional Semantic
│  • WorkspaceCard & ScanSummaryCard│               │    Reranker (src/retrieval/)
│  • SearchCard (clickable evidence)│               │  • Unified ConversationManager &
│  • IntelligenceCard (layers,      │               │    PersonalityEngine (src/conversation/)
│    calls, impact, imports, sel.)  │               │  • VoiceManager & Moonshine WASM STT/
│  • ConversationCard & VoiceControls│              │    Local TTS (src/voice/, dist/voice/)
│    (mic, VAD, playback, devices)  │               │  • InvestigationMemoryManager &
│  • AgentCard (modes, trace, abort)│               │    Stale Revalidation (src/memory/)
│  • MemoryCard (resume, notes, etc)│               │  • InvestigationCoordinator &
│  • Diagnostics & Capabilities     │               │    9 Narrow HIVE Tools (src/agent/)
└───────────────────────────────────┘               └───────────────┬────────┘
                                                                    │ NDJSON Stdio RPC
                                                                    ▼
                                                    ┌────────────────────────┐
                                                    │ Isolated ADK Sidecar   │
                                                    │ dist/adk-sidecar.mjs   │
                                                    │ (@google/adk Workflow, │
                                                    │  LlmAgent & Ollama)    │
                                                    └────────────────────────┘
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
   - Versioned schema (`v1 -> v6` via sequential transactional migrations: `v1–v3` code index, FTS5, and relationship target preservation; `v4` unified conversation and message tables; `v5` investigation memory, source hashes, tool run summaries, project summaries, approved user notes, and separated external research; `v6` cross-layer `architecture_nodes` and `architecture_edges`) with pre-migration backups, corruption quarantine/recovery, write serialization, `ON DELETE SET NULL` preservation on external relationship targets, and graceful shutdown interruption handling.
   - Incremental SHA-256 content-hash indexing to skip unchanged files across restarts, clean up deleted files, and reconcile renames.
   - Conservative `CrossFileResolver` resolving relative/index/`tsconfig.json` alias/ESM `.js`->`.ts`/Python/Java imports, barrel re-exports, inheritance, and qualified/direct calls into `confirmed`, `ambiguous`, and `unresolved` relationship edges.

5. **Hybrid Retrieval & Basic RAG (`src/retrieval/`)**
   - Deterministic query normalization and intent classification (`symbol`, `file_path`, `dependency`, `class_function`, `text`, `hybrid`) without LLM calls.
   - Multi-channel candidate retrieval combining Ripgrep (`@vscode/ripgrep` with bounded root concurrency, active cancellation/timeout cleanup, stderr & exit-status diagnostics, and buffer caps), SQLite FTS5 (`symbols_fts`), Tree-sitter symbol index, file-path matching, and cross-file relationships.
   - Intent-weighted ranking, low multi-term coverage penalties, overlapping window preservation without merging distinct symbol IDs, configurable `TokenEstimator` context assembly with per-file diversity caps, match-preserving truncation, insufficient-evidence detection, and citation-formatted output.

6. **VS Code Source Navigation (`src/extension/navigationService.ts`, `src/webview/components/SearchCard.tsx`)**
   - Validated workspace-contained navigation enforcing strict relative-path checks, stable `rootId` disambiguation (handling workspace folders with identical display names), sensitive-file rejection, and canonical symlink boundary checks (`realpath`).
   - Live SQLite symbol revalidation for edited/moved functions, classes, and nested symbols, document line/column clamping (`stale_adjusted`), centered reveal (`TextEditorRevealType.InCenter`), and exact range selection highlighting.
   - Interactive click-to-navigate Webview result cards displaying title/symbol, file path, line/column range, code preview, relevance explanation, and ambiguity candidates, plus Command Palette navigation (`hive.navigateToSymbol` and `hive.searchCode` QuickPick).

7. **Google ADK & Agent Orchestration (`src/agent/`, `dist/adk-sidecar.mjs`, `src/webview/components/AgentCard.tsx`)**
   - **Controlled ADK ESM Sidecar**: `@google/adk@2.6.0` + `zod@4.6.7` bundled into `dist/adk-sidecar.mjs`, running `Workflow` + `FunctionNode` + `LlmAgent` + `InMemoryRunner` inside an isolated child Node process (`ELECTRON_RUN_AS_NODE=1` under Electron) over bounded stdio NDJSON IPC with hard process cancellation and strict host-side permission isolation.
   - **Local-First Ollama & Mock Providers**: `OllamaModelProvider` (streaming NDJSON + non-streaming `/api/chat`, native `tool_calls` plus text-JSON/NDJSON fallback and argument unwrapping, malformed JSON checks, loopback-only default endpoints unless `hive.llm.allowRemoteEndpoint` is enabled) and `MockModelProvider` / `DirectModelRuntimeAdapter`.
   - **9 Narrow Typed HIVE Tools**: Strict `.strict()` Zod-validated `searchWorkspace`, `searchSymbol`, `retrieveSnippet`, `getFileContents`, `getSelectedCode`, `findUsages`, `retrieveImports`, permission-gated `openSourceLocation`, and `retrievePreviousInvestigation` (connected in Phase 09 to `InvestigationMemoryManager` with workspace/hash/index-version revalidation), enforcing `maxToolCalls` budgets, `maxFileSizeKb`, sensitive/excluded path guards, canonical `realpath` symlink checks, and `O_NOFOLLOW` descriptor bounds.
   - **Routing Split & Webview AgentCard**: Deterministic `search` (0 LLM calls), 1-call grounded `explain`, and multi-step `investigate` workflows with live trace updates, stale-run protection, `error:protocol` recovery, and clickable citations.

8. **Unified Conversation & Personality (`src/conversation/`, `src/storage/conversationStore.ts`, `src/webview/components/ConversationCard.tsx`)**
   - **Shared Persistent Store (`SqliteConversationStore`, schema v4)**: Persists sessions, messages (`modality: "text" | "voice"`), personality preferences, active editor focus, pinned source references, recent investigation summaries, and rolling humour phrasing across restarts so text and voice share the exact same conversation store.
   - **Context & Follow-Up Resolution (`ConversationManager`)**: Tracks workspace state, active file + cursor line + innermost indexed AST symbol, selected code, and prior turns; resolves deictic follow-ups without duplicating retrieval or orchestration layers.
   - **5 Personality Modes & Dynamic Humour (`PersonalityEngine`)**: Supports `senior_developer`, `best_friend`, `roast`, `professional`, and `teaching` with `off` / `low` / `medium` / `high` humour intensity. Generates technical answers and humour in the same single model call, suppresses humour automatically during security investigations, critical debugging, user frustration, or sensitive topics, and limits similarity-based regeneration against a 15-item rolling window to at most 1 retry.

9. **Local Voice Interaction (`src/voice/`, `src/webview/voice/webAudioEngine.ts`, `src/webview/components/VoiceControls.tsx`)**
   - **Speech Recognition (`MoonshineEngine`, `@moonshine-ai/moonshine-wasm@0.1.6` MIT)**: On-device streaming & batch Moonshine STT (`tiny_streaming`, `tiny`, `small_streaming`) executed inside the Node Extension Host with persistent disk model caching (`globalStorageUri/voice-models/`) to bypass VS Code Webview `crossOriginIsolated` restrictions and strict CSP.
   - **Capture, VAD & VS Code Webview Policy Fallback**: `WebviewAudioEngine` attempts Web Audio API capture (`getUserMedia` with echo cancellation, noise suppression, auto gain control, 400 ms circular pre-roll buffer, RMS VAD); when VS Code Webview enforces `Permissions-Policy: microphone=()`, `auto` mode falls back cleanly to `HostAudioCaptureService` (zero-dep Windows WinMM `winmm.dll` P/Invoke or POSIX `rec`/`parec`/`pw-record`/`arecord`).
   - **Editable Confirmation & Unified Conversation Routing**: Live partial transcripts, editable final transcription confirmation, and `modality: "voice"` submission directly into `ConversationManager` (retaining full workspace/editor context, personality, and evidence).
   - **Local Speech Synthesis, Output Selection & Interruption**: Fast offline `os` WAV synthesis (`System.Speech` on Windows ~503 ms cold / ~20 ms warm; `/usr/bin/say` on macOS; `pico2wave`/`espeak-ng` CLI on Linux) or optional `moonshine_kokoro` WASM neural TTS (`Apache-2.0` + MIT G2P — zero bundled GPL code), Webview `Audio` + `setSinkId` output device routing, instant barge-in interruption, and `visibilitychange` backgrounding cleanup.

10. **Memory & Investigation Continuity (`src/memory/`, `src/storage/memoryStore.ts`, `src/webview/components/MemoryCard.tsx`)**
    - **Separate SQLite Schema v5 Memory Tables**: Persists `project_summaries`, `investigations`, `investigation_sources`, `investigation_tool_runs`, approved `memory_notes`, and separated `investigation_research` entries independently of `conversations` / `conversation_messages` and codebase retrieval tables.
    - **Resumption & Live Source Revalidation (`InvestigationMemoryManager`)**: Loads stored goal, progress, completed steps, tool execution summaries, SHA-256 baseline file hashes, and workspace `index_version`; validates active workspace identity and re-checks disk file hashes + indexed symbols on every resume (`valid`, `moved`, `modified_hash`, `missing_file`, `workspace_mismatch`), surfacing explicit clarification prompts instead of reusing stale evidence.
    - **Agent Recall, Privacy Controls & Optional Research**: Connects `retrievePreviousInvestigation` to live revalidated lookup, provides inspection, individual deletion, full clear, and configurable retention pruning (`hive.memory.*`), and isolates an optional `ExternalResearchProvider` abstraction (`allowExternalResearch: false` by default) preserving source title, URL, retrieved date, and publication date.

11. **Advanced Codebase Intelligence (`src/analysis/`, `src/storage/architectureExtractor.ts`, `src/retrieval/semanticReranker.ts`, `src/webview/components/IntelligenceCard.tsx`)**
    - **SQLite Schema v6 Cross-Layer Architecture Graph (`architectureExtractor.ts`)**: Extracts UI events/HTTP calls (`fetch`/`axios`/client methods), Express routes and router mount prefixes, Prisma/TypeORM/raw SQL queries, Java Spring Boot endpoints/services/repositories/entities/`@Query`/JDBC SQL/DI annotations, and test-suite references into `architecture_nodes` and `architecture_edges` labeled explicitly as `"confirmed"` or `"probable"`. Python keeps initial structural parsing without overclaiming framework tracing.
    - **Deterministic Intelligence (`CodebaseAnalyzer`)**: Computes call hierarchy (callers & callees), bounded import/dependency graphs, frontend-to-backend-to-database cross-layer feature traces, change impact analysis (direct references, dependent modules, affected features, discoverable tests, explicit `completenessNotes`), and selected-code understanding with clickable editor evidence and ADK tool enrichment (`getSelectedCode`, `findUsages`, `retrieveImports`).
    - **Retrieval Ablation, Local Embeddings & Optional Reranking (`semanticReranker.ts`)**: Evaluates 7 retrieval strategies (`ripgrep`, `fts5`, `structural`, `hybrid`, `hybrid_embeddings`, `hybrid_rerank`, `hybrid_embeddings_rerank`) with in-memory 256-dim `LocalHashedSubwordEmbedder` and optional `OllamaEmbeddingAdapter` (zero vector DB); deterministic `hybrid` remains default based on measured External OSS ablations (`nDCG@5=0.988`).
    - **Phase 10A Fast Progressive Investigation Engine (`investigationPlanner.ts`, `compactContextBuilder.ts`, `fastInvestigationEngine.ts`)**: Pairs a mutation-invalidated `IndexedRepositorySnapshot` cache in `HiveIndexRepository` with typed intent planning, concurrent retrieval waves, query deduplication, progressive emission (`initial_matches` → `cross_layer_trace` with `directly_established`/`strongly_inferred`/`unverified` tiers → `context_built` → optional Layer C `reasoning_delta`), and SHA-256-tagged bounded slice budgets (`simple` / `multi_file` / `complex`).
    - **Phase 10B Verifiable Answers & Code Presentation (`evidenceValidation.ts`, `CodeEvidenceBlock.tsx`, `ExecutionFlowTrace.tsx`, `VerifiableAnswerView.tsx`)**: Validates cited evidence against live disk files, hashes, line ranges, and SQLite symbols (`VERIFIED`, `INFERRED`, `UNVERIFIED`, `STALE`), ensures claims bind to verified evidence IDs without promoting LLM assumptions, and renders CSP-safe syntax-highlighted code blocks with clickable line reveal, copy, open-in-VSCode, and compact vertical execution flow traces.

---

## Available VS Code Commands & Settings

### Commands
- `HIVE: Open Companion` (`hive.openView`) — Focuses the HIVE Activity Bar sidebar view.
- `HIVE: Scan Workspace` (`hive.scanWorkspace`) — Runs a workspace scan with progress and cancellation support.
- `HIVE: Cancel Workspace Scan` (`hive.cancelScan`) — Cancels an active scan.
- `HIVE: Search Codebase` (`hive.searchCode`) — Prompts for a query, runs hybrid retrieval, prints cited evidence to the HIVE Output Channel, and opens a QuickPick to navigate directly to a match.
- `HIVE: Go to Indexed Symbol` (`hive.navigateToSymbol`) — Resolves an indexed workspace symbol (with ambiguity chooser when multiple matches exist) and jumps to its exact range in the editor.
- `HIVE: Trace Feature Across Layers` (`hive.traceFeature`) — Prompts for a route, symbol, or endpoint query and runs cross-layer architectural tracing across UI, API/controller, service, repository, and database layers.
- `HIVE: Analyze Change Impact` (`hive.analyzeImpact`) — Prompts for a symbol or target file and reports direct callers, dependent modules, affected features, discoverable tests, and static completeness caveats.
- `HIVE: Investigate Across Layers` (`hive.investigate`) — Prompts for a question/layer trace, runs `InvestigationCoordinator` with progress and cancellation support, and logs results to the HIVE Output Channel.
- `HIVE: New Conversation` (`hive.newConversation`) — Starts a fresh persistent HIVE companion conversation session and opens the sidebar view.
- `HIVE: Switch Personality Mode` (`hive.switchPersonality`) — Lets you pick a personality mode and humour intensity via QuickPick.
- `HIVE: Toggle Voice Input` (`hive.toggleVoiceCapture`) — Starts or stops local voice capture and transcription inside the companion view.
- `HIVE: Stop Voice Input / Playback` (`hive.stopVoice`) — Cancels active voice capture, model downloads, or spoken audio playback.
- `HIVE: Resume Previous Investigation` (`hive.resumeInvestigation`) — Lists stored investigations, validates workspace identity and SHA-256 source evidence against disk/index state, and prints resume context to the `HIVE` Output Channel.
- `HIVE: Clear Investigation Memory History` (`hive.clearMemoryHistory`) — Clears stored investigation memory, project summaries, approved notes, and external research history.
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
- `hive.llm.provider` (`"ollama" | "mock"`, default `"ollama"`)
- `hive.llm.endpoint` (`string`, default `"http://127.0.0.1:11434"`, `application`-scoped, restricted to loopback unless `hive.llm.allowRemoteEndpoint` is enabled)
- `hive.llm.allowRemoteEndpoint` (`boolean`, default `false`, `application`-scoped opt-in for non-loopback self-hosted Ollama servers)
- `hive.llm.model` (`string`, default `"qwen2.5-coder:3b"`)
- `hive.agent.runtime` (`"adk" | "direct"`, default `"adk"`)
- `hive.agent.maxSteps` (`number`, default `6`, `1–12`)
- `hive.agent.maxToolCalls` (`number`, default `8`, `1–20`)
- `hive.llm.requestTimeoutMs` (`number`, default `45000`, `2000–180000`)
- `hive.companion.personalityMode` (`"best_friend" | "roast" | "professional" | "senior_developer" | "teaching"`, default `"senior_developer"`)
- `hive.companion.humourLevel` (`"off" | "low" | "medium" | "high"`, default `"low"`)
- `hive.voice.enabled` (`boolean`, default `true`)
- `hive.voice.sttModel` (`"tiny_streaming" | "tiny" | "small_streaming"`, default `"tiny_streaming"`)
- `hive.voice.ttsEngine` (`"os" | "moonshine_kokoro" | "off"`, default `"os"`)
- `hive.voice.ttsVoice` (`string`, default `"kokoro_af_heart"`)
- `hive.voice.ttsRate` (`number`, default `1`, `0.5–2.0`)
- `hive.voice.captureBackend` (`"auto" | "webview" | "host"`, default `"auto"`)
- `hive.voice.vadEnabled` (`boolean`, default `true`)
- `hive.voice.vadSensitivity` (`number`, default `0.45`, `0.05–1.0`)
- `hive.voice.vadSilenceMs` (`number`, default `1200`, `300–5000`)
- `hive.voice.confirmBeforeSend` (`boolean`, default `true`)
- `hive.voice.autoSpeakResponses` (`boolean`, default `true`)
- `hive.voice.inputDeviceId` (`string`, default `"default"`)
- `hive.voice.outputDeviceId` (`string`, default `"default"`)
- `hive.voice.maxRecordingMs` (`number`, default `30000`, `5000–120000`)
- `hive.memory.enabled` (`boolean`, default `true`)
- `hive.memory.maxInvestigations` (`number`, default `50`, `5–500`)
- `hive.memory.retentionDays` (`number`, default `90`, `1–3650`)
- `hive.memory.allowExternalResearch` (`boolean`, default `false`)

---

## Prerequisites & Local Setup

- **Node.js**: `>= 20.0.0` (verified on `v24.20.0`)
- **npm**: `>= 10`
- **Visual Studio Code**: `>= 1.90.0` (to run the extension locally)
- **Ollama (Optional for live local AI investigations)**: Local Ollama at `http://127.0.0.1:11434` with `qwen2.5-coder:3b` (`ollama pull qwen2.5-coder:3b`). Scanning, parsing, indexing, retrieval, and navigation require no LLM runtime.

### Install, Build, and Verify

```bash
npm ci
npm run lint
npm run typecheck
npm test
npm run build
npm run verify:bundle
```

### Run in VS Code (Extension Development Host)

1. Run `npm run build` (or `npm run watch` during active development).
2. Open this repository in **Microsoft Visual Studio Code** (do not launch `F5` from Antigravity Desktop, which does not expose VS Code's `launchVSCode` extension host debugger), close any previously empty Extension Development Host window, and press `F5`.
   - Because VS Code strips `${workspaceFolder}` from an Extension Development Host launch when that exact single-folder workspace is already open in the parent VS Code window (resulting in `"No Folder Opened"`), local `.vscode/launch.json` pairs `--extensionDevelopmentPath=${workspaceFolder}` with a separate portable workspace target (`.vscode/hive-dev-host.code-workspace` pointing at `..` or `tests/fixtures/external-repos/zustand`).
3. Click the **HIVE** icon in the Activity Bar to open the companion view.

#### Live Extension Development Host Validation Checklist (Manual)

Automated Vitest tests and `npm run verify:bundle` validate compiled artifacts, Webview HTML/CSP, bridge contracts, retrieval quality, and SQLite persistence against a mocked VS Code host, while CI runs on `ubuntu-latest`, `windows-latest`, and `macos-latest`. When validating interactive Electron rendering in Desktop VS Code (`F5`):

1. Confirm HIVE activates without error notifications or `HIVE` Output Channel `[ERROR]` entries.
2. Confirm the **HIVE** Activity Bar icon appears and focuses cleanly.
3. Confirm the **HIVE Companion** sidebar opens and renders Workspace, Scan Summary, Code Retrieval, Diagnostics, and Capabilities sections.
4. Confirm UI typography, borders, and contrast follow the active VS Code theme (`--vscode-*` tokens).
5. Verify workspace folder discovery reflects single-root and multi-root folders accurately.
6. Click **Scan Workspace** (or run `HIVE: Scan Workspace`) and verify initial indexing counts populate.
7. Trigger cancellation via `HIVE: Cancel Workspace Scan` (or Cancel button) mid-scan and verify clean cancellation state.
8. Reload the window (`Developer: Reload Window`), confirm **Workspace Scanner** returns `ready` with indexed counts while warm re-indexing skips unchanged files in the `HIVE` Output Channel, and verify Search returns persisted results.
9. Submit queries in the Webview **Code Retrieval** panel and verify evidence cards render.
10. Run `HIVE: Search Codebase` from the Command Palette and confirm cited output renders in the `HIVE` Output Channel.
11. Open cited source file paths and verify line ranges (`:Lstart-Lend`) match real source lines.
12. Submit an unknown/out-of-scope query (e.g., `KubernetesOperatorReconciler`) and verify understandable insufficient-evidence feedback appears.
13. Trigger a backend retrieval warning (e.g., temporarily set `hive.scanner.excludePatterns` to `["[unclosed-glob"]` and search, or submit empty/whitespace input) and confirm the Search button never stays frozen/disabled.
14. Execute repeated consecutive searches and verify results update cleanly.
15. Test Webview bridge utility controls (**Refresh**, **Ping Host** latency display, **Settings** opening `hive.`, and **Logs** revealing Output Channel).
16. Modify, rename, create, and delete a source file while open and confirm incremental watcher indexing updates search results without a manual full scan.
17. Update `hive.*` settings (e.g., `hive.logLevel` or `hive.scanner.excludePatterns`) and verify live settings propagation triggers a compliant rescan.
18. Verify sensitive files (`.env*`, `secrets/`, `*.key`) and excluded folders (`node_modules/`, `dist/`) increment **Excluded** / **Sensitive skipped** counters and never appear in UI search results.
19. Test with a multi-root workspace (including duplicate folder display names) and confirm **WorkspaceCard** lists all root folders while search and click-to-navigate open the exact root via `rootId` (displaying readable `[rootName]` badges cleanly).
20. Confirm no Electron UI freeze occurs during large scans or retrieval/sidecar execution, and verify clean SQLite shutdown without stale lock files.
21. Verify **Investigation & Agent** card (`AgentCard`) and `HIVE: Investigate Across Layers`: test `Search (0 LLM)`, `Explain (1 call)`, and `Trace Flow (ADK)` against local Ollama (and verify clear error reporting when Ollama is stopped), confirm streaming trace steps + clickable citations work, and confirm mid-run **Cancel** terminates the ADK sidecar child cleanly.
22. Verify **Companion Chat** (`ConversationCard`), `HIVE: New Conversation`, and `HIVE: Switch Personality Mode`: verify active editor file/symbol/selection focus updates, ask deictic follow-ups across turns, switch between all 5 personality modes and humour levels, verify humour suppression on a security/outage prompt, click response citations, confirm mid-turn **Cancel** works, and reload the window to verify session history restores from SQLite.
23. Verify **Local Voice Controls** (`VoiceControls`, `hive.toggleVoiceCapture`, `hive.stopVoice`): verify microphone device listing, fallback to host microphone when VS Code Webview blocks `getUserMedia`, live partial/editable transcription confirmation, unified `You (Voice)` turn entering `ConversationCard` with personality/editor context, spoken audio playback + output device selection, **Stop** / barge-in interruption, and panel backgrounding cancellation.
24. Verify **Investigation Memory** (`MemoryCard`, `hive.resumeInvestigation`, `hive.clearMemoryHistory`): run an investigation, reload window, resume from **MemoryCard** (or Command Palette), modify one cited source file on disk and confirm `MODIFIED` + clarification warning triggers instead of blindly reusing stale lines, save an approved note + project summary, and confirm retention/deletion updates persist across reloads.
25. Verify **Codebase Intelligence** (`IntelligenceCard`, `hive.traceFeature`, `hive.analyzeImpact`): trace a route/controller/service/repository chain, inspect call hierarchy and bounded import graph, run change impact on a symbol/file and inspect test candidates + static completeness caveats, and test **Analyze Selection** with code highlighted in an active editor.

---

## Development Scripts

| Script | Purpose |
| --- | --- |
| `npm ci` | Clean install from `package-lock.json` (installs host OS `@vscode/ripgrep-*` optional binary). |
| `npm run lint` | Run ESLint across `src/`, `tests/`, `esbuild.config.mjs`, and `scripts/`. |
| `npm run typecheck` | Run strict TypeScript type-checking (`tsc --noEmit`). |
| `npm test` | Run the Vitest unit, integration, storage, parser, retrieval, agent, benchmark, and Webview suite. |
| `npm run build` | Build `dist/extension.js`, `dist/adk-sidecar.mjs`, `dist/webview.js`, `dist/webview.css`, WASM assets, and host Ripgrep binaries. |
| `npm run verify:bundle` | Smoke-test `dist/extension.js`, `dist/adk-sidecar.mjs`, binary permissions, `.target`, Webview HTML/CSP, bridge round-trips, and SQLite restart. |
| `npm run watch` | Rebuild extension, sidecar, and Webview bundles on file changes. |

---

## Retrieval & Agent Benchmark Suites

HIVE separates **deterministic retrieval benchmarks**, **scripted mock agent tests**, **live local Ollama runs**, and **packaged-bundle verification** so synthetic or mock checks are never conflated with live LLM quality:

1. **Synthetic Regression Benchmark** (`tests/retrieval/evaluation.test.ts` — 50 queries on an 11-file multi-language synthetic corpus).
2. **Controlled Multi-Project Fixture Benchmark** (`tests/fixtures/independent-benchmark/benchmark-v1.json`, `tests/retrieval/independentBenchmark.test.ts` — 30 queries across hand-authored TypeScript/React and Java/Spring Boot fixtures; **not** independent external repositories).
3. **Real External Repository Benchmark** (`tests/fixtures/external-repos/PROVENANCE.json`, `tests/retrieval/externalRepoBenchmark.test.ts` — 33 offline queries across pinned open-source slices from `pmndrs/zustand` @ `e76346b36c1e29e4de747996748fda3b22cda6d9` [MIT] and `spring-projects/spring-petclinic` @ `1a87d2987d2cb7bd4247859db286b068cad1c40c` [Apache-2.0]).
4. **HIVE Own-Source Benchmark** (`tests/retrieval/realRepoEvaluation.test.ts` — 26 multi-layer queries across HIVE's `src/` files).
5. **Phase 10 Retrieval Strategy Comparison** (`tests/retrieval/phase10RetrievalComparison.test.ts` — compares `ripgrep`, `fts5`, `structural`, `hybrid`, `hybrid_embeddings`, `hybrid_rerank`, and `hybrid_embeddings_rerank` across the Controlled TS/React + Java/Spring fixture and pinned External OSS slices with zero external vector DB).
6. **Phase 10A Cross-Layer Investigation Benchmark** (`tests/analysis/phase10aBenchmark.test.ts` — 54-task reproducible suite across 10 categories measuring exact/partial path accuracy, unsupported relationship rate, cold/warm p95 latency, model call counts, and token consumption; `tests/analysis/phase10aEdgeCases.test.ts` validates cycles, dynamic calls, overloads, 220-file scale, stale invalidation, and cancellation).
7. **Phase 10B Evidence Grounding & Code Display Suite** (`tests/analysis/phase10bBenchmark.test.ts` — 54-case validation across deleted/renamed/modified files, bad line ranges, unsupported/wrong-relation claims, duplicates, and multi-root ambiguity; `tests/analysis/phase10bUiAndSecurity.test.tsx` verifies React code block render speed, clickable flow navigation, progressive stages, and XSS escaping).
8. **Phase 06 Flagship Trace Evaluations** (`tests/agent/flagshipWorkflowAndBenchmark.test.ts`):
   - **Scripted Mock Evaluation**: exercises `DirectModelRuntimeAdapter` vs `AdkSidecarRuntimeAdapter` (`dist/adk-sidecar.mjs`) across a 6-file React -> API -> Route -> Controller -> Service -> Repository fixture using deterministic mock turns (`Direct: 454ms / 5 tools`; `ADK Sidecar: 509ms / 5 tools`; `0` failed tools).
   - **Live Local Ollama Evaluation**: runs against local `qwen2.5-coder:3b` when Ollama is reachable (`http://127.0.0.1:11434`), and **skips cleanly** on CI runners or machines without Ollama (`Direct Ollama: 5135ms / 4 tools / 7 evidence`; `ADK Sidecar + Ollama: 2217ms / 3 tools / 5 evidence`).

Metric definitions:
- **Strict Precision@5**: Unique relevant files in top 5 results divided strictly by `k = 5` (mathematically bounded by `min(5, |expected|) / 5` on single-file queries).
- **Returned Precision@5**: Unique relevant files in top 5 divided by unique returned files in top 5 (directly measures top-5 noise ratio).
- **Recall@5 / Recall@10**: Fraction of expected relevant files retrieved within top 5 / top 10 evidence items.
- **Mean Reciprocal Rank (MRR)**: Mean `1 / rank` of the first relevant file across positive queries.
- **nDCG@5 / nDCG@10**: File-level normalized discounted cumulative gain using deduplicated binary relevance per expected file.
- **Insufficient-Evidence Accuracy**: Fraction of out-of-scope negative queries correctly flagged `insufficientEvidence = true` (tracked separately from positive queries).
- **Context Tokens**: Estimated character-based tokens (`ceil(chars / 4)` by default, or pluggable `TokenEstimator`); these are budget estimates rather than model-specific BPE token counts.

---

## Current Limitations

- **SQLite Journal Mode (`DELETE`)**: `node-sqlite3-wasm` uses a Node file-descriptor VFS without `-shm` shared-memory `mmap` support, so `PRAGMA journal_mode = WAL` falls back to `delete` journal mode. Multi-connection safety relies on `busy_timeout`, draining prepared statement reads cleanly, and serialized write transactions.
- **Ripgrep Cross-Platform Packaging**: `@vscode/ripgrep` declares all 12 platform binaries as `optionalDependencies`; `npm ci` installs **only** the build host's matching OS/CPU binary. Consequently, `--target=<platform>-<arch>` fails fast unless the target `@vscode/ripgrep-<platform>-<arch>` package is already staged; cross-OS `.vsix` releases must be built on native runners per platform (`win32-x64`, `linux-x64`, `darwin-arm64`, etc.). Windows ARM64 and Linux ARM64 remain unverified.
- **Cross-File & Architectural Analysis Scope**: Cross-file and cross-layer extraction focuses on JavaScript/TypeScript (React UI events, `fetch`/`axios`, Express routes/mounts, Prisma/TypeORM/raw SQL, DI fields/constructors) and Java Spring Boot (`@RestController`, `@Controller`, `@RequestMapping`, `@GetMapping`..`@PatchMapping`, `@Service`, `@Component`, `@Repository`/`JpaRepository`, `@Entity`/`@Table`, `@Query`/JDBC SQL, DI bindings); Python keeps initial structural parsing without framework routing/ORM tracing. Dynamic runtime dispatch, reflection, external microservices, and non-indexed runtime templates are not inferred as confirmed edges (`probable` / `ambiguous` / `unresolved` + explicit `completenessNotes` are reported instead); deeper semantic resolution belongs to future VS Code LSP integration.
- **SQLite Schema & Retrieval Options**: `SQLite` is now versioned `v1 -> v6` (adding `architecture_nodes` and `architecture_edges` in `v6`). Retrieval keeps deterministic `hybrid` as default because measured External OSS ablations showed opt-in `hybrid_embeddings` (`nDCG@5=0.973`) and `hybrid_rerank` (`nDCG@5=0.981`) did not exceed `hybrid` (`nDCG@5=0.988`); zero external vector database is included.
- **Phase 06–09 Agent, Conversation & Memory Scope**: Phase 07 conversation/session persistence (`SqliteConversationStore`, schema v4) and Phase 09 investigation continuity (`SqliteMemoryStore`, schema v5, wiring `retrievePreviousInvestigation` to live workspace/SHA-256/index-version revalidation) are implemented; optional external web research (`hive.memory.allowExternalResearch`) defaults to `false` so local coding never requires internet access. `hive.llm.endpoint` enforces loopback-only URLs (`127.0.0.1`, `localhost`, `::1`) unless `hive.llm.allowRemoteEndpoint` is explicitly enabled. Small local Ollama models (`qwen2.5-coder:3b`) vary across hardware and occasionally emit text-JSON/NDJSON or schema-wrapped tool calls (mitigated by `tryExtractTextToolCalls` and budget termination).
- **Phase 08 Local Voice Constraints**: VS Code Webviews enforce Chromium `Permissions-Policy: microphone=()` and lack `crossOriginIsolated` headers (`SharedArrayBuffer`), so `@moonshine-ai/moonshine-wasm` (`v0.1.6`) executes inside the Node Extension Host while `WebviewAudioEngine` falls back cleanly in `auto` mode to `HostAudioCaptureService` (zero-dependency `winmm.dll` WinMM capture on Windows; `rec`/`parec`/`pw-record`/`arecord` CLI on macOS/Linux). Moonshine `0.1.6` bundled Piper WASM currently throws `voices_dir is not a directory: /en_us/piper-voices` when loaded from memory, and CPU WASM Kokoro neural TTS takes ~4.4–13.2s per utterance; consequently, fast offline OS speech synthesis (`os` — ~503ms cold / ~20ms warm WAV on Windows `System.Speech`, `/usr/bin/say` on macOS, or `pico2wave`/`espeak-ng`/`espeak` on Linux) is the default `<2s` engine, with `moonshine_kokoro` selectable in settings. On Linux hosts without an installed ALSA/PulseAudio recorder or speech CLI, microphone fallback / OS TTS reports an explicit missing-tool diagnostic.
- **Automated Mocks vs Live VS Code Desktop Verification**: Vitest tests (`tests/mocks/vscode.ts`) and `npm run verify:bundle` validate against a mocked VS Code API host; the interactive Electron Extension Development Host checklist above must still be verified manually inside Desktop VS Code (`F5`).

---

## Roadmap

- **Phase 00 — Foundation & Project Initialization** (Completed)
- **Phase 01 — Workspace Scanner** (Completed)
- **Phase 02 — Tree-sitter Code Intelligence** (Completed)
- **Phase 03 — SQLite Persistent Indexing & Cross-File Relationships** (Completed)
- **Phase 04 — Hybrid Retrieval & Basic RAG** (Completed; automated evaluation & cross-platform CI verified)
- **Phase 05 — VS Code Source Navigation** (Completed; automated navigation, contract, bridge & Webview tests verified)
- **Phase 06 — Google ADK & Agent Orchestration** (Implemented; ADK sidecar, Ollama provider, 9 narrow tools, `AgentCard`, automated CI & bundle checks verified; live VS Code `F5` Electron walkthrough pending)
- **Phase 07 — Unified Conversation & Personality** (Implemented; unified `ConversationManager`, SQLite v4 session persistence, 5 personality modes, bounded contextual humour, `ConversationCard`, and automated tests; live VS Code `F5` Electron walkthrough pending)
- **Phase 08 — Local Voice Interaction** (Implemented; `@moonshine-ai/moonshine-wasm@0.1.6` MIT STT + MIT G2P/Kokoro + fast offline OS WAV TTS, VAD + push-to-talk, editable transcript confirmation, host capture fallback, output device routing, barge-in interruption, and unified `ConversationManager` integration; live VS Code `F5` Electron audio walkthrough pending)
- **Phase 09 — Memory & Investigation Continuity** (Implemented; SQLite v5 investigation memory, workspace/SHA-256/index-version stale validation, live `retrievePreviousInvestigation` recall, approved notes, project summaries, retention pruning, optional external research provider abstraction, and `MemoryCard`; live VS Code `F5` walkthrough pending)
- **Phase 10 — Advanced Codebase Intelligence** (Implemented; SQLite v6 `architecture_nodes`/`architecture_edges`, JS/TS React/Express/SQL-ORM & Java Spring Boot cross-layer tracing, `CodebaseAnalyzer` call hierarchy/import graph/change impact/selection analysis, opt-in local embeddings & semantic reranking with 7-strategy comparison benchmarks, `IntelligenceCard`, `hive.traceFeature`, and `hive.analyzeImpact`; live VS Code `F5` walkthrough pending)
- **Phase 10A — Fast Cross-Layer Investigation Intelligence** (Implemented; mutation-invalidated `IndexedRepositorySnapshot` cache, typed `InvestigationPlanner`, `CompactContextBuilder`, progressive deterministic-first `FastInvestigationEngine`, `ExactPathAcc=1.000 (49/49)` / `CachedSym p95=0.24ms` / `WarmSnapshotTrace+Impact p95=0.11ms` on 54-task benchmark; live VS Code `F5` walkthrough pending)
- **Phase 10B — Evidence Reliability, Verifiable Answers & Code Presentation** (Implemented; `EvidenceValidator`, claim-to-evidence verification, `VERIFIED`/`INFERRED`/`UNVERIFIED`/`STALE` indicators, CSP-safe `CodeEvidenceBlock`, clickable `ExecutionFlowTrace`, 6-section progressive `VerifiableAnswerView`, `SupportAcc=1.000 (54/54)` & `CodeBlock Render p95=4.69ms`; live VS Code `F5` walkthrough pending)
