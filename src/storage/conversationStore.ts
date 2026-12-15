import type { Statement } from "node-sqlite3-wasm";
import type {
  ActiveEditorContextSummary,
  AgentExecutionStatus,
  ConversationMessageRecord,
  ConversationModality,
  ConversationRole,
  ConversationSummaryItem,
  HumourLevel,
  InvestigationMode,
  NavigationSourceReference,
  PersonalityConfig,
  PersonalityMode,
  RetrievalEvidenceItem,
} from "../contracts/messages.js";
import type { ManagedSqliteConnection } from "./sqliteDatabase.js";

export interface PersistedConversationRecord {
  readonly sessionId: string;
  readonly workspaceId: string | null;
  readonly workspaceName: string;
  readonly title: string;
  readonly personality: PersonalityConfig;
  readonly activeEditorContext: ActiveEditorContextSummary | null;
  readonly pinnedFiles: readonly NavigationSourceReference[];
  readonly lastInvestigationSummary: string | null;
  readonly lastInvestigationStatus: AgentExecutionStatus | null;
  readonly rollingHumourHistory: readonly string[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly messages: readonly ConversationMessageRecord[];
}

export interface ConversationStore {
  listSessionSummaries(limit?: number): readonly ConversationSummaryItem[];
  getSession(sessionId: string): PersistedConversationRecord | null;
  getLatestSession(workspaceId?: string | null): PersistedConversationRecord | null;
  saveSession(record: PersistedConversationRecord): void;
  close(): void;
}

function safeParseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || raw.trim() === "") {
    return fallback;
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class InMemoryConversationStore implements ConversationStore {
  private readonly sessions = new Map<string, PersistedConversationRecord>();

  listSessionSummaries(limit = 20): readonly ConversationSummaryItem[] {
    return Array.from(this.sessions.values())
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit)
      .map((s) => ({
        sessionId: s.sessionId,
        title: s.title,
        updatedAt: s.updatedAt,
        messageCount: s.messages.length,
        personalityMode: s.personality.mode,
      }));
  }

  getSession(sessionId: string): PersistedConversationRecord | null {
    return this.sessions.get(sessionId) ?? null;
  }

  getLatestSession(workspaceId?: string | null): PersistedConversationRecord | null {
    const candidates = Array.from(this.sessions.values()).filter((s) =>
      workspaceId ? s.workspaceId === workspaceId || s.workspaceId === null : true
    );
    candidates.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return candidates[0] ?? null;
  }

  saveSession(record: PersistedConversationRecord): void {
    this.sessions.set(record.sessionId, record);
  }

  close(): void {
    // No external resources held.
  }
}

export class SqliteConversationStore implements ConversationStore {
  private readonly connection: ManagedSqliteConnection;
  private readonly stmts: {
    readonly upsertSession: Statement;
    readonly getSession: Statement;
    readonly deleteMessagesForSession: Statement;
    readonly insertMessage: Statement;
    readonly getMessagesForSession: Statement;
  };
  private finalized = false;

