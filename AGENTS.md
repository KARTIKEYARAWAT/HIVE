# AGENTS.md — HIVE 3.0 Engineering Instructions

This document defines the persistent architectural rules, engineering standards, and operational guardrails for every contributor and AI agent working on **HIVE 3.0**. It must be maintained alongside `HIVE_PROJECT_STATUS.md` in every phase.

---

## 1. HIVE Product Vision

HIVE is an open-source, free-to-use, local-first AI coding companion for Visual Studio Code.

HIVE exists to:
- Understand a developer's codebase locally.
- Retrieve relevant symbols and code slices with precision.
- Trace features across application layers.
- Explain implementation with concrete source evidence.
- Resume previous investigations across sessions.
- Eventually support unified voice and text conversations locally.

**HIVE is not a generic chatbot.** Every feature must serve grounded codebase comprehension, architectural traceability, and local-first developer autonomy.

---

## 2. Technology Decisions

### Active Stack (Phase 10)
- **Phase 04 — Hybrid Retrieval & Basic RAG**: Implemented (`src/retrieval/`, Ripgrep + SQLite FTS5 + Tree-sitter symbols + cross-file relationships).
- **Phase 05 — VS Code Source Navigation**: Implemented (`src/extension/navigationService.ts`, `hive.navigateToSymbol`, `hive.searchCode` QuickPick, clickable `SearchCard` evidence results).
- **Phase 06 — Google ADK & Agent Orchestration**: Implemented via an isolated TypeScript ESM sidecar (`src/agent/adkSidecarEntry.ts` -> `dist/adk-sidecar.mjs` using `@google/adk@2.6.0` + `zod@4.6.7`), local `OllamaModelProvider`, narrow typed `HiveToolRegistry`, `InvestigationCoordinator`, `AgentCard`, and `hive.investigate`.
- **Phase 07 — Unified Conversation & Personality**: Implemented (`src/conversation/conversationManager.ts`, `src/conversation/personalityEngine.ts`, `src/storage/conversationStore.ts` SQLite schema v4 `conversations` + `conversation_messages`, `ConversationCard`, `hive.newConversation`, `hive.switchPersonality`, 5 personality modes, and bounded contextual humour).
- **Phase 08 — Local Voice Interaction**: Implemented (`src/voice/` + `src/webview/voice/webAudioEngine.ts` + `VoiceControls`, `@moonshine-ai/moonshine-wasm@0.1.6` MIT STT/G2P + disk asset cache, RMS/pre-roll VAD, Web Audio API playback & `setSinkId` device selection, cross-platform host mic/WAV fallback for restricted VS Code Webview `Permissions-Policy`, speech interruption, `hive.toggleVoiceCapture`, `hive.stopVoice`, wired straight into unified `ConversationManager` with `modality: "voice"`).
- **Phase 09 — Memory & Investigation Continuity**: Implemented (`src/memory/`, `src/storage/memoryStore.ts` SQLite schema v5 separate tables `project_summaries`, `investigations`, `investigation_sources`, `investigation_tool_runs`, `memory_notes`, `investigation_research`, live workspace & SHA-256 hash & index-version source revalidation, `retrievePreviousInvestigation` tool lookup, `MemoryCard`, optional `ExternalResearchProvider` disabled by default, retention pruning, `hive.resumeInvestigation`, and `hive.clearMemoryHistory`).
- **Phase 10 — Advanced Codebase Intelligence**: Implemented (`src/analysis/codebaseAnalyzer.ts`, `src/storage/architectureExtractor.ts` SQLite schema v6 `architecture_nodes` + `architecture_edges`, JS/TS React+Express+SQL/ORM & Java Spring Boot Controller->Service->Repository->Entity tracing, call hierarchy, import/dependency graph, change impact + test discovery with explicit completeness limits, selection analysis, opt-in local embeddings & reranking in `src/retrieval/semanticReranker.ts`, `IntelligenceCard`, `hive.traceFeature`, and `hive.analyzeImpact`).
- **Phase 10A — Fast Cross-Layer Investigation Intelligence**: Implemented (`src/analysis/investigationPlanner.ts`, `src/analysis/compactContextBuilder.ts`, `src/analysis/fastInvestigationEngine.ts`, mutation-invalidated `IndexedRepositorySnapshot` cache in `HiveIndexRepository`, deterministic-first progressive tracing wired into `InvestigationCoordinator`, configurable simple/multi-file/complex SHA-256-tagged context budgets, and a reproducible 54-task investigation benchmark).
- **Phase 10B — Evidence Reliability, Verifiable Answers & Code Presentation**: Implemented (`src/analysis/evidenceValidation.ts` `EvidenceValidator` + claim grounding with `VERIFIED` / `INFERRED` / `UNVERIFIED` / `STALE` statuses, `CodeEvidenceBlock.tsx`, `ExecutionFlowTrace.tsx`, `VerifiableAnswerView.tsx`, CSP-safe `syntaxHighlight.tsx`, `analysis:verifiableInvestigate` / `analysis:revalidateEvidence` bridge contracts, and 54-case grounding + Webview security tests).
- **VS Code Extension Host**: TypeScript (`strict: true`, ES2022 target, CJS bundle for VS Code).
- **Webview UI**: React 19 + Tailwind CSS v3 (clean VS Code theme CSS variable integration).
- **Bundler**: `esbuild` (`esbuild.config.mjs` building `dist/extension.js`, `dist/adk-sidecar.mjs`, `dist/webview.js`, `dist/webview.css`, and copying `dist/wasm/*.wasm`, `dist/node-sqlite3-wasm.wasm`, `dist/voice/moonshine-wasm/*`, `dist/bin/<platform-arch>/rg(.exe)`).
- **Speech & Audio**: `@moonshine-ai/moonshine-wasm` (`0.1.6`, MIT) for on-device Moonshine STT + MIT G2P / Kokoro (`Apache-2.0`), plus fast offline OS WAV synthesis (`System.Speech` / `say` / Linux speech CLI) and Web Audio API playback.
- **Agent Orchestration**: `@google/adk` (`2.6.0`) + `zod` (`4.6.7`) isolated inside `dist/adk-sidecar.mjs` (`ELECTRON_RUN_AS_NODE=1` / Node child process) communicating over strict stdio NDJSON with host tool permission checks.
- **Syntax Parsing**: `web-tree-sitter` (`0.25.10` WASM runtime) + `@vscode/tree-sitter-wasm` (`0.3.1` prebuilt `.wasm` grammars).
- **Local Storage**: `node-sqlite3-wasm` (`0.8.61` file-backed WASM SQLite with FTS5).
- **Text Search**: `@vscode/ripgrep` (`1.18.0` bundling `ripgrep 15.0.0`).
- **Testing**: `Vitest` (+ `jsdom` and `@testing-library/react` for Webview tests).
- **Linting & Type Checking**: ESLint (flat config) + `tsc --noEmit`.
- **CI**: GitHub Actions (`.github/workflows/ci.yml`).

