import type { Statement } from "node-sqlite3-wasm";
import type {
  AgentRuntimeKind,
  ApprovedUserNoteRecord,
  ExternalResearchRecord,
  InvestigationLifecycleStatus,
  InvestigationMemoryRecord,
  InvestigationMode,
  InvestigationSourceRecord,
  InvestigationToolRunSummary,
  ProjectSummaryRecord,
  SourceValidationStatus,
} from "../contracts/messages.js";
import type { ManagedSqliteConnection } from "./sqliteDatabase.js";

export interface MemoryRetentionResult {
  readonly deletedByAge: number;
  readonly deletedByCap: number;
}

export interface InvestigationMemoryStore {
  isAvailable(): boolean;
  saveInvestigation(record: InvestigationMemoryRecord): void;
  getInvestigation(investigationId: string): InvestigationMemoryRecord | null;
  listInvestigations(workspaceId?: string | null, limit?: number): readonly InvestigationMemoryRecord[];
  deleteInvestigation(investigationId: string): boolean;

  saveProjectSummary(record: ProjectSummaryRecord): void;
  getProjectSummary(workspaceId: string): ProjectSummaryRecord | null;
  deleteProjectSummary(summaryId: string): boolean;

  addNote(record: ApprovedUserNoteRecord): void;
  listNotes(workspaceId?: string | null, limit?: number): readonly ApprovedUserNoteRecord[];
  deleteNote(noteId: string): boolean;

  saveExternalResearch(record: ExternalResearchRecord): void;
  listExternalResearch(
    workspaceId?: string | null,
    limit?: number
  ): readonly ExternalResearchRecord[];
  deleteExternalResearch(researchId: string): boolean;

  clearWorkspaceMemory(workspaceId: string): void;
  clearAllMemory(): void;
  applyRetention(options: {
    readonly maxInvestigations: number;
    readonly retentionDays: number;
    readonly nowIso?: string;
  }): MemoryRetentionResult;
  close(): void;
}

