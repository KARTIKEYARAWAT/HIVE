import { randomUUID } from "node:crypto";
import type { InvestigationCoordinator } from "../agent/investigationCoordinator.js";
import type {
  ActiveEditorContextSummary,
  AgentInvestigationState,
  ConversationMessageRecord,
  ConversationModality,
  ConversationSessionSnapshot,
  ConversationSummaryItem,
  HumourLevel,
  InvestigationMode,
  NavigationSourceReference,
  PersonalityConfig,
  PersonalityMode,
  RetrievalEvidenceItem,
} from "../contracts/messages.js";
import type { Logger } from "../logging/logger.js";
import type {
  ConversationStore,
  PersistedConversationRecord,
} from "../storage/conversationStore.js";
import { InMemoryConversationStore } from "../storage/conversationStore.js";
import {
  appendRollingHumour,
  buildPersonalitySystemAppendix,
  evaluateHumourSuppression,
  isRepetitiveHumour,
} from "./personalityEngine.js";

export type ActiveEditorContextProvider = () => Promise<ActiveEditorContextSummary | null>;

export interface ConversationManagerDeps {
  readonly coordinator: InvestigationCoordinator;
  readonly store?: ConversationStore;
  readonly getWorkspaceInfo: () => { readonly workspaceId: string | null; readonly workspaceName: string };
  readonly getDefaultPersonality: () => PersonalityConfig;
  readonly getActiveEditorContext?: ActiveEditorContextProvider;
  readonly logger: Logger;
}

const DEICTIC_FOLLOWUP_PATTERN =
  /\b(this|that|it|them|those|there|same file|above|previous|earlier|more|why|what about|how does it)\b/i;