### Planned Future Integrations (Do Not Introduce Prematurely)
- Future opt-in remote research plugins, LSP semantic type resolution, and IDE multi-pane UX enhancements (not started in Phase 09).

---

## 3. Architecture Boundaries

Strict separation of responsibilities is mandatory:

| Layer | Directory | Allowed Dependencies | Responsibility |
| --- | --- | --- | --- |
| **Message Contracts** | `src/contracts/` | Pure TypeScript only | Typed Webview <-> Extension message unions (`retrieval:*`, `navigation:*`), protocol version, runtime parsers/guards. |
| **Logging** | `src/logging/` | `src/contracts/` | Structured log entries, log levels, error serialization, `LogSink` abstraction. |
| **Configuration** | `src/config/` | `src/contracts/` | Pure settings schema, defaults, and normalization/validation. |
| **Core Business Logic** | `src/core/` | `contracts`, `logging`, `config` | Pure domain services (`HiveService`, `MessageRouter`) with zero `vscode` or DOM imports. |
| **Workspace Scanner** | `src/workspace/` | Node `fs/promises`, `path`, `contracts`, `logging` | Discovery, filtering, language detection, metadata inspection, debounced watch coordination, scan scheduling, progress & cancellation. Zero `vscode` or DOM imports. |
| **Syntax Parser** | `src/parser/` | `web-tree-sitter`, Node `fs/promises`, `path`, `contracts`, `logging` | WASM Tree-sitter runtime, language adapters, symbol extraction, syntax error recovery, incremental diff/parsing. Zero `vscode` or DOM imports. |
| **Persistent Storage** | `src/storage/` | `node-sqlite3-wasm`, Node `fs`/`crypto`/`path`, `contracts`, `logging`, `workspace`, `parser` | Versioned SQLite schema (v1–v6), migrations, prepared-statement repositories (`HiveIndexRepository`, `ConversationStore`, `InvestigationMemoryStore`), SHA-256 incremental indexing, cross-file & framework architecture extraction, backup/corruption recovery. Zero `vscode` or DOM imports. |
| **Codebase Intelligence** | `src/analysis/` | `contracts`, `logging`, `storage`, `workspace` | Deterministic call hierarchy, bounded import graphs, cross-layer React/Express/Spring tracing, change impact + test discovery, and selected-code analysis (`CodebaseAnalyzer`). Zero `vscode` or DOM imports. |
| **Investigation Memory** | `src/memory/` | Node `crypto`, `fs/promises`, `path`, `contracts`, `logging`, `storage`, `workspace` | Separate workspace-linked investigation continuity (`InvestigationMemoryManager`), SHA-256/index-version/symbol source revalidation, stale evidence detection, approved notes, project summaries, retention, and optional `ExternalResearchProvider` abstraction. Zero `vscode` or DOM imports. |
| **Hybrid Retrieval** | `src/retrieval/` | Node `child_process`/`fs`/`path`, `contracts`, `logging`, `workspace`, `parser`, `storage` | Query normalization/classification, Ripgrep + FTS5 + symbol + relationship retrieval, ranking, deduplication, token-aware RAG context assembly. Zero `vscode` or DOM imports. |
| **Navigation Service** | `src/extension/navigationService.ts` | `vscode`, Node `fs/promises`/`path`, `contracts`, `logging`, `storage`, `workspace` | Validated workspace-contained navigation, stable workspace root identifiers (`rootId`), sensitive-file and symlink boundary protection, live symbol revalidation, stale range clamping, and VS Code editor navigation adapters. |
| **Agent Orchestration** | `src/agent/` | `@google/adk` (`adkSidecarEntry.ts` only), `zod`, Node `child_process`/`fs`/`path`, `contracts`, `logging`, `workspace`, `storage`, `retrieval` | Model providers (`Ollama`, `Mock`), isolated ADK sidecar & direct runtimes, 9 narrow permission-checked HIVE tools, graph workflows, `InvestigationCoordinator`, streaming trace steps, and cancellation. Zero `vscode` or DOM imports. |
| **Conversation & Personality** | `src/conversation/` | Node `crypto`, `contracts`, `logging`, `storage`, `agent` | Unified multi-turn `ConversationManager` (shared text/voice store), follow-up & editor-context assembly, 5 personality modes, contextual humour suppression, and rolling repetition checks. Zero `vscode` or DOM imports. |
| **Voice & Audio** | `src/voice/` | `@moonshine-ai/moonshine-wasm` (dynamically imported from `dist/voice/moonshine-wasm`), Node built-ins (`fs`, `path`, `url`, `child_process`, `os`, `crypto`), `contracts`, `logging` | Digital PCM/VAD/WAV processing, local Moonshine WASM STT & Kokoro TTS + disk cache, fast local OS WAV TTS, host microphone capture fallback, and `VoiceManager` wired cleanly to `ConversationManager`. Zero `vscode` or DOM imports. |
| **Extension Host Adapters** | `src/extension/` & `src/extension.ts` | `vscode`, Node built-ins, `agent`, `analysis`, `conversation`, `voice`, `memory`, `core`, `workspace`, `parser`, `storage`, `retrieval`, `logging`, `config`, `contracts` | Activation, commands (`hive.searchCode`, `hive.navigateToSymbol`, `hive.investigate`, `hive.newConversation`, `hive.switchPersonality`, `hive.toggleVoiceCapture`, `hive.stopVoice`, `hive.resumeInvestigation`, `hive.clearMemoryHistory`, `hive.traceFeature`, `hive.analyzeImpact`, etc.), `OutputChannel`, VS Code settings/watcher adapters, `WebviewViewProvider`. |
| **Webview UI** | `src/webview/` | React, browser DOM, Web Audio API, `src/contracts/`, pure `src/voice/audioProcessing.ts` | Presentation components (`WorkspaceCard`, `ScanSummaryCard`, clickable `SearchCard`, `IntelligenceCard`, `ConversationCard`, `VoiceControls`, `AgentCard`, `MemoryCard`), `WebviewAudioEngine`, and `acquireVsCodeApi()` transport wrapper. |