function parseJsonStringArray(raw: unknown): readonly string[] {
  if (typeof raw !== "string" || raw.trim() === "") {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

export class InMemoryMemoryStore implements InvestigationMemoryStore {
  private readonly investigations = new Map<string, InvestigationMemoryRecord>();
  private readonly summaries = new Map<string, ProjectSummaryRecord>();
  private readonly notes = new Map<string, ApprovedUserNoteRecord>();
  private readonly research = new Map<string, ExternalResearchRecord>();

  isAvailable(): boolean {
    return true;
  }

  saveInvestigation(record: InvestigationMemoryRecord): void {
    this.investigations.set(record.id, {
      ...record,
      workspaceRootPaths: [...record.workspaceRootPaths],
      completedSteps: [...record.completedSteps],
      sources: record.sources.map((s) => ({ ...s })),
      toolRuns: record.toolRuns.map((t) => ({ ...t })),
    });
  }

  getInvestigation(investigationId: string): InvestigationMemoryRecord | null {
    return this.investigations.get(investigationId) ?? null;
  }

  listInvestigations(
    workspaceId?: string | null,
    limit = 50
  ): readonly InvestigationMemoryRecord[] {
    const safeLimit = Math.max(1, Math.min(limit, 500));
    return Array.from(this.investigations.values())
      .filter((item) => !workspaceId || item.workspaceId === workspaceId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, safeLimit);
  }

  deleteInvestigation(investigationId: string): boolean {
    return this.investigations.delete(investigationId);
  }

  saveProjectSummary(record: ProjectSummaryRecord): void {
    this.summaries.set(record.workspaceId, {
      ...record,
      keyModules: [...record.keyModules],
    });
  }

  getProjectSummary(workspaceId: string): ProjectSummaryRecord | null {
    return this.summaries.get(workspaceId) ?? null;
  }

  deleteProjectSummary(summaryId: string): boolean {
    for (const [key, item] of this.summaries.entries()) {
      if (item.id === summaryId) {
        return this.summaries.delete(key);
      }
    }
    return false;
  }

  addNote(record: ApprovedUserNoteRecord): void {
    this.notes.set(record.id, { ...record });
  }

  listNotes(workspaceId?: string | null, limit = 100): readonly ApprovedUserNoteRecord[] {
    const safeLimit = Math.max(1, Math.min(limit, 500));
    return Array.from(this.notes.values())
      .filter((item) => !workspaceId || item.workspaceId === workspaceId)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, safeLimit);
  }

  deleteNote(noteId: string): boolean {
    return this.notes.delete(noteId);
  }

  saveExternalResearch(record: ExternalResearchRecord): void {
    this.research.set(record.id, { ...record });
  }

  listExternalResearch(
    workspaceId?: string | null,
    limit = 100
  ): readonly ExternalResearchRecord[] {
    const safeLimit = Math.max(1, Math.min(limit, 500));
    return Array.from(this.research.values())
      .filter((item) => !workspaceId || item.workspaceId === workspaceId)
      .sort((a, b) => b.retrievedAt.localeCompare(a.retrievedAt))
      .slice(0, safeLimit);
  }

  deleteExternalResearch(researchId: string): boolean {
    return this.research.delete(researchId);
  }

  clearWorkspaceMemory(workspaceId: string): void {
    for (const [id, item] of this.investigations.entries()) {
      if (item.workspaceId === workspaceId) {
        this.investigations.delete(id);
      }
    }
    this.summaries.delete(workspaceId);
    for (const [id, item] of this.notes.entries()) {
      if (item.workspaceId === workspaceId) {
        this.notes.delete(id);
      }
    }
    for (const [id, item] of this.research.entries()) {
      if (item.workspaceId === workspaceId) {
        this.research.delete(id);
      }
    }
  }

  clearAllMemory(): void {
    this.investigations.clear();
    this.summaries.clear();
    this.notes.clear();
    this.research.clear();
  }

  applyRetention(options: {
    readonly maxInvestigations: number;
    readonly retentionDays: number;
    readonly nowIso?: string;
  }): MemoryRetentionResult {
    const nowMs = options.nowIso ? Date.parse(options.nowIso) : Date.now();
    const cutoffMs = (Number.isFinite(nowMs) ? nowMs : Date.now()) - options.retentionDays * 86_400_000;
    let deletedByAge = 0;
    let deletedByCap = 0;

    for (const [id, inv] of this.investigations.entries()) {
      const updatedMs = Date.parse(inv.updatedAt);
      if (Number.isFinite(updatedMs) && updatedMs < cutoffMs) {
        this.investigations.delete(id);
        deletedByAge += 1;
      }
    }

    const ordered = Array.from(this.investigations.values()).sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt)
    );
    if (ordered.length > options.maxInvestigations) {
      for (const excess of ordered.slice(options.maxInvestigations)) {
        this.investigations.delete(excess.id);
        deletedByCap += 1;
      }
    }

    return { deletedByAge, deletedByCap };
  }

  close(): void {
    // No external handles to release
  }
}

interface MemoryPreparedStatements {
  readonly upsertInvestigation: Statement;
  readonly getInvestigation: Statement;
  readonly deleteInvestigation: Statement;
  readonly deleteSourcesForInvestigation: Statement;
  readonly insertSource: Statement;
  readonly getSourcesForInvestigation: Statement;
  readonly deleteToolRunsForInvestigation: Statement;
  readonly insertToolRun: Statement;
  readonly getToolRunsForInvestigation: Statement;
  readonly upsertProjectSummary: Statement;
  readonly getProjectSummaryByWorkspace: Statement;
  readonly deleteProjectSummaryById: Statement;
  readonly upsertNote: Statement;
  readonly deleteNoteById: Statement;
  readonly insertResearch: Statement;
  readonly deleteResearchById: Statement;
}

export class SqliteMemoryStore implements InvestigationMemoryStore {
  private readonly connection: ManagedSqliteConnection;
  private readonly stmts: MemoryPreparedStatements;
  private finalized = false;

