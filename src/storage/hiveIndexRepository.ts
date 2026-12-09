import type { Statement } from "node-sqlite3-wasm";
import type { SupportedLanguage } from "../contracts/messages.js";
import type { ParserStatus, SymbolKind } from "../parser/types.js";
import type { ManagedSqliteConnection } from "./sqliteDatabase.js";
import type {
  StoredExportRecord,
  StoredFileRecord,
  StoredImportRecord,
  StoredRelationshipRecord,
  StoredSymbolRecord,
  StoredWorkspaceRecord,
} from "./types.js";

export interface ReplaceFileArtifactsInput {
  readonly file: StoredFileRecord;
  readonly symbols: readonly StoredSymbolRecord[];
  readonly imports: readonly StoredImportRecord[];
  readonly exports: readonly StoredExportRecord[];
  readonly relationships: readonly StoredRelationshipRecord[];
}

export interface RepositoryCounts {
  readonly workspaces: number;
  readonly files: number;
  readonly symbols: number;
  readonly imports: number;
  readonly exports: number;
  readonly relationships: number;
  readonly ftsRows: number;
}

/**
 * Prepared-statement repository encapsulating all SQLite reads and transactional writes.
 */
export class HiveIndexRepository {
  private readonly connection: ManagedSqliteConnection;
  private readonly stmts: {
    readonly upsertWorkspace: Statement;
    readonly getWorkspaceByRoot: Statement;
    readonly getFileByPath: Statement;
    readonly getFilesByWorkspace: Statement;
    readonly upsertFile: Statement;
    readonly touchFile: Statement;
    readonly deleteFileByPath: Statement;
    readonly deleteFtsForFile: Statement;
    readonly deleteSymbolsForFile: Statement;
    readonly deleteImportsForFile: Statement;
    readonly deleteExportsForFile: Statement;
    readonly deleteRelationshipsForFile: Statement;
    readonly insertSymbol: Statement;
    readonly insertFts: Statement;
    readonly insertImport: Statement;
    readonly insertExport: Statement;
    readonly insertRelationship: Statement;
    readonly upsertMetadata: Statement;
    readonly getMetadata: Statement;
  };
  private finalized = false;

