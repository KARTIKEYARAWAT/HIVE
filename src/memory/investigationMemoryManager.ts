import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";
import type {
  AgentInvestigationState,
  ApprovedUserNoteRecord,
  ExternalResearchRecord,
  InvestigationLifecycleStatus,
  InvestigationMemoryRecord,
  InvestigationResumeResult,
  InvestigationSourceRecord,
  InvestigationToolRunSummary,
  MemorySettings,
  MemorySnapshotPayload,
  ProjectSummaryRecord,
  RetrievalEvidenceItem,
  SourceValidationStatus,
} from "../contracts/messages.js";
import type { Logger } from "../logging/logger.js";
import type { HiveIndexRepository } from "../storage/hiveIndexRepository.js";
import type { InvestigationMemoryStore, MemoryRetentionResult } from "../storage/memoryStore.js";
import { normalizeFsPath } from "../workspace/fileFilter.js";
import type { WorkspaceRoot } from "../workspace/types.js";
import {
  DisabledExternalResearchProvider,
  type ExternalResearchProvider,
} from "./externalResearch.js";

export interface WorkspaceIdentity {
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly rootPaths: readonly string[];
}

export function computeWorkspaceIdentity(
  roots: readonly WorkspaceRoot[],
  workspaceNameFallback = "No Workspace Open"
): WorkspaceIdentity {
  if (roots.length === 0) {
    return {
      workspaceId: "no-workspace",
      workspaceName: workspaceNameFallback,
      rootPaths: [],
    };
  }
  if (roots.length === 1) {
    const only = roots[0]!;
    return {
      workspaceId: only.id,
      workspaceName: only.name,
      rootPaths: [normalizeFsPath(only.rootPath)],
    };
  }
  const normalizedPaths = roots.map((r) => normalizeFsPath(r.rootPath)).sort();
  const digest = createHash("sha256")
    .update(["multi-workspace", ...normalizedPaths].join("::"))
    .digest("hex")
    .slice(0, 24);
  return {
    workspaceId: `ws_${digest}`,
    workspaceName: roots.map((r) => r.name).join(" + "),
    rootPaths: normalizedPaths,
  };
}

export interface RecordInvestigationInput {
  readonly id?: string;
  readonly sessionId?: string | null;
  readonly state: AgentInvestigationState;
  readonly completedSteps?: readonly string[];
  readonly progressSummary?: string;
  readonly toolRuns?: readonly {
    readonly toolName: string;
    readonly argsSummary: string;
    readonly resultSummary: string;
    readonly ok: boolean;
    readonly durationMs: number;
  }[];
  readonly statusOverride?: InvestigationLifecycleStatus;
}