### Hard Boundary Rules
1. `src/analysis/`, `src/memory/`, `src/voice/`, `src/conversation/`, `src/agent/`, `src/core/`, `src/workspace/`, `src/parser/`, `src/storage/`, `src/retrieval/`, `src/contracts/`, `src/config/`, and `src/logging/` **must never import `vscode` or DOM APIs**.
2. `@google/adk` must stay isolated inside `src/agent/adkSidecarEntry.ts` (`dist/adk-sidecar.mjs`) and must never be bundled into `dist/extension.js`.
3. `src/webview/` **must never import `vscode` or Node built-ins**.
4. Cross-boundary communication between Extension Host and Webview must pass exclusively through `src/contracts/messages.ts` and be validated at runtime via `parseWebviewMessage` / `isExtensionMessage`.

---

## 4. Coding Conventions

- Keep modules small, focused, and strictly typed (`noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`).
- Prefer explicit type imports (`import type { ... }`) and discriminated unions over loose objects or `any`.
- Avoid premature abstractions, wrapper bloat, and unnecessary runtime dependencies.
- Keep UI clean, minimal, and native to VS Code using `--vscode-*` theme tokens. Avoid excessive gradients, decorative graphics, and heavy UI component libraries.
- Preserve existing comments and documentation unless modifying the documented behavior.

