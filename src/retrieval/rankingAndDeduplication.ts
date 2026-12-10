import {
  compareStringsDeterministic,
  getTokenConceptExpansions,
  splitIdentifierParts,
  stemQueryToken,
} from "./queryNormalizer.js";
import type { NormalizedQuery, QueryIntent, RetrievalCandidate, RetrievalMethod } from "./types.js";
import { normalizeFsPath } from "../workspace/fileFilter.js";

const DEPENDENCY_SYNTAX_STOP: ReadonlySet<string> = new Set([
  "calls",
  "called",
  "caller",
  "callers",
  "imports",
  "imported",
  "exports",
  "exported",
  "extends",
  "implements",
  "inherits",
  "references",
  "depend",
  "depends",
  "dependency",
  "dependencies",
]);

const INTENT_METHOD_WEIGHTS: Readonly<Record<QueryIntent, Readonly<Record<RetrievalMethod, number>>>> = {
  symbol: {
    symbol_index: 1.25,
    fts5: 1.05,
    file_path: 0.9,
    relationship: 0.95,
    ripgrep: 0.85,
  },
  class_function: {
    symbol_index: 1.3,
    fts5: 1.1,
    file_path: 0.85,
    relationship: 0.65,
    ripgrep: 0.8,
  },
  file_path: {
    file_path: 1.35,
    symbol_index: 0.95,
    fts5: 0.85,
    relationship: 0.8,
    ripgrep: 0.85,
  },
  dependency: {
    relationship: 1.3,
    symbol_index: 1.0,
    fts5: 0.9,
    file_path: 0.85,
    ripgrep: 0.85,
  },
  text: {
    ripgrep: 1.2,
    fts5: 1.05,
    symbol_index: 0.95,
    file_path: 0.85,
    relationship: 0.65,
  },
  hybrid: {
    symbol_index: 1.2,
    fts5: 1.15,
    ripgrep: 1.05,
    relationship: 0.78,
    file_path: 1.05,
  },
};

function rangesOverlapOrAdjacent(
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number,
  tolerance = 0
): boolean {
  return aStart <= bEnd + tolerance && bStart <= aEnd + tolerance;
}

function computeTokenCoverage(
  candidate: RetrievalCandidate,
  query: NormalizedQuery
): { readonly matched: number; readonly total: number; readonly ratio: number; readonly boost: number } {
  const effectiveTokens =
    query.intent === "dependency"
      ? query.tokens.filter((t) => !DEPENDENCY_SYNTAX_STOP.has(t))
      : query.tokens;
  const tokensToCheck = effectiveTokens.length > 0 ? effectiveTokens : query.tokens;

  if (tokensToCheck.length === 0) {
    return { matched: 0, total: 0, ratio: 0, boost: 0 };
  }
  const relText = candidate.relationshipContext?.join(" ") ?? "";
  const bodyTerms = candidate.bodyMatchedTerms?.join(" ") ?? "";
  const rawHaystack = `${candidate.relativePath} ${candidate.symbolName ?? ""} ${candidate.signature ?? ""} ${relText} ${bodyTerms}`;
  const lowerHaystack = rawHaystack.toLowerCase();
  const splitParts = splitIdentifierParts(rawHaystack);
  const splitTerms = new Set(splitParts);
  const splitStems = new Set(splitParts.map(stemQueryToken));

  const conceptMap =
    (query.intent === "hybrid" || query.intent === "text") && tokensToCheck.length >= 3
      ? getTokenConceptExpansions(tokensToCheck)
      : new Map<string, readonly string[]>();

  let matched = 0;
  for (const token of tokensToCheck) {
    const stem = stemQueryToken(token);
    if (
      lowerHaystack.includes(token) ||
      splitTerms.has(token) ||
      (stem.length >= 4 && (lowerHaystack.includes(stem) || splitStems.has(stem)))
    ) {
      matched += 1;
    } else {
      const tokenHints = conceptMap.get(token);
      if (
        tokenHints !== undefined &&
        tokenHints.some(
          (h) => lowerHaystack.includes(h) || splitTerms.has(h) || splitStems.has(stemQueryToken(h))
        )
      ) {
        matched += 0.8;
      }
    }
  }
  const ratio = Math.min(1, matched / tokensToCheck.length);
  return { matched, total: tokensToCheck.length, ratio, boost: ratio * 0.2 };
}

