import type { Statement } from "node-sqlite3-wasm";
import type { SupportedLanguage } from "../contracts/messages.js";
import type {
  ExportKind,
  ImportKind,
  ParserStatus,
  ReferenceKind,
  SymbolKind,
} from "../parser/types.js";
import type { ManagedSqliteConnection } from "./sqliteDatabase.js";
import type {
  ArchitectureCertainty,
  ArchitectureEdgeKind,
  ArchitectureFramework,
  ArchitectureLayer,
  RelationshipType,
  ResolutionStatus,
  StoredArchitectureEdgeRecord,
  StoredArchitectureNodeRecord,
  StoredExportRecord,
  StoredFileRecord,
  StoredImportRecord,
  StoredRelationshipRecord,
  StoredSymbolRecord,
  StoredSymbolReferenceRecord,
  StoredWorkspaceRecord,
} from "./types.js";

export interface ReplaceFileArtifactsInput {
  readonly file: StoredFileRecord;
  readonly symbols: readonly StoredSymbolRecord[];
  readonly imports: readonly StoredImportRecord[];
  readonly exports: readonly StoredExportRecord[];
  readonly references: readonly StoredSymbolReferenceRecord[];
  readonly relationships: readonly StoredRelationshipRecord[];
  readonly architectureNodes?: readonly StoredArchitectureNodeRecord[];
}

export interface RepositoryCounts {
  readonly workspaces: number;
  readonly files: number;
  readonly symbols: number;
  readonly imports: number;
  readonly exports: number;
  readonly references: number;
  readonly relationships: number;
  readonly ftsRows: number;
}

export interface IndexedRepositorySnapshot {
  readonly version: number;
  readonly workspaces: readonly StoredWorkspaceRecord[];
  readonly files: readonly StoredFileRecord[];
  readonly symbols: readonly StoredSymbolRecord[];
  readonly references: readonly StoredSymbolReferenceRecord[];
  readonly relationships: readonly StoredRelationshipRecord[];
  readonly architectureNodes: readonly StoredArchitectureNodeRecord[];
  readonly architectureEdges: readonly StoredArchitectureEdgeRecord[];
  readonly fileById: ReadonlyMap<string, StoredFileRecord>;
  readonly filesByRelativePath: ReadonlyMap<string, readonly StoredFileRecord[]>;
  readonly symbolById: ReadonlyMap<string, StoredSymbolRecord>;
  readonly symbolsByNameLower: ReadonlyMap<string, readonly StoredSymbolRecord[]>;
  readonly symbolsByFileId: ReadonlyMap<string, readonly StoredSymbolRecord[]>;
  readonly referencesByTargetNameLower: ReadonlyMap<string, readonly StoredSymbolReferenceRecord[]>;
  readonly relationshipsByFileId: ReadonlyMap<string, readonly StoredRelationshipRecord[]>;
  readonly relationshipsByTargetSymbolId: ReadonlyMap<string, readonly StoredRelationshipRecord[]>;
  readonly relationshipsByTargetNameLower: ReadonlyMap<string, readonly StoredRelationshipRecord[]>;
  readonly importRelationshipsByTargetFileId: ReadonlyMap<string, readonly StoredRelationshipRecord[]>;
  readonly archNodeById: ReadonlyMap<string, StoredArchitectureNodeRecord>;
  readonly archNodesByFileId: ReadonlyMap<string, readonly StoredArchitectureNodeRecord[]>;
  readonly archEdgesBySourceNodeId: ReadonlyMap<string, readonly StoredArchitectureEdgeRecord[]>;
  readonly archEdgesByTargetNodeId: ReadonlyMap<string, readonly StoredArchitectureEdgeRecord[]>;
  readonly archEdgesBySourceSymbolId: ReadonlyMap<string, readonly StoredArchitectureEdgeRecord[]>;
  readonly archEdgesByTargetSymbolId: ReadonlyMap<string, readonly StoredArchitectureEdgeRecord[]>;
  readonly archEdgesByTargetFileId: ReadonlyMap<string, readonly StoredArchitectureEdgeRecord[]>;
  readonly unresolvedRelationshipCount: number;
}