---

## 5. Testing Requirements

Every phase must include automated verification covering:
- Runtime message validation (valid and invalid/malformed payloads).
- Core business logic and error-handling paths.
- Extension host lifecycle, command registration, Webview HTML/CSP generation, and bridge round-trips.
- Webview rendering and bridge behavior in `jsdom`.
- Passing `npm run lint`, `npm run typecheck`, `npm test`, and `npm run build` before completion.

---

## 6. Security Principles

- **Local-First by Default**: Never exfiltrate source code, workspace paths, or telemetry to external services without explicit user action and phase approval. Restrict `hive.llm.endpoint` to loopback hosts (`127.0.0.1`, `localhost`, `::1`) unless the user explicitly enables `application`-scoped `hive.llm.allowRemoteEndpoint`.
- **Isolated Sidecar Boundary**: Spawn `dist/adk-sidecar.mjs` with `ELECTRON_RUN_AS_NODE=1` only inside Electron hosts, keep all filesystem/SQLite/navigation access inside the Extension Host, and enforce `O_NOFOLLOW` + canonical `realpath` + `maxFileSizeKb` checks on every tool read.
- **Strict Webview CSP**: Enforce `default-src 'none'`, nonce-scoped scripts, `media-src blob: ${cspSource};` for local WAV playback only, and `localResourceRoots` restricted to `dist/`. Never allow `unsafe-inline` scripts or remote script sources.
- **Untrusted Message Boundary**: Treat all `webview.onDidReceiveMessage` payloads as untrusted input. Validate protocol version, message type, payload fields, and command allowlists (`ALLOWED_BRIDGE_COMMANDS`) before execution.
- **Command Allowlisting**: Only explicitly allowlisted bridge commands may be invoked from the Webview.

---

## 7. Phase Execution Rules

- Work strictly within the active phase scope. **Do not start future phases early.**
- Inspect existing repository structure before modifying code; preserve working functionality.
- Do not create duplicate configuration files or redesign unrelated components.
- Update `HIVE_PROJECT_STATUS.md` and `AGENTS.md` (if rules/decisions evolve) at the end of every phase.
- After verification passes for a phase, commit and push the changes to GitHub using natural, human-style commit messages describing what was added or updated (avoid boilerplate prefixes like `Initial:`).

---

## 8. Dependency Approval Rules

- Do not add new runtime or dev dependencies without clear technical justification tied to the current phase.
- Keep Extension Host production dependencies minimal (extension host bundle should avoid heavy native/runtime packages until the phase that explicitly introduces them).
- Never introduce Python, databases, agent frameworks, cloud infrastructure, or voice libraries outside their designated phase.

---

## 9. Prohibition Against Fabricated Test Results

- **Never fabricate, extrapolate, or guess command, lint, typecheck, test, or build results.**
- Always run actual verification commands after the final edit and report exact observed outputs, pass/fail counts, and any limitations or skipped checks.
