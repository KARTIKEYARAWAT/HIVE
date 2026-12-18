import type { ModelProviderAdapter } from "../agent/types.js";
import type {
  CallHierarchyResult,
  ChangeImpactResult,
  DependencyGraphResult,
  FeatureTraceResult,
  NavigationSourceReference,
} from "../contracts/messages.js";
import type { Logger } from "../logging/logger.js";
import type { HybridRetriever } from "../retrieval/hybridRetriever.js";
import type { HiveIndexRepository, IndexedRepositorySnapshot } from "../storage/hiveIndexRepository.js";
import { normalizeFsPath } from "../workspace/fileFilter.js";
import type { WorkspaceRoot } from "../workspace/types.js";
import type { CodebaseAnalyzer } from "./codebaseAnalyzer.js";
import {
  buildCompactContextBundle,
  type CertaintyTier,
  type CompactContextBundle,
  type CompactContextCandidateInput,
} from "./compactContextBuilder.js";
import {
  createInvestigationPlan,
  type InvestigationPlan,
  type InvestigationPlanningOptions,
  type PlannedRetrievalStep,
} from "./investigationPlanner.js";

export interface StructuredTraceHop {
  readonly stepIndex: number;
  readonly fromLayer: string;
  readonly toLayer: string;
  readonly edgeKind: string;
  readonly certainty: CertaintyTier;
  readonly confidence: number;
  readonly reason: string;
  readonly sourceRef: NavigationSourceReference | null;
  readonly targetRef: NavigationSourceReference | null;
  readonly evidenceSnippet: string;
}

export interface InvestigationLatencyMetrics {
  readonly cacheState: "cold" | "warm";
  readonly planningMs: number;
  readonly firstResultLatencyMs: number;
  readonly retrievalLatencyMs: number;
  readonly contextBuildMs: number;
  readonly llmFirstTokenLatencyMs: number | null;
  readonly llmTotalLatencyMs: number;
  readonly totalLatencyMs: number;
  readonly retrievalOpsCount: number;
  readonly modelCallsCount: number;
  readonly llmPromptTokens: number;
  readonly llmCompletionTokens: number;
}

export interface FastInvestigationResult {
  readonly status: "completed" | "cancelled" | "failed";
  readonly query: string;
  readonly plan: InvestigationPlan;
  readonly locations: readonly NavigationSourceReference[];
  readonly traceHops: readonly StructuredTraceHop[];
  readonly unverifiedGaps: readonly string[];
  readonly ambiguousMatches: readonly string[];
  readonly callHierarchy: CallHierarchyResult | null;
  readonly dependencyGraph: DependencyGraphResult | null;
  readonly featureTrace: FeatureTraceResult | null;
  readonly changeImpact: ChangeImpactResult | null;
  readonly contextBundle: CompactContextBundle;
  readonly explanationText: string;
  readonly insufficientEvidence: boolean;
  readonly metrics: InvestigationLatencyMetrics;
}

export type ProgressiveInvestigationEvent =
  | { readonly stage: "planned"; readonly elapsedMs: number; readonly plan: InvestigationPlan }
  | {
      readonly stage: "initial_matches";
      readonly elapsedMs: number;
      readonly initialLocations: readonly NavigationSourceReference[];
    }
  | {
      readonly stage: "cross_layer_trace";
      readonly elapsedMs: number;
      readonly traceHops: readonly StructuredTraceHop[];
      readonly unverifiedGaps: readonly string[];
    }
  | {
      readonly stage: "context_built";
      readonly elapsedMs: number;
      readonly contextBundle: CompactContextBundle;
    }
  | { readonly stage: "reasoning_delta"; readonly elapsedMs: number; readonly textDelta: string }
  | { readonly stage: "completed"; readonly elapsedMs: number; readonly result: FastInvestigationResult }
  | { readonly stage: "cancelled"; readonly elapsedMs: number; readonly result: FastInvestigationResult }
  | { readonly stage: "failed"; readonly elapsedMs: number; readonly errorMessage: string };

export interface FastInvestigationEngineDeps {
  readonly analyzer: CodebaseAnalyzer;
  readonly retriever: HybridRetriever;
  readonly getRepository: () => HiveIndexRepository | undefined;
  readonly getRoots: () => readonly WorkspaceRoot[];
  readonly getModelProvider?: () => ModelProviderAdapter | undefined;
  readonly logger: Logger;
  readonly maxCacheEntries?: number;
}

export interface FastInvestigateOptions extends InvestigationPlanningOptions {
  readonly bypassCache?: boolean;
  readonly skipFallbackRipgrep?: boolean;
  readonly signal?: AbortSignal;
  readonly onProgress?: (event: ProgressiveInvestigationEvent) => void;
}

function nowMs(): number {
  return Number(process.hrtime.bigint()) / 1_000_000;
}

function mapCertainty(raw: string): CertaintyTier {
  if (raw === "confirmed" || raw === "directly_established") {
    return "directly_established";
  }
  if (raw === "probable" || raw === "strongly_inferred" || raw === "ambiguous") {
    return "strongly_inferred";
  }
  return "unverified";
}

