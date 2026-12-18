import type {
  CallHierarchyEntry,
  CallHierarchyResult,
  ChangeImpactResult,
  DependencyGraphEdge,
  DependencyGraphResult,
  FeatureTraceResult,
  LayerTraceHop,
  LayerTraceNodeSummary,
  NavigationSourceReference,
  SelectedCodeAnalysisResult,
} from "../contracts/messages.js";
import type { Logger } from "../logging/logger.js";
import { normalizeRoutePath } from "../storage/architectureExtractor.js";
import type { HiveIndexRepository, IndexedRepositorySnapshot } from "../storage/hiveIndexRepository.js";
import type {
  StoredArchitectureNodeRecord,
  StoredFileRecord,
} from "../storage/types.js";
import { normalizeFsPath } from "../workspace/fileFilter.js";
import type { WorkspaceRoot } from "../workspace/types.js";

export interface SelectedCodeContextInput {
  readonly rootId?: string;
  readonly rootName?: string;
  readonly relativePath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly selectedText: string;
}

export interface CodebaseAnalyzerOptions {
  readonly getRepository: () => HiveIndexRepository | undefined;
  readonly getRoots: () => readonly WorkspaceRoot[];
  readonly logger: Logger;
}

function certaintyFromStatus(status: string): "confirmed" | "probable" | "ambiguous" {
  if (status === "confirmed") {
    return "confirmed";
  }
  if (status === "ambiguous") {
    return "ambiguous";
  }
  return "probable";
}

export class CodebaseAnalyzer {
  private readonly getRepository: () => HiveIndexRepository | undefined;
  private readonly getRoots: () => readonly WorkspaceRoot[];
  private readonly logger: Logger;

  constructor(options: CodebaseAnalyzerOptions) {
    this.getRepository = options.getRepository;
    this.getRoots = options.getRoots;
    this.logger = options.logger.child("analysis");
  }

  private buildWorkspaceMeta(
    snapshot: IndexedRepositorySnapshot
  ): ReadonlyMap<string, { readonly rootId: string; readonly rootName: string }> {
    const roots = this.getRoots();
    const byPath = new Map<string, WorkspaceRoot>();
    for (const r of roots) {
      const norm = normalizeFsPath(r.rootPath);
      byPath.set(process.platform === "win32" ? norm.toLowerCase() : norm, r);
    }
    const meta = new Map<string, { readonly rootId: string; readonly rootName: string }>();
    for (const ws of snapshot.workspaces) {
      const norm = normalizeFsPath(ws.rootPath);
      const matched = byPath.get(process.platform === "win32" ? norm.toLowerCase() : norm);
      meta.set(ws.id, {
        rootId: matched?.id ?? ws.id,
        rootName: matched?.name ?? ws.name,
      });
    }
    return meta;
  }

  private toSourceRef(
    file: StoredFileRecord,
    wsMeta: ReadonlyMap<string, { readonly rootId: string; readonly rootName: string }>,
    lines: { readonly startLine: number; readonly endLine?: number; readonly symbolName?: string | null; readonly symbolKind?: string | null }
  ): NavigationSourceReference {
    const meta = wsMeta.get(file.workspaceId);
    return {
      ...(meta ? { rootId: meta.rootId, rootName: meta.rootName } : {}),
      relativePath: file.relativePath,
      startLine: Math.max(1, lines.startLine),
      endLine: Math.max(1, lines.endLine ?? lines.startLine),
      ...(lines.symbolName !== undefined ? { symbolName: lines.symbolName } : {}),
      ...(lines.symbolKind !== undefined ? { symbolKind: lines.symbolKind } : {}),
    };
  }