  constructor(connection: ManagedSqliteConnection) {
    this.connection = connection;
    const db = connection.getDatabase();
    this.stmts = {
      upsertSession: db.prepare(`
        INSERT INTO conversations (
          id, workspace_id, workspace_name, title, personality_mode, humour_level,
          active_context_json, pinned_refs_json, investigation_state_json,
          rolling_humour_json, created_at, updated_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          workspace_id = excluded.workspace_id,
          workspace_name = excluded.workspace_name,
          title = excluded.title,
          personality_mode = excluded.personality_mode,
          humour_level = excluded.humour_level,
          active_context_json = excluded.active_context_json,
          pinned_refs_json = excluded.pinned_refs_json,
          investigation_state_json = excluded.investigation_state_json,
          rolling_humour_json = excluded.rolling_humour_json,
          updated_at = excluded.updated_at
      `),
      getSession: db.prepare("SELECT * FROM conversations WHERE id = ?"),
      deleteMessagesForSession: db.prepare("DELETE FROM conversation_messages WHERE session_id = ?"),
      insertMessage: db.prepare(`
        INSERT INTO conversation_messages (
          id, session_id, seq, role, modality, content, personality_mode,
          investigation_mode, evidence_json, status, error_message, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      getMessagesForSession: db.prepare(
        "SELECT * FROM conversation_messages WHERE session_id = ? ORDER BY seq ASC"
      ),
    };
  }

  private mapMessages(sessionId: string): readonly ConversationMessageRecord[] {
    const rows = this.stmts.getMessagesForSession.all([sessionId]) as Record<string, unknown>[];
    return rows.map((row) => ({
      id: String(row["id"]),
      sessionId: String(row["session_id"]),
      role: String(row["role"]) as ConversationRole,
      modality: (typeof row["modality"] === "string" ? row["modality"] : "text") as ConversationModality,
      content: String(row["content"]),
      personalityMode: String(row["personality_mode"]) as PersonalityMode,
      mode: String(row["investigation_mode"]) as InvestigationMode,
      evidence: safeParseJson<readonly RetrievalEvidenceItem[]>(row["evidence_json"], []),
      status: String(row["status"]) as ConversationMessageRecord["status"],
      errorMessage: typeof row["error_message"] === "string" ? row["error_message"] : null,
      timestamp: String(row["created_at"]),
    }));
  }

  private mapSessionRow(row: Record<string, unknown>): PersistedConversationRecord {
    const sessionId = String(row["id"]);
    const invState = safeParseJson<{
      summary?: string | null;
      status?: AgentExecutionStatus | null;
    } | null>(row["investigation_state_json"], null);

    return {
      sessionId,
      workspaceId: typeof row["workspace_id"] === "string" ? row["workspace_id"] : null,
      workspaceName: String(row["workspace_name"]),
      title: String(row["title"]),
      personality: {
        mode: String(row["personality_mode"]) as PersonalityMode,
        humourLevel: String(row["humour_level"]) as HumourLevel,
      },
      activeEditorContext: safeParseJson<ActiveEditorContextSummary | null>(
        row["active_context_json"],
        null
      ),
      pinnedFiles: safeParseJson<readonly NavigationSourceReference[]>(row["pinned_refs_json"], []),
      lastInvestigationSummary: invState?.summary ?? null,
      lastInvestigationStatus: invState?.status ?? null,
      rollingHumourHistory: safeParseJson<readonly string[]>(row["rolling_humour_json"], []),
      createdAt: String(row["created_at"]),
      updatedAt: String(row["updated_at"]),
      messages: this.mapMessages(sessionId),
    };
  }

  private isAvailable(): boolean {
    if (this.finalized) {
      return false;
    }
    try {
      this.connection.getDatabase();
      return true;
    } catch {
      return false;
    }
  }

  listSessionSummaries(limit = 20): readonly ConversationSummaryItem[] {
    if (!this.isAvailable()) {
      return [];
    }
    const db = this.connection.getDatabase();
    const rows = db.all(
      `SELECT c.id, c.title, c.updated_at, c.personality_mode,
              (SELECT COUNT(*) FROM conversation_messages m WHERE m.session_id = c.id) AS msg_count
       FROM conversations c
       ORDER BY c.updated_at DESC
       LIMIT ?`,
      [limit]
    ) as Record<string, unknown>[];
    return rows.map((row) => ({
      sessionId: String(row["id"]),
      title: String(row["title"]),
      updatedAt: String(row["updated_at"]),
      messageCount: Number(row["msg_count"] ?? 0),
      personalityMode: String(row["personality_mode"]) as PersonalityMode,
    }));
  }

  getSession(sessionId: string): PersistedConversationRecord | null {
    if (!this.isAvailable()) {
      return null;
    }
    const row = this.stmts.getSession.get([sessionId]) as Record<string, unknown> | null;
    return row ? this.mapSessionRow(row) : null;
  }

  getLatestSession(workspaceId?: string | null): PersistedConversationRecord | null {
    if (!this.isAvailable()) {
      return null;
    }
    const db = this.connection.getDatabase();
    const rows = workspaceId
      ? (db.all(
          `SELECT * FROM conversations
           WHERE workspace_id = ? OR workspace_id IS NULL
           ORDER BY updated_at DESC LIMIT 1`,
          [workspaceId]
        ) as Record<string, unknown>[])
      : (db.all("SELECT * FROM conversations ORDER BY updated_at DESC LIMIT 1") as Record<
          string,
          unknown
        >[]);
    return rows[0] ? this.mapSessionRow(rows[0]) : null;
  }

  saveSession(record: PersistedConversationRecord): void {
    if (!this.isAvailable()) {
      return;
    }
    this.connection.runInTransaction(() => {
      this.stmts.upsertSession.run([
        record.sessionId,
        record.workspaceId,
        record.workspaceName,
        record.title,
        record.personality.mode,
        record.personality.humourLevel,
        record.activeEditorContext ? JSON.stringify(record.activeEditorContext) : null,
        JSON.stringify(record.pinnedFiles),
        JSON.stringify({
          summary: record.lastInvestigationSummary,
          status: record.lastInvestigationStatus,
        }),
        JSON.stringify(record.rollingHumourHistory),
        record.createdAt,
        record.updatedAt,
      ]);

      this.stmts.deleteMessagesForSession.run([record.sessionId]);
      for (let i = 0; i < record.messages.length; i += 1) {
        const msg = record.messages[i]!;
        this.stmts.insertMessage.run([
          msg.id,
          record.sessionId,
          i,
          msg.role,
          msg.modality,
          msg.content,
          msg.personalityMode,
          msg.mode,
          JSON.stringify(msg.evidence),
          msg.status,
          msg.errorMessage,
          msg.timestamp,
        ]);
      }
    });
  }

  close(): void {
    if (this.finalized) {
      return;
    }
    this.finalized = true;
    const stmtList = [
      this.stmts.upsertSession,
      this.stmts.getSession,
      this.stmts.deleteMessagesForSession,
      this.stmts.insertMessage,
      this.stmts.getMessagesForSession,
    ];
    for (const stmt of stmtList) {
      try {
        stmt.finalize();
      } catch {
        // Ignore already-finalized statements on close
      }
    }
  }
}