function compareCandidatesDeterministic(a: RetrievalCandidate, b: RetrievalCandidate): number {
  const scoreDiff = b.score - a.score;
  if (Math.abs(scoreDiff) > 1e-6) {
    return scoreDiff;
  }
  const pathCmp = compareStringsDeterministic(a.relativePath, b.relativePath);
  if (pathCmp !== 0) {
    return pathCmp;
  }
  const rootCmp = compareStringsDeterministic(a.rootId ?? a.rootName, b.rootId ?? b.rootName);
  if (rootCmp !== 0) {
    return rootCmp;
  }
  if (a.startLine !== b.startLine) {
    return a.startLine - b.startLine;
  }
  if (a.endLine !== b.endLine) {
    return a.endLine - b.endLine;
  }
  const methodCmp = compareStringsDeterministic(a.method, b.method);
  if (methodCmp !== 0) {
    return methodCmp;
  }
  const symCmp = compareStringsDeterministic(a.symbolId ?? "", b.symbolId ?? "");
  if (symCmp !== 0) {
    return symCmp;
  }
  return compareStringsDeterministic(a.id, b.id);
}

function isTestFilePath(relativePath: string): boolean {
  return /(^|\/)(test|tests|__tests__)(\/|$)|\.(test|spec)\./i.test(relativePath);
}

function isDocOrGeneratedPath(relativePath: string): boolean {
  return /(^|\/)(docs?|generated|__generated__)(\/|$)|\.(md|markdown|txt)$/i.test(relativePath);
}

export interface DeduplicationResult {
  readonly ranked: readonly RetrievalCandidate[];
  readonly totalBeforeDeduplication: number;
  readonly deduplicatedCount: number;
}

/**
 * Scores, fuses, deduplicates overlapping file/range candidates,
 * and orders results deterministically.
 */
