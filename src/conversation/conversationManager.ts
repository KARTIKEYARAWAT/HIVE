import { randomUUID } from "node:crypto";
import type { InvestigationCoordinator } from "../agent/investigationCoordinator.js";
import type {
  ActiveEditorContextSummary,
  AgentExecutionStatus,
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

interface ActiveRunState {
  readonly runSeq: number;
  readonly sessionId: string;
  readonly assistantMsgId: string | null;
  readonly controller: AbortController;
  readonly humourSuppressedReason: string | null;
}

interface RunningUiStatus {
  readonly isRunning: boolean;
  readonly statusMessage: string | null;
  readonly humourSuppressedReason: string | null;
}

const IDLE_RUNNING_STATE: RunningUiStatus = {
  isRunning: false,
  statusMessage: null,
  humourSuppressedReason: null,
};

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
  private activeRun: ActiveRunState | null = null;
  private runSequence = 0;
  private latestRunningState: RunningUiStatus = IDLE_RUNNING_STATE;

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
      const latest = this.store.getSession(this.activeSession.sessionId);
      if (latest !== null) {
        this.activeSession = latest;
        return latest;
      }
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

  private toSnapshotBundle(
    record: PersistedConversationRecord,
    runningState: RunningUiStatus
  ): {
    readonly session: ConversationSessionSnapshot;
    readonly sessions: readonly ConversationSummaryItem[];
  } {
    return {
      session: {
        sessionId: record.sessionId,
        title: record.title,
        createdAt: record.createdAt,
        updatedAt: record.updatedAt,
        workspaceName: record.workspaceName,
        activeEditorContext: record.activeEditorContext,
        pinnedFiles: record.pinnedFiles,
        personality: record.personality,
        lastInvestigationSummary: record.lastInvestigationSummary,
        lastInvestigationStatus: record.lastInvestigationStatus,
        isRunning: runningState.isRunning,
        statusMessage: runningState.statusMessage,
        humourSuppressedReason: runningState.humourSuppressedReason,
        messages: record.messages,
      },
      sessions: this.store.listSessionSummaries(),
    };
  }

  /**
   * Synchronously reads the latest persisted record for `sessionId` before applying a run's
   * assistant message update so stale closures cannot overwrite newer messages, personality
   * settings, or session switches.
   */
  private persistMessageUpdateFromRun(options: {
    readonly sessionId: string;
    readonly fallbackSession: PersistedConversationRecord;
    readonly assistantMsgId: string;
    readonly messagePatch: Partial<ConversationMessageRecord>;
    readonly newPinnedRefs?: readonly NavigationSourceReference[];
    readonly lastInvestigationSummary?: string | null;
    readonly lastInvestigationStatus?: AgentExecutionStatus | null;
    readonly appendRollingHumourText?: string | null;
    readonly onlyIfCurrentlyStreaming?: boolean;
  }): PersistedConversationRecord {
    const base = this.store.getSession(options.sessionId) ?? options.fallbackSession;
    const now = new Date().toISOString();
    let updatedMessage = false;
    let skippedTerminal = false;

    const messages = base.messages.map((m) => {
      if (m.id !== options.assistantMsgId) {
        return m;
      }
      if (options.onlyIfCurrentlyStreaming && m.status !== "streaming") {
        skippedTerminal = true;
        return m;
      }
      updatedMessage = true;
      return { ...m, ...options.messagePatch };
    });

    if (skippedTerminal || !updatedMessage) {
      return base;
    }

    const nextPinned =
      options.newPinnedRefs && options.newPinnedRefs.length > 0
        ? deduplicateRefs([...options.newPinnedRefs, ...base.pinnedFiles])
        : base.pinnedFiles;

    const nextRollingHumour =
      options.appendRollingHumourText && options.appendRollingHumourText.trim().length > 0
        ? appendRollingHumour(base.rollingHumourHistory, options.appendRollingHumourText)
        : base.rollingHumourHistory;

    const merged: PersistedConversationRecord = {
      ...base,
      pinnedFiles: nextPinned,
      ...(options.lastInvestigationSummary !== undefined
        ? { lastInvestigationSummary: options.lastInvestigationSummary }
        : {}),
      ...(options.lastInvestigationStatus !== undefined
        ? { lastInvestigationStatus: options.lastInvestigationStatus }
        : {}),
      rollingHumourHistory: nextRollingHumour,
      updatedAt: now,
      messages,
    };

    this.store.saveSession(merged);
    if (this.activeSession?.sessionId === merged.sessionId) {
      this.activeSession = merged;
    }
    return merged;
  }

  async getSnapshot(): Promise<{
    readonly session: ConversationSessionSnapshot;
    readonly sessions: readonly ConversationSummaryItem[];
  }> {
    const initial = this.ensureActiveSession();
    const editorContext = this.deps.getActiveEditorContext
      ? await this.deps.getActiveEditorContext().catch(() => initial.activeEditorContext)
      : initial.activeEditorContext;
    const current = this.ensureActiveSession();
    const ws = this.deps.getWorkspaceInfo();
    const updated: PersistedConversationRecord = {
      ...current,
      workspaceId: ws.workspaceId,
      workspaceName: ws.workspaceName,
      activeEditorContext: editorContext,
    };
    this.activeSession = updated;
    return this.toSnapshotBundle(updated, this.latestRunningState);
  }

  async createNewSession(title?: string): Promise<{
    readonly session: ConversationSessionSnapshot;
    readonly sessions: readonly ConversationSummaryItem[];
  }> {
    this.cancelActiveTurn();
    this.runSequence += 1;
    this.activeRun = null;
    this.activeSession = this.createFreshSession(title);
    this.latestRunningState = IDLE_RUNNING_STATE;
    return this.getSnapshot();
  }

  async switchSession(sessionId: string): Promise<{
    readonly session: ConversationSessionSnapshot;
    readonly sessions: readonly ConversationSummaryItem[];
  }> {
    const found = this.store.getSession(sessionId);
    if (!found) {
      return this.getSnapshot();
    }
    this.cancelActiveTurn();
    this.runSequence += 1;
    this.activeRun = null;
    this.activeSession = this.store.getSession(sessionId) ?? found;
    this.latestRunningState = IDLE_RUNNING_STATE;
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
    const cancelledRun = this.activeRun;
    cancelledRun.controller.abort();
    this.deps.coordinator.cancelActiveRun();

    if (cancelledRun.assistantMsgId !== null) {
      const fallback = this.activeSession ?? {
        sessionId: cancelledRun.sessionId,
        workspaceId: null,
        workspaceName: this.deps.getWorkspaceInfo().workspaceName,
        title: "Cancelled Session",
        personality: this.deps.getDefaultPersonality(),
        activeEditorContext: null,
        pinnedFiles: [],
        lastInvestigationSummary: null,
        lastInvestigationStatus: null,
        rollingHumourHistory: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        messages: [],
      };
      this.persistMessageUpdateFromRun({
        sessionId: cancelledRun.sessionId,
        fallbackSession: fallback,
        assistantMsgId: cancelledRun.assistantMsgId,
        messagePatch: {
          status: "cancelled",
          errorMessage: "Conversation turn cancelled.",
        },
        lastInvestigationStatus: "cancelled",
        onlyIfCurrentlyStreaming: true,
      });
    }

    if (this.activeRun.runSeq === cancelledRun.runSeq) {
      this.latestRunningState = {
        isRunning: false,
        statusMessage: null,
        humourSuppressedReason: cancelledRun.humourSuppressedReason,
      };
    }
    return true;
  }

  dispose(): void {
    this.cancelActiveTurn();
    this.runSequence += 1;
    this.activeRun = null;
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

    this.cancelActiveTurn();
    this.runSequence += 1;
    const runSeq = this.runSequence;
    const isSuperseded = (): boolean => this.runSequence !== runSeq;

    if (options.sessionId) {
      const loaded = this.store.getSession(options.sessionId);
      if (loaded) {
        this.activeSession = loaded;
      }
    }

    const initialTarget = this.ensureActiveSession();
    const targetSessionId = initialTarget.sessionId;
    const controller = new AbortController();
    this.activeRun = {
      runSeq,
      sessionId: targetSessionId,
      assistantMsgId: null,
      controller,
      humourSuppressedReason: null,
    };
    const onExternalAbort = (): void => {
      controller.abort();
      if (this.activeRun?.runSeq === runSeq) {
        this.cancelActiveTurn(targetSessionId);
      }
    };

    let attachedExternalAbortListener = false;
    if (options.signal !== undefined) {
      if (options.signal.aborted) {
        controller.abort();
      } else {
        options.signal.addEventListener("abort", onExternalAbort, { once: true });
        attachedExternalAbortListener = true;
      }
    }

    try {
      const editorCtx =
        !controller.signal.aborted && this.deps.getActiveEditorContext
          ? await this.deps.getActiveEditorContext().catch(() => null)
          : initialTarget.activeEditorContext;

      if (isSuperseded()) {
        const current = this.store.getSession(targetSessionId) ?? initialTarget;
        return this.toSnapshotBundle(current, IDLE_RUNNING_STATE);
      }

      // Re-read latest persisted session after any async context resolution.
      let session = this.store.getSession(targetSessionId) ?? initialTarget;
      const ws = this.deps.getWorkspaceInfo();
      const resolvedMode: InvestigationMode = options.mode ?? "explain";
      const modality: ConversationModality = options.modality ?? "text";
      const now = new Date().toISOString();

      const userMsg: ConversationMessageRecord = {
        id: `msg_${randomUUID()}`,
        sessionId: targetSessionId,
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
      const wasAbortedBeforeStart = controller.signal.aborted;
      const assistantMsg: ConversationMessageRecord = {
        id: assistantMsgId,
        sessionId: targetSessionId,
        role: "assistant",
        modality,
        content: "",
        timestamp: now,
        personalityMode: session.personality.mode,
        mode: resolvedMode,
        evidence: [],
        status: wasAbortedBeforeStart ? "cancelled" : "streaming",
        errorMessage: wasAbortedBeforeStart ? "Conversation turn cancelled." : null,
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
        ...(wasAbortedBeforeStart ? { lastInvestigationStatus: "cancelled" } : {}),
        updatedAt: now,
        messages: [...session.messages, userMsg, assistantMsg],
      };
      this.activeSession = session;
      this.store.saveSession(session);

      if (wasAbortedBeforeStart) {
        this.latestRunningState = {
          isRunning: false,
          statusMessage: null,
          humourSuppressedReason: suppression.reason,
        };
        const abortedSnap = this.toSnapshotBundle(session, this.latestRunningState);
        onUpdate?.(abortedSnap);
        return abortedSnap;
      }

      this.activeRun = {
        runSeq,
        sessionId: targetSessionId,
        assistantMsgId,
        controller,
        humourSuppressedReason: suppression.reason,
      };
      this.latestRunningState = {
        isRunning: true,
        statusMessage: "Gathering grounded evidence...",
        humourSuppressedReason: suppression.reason,
      };

      const emitSnapshot = async (): Promise<{
        readonly session: ConversationSessionSnapshot;
        readonly sessions: readonly ConversationSummaryItem[];
      }> => {
        const latestRecord = this.store.getSession(targetSessionId) ?? session;
        session = latestRecord;
        if (!isSuperseded()) {
          this.activeSession = latestRecord;
          const snap = this.toSnapshotBundle(latestRecord, this.latestRunningState);
          onUpdate?.(snap);
          return snap;
        }
        return this.toSnapshotBundle(latestRecord, IDLE_RUNNING_STATE);
      };

      await emitSnapshot();

      const runCoordinatorOnce = async (
        personalityForCall: PersonalityConfig,
        avoidPhrases?: readonly string[]
      ): Promise<AgentInvestigationState> => {
        const callSuppression = evaluateHumourSuppression({
          personality: personalityForCall,
          query: trimmed,
          recentMessages: session.messages,
        });
        const systemAppendix = buildPersonalitySystemAppendix({
          personality: personalityForCall,
          suppression: callSuppression,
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
            if (isSuperseded() || controller.signal.aborted) {
              return;
            }
            const latestStep = liveState.steps[liveState.steps.length - 1];
            this.latestRunningState = {
              isRunning: true,
              statusMessage: latestStep ? `${latestStep.name}: ${latestStep.summary}` : null,
              humourSuppressedReason: suppression.reason,
            };
            session = this.persistMessageUpdateFromRun({
              sessionId: targetSessionId,
              fallbackSession: session,
              assistantMsgId,
              messagePatch: {
                content: liveState.modelText,
                evidence: liveState.evidence,
                status: "streaming",
                errorMessage: liveState.errorMessage,
              },
              onlyIfCurrentlyStreaming: true,
            });
            void emitSnapshot();
          },
        });
      };

      try {
        const initialPersonality = session.personality;
        let result = await runCoordinatorOnce(initialPersonality);

        if (isSuperseded()) {
          const current = this.store.getSession(targetSessionId) ?? session;
          return this.toSnapshotBundle(current, IDLE_RUNNING_STATE);
        }

        if (controller.signal.aborted) {
          this.latestRunningState = {
            isRunning: false,
            statusMessage: null,
            humourSuppressedReason: suppression.reason,
          };
          session = this.persistMessageUpdateFromRun({
            sessionId: targetSessionId,
            fallbackSession: session,
            assistantMsgId,
            messagePatch: {
              status: "cancelled",
              errorMessage: "Conversation turn cancelled.",
            },
            lastInvestigationStatus: "cancelled",
          });
          return emitSnapshot();
        }

        // Check latest personality/humour state before deciding whether a bounded retry applies.
        const freshBeforeRetry = this.store.getSession(targetSessionId) ?? session;
        const humourActive =
          !suppression.suppressed &&
          initialPersonality.humourLevel !== "off" &&
          initialPersonality.mode !== "professional";

        if (
          humourActive &&
          result.status === "completed" &&
          result.modelText.trim().length > 0 &&
          !controller.signal.aborted &&
          !isSuperseded() &&
          isRepetitiveHumour(result.modelText, freshBeforeRetry.rollingHumourHistory)
        ) {
          this.logger.info("Detected repetitive humorous framing; executing 1 bounded regeneration", {
            sessionId: targetSessionId,
          });
          this.latestRunningState = {
            isRunning: true,
            statusMessage: "Refreshing repetitive humour phrasing...",
            humourSuppressedReason: suppression.reason,
          };
          await emitSnapshot();
          result = await runCoordinatorOnce(
            initialPersonality,
            freshBeforeRetry.rollingHumourHistory
          );

          if (isSuperseded()) {
            const current = this.store.getSession(targetSessionId) ?? session;
            return this.toSnapshotBundle(current, IDLE_RUNNING_STATE);
          }

          if (controller.signal.aborted) {
            this.latestRunningState = {
              isRunning: false,
              statusMessage: null,
              humourSuppressedReason: suppression.reason,
            };
            session = this.persistMessageUpdateFromRun({
              sessionId: targetSessionId,
              fallbackSession: session,
              assistantMsgId,
              messagePatch: {
                status: "cancelled",
                errorMessage: "Conversation turn cancelled.",
              },
              lastInvestigationStatus: "cancelled",
            });
            return emitSnapshot();
          }
        }

        const newRefs: NavigationSourceReference[] = result.evidence.map((e: RetrievalEvidenceItem) => ({
          ...(e.rootId !== undefined ? { rootId: e.rootId } : {}),
          ...(e.rootName !== undefined ? { rootName: e.rootName } : {}),
          relativePath: e.relativePath,
          startLine: e.startLine,
          endLine: e.endLine,
          symbolName: e.symbolName,
        }));

        this.latestRunningState = {
          isRunning: false,
          statusMessage: null,
          humourSuppressedReason: suppression.reason,
        };

        const finalStatus: ConversationMessageRecord["status"] =
          result.status === "running" || result.status === "idle"
            ? "completed"
            : (result.status as ConversationMessageRecord["status"]);

        session = this.persistMessageUpdateFromRun({
          sessionId: targetSessionId,
          fallbackSession: session,
          assistantMsgId,
          messagePatch: {
            content: result.modelText,
            evidence: result.evidence,
            status: finalStatus,
            errorMessage: result.errorMessage,
          },
          newPinnedRefs: newRefs,
          ...(result.status === "completed" && result.modelText.trim().length > 0
            ? { lastInvestigationSummary: result.modelText.slice(0, 500) }
            : {}),
          lastInvestigationStatus: result.status,
          ...(humourActive && result.status === "completed"
            ? { appendRollingHumourText: result.modelText }
            : {}),
        });

        return emitSnapshot();
      } catch (error) {
        if (isSuperseded()) {
          const current = this.store.getSession(targetSessionId) ?? session;
          return this.toSnapshotBundle(current, IDLE_RUNNING_STATE);
        }

        const msg = error instanceof Error ? error.message : String(error);
        this.latestRunningState = {
          isRunning: false,
          statusMessage: null,
          humourSuppressedReason: suppression.reason,
        };
        const isCancelled = controller.signal.aborted;
        session = this.persistMessageUpdateFromRun({
          sessionId: targetSessionId,
          fallbackSession: session,
          assistantMsgId,
          messagePatch: {
            status: isCancelled ? "cancelled" : "failed",
            errorMessage: isCancelled ? "Conversation turn cancelled." : msg,
          },
          lastInvestigationStatus: isCancelled ? "cancelled" : "failed",
        });
        return emitSnapshot();
      }
    } finally {
      if (attachedExternalAbortListener) {
        options.signal?.removeEventListener("abort", onExternalAbort);
      }
      if (this.activeRun?.runSeq === runSeq) {
        this.activeRun = null;
      }
    }
  }
}