  getCallHierarchy(symbolName: string, relativePath?: string): CallHierarchyResult {
    const trimmed = symbolName.trim();
    const repo = this.getRepository();
    if (!repo || repo.isClosed() || trimmed === "") {
      return {
        targetSymbol: trimmed,
        definitions: [],
        incomingCallers: [],
        outgoingCallees: [],
        incompleteNotes: ["SQLite code index is not available or query is empty."],
      };
    }

    const snap = repo.getIndexSnapshot();
    const wsMeta = this.buildWorkspaceMeta(snap);
    const fileById = snap.fileById;
    const symbolById = snap.symbolById;

    const matchedDefs = (snap.symbolsByNameLower.get(trimmed.toLowerCase()) ?? []).filter((s) => {
      if (relativePath) {
        const f = fileById.get(s.fileId);
        return f?.relativePath === relativePath;
      }
      return true;
    });

    const definitions: CallHierarchyEntry[] = matchedDefs.map((s) => {
      const f = fileById.get(s.fileId)!;
      const meta = wsMeta.get(f.workspaceId);
      return {
        symbolName: s.name,
        symbolKind: s.kind,
        relativePath: f.relativePath,
        ...(meta ? { rootId: meta.rootId, rootName: meta.rootName } : {}),
        startLine: s.startLine,
        endLine: s.endLine,
        certainty: "confirmed",
        relationshipType: "definition",
        evidenceSnippet: s.signature ?? `${s.kind} ${s.name}`,
      };
    });

    const defIds = new Set(matchedDefs.map((d) => d.id));
    const incomingCallers: CallHierarchyEntry[] = [];
    const outgoingCallees: CallHierarchyEntry[] = [];
    const seenIncoming = new Set<string>();
    const seenOutgoing = new Set<string>();
    const incompleteNotes: string[] = [];

    if (matchedDefs.length === 0) {
      incompleteNotes.push(
        `No indexed symbol named "${trimmed}" found; showing name-matched references only.`
      );
    } else if (matchedDefs.length > 1) {
      incompleteNotes.push(
        `Multiple definitions (${matchedDefs.length}) matched "${trimmed}"; aggregated callers/callees across matches.`
      );
    }

    // Incoming callers from indexed relationships maps (O(deg) instead of O(N))
    const candidateIncomingRels = new Set<typeof snap.relationships[number]>();
    for (const defId of defIds) {
      for (const rel of snap.relationshipsByTargetSymbolId.get(defId) ?? []) {
        candidateIncomingRels.add(rel);
      }
    }
    for (const rel of snap.relationshipsByTargetNameLower.get(trimmed.toLowerCase()) ?? []) {
      candidateIncomingRels.add(rel);
    }

    for (const rel of candidateIncomingRels) {
      if (
        rel.relationshipType !== "calls" &&
        rel.relationshipType !== "references" &&
        rel.relationshipType !== "extends" &&
        rel.relationshipType !== "implements"
      ) {
        continue;
      }

      const sourceFile = fileById.get(rel.fileId);
      if (!sourceFile) continue;
      const callerSym = rel.sourceSymbolId ? symbolById.get(rel.sourceSymbolId) : undefined;
      const line = rel.startLine ?? callerSym?.startLine ?? 1;
      const key = `${sourceFile.id}:${callerSym?.id ?? "top"}:${line}:${rel.relationshipType}`;
      if (seenIncoming.has(key)) continue;
      seenIncoming.add(key);

      const meta = wsMeta.get(sourceFile.workspaceId);
      incomingCallers.push({
        symbolName: callerSym?.name ?? sourceFile.relativePath,
        symbolKind: callerSym?.kind ?? "file",
        relativePath: sourceFile.relativePath,
        ...(meta ? { rootId: meta.rootId, rootName: meta.rootName } : {}),
        startLine: line,
        endLine: callerSym?.endLine ?? line,
        certainty: certaintyFromStatus(rel.resolutionStatus),
        relationshipType: rel.relationshipType,
        evidenceSnippet: `${callerSym?.name ?? "<module>"} -> ${rel.targetName}`,
      });
    }

    // Incoming/Outgoing from indexed architecture edges maps
    for (const defId of defIds) {
      for (const edge of snap.archEdgesByTargetSymbolId.get(defId) ?? []) {
        const srcFile = fileById.get(edge.sourceFileId);
        if (!srcFile) continue;
        const callerSym = edge.sourceSymbolId ? symbolById.get(edge.sourceSymbolId) : undefined;
        const key = `${srcFile.id}:${callerSym?.id ?? "arch"}:${edge.evidenceLine}:${edge.edgeKind}`;
        if (!seenIncoming.has(key)) {
          seenIncoming.add(key);
          const meta = wsMeta.get(srcFile.workspaceId);
          incomingCallers.push({
            symbolName: callerSym?.name ?? srcFile.relativePath,
            symbolKind: callerSym?.kind ?? "layer",
            relativePath: srcFile.relativePath,
            ...(meta ? { rootId: meta.rootId, rootName: meta.rootName } : {}),
            startLine: edge.evidenceLine,
            endLine: callerSym?.endLine ?? edge.evidenceLine,
            certainty: edge.certainty,
            relationshipType: edge.edgeKind,
            evidenceSnippet: edge.reason,
          });
        }
      }
      for (const edge of snap.archEdgesBySourceSymbolId.get(defId) ?? []) {
        const tgtFile = edge.targetFileId ? fileById.get(edge.targetFileId) : undefined;
        if (!tgtFile) continue;
        const targetSym = edge.targetSymbolId ? symbolById.get(edge.targetSymbolId) : undefined;
        const key = `out:${tgtFile.id}:${targetSym?.id ?? edge.targetNodeId ?? ""}:${edge.evidenceLine}`;
        if (!seenOutgoing.has(key)) {
          seenOutgoing.add(key);
          const meta = wsMeta.get(tgtFile.workspaceId);
          outgoingCallees.push({
            symbolName: targetSym?.name ?? tgtFile.relativePath,
            symbolKind: targetSym?.kind ?? "layer",
            relativePath: tgtFile.relativePath,
            ...(meta ? { rootId: meta.rootId, rootName: meta.rootName } : {}),
            startLine: targetSym?.startLine ?? 1,
            endLine: targetSym?.endLine ?? 1,
            certainty: edge.certainty,
            relationshipType: edge.edgeKind,
            evidenceSnippet: edge.reason,
          });
        }
      }
    }

    // Outgoing callees from relationships for each matched definition
    for (const def of matchedDefs) {
      for (const rel of snap.relationshipsByFileId.get(def.fileId) ?? []) {
        if (rel.relationshipType === "contains" || rel.relationshipType === "imports") {
          continue;
        }
        const insideDef =
          rel.sourceSymbolId === def.id ||
          (rel.sourceSymbolId === null &&
            rel.startLine !== null &&
            rel.startLine >= def.startLine &&
            rel.startLine <= def.endLine);
        if (!insideDef) continue;

        const targetSym = rel.targetSymbolId ? symbolById.get(rel.targetSymbolId) : undefined;
        const targetFile = rel.targetFileId ? fileById.get(rel.targetFileId) : undefined;
        const key = `rel:${targetFile?.id ?? "unresolved"}:${targetSym?.id ?? rel.targetName}:${rel.startLine ?? 0}`;
        if (seenOutgoing.has(key)) continue;
        seenOutgoing.add(key);

        if (!targetFile) {
          incompleteNotes.push(
            `Unresolved outgoing reference "${rel.targetName}" from ${def.name} at line ${rel.startLine ?? def.startLine}.`
          );
          continue;
        }

        const meta = wsMeta.get(targetFile.workspaceId);
        outgoingCallees.push({
          symbolName: targetSym?.name ?? rel.targetName,
          symbolKind: targetSym?.kind ?? "symbol",
          relativePath: targetFile.relativePath,
          ...(meta ? { rootId: meta.rootId, rootName: meta.rootName } : {}),
          startLine: targetSym?.startLine ?? rel.startLine ?? 1,
          endLine: targetSym?.endLine ?? rel.startLine ?? 1,
          certainty: certaintyFromStatus(rel.resolutionStatus),
          relationshipType: rel.relationshipType,
          evidenceSnippet: `${def.name} -> ${targetSym?.name ?? rel.targetName}`,
        });
      }
    }

    if (
      matchedDefs.length > 0 &&
      incomingCallers.length === 0 &&
      outgoingCallees.length === 0 &&
      incompleteNotes.length === 0
    ) {
      incompleteNotes.push(
        `No static callers or resolved callees found for "${trimmed}" (dynamic dispatch or external entrypoints may exist).`
      );
    }

    if (
      incomingCallers.some((c) => c.certainty !== "confirmed") ||
      outgoingCallees.some((c) => c.certainty !== "confirmed")
    ) {
      incompleteNotes.push(
        "Some edges are marked probable/ambiguous due to dynamic calls, DI interfaces, or multiple candidates."
      );
    }

    return {
      targetSymbol: trimmed,
      definitions: definitions.slice(0, 10),
      incomingCallers: incomingCallers.slice(0, 25),
      outgoingCallees: outgoingCallees.slice(0, 25),
      incompleteNotes: Array.from(new Set(incompleteNotes)).slice(0, 8),
    };
  }