export function rankAndDeduplicateCandidates(
  rawCandidates: readonly RetrievalCandidate[],
  query: NormalizedQuery
): DeduplicationResult {
  if (rawCandidates.length === 0) {
    return {
      ranked: [],
      totalBeforeDeduplication: 0,
      deduplicatedCount: 0,
    };
  }

  const weights = INTENT_METHOD_WEIGHTS[query.intent];
  const queryMentionsTest = query.tokens.includes("test") || query.tokens.includes("tests");
  const queryMentionsDoc =
    query.tokens.includes("doc") ||
    query.tokens.includes("docs") ||
    query.tokens.includes("readme") ||
    query.tokens.includes("markdown");
  const explicitCodeIdentifiers = query.identifierTokens.filter((tok) => {
    const isMixedOrDelimited = /[A-Z_]/.test(tok) || tok.includes(".");
    return isMixedOrDelimited || query.intent === "symbol" || query.intent === "class_function";
  });
  const exactTargets = new Set(
    explicitCodeIdentifiers.flatMap((tok) => {
      const parts = tok.split(".");
      const leaf = parts[parts.length - 1] ?? tok;
      return [tok.toLowerCase(), leaf.toLowerCase()];
    })
  );
  const rawExactTargets = new Set(
    explicitCodeIdentifiers.flatMap((tok) => {
      const parts = tok.split(".");
      const leaf = parts[parts.length - 1] ?? tok;
      return [tok, leaf];
    })
  );

  const rescored: RetrievalCandidate[] = rawCandidates.map((cand) => {
    const weight = weights[cand.method];
    let score = cand.score * weight;
    const reasons = [...cand.rankingReasons, `Intent weight x${weight.toFixed(2)} (${query.intent}/${cand.method})`];

    const coverage = computeTokenCoverage(cand, query);

    if (cand.symbolName !== null) {
      const dampenSingleEntityOnLongNl =
        query.intent === "hybrid" && query.tokens.length >= 5 && coverage.ratio < 0.45;
      if (rawExactTargets.has(cand.symbolName)) {
        const bonus = dampenSingleEntityOnLongNl ? 0.04 : 0.16;
        score += bonus;
        reasons.push(`Case-exact identifier "${cand.symbolName}" +${bonus.toFixed(2)}`);
      } else if (exactTargets.has(cand.symbolName.toLowerCase())) {
        const bonus = dampenSingleEntityOnLongNl ? 0.02 : 0.1;
        score += bonus;
        reasons.push(`Case-insensitive identifier "${cand.symbolName}" +${bonus.toFixed(2)}`);
      }
    }

    if (coverage.boost > 0) {
      score += coverage.boost;
      reasons.push(`Token coverage ${coverage.matched}/${coverage.total} +${coverage.boost.toFixed(2)}`);
    }

    const isStrictFilePathMatch = cand.method === "file_path" && query.intent === "file_path";
    const isConfirmedRelationship =
      cand.method === "relationship" &&
      (cand.relationshipContext?.some((c) => c.includes("[confirmed]")) ?? false);

    if (
      coverage.total >= 3 &&
      (coverage.ratio < 0.3 || (coverage.ratio < 0.35 && coverage.matched <= 1)) &&
      !isStrictFilePathMatch &&
      !(query.intent === "dependency" && isConfirmedRelationship && coverage.matched >= 1)
    ) {
      const factor = coverage.ratio < 0.28 || coverage.matched <= 1 ? 0.24 : 0.32;
      score *= factor;
      reasons.push(`Low coverage (${coverage.matched}/${coverage.total}) x${factor.toFixed(2)}`);
    } else if (coverage.total >= 3 && coverage.ratio < 0.35 && !isStrictFilePathMatch) {
      score *= 0.65;
      reasons.push(`Partial coverage (${coverage.matched}/${coverage.total}) x0.65`);
    } else if (
      query.intent === "symbol" &&
      query.identifierTokens.length === 1 &&
      query.tokens.length >= 4 &&
      coverage.ratio < 0.6 &&
      !isStrictFilePathMatch
    ) {
      const targetId = query.identifierTokens[0]?.toLowerCase() ?? "";
      const haystackLower = `${cand.relativePath} ${cand.symbolName ?? ""} ${cand.signature ?? ""}`.toLowerCase();
      if (targetId !== "" && !haystackLower.includes(targetId)) {
        score *= 0.32;
        reasons.push("Partial split-identifier x0.32");
      }
    }

    if (
      query.intent === "class_function" &&
      (cand.symbolKind === "class" ||
        cand.symbolKind === "interface" ||
        cand.symbolKind === "function" ||
        cand.symbolKind === "method")
    ) {
      score += 0.1;
      reasons.push(`Declaration intent (${cand.symbolKind}) +0.10`);
    }

    if (!queryMentionsTest && isTestFilePath(cand.relativePath)) {
      score *= 0.72;
      reasons.push("Test file penalty x0.72");
    }

    if (!queryMentionsDoc && isDocOrGeneratedPath(cand.relativePath)) {
      score *= 0.88;
      reasons.push("Docs/generated penalty x0.88");
    }

    return {
      ...cand,
      score,
      rankingReasons: reasons,
    };
  });

  // Sort highest-scoring structural/exact candidates first before merging overlaps
  rescored.sort(compareCandidatesDeterministic);

  const merged: (RetrievalCandidate & { readonly _fusionAccum?: number })[] = [];
  const byCanonicalFile = new Map<string, number[]>();

  for (const cand of rescored) {
    const fileKey =
      process.platform === "win32"
        ? normalizeFsPath(cand.filePath).toLowerCase()
        : normalizeFsPath(cand.filePath);

    const existingIndices = byCanonicalFile.get(fileKey) ?? [];
    let mergedIntoIndex: number | undefined;

    for (const idx of existingIndices) {
      const target = merged[idx];
      if (target === undefined) {
        continue;
      }
      const sameSymbol =
        cand.symbolId !== null && target.symbolId !== null && cand.symbolId === target.symbolId;
      const distinctSymbols =
        cand.symbolId !== null && target.symbolId !== null && cand.symbolId !== target.symbolId;

      if (distinctSymbols) {
        continue;
      }

      const tolerance = cand.symbolId === null || target.symbolId === null ? 1 : 0;
      const rangeOverlap = rangesOverlapOrAdjacent(
        cand.startLine,
        cand.endLine,
        target.startLine,
        target.endLine,
        tolerance
      );
      if (sameSymbol || rangeOverlap) {
        mergedIntoIndex = idx;
        break;
      }
    }

    if (mergedIntoIndex === undefined) {
      byCanonicalFile.set(fileKey, [...existingIndices, merged.length]);
      merged.push(cand);
      continue;
    }

    const existing = merged[mergedIntoIndex];
    if (existing === undefined) {
      continue;
    }

    const combinedMethods = Array.from(
      new Set<RetrievalMethod>([...existing.matchedMethods, ...cand.matchedMethods])
    );
    const hasNewMethod = combinedMethods.length > existing.matchedMethods.length;
    const mergedRelContext = Array.from(
      new Set([...(existing.relationshipContext ?? []), ...(cand.relationshipContext ?? [])])
    ).sort(compareStringsDeterministic);
    const mergedBodyTerms = Array.from(
      new Set([...(existing.bodyMatchedTerms ?? []), ...(cand.bodyMatchedTerms ?? [])])
    ).sort(compareStringsDeterministic);
    const mergedCoverage = computeTokenCoverage(
      {
        ...existing,
        symbolName: existing.symbolName ?? cand.symbolName,
        signature: existing.signature ?? cand.signature,
        relationshipContext: mergedRelContext,
        ...(mergedBodyTerms.length > 0 ? { bodyMatchedTerms: mergedBodyTerms } : {}),
      },
      query
    );

    // Cap total accumulated multi-signal bonus at +0.18 and suppress weak-coverage fusion stacking
    const prevFusion = existing._fusionAccum ?? 0;
    const maxAdditionalFusion = Math.max(0, 0.18 - prevFusion);
    const rawFusion =
      hasNewMethod && (mergedCoverage.total < 3 || mergedCoverage.ratio >= 0.45)
        ? 0.12 * Math.max(0.25, mergedCoverage.ratio)
        : hasNewMethod && mergedCoverage.ratio >= 0.35
          ? 0.04 * mergedCoverage.ratio
          : 0;
    const multiSignalBonus = Math.min(maxAdditionalFusion, rawFusion);

    const preferredSymbolId = existing.symbolId ?? cand.symbolId;
    const preferredSymbolName = existing.symbolName ?? cand.symbolName;
    const preferredSymbolKind = existing.symbolKind ?? cand.symbolKind;
    const preferredSignature = existing.signature ?? cand.signature;
    const preferredRootId = existing.rootId ?? cand.rootId;
    const nextStartLine = Math.min(existing.startLine, cand.startLine);
    const nextEndLine = Math.max(existing.endLine, cand.endLine);
    const preferredStartColumn =
      existing.startColumn ?? (nextStartLine === cand.startLine ? cand.startColumn : undefined);
    const preferredEndColumn =
      existing.endColumn ?? (nextEndLine === cand.endLine ? cand.endColumn : undefined);

    const isConfirmedMergedDependency =
      query.intent === "dependency" &&
      mergedRelContext.some((c) => c.includes("[confirmed]")) &&
      mergedCoverage.matched >= 1;

    const rawMergedScore = Math.max(existing.score, cand.score) + multiSignalBonus;
    const combinedScore =
      mergedCoverage.total >= 3 &&
      mergedCoverage.ratio < 0.3 &&
      !combinedMethods.includes("file_path") &&
      !isConfirmedMergedDependency
        ? Math.min(rawMergedScore, 0.29)
        : rawMergedScore;
    const extraReasons =
      multiSignalBonus > 0
        ? [`Multi-signal fusion (${combinedMethods.join("+")}) +${multiSignalBonus.toFixed(2)}`]
        : [];

    merged[mergedIntoIndex] = {
      ...existing,
      ...(preferredRootId !== undefined ? { rootId: preferredRootId } : {}),
      startLine: nextStartLine,
      endLine: nextEndLine,
      ...(preferredStartColumn !== undefined ? { startColumn: preferredStartColumn } : {}),
      ...(preferredEndColumn !== undefined ? { endColumn: preferredEndColumn } : {}),
      symbolId: preferredSymbolId,
      symbolName: preferredSymbolName,
      symbolKind: preferredSymbolKind,
      signature: preferredSignature,
      matchedMethods: combinedMethods,
      score: combinedScore,
      rankingReasons: Array.from(
        new Set([...existing.rankingReasons, ...cand.rankingReasons, ...extraReasons])
      ),
      _fusionAccum: prevFusion + multiSignalBonus,
      ...(mergedRelContext.length > 0 ? { relationshipContext: mergedRelContext } : {}),
      ...(mergedBodyTerms.length > 0 ? { bodyMatchedTerms: mergedBodyTerms } : {}),
    };
  }

  const cleanedMerged: RetrievalCandidate[] = merged.map(({ _fusionAccum: _, ...rest }) => rest);

  cleanedMerged.sort(compareCandidatesDeterministic);

  // Prune low-confidence noise tail after an exact file_path match (or a sharp high-confidence
  // lead) so weak bystander hits do not clutter top-5 slots and inflate noise.
  const topCandidate = cleanedMerged[0];
  let finalRanked = cleanedMerged;
  if (
    topCandidate !== undefined &&
    query.intent === "file_path" &&
    topCandidate.matchedMethods.includes("file_path") &&
    topCandidate.score >= 1.2
  ) {
    finalRanked = cleanedMerged.filter(
      (c) =>
        normalizeFsPath(c.filePath).toLowerCase() ===
          normalizeFsPath(topCandidate.filePath).toLowerCase() || c.score >= topCandidate.score * 0.72
    );
  } else if (topCandidate !== undefined && topCandidate.score >= 1.05) {
    const tailFloor = Math.max(0.45, topCandidate.score * 0.44);
    const pruned = cleanedMerged.filter(
      (c) =>
        normalizeFsPath(c.filePath).toLowerCase() ===
          normalizeFsPath(topCandidate.filePath).toLowerCase() ||
        c.score >= tailFloor ||
        (query.intent === "dependency" && c.matchedMethods.includes("relationship"))
    );
    if (pruned.length > 0) {
      finalRanked = pruned;
    }
  }

  return {
    ranked: finalRanked,
    totalBeforeDeduplication: rawCandidates.length,
    deduplicatedCount: rawCandidates.length - finalRanked.length,
  };
}
