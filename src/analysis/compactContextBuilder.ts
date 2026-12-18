import * as fs from "node:fs/promises";
import path from "node:path";
import type { NavigationSourceReference } from "../contracts/messages.js";
import { estimateTokens } from "../retrieval/contextAssembler.js";
import type { TokenEstimator } from "../retrieval/types.js";
import type { IndexedRepositorySnapshot } from "../storage/hiveIndexRepository.js";
import type { WorkspaceRoot } from "../workspace/types.js";
import type { ContextBudgetTier } from "./investigationPlanner.js";
import { resolveTokenBudget } from "./investigationPlanner.js";

export type CertaintyTier = "directly_established" | "strongly_inferred" | "unverified";

export interface CompactContextItem {
  readonly relativePath: string;
  readonly symbolName: string | null;
  readonly symbolType: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly relationshipType: string;
  readonly certaintyStatus: CertaintyTier;
  readonly sourceVersionOrHash: string | null;
  readonly estimatedTokens: number;
  readonly snippet: string;
  readonly rootId?: string;
  readonly rootName?: string;
}

export interface CompactContextCandidateInput {
  readonly sourceRef: NavigationSourceReference;
  readonly symbolName?: string | null;
  readonly symbolType?: string;
  readonly relationshipType: string;
  readonly certaintyStatus: CertaintyTier;
  readonly priorityScore: number;
  readonly fallbackSnippet?: string;
}

export interface CompactContextBundle {
  readonly tier: ContextBudgetTier;
  readonly tokenBudget: number;
  readonly totalTokens: number;
  readonly items: readonly CompactContextItem[];
  readonly omittedCount: number;
  readonly formattedPromptContext: string;
}

export interface BuildCompactContextOptions {
  readonly tier: ContextBudgetTier;
  readonly tokenBudgetOverride?: number;
  readonly maxItems?: number;
  readonly maxLinesPerItem?: number;
  readonly linePadding?: number;
  readonly tokenEstimator?: TokenEstimator;
  readonly signal?: AbortSignal;
}

async function readBoundedLineSlice(
  rootPath: string,
  relativePath: string,
  startLine: number,
  endLine: number,
  padding: number,
  maxLines: number
): Promise<{ readonly snippet: string; readonly sliceStart: number; readonly sliceEnd: number } | null> {
  const joined = path.resolve(rootPath, relativePath);
  const normRoot = path.resolve(rootPath);
  if (!joined.startsWith(normRoot + path.sep) && joined !== normRoot) {
    return null;
  }
  try {
    const content = await fs.readFile(joined, "utf8");
    const lines = content.split(/\r?\n/);
    if (lines.length === 0) {
      return null;
    }
    const clampedStart = Math.max(1, Math.min(lines.length, startLine - padding));
    const desiredEnd = Math.max(clampedStart, endLine + padding);
    const clampedEnd = Math.min(lines.length, desiredEnd, clampedStart + maxLines - 1);
    const slice = lines.slice(clampedStart - 1, clampedEnd).join("\n");
    return {
      snippet: slice,
      sliceStart: clampedStart,
      sliceEnd: clampedEnd,
    };
  } catch {
    return null;
  }
}

