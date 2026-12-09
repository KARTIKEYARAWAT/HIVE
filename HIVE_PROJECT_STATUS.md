# HIVE 3.0 — Project Status

## Current Phase
- **Phases 00–03 Hardened & Verified** (Ready for Phase 04 — Local Search and Retrieval Engine)

## Completed Work
- **Phase 00**: Extension host foundation, React 19 + Tailwind CSS Webview, typed message bridge, structured logging, settings normalization, ESLint, Vitest, and GitHub Actions CI.
- **Phase 01**: Workspace discovery (`O(1)` directory queue, single-root & multi-root, Windows drive-letter path normalization), language detection, sensitive/binary/oversized filtering, incremental stat reuse, cancellation/progress, debounced watchers, and `ScanScheduler`.
- **Phase 02**: Tree-sitter WASM syntax parsing (`web-tree-sitter@0.25.10` + `@vscode/tree-sitter-wasm@0.3.1`, CommonJS bundling fix via `tree-sitter.cjs` alias in `esbuild.config.mjs`) with JS/JSX/TS/TSX, Java, and Python adapters, error recovery, incremental `tree.edit` parsing, bounded LRU tree cache (`maxCachedTrees = 128`), and structured extraction of import bindings, export bindings, heritage (`extends`/`implements`), and call/constructor references.
- **Phase 03**: Persistent incremental SQLite index in `src/storage/`:
  - File-backed WASM SQLite (`node-sqlite3-wasm@0.8.61`, `ENABLE_FTS5`), with `DELETE` journal mode verified and lock-safe `queryOne` draining (fixing `Statement.get()` shared-lock leak in `node-sqlite3-wasm`).
  - Versioned schema (`LATEST_SCHEMA_VERSION = 2`) covering `schema_migrations`, `workspaces`, `files`, `symbols`, `imports`, `exports`, `symbol_references`, `relationships` (with `target_file_id`, `resolution_status`, `confidence`, `start_line`, `start_column`), `indexing_metadata`, and `symbols_fts` (FTS5).
  - Managed connection & fault recovery (`src/storage/sqliteDatabase.ts`): PRAGMA tuning, `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK` transactions, verified `.bak` backups, `quick_check(1)` corruption quarantine + restoration, write serialization mutex, and graceful shutdown/interruption handling (`deactivate()` drain).
  - `CrossFileResolver` (`src/storage/crossFileResolver.ts`): Conservative cross-file import, re-export, inheritance, and call resolution across TS/JS/JSX/TSX, Python, and Java with `confirmed`, `ambiguous`, and `unresolved` confidence tracking and incremental dependent re-resolution without re-parsing untouched files.
- **Documentation & CI Hardening**:
  - Replaced placeholder `README.md` with complete product, architecture, command/setting, setup, and limitation documentation.
  - Added `windows-latest` + `ubuntu-latest` CI matrix and `npm run verify:bundle` packaged extension smoke test (`scripts/verify-packaged-bundle.mjs`).

## Existing Architecture
```text
src/
├── contracts/          # Pure TypeScript message schemas & runtime validators
├── config/             # Pure settings schema, defaults & normalization
├── logging/            # Structured logger, error types & sink abstraction
├── core/               # Pure domain services (HiveService, MessageRouter)
├── workspace/          # Workspace discovery, path normalization, filtering, language detection, metadata, watching, scheduling
├── parser/             # WASM Tree-sitter runtime, language adapters, structured imports/exports/references, LRU cache
├── storage/            # SQLite connection, v1->v2 migrations, repository, incremental indexer, CrossFileResolver
├── extension/          # VS Code API adapters (commands, settings, OutputChannel, FileSystemWatcher, WebviewViewProvider)
├── extension.ts        # Thin VS Code activation/deactivation entry point with async shutdown drain
└── webview/            # React 19 + Tailwind CSS sidebar UI
```

## Important Files
- `src/storage/migrations.ts`: Schema v1 + v2 (`cross_file_relationships_v2`) and transactional migration runner.
- `src/storage/sqliteDatabase.ts`: Managed SQLite lifecycle, integrity checks, verified backups, corruption recovery, PRAGMA tuning.
- `src/storage/hiveIndexRepository.ts`: Prepared statements, lock-safe `queryOne`, batch writes, FTS5 sync, cascade cleanup.
- `src/storage/crossFileResolver.ts`: Multi-language module/symbol resolution with `confirmed`/`ambiguous`/`unresolved` states.
- `src/storage/persistentIndexer.ts`: Write-serialized SHA-256 incremental indexing and shutdown-safe reconciliation.
- `esbuild.config.mjs`: Bundles extension (`tree-sitter.cjs` alias) and Webview, copies WASM assets to `dist/`.
- `scripts/verify-packaged-bundle.mjs`: Packaged `dist/extension.js` runtime smoke verification.
- `README.md`: Developer and architecture documentation.
- `.github/workflows/ci.yml`: Ubuntu + Windows CI pipeline.

## Commands to Build and Test
- `npm install`: Install dependencies.
- `npm run lint`: Run ESLint across the repository.
- `npm run typecheck`: Run strict TypeScript type-checking (`tsc --noEmit`).
- `npm test`: Run Vitest unit, integration, concurrency, cross-file, and Windows path tests.
- `npm run build`: Build production extension bundle, Webview bundle, Tailwind CSS, and copy WASM assets into `dist/`.
- `npm run verify:bundle`: Verify compiled `dist/extension.js`, WASM grammars, and SQLite persistence.

## Known Issues & Limitations
- `node-sqlite3-wasm` operates in `delete` journal mode rather than `WAL` because its Node VFS lacks `-shm` mmap support; concurrency relies on `busy_timeout`, drained statement queries, and serialized writes.
- Cross-file resolution handles static imports, barrel re-exports, inheritance, and direct/namespace/static calls; dynamic runtime dispatch and local variable type inference remain `unresolved` until future VS Code LSP integration.
- Live VS Code Electron GUI launch is not automated in CI; extension host integration uses `tests/mocks/vscode.ts` plus real `dist/extension.js` bundle execution via `scripts/verify-packaged-bundle.mjs`.
- Search retrieval (Ripgrep), local inference (Ollama), agent orchestration (Google ADK), and voice processing remain deferred to Phase 04+.

## Next Phase
- **Phase 04**: Local Search & Retrieval Engine (Ripgrep + FTS5 + structural context assembly — scope to be defined at Phase 04 kickoff).

## Outstanding Decisions
- Confirm Ripgrep binary distribution strategy (`@vscode/ripgrep` vs system `rg`) for Phase 04.
- Confirm whether FTS5 symbol search should split camelCase/snake_case tokens at query time or index time in Phase 04.
