import type {
  AgentInvestigationState,
  AgentRuntimeKind,
  AgentTraceStep,
  InvestigationMode,
  LlmSettings,
  RetrievalEvidenceItem,
  ScannerSettings,
} from "../contracts/messages.js";
import {
  CodebaseAnalyzer,
  FastInvestigationEngine,
  type FastInvestigateOptions,
  type FastInvestigationResult,
} from "../analysis/index.js";
import type { Logger } from "../logging/logger.js";
import type { HybridRetriever } from "../retrieval/hybridRetriever.js";
import type { HiveIndexRepository } from "../storage/hiveIndexRepository.js";
import type { WorkspaceRoot } from "../workspace/types.js";
import {
  buildInvestigationSystemInstruction,
  resolveExecutionMode,
  selectWorkflowForQuery,
} from "./graphWorkflows.js";
import { HiveToolRegistry } from "./hiveTools.js";
import { MockModelProvider, OllamaModelProvider } from "./modelProviders.js";
import { AdkSidecarRuntimeAdapter, DirectModelRuntimeAdapter } from "./runtimeAdapters.js";
import type {
  AgentRuntimeAdapter,
  ModelProviderAdapter,
  NavigateToLocationFn,
  SelectionContextProvider,
  ToolExecutionDeps,
  ToolPermissionPolicy,
} from "./types.js";
import { DEFAULT_TOOL_PERMISSION_POLICY } from "./types.js";

export interface InvestigationCoordinatorDeps {
  readonly retriever: HybridRetriever;
  readonly getRoots: () => readonly WorkspaceRoot[];
  readonly getScannerSettings: () => ScannerSettings;
  readonly getLlmSettings: () => LlmSettings;
  readonly getRepository: () => HiveIndexRepository | undefined;
  readonly getSelectedCode?: SelectionContextProvider;
  readonly openSourceLocation?: NavigateToLocationFn;
  readonly retrievePreviousInvestigation?: (query: string) => Promise<Record<string, unknown>>;
  readonly onInvestigationCompleted?: (info: {
    readonly state: AgentInvestigationState;
    readonly toolRuns: readonly {
      readonly toolName: string;
      readonly argsSummary: string;
      readonly resultSummary: string;
      readonly ok: boolean;
      readonly durationMs: number;
    }[];
  }) => Promise<void> | void;
  readonly baseDistDir?: string;
  readonly logger: Logger;
  readonly modelProviderOverride?: ModelProviderAdapter;
  readonly runtimeAdapterFactory?: (
    runtime: AgentRuntimeKind,
    llmSettings: LlmSettings
  ) => AgentRuntimeAdapter;
}