  getDependencyGraph(relativePath: string, maxDepth = 2): DependencyGraphResult {
    const clampedDepth = Math.max(1, Math.min(4, Math.round(maxDepth)));
    const repo = this.getRepository();
    if (!repo || repo.isClosed()) {
      return {
        rootFile: relativePath,
        outboundImports: [],
        inboundDependents: [],
        unresolvedSpecifiers: ["SQLite code index unavailable."],
      };
    }

    const snap = repo.getIndexSnapshot();
    const wsMeta = this.buildWorkspaceMeta(snap);
    const fileById = snap.fileById;
    const rootFile = snap.filesByRelativePath.get(relativePath)?.[0];
    if (!rootFile) {
      return {
        rootFile: relativePath,
        outboundImports: [],
        inboundDependents: [],
        unresolvedSpecifiers: [`File "${relativePath}" is not indexed.`],
      };
    }

    const outboundImports: DependencyGraphEdge[] = [];
    const inboundDependents: DependencyGraphEdge[] = [];
    const unresolvedSpecifiers = new Set<string>();

    // Bounded BFS Outbound
    const outVisited = new Set<string>([rootFile.id]);
    const outQueue: { readonly file: StoredFileRecord; readonly depth: number }[] = [
      { file: rootFile, depth: 1 },
    ];
    while (outQueue.length > 0) {
      const current = outQueue.shift()!;
      const rels = (snap.relationshipsByFileId.get(current.file.id) ?? []).filter(
        (r) => r.relationshipType === "imports"
      );
      for (const rel of rels) {
        const target = rel.targetFileId ? fileById.get(rel.targetFileId) : undefined;
        const meta = target ? wsMeta.get(target.workspaceId) : undefined;
        outboundImports.push({
          sourcePath: current.file.relativePath,
          targetPath: target?.relativePath ?? null,
          ...(meta ? { targetRootId: meta.rootId, targetRootName: meta.rootName } : {}),
          specifier: rel.targetName,
          resolutionStatus: rel.resolutionStatus,
          certainty: rel.resolutionStatus === "confirmed" ? "confirmed" : "probable",
          line: rel.startLine ?? 1,
          depth: current.depth,
        });
        if (!target) {
          unresolvedSpecifiers.add(rel.targetName);
        } else if (current.depth < clampedDepth && !outVisited.has(target.id)) {
          outVisited.add(target.id);
          outQueue.push({ file: target, depth: current.depth + 1 });
        }
      }
    }

    // Bounded BFS Inbound Dependents
    const inVisited = new Set<string>([rootFile.id]);
    const inQueue: { readonly file: StoredFileRecord; readonly depth: number }[] = [
      { file: rootFile, depth: 1 },
    ];
    while (inQueue.length > 0) {
      const current = inQueue.shift()!;
      const importers = snap.importRelationshipsByTargetFileId.get(current.file.id) ?? [];
      for (const rel of importers) {
        const src = fileById.get(rel.fileId);
        if (!src) continue;
        const meta = wsMeta.get(current.file.workspaceId);
        inboundDependents.push({
          sourcePath: src.relativePath,
          targetPath: current.file.relativePath,
          ...(meta ? { targetRootId: meta.rootId, targetRootName: meta.rootName } : {}),
          specifier: rel.targetName,
          resolutionStatus: rel.resolutionStatus,
          certainty: rel.resolutionStatus === "confirmed" ? "confirmed" : "probable",
          line: rel.startLine ?? 1,
          depth: current.depth,
        });
        if (current.depth < clampedDepth && !inVisited.has(src.id)) {
          inVisited.add(src.id);
          inQueue.push({ file: src, depth: current.depth + 1 });
        }
      }
    }

    return {
      rootFile: rootFile.relativePath,
      outboundImports: deduplicateGraphEdges(outboundImports).slice(0, 40),
      inboundDependents: deduplicateGraphEdges(inboundDependents).slice(0, 40),
      unresolvedSpecifiers: Array.from(unresolvedSpecifiers).slice(0, 20),
    };
  }