export interface InvestigationMemoryManagerOptions {
  readonly store: InvestigationMemoryStore;
  readonly getRoots: () => readonly WorkspaceRoot[];
  readonly getRepository: () => HiveIndexRepository | undefined;
  readonly getSettings: () => MemorySettings;
  readonly logger: Logger;
  readonly researchProvider?: ExternalResearchProvider;
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function isPathInsideRoot(candidatePath: string, rootPath: string): boolean {
  const normCandidate = normalizeFsPath(candidatePath);
  const normRoot = normalizeFsPath(rootPath);
  const rel = path.relative(
    process.platform === "win32" ? normRoot.toLowerCase() : normRoot,
    process.platform === "win32" ? normCandidate.toLowerCase() : normCandidate
  );
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function toLifecycleStatus(status: AgentInvestigationState["status"]): InvestigationLifecycleStatus {
  switch (status) {
    case "completed":
      return "completed";
    case "cancelled":
      return "interrupted";
    case "failed":
      return "failed";
    case "running":
    case "idle":
      return "in_progress";
  }
}

export class InvestigationMemoryManager {
  private readonly store: InvestigationMemoryStore;
  private readonly getRoots: () => readonly WorkspaceRoot[];
  private readonly getRepository: () => HiveIndexRepository | undefined;
  private readonly getSettings: () => MemorySettings;
  private readonly logger: Logger;
  private readonly researchProvider: ExternalResearchProvider;
  private lastResumeResult: InvestigationResumeResult | null = null;
  private readonly listeners = new Set<(snapshot: MemorySnapshotPayload) => void>();

  constructor(options: InvestigationMemoryManagerOptions) {
    this.store = options.store;
    this.getRoots = options.getRoots;
    this.getRepository = options.getRepository;
    this.getSettings = options.getSettings;
    this.logger = options.logger.child("memory");
    this.researchProvider = options.researchProvider ?? new DisabledExternalResearchProvider();
  }

  subscribe(listener: (snapshot: MemorySnapshotPayload) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private publish(): void {
    if (this.listeners.size === 0) {
      return;
    }
    const snapshot = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snapshot);
    }
  }

  getCurrentIndexVersion(): string | null {
    const repo = this.getRepository();
    if (!repo || repo.isClosed()) {
      return null;
    }
    return repo.getMetadata("index_version");
  }

  getCurrentWorkspaceIdentity(): WorkspaceIdentity {
    return computeWorkspaceIdentity(this.getRoots());
  }

  getSnapshot(workspaceIdFilter?: string | null): MemorySnapshotPayload {
    const settings = this.getSettings();
    const identity = this.getCurrentWorkspaceIdentity();
    const activeWsId = workspaceIdFilter ?? (identity.rootPaths.length > 0 ? identity.workspaceId : null);

    if (!settings.enabled || !this.store.isAvailable()) {
      return {
        enabled: settings.enabled,
        workspaceId: activeWsId,
        workspaceName: identity.workspaceName,
        currentIndexVersion: this.getCurrentIndexVersion(),
        investigations: [],
        projectSummary: null,
        notes: [],
        externalResearch: [],
        lastResumeResult: this.lastResumeResult,
      };
    }

    const investigations = this.store.listInvestigations(
      activeWsId ?? undefined,
      settings.maxInvestigations
    );
    const projectSummary = activeWsId ? this.store.getProjectSummary(activeWsId) : null;
    const notes = this.store.listNotes(activeWsId ?? undefined, 100);
    const externalResearch = this.store.listExternalResearch(activeWsId ?? undefined, 50);

    return {
      enabled: settings.enabled,
      workspaceId: activeWsId,
      workspaceName: identity.workspaceName,
      currentIndexVersion: this.getCurrentIndexVersion(),
      investigations,
      projectSummary,
      notes,
      externalResearch,
      lastResumeResult: this.lastResumeResult,
    };
  }

  async recordInvestigation(input: RecordInvestigationInput): Promise<InvestigationMemoryRecord | null> {
    const settings = this.getSettings();
    if (!settings.enabled || !this.store.isAvailable()) {
      return null;
    }

    const identity = this.getCurrentWorkspaceIdentity();
    const now = new Date().toISOString();
    const investigationId = input.id ?? `inv_${randomUUID()}`;
    const indexVersion = this.getCurrentIndexVersion();

    const sources = await this.buildSourceRecords(
      investigationId,
      input.state.evidence,
      indexVersion
    );

    const toolRuns: InvestigationToolRunSummary[] = (input.toolRuns ?? []).map((run, idx) => ({
      id: `${investigationId}_tool_${idx}`,
      investigationId,
      toolName: run.toolName,
      argsSummary: run.argsSummary.slice(0, 400),
      resultSummary: run.resultSummary.slice(0, 600),
      ok: run.ok,
      durationMs: run.durationMs,
      createdAt: now,
    }));

    const completedSteps =
      input.completedSteps ??
      input.state.steps
        .filter((s) => s.status === "completed")
        .map((s) => `${s.kind}:${s.name} - ${s.summary}`);

    const lifecycleStatus = input.statusOverride ?? toLifecycleStatus(input.state.status);
    const progressSummary =
      input.progressSummary ??
      (lifecycleStatus === "completed"
        ? `Completed ${completedSteps.length} step(s) with ${sources.length} source reference(s).`
        : lifecycleStatus === "interrupted"
          ? `Interrupted after ${completedSteps.length} completed step(s); ready to resume.`
          : `Stopped with status "${lifecycleStatus}" after ${completedSteps.length} step(s).`);

    const record: InvestigationMemoryRecord = {
      id: investigationId,
      sessionId: input.sessionId ?? null,
      workspaceId: identity.workspaceId,
      workspaceName: identity.workspaceName,
      workspaceRootPaths: identity.rootPaths,
      goal: input.state.query,
      mode: input.state.mode,
      status: lifecycleStatus,
      progressSummary,
      completedSteps,
      findingsSummary: input.state.modelText.slice(0, 6000),
      insufficientEvidence: input.state.insufficientEvidence,
      clarificationRequired: false,
      clarificationPrompt: null,
      indexVersion,
      runtime: input.state.runtime,
      createdAt: now,
      updatedAt: now,
      lastResumedAt: null,
      sources,
      toolRuns,
    };

    this.store.saveInvestigation(record);
    this.store.applyRetention({
      maxInvestigations: settings.maxInvestigations,
      retentionDays: settings.retentionDays,
      nowIso: now,
    });
    this.publish();
    return record;
  }

  private resolveRootForItem(
    rootId?: string | null,
    rootName?: string | null
  ): WorkspaceRoot | undefined {
    const roots = this.getRoots();
    if (rootId) {
      const byId = roots.find((r) => r.id === rootId);
      if (byId) {
        return byId;
      }
    }
    if (rootName) {
      const matches = roots.filter((r) => r.name === rootName);
      if (matches.length === 1) {
        return matches[0];
      }
    }
    if (roots.length === 1) {
      return roots[0];
    }
    return undefined;
  }

  private async buildSourceRecords(
    investigationId: string,
    evidence: readonly RetrievalEvidenceItem[],
    indexVersion: string | null
  ): Promise<InvestigationSourceRecord[]> {
    const repo = this.getRepository();
    const records: InvestigationSourceRecord[] = [];
    const seen = new Set<string>();

    for (let i = 0; i < evidence.length; i += 1) {
      const item = evidence[i]!;
      const key = `${item.rootId ?? item.rootName ?? ""}::${item.relativePath}::${item.startLine}::${item.endLine}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);

      const root = this.resolveRootForItem(item.rootId, item.rootName);
      const absPath = root ? normalizeFsPath(path.resolve(root.rootPath, item.relativePath)) : null;

      let fileHash: string | null = null;
      if (absPath && root && isPathInsideRoot(absPath, root.rootPath)) {
        try {
          const text = await fs.readFile(absPath, "utf8");
          fileHash = sha256Text(text);
        } catch {
          const indexed = repo && !repo.isClosed() ? repo.getFileByPath(absPath) : null;
          fileHash = indexed?.contentHash ?? null;
        }
      }

      records.push({
        id: `${investigationId}_src_${records.length}`,
        investigationId,
        rootId: item.rootId ?? root?.id ?? null,
        rootName: item.rootName ?? root?.name ?? null,
        relativePath: item.relativePath,
        absolutePath: absPath,
        symbolName: item.symbolName,
        symbolKind: item.symbolKind ?? null,
        startLine: item.startLine,
        endLine: item.endLine,
        fileHash,
        indexVersion,
        snippetPreview: item.snippet.slice(0, 500),
        essential: records.length < 3,
        validationStatus: "valid",
        staleReason: null,
      });
    }

    return records;
  }

  async resumeInvestigation(investigationId: string): Promise<InvestigationResumeResult> {
    const settings = this.getSettings();
    if (!settings.enabled) {
      return this.setLastResumeResult({
        ok: false,
        investigation: null,
        workspaceMatched: false,
        workspaceMatchReason: "Persistent memory is disabled in settings.",
        indexVersionMatched: false,
        previousIndexVersion: null,
        currentIndexVersion: this.getCurrentIndexVersion(),
        validSources: [],
        staleSources: [],
        missingFiles: [],
        modifiedFiles: [],
        clarificationRequired: false,
        clarificationPrompt: null,
        resumeContextSummary: "",
        errorMessage: "Persistent investigation memory is disabled.",
      });
    }

    const stored = this.store.getInvestigation(investigationId);
    if (!stored) {
      return this.setLastResumeResult({
        ok: false,
        investigation: null,
        workspaceMatched: false,
        workspaceMatchReason: null,
        indexVersionMatched: false,
        previousIndexVersion: null,
        currentIndexVersion: this.getCurrentIndexVersion(),
        validSources: [],
        staleSources: [],
        missingFiles: [],
        modifiedFiles: [],
        clarificationRequired: false,
        clarificationPrompt: null,
        resumeContextSummary: "",
        errorMessage: `Stored investigation "${investigationId}" was not found.`,
      });
    }

    const identity = this.getCurrentWorkspaceIdentity();
    const currentIndexVersion = this.getCurrentIndexVersion();
    const roots = this.getRoots();

    const storedRootSet = new Set(stored.workspaceRootPaths.map((p) => normalizeFsPath(p)));
    const currentRootSet = new Set(identity.rootPaths.map((p) => normalizeFsPath(p)));
    const rootOverlap =
      storedRootSet.size > 0 &&
      Array.from(storedRootSet).some((storedPath) => currentRootSet.has(storedPath));

    const workspaceMatched =
      roots.length > 0 &&
      (stored.workspaceId === identity.workspaceId ||
        (storedRootSet.size > 0 && rootOverlap && storedRootSet.size === currentRootSet.size));

    const workspaceMatchReason = workspaceMatched
      ? null
      : roots.length === 0
        ? `No workspace is open; stored investigation belongs to "${stored.workspaceName}".`
        : `Active workspace "${identity.workspaceName}" (${identity.workspaceId}) does not match stored investigation workspace "${stored.workspaceName}" (${stored.workspaceId}).`;

    const indexVersionMatched =
      stored.indexVersion !== null &&
      currentIndexVersion !== null &&
      stored.indexVersion === currentIndexVersion;

    const revalidatedSources = await Promise.all(
      stored.sources.map((src) =>
        this.revalidateSource(src, workspaceMatched, roots)
      )
    );

    const validSources = revalidatedSources.filter((s) => s.validationStatus === "valid");
    const staleSources = revalidatedSources.filter((s) => s.validationStatus !== "valid");
    const missingFiles = revalidatedSources
      .filter((s) => s.validationStatus === "missing_file")
      .map((s) => s.relativePath);
    const modifiedFiles = revalidatedSources
      .filter((s) => s.validationStatus === "modified_hash" || s.validationStatus === "moved")
      .map((s) => s.relativePath);

    const essentialStale = staleSources.filter((s) => s.essential);
    const clarificationRequired =
      !workspaceMatched ||
      essentialStale.length > 0 ||
      (stored.sources.length > 0 && validSources.length === 0) ||
      (!indexVersionMatched && staleSources.length > 0);

    let clarificationPrompt: string | null = null;
    if (!workspaceMatched) {
      clarificationPrompt = `${workspaceMatchReason} Confirm whether to open the original workspace or start a fresh investigation here.`;
    } else if (essentialStale.length > 0 || (stored.sources.length > 0 && validSources.length === 0)) {
      const affectedList = staleSources
        .slice(0, 4)
        .map((s) => `${s.relativePath} (${s.validationStatus})`)
        .join(", ");
      clarificationPrompt = `Essential evidence changed since this investigation was recorded (${affectedList}). Confirm whether to re-investigate against the updated code or narrow the goal.`;
    }

    const now = new Date().toISOString();
    const updatedInvestigation: InvestigationMemoryRecord = {
      ...stored,
      sources: revalidatedSources,
      clarificationRequired,
      clarificationPrompt,
      lastResumedAt: now,
      updatedAt: stored.updatedAt,
    };
    this.store.saveInvestigation(updatedInvestigation);

    const projectSummary = this.store.getProjectSummary(stored.workspaceId);
    const notes = this.store.listNotes(stored.workspaceId, 20);
    const externalResearch = this.store.listExternalResearch(stored.workspaceId, 20);

    const resumeContextSummary = buildResumeContextSummary({
      investigation: updatedInvestigation,
      workspaceMatched,
      workspaceMatchReason,
      indexVersionMatched,
      previousIndexVersion: stored.indexVersion,
      currentIndexVersion,
      validSources,
      staleSources,
      clarificationRequired,
      clarificationPrompt,
      projectSummary,
      notes,
      externalResearch,
    });

    const result: InvestigationResumeResult = {
      ok: true,
      investigation: updatedInvestigation,
      workspaceMatched,
      workspaceMatchReason,
      indexVersionMatched,
      previousIndexVersion: stored.indexVersion,
      currentIndexVersion,
      validSources,
      staleSources,
      missingFiles,
      modifiedFiles,
      clarificationRequired,
      clarificationPrompt,
      resumeContextSummary,
      errorMessage: null,
    };

    this.setLastResumeResult(result);
    this.publish();
    return result;
  }

  private setLastResumeResult(result: InvestigationResumeResult): InvestigationResumeResult {
    this.lastResumeResult = result;
    return result;
  }

  private async revalidateSource(
    source: InvestigationSourceRecord,
    workspaceMatched: boolean,
    roots: readonly WorkspaceRoot[]
  ): Promise<InvestigationSourceRecord> {
    if (!workspaceMatched) {
      return {
        ...source,
        validationStatus: "workspace_mismatch",
        staleReason: "Active workspace identity does not match the investigation workspace.",
      };
    }

    const root = this.resolveRootForItem(source.rootId, source.rootName);
    const candidatePath = root
      ? normalizeFsPath(path.resolve(root.rootPath, source.relativePath))
      : source.absolutePath &&
          roots.some((r) => isPathInsideRoot(source.absolutePath!, r.rootPath))
        ? normalizeFsPath(source.absolutePath)
        : null;

    if (!candidatePath || (root && !isPathInsideRoot(candidatePath, root.rootPath))) {
      return {
        ...source,
        validationStatus: "missing_file",
        staleReason: `Source path "${source.relativePath}" could not be resolved inside an active workspace root.`,
      };
    }

    let text: string;
    try {
      text = await fs.readFile(candidatePath, "utf8");
    } catch {
      return {
        ...source,
        validationStatus: "missing_file",
        staleReason: `File "${source.relativePath}" is missing or unreadable on disk.`,
      };
    }

    const currentHash = sha256Text(text);
    const hashChanged = source.fileHash !== null && currentHash !== source.fileHash;
    const repo = this.getRepository();

    let liveStartLine = source.startLine;
    let liveEndLine = source.endLine;
    let liveSymbolName = source.symbolName;
    let symbolMoved = false;

    if (source.symbolName && repo && !repo.isClosed()) {
      const indexedFile = repo.getFileByPath(candidatePath);
      if (indexedFile) {
        const symbols = repo.getSymbolsForFile(indexedFile.id);
        const matchingSymbol = symbols.find((sym) => sym.name === source.symbolName);
        if (matchingSymbol) {
          liveStartLine = matchingSymbol.startLine;
          liveEndLine = matchingSymbol.endLine;
          liveSymbolName = matchingSymbol.name;
          const exactOrContainedInSnippet =
            matchingSymbol.startLine >= source.startLine &&
            matchingSymbol.endLine <= source.endLine;
          if (hashChanged) {
            if (
              matchingSymbol.startLine !== source.startLine ||
              matchingSymbol.endLine !== source.endLine
            ) {
              symbolMoved = true;
            }
          } else if (!exactOrContainedInSnippet) {
            // Unchanged file bytes cannot move a symbol unless the stored reference pointed elsewhere.
            const disjoint =
              matchingSymbol.endLine < source.startLine || matchingSymbol.startLine > source.endLine;
            if (disjoint) {
              symbolMoved = true;
            }
          }
        }
      }
    }

    let status: SourceValidationStatus = "valid";
    let staleReason: string | null = null;

    if (hashChanged) {
      status = "modified_hash";
      staleReason = symbolMoved
        ? `File hash changed and symbol "${source.symbolName}" moved from L${source.startLine}-${source.endLine} to L${liveStartLine}-${liveEndLine}.`
        : `File content hash changed since investigation was stored (re-inspection required).`;
    } else if (symbolMoved) {
      status = "moved";
      staleReason = `Symbol "${source.symbolName}" moved from L${source.startLine}-${source.endLine} to L${liveStartLine}-${liveEndLine}.`;
    } else if (source.fileHash === null) {
      status = "unverified";
      staleReason = "No baseline file hash was recorded when this reference was saved.";
    }

    return {
      ...source,
      validationStatus: status,
      staleReason,
      validatedStartLine: liveStartLine,
      validatedEndLine: liveEndLine,
      validatedSymbolName: liveSymbolName,
      currentFileHash: currentHash,
    };
  }

  async lookupForAgentTool(query: string): Promise<Record<string, unknown>> {
    const settings = this.getSettings();
    if (!settings.enabled || !this.store.isAvailable()) {
      return {
        available: false,
        query,
        reason: "Persistent investigation memory is disabled or unavailable.",
      };
    }

    const identity = this.getCurrentWorkspaceIdentity();
    const allInWorkspace = this.store.listInvestigations(identity.workspaceId, 30);
    if (allInWorkspace.length === 0) {
      return {
        available: false,
        query,
        reason: `No prior investigations stored for workspace "${identity.workspaceName}".`,
      };
    }

    const queryTerms = query
      .toLowerCase()
      .split(/\s+/)
      .filter((t) => t.length >= 2);

    const scored = allInWorkspace
      .map((inv) => {
        const haystack = [
          inv.goal,
          inv.findingsSummary,
          ...inv.sources.map((s) => `${s.relativePath} ${s.symbolName ?? ""}`),
        ]
          .join(" ")
          .toLowerCase();
        const hits = queryTerms.reduce((acc, term) => (haystack.includes(term) ? acc + 1 : acc), 0);
        return { inv, hits };
      })
      .sort((a, b) => b.hits - a.hits || b.inv.updatedAt.localeCompare(a.inv.updatedAt));

    const best = scored[0];
    if (!best || (queryTerms.length > 0 && best.hits === 0)) {
      return {
        available: false,
        query,
        reason: "No stored workspace investigation matched the query.",
      };
    }

    const resumed = await this.resumeInvestigation(best.inv.id);
    const projectSummary = this.store.getProjectSummary(identity.workspaceId);
    const notes = this.store.listNotes(identity.workspaceId, 10);

    return {
      available: true,
      query,
      investigationId: best.inv.id,
      goal: best.inv.goal,
      status: best.inv.status,
      workspaceMatched: resumed.workspaceMatched,
      indexVersionMatched: resumed.indexVersionMatched,
      previousIndexVersion: resumed.previousIndexVersion,
      currentIndexVersion: resumed.currentIndexVersion,
      clarificationRequired: resumed.clarificationRequired,
      clarificationPrompt: resumed.clarificationPrompt,
      validSources: resumed.validSources.map((s) => ({
        relativePath: s.relativePath,
        symbolName: s.symbolName,
        startLine: s.validatedStartLine ?? s.startLine,
        endLine: s.validatedEndLine ?? s.endLine,
        validationStatus: s.validationStatus,
      })),
      staleSources: resumed.staleSources.map((s) => ({
        relativePath: s.relativePath,
        symbolName: s.symbolName,
        validationStatus: s.validationStatus,
        staleReason: s.staleReason,
      })),
      approvedUserNotes: notes.map((n) => ({ title: n.title, content: n.content })),
      projectSummary: projectSummary
        ? { summaryText: projectSummary.summaryText, keyModules: projectSummary.keyModules }
        : null,
      resumeContextSummary: resumed.resumeContextSummary,
    };
  }

  saveProjectSummary(input: {
    readonly summaryText: string;
    readonly architectureNotes?: string;
    readonly keyModules?: readonly string[];
  }): ProjectSummaryRecord | null {
    const settings = this.getSettings();
    if (!settings.enabled || !this.store.isAvailable()) {
      return null;
    }
    const identity = this.getCurrentWorkspaceIdentity();
    const existing = this.store.getProjectSummary(identity.workspaceId);
    const now = new Date().toISOString();
    const record: ProjectSummaryRecord = {
      id: existing?.id ?? `proj_${randomUUID()}`,
      workspaceId: identity.workspaceId,
      workspaceName: identity.workspaceName,
      summaryText: input.summaryText.trim(),
      architectureNotes: (input.architectureNotes ?? existing?.architectureNotes ?? "").trim(),
      keyModules: input.keyModules ?? existing?.keyModules ?? [],
      indexVersion: this.getCurrentIndexVersion(),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.store.saveProjectSummary(record);
    this.publish();
    return record;
  }

  deleteProjectSummary(summaryId: string): boolean {
    const deleted = this.store.deleteProjectSummary(summaryId);
    if (deleted) {
      this.publish();
    }
    return deleted;
  }

  addApprovedNote(input: {
    readonly title: string;
    readonly content: string;
    readonly investigationId?: string;
  }): ApprovedUserNoteRecord | null {
    const settings = this.getSettings();
    if (!settings.enabled || !this.store.isAvailable()) {
      return null;
    }
    const identity = this.getCurrentWorkspaceIdentity();
    const now = new Date().toISOString();
    const note: ApprovedUserNoteRecord = {
      id: `note_${randomUUID()}`,
      workspaceId: identity.workspaceId,
      investigationId: input.investigationId ?? null,
      title: input.title.trim(),
      content: input.content.trim(),
      approvedByUser: true,
      createdAt: now,
      updatedAt: now,
    };
    this.store.addNote(note);
    this.publish();
    return note;
  }

  deleteNote(noteId: string): boolean {
    const deleted = this.store.deleteNote(noteId);
    if (deleted) {
      this.publish();
    }
    return deleted;
  }

  async runExternalResearch(
    query: string,
    options?: { readonly investigationId?: string; readonly signal?: AbortSignal }
  ): Promise<readonly ExternalResearchRecord[]> {
    const settings = this.getSettings();
    if (!settings.enabled || !settings.allowExternalResearch || !this.researchProvider.isConfigured()) {
      return [];
    }
    const identity = this.getCurrentWorkspaceIdentity();
    const results = await this.researchProvider.search(query, {
      ...(options?.signal !== undefined ? { signal: options.signal } : {}),
      maxResults: 5,
    });
    const saved: ExternalResearchRecord[] = results.map((item) => {
      const record: ExternalResearchRecord = {
        id: `res_${randomUUID()}`,
        workspaceId: identity.workspaceId,
        investigationId: options?.investigationId ?? null,
        query,
        sourceTitle: item.title,
        sourceUrl: item.url,
        snippet: item.snippet,
        retrievedAt: item.retrievedAt,
        publishedAt: item.publishedAt,
        origin: "external_research",
      };
      this.store.saveExternalResearch(record);
      return record;
    });
    if (saved.length > 0) {
      this.publish();
    }
    return saved;
  }

  saveExternalResearchEntry(input: {
    readonly query: string;
    readonly sourceTitle: string;
    readonly sourceUrl: string;
    readonly snippet: string;
    readonly retrievedAt: string;
    readonly publishedAt?: string | null;
    readonly investigationId?: string | null;
  }): ExternalResearchRecord | null {
    const settings = this.getSettings();
    if (!settings.enabled || !this.store.isAvailable()) {
      return null;
    }
    const identity = this.getCurrentWorkspaceIdentity();
    const record: ExternalResearchRecord = {
      id: `res_${randomUUID()}`,
      workspaceId: identity.workspaceId,
      investigationId: input.investigationId ?? null,
      query: input.query.trim(),
      sourceTitle: input.sourceTitle.trim(),
      sourceUrl: input.sourceUrl.trim(),
      snippet: input.snippet.trim(),
      retrievedAt: input.retrievedAt,
      publishedAt: input.publishedAt ?? null,
      origin: "external_research",
    };
    this.store.saveExternalResearch(record);
    this.publish();
    return record;
  }

  deleteExternalResearch(researchId: string): boolean {
    const deleted = this.store.deleteExternalResearch(researchId);
    if (deleted) {
      this.publish();
    }
    return deleted;
  }

  deleteInvestigation(investigationId: string): boolean {
    const deleted = this.store.deleteInvestigation(investigationId);
    if (this.lastResumeResult?.investigation?.id === investigationId) {
      this.lastResumeResult = null;
    }
    if (deleted) {
      this.publish();
    }
    return deleted;
  }

  clearMemory(workspaceId?: string): void {
    if (workspaceId) {
      this.store.clearWorkspaceMemory(workspaceId);
    } else {
      this.store.clearAllMemory();
    }
    this.lastResumeResult = null;
    this.publish();
  }

  runRetention(nowIso?: string): MemoryRetentionResult {
    const settings = this.getSettings();
    const result = this.store.applyRetention({
      maxInvestigations: settings.maxInvestigations,
      retentionDays: settings.retentionDays,
      ...(nowIso !== undefined ? { nowIso } : {}),
    });
    if (result.deletedByAge > 0 || result.deletedByCap > 0) {
      this.publish();
    }
    return result;
  }

  logStatus(message: string): void {
    this.logger.info(message);
  }
}

function buildResumeContextSummary(params: {
  readonly investigation: InvestigationMemoryRecord;
  readonly workspaceMatched: boolean;
  readonly workspaceMatchReason: string | null;
  readonly indexVersionMatched: boolean;
  readonly previousIndexVersion: string | null;
  readonly currentIndexVersion: string | null;
  readonly validSources: readonly InvestigationSourceRecord[];
  readonly staleSources: readonly InvestigationSourceRecord[];
  readonly clarificationRequired: boolean;
  readonly clarificationPrompt: string | null;
  readonly projectSummary: ProjectSummaryRecord | null;
  readonly notes: readonly ApprovedUserNoteRecord[];
  readonly externalResearch: readonly ExternalResearchRecord[];
}): string {
  const lines: string[] = [
    `Resumed Investigation: "${params.investigation.goal}" (status: ${params.investigation.status})`,
    `Workspace Identity: ${params.workspaceMatched ? "MATCHED" : `MISMATCH (${params.workspaceMatchReason ?? "unknown"})`}`,
    `Index Version: stored=${params.previousIndexVersion ?? "unknown"} current=${params.currentIndexVersion ?? "unknown"} (${params.indexVersionMatched ? "unchanged" : "changed/unknown"})`,
  ];

  if (params.investigation.completedSteps.length > 0) {
    lines.push(
      `Completed Steps (${params.investigation.completedSteps.length}): ${params.investigation.completedSteps.slice(0, 6).join(" | ")}`
    );
  }

  if (params.validSources.length > 0) {
    lines.push(
      `Validated Local Code Evidence (${params.validSources.length}): ${params.validSources
        .map((s) => `${s.relativePath}:${s.validatedStartLine ?? s.startLine}-${s.validatedEndLine ?? s.endLine}`)
        .join(", ")}`
    );
  } else {
    lines.push("Validated Local Code Evidence: none confirmed valid.");
  }

  if (params.staleSources.length > 0) {
    lines.push(
      `Stale / Changed Evidence (${params.staleSources.length} - DO NOT REUSE WITHOUT RE-INSPECTION): ${params.staleSources
        .map((s) => `${s.relativePath} [${s.validationStatus}: ${s.staleReason ?? "changed"}]`)
        .join("; ")}`
    );
  }

  if (params.clarificationRequired && params.clarificationPrompt) {
    lines.push(`Clarification Needed: ${params.clarificationPrompt}`);
  }

  if (params.projectSummary) {
    lines.push(`Project Summary: ${params.projectSummary.summaryText.slice(0, 300)}`);
  }

  if (params.notes.length > 0) {
    lines.push(
      `Approved User Notes (${params.notes.length}): ${params.notes
        .slice(0, 4)
        .map((n) => `[${n.title}] ${n.content.slice(0, 140)}`)
        .join(" | ")}`
    );
  }

  if (params.externalResearch.length > 0) {
    lines.push(
      `External Internet Research (distinct from local codebase evidence): ${params.externalResearch
        .slice(0, 3)
        .map((r) => `${r.sourceTitle} (${r.sourceUrl}, retrieved ${r.retrievedAt})`)
        .join(" | ")}`
    );
  }

  return lines.join("\n");
}