function appendToMapArray<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const existing = map.get(key);
  if (existing) {
    existing.push(value);
  } else {
    map.set(key, [value]);
  }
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
    readonly getFileById: Statement;
    readonly getFilesByWorkspace: Statement;
    readonly upsertFile: Statement;
    readonly touchFile: Statement;
    readonly deleteFileByPath: Statement;
    readonly deleteFtsForFile: Statement;
    readonly deleteSymbolsForFile: Statement;
    readonly deleteImportsForFile: Statement;
    readonly deleteExportsForFile: Statement;
    readonly deleteReferencesForFile: Statement;
    readonly deleteRelationshipsForFile: Statement;
    readonly deleteCrossFileRelationshipsForFile: Statement;
    readonly deleteArchitectureNodesForFile: Statement;
    readonly insertSymbol: Statement;
    readonly insertFts: Statement;
    readonly insertImport: Statement;
    readonly insertExport: Statement;
    readonly insertReference: Statement;
    readonly insertRelationship: Statement;
    readonly insertArchitectureNode: Statement;
    readonly insertArchitectureEdge: Statement;
    readonly upsertMetadata: Statement;
    readonly getMetadata: Statement;
  };
  private finalized = false;
  private mutationVersion = 1;
  private cachedSnapshot: IndexedRepositorySnapshot | null = null;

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
      getFileById: db.prepare(`
        SELECT id, workspace_id, path, relative_path, language, size_bytes, mtime_ms,
               content_hash, parser_status, indexed_at
        FROM files
        WHERE id = ?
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
      deleteReferencesForFile: db.prepare("DELETE FROM symbol_references WHERE file_id = ?"),
      deleteRelationshipsForFile: db.prepare("DELETE FROM relationships WHERE file_id = ?"),
      deleteCrossFileRelationshipsForFile: db.prepare(
        "DELETE FROM relationships WHERE file_id = ? AND relationship_type != 'contains'"
      ),
      deleteArchitectureNodesForFile: db.prepare("DELETE FROM architecture_nodes WHERE file_id = ?"),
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
          id, file_id, workspace_id, specifier, imported_name, local_name, import_kind,
          raw_statement, start_line, start_column, end_line, end_column
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      insertExport: db.prepare(`
        INSERT INTO exports (
          id, file_id, workspace_id, name, local_name, export_kind, source_specifier,
          raw_statement, start_line, start_column, end_line, end_column
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      insertReference: db.prepare(`
        INSERT INTO symbol_references (
          id, file_id, workspace_id, source_symbol_id, target_name, qualifier_name,
          reference_kind, start_line, start_column
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      insertRelationship: db.prepare(`
        INSERT INTO relationships (
          id, file_id, workspace_id, source_symbol_id, target_symbol_id, target_file_id,
          target_name, relationship_type, resolution_status, confidence, start_line, start_column
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      insertArchitectureNode: db.prepare(`
        INSERT INTO architecture_nodes (
          id, file_id, workspace_id, symbol_id, layer, framework, name,
          route_method, route_path, table_or_entity, metadata_json,
          start_line, end_line, evidence_snippet
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      insertArchitectureEdge: db.prepare(`
        INSERT INTO architecture_edges (
          id, workspace_id, source_file_id, source_node_id, source_symbol_id,
          target_file_id, target_node_id, target_symbol_id, edge_kind,
          certainty, confidence, reason, evidence_line, evidence_snippet
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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

  getIndexMutationVersion(): number {
    return this.mutationVersion;
  }

  invalidateSnapshotCache(): void {
    this.mutationVersion += 1;
    this.cachedSnapshot = null;
  }

  getIndexSnapshot(options?: { readonly bypassCache?: boolean }): IndexedRepositorySnapshot {
    if (!options?.bypassCache && this.cachedSnapshot && this.cachedSnapshot.version === this.mutationVersion) {
      return this.cachedSnapshot;
    }

    const workspaces = this.getAllWorkspaces();
    const files = this.getAllFiles();
    const symbols = this.getAllSymbols();
    const references = this.getAllReferences();
    const relationships = this.getAllRelationships();
    const architectureNodes = this.getAllArchitectureNodes();
    const architectureEdges = this.getAllArchitectureEdges();

    const fileById = new Map<string, StoredFileRecord>();
    const filesByRelativePath = new Map<string, StoredFileRecord[]>();
    for (const f of files) {
      fileById.set(f.id, f);
      appendToMapArray(filesByRelativePath, f.relativePath, f);
    }

    const symbolById = new Map<string, StoredSymbolRecord>();
    const symbolsByNameLower = new Map<string, StoredSymbolRecord[]>();
    const symbolsByFileId = new Map<string, StoredSymbolRecord[]>();
    for (const s of symbols) {
      symbolById.set(s.id, s);
      appendToMapArray(symbolsByNameLower, s.name.toLowerCase(), s);
      appendToMapArray(symbolsByFileId, s.fileId, s);
    }

    const referencesByTargetNameLower = new Map<string, StoredSymbolReferenceRecord[]>();
    for (const r of references) {
      appendToMapArray(referencesByTargetNameLower, r.targetName.toLowerCase(), r);
    }

    const relationshipsByFileId = new Map<string, StoredRelationshipRecord[]>();
    const relationshipsByTargetSymbolId = new Map<string, StoredRelationshipRecord[]>();
    const relationshipsByTargetNameLower = new Map<string, StoredRelationshipRecord[]>();
    const importRelationshipsByTargetFileId = new Map<string, StoredRelationshipRecord[]>();
    let unresolvedRelationshipCount = 0;

    for (const rel of relationships) {
      if (rel.resolutionStatus !== "confirmed") {
        unresolvedRelationshipCount += 1;
      }
      appendToMapArray(relationshipsByFileId, rel.fileId, rel);
      if (rel.targetSymbolId) {
        appendToMapArray(relationshipsByTargetSymbolId, rel.targetSymbolId, rel);
      }
      const lowerTarget = rel.targetName.toLowerCase();
      appendToMapArray(relationshipsByTargetNameLower, lowerTarget, rel);
      const dotIdx = lowerTarget.lastIndexOf(".");
      if (dotIdx >= 0 && dotIdx < lowerTarget.length - 1) {
        appendToMapArray(relationshipsByTargetNameLower, lowerTarget.slice(dotIdx + 1), rel);
      }
      if (rel.relationshipType === "imports" && rel.targetFileId && rel.targetFileId !== rel.fileId) {
        appendToMapArray(importRelationshipsByTargetFileId, rel.targetFileId, rel);
      }
    }

    const archNodeById = new Map<string, StoredArchitectureNodeRecord>();
    const archNodesByFileId = new Map<string, StoredArchitectureNodeRecord[]>();
    for (const n of architectureNodes) {
      archNodeById.set(n.id, n);
      appendToMapArray(archNodesByFileId, n.fileId, n);
    }

    const archEdgesBySourceNodeId = new Map<string, StoredArchitectureEdgeRecord[]>();
    const archEdgesByTargetNodeId = new Map<string, StoredArchitectureEdgeRecord[]>();
    const archEdgesBySourceSymbolId = new Map<string, StoredArchitectureEdgeRecord[]>();
    const archEdgesByTargetSymbolId = new Map<string, StoredArchitectureEdgeRecord[]>();
    const archEdgesByTargetFileId = new Map<string, StoredArchitectureEdgeRecord[]>();
    for (const edge of architectureEdges) {
      if (edge.sourceNodeId) {
        appendToMapArray(archEdgesBySourceNodeId, edge.sourceNodeId, edge);
      }
      if (edge.targetNodeId) {
        appendToMapArray(archEdgesByTargetNodeId, edge.targetNodeId, edge);
      }
      if (edge.sourceSymbolId) {
        appendToMapArray(archEdgesBySourceSymbolId, edge.sourceSymbolId, edge);
      }
      if (edge.targetSymbolId) {
        appendToMapArray(archEdgesByTargetSymbolId, edge.targetSymbolId, edge);
      }
      if (edge.targetFileId) {
        appendToMapArray(archEdgesByTargetFileId, edge.targetFileId, edge);
      }
    }

    const snapshot: IndexedRepositorySnapshot = {
      version: this.mutationVersion,
      workspaces,
      files,
      symbols,
      references,
      relationships,
      architectureNodes,
      architectureEdges,
      fileById,
      filesByRelativePath,
      symbolById,
      symbolsByNameLower,
      symbolsByFileId,
      referencesByTargetNameLower,
      relationshipsByFileId,
      relationshipsByTargetSymbolId,
      relationshipsByTargetNameLower,
      importRelationshipsByTargetFileId,
      archNodeById,
      archNodesByFileId,
      archEdgesBySourceNodeId,
      archEdgesByTargetNodeId,
      archEdgesBySourceSymbolId,
      archEdgesByTargetSymbolId,
      archEdgesByTargetFileId,
      unresolvedRelationshipCount,
    };

    if (!options?.bypassCache) {
      this.cachedSnapshot = snapshot;
    }
    return snapshot;
  }

  findSymbolsByNameFast(
    queryName: string,
    limit = 25,
    options?: { readonly relativePath?: string; readonly bypassCache?: boolean }
  ): readonly {
    readonly symbol: StoredSymbolRecord;
    readonly filePath: string;
    readonly relativePath: string;
  }[] {
    const trimmed = queryName.trim();
    if (trimmed === "" || this.isClosed()) {
      return [];
    }
    // Use SQLite directly when bypassCache is requested OR when the full snapshot is still cold
    // so single symbol lookups never block to hydrate all 7 relationship/architecture tables.
    if (
      options?.bypassCache ||
      this.cachedSnapshot === null ||
      this.cachedSnapshot.version !== this.mutationVersion
    ) {
      const results = this.findSymbolsByName(trimmed, limit * 2);
      return options?.relativePath
        ? results.filter((r) => r.relativePath === options.relativePath).slice(0, limit)
        : results.slice(0, limit);
    }

    const snap = this.cachedSnapshot;
    const lower = trimmed.toLowerCase();
    const exact = snap.symbolsByNameLower.get(lower) ?? [];
    const results: {
      readonly symbol: StoredSymbolRecord;
      readonly filePath: string;
      readonly relativePath: string;
    }[] = [];
    const seenIds = new Set<string>();

    const pushMatches = (items: readonly StoredSymbolRecord[]): void => {
      for (const s of items) {
        if (seenIds.has(s.id)) continue;
        const f = snap.fileById.get(s.fileId);
        if (!f) continue;
        if (options?.relativePath && f.relativePath !== options.relativePath) continue;
        seenIds.add(s.id);
        results.push({ symbol: s, filePath: f.path, relativePath: f.relativePath });
        if (results.length >= limit) break;
      }
    };

    pushMatches(exact);
    if (results.length < limit) {
      const partial: StoredSymbolRecord[] = [];
      for (const [nameLower, syms] of snap.symbolsByNameLower.entries()) {
        if (nameLower !== lower && nameLower.includes(lower)) {
          partial.push(...syms);
        }
      }
      partial.sort((a, b) => a.name.length - b.name.length || a.startLine - b.startLine);
      pushMatches(partial);
    }
    return results;
  }

  upsertWorkspace(workspace: StoredWorkspaceRecord): StoredWorkspaceRecord {
    this.invalidateSnapshotCache();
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

  getAllWorkspaces(): readonly StoredWorkspaceRecord[] {
    const db = this.connection.getDatabase();
    return db
      .all("SELECT id, name, root_path, created_at, updated_at FROM workspaces ORDER BY id ASC")
      .map((row) => ({
        id: String(row["id"]),
        name: String(row["name"]),
        rootPath: String(row["root_path"]),
        createdAt: String(row["created_at"]),
        updatedAt: String(row["updated_at"]),
      }));
  }

  getFileByPath(filePath: string): StoredFileRecord | null {
    const row = queryOne(this.stmts.getFileByPath, [filePath]);
    return row === null ? null : mapFileRow(row);
  }

  getFileById(fileId: string): StoredFileRecord | null {
    const row = queryOne(this.stmts.getFileById, [fileId]);
    return row === null ? null : mapFileRow(row);
  }

  getFilesByWorkspace(workspaceId: string): readonly StoredFileRecord[] {
    return this.stmts.getFilesByWorkspace.all([workspaceId]).map(mapFileRow);
  }

  getAllFiles(): readonly StoredFileRecord[] {
    const db = this.connection.getDatabase();
    return db
      .all(
        `SELECT id, workspace_id, path, relative_path, language, size_bytes, mtime_ms,
                content_hash, parser_status, indexed_at
         FROM files
         ORDER BY relative_path ASC, path ASC`
      )
      .map(mapFileRow);
  }

  touchUnchangedFile(fileId: string, sizeBytes: number, mtimeMs: number, indexedAt: string): void {
    this.invalidateSnapshotCache();
    this.stmts.touchFile.run([sizeBytes, mtimeMs, indexedAt, fileId]);
  }

  replaceFileArtifacts(input: ReplaceFileArtifactsInput): void {
    this.invalidateSnapshotCache();
    this.connection.runInTransaction(() => {
      this.replaceFileArtifactsInCurrentTransaction(input);
    });
  }

  replaceFileArtifactsBatch(inputs: readonly ReplaceFileArtifactsInput[]): void {
    if (inputs.length === 0) {
      return;
    }
    this.invalidateSnapshotCache();
    this.connection.runInTransaction(() => {
      for (const item of inputs) {
        this.replaceFileArtifactsInCurrentTransaction(item);
      }
    });
  }

  replaceCrossFileRelationshipsBatch(
    updates: readonly {
      readonly fileId: string;
      readonly relationships: readonly StoredRelationshipRecord[];
    }[]
  ): void {
    if (updates.length === 0) {
      return;
    }
    this.invalidateSnapshotCache();
    this.connection.runInTransaction(() => {
      for (const item of updates) {
        this.stmts.deleteCrossFileRelationshipsForFile.run([item.fileId]);
        for (const rel of item.relationships) {
          this.stmts.insertRelationship.run([
            rel.id,
            item.fileId,
            rel.workspaceId,
            rel.sourceSymbolId,
            rel.targetSymbolId,
            rel.targetFileId,
            rel.targetName,
            rel.relationshipType,
            rel.resolutionStatus,
            rel.confidence,
            rel.startLine,
            rel.startColumn,
          ]);
        }
      }
    });
  }

  deleteFileByPath(filePath: string): boolean {
    this.invalidateSnapshotCache();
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
    this.invalidateSnapshotCache();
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
    this.invalidateSnapshotCache();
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
    this.invalidateSnapshotCache();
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
    return rows.map(mapSymbolRow);
  }

  findSymbolsByName(
    queryName: string,
    limit = 25
  ): readonly {
    readonly symbol: StoredSymbolRecord;
    readonly filePath: string;
    readonly relativePath: string;
  }[] {
    const trimmed = queryName.trim();
    if (trimmed === "" || this.isClosed()) {
      return [];
    }
    const db = this.connection.getDatabase();
    const rows = db.all(
      `SELECT s.id, s.file_id, s.workspace_id, s.name, s.kind, s.start_line, s.start_column,
              s.end_line, s.end_column, s.parent_symbol_id, s.language, s.signature, s.parser_status,
              f.path AS file_path, f.relative_path
       FROM symbols s
       INNER JOIN files f ON f.id = s.file_id
       WHERE LOWER(s.name) = LOWER(?) OR LOWER(s.name) LIKE LOWER(?)
       ORDER BY CASE WHEN LOWER(s.name) = LOWER(?) THEN 0 ELSE 1 END,
                LENGTH(s.name) ASC,
                f.relative_path ASC,
                s.start_line ASC,
                s.id ASC
       LIMIT ?`,
      [trimmed, `%${trimmed}%`, trimmed, limit]
    );
    return rows.map((row) => ({
      symbol: mapSymbolRow(row),
      filePath: String(row["file_path"]),
      relativePath: String(row["relative_path"]),
    }));
  }

  getImportsForFile(fileId: string): readonly StoredImportRecord[] {
    const db = this.connection.getDatabase();
    return db
      .all(
        `SELECT id, file_id, workspace_id, specifier, imported_name, local_name, import_kind,
                raw_statement, start_line, start_column, end_line, end_column
         FROM imports
         WHERE file_id = ?`,
        [fileId]
      )
      .map((row) => ({
        id: String(row["id"]),
        fileId: String(row["file_id"]),
        workspaceId: String(row["workspace_id"]),
        specifier: String(row["specifier"]),
        importedName: typeof row["imported_name"] === "string" ? row["imported_name"] : null,
        localName: typeof row["local_name"] === "string" ? row["local_name"] : null,
        importKind: typeof row["import_kind"] === "string" ? (row["import_kind"] as ImportKind) : null,
        rawStatement: String(row["raw_statement"]),
        startLine: Number(row["start_line"]),
        startColumn: Number(row["start_column"]),
        endLine: Number(row["end_line"]),
        endColumn: Number(row["end_column"]),
      }));
  }

  getExportsForFile(fileId: string): readonly StoredExportRecord[] {
    const db = this.connection.getDatabase();
    return db
      .all(
        `SELECT id, file_id, workspace_id, name, local_name, export_kind, source_specifier,
                raw_statement, start_line, start_column, end_line, end_column
         FROM exports
         WHERE file_id = ?`,
        [fileId]
      )
      .map((row) => ({
        id: String(row["id"]),
        fileId: String(row["file_id"]),
        workspaceId: String(row["workspace_id"]),
        name: String(row["name"]),
        localName: typeof row["local_name"] === "string" ? row["local_name"] : null,
        exportKind: typeof row["export_kind"] === "string" ? (row["export_kind"] as ExportKind) : null,
        sourceSpecifier: typeof row["source_specifier"] === "string" ? row["source_specifier"] : null,
        rawStatement: String(row["raw_statement"]),
        startLine: Number(row["start_line"]),
        startColumn: Number(row["start_column"]),
        endLine: Number(row["end_line"]),
        endColumn: Number(row["end_column"]),
      }));
  }

  getReferencesForFile(fileId: string): readonly StoredSymbolReferenceRecord[] {
    const db = this.connection.getDatabase();
    return db
      .all(
        `SELECT id, file_id, workspace_id, source_symbol_id, target_name, qualifier_name,
                reference_kind, start_line, start_column
         FROM symbol_references
         WHERE file_id = ?`,
        [fileId]
      )
      .map((row) => ({
        id: String(row["id"]),
        fileId: String(row["file_id"]),
        workspaceId: String(row["workspace_id"]),
        sourceSymbolId:
          typeof row["source_symbol_id"] === "string" ? row["source_symbol_id"] : null,
        targetName: String(row["target_name"]),
        qualifierName: typeof row["qualifier_name"] === "string" ? row["qualifier_name"] : null,
        referenceKind: String(row["reference_kind"]) as ReferenceKind,
        startLine: Number(row["start_line"]),
        startColumn: Number(row["start_column"]),
      }));
  }

  getRelationshipsForFile(fileId: string): readonly StoredRelationshipRecord[] {
    const db = this.connection.getDatabase();
    return db
      .all(
        `SELECT id, file_id, workspace_id, source_symbol_id, target_symbol_id, target_file_id,
                target_name, relationship_type, resolution_status, confidence, start_line, start_column
         FROM relationships
         WHERE file_id = ?`,
        [fileId]
      )
      .map(mapRelationshipRow);
  }

  getAllSymbols(): readonly StoredSymbolRecord[] {
    const db = this.connection.getDatabase();
    return db
      .all(
        `SELECT id, file_id, workspace_id, name, kind, start_line, start_column,
                end_line, end_column, parent_symbol_id, language, signature, parser_status
         FROM symbols`
      )
      .map(mapSymbolRow);
  }

  getAllImports(): readonly StoredImportRecord[] {
    const db = this.connection.getDatabase();
    return db
      .all(
        `SELECT id, file_id, workspace_id, specifier, imported_name, local_name, import_kind,
                raw_statement, start_line, start_column, end_line, end_column
         FROM imports`
      )
      .map((row) => ({
        id: String(row["id"]),
        fileId: String(row["file_id"]),
        workspaceId: String(row["workspace_id"]),
        specifier: String(row["specifier"]),
        importedName: typeof row["imported_name"] === "string" ? row["imported_name"] : null,
        localName: typeof row["local_name"] === "string" ? row["local_name"] : null,
        importKind:
          typeof row["import_kind"] === "string" ? (row["import_kind"] as ImportKind) : null,
        rawStatement: String(row["raw_statement"]),
        startLine: Number(row["start_line"]),
        startColumn: Number(row["start_column"]),
        endLine: Number(row["end_line"]),
        endColumn: Number(row["end_column"]),
      }));
  }

  getAllExports(): readonly StoredExportRecord[] {
    const db = this.connection.getDatabase();
    return db
      .all(
        `SELECT id, file_id, workspace_id, name, local_name, export_kind, source_specifier,
                raw_statement, start_line, start_column, end_line, end_column
         FROM exports`
      )
      .map((row) => ({
        id: String(row["id"]),
        fileId: String(row["file_id"]),
        workspaceId: String(row["workspace_id"]),
        name: String(row["name"]),
        localName: typeof row["local_name"] === "string" ? row["local_name"] : null,
        exportKind:
          typeof row["export_kind"] === "string" ? (row["export_kind"] as ExportKind) : null,
        sourceSpecifier:
          typeof row["source_specifier"] === "string" ? row["source_specifier"] : null,
        rawStatement: String(row["raw_statement"]),
        startLine: Number(row["start_line"]),
        startColumn: Number(row["start_column"]),
        endLine: Number(row["end_line"]),
        endColumn: Number(row["end_column"]),
      }));
  }

  getAllReferences(): readonly StoredSymbolReferenceRecord[] {
    const db = this.connection.getDatabase();
    return db
      .all(
        `SELECT id, file_id, workspace_id, source_symbol_id, target_name, qualifier_name,
                reference_kind, start_line, start_column
         FROM symbol_references`
      )
      .map((row) => ({
        id: String(row["id"]),
        fileId: String(row["file_id"]),
        workspaceId: String(row["workspace_id"]),
        sourceSymbolId:
          typeof row["source_symbol_id"] === "string" ? row["source_symbol_id"] : null,
        targetName: String(row["target_name"]),
        qualifierName: typeof row["qualifier_name"] === "string" ? row["qualifier_name"] : null,
        referenceKind: String(row["reference_kind"]) as ReferenceKind,
        startLine: Number(row["start_line"]),
        startColumn: Number(row["start_column"]),
      }));
  }

  getAllRelationships(): readonly StoredRelationshipRecord[] {
    const db = this.connection.getDatabase();
    return db
      .all(
        `SELECT id, file_id, workspace_id, source_symbol_id, target_symbol_id, target_file_id,
                target_name, relationship_type, resolution_status, confidence, start_line, start_column
         FROM relationships`
      )
      .map(mapRelationshipRow);
  }

  getAllArchitectureNodes(): readonly StoredArchitectureNodeRecord[] {
    const db = this.connection.getDatabase();
    return db
      .all(
        `SELECT id, file_id, workspace_id, symbol_id, layer, framework, name,
                route_method, route_path, table_or_entity, metadata_json,
                start_line, end_line, evidence_snippet
         FROM architecture_nodes
         ORDER BY file_id ASC, start_line ASC`
      )
      .map(mapArchitectureNodeRow);
  }

  getArchitectureNodesForFile(fileId: string): readonly StoredArchitectureNodeRecord[] {
    const db = this.connection.getDatabase();
    return db
      .all(
        `SELECT id, file_id, workspace_id, symbol_id, layer, framework, name,
                route_method, route_path, table_or_entity, metadata_json,
                start_line, end_line, evidence_snippet
         FROM architecture_nodes
         WHERE file_id = ?
         ORDER BY start_line ASC`,
        [fileId]
      )
      .map(mapArchitectureNodeRow);
  }

  getAllArchitectureEdges(): readonly StoredArchitectureEdgeRecord[] {
    const db = this.connection.getDatabase();
    return db
      .all(
        `SELECT id, workspace_id, source_file_id, source_node_id, source_symbol_id,
                target_file_id, target_node_id, target_symbol_id, edge_kind,
                certainty, confidence, reason, evidence_line, evidence_snippet
         FROM architecture_edges
         ORDER BY confidence DESC, evidence_line ASC`
      )
      .map(mapArchitectureEdgeRow);
  }

  replaceArchitectureEdges(edges: readonly StoredArchitectureEdgeRecord[]): void {
    this.invalidateSnapshotCache();
    this.connection.runInTransaction((db) => {
      db.run("DELETE FROM architecture_edges");
      for (const edge of edges) {
        this.stmts.insertArchitectureEdge.run([
          edge.id,
          edge.workspaceId,
          edge.sourceFileId,
          edge.sourceNodeId,
          edge.sourceSymbolId,
          edge.targetFileId,
          edge.targetNodeId,
          edge.targetSymbolId,
          edge.edgeKind,
          edge.certainty,
          edge.confidence,
          edge.reason,
          edge.evidenceLine,
          edge.evidenceSnippet,
        ]);
      }
    });
  }

  getFilesTargetingFileOrUnresolved(targetFileIds: readonly string[]): readonly string[] {
    const db = this.connection.getDatabase();
    const affected = new Set<string>();

    for (const targetId of targetFileIds) {
      const rows = db.all(
        "SELECT DISTINCT file_id FROM relationships WHERE target_file_id = ? AND file_id != ?",
        [targetId, targetId]
      );
      for (const row of rows) {
        affected.add(String(row["file_id"]));
      }
    }

    const unresolvedRows = db.all(
      `SELECT DISTINCT file_id
       FROM relationships
       WHERE resolution_status IN ('unresolved', 'ambiguous')
          OR (target_file_id IS NULL AND relationship_type != 'contains')`
    );
    for (const row of unresolvedRows) {
      affected.add(String(row["file_id"]));
    }

    return Array.from(affected);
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
      references: countOf("symbol_references"),
      relationships: countOf("relationships"),
      ftsRows: countOf("symbols_fts"),
    };
  }

  close(): void {
    this.invalidateSnapshotCache();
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
    this.stmts.deleteArchitectureNodesForFile.run([effectiveFileId]);
    this.stmts.deleteRelationshipsForFile.run([effectiveFileId]);
    this.stmts.deleteReferencesForFile.run([effectiveFileId]);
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
        imp.importedName,
        imp.localName,
        imp.importKind,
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
        exp.localName,
        exp.exportKind,
        exp.sourceSpecifier,
        exp.rawStatement,
        exp.startLine,
        exp.startColumn,
        exp.endLine,
        exp.endColumn,
      ]);
    }

    for (const ref of input.references) {
      this.stmts.insertReference.run([
        ref.id,
        effectiveFileId,
        ref.workspaceId,
        ref.sourceSymbolId,
        ref.targetName,
        ref.qualifierName,
        ref.referenceKind,
        ref.startLine,
        ref.startColumn,
      ]);
    }

    for (const rel of input.relationships) {
      this.stmts.insertRelationship.run([
        rel.id,
        effectiveFileId,
        rel.workspaceId,
        rel.sourceSymbolId,
        rel.targetSymbolId,
        rel.targetFileId ?? effectiveFileId,
        rel.targetName,
        rel.relationshipType,
        rel.resolutionStatus,
        rel.confidence,
        rel.startLine,
        rel.startColumn,
      ]);
    }

    for (const archNode of input.architectureNodes ?? []) {
      this.stmts.insertArchitectureNode.run([
        archNode.id,
        effectiveFileId,
        archNode.workspaceId,
        archNode.symbolId,
        archNode.layer,
        archNode.framework,
        archNode.name,
        archNode.routeMethod,
        archNode.routePath,
        archNode.tableOrEntity,
        archNode.metadataJson,
        archNode.startLine,
        archNode.endLine,
        archNode.evidenceSnippet,
      ]);
    }
  }
}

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

function mapSymbolRow(row: Record<string, unknown>): StoredSymbolRecord {
  return {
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
  };
}

function mapRelationshipRow(row: Record<string, unknown>): StoredRelationshipRecord {
  return {
    id: String(row["id"]),
    fileId: String(row["file_id"]),
    workspaceId: String(row["workspace_id"]),
    sourceSymbolId:
      typeof row["source_symbol_id"] === "string" ? row["source_symbol_id"] : null,
    targetSymbolId:
      typeof row["target_symbol_id"] === "string" ? row["target_symbol_id"] : null,
    targetFileId: typeof row["target_file_id"] === "string" ? row["target_file_id"] : null,
    targetName: String(row["target_name"]),
    relationshipType: String(row["relationship_type"]) as RelationshipType,
    resolutionStatus: String(row["resolution_status"] ?? "confirmed") as ResolutionStatus,
    confidence: Number(row["confidence"] ?? 1.0),
    startLine: typeof row["start_line"] === "number" ? row["start_line"] : null,
    startColumn: typeof row["start_column"] === "number" ? row["start_column"] : null,
  };
}

function mapArchitectureNodeRow(row: Record<string, unknown>): StoredArchitectureNodeRecord {
  return {
    id: String(row["id"] ?? ""),
    fileId: String(row["file_id"] ?? ""),
    workspaceId: String(row["workspace_id"] ?? ""),
    symbolId: typeof row["symbol_id"] === "string" ? row["symbol_id"] : null,
    layer: String(row["layer"] ?? "module") as ArchitectureLayer,
    framework: String(row["framework"] ?? "generic") as ArchitectureFramework,
    name: String(row["name"] ?? ""),
    routeMethod: typeof row["route_method"] === "string" ? row["route_method"] : null,
    routePath: typeof row["route_path"] === "string" ? row["route_path"] : null,
    tableOrEntity: typeof row["table_or_entity"] === "string" ? row["table_or_entity"] : null,
    metadataJson: String(row["metadata_json"] ?? "{}"),
    startLine: Number(row["start_line"] ?? 1),
    endLine: Number(row["end_line"] ?? 1),
    evidenceSnippet: String(row["evidence_snippet"] ?? ""),
  };
}

function mapArchitectureEdgeRow(row: Record<string, unknown>): StoredArchitectureEdgeRecord {
  return {
    id: String(row["id"] ?? ""),
    workspaceId: String(row["workspace_id"] ?? ""),
    sourceFileId: String(row["source_file_id"] ?? ""),
    sourceNodeId: typeof row["source_node_id"] === "string" ? row["source_node_id"] : null,
    sourceSymbolId: typeof row["source_symbol_id"] === "string" ? row["source_symbol_id"] : null,
    targetFileId: typeof row["target_file_id"] === "string" ? row["target_file_id"] : null,
    targetNodeId: typeof row["target_node_id"] === "string" ? row["target_node_id"] : null,
    targetSymbolId: typeof row["target_symbol_id"] === "string" ? row["target_symbol_id"] : null,
    edgeKind: String(row["edge_kind"] ?? "controller_to_service") as ArchitectureEdgeKind,
    certainty: String(row["certainty"] ?? "probable") as ArchitectureCertainty,
    confidence: Number(row["confidence"] ?? 0.5),
    reason: String(row["reason"] ?? ""),
    evidenceLine: Number(row["evidence_line"] ?? 1),
    evidenceSnippet: String(row["evidence_snippet"] ?? ""),
  };
}