  traceFeature(query: string): FeatureTraceResult {
    const trimmed = query.trim();
    const repo = this.getRepository();
    if (!repo || repo.isClosed() || trimmed === "") {
      return {
        query: trimmed,
        entryNodes: [],
        hops: [],
        warnings: ["SQLite code index unavailable or query is empty."],
      };
    }

    const snap = repo.getIndexSnapshot();
    const wsMeta = this.buildWorkspaceMeta(snap);
    const fileById = snap.fileById;
    const allNodes = snap.architectureNodes;
    const nodeById = snap.archNodeById;
    const symbolById = snap.symbolById;

    const terms = trimmed
      .toLowerCase()
      .split(/[\s->/]+/)
      .filter((t) => t.length >= 2);
    const normalizedRouteQuery = trimmed.startsWith("/") ? normalizeRoutePath(trimmed) : null;

    const scoredNodes = allNodes
      .map((node) => {
        const file = fileById.get(node.fileId);
        const symName = node.symbolId ? (symbolById.get(node.symbolId)?.name ?? "") : "";
        const hay = `${node.name} ${symName} ${node.routePath ?? ""} ${node.tableOrEntity ?? ""} ${file?.relativePath ?? ""} ${node.evidenceSnippet}`.toLowerCase();
        let score = 0;
        if (normalizedRouteQuery && node.routePath === normalizedRouteQuery) {
          score += 5;
        }
        for (const t of terms) {
          if (hay.includes(t)) {
            score += node.name.toLowerCase().includes(t) || symName.toLowerCase().includes(t) ? 2 : 1;
          }
        }
        return { node, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.node.startLine - b.node.startLine);

    const seeds = scoredNodes.slice(0, 6).map((s) => s.node);
    const entryNodes: LayerTraceNodeSummary[] = seeds
      .map((n): LayerTraceNodeSummary | null => {
        const f = fileById.get(n.fileId);
        if (!f) return null;
        return {
          layer: n.layer,
          framework: n.framework,
          name: n.name,
          sourceRef: this.toSourceRef(f, wsMeta, {
            startLine: n.startLine,
            endLine: n.endLine,
            symbolName: n.symbolId ? (symbolById.get(n.symbolId)?.name ?? null) : null,
          }),
          evidenceSnippet: n.evidenceSnippet,
        };
      })
      .filter((x): x is LayerTraceNodeSummary => x !== null);

    // Traverse architecture_edges cleanly in forward direction (up to depth 6), plus 1 upstream hop if seed is backend
    const hops: LayerTraceHop[] = [];
    const seenEdgeIds = new Set<string>();
    const visitedNodeIds = new Set<string>(seeds.map((s) => s.id));
    const queue: { readonly node: StoredArchitectureNodeRecord; readonly depth: number }[] =
      seeds.map((s) => ({ node: s, depth: 0 }));

    // Also include 1-hop upstream callers into seeds so mid-layer queries show frontend/controller entrypoint
    for (const seed of seeds) {
      const upstreamSet = new Set([
        ...(snap.archEdgesByTargetNodeId.get(seed.id) ?? []),
        ...(snap.archEdgesByTargetFileId.get(seed.fileId) ?? []),
      ]);
      for (const edge of upstreamSet) {
        if (seenEdgeIds.has(edge.id)) continue;
        const srcFile = fileById.get(edge.sourceFileId);
        const tgtFile = edge.targetFileId ? fileById.get(edge.targetFileId) : undefined;
        if (!srcFile) continue;
        seenEdgeIds.add(edge.id);
        const srcNode = edge.sourceNodeId ? nodeById.get(edge.sourceNodeId) : undefined;
        const tgtNode = edge.targetNodeId ? nodeById.get(edge.targetNodeId) : undefined;
        hops.push({
          stepIndex: hops.length + 1,
          fromLayer: srcNode?.layer ?? "caller",
          toLayer: tgtNode?.layer ?? seed.layer,
          edgeKind: edge.edgeKind,
          certainty: edge.certainty,
          confidence: edge.confidence,
          reason: edge.reason,
          sourceRef: this.toSourceRef(srcFile, wsMeta, {
            startLine: edge.evidenceLine,
            endLine: edge.evidenceLine,
          }),
          targetRef: tgtFile
            ? this.toSourceRef(tgtFile, wsMeta, {
                startLine: tgtNode?.startLine ?? 1,
                endLine: tgtNode?.endLine ?? 1,
              })
            : null,
          evidenceSnippet: edge.evidenceSnippet,
        });
      }
    }

    while (queue.length > 0 && hops.length < 30) {
      const { node, depth } = queue.shift()!;
      if (depth >= 6) continue;
      const outboundSet = new Set([
        ...(snap.archEdgesBySourceNodeId.get(node.id) ?? []),
        ...(node.symbolId !== null ? (snap.archEdgesBySourceSymbolId.get(node.symbolId) ?? []) : []),
      ]);
      const outbound = Array.from(outboundSet).filter(
        (e) =>
          e.sourceNodeId === node.id ||
          (e.sourceFileId === node.fileId &&
            node.symbolId !== null &&
            e.sourceSymbolId === node.symbolId)
      );
      for (const edge of outbound) {
        if (seenEdgeIds.has(edge.id)) continue;
        seenEdgeIds.add(edge.id);
        const srcFile = fileById.get(edge.sourceFileId);
        const tgtFile = edge.targetFileId ? fileById.get(edge.targetFileId) : undefined;
        const tgtNode = edge.targetNodeId ? nodeById.get(edge.targetNodeId) : undefined;
        if (!srcFile) continue;

        hops.push({
          stepIndex: hops.length + 1,
          fromLayer: node.layer,
          toLayer: tgtNode?.layer ?? edge.edgeKind,
          edgeKind: edge.edgeKind,
          certainty: edge.certainty,
          confidence: edge.confidence,
          reason: edge.reason,
          sourceRef: this.toSourceRef(srcFile, wsMeta, {
            startLine: edge.evidenceLine,
            endLine: edge.evidenceLine,
          }),
          targetRef: tgtFile
            ? this.toSourceRef(tgtFile, wsMeta, {
                startLine: tgtNode?.startLine ?? 1,
                endLine: tgtNode?.endLine ?? 1,
              })
            : null,
          evidenceSnippet: edge.evidenceSnippet,
        });

        if (tgtNode && !visitedNodeIds.has(tgtNode.id)) {
          visitedNodeIds.add(tgtNode.id);
          queue.push({ node: tgtNode, depth: depth + 1 });
        } else if (edge.targetFileId) {
          for (const peerNode of snap.archNodesByFileId.get(edge.targetFileId) ?? []) {
            if (!visitedNodeIds.has(peerNode.id)) {
              visitedNodeIds.add(peerNode.id);
              queue.push({ node: peerNode, depth: depth + 1 });
            }
          }
        }
      }
    }

    const warnings: string[] = [];
    if (entryNodes.length === 0) {
      warnings.push(`No indexed architectural components matched "${trimmed}".`);
    } else if (hops.length === 0) {
      warnings.push("Matched entry component(s), but no cross-layer edges resolved downstream/upstream.");
    } else if (hops.some((h) => h.certainty === "probable")) {
      warnings.push("Includes probable links where method/path/symbol binding could not be uniquely verified.");
    }

    this.logger.debug("Traced feature across architecture layers", {
      query: trimmed,
      entries: entryNodes.length,
      hops: hops.length,
    });

    return { query: trimmed, entryNodes, hops, warnings };
  }

  analyzeChangeImpact(symbolName: string, relativePath?: string): ChangeImpactResult {
    const trimmed = symbolName.trim();
    const repo = this.getRepository();
    if (!repo || repo.isClosed() || trimmed === "") {
      return {
        targetSymbol: trimmed,
        targetFiles: [],
        directCallers: [],
        dependentModules: [],
        relevantTests: [],
        affectedFeatures: [],
        completenessStatus: "partial_due_to_unresolved_refs",
        completenessNotes: ["SQLite code index unavailable or symbol is empty."],
      };
    }

    const snap = repo.getIndexSnapshot();
    const wsMeta = this.buildWorkspaceMeta(snap);
    const fileById = snap.fileById;
    const hierarchy = this.getCallHierarchy(trimmed, relativePath);
    const targetFiles = Array.from(
      new Set([
        ...(relativePath ? [relativePath] : []),
        ...hierarchy.definitions.map((d) => d.relativePath),
      ])
    );

    const dependentModules: DependencyGraphEdge[] = [];
    for (const fileRel of targetFiles) {
      const graph = this.getDependencyGraph(fileRel, 3);
      dependentModules.push(...graph.inboundDependents);
    }

    const targetFileIds = new Set<string>();
    for (const tfRel of targetFiles) {
      for (const f of snap.filesByRelativePath.get(tfRel) ?? []) {
        targetFileIds.add(f.id);
      }
    }
    const archNodes = snap.architectureNodes;

    // Discover tests covering targetFiles or naming targetSymbol
    const relevantTests: ChangeImpactResult["relevantTests"][number][] = [];
    const seenTestFiles = new Set<string>();

    for (const tfId of targetFileIds) {
      for (const edge of snap.archEdgesByTargetFileId.get(tfId) ?? []) {
        if (edge.edgeKind !== "tests_symbol") continue;
        const testFile = fileById.get(edge.sourceFileId);
        if (testFile && !seenTestFiles.has(testFile.relativePath)) {
          seenTestFiles.add(testFile.relativePath);
          relevantTests.push({
            testFile: testFile.relativePath,
            reason: edge.reason,
            certainty: edge.certainty,
            sourceRef: this.toSourceRef(testFile, wsMeta, { startLine: edge.evidenceLine }),
          });
        }
      }
    }

    // Also include test files importing/referencing the target symbol name if not yet caught
    for (const ref of snap.referencesByTargetNameLower.get(trimmed.toLowerCase()) ?? []) {
      const f = fileById.get(ref.fileId);
      if (!f) continue;
      const isTest = /(?:test|spec)\./i.test(f.relativePath) || /\/tests?\//i.test(f.relativePath);
      if (isTest && !seenTestFiles.has(f.relativePath)) {
        seenTestFiles.add(f.relativePath);
        relevantTests.push({
          testFile: f.relativePath,
          reason: `References ${trimmed} at line ${ref.startLine}`,
          certainty: "probable",
          sourceRef: this.toSourceRef(f, wsMeta, { startLine: ref.startLine }),
        });
      }
    }

    // Affected architectural nodes connected upstream or within targetFiles
    const affectedFeatures: ChangeImpactResult["affectedFeatures"][number][] = [];
    const seenFeatures = new Set<string>();
    const dependentPaths = new Set([
      ...targetFiles,
      ...dependentModules.map((d) => d.sourcePath),
      ...hierarchy.incomingCallers.map((c) => c.relativePath),
    ]);

    for (const node of archNodes) {
      if (node.layer === "test_suite") continue;
      const f = fileById.get(node.fileId);
      if (!f || !dependentPaths.has(f.relativePath)) continue;
      const key = `${f.id}:${node.layer}:${node.name}`;
      if (seenFeatures.has(key)) continue;
      seenFeatures.add(key);
      affectedFeatures.push({
        layer: node.layer,
        name: node.name,
        reason: targetFiles.includes(f.relativePath)
          ? `Defined in changed module ${f.relativePath}`
          : `Depends on ${trimmed} via ${f.relativePath}`,
        certainty: targetFiles.includes(f.relativePath) ? "confirmed" : "probable",
        sourceRef: this.toSourceRef(f, wsMeta, {
          startLine: node.startLine,
          endLine: node.endLine,
        }),
      });
    }

    // Check incomplete workspace resolution (unresolved/ambiguous refs or dynamic dispatch)
    const unresolvedCount = snap.unresolvedRelationshipCount;
    const completenessNotes = [...hierarchy.incompleteNotes];
    if (unresolvedCount > 0) {
      completenessNotes.push(
        `Workspace index contains ${unresolvedCount} unresolved/ambiguous syntax references (dynamic dispatch, external libs, or unannotated callbacks may hide additional callers).`
      );
    }
    if (relevantTests.length === 0) {
      completenessNotes.push("No direct static test imports/references matched this symbol.");
    }
    const completenessStatus: ChangeImpactResult["completenessStatus"] =
      completenessNotes.length > 0 ? "partial_due_to_unresolved_refs" : "complete";

    return {
      targetSymbol: trimmed,
      targetFiles,
      directCallers: hierarchy.incomingCallers,
      dependentModules: deduplicateGraphEdges(dependentModules).slice(0, 30),
      relevantTests,
      affectedFeatures: affectedFeatures.slice(0, 20),
      completenessStatus,
      completenessNotes,
    };
  }

  analyzeSelectedCode(selection: SelectedCodeContextInput | null): SelectedCodeAnalysisResult {
    const repo = this.getRepository();
    if (!selection || !repo || repo.isClosed()) {
      return {
        relativePath: selection?.relativePath ?? null,
        startLine: selection?.startLine ?? null,
        endLine: selection?.endLine ?? null,
        enclosingSymbols: [],
        callers: [],
        callees: [],
        architecturalRoles: [],
        relevantTests: [],
        notes: [
          selection
            ? "SQLite index unavailable; only raw editor text is visible."
            : "No active editor selection found.",
        ],
      };
    }

    const snap = repo.getIndexSnapshot();
    const wsMeta = this.buildWorkspaceMeta(snap);
    const targetFile = snap.filesByRelativePath.get(selection.relativePath)?.[0];
    if (!targetFile) {
      return {
        relativePath: selection.relativePath,
        startLine: selection.startLine,
        endLine: selection.endLine,
        enclosingSymbols: [],
        callers: [],
        callees: [],
        architecturalRoles: [],
        relevantTests: [],
        notes: [`"${selection.relativePath}" is not indexed yet.`],
      };
    }

    const fileSymbols = (snap.symbolsByFileId.get(targetFile.id) ?? []).filter(
      (s) => s.kind !== "import" && s.kind !== "export"
    );
    const overlapping = fileSymbols.filter(
      (s) => s.startLine <= selection.endLine && selection.startLine <= s.endLine
    );

    const meta = wsMeta.get(targetFile.workspaceId);
    const enclosingSymbols: CallHierarchyEntry[] = overlapping.map((s) => ({
      symbolName: s.name,
      symbolKind: s.kind,
      relativePath: targetFile.relativePath,
      ...(meta ? { rootId: meta.rootId, rootName: meta.rootName } : {}),
      startLine: s.startLine,
      endLine: s.endLine,
      certainty: "confirmed",
      relationshipType: "selected_enclosing",
      evidenceSnippet: s.signature ?? `${s.kind} ${s.name}`,
    }));

    const callers: CallHierarchyEntry[] = [];
    const callees: CallHierarchyEntry[] = [];
    const relevantTestsMap = new Map<
      string,
      SelectedCodeAnalysisResult["relevantTests"][number]
    >();
    const notes: string[] = [];

    const primarySym =
      overlapping.sort((a, b) => a.endLine - a.startLine - (b.endLine - b.startLine))[0] ?? null;
    if (primarySym) {
      const impact = this.analyzeChangeImpact(primarySym.name, targetFile.relativePath);
      callers.push(...impact.directCallers);
      const hierarchy = this.getCallHierarchy(primarySym.name, targetFile.relativePath);
      callees.push(...hierarchy.outgoingCallees);
      for (const t of impact.relevantTests) {
        relevantTestsMap.set(t.testFile, t);
      }
      notes.push(...impact.completenessNotes);
    } else {
      notes.push("Selection lies outside top-level functions/classes (module-level statements).");
    }

    const fileArchNodes = (snap.archNodesByFileId.get(targetFile.id) ?? []).filter(
      (n) => n.startLine <= selection.endLine && selection.startLine <= n.endLine
    );

    const architecturalRoles: LayerTraceNodeSummary[] = fileArchNodes.map((n) => ({
      layer: n.layer,
      framework: n.framework,
      name: n.name,
      sourceRef: this.toSourceRef(targetFile, wsMeta, {
        startLine: n.startLine,
        endLine: n.endLine,
      }),
      evidenceSnippet: n.evidenceSnippet,
    }));

    return {
      relativePath: targetFile.relativePath,
      startLine: selection.startLine,
      endLine: selection.endLine,
      enclosingSymbols,
      callers: callers.slice(0, 15),
      callees: callees.slice(0, 15),
      architecturalRoles,
      relevantTests: Array.from(relevantTestsMap.values()),
      notes: Array.from(new Set(notes)),
    };
  }
}

function deduplicateGraphEdges(
  edges: readonly DependencyGraphEdge[]
): readonly DependencyGraphEdge[] {
  const seen = new Set<string>();
  const out: DependencyGraphEdge[] = [];
  for (const e of edges) {
    const key = `${e.sourcePath}->${e.targetPath ?? e.specifier}:${e.line}:${e.depth}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(e);
  }
  return out;
}