function formatDeterministicSummary(options: {
  readonly plan: InvestigationPlan;
  readonly locations: readonly NavigationSourceReference[];
  readonly traceHops: readonly StructuredTraceHop[];
  readonly unverifiedGaps: readonly string[];
  readonly callHierarchy: CallHierarchyResult | null;
  readonly dependencyGraph: DependencyGraphResult | null;
  readonly changeImpact: ChangeImpactResult | null;
  readonly insufficientEvidence: boolean;
}): string {
  if (options.insufficientEvidence) {
    return `No verified code locations or execution paths matched "${options.plan.query}".${
      options.unverifiedGaps.length > 0 ? ` Gaps: ${options.unverifiedGaps.join(" ")}` : ""
    }`;
  }

  const lines: string[] = [];
  if (options.traceHops.length > 0) {
    lines.push(`Cross-layer path (${options.traceHops.length} hop(s)):`);
    for (const hop of options.traceHops.slice(0, 12)) {
      const src = hop.sourceRef ? `${hop.sourceRef.relativePath}:L${hop.sourceRef.startLine}` : "unknown";
      const tgt = hop.targetRef ? `${hop.targetRef.relativePath}:L${hop.targetRef.startLine}` : "unverified";
      lines.push(`- [${hop.certainty}] ${hop.fromLayer} -> ${hop.toLayer}: ${hop.reason} (${src} -> ${tgt})`);
    }
  } else if (options.callHierarchy && (options.callHierarchy.definitions.length > 0 || options.callHierarchy.incomingCallers.length > 0)) {
    const ch = options.callHierarchy;
    if (ch.definitions.length > 0) {
      lines.push(
        `Definition(s) for ${ch.targetSymbol}: ${ch.definitions
          .slice(0, 5)
          .map((d) => `${d.relativePath}:L${d.startLine}`)
          .join(", ")}`
      );
    }
    if (ch.incomingCallers.length > 0) {
      lines.push(
        `Callers (${ch.incomingCallers.length}): ${ch.incomingCallers
          .slice(0, 6)
          .map((c) => `${c.symbolName} (${c.relativePath}:L${c.startLine})`)
          .join(", ")}`
      );
    }
    if (ch.outgoingCallees.length > 0) {
      lines.push(
        `Callees (${ch.outgoingCallees.length}): ${ch.outgoingCallees
          .slice(0, 6)
          .map((c) => `${c.symbolName} (${c.relativePath}:L${c.startLine})`)
          .join(", ")}`
      );
    }
  } else if (options.dependencyGraph) {
    const dg = options.dependencyGraph;
    lines.push(
      `Dependencies for ${dg.rootFile}: ${dg.outboundImports.length} outbound imports, ${dg.inboundDependents.length} inbound dependents.`
    );
  } else if (options.changeImpact) {
    const ci = options.changeImpact;
    lines.push(
      `Impact for ${ci.targetSymbol}: ${ci.directCallers.length} direct callers, ${ci.dependentModules.length} dependent edges, ${ci.relevantTests.length} test candidate(s).`
    );
  } else {
    lines.push(
      `Found ${options.locations.length} source match(es): ${options.locations
        .slice(0, 5)
        .map((l) => `${l.symbolName ?? l.relativePath} (${l.relativePath}:L${l.startLine})`)
        .join(", ")}`
    );
  }

  if (options.unverifiedGaps.length > 0) {
    lines.push(`Unverified/incomplete steps: ${options.unverifiedGaps.join(" | ")}`);
  }
  return lines.join("\n");
}