  constructor(connection: ManagedSqliteConnection) {
    this.connection = connection;
    const db = connection.getDatabase();
    this.stmts = {
      upsertInvestigation: db.prepare(`
        INSERT INTO investigations (
          id, session_id, workspace_id, workspace_name, workspace_roots_json,
          goal, mode, status, progress_summary, completed_steps_json,
          findings_summary, insufficient_evidence, clarification_required,
          clarification_prompt, index_version, runtime, created_at, updated_at,
          last_resumed_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          session_id = excluded.session_id,
          workspace_id = excluded.workspace_id,
          workspace_name = excluded.workspace_name,
          workspace_roots_json = excluded.workspace_roots_json,
          goal = excluded.goal,
          mode = excluded.mode,
          status = excluded.status,
          progress_summary = excluded.progress_summary,
          completed_steps_json = excluded.completed_steps_json,
          findings_summary = excluded.findings_summary,
          insufficient_evidence = excluded.insufficient_evidence,
          clarification_required = excluded.clarification_required,
          clarification_prompt = excluded.clarification_prompt,
          index_version = excluded.index_version,
          runtime = excluded.runtime,
          updated_at = excluded.updated_at,
          last_resumed_at = excluded.last_resumed_at
      `),
      getInvestigation: db.prepare("SELECT * FROM investigations WHERE id = ?"),
      deleteInvestigation: db.prepare("DELETE FROM investigations WHERE id = ?"),
      deleteSourcesForInvestigation: db.prepare(
        "DELETE FROM investigation_sources WHERE investigation_id = ?"
      ),
      insertSource: db.prepare(`
        INSERT INTO investigation_sources (
          id, investigation_id, root_id, root_name, relative_path, absolute_path,
          symbol_name, symbol_kind, start_line, end_line, file_hash, index_version,
          snippet_preview, essential, validation_status, stale_reason,
          validated_start_line, validated_end_line, validated_symbol_name, current_file_hash
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      getSourcesForInvestigation: db.prepare(
        "SELECT * FROM investigation_sources WHERE investigation_id = ? ORDER BY rowid ASC"
      ),
      deleteToolRunsForInvestigation: db.prepare(
        "DELETE FROM investigation_tool_runs WHERE investigation_id = ?"
      ),
      insertToolRun: db.prepare(`
        INSERT INTO investigation_tool_runs (
          id, investigation_id, seq, tool_name, args_summary, result_summary,
          ok, duration_ms, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      getToolRunsForInvestigation: db.prepare(
        "SELECT * FROM investigation_tool_runs WHERE investigation_id = ? ORDER BY seq ASC"
      ),
      upsertProjectSummary: db.prepare(`
        INSERT INTO project_summaries (
          id, workspace_id, workspace_name, summary_text, architecture_notes,
          key_modules_json, index_version, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(workspace_id) DO UPDATE SET
          workspace_name = excluded.workspace_name,
          summary_text = excluded.summary_text,
          architecture_notes = excluded.architecture_notes,
          key_modules_json = excluded.key_modules_json,
          index_version = excluded.index_version,
          updated_at = excluded.updated_at
      `),
      getProjectSummaryByWorkspace: db.prepare(
        "SELECT * FROM project_summaries WHERE workspace_id = ?"
      ),
      deleteProjectSummaryById: db.prepare("DELETE FROM project_summaries WHERE id = ?"),
      upsertNote: db.prepare(`
        INSERT INTO memory_notes (
          id, workspace_id, investigation_id, title, content, approved_by_user,
          created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          investigation_id = excluded.investigation_id,
          title = excluded.title,
          content = excluded.content,
          approved_by_user = excluded.approved_by_user,
          updated_at = excluded.updated_at
      `),
      deleteNoteById: db.prepare("DELETE FROM memory_notes WHERE id = ?"),
      insertResearch: db.prepare(`
        INSERT INTO investigation_research (
          id, workspace_id, investigation_id, query, source_title, source_url,
          snippet, retrieved_at, published_at, origin
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          snippet = excluded.snippet,
          retrieved_at = excluded.retrieved_at,
          published_at = excluded.published_at
      `),
      deleteResearchById: db.prepare("DELETE FROM investigation_research WHERE id = ?"),
    };
  }

  isAvailable(): boolean {
    if (this.finalized) {
      return false;
    }
    try {
      return this.connection.getDatabase().isOpen;
    } catch {
      return false;
    }
  }

  private mapSourceRow(row: Record<string, unknown>): InvestigationSourceRecord {
    const validatedStart =
      typeof row["validated_start_line"] === "number" ? row["validated_start_line"] : undefined;
    const validatedEnd =
      typeof row["validated_end_line"] === "number" ? row["validated_end_line"] : undefined;
    const validatedSymbol =
      typeof row["validated_symbol_name"] === "string"
        ? row["validated_symbol_name"]
        : row["validated_symbol_name"] === null
          ? null
          : undefined;
    const currentHash =
      typeof row["current_file_hash"] === "string"
        ? row["current_file_hash"]
        : row["current_file_hash"] === null
          ? null
          : undefined;

    return {
      id: String(row["id"] ?? ""),
      investigationId: String(row["investigation_id"] ?? ""),
      rootId: typeof row["root_id"] === "string" ? row["root_id"] : null,
      rootName: typeof row["root_name"] === "string" ? row["root_name"] : null,
      relativePath: String(row["relative_path"] ?? ""),
      absolutePath: typeof row["absolute_path"] === "string" ? row["absolute_path"] : null,
      symbolName: typeof row["symbol_name"] === "string" ? row["symbol_name"] : null,
      symbolKind: typeof row["symbol_kind"] === "string" ? row["symbol_kind"] : null,
      startLine: Number(row["start_line"] ?? 1),
      endLine: Number(row["end_line"] ?? 1),
      fileHash: typeof row["file_hash"] === "string" ? row["file_hash"] : null,
      indexVersion: typeof row["index_version"] === "string" ? row["index_version"] : null,
      snippetPreview: String(row["snippet_preview"] ?? ""),
      essential: Number(row["essential"] ?? 1) === 1,
      validationStatus: String(row["validation_status"] ?? "valid") as SourceValidationStatus,
      staleReason: typeof row["stale_reason"] === "string" ? row["stale_reason"] : null,
      ...(validatedStart !== undefined ? { validatedStartLine: validatedStart } : {}),
      ...(validatedEnd !== undefined ? { validatedEndLine: validatedEnd } : {}),
      ...(validatedSymbol !== undefined ? { validatedSymbolName: validatedSymbol } : {}),
      ...(currentHash !== undefined ? { currentFileHash: currentHash } : {}),
    };
  }

  private mapToolRunRow(row: Record<string, unknown>): InvestigationToolRunSummary {
    return {
      id: String(row["id"] ?? ""),
      investigationId: String(row["investigation_id"] ?? ""),
      toolName: String(row["tool_name"] ?? ""),
      argsSummary: String(row["args_summary"] ?? ""),
      resultSummary: String(row["result_summary"] ?? ""),
      ok: Number(row["ok"] ?? 0) === 1,
      durationMs: Number(row["duration_ms"] ?? 0),
      createdAt: String(row["created_at"] ?? ""),
    };
  }

  private hydrateInvestigation(row: Record<string, unknown>): InvestigationMemoryRecord {
    const id = String(row["id"] ?? "");
    const sourceRows = this.stmts.getSourcesForInvestigation.all([id]) as Record<
      string,
      unknown
    >[];
    const toolRows = this.stmts.getToolRunsForInvestigation.all([id]) as Record<
      string,
      unknown
    >[];

    return {
      id,
      sessionId: typeof row["session_id"] === "string" ? row["session_id"] : null,
      workspaceId: String(row["workspace_id"] ?? ""),
      workspaceName: String(row["workspace_name"] ?? ""),
      workspaceRootPaths: parseJsonStringArray(row["workspace_roots_json"]),
      goal: String(row["goal"] ?? ""),
      mode: String(row["mode"] ?? "investigate") as InvestigationMode,
      status: String(row["status"] ?? "completed") as InvestigationLifecycleStatus,
      progressSummary: String(row["progress_summary"] ?? ""),
      completedSteps: parseJsonStringArray(row["completed_steps_json"]),
      findingsSummary: String(row["findings_summary"] ?? ""),
      insufficientEvidence: Number(row["insufficient_evidence"] ?? 0) === 1,
      clarificationRequired: Number(row["clarification_required"] ?? 0) === 1,
      clarificationPrompt:
        typeof row["clarification_prompt"] === "string" ? row["clarification_prompt"] : null,
      indexVersion: typeof row["index_version"] === "string" ? row["index_version"] : null,
      runtime: (String(row["runtime"] ?? "direct") as AgentRuntimeKind),
      createdAt: String(row["created_at"] ?? ""),
      updatedAt: String(row["updated_at"] ?? ""),
      lastResumedAt:
        typeof row["last_resumed_at"] === "string" ? row["last_resumed_at"] : null,
      sources: sourceRows.map((s) => this.mapSourceRow(s)),
      toolRuns: toolRows.map((t) => this.mapToolRunRow(t)),
    };
  }

  saveInvestigation(record: InvestigationMemoryRecord): void {
    if (!this.isAvailable()) {
      return;
    }
    this.connection.runInTransaction(() => {
      this.stmts.upsertInvestigation.run([
        record.id,
        record.sessionId,
        record.workspaceId,
        record.workspaceName,
        JSON.stringify(record.workspaceRootPaths),
        record.goal,
        record.mode,
        record.status,
        record.progressSummary,
        JSON.stringify(record.completedSteps),
        record.findingsSummary,
        record.insufficientEvidence ? 1 : 0,
        record.clarificationRequired ? 1 : 0,
        record.clarificationPrompt,
        record.indexVersion,
        record.runtime,
        record.createdAt,
        record.updatedAt,
        record.lastResumedAt,
      ]);

      this.stmts.deleteSourcesForInvestigation.run([record.id]);
      for (const src of record.sources) {
        this.stmts.insertSource.run([
          src.id,
          record.id,
          src.rootId,
          src.rootName,
          src.relativePath,
          src.absolutePath,
          src.symbolName,
          src.symbolKind,
          src.startLine,
          src.endLine,
          src.fileHash,
          src.indexVersion,
          src.snippetPreview,
          src.essential ? 1 : 0,
          src.validationStatus,
          src.staleReason,
          src.validatedStartLine ?? null,
          src.validatedEndLine ?? null,
          src.validatedSymbolName ?? null,
          src.currentFileHash ?? null,
        ]);
      }

      this.stmts.deleteToolRunsForInvestigation.run([record.id]);
      for (let i = 0; i < record.toolRuns.length; i += 1) {
        const run = record.toolRuns[i]!;
        this.stmts.insertToolRun.run([
          run.id,
          record.id,
          i,
          run.toolName,
          run.argsSummary,
          run.resultSummary,
          run.ok ? 1 : 0,
          run.durationMs,
          run.createdAt,
        ]);
      }
    });
  }

  getInvestigation(investigationId: string): InvestigationMemoryRecord | null {
    if (!this.isAvailable()) {
      return null;
    }
    const row = this.stmts.getInvestigation.get([investigationId]) as Record<string, unknown> | null;
    return row ? this.hydrateInvestigation(row) : null;
  }

  listInvestigations(
    workspaceId?: string | null,
    limit = 50
  ): readonly InvestigationMemoryRecord[] {
    if (!this.isAvailable()) {
      return [];
    }
    const safeLimit = Math.max(1, Math.min(limit, 500));
    const db = this.connection.getDatabase();
    const rows = workspaceId
      ? (db.all(
          `SELECT * FROM investigations
           WHERE workspace_id = ?
           ORDER BY updated_at DESC LIMIT ?`,
          [workspaceId, safeLimit]
        ) as Record<string, unknown>[])
      : (db.all("SELECT * FROM investigations ORDER BY updated_at DESC LIMIT ?", [
          safeLimit,
        ]) as Record<string, unknown>[]);
    return rows.map((row) => this.hydrateInvestigation(row));
  }

  deleteInvestigation(investigationId: string): boolean {
    if (!this.isAvailable()) {
      return false;
    }
    let changes = 0;
    this.connection.runInTransaction(() => {
      const result = this.stmts.deleteInvestigation.run([investigationId]);
      changes = Number(result.changes ?? 0);
    });
    return changes > 0;
  }

  saveProjectSummary(record: ProjectSummaryRecord): void {
    if (!this.isAvailable()) {
      return;
    }
    this.connection.runInTransaction(() => {
      this.stmts.upsertProjectSummary.run([
        record.id,
        record.workspaceId,
        record.workspaceName,
        record.summaryText,
        record.architectureNotes,
        JSON.stringify(record.keyModules),
        record.indexVersion,
        record.createdAt,
        record.updatedAt,
      ]);
    });
  }

  getProjectSummary(workspaceId: string): ProjectSummaryRecord | null {
    if (!this.isAvailable()) {
      return null;
    }
    const row = this.stmts.getProjectSummaryByWorkspace.get([workspaceId]) as Record<
      string,
      unknown
    > | null;
    if (!row) {
      return null;
    }
    return {
      id: String(row["id"] ?? ""),
      workspaceId: String(row["workspace_id"] ?? ""),
      workspaceName: String(row["workspace_name"] ?? ""),
      summaryText: String(row["summary_text"] ?? ""),
      architectureNotes: String(row["architecture_notes"] ?? ""),
      keyModules: parseJsonStringArray(row["key_modules_json"]),
      indexVersion: typeof row["index_version"] === "string" ? row["index_version"] : null,
      createdAt: String(row["created_at"] ?? ""),
      updatedAt: String(row["updated_at"] ?? ""),
    };
  }

  deleteProjectSummary(summaryId: string): boolean {
    if (!this.isAvailable()) {
      return false;
    }
    const result = this.stmts.deleteProjectSummaryById.run([summaryId]);
    return Number(result.changes ?? 0) > 0;
  }

  addNote(record: ApprovedUserNoteRecord): void {
    if (!this.isAvailable()) {
      return;
    }
    this.connection.runInTransaction(() => {
      this.stmts.upsertNote.run([
        record.id,
        record.workspaceId,
        record.investigationId,
        record.title,
        record.content,
        1,
        record.createdAt,
        record.updatedAt,
      ]);
    });
  }

  listNotes(workspaceId?: string | null, limit = 100): readonly ApprovedUserNoteRecord[] {
    if (!this.isAvailable()) {
      return [];
    }
    const safeLimit = Math.max(1, Math.min(limit, 500));
    const db = this.connection.getDatabase();
    const rows = workspaceId
      ? (db.all(
          `SELECT * FROM memory_notes
           WHERE workspace_id = ?
           ORDER BY updated_at DESC LIMIT ?`,
          [workspaceId, safeLimit]
        ) as Record<string, unknown>[])
      : (db.all("SELECT * FROM memory_notes ORDER BY updated_at DESC LIMIT ?", [
          safeLimit,
        ]) as Record<string, unknown>[]);
    return rows.map((row) => ({
      id: String(row["id"] ?? ""),
      workspaceId: String(row["workspace_id"] ?? ""),
      investigationId:
        typeof row["investigation_id"] === "string" ? row["investigation_id"] : null,
      title: String(row["title"] ?? ""),
      content: String(row["content"] ?? ""),
      approvedByUser: true as const,
      createdAt: String(row["created_at"] ?? ""),
      updatedAt: String(row["updated_at"] ?? ""),
    }));
  }

  deleteNote(noteId: string): boolean {
    if (!this.isAvailable()) {
      return false;
    }
    const result = this.stmts.deleteNoteById.run([noteId]);
    return Number(result.changes ?? 0) > 0;
  }

  saveExternalResearch(record: ExternalResearchRecord): void {
    if (!this.isAvailable()) {
      return;
    }
    this.connection.runInTransaction(() => {
      this.stmts.insertResearch.run([
        record.id,
        record.workspaceId,
        record.investigationId,
        record.query,
        record.sourceTitle,
        record.sourceUrl,
        record.snippet,
        record.retrievedAt,
        record.publishedAt,
        "external_research",
      ]);
    });
  }

  listExternalResearch(
    workspaceId?: string | null,
    limit = 100
  ): readonly ExternalResearchRecord[] {
    if (!this.isAvailable()) {
      return [];
    }
    const safeLimit = Math.max(1, Math.min(limit, 500));
    const db = this.connection.getDatabase();
    const rows = workspaceId
      ? (db.all(
          `SELECT * FROM investigation_research
           WHERE workspace_id = ?
           ORDER BY retrieved_at DESC LIMIT ?`,
          [workspaceId, safeLimit]
        ) as Record<string, unknown>[])
      : (db.all("SELECT * FROM investigation_research ORDER BY retrieved_at DESC LIMIT ?", [
          safeLimit,
        ]) as Record<string, unknown>[]);
    return rows.map((row) => ({
      id: String(row["id"] ?? ""),
      workspaceId: String(row["workspace_id"] ?? ""),
      investigationId:
        typeof row["investigation_id"] === "string" ? row["investigation_id"] : null,
      query: String(row["query"] ?? ""),
      sourceTitle: String(row["source_title"] ?? ""),
      sourceUrl: String(row["source_url"] ?? ""),
      snippet: String(row["snippet"] ?? ""),
      retrievedAt: String(row["retrieved_at"] ?? ""),
      publishedAt: typeof row["published_at"] === "string" ? row["published_at"] : null,
      origin: "external_research" as const,
    }));
  }

  deleteExternalResearch(researchId: string): boolean {
    if (!this.isAvailable()) {
      return false;
    }
    const result = this.stmts.deleteResearchById.run([researchId]);
    return Number(result.changes ?? 0) > 0;
  }

  clearWorkspaceMemory(workspaceId: string): void {
    if (!this.isAvailable()) {
      return;
    }
    this.connection.runInTransaction((db) => {
      db.run("DELETE FROM investigations WHERE workspace_id = ?", [workspaceId]);
      db.run("DELETE FROM project_summaries WHERE workspace_id = ?", [workspaceId]);
      db.run("DELETE FROM memory_notes WHERE workspace_id = ?", [workspaceId]);
      db.run("DELETE FROM investigation_research WHERE workspace_id = ?", [workspaceId]);
    });
  }

  clearAllMemory(): void {
    if (!this.isAvailable()) {
      return;
    }
    this.connection.runInTransaction((db) => {
      db.run("DELETE FROM investigations");
      db.run("DELETE FROM project_summaries");
      db.run("DELETE FROM memory_notes");
      db.run("DELETE FROM investigation_research");
    });
  }

  applyRetention(options: {
    readonly maxInvestigations: number;
    readonly retentionDays: number;
    readonly nowIso?: string;
  }): MemoryRetentionResult {
    if (!this.isAvailable()) {
      return { deletedByAge: 0, deletedByCap: 0 };
    }
    const nowMs = options.nowIso ? Date.parse(options.nowIso) : Date.now();
    const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
    const cutoffIso = new Date(safeNowMs - options.retentionDays * 86_400_000).toISOString();

    let deletedByAge = 0;
    let deletedByCap = 0;

    this.connection.runInTransaction((db) => {
      const ageRes = db.run("DELETE FROM investigations WHERE updated_at < ?", [cutoffIso]);
      deletedByAge = Number(ageRes.changes ?? 0);

      const maxKeep = Math.max(1, Math.round(options.maxInvestigations));
      const excessRows = db.all(
        `SELECT id FROM investigations
         ORDER BY updated_at DESC
         LIMIT -1 OFFSET ?`,
        [maxKeep]
      ) as Record<string, unknown>[];
      for (const row of excessRows) {
        const id = row["id"];
        if (typeof id === "string") {
          const capRes = this.stmts.deleteInvestigation.run([id]);
          deletedByCap += Number(capRes.changes ?? 0);
        }
      }
    });

    return { deletedByAge, deletedByCap };
  }

  close(): void {
    if (this.finalized) {
      return;
    }
    this.finalized = true;
    for (const stmt of Object.values(this.stmts) as Statement[]) {
      try {
        if (!stmt.isFinalized) {
          stmt.finalize();
        }
      } catch {
        // Continue finalizing remaining prepared statements
      }
    }
  }
}