function deduplicateRefs(
  refs: readonly NavigationSourceReference[],
  limit = 10
): readonly NavigationSourceReference[] {
  const seen = new Set<string>();
  const out: NavigationSourceReference[] = [];
  for (const ref of refs) {
    const key = `${ref.rootId ?? ref.rootName ?? ""}:${ref.relativePath}:${ref.startLine}:${ref.symbolName ?? ""}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push(ref);
    if (out.length >= limit) {
      break;
    }
  }
  return out;
}

export class ConversationManager {
  private readonly deps: ConversationManagerDeps;
  private readonly store: ConversationStore;
  private readonly logger: Logger;
  private activeSession: PersistedConversationRecord | null = null;
  private activeRun: { readonly sessionId: string; readonly controller: AbortController } | null = null;
  private runSequence = 0;
  private latestRunningState: {
    readonly isRunning: boolean;
    readonly statusMessage: string | null;
    readonly humourSuppressedReason: string | null;
  } = {
    isRunning: false,
    statusMessage: null,
    humourSuppressedReason: null,
  };

  constructor(deps: ConversationManagerDeps) {
    this.deps = deps;
    this.store = deps.store ?? new InMemoryConversationStore();
    this.logger = deps.logger.child("conversation");
  }

  private createFreshSession(title?: string): PersistedConversationRecord {
    const now = new Date().toISOString();
    const ws = this.deps.getWorkspaceInfo();
    const personality = this.deps.getDefaultPersonality();
    const record: PersistedConversationRecord = {
      sessionId: `sess_${randomUUID()}`,
      workspaceId: ws.workspaceId,
      workspaceName: ws.workspaceName,
      title: title?.trim() || `Conversation ${now.slice(11, 16)}`,
      personality,
      activeEditorContext: null,
      pinnedFiles: [],
      lastInvestigationSummary: null,
      lastInvestigationStatus: null,
      rollingHumourHistory: [],
      createdAt: now,
      updatedAt: now,
      messages: [],
    };
    this.store.saveSession(record);
    return record;
  }

  private ensureActiveSession(): PersistedConversationRecord {
    if (this.activeSession !== null) {
      return this.activeSession;
    }
    const ws = this.deps.getWorkspaceInfo();
    const latest = this.store.getLatestSession(ws.workspaceId);
    if (latest !== null) {
      this.activeSession = latest;
      return latest;
    }
    const created = this.createFreshSession("Current Session");
    this.activeSession = created;
    return created;
  }

  async getSnapshot(): Promise<{
    readonly session: ConversationSessionSnapshot;
    readonly sessions: readonly ConversationSummaryItem[];
  }> {
    const base = this.ensureActiveSession();
    const editorContext = this.deps.getActiveEditorContext
      ? await this.deps.getActiveEditorContext().catch(() => base.activeEditorContext)
      : base.activeEditorContext;
    const ws = this.deps.getWorkspaceInfo();
    const updated: PersistedConversationRecord = {
      ...base,
      workspaceId: ws.workspaceId,
      workspaceName: ws.workspaceName,
      activeEditorContext: editorContext,
    };
    this.activeSession = updated;
    return {
      session: {
        sessionId: updated.sessionId,
        title: updated.title,
        createdAt: updated.createdAt,
        updatedAt: updated.updatedAt,
        workspaceName: updated.workspaceName,
        activeEditorContext: updated.activeEditorContext,
        pinnedFiles: updated.pinnedFiles,
        personality: updated.personality,
        lastInvestigationSummary: updated.lastInvestigationSummary,
        lastInvestigationStatus: updated.lastInvestigationStatus,
        isRunning: this.latestRunningState.isRunning,
        statusMessage: this.latestRunningState.statusMessage,
        humourSuppressedReason: this.latestRunningState.humourSuppressedReason,
        messages: updated.messages,
      },
      sessions: this.store.listSessionSummaries(),
    };
  }

  async createNewSession(title?: string): Promise<{
    readonly session: ConversationSessionSnapshot;
    readonly sessions: readonly ConversationSummaryItem[];
  }> {
    this.cancelActiveTurn();
    this.activeSession = this.createFreshSession(title);
    this.latestRunningState = {
      isRunning: false,
      statusMessage: null,
      humourSuppressedReason: null,
    };
    return this.getSnapshot();
  }

  async switchSession(sessionId: string): Promise<{
    readonly session: ConversationSessionSnapshot;
    readonly sessions: readonly ConversationSummaryItem[];
  }> {
    this.cancelActiveTurn();
    const found = this.store.getSession(sessionId);
    if (found) {
      this.activeSession = found;
      this.latestRunningState = {
        isRunning: false,
        statusMessage: null,
        humourSuppressedReason: null,
      };
    }
    return this.getSnapshot();
  }

  async setPersonality(update: {
    readonly mode?: PersonalityMode;
    readonly humourLevel?: HumourLevel;
    readonly sessionId?: string;
  }): Promise<{
    readonly session: ConversationSessionSnapshot;
    readonly sessions: readonly ConversationSummaryItem[];
  }> {
    const target =
      update.sessionId !== undefined
        ? this.store.getSession(update.sessionId) ?? this.ensureActiveSession()
        : this.ensureActiveSession();
    const next: PersistedConversationRecord = {
      ...target,
      personality: {
        mode: update.mode ?? target.personality.mode,
        humourLevel: update.humourLevel ?? target.personality.humourLevel,
      },
      updatedAt: new Date().toISOString(),
    };
    this.store.saveSession(next);
    if (this.activeSession?.sessionId === next.sessionId) {
      this.activeSession = next;
    }
    return this.getSnapshot();
  }

  cancelActiveTurn(sessionId?: string): boolean {
    if (!this.activeRun) {
      return false;
    }
    if (sessionId !== undefined && this.activeRun.sessionId !== sessionId) {
      return false;
    }
    this.activeRun.controller.abort();
    this.deps.coordinator.cancelActiveRun();
    return true;
  }

  dispose(): void {
    this.cancelActiveTurn();
    this.store.close();
  }

  private buildEnrichedRetrievalQuery(
    query: string,
    session: PersistedConversationRecord,
    editorCtx: ActiveEditorContextSummary | null
  ): string {
    const wordCount = query.trim().split(/\s+/).length;
    const isDeictic = wordCount <= 5 || DEICTIC_FOLLOWUP_PATTERN.test(query);
    if (!isDeictic) {
      return query;
    }
    const hints: string[] = [];
    if (editorCtx?.currentSymbol?.name) {
      hints.push(editorCtx.currentSymbol.name);
    }
    if (editorCtx?.relativePath) {
      hints.push(editorCtx.relativePath);
    }
    const lastEvidence = session.messages
      .slice()
      .reverse()
      .find((m) => m.evidence.length > 0)?.evidence[0];
    if (lastEvidence?.symbolName) {
      hints.push(lastEvidence.symbolName);
    } else if (lastEvidence?.relativePath) {
      hints.push(lastEvidence.relativePath);
    }
    if (hints.length === 0) {
      return query;
    }
    return `${query} ${Array.from(new Set(hints)).join(" ")}`;
  }

  private buildContextualPrompt(
    query: string,
    session: PersistedConversationRecord,
    editorCtx: ActiveEditorContextSummary | null
  ): string {
    const sections: string[] = [`Workspace: ${session.workspaceName}`];
    if (editorCtx?.relativePath) {
      sections.push(
        `Active File: ${editorCtx.relativePath}${
          editorCtx.cursorLine !== null ? `:L${editorCtx.cursorLine}` : ""
        }`
      );
    }
    if (editorCtx?.currentSymbol) {
      sections.push(
        `Current Symbol: ${editorCtx.currentSymbol.kind} ${editorCtx.currentSymbol.name} (L${editorCtx.currentSymbol.startLine}-L${editorCtx.currentSymbol.endLine})`
      );
    }
    if (editorCtx?.selectedCode) {
      sections.push(
        `Selected Code (L${editorCtx.selectedCode.startLine}-L${editorCtx.selectedCode.endLine}):\n\`\`\`\n${editorCtx.selectedCode.text.slice(0, 1200)}\n\`\`\``
      );
    }
    if (session.pinnedFiles.length > 0) {
      sections.push(
        `Relevant Prior References: ${session.pinnedFiles
          .slice(0, 5)
          .map((r) => `${r.relativePath}:L${r.startLine}`)
          .join(", ")}`
      );
    }
    if (session.lastInvestigationSummary) {
      sections.push(
        `Previous Investigation Context (${session.lastInvestigationStatus ?? "completed"}): ${session.lastInvestigationSummary.slice(0, 400)}`
      );
    }

    const recentHistory = session.messages.slice(-6);
    if (recentHistory.length > 0) {
      const historyLines = recentHistory.map(
        (m) => `[${m.role}/${m.modality}] ${m.content.slice(0, 320)}`
      );
      sections.push(`Recent Conversation History:\n${historyLines.join("\n")}`);
    }

    sections.push(`Current Developer Request: ${query}`);
    return sections.join("\n\n");
  }

  async sendMessage(
    options: {
      readonly query: string;
      readonly mode?: InvestigationMode;
      readonly sessionId?: string;
      readonly modality?: ConversationModality;
      readonly signal?: AbortSignal;
    },
    onUpdate?: (snapshot: {
      readonly session: ConversationSessionSnapshot;
      readonly sessions: readonly ConversationSummaryItem[];
    }) => void
  ): Promise<{
    readonly session: ConversationSessionSnapshot;
    readonly sessions: readonly ConversationSummaryItem[];
  }> {
    const trimmed = options.query.trim();
    if (options.sessionId) {
      const loaded = this.store.getSession(options.sessionId);
      if (loaded) {
        this.activeSession = loaded;
      }
    }

    this.cancelActiveTurn();
    this.runSequence += 1;
    const runSeq = this.runSequence;
    const isSuperseded = (): boolean => this.runSequence !== runSeq;

    let session = this.ensureActiveSession();
    const editorCtx = this.deps.getActiveEditorContext
      ? await this.deps.getActiveEditorContext().catch(() => null)
      : session.activeEditorContext;
    const ws = this.deps.getWorkspaceInfo();

    const controller = new AbortController();
    this.activeRun = { sessionId: session.sessionId, controller };
    const onExternalAbort = (): void => controller.abort();
    options.signal?.addEventListener("abort", onExternalAbort, { once: true });

    const resolvedMode: InvestigationMode = options.mode ?? "explain";
    const modality: ConversationModality = options.modality ?? "text";
    const now = new Date().toISOString();

    const userMsg: ConversationMessageRecord = {
      id: `msg_${randomUUID()}`,
      sessionId: session.sessionId,
      role: "user",
      modality,
      content: trimmed,
      timestamp: now,
      personalityMode: session.personality.mode,
      mode: resolvedMode,
      evidence: [],
      status: "completed",
      errorMessage: null,
    };

    const assistantMsgId = `msg_${randomUUID()}`;
    const assistantMsg: ConversationMessageRecord = {
      id: assistantMsgId,
      sessionId: session.sessionId,
      role: "assistant",
      modality,
      content: "",
      timestamp: now,
      personalityMode: session.personality.mode,
      mode: resolvedMode,
      evidence: [],
      status: "streaming",
      errorMessage: null,
    };

    const suppression = evaluateHumourSuppression({
      personality: session.personality,
      query: trimmed,
      recentMessages: session.messages,
    });

    const title =
      session.messages.length === 0 ? trimmed.slice(0, 64) : session.title;

    const retrievalQuery = this.buildEnrichedRetrievalQuery(trimmed, session, editorCtx);
    const contextualPrompt = this.buildContextualPrompt(trimmed, session, editorCtx);

    session = {
      ...session,
      workspaceId: ws.workspaceId,
      workspaceName: ws.workspaceName,
      title,
      activeEditorContext: editorCtx,
      updatedAt: now,
      messages: [...session.messages, userMsg, assistantMsg],
    };
    this.activeSession = session;
    this.store.saveSession(session);
    this.latestRunningState = {
      isRunning: true,
      statusMessage: "Gathering grounded evidence...",
      humourSuppressedReason: suppression.reason,
    };

    const emitSnapshot = async (): Promise<{
      readonly session: ConversationSessionSnapshot;
      readonly sessions: readonly ConversationSummaryItem[];
    }> => {
      const snap = {
        session: {
          sessionId: session.sessionId,
          title: session.title,
          createdAt: session.createdAt,
          updatedAt: session.updatedAt,
          workspaceName: session.workspaceName,
          activeEditorContext: session.activeEditorContext,
          pinnedFiles: session.pinnedFiles,
          personality: session.personality,
          lastInvestigationSummary: session.lastInvestigationSummary,
          lastInvestigationStatus: session.lastInvestigationStatus,
          isRunning: this.latestRunningState.isRunning,
          statusMessage: this.latestRunningState.statusMessage,
          humourSuppressedReason: this.latestRunningState.humourSuppressedReason,
          messages: session.messages,
        },
        sessions: this.store.listSessionSummaries(),
      };
      if (!isSuperseded()) {
        onUpdate?.(snap);
      }
      return snap;
    };

    await emitSnapshot();

    const updateAssistantMessage = (
      patch: Partial<ConversationMessageRecord>,
      extraSessionPatch?: Partial<PersistedConversationRecord>
    ): void => {
      const messages = session.messages.map((m) =>
        m.id === assistantMsgId ? { ...m, ...patch } : m
      );
      session = {
        ...session,
        ...(extraSessionPatch ?? {}),
        updatedAt: new Date().toISOString(),
        messages,
      };
      if (!isSuperseded()) {
        this.activeSession = session;
      }
    };

    const runCoordinatorOnce = async (
      avoidPhrases?: readonly string[]
    ): Promise<AgentInvestigationState> => {
      const systemAppendix = buildPersonalitySystemAppendix({
        personality: session.personality,
        suppression,
        ...(avoidPhrases && avoidPhrases.length > 0 ? { avoidHumourPhrases: avoidPhrases } : {}),
        activeEditorContext: editorCtx,
      });

      return this.deps.coordinator.investigate({
        query: trimmed,
        retrievalQuery,
        modelPromptOverride: contextualPrompt,
        systemInstructionAppendix: systemAppendix,
        mode: resolvedMode,
        allowNavigation: false,
        signal: controller.signal,
        onStateUpdate: (liveState) => {
          if (isSuperseded()) {
            return;
          }
          const latestStep = liveState.steps[liveState.steps.length - 1];
          this.latestRunningState = {
            isRunning: true,
            statusMessage: latestStep ? `${latestStep.name}: ${latestStep.summary}` : null,
            humourSuppressedReason: suppression.reason,
          };
          updateAssistantMessage({
            content: liveState.modelText,
            evidence: liveState.evidence,
            status: "streaming",
            errorMessage: liveState.errorMessage,
          });
          void emitSnapshot();
        },
      });
    };

    try {
      let result = await runCoordinatorOnce();

      // At most 1 regeneration attempt if active humour repeats phrasing from rolling history (10-20).
      const humourActive =
        !suppression.suppressed &&
        session.personality.humourLevel !== "off" &&
        session.personality.mode !== "professional";

      if (
        humourActive &&
        result.status === "completed" &&
        result.modelText.trim().length > 0 &&
        !controller.signal.aborted &&
        !isSuperseded() &&
        isRepetitiveHumour(result.modelText, session.rollingHumourHistory)
      ) {
        this.logger.info("Detected repetitive humorous framing; executing 1 bounded regeneration", {
          sessionId: session.sessionId,
        });
        this.latestRunningState = {
          isRunning: true,
          statusMessage: "Refreshing repetitive humour phrasing...",
          humourSuppressedReason: suppression.reason,
        };
        await emitSnapshot();
        result = await runCoordinatorOnce(session.rollingHumourHistory);
      }

      const newRefs: NavigationSourceReference[] = result.evidence.map((e: RetrievalEvidenceItem) => ({
        ...(e.rootId !== undefined ? { rootId: e.rootId } : {}),
        ...(e.rootName !== undefined ? { rootName: e.rootName } : {}),
        relativePath: e.relativePath,
        startLine: e.startLine,
        endLine: e.endLine,
        symbolName: e.symbolName,
      }));

      const nextPinned = deduplicateRefs([...newRefs, ...session.pinnedFiles]);
      const nextRollingHumour =
        humourActive && result.status === "completed" && result.modelText.trim().length > 0
          ? appendRollingHumour(session.rollingHumourHistory, result.modelText)
          : session.rollingHumourHistory;

      this.latestRunningState = {
        isRunning: false,
        statusMessage: null,
        humourSuppressedReason: suppression.reason,
      };

      updateAssistantMessage(
        {
          content: result.modelText,
          evidence: result.evidence,
          status:
            result.status === "running"
              ? "completed"
              : (result.status as ConversationMessageRecord["status"]),
          errorMessage: result.errorMessage,
        },
        {
          pinnedFiles: nextPinned,
          lastInvestigationSummary:
            result.status === "completed" && result.modelText.trim().length > 0
              ? result.modelText.slice(0, 500)
              : session.lastInvestigationSummary,
          lastInvestigationStatus: result.status,
          rollingHumourHistory: nextRollingHumour,
        }
      );

      this.store.saveSession(session);
      return emitSnapshot();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.latestRunningState = {
        isRunning: false,
        statusMessage: null,
        humourSuppressedReason: suppression.reason,
      };
      updateAssistantMessage({
        status: controller.signal.aborted ? "cancelled" : "failed",
        errorMessage: controller.signal.aborted ? "Conversation turn cancelled." : msg,
      });
      this.store.saveSession(session);
      return emitSnapshot();
    } finally {
      options.signal?.removeEventListener("abort", onExternalAbort);
      if (this.activeRun?.sessionId === session.sessionId && isSuperseded() === false) {
        this.activeRun = null;
      }
    }
  }
}