function deduplicateLocations(refs: readonly NavigationSourceReference[]): readonly NavigationSourceReference[] {
  const seen = new Set<string>();
  const out: NavigationSourceReference[] = [];
  for (const r of refs) {
    const key = `${r.rootId ?? ""}:${r.relativePath}:${r.startLine}:${r.symbolName ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  return out;
}

export class FastInvestigationEngine {
  private readonly deps: FastInvestigationEngineDeps;
  private readonly logger: Logger;
  private readonly maxCacheEntries: number;
  private readonly warmCache = new Map<
    string,
    { readonly mutationVersion: number; readonly result: FastInvestigationResult }
  >();
  private readonly inFlight = new Map<string, Promise<FastInvestigationResult>>();

  constructor(deps: FastInvestigationEngineDeps) {
    this.deps = deps;
    this.logger = deps.logger.child("fast-investigation");
    this.maxCacheEntries = Math.max(8, deps.maxCacheEntries ?? 64);
  }

  clearCache(): void {
    this.warmCache.clear();
  }

  private getWorkspaceMetaMap(
    snap: IndexedRepositorySnapshot
  ): ReadonlyMap<string, { readonly rootId: string; readonly rootName: string }> {
    const roots = this.deps.getRoots();
    const byPath = new Map<string, WorkspaceRoot>();
    for (const r of roots) {
      const norm = normalizeFsPath(r.rootPath);
      byPath.set(process.platform === "win32" ? norm.toLowerCase() : norm, r);
    }
    const meta = new Map<string, { readonly rootId: string; readonly rootName: string }>();
    for (const ws of snap.workspaces) {
      const norm = normalizeFsPath(ws.rootPath);
      const matched = byPath.get(process.platform === "win32" ? norm.toLowerCase() : norm);
      meta.set(ws.id, {
        rootId: matched?.id ?? ws.id,
        rootName: matched?.name ?? ws.name,
      });
    }
    return meta;
  }

  async investigate(
    rawQuery: string,
    options: FastInvestigateOptions = {}
  ): Promise<FastInvestigationResult> {
    const totalStart = nowMs();
    const planStart = nowMs();
    const plan = createInvestigationPlan(rawQuery, options);
    const planningMs = Math.max(0, nowMs() - planStart);

    options.onProgress?.({
      stage: "planned",
      elapsedMs: Math.round(nowMs() - totalStart),
      plan,
    });

    if (options.signal?.aborted) {
      return this.buildCancelledResult(plan, planningMs, totalStart, null);
    }

    const repo = this.deps.getRepository();
    const mutationVersion = repo && !repo.isClosed() ? repo.getIndexMutationVersion() : -1;
    const cacheKey = `${plan.planId}|${mutationVersion}`;

    if (!options.bypassCache && mutationVersion >= 0) {
      const cached = this.warmCache.get(cacheKey);
      if (cached && cached.mutationVersion === mutationVersion && !cached.result.metrics.modelCallsCount) {
        const elapsed = Math.max(0, nowMs() - totalStart);
        const warmResult: FastInvestigationResult = {
          ...cached.result,
          metrics: {
            ...cached.result.metrics,
            cacheState: "warm",
            planningMs: Number(planningMs.toFixed(2)),
            firstResultLatencyMs: Number(elapsed.toFixed(2)),
            retrievalLatencyMs: Number(elapsed.toFixed(2)),
            totalLatencyMs: Number(elapsed.toFixed(2)),
          },
        };
        options.onProgress?.({
          stage: "initial_matches",
          elapsedMs: Math.round(elapsed),
          initialLocations: warmResult.locations,
        });
        options.onProgress?.({
          stage: "cross_layer_trace",
          elapsedMs: Math.round(elapsed),
          traceHops: warmResult.traceHops,
          unverifiedGaps: warmResult.unverifiedGaps,
        });
        options.onProgress?.({
          stage: "completed",
          elapsedMs: Math.round(elapsed),
          result: warmResult,
        });
        return warmResult;
      }

      // Deduplicate identical concurrent non-cancelled non-bypass runs without callbacks colliding
      const pending = !options.onProgress && !options.signal ? this.inFlight.get(cacheKey) : undefined;
      if (pending) {
        return pending;
      }
    }

    const executionPromise = this.executePipeline({
      plan,
      planningMs,
      totalStart,
      mutationVersion,
      cacheKey,
      options,
    });

    if (!options.bypassCache && !options.onProgress && !options.signal && mutationVersion >= 0) {
      this.inFlight.set(cacheKey, executionPromise);
      try {
        return await executionPromise;
      } finally {
        this.inFlight.delete(cacheKey);
      }
    }

    return executionPromise;
  }

  private async executePipeline(params: {
    readonly plan: InvestigationPlan;
    readonly planningMs: number;
    readonly totalStart: number;
    readonly mutationVersion: number;
    readonly cacheKey: string;
    readonly options: FastInvestigateOptions;
  }): Promise<FastInvestigationResult> {
    const { plan, planningMs, totalStart, mutationVersion, cacheKey, options } = params;
    const repo = this.deps.getRepository();
    if (!repo || repo.isClosed() || plan.normalizedQuery.length === 0) {
      const emptyBundle: CompactContextBundle = {
        tier: plan.complexityTier,
        tokenBudget: plan.tokenBudget,
        totalTokens: 0,
        items: [],
        omittedCount: 0,
        formattedPromptContext: "Query is empty or SQLite index is unavailable.",
      };
      const emptyResult: FastInvestigationResult = {
        status: plan.normalizedQuery.length === 0 ? "failed" : "completed",
        query: plan.query,
        plan,
        locations: [],
        traceHops: [],
        unverifiedGaps: [
          plan.normalizedQuery.length === 0
            ? "Empty investigation query."
            : "Workspace SQLite index is unavailable.",
        ],
        ambiguousMatches: [],
        callHierarchy: null,
        dependencyGraph: null,
        featureTrace: null,
        changeImpact: null,
        contextBundle: emptyBundle,
        explanationText: "No indexed workspace evidence available.",
        insufficientEvidence: true,
        metrics: {
          cacheState: "cold",
          planningMs: Number(planningMs.toFixed(2)),
          firstResultLatencyMs: Number((nowMs() - totalStart).toFixed(2)),
          retrievalLatencyMs: 0,
          contextBuildMs: 0,
          llmFirstTokenLatencyMs: null,
          llmTotalLatencyMs: 0,
          totalLatencyMs: Number((nowMs() - totalStart).toFixed(2)),
          retrievalOpsCount: 0,
          modelCallsCount: 0,
          llmPromptTokens: 0,
          llmCompletionTokens: 0,
        },
      };
      return emptyResult;
    }

    // Warm snapshot if not bypassed; when bypassed, invalidate before building fresh cold snapshot!
    const snap = repo.getIndexSnapshot(options.bypassCache ? { bypassCache: true } : undefined);
    const wsMeta = this.getWorkspaceMetaMap(snap);

    const collectedLocations: NavigationSourceReference[] = [];
    const contextCandidates: CompactContextCandidateInput[] = [];
    const ambiguousMatches = new Set<string>();
    const unverifiedGaps = new Set<string>();
    let callHierarchy: CallHierarchyResult | null = null;
    let dependencyGraph: DependencyGraphResult | null = null;
    let featureTrace: FeatureTraceResult | null = null;
    let changeImpact: ChangeImpactResult | null = null;
    let retrievalOpsCount = 0;
    let firstResultLatencyMs: number | null = null;

    const retrievalStart = nowMs();

    const runStep = async (step: PlannedRetrievalStep): Promise<void> => {
      if (options.signal?.aborted) {
        return;
      }
      retrievalOpsCount += 1;

      if (step.kind === "cached_symbol_lookup") {
        const hits = repo.findSymbolsByNameFast(step.targetQuery, 12, {
          ...(step.relativePath ? { relativePath: step.relativePath } : {}),
          ...(options.bypassCache ? { bypassCache: true } : {}),
        });
        if (hits.length > 1) {
          ambiguousMatches.add(
            `Multiple symbols (${hits.length}) matched "${step.targetQuery}": ${hits
              .slice(0, 4)
              .map((h) => `${h.symbol.name}@${h.relativePath}:L${h.symbol.startLine}`)
              .join(", ")}`
          );
        }
        for (let i = 0; i < hits.length; i += 1) {
          const hit = hits[i]!;
          const fileRec = snap.fileById.get(hit.symbol.fileId);
          const meta = fileRec ? wsMeta.get(fileRec.workspaceId) : undefined;
          const ref: NavigationSourceReference = {
            ...(meta ? { rootId: meta.rootId, rootName: meta.rootName } : {}),
            relativePath: hit.relativePath,
            startLine: hit.symbol.startLine,
            endLine: hit.symbol.endLine,
            startColumn: hit.symbol.startColumn,
            endColumn: hit.symbol.endColumn,
            symbolName: hit.symbol.name,
            symbolKind: hit.symbol.kind,
          };
          collectedLocations.push(ref);
          contextCandidates.push({
            sourceRef: ref,
            symbolName: hit.symbol.name,
            symbolType: hit.symbol.kind,
            relationshipType: "definition",
            certaintyStatus: hits.length === 1 ? "directly_established" : "strongly_inferred",
            priorityScore: 100 - i * 4,
            ...(hit.symbol.signature ? { fallbackSnippet: hit.symbol.signature } : {}),
          });
        }
        return;
      }

      if (step.kind === "indexed_search") {
        // Check exact/suffix relativePath match first in snapshot
        if (step.relativePath) {
          for (const f of snap.files) {
            if (
              f.relativePath === step.relativePath ||
              f.relativePath.endsWith(`/${step.relativePath}`)
            ) {
              const meta = wsMeta.get(f.workspaceId);
              const ref: NavigationSourceReference = {
                ...(meta ? { rootId: meta.rootId, rootName: meta.rootName } : {}),
                relativePath: f.relativePath,
                startLine: 1,
                endLine: 25,
                symbolKind: "file",
              };
              collectedLocations.push(ref);
              contextCandidates.push({
                sourceRef: ref,
                symbolName: null,
                symbolType: "file",
                relationshipType: "file_match",
                certaintyStatus: "directly_established",
                priorityScore: 95,
              });
            }
          }
        }

        // Fast FTS5 search across symbol names/signatures (sanitized & quoted against FTS5 operators)
        const ftsTerms = Array.from(
          new Set(
            [...plan.targets.symbols, ...plan.targets.featureKeywords]
              .map((t) => t.replace(/[^a-zA-Z0-9_]/g, "").trim())
              .filter((t) => t.length >= 2)
          )
        ).slice(0, 4);
        if (ftsTerms.length > 0) {
          let ftsRows: ReturnType<HiveIndexRepository["searchSymbolsFts"]> = [];
          try {
            ftsRows = repo.searchSymbolsFts(ftsTerms.map((t) => `"${t}"`).join(" OR "), 10);
          } catch {
            ftsRows = [];
          }
          for (let i = 0; i < ftsRows.length; i += 1) {
            const row = ftsRows[i]!;
            const sym = snap.symbolById.get(row.symbolId);
            const fileRec = sym ? snap.fileById.get(sym.fileId) : undefined;
            if (!sym || !fileRec) continue;
            const meta = wsMeta.get(fileRec.workspaceId);
            const ref: NavigationSourceReference = {
              ...(meta ? { rootId: meta.rootId, rootName: meta.rootName } : {}),
              relativePath: fileRec.relativePath,
              startLine: sym.startLine,
              endLine: sym.endLine,
              symbolName: sym.name,
              symbolKind: sym.kind,
            };
            collectedLocations.push(ref);
            contextCandidates.push({
              sourceRef: ref,
              symbolName: sym.name,
              symbolType: sym.kind,
              relationshipType: "indexed_fts5",
              certaintyStatus: "strongly_inferred",
              priorityScore: 76 - i * 3,
              fallbackSnippet: row.signature,
            });
          }
        }
        return;
      }

      if (step.kind === "call_hierarchy") {
        const ch = this.deps.analyzer.getCallHierarchy(step.targetQuery, step.relativePath);
        callHierarchy = ch;
        for (const note of ch.incompleteNotes) {
          if (note.toLowerCase().includes("multiple definitions")) {
            ambiguousMatches.add(note);
          } else {
            unverifiedGaps.add(note);
          }
        }
        for (const def of ch.definitions) {
          collectedLocations.push({
            ...(def.rootId ? { rootId: def.rootId } : {}),
            ...(def.rootName ? { rootName: def.rootName } : {}),
            relativePath: def.relativePath,
            startLine: def.startLine,
            endLine: def.endLine,
            symbolName: def.symbolName,
            symbolKind: def.symbolKind,
          });
          contextCandidates.push({
            sourceRef: {
              ...(def.rootId ? { rootId: def.rootId } : {}),
              ...(def.rootName ? { rootName: def.rootName } : {}),
              relativePath: def.relativePath,
              startLine: def.startLine,
              endLine: def.endLine,
              symbolName: def.symbolName,
              symbolKind: def.symbolKind,
            },
            symbolName: def.symbolName,
            symbolType: def.symbolKind,
            relationshipType: "definition",
            certaintyStatus: "directly_established",
            priorityScore: 98,
            fallbackSnippet: def.evidenceSnippet,
          });
        }
        for (const caller of ch.incomingCallers) {
          const ref: NavigationSourceReference = {
            ...(caller.rootId ? { rootId: caller.rootId } : {}),
            ...(caller.rootName ? { rootName: caller.rootName } : {}),
            relativePath: caller.relativePath,
            startLine: caller.startLine,
            endLine: caller.endLine,
            symbolName: caller.symbolName,
            symbolKind: caller.symbolKind,
          };
          collectedLocations.push(ref);
          contextCandidates.push({
            sourceRef: ref,
            symbolName: caller.symbolName,
            symbolType: caller.symbolKind,
            relationshipType: `caller:${caller.relationshipType}`,
            certaintyStatus: mapCertainty(caller.certainty),
            priorityScore: caller.certainty === "confirmed" ? 92 : 78,
            fallbackSnippet: caller.evidenceSnippet,
          });
        }
        for (const callee of ch.outgoingCallees) {
          const ref: NavigationSourceReference = {
            ...(callee.rootId ? { rootId: callee.rootId } : {}),
            ...(callee.rootName ? { rootName: callee.rootName } : {}),
            relativePath: callee.relativePath,
            startLine: callee.startLine,
            endLine: callee.endLine,
            symbolName: callee.symbolName,
            symbolKind: callee.symbolKind,
          };
          collectedLocations.push(ref);
          contextCandidates.push({
            sourceRef: ref,
            symbolName: callee.symbolName,
            symbolType: callee.symbolKind,
            relationshipType: `callee:${callee.relationshipType}`,
            certaintyStatus: mapCertainty(callee.certainty),
            priorityScore: callee.certainty === "confirmed" ? 88 : 74,
            fallbackSnippet: callee.evidenceSnippet,
          });
        }
        return;
      }

      if (step.kind === "dependency_graph") {
        let targetRel = step.relativePath;
        if (!targetRel) {
          const symHit = repo.findSymbolsByNameFast(step.targetQuery, 1, {
            ...(options.bypassCache ? { bypassCache: true } : {}),
          })[0];
          if (symHit) {
            targetRel = symHit.relativePath;
          } else {
            const matchedFile = snap.files.find(
              (f) =>
                f.relativePath === step.targetQuery ||
                f.relativePath.endsWith(`/${step.targetQuery}`)
            );
            targetRel = matchedFile?.relativePath;
          }
        }
        if (targetRel) {
          const dg = this.deps.analyzer.getDependencyGraph(targetRel, step.maxDepth);
          dependencyGraph = dg;
          for (const unres of dg.unresolvedSpecifiers) {
            unverifiedGaps.add(`Unresolved import specifier "${unres}" in ${dg.rootFile}.`);
          }
          for (const edge of [...dg.outboundImports, ...dg.inboundDependents]) {
            if (!edge.targetPath) continue;
            const refPath = edge.targetPath === dg.rootFile ? edge.sourcePath : edge.targetPath;
            const ref: NavigationSourceReference = {
              ...(edge.targetRootId ? { rootId: edge.targetRootId } : {}),
              ...(edge.targetRootName ? { rootName: edge.targetRootName } : {}),
              relativePath: refPath,
              startLine: edge.line,
              endLine: edge.line,
              symbolKind: "module",
            };
            collectedLocations.push(ref);
            contextCandidates.push({
              sourceRef: ref,
              symbolName: null,
              symbolType: "module",
              relationshipType: `import_depth_${edge.depth}`,
              certaintyStatus: mapCertainty(edge.certainty),
              priorityScore: 84 - edge.depth * 5,
              fallbackSnippet: `${edge.sourcePath} -> ${edge.specifier}`,
            });
          }
        } else {
          unverifiedGaps.add(`No indexed file resolved for dependency query "${step.targetQuery}".`);
        }
        return;
      }

      if (step.kind === "cross_layer_trace") {
        const ft = this.deps.analyzer.traceFeature(step.targetQuery);
        featureTrace = ft;
        for (const w of ft.warnings) {
          unverifiedGaps.add(w);
        }
        for (const entry of ft.entryNodes) {
          collectedLocations.push(entry.sourceRef);
          contextCandidates.push({
            sourceRef: entry.sourceRef,
            symbolName: entry.name,
            symbolType: entry.layer,
            relationshipType: `entry_${entry.layer}`,
            certaintyStatus: "directly_established",
            priorityScore: 95,
            fallbackSnippet: entry.evidenceSnippet,
          });
        }
        for (const hop of ft.hops) {
          collectedLocations.push(hop.sourceRef);
          if (hop.targetRef) {
            collectedLocations.push(hop.targetRef);
            contextCandidates.push({
              sourceRef: hop.targetRef,
              symbolName: hop.targetRef.symbolName ?? null,
              symbolType: hop.toLayer,
              relationshipType: hop.edgeKind,
              certaintyStatus: mapCertainty(hop.certainty),
              priorityScore: 89 - hop.stepIndex,
              fallbackSnippet: hop.evidenceSnippet,
            });
          }
          contextCandidates.push({
            sourceRef: hop.sourceRef,
            symbolName: hop.sourceRef.symbolName ?? null,
            symbolType: hop.fromLayer,
            relationshipType: hop.edgeKind,
            certaintyStatus: mapCertainty(hop.certainty),
            priorityScore: 90 - hop.stepIndex,
            fallbackSnippet: hop.evidenceSnippet,
          });
        }
        return;
      }

      if (step.kind === "change_impact") {
        const ci = this.deps.analyzer.analyzeChangeImpact(step.targetQuery, step.relativePath);
        changeImpact = ci;
        for (const note of ci.completenessNotes) {
          unverifiedGaps.add(note);
        }
        for (const caller of ci.directCallers) {
          const ref: NavigationSourceReference = {
            ...(caller.rootId ? { rootId: caller.rootId } : {}),
            ...(caller.rootName ? { rootName: caller.rootName } : {}),
            relativePath: caller.relativePath,
            startLine: caller.startLine,
            endLine: caller.endLine,
            symbolName: caller.symbolName,
            symbolKind: caller.symbolKind,
          };
          collectedLocations.push(ref);
          contextCandidates.push({
            sourceRef: ref,
            symbolName: caller.symbolName,
            symbolType: caller.symbolKind,
            relationshipType: `impact_caller:${caller.relationshipType}`,
            certaintyStatus: mapCertainty(caller.certainty),
            priorityScore: 92,
            fallbackSnippet: caller.evidenceSnippet,
          });
        }
        for (const feat of ci.affectedFeatures) {
          collectedLocations.push(feat.sourceRef);
          contextCandidates.push({
            sourceRef: feat.sourceRef,
            symbolName: feat.name,
            symbolType: feat.layer,
            relationshipType: "affected_feature",
            certaintyStatus: mapCertainty(feat.certainty),
            priorityScore: 85,
            fallbackSnippet: feat.reason,
          });
        }
        for (const t of ci.relevantTests) {
          collectedLocations.push(t.sourceRef);
          contextCandidates.push({
            sourceRef: t.sourceRef,
            symbolName: t.testFile,
            symbolType: "test_suite",
            relationshipType: "relevant_test",
            certaintyStatus: mapCertainty(t.certainty),
            priorityScore: 82,
            fallbackSnippet: t.reason,
          });
        }
      }
    };

    for (const batch of plan.parallelBatches) {
      if (options.signal?.aborted) {
        return this.buildCancelledResult(plan, planningMs, totalStart, {
          locations: deduplicateLocations(collectedLocations),
          traceHops: [],
          unverifiedGaps: Array.from(unverifiedGaps),
          ambiguousMatches: Array.from(ambiguousMatches),
          callHierarchy,
          dependencyGraph,
          featureTrace,
          changeImpact,
          retrievalOpsCount,
          retrievalLatencyMs: nowMs() - retrievalStart,
        });
      }

      await Promise.all(batch.map((step) => runStep(step)));

      if (firstResultLatencyMs === null && collectedLocations.length > 0) {
        firstResultLatencyMs = nowMs() - totalStart;
        options.onProgress?.({
          stage: "initial_matches",
          elapsedMs: Math.round(firstResultLatencyMs),
          initialLocations: deduplicateLocations(collectedLocations),
        });
      }
    }

    // Selective HybridRetriever fallback ONLY when deterministic indexed/graph queries found nothing
    const needsFallback =
      !options.skipFallbackRipgrep &&
      collectedLocations.length === 0 &&
      !options.signal?.aborted &&
      plan.intent !== "symbol_lookup";
    if (needsFallback) {
      retrievalOpsCount += 1;
      const fallback = await this.deps.retriever.retrieve(plan.query, {
        maxResults: 6,
        maxTokens: Math.min(plan.tokenBudget, 2000),
        ...(options.signal ? { signal: options.signal } : {}),
      });
      for (const ev of fallback.evidence) {
        const ref: NavigationSourceReference = {
          ...(ev.rootId ? { rootId: ev.rootId } : {}),
          rootName: ev.rootName,
          relativePath: ev.relativePath,
          startLine: ev.startLine,
          endLine: ev.endLine,
          ...(ev.startColumn !== undefined ? { startColumn: ev.startColumn } : {}),
          ...(ev.endColumn !== undefined ? { endColumn: ev.endColumn } : {}),
          symbolName: ev.symbolName,
          symbolKind: ev.symbolKind,
        };
        collectedLocations.push(ref);
        contextCandidates.push({
          sourceRef: ref,
          symbolName: ev.symbolName,
          symbolType: ev.symbolKind ?? "range",
          relationshipType: ev.matchedMethods.join("+") || "hybrid_fallback",
          certaintyStatus: ev.score >= 0.7 ? "strongly_inferred" : "unverified",
          priorityScore: Math.round(ev.score * 70),
          fallbackSnippet: ev.snippet,
        });
      }
      if (firstResultLatencyMs === null && collectedLocations.length > 0) {
        firstResultLatencyMs = nowMs() - totalStart;
        options.onProgress?.({
          stage: "initial_matches",
          elapsedMs: Math.round(firstResultLatencyMs),
          initialLocations: deduplicateLocations(collectedLocations),
        });
      }
    }

    if (options.signal?.aborted) {
      return this.buildCancelledResult(plan, planningMs, totalStart, {
        locations: deduplicateLocations(collectedLocations),
        traceHops: [],
        unverifiedGaps: Array.from(unverifiedGaps),
        ambiguousMatches: Array.from(ambiguousMatches),
        callHierarchy,
        dependencyGraph,
        featureTrace,
        changeImpact,
        retrievalOpsCount,
        retrievalLatencyMs: nowMs() - retrievalStart,
      });
    }

    // Build structured trace hops with explicit unverified gaps when path is broken
    const traceHops: StructuredTraceHop[] = [];
    const currentFeatureTrace = featureTrace as FeatureTraceResult | null;
    if (currentFeatureTrace !== null) {
      for (const hop of currentFeatureTrace.hops) {
        traceHops.push({
          stepIndex: hop.stepIndex,
          fromLayer: hop.fromLayer,
          toLayer: hop.toLayer,
          edgeKind: hop.edgeKind,
          certainty: mapCertainty(hop.certainty),
          confidence: hop.confidence,
          reason: hop.reason,
          sourceRef: hop.sourceRef,
          targetRef: hop.targetRef,
          evidenceSnippet: hop.evidenceSnippet,
        });
      }

      const terminalLayers = new Set(traceHops.map((h) => h.toLayer));
      const expectsDbOrRepo = plan.intent === "end_to_end_trace" || plan.intent === "service_to_repository";
      const hasFrontendEntry = currentFeatureTrace.entryNodes.some(
        (n) => n.layer === "ui_event" || n.layer === "frontend_api"
      );
      if (
        hasFrontendEntry &&
        (plan.intent === "frontend_to_api" || plan.intent === "api_to_controller") &&
        !terminalLayers.has("express_route") &&
        !terminalLayers.has("controller")
      ) {
        const msg = "Frontend call found, but no matching backend route/controller could be statically verified.";
        unverifiedGaps.add(msg);
        traceHops.push({
          stepIndex: traceHops.length + 1,
          fromLayer: "frontend_api",
          toLayer: "controller",
          edgeKind: "unverified_gap",
          certainty: "unverified",
          confidence: 0,
          reason: msg,
          sourceRef: currentFeatureTrace.entryNodes[0]?.sourceRef ?? null,
          targetRef: null,
          evidenceSnippet: "missing static backend route match",
        });
      } else if (
        expectsDbOrRepo &&
        traceHops.length > 0 &&
        !terminalLayers.has("repository") &&
        !terminalLayers.has("database_query") &&
        !terminalLayers.has("entity")
      ) {
        const msg =
          "Static trace did not reach a statically detectable repository, entity, or database query.";
        unverifiedGaps.add(msg);
        traceHops.push({
          stepIndex: traceHops.length + 1,
          fromLayer: traceHops[traceHops.length - 1]?.toLayer ?? "service",
          toLayer: "database",
          edgeKind: "unverified_gap",
          certainty: "unverified",
          confidence: 0,
          reason: msg,
          sourceRef: traceHops[traceHops.length - 1]?.targetRef ?? null,
          targetRef: null,
          evidenceSnippet: "unverified downstream persistence hop",
        });
      }
    }

    // Add explicit unverified hop when call hierarchy has unresolved outgoing references
    const currentCallHierarchy = callHierarchy as CallHierarchyResult | null;
    if (currentCallHierarchy !== null && currentCallHierarchy.incompleteNotes.length > 0) {
      for (const note of currentCallHierarchy.incompleteNotes) {
        const lowerNote = note.toLowerCase();
        if (
          lowerNote.includes("unresolved") ||
          lowerNote.includes("dynamic") ||
          lowerNote.includes("no static")
        ) {
          unverifiedGaps.add(note);
          traceHops.push({
            stepIndex: traceHops.length + 1,
            fromLayer: "caller",
            toLayer: "dynamic_or_external",
            edgeKind: "unverified_gap",
            certainty: "unverified",
            confidence: 0,
            reason: note,
            sourceRef: null,
            targetRef: null,
            evidenceSnippet: note,
          });
        }
      }
    }

    const retrievalLatencyMs = nowMs() - retrievalStart;
    if (firstResultLatencyMs === null) {
      firstResultLatencyMs = retrievalLatencyMs + planningMs;
    }

    options.onProgress?.({
      stage: "cross_layer_trace",
      elapsedMs: Math.round(nowMs() - totalStart),
      traceHops,
      unverifiedGaps: Array.from(unverifiedGaps),
    });

    const ctxStart = nowMs();
    const contextBundle = await buildCompactContextBundle({
      query: plan.query,
      candidates: contextCandidates,
      snapshot: snap,
      roots: this.deps.getRoots(),
      buildOptions: {
        tier: plan.complexityTier,
        ...(options.tokenBudgetOverride !== undefined
          ? { tokenBudgetOverride: options.tokenBudgetOverride }
          : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      },
    });
    const contextBuildMs = nowMs() - ctxStart;

    options.onProgress?.({
      stage: "context_built",
      elapsedMs: Math.round(nowMs() - totalStart),
      contextBundle,
    });

    const dedupLocations = deduplicateLocations(collectedLocations);
    const insufficientEvidence = dedupLocations.length === 0 && traceHops.every((h) => h.certainty === "unverified");

    // Layer C: invoke configured ModelProviderAdapter ONLY when required and evidence exists
    let modelCallsCount = 0;
    let llmPromptTokens = 0;
    let llmCompletionTokens = 0;
    let llmFirstTokenLatencyMs: number | null = null;
    let llmTotalLatencyMs = 0;
    let explanationText = "";

    const provider = this.deps.getModelProvider?.();
    const shouldCallModel =
      plan.requiresLlmReasoning &&
      provider !== undefined &&
      !insufficientEvidence &&
      !options.signal?.aborted &&
      contextBundle.items.length > 0;

    if (shouldCallModel && provider) {
      modelCallsCount = 1;
      const llmStart = nowMs();
      let accumulated = "";
      let doneText = "";

      const systemPrompt = [
        "You are HIVE's Layer-C grounded reasoning engine.",
        "Explain ONLY what is verified in the provided compact evidence bundle.",
        "Cite exact relative file paths and line numbers.",
        "Never invent missing connections; mark any unresolved or unverified step explicitly as unverified.",
      ].join(" ");

      const userPrompt = [
        `Question: ${plan.query}`,
        `Intent: ${plan.intent}`,
        traceHops.length > 0
          ? `Discovered hops:\n${traceHops
              .map(
                (h) =>
                  `- [${h.certainty}] ${h.fromLayer} -> ${h.toLayer} (${h.reason})`
              )
              .join("\n")}`
          : "",
        "",
        contextBundle.formattedPromptContext,
      ]
        .filter((s) => s.length > 0)
        .join("\n");

      try {
        for await (const chunk of provider.generate({
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
          stream: true,
          temperature: 0.1,
          ...(options.signal ? { signal: options.signal } : {}),
        })) {
          if (options.signal?.aborted) {
            break;
          }
          if (chunk.type === "text_delta") {
            if (llmFirstTokenLatencyMs === null) {
              llmFirstTokenLatencyMs = Number((nowMs() - llmStart).toFixed(2));
            }
            accumulated += chunk.text;
            options.onProgress?.({
              stage: "reasoning_delta",
              elapsedMs: Math.round(nowMs() - totalStart),
              textDelta: chunk.text,
            });
          } else if (chunk.type === "done") {
            doneText = chunk.text;
            llmPromptTokens = chunk.promptTokens;
            llmCompletionTokens = chunk.completionTokens;
          } else if (chunk.type === "error") {
            unverifiedGaps.add(`LLM reasoning error: ${chunk.message}`);
          }
        }
      } catch (err) {
        if (!options.signal?.aborted) {
          this.logger.warn("Layer C model reasoning failed", {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      llmTotalLatencyMs = nowMs() - llmStart;
      explanationText = (accumulated || doneText).trim();
    }

    if (options.signal?.aborted) {
      return this.buildCancelledResult(plan, planningMs, totalStart, {
        locations: dedupLocations,
        traceHops,
        unverifiedGaps: Array.from(unverifiedGaps),
        ambiguousMatches: Array.from(ambiguousMatches),
        callHierarchy,
        dependencyGraph,
        featureTrace,
        changeImpact,
        retrievalOpsCount,
        retrievalLatencyMs,
        contextBuildMs,
        contextBundle,
      });
    }

    if (explanationText.length === 0) {
      explanationText = formatDeterministicSummary({
        plan,
        locations: dedupLocations,
        traceHops,
        unverifiedGaps: Array.from(unverifiedGaps),
        callHierarchy,
        dependencyGraph,
        changeImpact,
        insufficientEvidence,
      });
    }

    const totalLatencyMs = Math.max(0, nowMs() - totalStart);
    const result: FastInvestigationResult = {
      status: "completed",
      query: plan.query,
      plan,
      locations: dedupLocations,
      traceHops,
      unverifiedGaps: Array.from(unverifiedGaps),
      ambiguousMatches: Array.from(ambiguousMatches),
      callHierarchy,
      dependencyGraph,
      featureTrace,
      changeImpact,
      contextBundle,
      explanationText,
      insufficientEvidence,
      metrics: {
        cacheState: "cold",
        planningMs: Number(planningMs.toFixed(2)),
        firstResultLatencyMs: Number((firstResultLatencyMs ?? retrievalLatencyMs).toFixed(2)),
        retrievalLatencyMs: Number(retrievalLatencyMs.toFixed(2)),
        contextBuildMs: Number(contextBuildMs.toFixed(2)),
        llmFirstTokenLatencyMs,
        llmTotalLatencyMs: Number(llmTotalLatencyMs.toFixed(2)),
        totalLatencyMs: Number(totalLatencyMs.toFixed(2)),
        retrievalOpsCount,
        modelCallsCount,
        llmPromptTokens,
        llmCompletionTokens,
      },
    };

    // Store deterministic (0-LLM) warm results in LRU cache bounded by maxCacheEntries
    if (!options.bypassCache && modelCallsCount === 0 && mutationVersion >= 0) {
      if (this.warmCache.size >= this.maxCacheEntries) {
        const oldestKey = this.warmCache.keys().next().value;
        if (typeof oldestKey === "string") {
          this.warmCache.delete(oldestKey);
        }
      }
      this.warmCache.set(cacheKey, { mutationVersion, result });
    }

    options.onProgress?.({
      stage: "completed",
      elapsedMs: Math.round(totalLatencyMs),
      result,
    });

    return result;
  }

  private buildCancelledResult(
    plan: InvestigationPlan,
    planningMs: number,
    totalStart: number,
    partial: {
      readonly locations: readonly NavigationSourceReference[];
      readonly traceHops: readonly StructuredTraceHop[];
      readonly unverifiedGaps: readonly string[];
      readonly ambiguousMatches: readonly string[];
      readonly callHierarchy: CallHierarchyResult | null;
      readonly dependencyGraph: DependencyGraphResult | null;
      readonly featureTrace: FeatureTraceResult | null;
      readonly changeImpact: ChangeImpactResult | null;
      readonly retrievalOpsCount: number;
      readonly retrievalLatencyMs: number;
      readonly contextBuildMs?: number;
      readonly contextBundle?: CompactContextBundle;
    } | null
  ): FastInvestigationResult {
    const totalLatencyMs = Math.max(0, nowMs() - totalStart);
    const emptyBundle: CompactContextBundle = partial?.contextBundle ?? {
      tier: plan.complexityTier,
      tokenBudget: plan.tokenBudget,
      totalTokens: 0,
      items: [],
      omittedCount: 0,
      formattedPromptContext: "Investigation cancelled.",
    };
    const cancelledResult: FastInvestigationResult = {
      status: "cancelled",
      query: plan.query,
      plan,
      locations: partial?.locations ?? [],
      traceHops: partial?.traceHops ?? [],
      unverifiedGaps: partial?.unverifiedGaps ?? ["Investigation cancelled before completion."],
      ambiguousMatches: partial?.ambiguousMatches ?? [],
      callHierarchy: partial?.callHierarchy ?? null,
      dependencyGraph: partial?.dependencyGraph ?? null,
      featureTrace: partial?.featureTrace ?? null,
      changeImpact: partial?.changeImpact ?? null,
      contextBundle: emptyBundle,
      explanationText: "Investigation was cancelled.",
      insufficientEvidence: (partial?.locations.length ?? 0) === 0,
      metrics: {
        cacheState: "cold",
        planningMs: Number(planningMs.toFixed(2)),
        firstResultLatencyMs: Number((partial?.retrievalLatencyMs ?? totalLatencyMs).toFixed(2)),
        retrievalLatencyMs: Number((partial?.retrievalLatencyMs ?? 0).toFixed(2)),
        contextBuildMs: Number((partial?.contextBuildMs ?? 0).toFixed(2)),
        llmFirstTokenLatencyMs: null,
        llmTotalLatencyMs: 0,
        totalLatencyMs: Number(totalLatencyMs.toFixed(2)),
        retrievalOpsCount: partial?.retrievalOpsCount ?? 0,
        modelCallsCount: 0,
        llmPromptTokens: 0,
        llmCompletionTokens: 0,
      },
    };
    return cancelledResult;
  }
}