export async function buildCompactContextBundle(options: {
  readonly query: string;
  readonly candidates: readonly CompactContextCandidateInput[];
  readonly snapshot: IndexedRepositorySnapshot;
  readonly roots: readonly WorkspaceRoot[];
  readonly buildOptions: BuildCompactContextOptions;
}): Promise<CompactContextBundle> {
  const { query, candidates, snapshot, roots, buildOptions } = options;
  const estimator = buildOptions.tokenEstimator ?? estimateTokens;
  const tokenBudget = resolveTokenBudget(buildOptions.tier, buildOptions.tokenBudgetOverride);
  const maxItems = Math.max(1, buildOptions.maxItems ?? 18);
  const maxLinesPerItem = Math.max(8, buildOptions.maxLinesPerItem ?? 28);
  const padding = Math.max(0, buildOptions.linePadding ?? 2);

  const rootById = new Map<string, WorkspaceRoot>();
  const rootByName = new Map<string, WorkspaceRoot>();
  for (const r of roots) {
    rootById.set(r.id, r);
    rootByName.set(r.name, r);
  }

  // Deduplicate keeping highest priority entry per file+range+symbol
  const sorted = [...candidates].sort((a, b) => b.priorityScore - a.priorityScore);
  const deduped: CompactContextCandidateInput[] = [];
  const seenKeys = new Set<string>();
  for (const c of sorted) {
    const key = `${c.sourceRef.rootId ?? ""}:${c.sourceRef.relativePath}:${c.sourceRef.startLine}:${c.sourceRef.endLine}:${c.symbolName ?? c.sourceRef.symbolName ?? ""}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    deduped.push(c);
  }

  const items: CompactContextItem[] = [];
  let runningTokens = 0;
  let omittedCount = 0;

  for (const cand of deduped) {
    if (buildOptions.signal?.aborted) {
      break;
    }
    if (items.length >= maxItems) {
      omittedCount += 1;
      continue;
    }

    const fileRecord = snapshot.filesByRelativePath.get(cand.sourceRef.relativePath)?.[0];
    const sourceVersionOrHash = fileRecord?.contentHash ?? null;
    const root =
      (cand.sourceRef.rootId ? rootById.get(cand.sourceRef.rootId) : undefined) ??
      (cand.sourceRef.rootName ? rootByName.get(cand.sourceRef.rootName) : undefined) ??
      roots[0];

    let snippet = (cand.fallbackSnippet ?? "").trim();
    let sliceStart = Math.max(1, cand.sourceRef.startLine);
    let sliceEnd = Math.max(sliceStart, cand.sourceRef.endLine ?? sliceStart);

    if (root && fileRecord) {
      const sliced = await readBoundedLineSlice(
        root.rootPath,
        cand.sourceRef.relativePath,
        sliceStart,
        sliceEnd,
        padding,
        maxLinesPerItem
      );
      if (sliced && sliced.snippet.trim().length > 0) {
        snippet = sliced.snippet;
        sliceStart = sliced.sliceStart;
        sliceEnd = sliced.sliceEnd;
      }
    }

    if (snippet.length === 0) {
      snippet = `${cand.relationshipType}: ${cand.sourceRef.relativePath}:L${sliceStart}`;
    }

    const symName = cand.symbolName ?? cand.sourceRef.symbolName ?? null;
    const symType = cand.symbolType ?? cand.sourceRef.symbolKind ?? "range";
    const metaLine = `[${cand.sourceRef.relativePath}:L${sliceStart}-${sliceEnd}] symbol=${symName ?? "-"} (${symType}) rel=${cand.relationshipType} certainty=${cand.certaintyStatus} hash=${sourceVersionOrHash ? sourceVersionOrHash.slice(0, 12) : "none"}`;
    const serialized = `${metaLine}\n${snippet}`;
    const itemTokens = estimator(serialized);

    if (runningTokens + itemTokens > tokenBudget) {
      // Try fitting just metadata + first 8 lines if high-priority and budget remains
      const remaining = tokenBudget - runningTokens;
      if (remaining >= 60) {
        const shortSnippet = snippet.split(/\r?\n/).slice(0, 8).join("\n");
        const compactSerialized = `${metaLine}\n${shortSnippet}`;
        const compactTokens = estimator(compactSerialized);
        if (runningTokens + compactTokens <= tokenBudget) {
          items.push({
            relativePath: cand.sourceRef.relativePath,
            symbolName: symName,
            symbolType: symType,
            startLine: sliceStart,
            endLine: sliceEnd,
            relationshipType: cand.relationshipType,
            certaintyStatus: cand.certaintyStatus,
            sourceVersionOrHash,
            estimatedTokens: compactTokens,
            snippet: shortSnippet,
            ...(cand.sourceRef.rootId ? { rootId: cand.sourceRef.rootId } : {}),
            ...(cand.sourceRef.rootName ? { rootName: cand.sourceRef.rootName } : {}),
          });
          runningTokens += compactTokens;
          continue;
        }
      }
      omittedCount += 1;
      continue;
    }

    items.push({
      relativePath: cand.sourceRef.relativePath,
      symbolName: symName,
      symbolType: symType,
      startLine: sliceStart,
      endLine: sliceEnd,
      relationshipType: cand.relationshipType,
      certaintyStatus: cand.certaintyStatus,
      sourceVersionOrHash,
      estimatedTokens: itemTokens,
      snippet,
      ...(cand.sourceRef.rootId ? { rootId: cand.sourceRef.rootId } : {}),
      ...(cand.sourceRef.rootName ? { rootName: cand.sourceRef.rootName } : {}),
    });
    runningTokens += itemTokens;
  }

  const formattedPromptContext =
    items.length === 0
      ? `Query: ${query}\nEvidence Status: INSUFFICIENT_EVIDENCE (0 indexed matches or trace hops).`
      : [
          `Query: ${query}`,
          `Budget: ${runningTokens}/${tokenBudget} est. tokens (${buildOptions.tier}) | Items: ${items.length}`,
          "",
          ...items.map((item, idx) =>
            [
              `### [${idx + 1}] ${item.relativePath}:L${item.startLine}-L${item.endLine}`,
              `Symbol: ${item.symbolName ?? "-"} (${item.symbolType}) | Relation: ${item.relationshipType} | Status: ${item.certaintyStatus} | Hash: ${item.sourceVersionOrHash ? item.sourceVersionOrHash.slice(0, 12) : "none"}`,
              "```",
              item.snippet,
              "```",
            ].join("\n")
          ),
        ].join("\n");

  return {
    tier: buildOptions.tier,
    tokenBudget,
    totalTokens: runningTokens,
    items,
    omittedCount,
    formattedPromptContext,
  };
}
