# HIVE 3.0 — Project Status

## Current Phase
- **Phase 03 — SQLite Persistent Indexing** (Completed and verified)

## Completed Work
- **Phase 00**: Extension host foundation, React 19 + Tailwind CSS Webview, typed message bridge, structured logging, settings normalization, ESLint, Vitest, and GitHub Actions CI.
- **Phase 01**: Workspace discovery, language detection, sensitive/binary/oversized filtering, incremental stat reuse, cancellation/progress, debounced watchers, and `ScanScheduler`.
- **Phase 02**: Tree-sitter WASM syntax parsing (`web-tree-sitter@0.25.10` + `@vscode/tree-sitter-wasm@0.3.1`) with JS/JSX/TS/TSX, Java, and Python adapters, error recovery, and incremental parsing.
- **Phase 03**: Persistent incremental SQLite index in `src/storage/`:
  - File-backed WASM SQLite via `node-sqlite3-wasm@0.8.61` (with `ENABLE_FTS5` verified) and `dist/node-sqlite3-wasm.wasm` copied by `esbuild.config.mjs`.
  - Versioned schema (`v1`, `src/storage/migrations.ts`) covering `schema_migrations`, `workspaces`, `files`, `symbols`, `imports`, `exports`, `relationships`, `indexing_metadata`, and `symbols_fts` (FTS5).
  - Managed connection & fault handling (`src/storage/sqliteDatabase.ts`): PRAGMA tuning, `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK` transaction wrapper, pre-migration backups, `quick_check(1)` corruption quarantine + `.bak` restoration, and explicit lock/schema error propagation.
  - Prepared-statement repository (`src/storage/hiveIndexRepository.ts`) with batch inserts, `ON DELETE CASCADE` foreign keys, and duplicate-free transactional file replacement.
  - Incremental indexer (`src/storage/persistentIndexer.ts`) using `sizeBytes` + `mtimeMs` fast-path and SHA-256 `content_hash` verification to skip unchanged files across restarts, handle renames/deletions cleanly, and keep `indexing_metadata` accurate.
  - Wired into `src/extension.ts` using VS Code per-workspace `context.storageUri` (`hive-index.sqlite`).

## Existing Architecture
```text
src/
├── contracts/          # Pure TypeScript message schemas & runtime validators
├── config/             # Pure settings schema, defaults & normalization
├── logging/            # Structured logger, error types & sink abstraction
├── core/               # Pure domain services (HiveService, MessageRouter)
├── workspace/          # Workspace discovery, filtering, language detection, metadata, watching, scheduling
├── parser/             # WASM Tree-sitter runtime, language adapters, symbol extraction, incremental parsing
├── storage/            # SQLite connection, migrations, prepared-statement repository, incremental indexer
│   ├── hiveIndexRepository.ts
│   ├── migrations.ts
│   ├── persistentIndexer.ts
│   ├── sqliteDatabase.ts
│   └── types.ts
├── extension/          # VS Code API adapters (commands, settings, OutputChannel, FileSystemWatcher, WebviewViewProvider)
├── extension.ts        # Thin VS Code activation/deactivation entry point
└── webview/            # React 19 + Tailwind CSS sidebar UI
```

## Database Dependency & PRAGMA Evaluation
- **`node-sqlite3-wasm@0.8.61`** (MIT, zero external runtime dependencies): Chosen over `better-sqlite3` (native `.node` addon blocked by Windows Application Control `ERR_DLOPEN_FAILED` and Electron ABI coupling), `node:sqlite` (unavailable in VS Code `^1.90.0` Node 20 host), and `sql.js` (in-memory without true file-backed VFS).
- **Verified PRAGMA behavior on `node-sqlite3-wasm`**:
  - `PRAGMA foreign_keys = ON`: Supported and enabled (`1`).
  - `PRAGMA busy_timeout = 5000`: Supported (`timeout: 5000`).
  - `PRAGMA synchronous = NORMAL`: Supported.
  - `PRAGMA temp_store = MEMORY`: Supported.
  - `PRAGMA journal_mode = WAL`: Attempted, but `node-sqlite3-wasm`'s Node fd VFS lacks `-shm` mmap support and retains `journal_mode = 'delete'`.
  - `FTS5`: Compiled and verified (`sqlite_compileoption_used('ENABLE_FTS5') = 1`).

## Important Files
- `src/storage/migrations.ts`: Versioned DDL schema (`LATEST_SCHEMA_VERSION = 1`) and transactional migration runner.
- `src/storage/sqliteDatabase.ts`: Managed SQLite lifecycle, integrity checks, backups, corruption recovery, PRAGMA tuning.
- `src/storage/hiveIndexRepository.ts`: Prepared statements, batch inserts, FTS5 sync, cascade cleanup.
- `src/storage/persistentIndexer.ts`: SHA-256 content-hash incremental indexing and watch-event reconciliation.
- `esbuild.config.mjs`: Copies `node-sqlite3-wasm.wasm` beside `dist/extension.js`.

## Tests & Measured Indexing Performance
- `tests/storage/sqliteDatabase.test.ts` (`4` tests): Schema v1 + PRAGMAs + FTS5 + transaction rollback + FK enforcement, schema migrations (v1->v2, newer-version rejection, failed migration rollback), database corruption quarantine + backup recovery, and locked-database error surfacing.
- `tests/storage/persistentIndexer.test.ts` (`2` tests): Full lifecycle (initial indexing, DB close/reopen persistence across simulated VS Code restart, SHA-256 same-content hash skip, modification stale-symbol cleanup, rename reconciliation, deletion cleanup, duplicate event resilience, empty workspace, and 50-file benchmark).
- **Measured Benchmark** (`tests/storage/persistentIndexer.test.ts` on 50 TypeScript files):
  - 50-file cold index: `51ms`
  - 50-file warm unchanged sync: `3ms`
- Full suite: `14` test files, `45` tests passing.

## Commands to Build and Test
- `npm install`: Install dependencies.
- `npm run lint`: Run ESLint across the repository.
- `npm run typecheck`: Run strict TypeScript type-checking (`tsc --noEmit`).
- `npm test`: Run Vitest unit and integration tests.
- `npm run build`: Build production extension bundle, Webview bundle, Tailwind CSS, and copy WASM assets into `dist/`.

## Known Issues & Limitations
- `node-sqlite3-wasm` operates in `delete` journal mode rather than `WAL` mode because its WASM VFS does not implement `-shm` shared memory; multi-process concurrent writers are serialized via `busy_timeout` and `BEGIN IMMEDIATE` rather than WAL concurrent readers.
- Cross-file semantic call/reference edges are not yet resolved (`relationships` currently records intra-file `contains` symbol hierarchy; `imports` and `exports` tables store module edges for future retrieval).
- Retrieval queries, Ripgrep text search, embeddings, agents, and voice remain deferred to future phases.

## Next Phase
- **Phase 04**: Local search & retrieval engine (Ripgrep + FTS5 + structural context assembly — scope to be defined at Phase 04 kickoff).

## Outstanding Decisions
- Confirm Ripgrep binary distribution strategy (`@vscode/ripgrep` vs system `rg`) for Phase 04.
- Confirm whether FTS5 should index normalized snake_case / camelCase tokens via a custom tokenizer or query-time splitting in Phase 04.