  constructor(connection: ManagedSqliteConnection) {
    this.connection = connection;
    const db = connection.getDatabase();

    this.stmts = {
      upsertWorkspace: db.prepare(`
        INSERT INTO workspaces (id, name, root_path, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(root_path) DO UPDATE SET
          name = excluded.name,
          updated_at = excluded.updated_at
      `),
      getWorkspaceByRoot: db.prepare(
        "SELECT id, name, root_path, created_at, updated_at FROM workspaces WHERE root_path = ?"
      ),
      getFileByPath: db.prepare(`
        SELECT id, workspace_id, path, relative_path, language, size_bytes, mtime_ms,
               content_hash, parser_status, indexed_at
        FROM files
        WHERE path = ?
      `),
      getFilesByWorkspace: db.prepare(`
        SELECT id, workspace_id, path, relative_path, language, size_bytes, mtime_ms,
               content_hash, parser_status, indexed_at
        FROM files
        WHERE workspace_id = ?
      `),
      upsertFile: db.prepare(`
        INSERT INTO files (
          id, workspace_id, path, relative_path, language,
          size_bytes, mtime_ms, content_hash, parser_status, indexed_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(path) DO UPDATE SET
          workspace_id = excluded.workspace_id,
          relative_path = excluded.relative_path,
          language = excluded.language,
          size_bytes = excluded.size_bytes,
          mtime_ms = excluded.mtime_ms,
          content_hash = excluded.content_hash,
          parser_status = excluded.parser_status,
          indexed_at = excluded.indexed_at
      `),
      touchFile: db.prepare(`
        UPDATE files
        SET size_bytes = ?, mtime_ms = ?, indexed_at = ?
        WHERE id = ?
      `),
      deleteFileByPath: db.prepare("DELETE FROM files WHERE path = ?"),
      deleteFtsForFile: db.prepare(
        "DELETE FROM symbols_fts WHERE symbol_id IN (SELECT id FROM symbols WHERE file_id = ?)"
      ),
      deleteSymbolsForFile: db.prepare("DELETE FROM symbols WHERE file_id = ?"),
      deleteImportsForFile: db.prepare("DELETE FROM imports WHERE file_id = ?"),
      deleteExportsForFile: db.prepare("DELETE FROM exports WHERE file_id = ?"),
      deleteRelationshipsForFile: db.prepare("DELETE FROM relationships WHERE file_id = ?"),
      insertSymbol: db.prepare(`
        INSERT INTO symbols (
          id, file_id, workspace_id, name, kind,
          start_line, start_column, end_line, end_column,
          parent_symbol_id, language, signature, parser_status
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      insertFts: db.prepare(`
        INSERT INTO symbols_fts (symbol_id, name, signature, file_path, kind)
        VALUES (?, ?, ?, ?, ?)
      `),
      insertImport: db.prepare(`
        INSERT INTO imports (
          id, file_id, workspace_id, specifier, raw_statement,
          start_line, start_column, end_line, end_column
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      insertExport: db.prepare(`
        INSERT INTO exports (
          id, file_id, workspace_id, name, raw_statement,
          start_line, start_column, end_line, end_column
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      insertRelationship: db.prepare(`
        INSERT INTO relationships (
          id, file_id, workspace_id, source_symbol_id, target_symbol_id,
          target_name, relationship_type
        )
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `),
      upsertMetadata: db.prepare(`
        INSERT INTO indexing_metadata (key, value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `),
      getMetadata: db.prepare("SELECT key, value, updated_at FROM indexing_metadata WHERE key = ?"),
    };
  }

  getConnection(): ManagedSqliteConnection {
    return this.connection;
  }

  isClosed(): boolean {
    return this.finalized || !this.isConnectionOpen();
  }

  private isConnectionOpen(): boolean {
    try {
      return this.connection.getDatabase().isOpen;
    } catch {
      return false;
    }
  }

  upsertWorkspace(workspace: StoredWorkspaceRecord): StoredWorkspaceRecord {
    this.stmts.upsertWorkspace.run([
      workspace.id,
      workspace.name,
      workspace.rootPath,
      workspace.createdAt,
      workspace.updatedAt,
    ]);
    const row = queryOne(this.stmts.getWorkspaceByRoot, [workspace.rootPath]);
    return {
      id: String(row?.["id"] ?? workspace.id),
      name: String(row?.["name"] ?? workspace.name),
      rootPath: String(row?.["root_path"] ?? workspace.rootPath),
      createdAt: String(row?.["created_at"] ?? workspace.createdAt),
      updatedAt: String(row?.["updated_at"] ?? workspace.updatedAt),
    };
  }

  getFileByPath(filePath: string): StoredFileRecord | null {
    const row = queryOne(this.stmts.getFileByPath, [filePath]);
    return row === null ? null : mapFileRow(row);
  }

  getFilesByWorkspace(workspaceId: string): readonly StoredFileRecord[] {
    return this.stmts.getFilesByWorkspace.all([workspaceId]).map(mapFileRow);
  }

  touchUnchangedFile(fileId: string, sizeBytes: number, mtimeMs: number, indexedAt: string): void {
    this.stmts.touchFile.run([sizeBytes, mtimeMs, indexedAt, fileId]);
  }

  /**
   * Atomically updates a file row and replaces all symbols, imports, exports,
   * relationships, and FTS5 entries for that file inside one SQLite transaction.
   */
  replaceFileArtifacts(input: ReplaceFileArtifactsInput): void {
    this.connection.runInTransaction(() => {
      this.replaceFileArtifactsInCurrentTransaction(input);
    });
  }

  /**
   * Batch variant executing multiple file replacements inside a single transaction.
   */
  replaceFileArtifactsBatch(inputs: readonly ReplaceFileArtifactsInput[]): void {
    if (inputs.length === 0) {
      return;
    }
    this.connection.runInTransaction(() => {
      for (const item of inputs) {
        this.replaceFileArtifactsInCurrentTransaction(item);
      }
    });
  }

  deleteFileByPath(filePath: string): boolean {
    return this.connection.runInTransaction(() => {
      const existing = this.getFileByPath(filePath);
      if (existing === null) {
        return false;
      }
      this.stmts.deleteFtsForFile.run([existing.id]);
      const res = this.stmts.deleteFileByPath.run([filePath]);
      return res.changes > 0;
    });
  }

  deleteFilesByPaths(filePaths: readonly string[]): number {
    if (filePaths.length === 0) {
      return 0;
    }
    return this.connection.runInTransaction(() => {
      let deleted = 0;
      for (const filePath of filePaths) {
        const existing = this.getFileByPath(filePath);
        if (existing !== null) {
          this.stmts.deleteFtsForFile.run([existing.id]);
          const res = this.stmts.deleteFileByPath.run([filePath]);
          deleted += res.changes;
        }
      }
      return deleted;
    });
  }

  reconcileRenamedFile(oldPath: string, newInput: ReplaceFileArtifactsInput): void {
    this.connection.runInTransaction(() => {
      const oldFile = this.getFileByPath(oldPath);
      if (oldFile !== null) {
        this.stmts.deleteFtsForFile.run([oldFile.id]);
        this.stmts.deleteFileByPath.run([oldPath]);
      }
      this.replaceFileArtifactsInCurrentTransaction(newInput);
    });
  }

  setMetadata(entries: Readonly<Record<string, string>>): void {
    const now = new Date().toISOString();
    this.connection.runInTransaction(() => {
      for (const [key, value] of Object.entries(entries)) {
        this.stmts.upsertMetadata.run([key, value, now]);
      }
    });
  }

  getMetadata(key: string): string | null {
    const row = queryOne(this.stmts.getMetadata, [key]);
    const val = row?.["value"];
    return typeof val === "string" ? val : null;
  }

  getSymbolsForFile(fileId: string): readonly StoredSymbolRecord[] {
    const db = this.connection.getDatabase();
    const rows = db.all(
      `SELECT id, file_id, workspace_id, name, kind, start_line, start_column,
              end_line, end_column, parent_symbol_id, language, signature, parser_status
       FROM symbols
       WHERE file_id = ?
       ORDER BY start_line ASC, start_column ASC`,
      [fileId]
    );
    return rows.map((row) => ({
      id: String(row["id"]),
      fileId: String(row["file_id"]),
      workspaceId: String(row["workspace_id"]),
      name: String(row["name"]),
      kind: String(row["kind"]) as SymbolKind,
      startLine: Number(row["start_line"]),
      startColumn: Number(row["start_column"]),
      endLine: Number(row["end_line"]),
      endColumn: Number(row["end_column"]),
      parentSymbolId: typeof row["parent_symbol_id"] === "string" ? row["parent_symbol_id"] : null,
      language: String(row["language"]) as SupportedLanguage,
      signature: typeof row["signature"] === "string" ? row["signature"] : null,
      parserStatus: String(row["parser_status"]) as ParserStatus,
    }));
  }

  getAllFiles(): readonly StoredFileRecord[] {
    const db = this.connection.getDatabase();
    return db
      .all(
        `SELECT id, workspace_id, path, relative_path, language, size_bytes, mtime_ms,
                content_hash, parser_status, indexed_at
         FROM files
         ORDER BY path ASC`
      )
      .map(mapFileRow);
  }

  searchSymbolsFts(query: string, limit = 50): readonly {
    readonly symbolId: string;
    readonly name: string;
    readonly signature: string;
    readonly filePath: string;
    readonly kind: string;
  }[] {
    const db = this.connection.getDatabase();
    const rows = db.all(
      `SELECT symbol_id, name, signature, file_path, kind
       FROM symbols_fts
       WHERE symbols_fts MATCH ?
       LIMIT ?`,
      [query, limit]
    );
    return rows.map((row) => ({
      symbolId: String(row["symbol_id"]),
      name: String(row["name"]),
      signature: String(row["signature"]),
      filePath: String(row["file_path"]),
      kind: String(row["kind"]),
    }));
  }

  getCounts(): RepositoryCounts {
    const db = this.connection.getDatabase();
    const countOf = (table: string): number => {
      const rows = db.all(`SELECT COUNT(*) AS cnt FROM ${table}`);
      return Number(rows[0]?.["cnt"] ?? 0);
    };
    return {
      workspaces: countOf("workspaces"),
      files: countOf("files"),
      symbols: countOf("symbols"),
      imports: countOf("imports"),
      exports: countOf("exports"),
      relationships: countOf("relationships"),
      ftsRows: countOf("symbols_fts"),
    };
  }

  close(): void {
    if (!this.finalized) {
      this.finalized = true;
      for (const stmt of Object.values(this.stmts)) {
        if (!stmt.isFinalized) {
          try {
            stmt.finalize();
          } catch {
            // Continue finalizing remaining statements.
          }
        }
      }
    }
    this.connection.close();
  }

  private replaceFileArtifactsInCurrentTransaction(input: ReplaceFileArtifactsInput): void {
    const existingByPath = this.getFileByPath(input.file.path);
    const effectiveFileId = existingByPath?.id ?? input.file.id;

    this.stmts.upsertFile.run([
      effectiveFileId,
      input.file.workspaceId,
      input.file.path,
      input.file.relativePath,
      input.file.language,
      input.file.sizeBytes,
      input.file.mtimeMs,
      input.file.contentHash,
      input.file.parserStatus,
      input.file.indexedAt,
    ]);

    this.stmts.deleteFtsForFile.run([effectiveFileId]);
    this.stmts.deleteRelationshipsForFile.run([effectiveFileId]);
    this.stmts.deleteSymbolsForFile.run([effectiveFileId]);
    this.stmts.deleteImportsForFile.run([effectiveFileId]);
    this.stmts.deleteExportsForFile.run([effectiveFileId]);

    for (const sym of input.symbols) {
      this.stmts.insertSymbol.run([
        sym.id,
        effectiveFileId,
        sym.workspaceId,
        sym.name,
        sym.kind,
        sym.startLine,
        sym.startColumn,
        sym.endLine,
        sym.endColumn,
        sym.parentSymbolId,
        sym.language,
        sym.signature,
        sym.parserStatus,
      ]);
      this.stmts.insertFts.run([
        sym.id,
        sym.name,
        sym.signature ?? "",
        input.file.path,
        sym.kind,
      ]);
    }

    for (const imp of input.imports) {
      this.stmts.insertImport.run([
        imp.id,
        effectiveFileId,
        imp.workspaceId,
        imp.specifier,
        imp.rawStatement,
        imp.startLine,
        imp.startColumn,
        imp.endLine,
        imp.endColumn,
      ]);
    }

    for (const exp of input.exports) {
      this.stmts.insertExport.run([
        exp.id,
        effectiveFileId,
        exp.workspaceId,
        exp.name,
        exp.rawStatement,
        exp.startLine,
        exp.startColumn,
        exp.endLine,
        exp.endColumn,
      ]);
    }

    for (const rel of input.relationships) {
      this.stmts.insertRelationship.run([
        rel.id,
        effectiveFileId,
        rel.workspaceId,
        rel.sourceSymbolId,
        rel.targetSymbolId,
        rel.targetName,
        rel.relationshipType,
      ]);
    }
  }
}

// node-sqlite3-wasm Statement.get() abandons its internal generator before SQLITE_DONE,
// leaving a shared lock open; draining via .all() releases the lock immediately.
function queryOne(
  stmt: Statement,
  values: Parameters<Statement["all"]>[0]
): Record<string, unknown> | null {
  const rows = stmt.all(values);
  return (rows[0] as Record<string, unknown> | undefined) ?? null;
}

function mapFileRow(row: Record<string, unknown>): StoredFileRecord {
  return {
    id: String(row["id"]),
    workspaceId: String(row["workspace_id"]),
    path: String(row["path"]),
    relativePath: String(row["relative_path"]),
    language: String(row["language"]) as SupportedLanguage,
    sizeBytes: Number(row["size_bytes"]),
    mtimeMs: Number(row["mtime_ms"]),
    contentHash: String(row["content_hash"]),
    parserStatus: String(row["parser_status"]) as ParserStatus,
    indexedAt: String(row["indexed_at"]),
  };
}