function deduplicateEvidence(items: readonly RetrievalEvidenceItem[]): readonly RetrievalEvidenceItem[] {
  const seen = new Set<string>();
  const out: RetrievalEvidenceItem[] = [];
  for (const item of items) {
    const key = `${item.rootId ?? item.rootName ?? ""}:${item.relativePath}:${item.startLine}:${item.endLine}:${item.symbolName ?? ""}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push(item);
  }
  return out;
}

export class InvestigationCoordinator {
  private readonly deps: InvestigationCoordinatorDeps;
  private readonly logger: Logger;
  private readonly analyzer: CodebaseAnalyzer;
  private readonly fastEngine: FastInvestigationEngine;
  private activeRun: { readonly runId: string; readonly controller: AbortController } | null = null;
  private latestState: AgentInvestigationState | null = null;
  private runSequence = 0;

  constructor(deps: InvestigationCoordinatorDeps) {
    this.deps = deps;
    this.logger = deps.logger.child("agent");
    this.analyzer = new CodebaseAnalyzer({
      getRepository: deps.getRepository,
      getRoots: deps.getRoots,
      logger: deps.logger,
    });
    this.fastEngine = new FastInvestigationEngine({
      analyzer: this.analyzer,
      retriever: deps.retriever,
      getRepository: deps.getRepository,
      getRoots: deps.getRoots,
      getModelProvider: () => this.createModelProvider(this.deps.getLlmSettings()),
      logger: deps.logger,
    });
  }

  getFastEngine(): FastInvestigationEngine {
    return this.fastEngine;
  }

  async investigateFast(
    query: string,
    options?: FastInvestigateOptions
  ): Promise<FastInvestigationResult> {
    return this.fastEngine.investigate(query, options);
  }

  getLatestState(): AgentInvestigationState | null {
    return this.latestState;
  }

  cancelActiveRun(targetRunId?: string): boolean {
    if (!this.activeRun) {
      return false;
    }
    if (targetRunId !== undefined && this.activeRun.runId !== targetRunId) {
      return false;
    }
    this.activeRun.controller.abort();
    return true;
  }

  dispose(): void {
    this.cancelActiveRun();
  }

  private createModelProvider(llmSettings: LlmSettings): ModelProviderAdapter {
    if (this.deps.modelProviderOverride) {
      return this.deps.modelProviderOverride;
    }
    if (llmSettings.provider === "mock") {
      return new MockModelProvider([
        {
          text: "Mock model active. Switch hive.llm.provider to ollama for local inference.",
        },
      ]);
    }
    return new OllamaModelProvider({
      endpoint: llmSettings.endpoint,
      allowRemoteEndpoint: llmSettings.allowRemoteEndpoint === true,
      model: llmSettings.model,
      timeoutMs: llmSettings.requestTimeoutMs,
    });
  }

  private createRuntimeAdapter(
    runtime: AgentRuntimeKind,
    llmSettings: LlmSettings
  ): AgentRuntimeAdapter {
    if (this.deps.runtimeAdapterFactory) {
      return this.deps.runtimeAdapterFactory(runtime, llmSettings);
    }
    if (runtime === "direct") {
      return new DirectModelRuntimeAdapter(this.createModelProvider(llmSettings));
    }
    const overrideMock =
      this.deps.modelProviderOverride instanceof MockModelProvider
        ? this.deps.modelProviderOverride
        : undefined;
    return new AdkSidecarRuntimeAdapter({
      llmSettings,
      logger: this.logger,
      ...(this.deps.baseDistDir !== undefined ? { baseDistDir: this.deps.baseDistDir } : {}),
      ...(overrideMock !== undefined ? { mockProvider: overrideMock } : {}),
    });
  }

  async investigate(options: {
    readonly query: string;
    readonly retrievalQuery?: string;
    readonly modelPromptOverride?: string;
    readonly systemInstructionAppendix?: string;
    readonly mode?: InvestigationMode;
    readonly runtime?: AgentRuntimeKind;
    readonly allowNavigation?: boolean;
    readonly onStateUpdate?: (state: AgentInvestigationState) => void;
    readonly signal?: AbortSignal;
  }): Promise<AgentInvestigationState> {
    const trimmedQuery = options.query.trim();
    const effectiveRetrievalQuery = (options.retrievalQuery ?? trimmedQuery).trim() || trimmedQuery;
    const effectiveModelQuery = (options.modelPromptOverride ?? trimmedQuery).trim() || trimmedQuery;
    const llmSettings = this.deps.getLlmSettings();
    const resolvedMode = resolveExecutionMode(trimmedQuery, options.mode);
    const resolvedRuntime = options.runtime ?? llmSettings.runtime;

    // Cancel any previous in-flight run to prevent overlapping investigations.
    this.cancelActiveRun();

    this.runSequence += 1;
    const runSeq = this.runSequence;
    const runId = `inv_${Date.now()}_${runSeq}`;
    const controller = new AbortController();
    this.activeRun = { runId, controller };
    const isSuperseded = (): boolean => this.runSequence !== runSeq;

    const onExternalAbort = (): void => controller.abort();
    if (options.signal?.aborted) {
      controller.abort();
    } else {
      options.signal?.addEventListener("abort", onExternalAbort, { once: true });
    }

    const startedMs = Date.now();
    const steps: AgentTraceStep[] = [];
    const collectedEvidence: RetrievalEvidenceItem[] = [];
    let runToolRegistry: HiveToolRegistry | undefined;

    let state: AgentInvestigationState = {
      runId,
      query: trimmedQuery,
      mode: resolvedMode,
      runtime: resolvedRuntime,
      status: "running",
      workflowName: null,
      modelText: "",
      insufficientEvidence: false,
      errorMessage: null,
      steps: [],
      evidence: [],
      durationMs: 0,
    };

    const publish = (patch: Partial<AgentInvestigationState>): AgentInvestigationState => {
      state = {
        ...state,
        ...patch,
        steps: [...steps],
        evidence: deduplicateEvidence(collectedEvidence),
        durationMs: Math.max(0, Date.now() - startedMs),
      };
      if (!isSuperseded()) {
        this.latestState = state;
        options.onStateUpdate?.(state);
      }
      return state;
    };

    if (trimmedQuery.length === 0) {
      return publish({
        status: "failed",
        insufficientEvidence: true,
        errorMessage: "Investigation query cannot be empty.",
      });
    }

    try {
      steps.push({
        id: "route",
        kind: "routing",
        name: `mode:${resolvedMode}`,
        status: "completed",
        summary:
          resolvedMode === "search"
            ? "Deterministic retrieval (0 LLM calls)"
            : resolvedMode === "explain"
              ? "Single-call grounded explanation"
              : `Multi-step agent workflow (${resolvedRuntime})`,
      });
      publish({});

      // 1. Simple search stays deterministic via HybridRetriever without any LLM call.
      if (resolvedMode === "search") {
        const result = await this.deps.retriever.retrieve(effectiveRetrievalQuery, {
          signal: controller.signal,
        });
        for (const e of result.evidence) {
          collectedEvidence.push({
            ...(e.rootId !== undefined ? { rootId: e.rootId } : {}),
            rootName: e.rootName,
            relativePath: e.relativePath,
            startLine: e.startLine,
            endLine: e.endLine,
            ...(e.startColumn !== undefined ? { startColumn: e.startColumn } : {}),
            ...(e.endColumn !== undefined ? { endColumn: e.endColumn } : {}),
            symbolName: e.symbolName,
            symbolKind: e.symbolKind,
            method: e.matchedMethods.join("+"),
            score: e.score,
            rankingExplanation: e.rankingExplanation,
            snippet: e.snippet,
          });
        }
        return publish({
          status: controller.signal.aborted ? "cancelled" : "completed",
          insufficientEvidence: result.insufficientEvidence,
          modelText: result.insufficientEvidence
            ? result.insufficiencyReason ?? "Insufficient evidence found in workspace."
            : `Retrieved ${result.evidence.length} deterministic evidence slice(s).`,
        });
      }

      // 2. Straightforward explanation: single retrieval + 1 grounded model call.
      if (resolvedMode === "explain") {
        const retStart = Date.now();
        const retrieval = await this.deps.retriever.retrieve(effectiveRetrievalQuery, {
          maxResults: 6,
          maxTokens: 2200,
          signal: controller.signal,
        });
        for (const e of retrieval.evidence) {
          collectedEvidence.push({
            ...(e.rootId !== undefined ? { rootId: e.rootId } : {}),
            rootName: e.rootName,
            relativePath: e.relativePath,
            startLine: e.startLine,
            endLine: e.endLine,
            ...(e.startColumn !== undefined ? { startColumn: e.startColumn } : {}),
            ...(e.endColumn !== undefined ? { endColumn: e.endColumn } : {}),
            symbolName: e.symbolName,
            symbolKind: e.symbolKind,
            method: e.matchedMethods.join("+"),
            score: e.score,
            rankingExplanation: e.rankingExplanation,
            snippet: e.snippet,
          });
        }
        steps.push({
          id: "explain_retrieval",
          kind: "tool",
          name: "HybridRetriever",
          status: controller.signal.aborted ? "cancelled" : "completed",
          summary: `${retrieval.evidence.length} slices (${retrieval.totalTokens} est. tokens)`,
          durationMs: Date.now() - retStart,
        });
        publish({ insufficientEvidence: retrieval.insufficientEvidence });

        if (controller.signal.aborted) {
          return publish({ status: "cancelled", errorMessage: "Explanation cancelled." });
        }

        if (retrieval.insufficientEvidence) {
          return publish({
            status: "completed",
            insufficientEvidence: true,
            modelText:
              retrieval.insufficiencyReason ??
              "Insufficient indexed evidence to explain this query reliably.",
          });
        }

        const provider = this.createModelProvider(llmSettings);
        steps.push({
          id: "explain_model",
          kind: "model",
          name: `${provider.providerKind}:${provider.modelName}`,
          status: "running",
          summary: "Generating 1-shot grounded explanation",
        });
        publish({});

        let accumulated = "";
        let doneText = "";
        let modelError: string | null = null;
        const modelStart = Date.now();

        const explainSystemPrompt = [
          "Explain the code strictly from the supplied HIVE source evidence. Cite relative file paths and line numbers. Never invent unprinted behavior.",
          ...(options.systemInstructionAppendix ? [options.systemInstructionAppendix] : []),
        ].join("\n\n");

        for await (const chunk of provider.generate({
          messages: [
            {
              role: "system",
              content: explainSystemPrompt,
            },
            {
              role: "user",
              content: `Question: ${effectiveModelQuery}\n\n${retrieval.formattedContext}`,
            },
          ],
          stream: true,
          signal: controller.signal,
        })) {
          if (chunk.type === "text_delta") {
            accumulated += chunk.text;
            publish({ modelText: accumulated });
          } else if (chunk.type === "done") {
            doneText = chunk.text;
          } else if (chunk.type === "error") {
            modelError = chunk.message;
          }
        }

        const modelStep = steps[steps.length - 1]!;
        const modelDuration = Date.now() - modelStart;

        if (controller.signal.aborted) {
          steps[steps.length - 1] = {
            ...modelStep,
            status: "cancelled",
            durationMs: modelDuration,
            summary: "Cancelled",
          };
          return publish({ status: "cancelled", errorMessage: "Explanation cancelled." });
        }

        if (modelError !== null) {
          steps[steps.length - 1] = {
            ...modelStep,
            status: "failed",
            durationMs: modelDuration,
            summary: modelError,
          };
          return publish({ status: "failed", errorMessage: modelError });
        }

        steps[steps.length - 1] = {
          ...modelStep,
          status: "completed",
          durationMs: modelDuration,
          summary: "Completed in 1 model call",
        };
        return publish({
          status: "completed",
          modelText: accumulated || doneText,
        });
      }

      // 3. Complex multi-step investigation (ADK or Direct runtime comparison).
      // First emit instant deterministic matches & cross-layer graph hops before model/sidecar startup.
      const preTrace = await this.fastEngine.investigate(trimmedQuery, {
        reasoningMode: "deterministic_only",
        skipFallbackRipgrep: true,
        signal: controller.signal,
      });
      if (controller.signal.aborted) {
        return publish({ status: "cancelled", errorMessage: "Investigation cancelled." });
      }
      if (preTrace.locations.length > 0 || preTrace.traceHops.length > 0) {
        for (const loc of preTrace.locations.slice(0, 6)) {
          collectedEvidence.push({
            ...(loc.rootId !== undefined ? { rootId: loc.rootId } : {}),
            rootName: loc.rootName ?? "workspace",
            relativePath: loc.relativePath,
            startLine: loc.startLine,
            endLine: loc.endLine ?? loc.startLine,
            ...(loc.startColumn !== undefined ? { startColumn: loc.startColumn } : {}),
            ...(loc.endColumn !== undefined ? { endColumn: loc.endColumn } : {}),
            symbolName: loc.symbolName ?? null,
            symbolKind: loc.symbolKind ?? null,
            method: "architecture_graph+cached_index",
            score: 0.9,
            rankingExplanation: "Phase 10A progressive deterministic pre-trace",
            snippet: "",
          });
        }
        steps.push({
          id: "fast_pretrace",
          kind: "routing",
          name: "FastInvestigationPreTrace",
          status: "completed",
          summary: `${preTrace.locations.length} indexed location(s), ${preTrace.traceHops.length} trace hop(s) in ${preTrace.metrics.retrievalLatencyMs.toFixed(1)}ms`,
          durationMs: Math.round(preTrace.metrics.retrievalLatencyMs),
        });
        publish({});
      }

      const workflow = selectWorkflowForQuery(trimmedQuery);
      publish({ workflowName: workflow.id });

      const policy: ToolPermissionPolicy = {
        ...DEFAULT_TOOL_PERMISSION_POLICY,
        allowNavigation: options.allowNavigation ?? false,
        maxToolCallsPerRun: llmSettings.maxToolCalls,
      };
      // Per-run isolated registry avoids shared mutable call counts/audit logs across concurrent or superseded runs.
      const activeToolRegistry = new HiveToolRegistry();
      runToolRegistry = activeToolRegistry;
      const toolDeps: ToolExecutionDeps = {
        retriever: this.deps.retriever,
        getRoots: this.deps.getRoots,
        getScannerSettings: this.deps.getScannerSettings,
        getRepository: this.deps.getRepository,
        ...(this.deps.getSelectedCode ? { getSelectedCode: this.deps.getSelectedCode } : {}),
        ...(this.deps.openSourceLocation
          ? { openSourceLocation: this.deps.openSourceLocation }
          : {}),
        ...(this.deps.retrievePreviousInvestigation
          ? { retrievePreviousInvestigation: this.deps.retrievePreviousInvestigation }
          : {}),
        policy,
        logger: this.logger,
        onEvidenceCollected: (items) => {
          collectedEvidence.push(...items);
          publish({});
        },
      };
      const declarations = activeToolRegistry.getDeclarations();
      const runtimeAdapter = this.createRuntimeAdapter(resolvedRuntime, llmSettings);
      let accumulatedText = "";

      const baseSystemInstruction = buildInvestigationSystemInstruction(workflow);
      const fullSystemInstruction = options.systemInstructionAppendix
        ? `${baseSystemInstruction}\n\n${options.systemInstructionAppendix}`
        : baseSystemInstruction;

      for await (const event of runtimeAdapter.run(
        {
          runId,
          query: effectiveModelQuery,
          systemInstruction: fullSystemInstruction,
          workflow,
          maxSteps: llmSettings.maxSteps,
          maxToolCalls: llmSettings.maxToolCalls,
          temperature: 0.1,
          signal: controller.signal,
        },
        (toolName, args, signal) => activeToolRegistry.executeTool(toolName, args, toolDeps, signal),
        declarations
      )) {
        if (event.type === "workflow_stage") {
          steps.push({
            id: `wf_${event.stageId}_${steps.length}`,
            kind: "workflow",
            name: event.stageId,
            status: "completed",
            summary: event.title,
          });
          publish({});
        } else if (event.type === "tool_start") {
          steps.push({
            id: event.callId,
            kind: "tool",
            name: event.toolName,
            status: "running",
            summary: event.argsSummary || "running",
          });
          publish({});
        } else if (event.type === "tool_end") {
          const idx = steps.findIndex((s) => s.id === event.callId);
          const updated: AgentTraceStep = {
            id: event.callId,
            kind: "tool",
            name: event.toolName,
            status: event.ok ? "completed" : "failed",
            summary: event.summary,
            durationMs: event.durationMs,
          };
          if (idx >= 0) {
            steps[idx] = updated;
          } else {
            steps.push(updated);
          }
          publish({});
        } else if (event.type === "text_delta") {
          accumulatedText += event.text;
          publish({ modelText: accumulatedText });
        } else if (event.type === "completed") {
          const finalText = accumulatedText || event.finalText;
          return publish({
            status: "completed",
            modelText: finalText,
            insufficientEvidence: collectedEvidence.length === 0 && event.toolCallsCount === 0,
          });
        } else if (event.type === "cancelled") {
          return publish({
            status: "cancelled",
            errorMessage: event.reason,
          });
        } else if (event.type === "failed") {
          return publish({
            status: "failed",
            errorMessage: event.message,
          });
        }
      }

      return publish({
        status: controller.signal.aborted ? "cancelled" : "completed",
        modelText: accumulatedText,
      });
    } catch (error) {
      if (controller.signal.aborted) {
        return publish({ status: "cancelled", errorMessage: "Investigation cancelled." });
      }
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error("Investigation failed", error, { runId });
      return publish({ status: "failed", errorMessage: message });
    } finally {
      options.signal?.removeEventListener("abort", onExternalAbort);
      if (this.activeRun?.runId === runId) {
        this.activeRun = null;
      }
      if (trimmedQuery.length > 0 && state.status !== "running" && this.deps.onInvestigationCompleted) {
        const toolRuns = (runToolRegistry?.getAuditLog() ?? []).map((entry) => ({
          toolName: entry.toolName,
          argsSummary: entry.argsSummary,
          resultSummary: entry.errorMessage ?? (entry.ok ? "ok" : "failed"),
          ok: entry.ok,
          durationMs: entry.durationMs,
        }));
        try {
          await this.deps.onInvestigationCompleted({ state, toolRuns });
        } catch (memoryError) {
          this.logger.warn("Failed to persist investigation memory record", {
            runId,
            error: memoryError instanceof Error ? memoryError.message : String(memoryError),
          });
        }
      }
    }
  }
}
