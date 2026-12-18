import type { Database } from "node-sqlite3-wasm";
import { HiveError } from "../logging/logger.js";
import type { Logger } from "../logging/logger.js";

export interface MigrationDefinition {
  readonly version: number;
  readonly name: string;
  readonly statements: readonly string[];
}

export const LATEST_SCHEMA_VERSION = 6;

export const SCHEMA_MIGRATIONS: readonly MigrationDefinition[] = [
  {
    version: 1,
    name: "initial_hive_index_schema",
    statements: [
      `CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        root_path TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,

      `CREATE TABLE IF NOT EXISTS files (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        path TEXT NOT NULL UNIQUE,
        relative_path TEXT NOT NULL,
        language TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        mtime_ms REAL NOT NULL,
        content_hash TEXT NOT NULL,
        parser_status TEXT NOT NULL,
        indexed_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_files_workspace_rel ON files(workspace_id, relative_path);`,
      `CREATE INDEX IF NOT EXISTS idx_files_language ON files(language);`,
      `CREATE INDEX IF NOT EXISTS idx_files_hash ON files(content_hash);`,

      `CREATE TABLE IF NOT EXISTS symbols (
        id TEXT PRIMARY KEY,
        file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        start_line INTEGER NOT NULL,
        start_column INTEGER NOT NULL,
        end_line INTEGER NOT NULL,
        end_column INTEGER NOT NULL,
        parent_symbol_id TEXT,
        language TEXT NOT NULL,
        signature TEXT,
        parser_status TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_symbols_file ON symbols(file_id);`,
      `CREATE INDEX IF NOT EXISTS idx_symbols_workspace ON symbols(workspace_id);`,
      `CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(name);`,
      `CREATE INDEX IF NOT EXISTS idx_symbols_kind ON symbols(kind);`,
      `CREATE INDEX IF NOT EXISTS idx_symbols_parent ON symbols(parent_symbol_id);`,

      `CREATE TABLE IF NOT EXISTS imports (
        id TEXT PRIMARY KEY,
        file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        specifier TEXT NOT NULL,
        raw_statement TEXT NOT NULL,
        start_line INTEGER NOT NULL,
        start_column INTEGER NOT NULL,
        end_line INTEGER NOT NULL,
        end_column INTEGER NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_imports_file ON imports(file_id);`,
      `CREATE INDEX IF NOT EXISTS idx_imports_specifier ON imports(specifier);`,

      `CREATE TABLE IF NOT EXISTS exports (
        id TEXT PRIMARY KEY,
        file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        raw_statement TEXT NOT NULL,
        start_line INTEGER NOT NULL,
        start_column INTEGER NOT NULL,
        end_line INTEGER NOT NULL,
        end_column INTEGER NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_exports_file ON exports(file_id);`,
      `CREATE INDEX IF NOT EXISTS idx_exports_name ON exports(name);`,

      `CREATE TABLE IF NOT EXISTS relationships (
        id TEXT PRIMARY KEY,
        file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        source_symbol_id TEXT NOT NULL REFERENCES symbols(id) ON DELETE CASCADE,
        target_symbol_id TEXT REFERENCES symbols(id) ON DELETE CASCADE,
        target_name TEXT NOT NULL,
        relationship_type TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_relationships_file ON relationships(file_id);`,
      `CREATE INDEX IF NOT EXISTS idx_relationships_source ON relationships(source_symbol_id);`,
      `CREATE INDEX IF NOT EXISTS idx_relationships_target ON relationships(target_symbol_id);`,
      `CREATE INDEX IF NOT EXISTS idx_relationships_type ON relationships(relationship_type);`,

      `CREATE TABLE IF NOT EXISTS indexing_metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,

      `CREATE VIRTUAL TABLE IF NOT EXISTS symbols_fts USING fts5(
        symbol_id UNINDEXED,
        name,
        signature,
        file_path,
        kind UNINDEXED
      );`,
    ],
  },
  {
    version: 2,
    name: "cross_file_relationships_v2",
    statements: [
      `ALTER TABLE imports ADD COLUMN imported_name TEXT;`,
      `ALTER TABLE imports ADD COLUMN local_name TEXT;`,
      `ALTER TABLE imports ADD COLUMN import_kind TEXT;`,

      `ALTER TABLE exports ADD COLUMN local_name TEXT;`,
      `ALTER TABLE exports ADD COLUMN export_kind TEXT;`,
      `ALTER TABLE exports ADD COLUMN source_specifier TEXT;`,

      `CREATE TABLE IF NOT EXISTS symbol_references (
        id TEXT PRIMARY KEY,
        file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        source_symbol_id TEXT REFERENCES symbols(id) ON DELETE CASCADE,
        target_name TEXT NOT NULL,
        qualifier_name TEXT,
        reference_kind TEXT NOT NULL,
        start_line INTEGER NOT NULL,
        start_column INTEGER NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_symbol_refs_file ON symbol_references(file_id);`,
      `CREATE INDEX IF NOT EXISTS idx_symbol_refs_target ON symbol_references(target_name);`,

      `CREATE TABLE relationships_v2 (
        id TEXT PRIMARY KEY,
        file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        source_symbol_id TEXT REFERENCES symbols(id) ON DELETE CASCADE,
        target_symbol_id TEXT REFERENCES symbols(id) ON DELETE CASCADE,
        target_file_id TEXT REFERENCES files(id) ON DELETE CASCADE,
        target_name TEXT NOT NULL,
        relationship_type TEXT NOT NULL,
        resolution_status TEXT NOT NULL DEFAULT 'confirmed',
        confidence REAL NOT NULL DEFAULT 1.0,
        start_line INTEGER,
        start_column INTEGER
      );`,
      `INSERT INTO relationships_v2 (
        id, file_id, workspace_id, source_symbol_id, target_symbol_id,
        target_file_id, target_name, relationship_type, resolution_status, confidence,
        start_line, start_column
      )
      SELECT id, file_id, workspace_id, source_symbol_id, target_symbol_id,
             file_id, target_name, relationship_type, 'confirmed', 1.0,
             NULL, NULL
      FROM relationships;`,
      `DROP TABLE relationships;`,
      `ALTER TABLE relationships_v2 RENAME TO relationships;`,

      `CREATE INDEX IF NOT EXISTS idx_relationships_file ON relationships(file_id);`,
      `CREATE INDEX IF NOT EXISTS idx_relationships_source ON relationships(source_symbol_id);`,
      `CREATE INDEX IF NOT EXISTS idx_relationships_target ON relationships(target_symbol_id);`,
      `CREATE INDEX IF NOT EXISTS idx_relationships_target_file ON relationships(target_file_id);`,
      `CREATE INDEX IF NOT EXISTS idx_relationships_type ON relationships(relationship_type);`,
      `CREATE INDEX IF NOT EXISTS idx_relationships_status ON relationships(resolution_status);`,
    ],
  },
  {
    version: 3,
    name: "preserve_relationships_on_target_delete_v3",
    statements: [
      `CREATE TABLE relationships_v3 (
        id TEXT PRIMARY KEY,
        file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
        source_symbol_id TEXT REFERENCES symbols(id) ON DELETE CASCADE,
        target_symbol_id TEXT REFERENCES symbols(id) ON DELETE SET NULL,
        target_file_id TEXT REFERENCES files(id) ON DELETE SET NULL,
        target_name TEXT NOT NULL,
        relationship_type TEXT NOT NULL,
        resolution_status TEXT NOT NULL DEFAULT 'confirmed',
        confidence REAL NOT NULL DEFAULT 1.0,
        start_line INTEGER,
        start_column INTEGER
      );`,
      `INSERT INTO relationships_v3 (
        id, file_id, workspace_id, source_symbol_id, target_symbol_id,
        target_file_id, target_name, relationship_type, resolution_status, confidence,
        start_line, start_column
      )
      SELECT id, file_id, workspace_id, source_symbol_id, target_symbol_id,
             target_file_id, target_name, relationship_type, resolution_status, confidence,
             start_line, start_column
      FROM relationships;`,
      `DROP TABLE relationships;`,
      `ALTER TABLE relationships_v3 RENAME TO relationships;`,
      `CREATE INDEX IF NOT EXISTS idx_relationships_file ON relationships(file_id);`,
      `CREATE INDEX IF NOT EXISTS idx_relationships_source ON relationships(source_symbol_id);`,
      `CREATE INDEX IF NOT EXISTS idx_relationships_target ON relationships(target_symbol_id);`,
      `CREATE INDEX IF NOT EXISTS idx_relationships_target_file ON relationships(target_file_id);`,
      `CREATE INDEX IF NOT EXISTS idx_relationships_type ON relationships(relationship_type);`,
      `CREATE INDEX IF NOT EXISTS idx_relationships_status ON relationships(resolution_status);`,
    ],
  },
  {
    version: 4,
    name: "conversation_sessions_v4",
    statements: [
      `CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        workspace_id TEXT,
        workspace_name TEXT NOT NULL,
        title TEXT NOT NULL,
        personality_mode TEXT NOT NULL,
        humour_level TEXT NOT NULL,
        active_context_json TEXT,
        pinned_refs_json TEXT NOT NULL,
        investigation_state_json TEXT,
        rolling_humour_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_conversations_updated ON conversations(updated_at DESC);`,
      `CREATE TABLE IF NOT EXISTS conversation_messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        role TEXT NOT NULL,
        modality TEXT NOT NULL DEFAULT 'text',
        content TEXT NOT NULL,
        personality_mode TEXT NOT NULL,
        investigation_mode TEXT NOT NULL,
        evidence_json TEXT NOT NULL,
        status TEXT NOT NULL,
        error_message TEXT,
        created_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_conv_messages_session_seq ON conversation_messages(session_id, seq);`,
    ],
  },
  {
    version: 5,
    name: "investigation_memory_continuity_v5",
    statements: [
      `CREATE TABLE IF NOT EXISTS project_summaries (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL UNIQUE,
        workspace_name TEXT NOT NULL,
        summary_text TEXT NOT NULL,
        architecture_notes TEXT NOT NULL,
        key_modules_json TEXT NOT NULL,
        index_version TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE TABLE IF NOT EXISTS investigations (
        id TEXT PRIMARY KEY,
        session_id TEXT,
        workspace_id TEXT NOT NULL,
        workspace_name TEXT NOT NULL,
        workspace_roots_json TEXT NOT NULL,
        goal TEXT NOT NULL,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        progress_summary TEXT NOT NULL,
        completed_steps_json TEXT NOT NULL,
        findings_summary TEXT NOT NULL,
        insufficient_evidence INTEGER NOT NULL DEFAULT 0,
        clarification_required INTEGER NOT NULL DEFAULT 0,
        clarification_prompt TEXT,
        index_version TEXT,
        runtime TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_resumed_at TEXT
      );`,
      `CREATE INDEX IF NOT EXISTS idx_investigations_workspace_updated ON investigations(workspace_id, updated_at DESC);`,
      `CREATE INDEX IF NOT EXISTS idx_investigations_updated ON investigations(updated_at DESC);`,
      `CREATE TABLE IF NOT EXISTS investigation_sources (
        id TEXT PRIMARY KEY,
        investigation_id TEXT NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
        root_id TEXT,
        root_name TEXT,
        relative_path TEXT NOT NULL,
        absolute_path TEXT,
        symbol_name TEXT,
        symbol_kind TEXT,
        start_line INTEGER NOT NULL,
        end_line INTEGER NOT NULL,
        file_hash TEXT,
        index_version TEXT,
        snippet_preview TEXT NOT NULL,
        essential INTEGER NOT NULL DEFAULT 1,
        validation_status TEXT NOT NULL DEFAULT 'valid',
        stale_reason TEXT,
        validated_start_line INTEGER,
        validated_end_line INTEGER,
        validated_symbol_name TEXT,
        current_file_hash TEXT
      );`,
      `CREATE INDEX IF NOT EXISTS idx_inv_sources_investigation ON investigation_sources(investigation_id);`,
      `CREATE TABLE IF NOT EXISTS investigation_tool_runs (
        id TEXT PRIMARY KEY,
        investigation_id TEXT NOT NULL REFERENCES investigations(id) ON DELETE CASCADE,
        seq INTEGER NOT NULL,
        tool_name TEXT NOT NULL,
        args_summary TEXT NOT NULL,
        result_summary TEXT NOT NULL,
        ok INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_inv_tool_runs_investigation ON investigation_tool_runs(investigation_id, seq);`,
      `CREATE TABLE IF NOT EXISTS memory_notes (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        investigation_id TEXT REFERENCES investigations(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        approved_by_user INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_memory_notes_workspace ON memory_notes(workspace_id, updated_at DESC);`,
      `CREATE TABLE IF NOT EXISTS investigation_research (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        investigation_id TEXT REFERENCES investigations(id) ON DELETE SET NULL,
        query TEXT NOT NULL,
        source_title TEXT NOT NULL,
        source_url TEXT NOT NULL,
        snippet TEXT NOT NULL,
        retrieved_at TEXT NOT NULL,
        published_at TEXT,
        origin TEXT NOT NULL DEFAULT 'external_research'
      );`,
      `CREATE INDEX IF NOT EXISTS idx_inv_research_workspace ON investigation_research(workspace_id, retrieved_at DESC);`,
    ],
  },
  {
    version: 6,
    name: "architecture_graph_v6",
    statements: [
      `CREATE TABLE IF NOT EXISTS architecture_nodes (
        id TEXT PRIMARY KEY,
        file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        workspace_id TEXT NOT NULL,
        symbol_id TEXT REFERENCES symbols(id) ON DELETE SET NULL,
        layer TEXT NOT NULL,
        framework TEXT NOT NULL,
        name TEXT NOT NULL,
        route_method TEXT,
        route_path TEXT,
        table_or_entity TEXT,
        metadata_json TEXT NOT NULL,
        start_line INTEGER NOT NULL,
        end_line INTEGER NOT NULL,
        evidence_snippet TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_arch_nodes_file ON architecture_nodes(file_id);`,
      `CREATE INDEX IF NOT EXISTS idx_arch_nodes_layer_name ON architecture_nodes(layer, name);`,
      `CREATE INDEX IF NOT EXISTS idx_arch_nodes_route ON architecture_nodes(route_path);`,
      `CREATE TABLE IF NOT EXISTS architecture_edges (
        id TEXT PRIMARY KEY,
        workspace_id TEXT NOT NULL,
        source_file_id TEXT NOT NULL REFERENCES files(id) ON DELETE CASCADE,
        source_node_id TEXT REFERENCES architecture_nodes(id) ON DELETE SET NULL,
        source_symbol_id TEXT,
        target_file_id TEXT REFERENCES files(id) ON DELETE SET NULL,
        target_node_id TEXT REFERENCES architecture_nodes(id) ON DELETE SET NULL,
        target_symbol_id TEXT,
        edge_kind TEXT NOT NULL,
        certainty TEXT NOT NULL,
        confidence REAL NOT NULL,
        reason TEXT NOT NULL,
        evidence_line INTEGER NOT NULL,
        evidence_snippet TEXT NOT NULL
      );`,
      `CREATE INDEX IF NOT EXISTS idx_arch_edges_source_file ON architecture_edges(source_file_id);`,
      `CREATE INDEX IF NOT EXISTS idx_arch_edges_target_file ON architecture_edges(target_file_id);`,
      `CREATE INDEX IF NOT EXISTS idx_arch_edges_kind ON architecture_edges(edge_kind);`,
    ],
  },
];

export function getAppliedSchemaVersion(db: Database): number {
  const tableRows = db.all(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'"
  );
  if (tableRows.length === 0) {
    return 0;
  }

  const rows = db.all("SELECT MAX(version) AS max_version FROM schema_migrations");
  const raw = rows[0]?.["max_version"];
  return typeof raw === "number" ? raw : 0;
}

export function applyMigrations(
  db: Database,
  logger: Logger,
  migrations: readonly MigrationDefinition[] = SCHEMA_MIGRATIONS
): number {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
  );`);

  const currentVersion = getAppliedSchemaVersion(db);
  const sorted = [...migrations].sort((a, b) => a.version - b.version);

  const maxKnown = sorted.length > 0 ? (sorted[sorted.length - 1]?.version ?? 0) : 0;
  if (currentVersion > maxKnown) {
    throw new HiveError(
      "INVALID_SCHEMA_VERSION",
      `Database schema version ${currentVersion} is newer than supported version ${maxKnown}.`
    );
  }

  let appliedVersion = currentVersion;
  for (const migration of sorted) {
    if (migration.version <= currentVersion) {
      continue;
    }

    db.exec("BEGIN IMMEDIATE;");
    try {
      for (const sql of migration.statements) {
        db.exec(sql);
      }
      const now = new Date().toISOString();
      db.run(
        "INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)",
        [migration.version, migration.name, now]
      );
      db.run(
        `INSERT INTO indexing_metadata (key, value, updated_at)
         VALUES ('schema_version', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        [String(migration.version), now]
      );
      db.exec("COMMIT;");
      appliedVersion = migration.version;
      logger.info("Applied SQLite schema migration", {
        version: migration.version,
        name: migration.name,
      });
    } catch (error) {
      try {
        if (db.inTransaction) {
          db.exec("ROLLBACK;");
        }
      } catch {
        // Ignore rollback failure when underlying handle already aborted.
      }
      throw new HiveError(
        "MIGRATION_FAILED",
        `Migration v${migration.version} (${migration.name}) failed: ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }

  return appliedVersion;
}
