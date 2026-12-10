import { splitIdentifierParts } from "./queryNormalizer.js";
import type { NormalizedQuery, QueryIntent, RetrievalCandidate, RetrievalMethod } from "./types.js";
import { normalizeFsPath } from "../workspace/fileFilter.js";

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
    relationship: 0.95,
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
    file_path: 0.8,
    relationship: 0.8,
  },
  hybrid: {
    symbol_index: 1.15,
    fts5: 1.1,
    ripgrep: 1.0,
    relationship: 1.05,
    file_path: 1.0,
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
): { readonly ratio: number; readonly boost: number } {
  if (query.tokens.length === 0) {
    return { ratio: 0, boost: 0 };
  }
  const rawHaystack = `${candidate.relativePath} ${candidate.symbolName ?? ""} ${candidate.signature ?? ""}`;
  const lowerHaystack = rawHaystack.toLowerCase();
  const splitTerms = new Set(splitIdentifierParts(rawHaystack));

  let matched = 0;
  for (const token of query.tokens) {
    if (lowerHaystack.includes(token) || splitTerms.has(token)) {
      matched += 1;
    }
  }
  const ratio = matched / query.tokens.length;
  return { ratio, boost: ratio * 0.2 };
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
  const exactTargets = new Set(
    query.identifierTokens.flatMap((tok) => {
      const parts = tok.split(".");
      const leaf = parts[parts.length - 1] ?? tok;
      return [tok.toLowerCase(), leaf.toLowerCase()];
    })
  );
  const rawExactTargets = new Set(
    query.identifierTokens.flatMap((tok) => {
      const parts = tok.split(".");
      const leaf = parts[parts.length - 1] ?? tok;
      return [tok, leaf];
    })
  );

  const rescored: RetrievalCandidate[] = rawCandidates.map((cand) => {
    const weight = weights[cand.method];
    let score = cand.score * weight;
    const reasons = [...cand.rankingReasons];

    if (cand.symbolName !== null) {
      if (rawExactTargets.has(cand.symbolName)) {
        score += 0.16;
        reasons.push(`Case-exact identifier boost "${cand.symbolName}"`);
      } else if (exactTargets.has(cand.symbolName.toLowerCase())) {
        score += 0.1;
        reasons.push(`Case-insensitive identifier boost "${cand.symbolName}"`);
      }
    }

    const coverage = computeTokenCoverage(cand, query);
    if (coverage.boost > 0) {
      score += coverage.boost;
      reasons.push(`Token coverage +${coverage.boost.toFixed(2)}`);
    }

    const isStrictFilePathMatch = cand.method === "file_path" && query.intent === "file_path";
    if (query.tokens.length >= 3 && coverage.ratio < 0.35 && !isStrictFilePathMatch) {
      score *= coverage.ratio < 0.28 ? 0.24 : 0.32;
      reasons.push("Low multi-token coverage penalty");
    } else if (
      query.intent === "symbol" &&
      query.identifierTokens.length === 1 &&
      query.tokens.length >= 4 &&
      coverage.ratio < 0.60 &&
      !isStrictFilePathMatch
    ) {
      const targetId = query.identifierTokens[0]?.toLowerCase() ?? "";
      const haystackLower = `${cand.relativePath} ${cand.symbolName ?? ""} ${cand.signature ?? ""}`.toLowerCase();
      if (targetId !== "" && !haystackLower.includes(targetId)) {
        score *= 0.32;
        reasons.push("Partial split-identifier match penalty");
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
      reasons.push(`Matches ${cand.symbolKind} declaration intent`);
    }

    if (!queryMentionsTest && isTestFilePath(cand.relativePath)) {
      score *= 0.85;
      reasons.push("Down-ranked test file for non-test query");
    }

    if (!queryMentionsDoc && isDocOrGeneratedPath(cand.relativePath)) {
      score *= 0.88;
      reasons.push("Down-ranked docs/generated file for non-doc query");
    }

    return {
      ...cand,
      score,
      rankingReasons: reasons,
    };
  });

  // Sort highest-scoring structural/exact candidates first before merging overlaps
  rescored.sort((a, b) => {
    const scoreDiff = b.score - a.score;
    if (Math.abs(scoreDiff) > 1e-6) {
      return scoreDiff;
    }
    const pathCmp = a.relativePath.localeCompare(b.relativePath);
    return pathCmp !== 0 ? pathCmp : a.startLine - b.startLine;
  });

  const merged: RetrievalCandidate[] = [];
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
    const mergedCoverage = computeTokenCoverage(
      {
        ...existing,
        symbolName: existing.symbolName ?? cand.symbolName,
        signature: existing.signature ?? cand.signature,
      },
      query
    );
    const multiSignalBonus =
      hasNewMethod && (query.tokens.length < 3 || mergedCoverage.ratio >= 0.35)
        ? 0.12 * Math.max(0.25, mergedCoverage.ratio)
        : 0;

    const preferredSymbolId = existing.symbolId ?? cand.symbolId;
    const preferredSymbolName = existing.symbolName ?? cand.symbolName;
    const preferredSymbolKind = existing.symbolKind ?? cand.symbolKind;
    const preferredSignature = existing.signature ?? cand.signature;

    const mergedRelContext = Array.from(
      new Set([...(existing.relationshipContext ?? []), ...(cand.relationshipContext ?? [])])
    );

    const rawMergedScore = Math.max(existing.score, cand.score) + multiSignalBonus;
    const combinedScore =
      query.tokens.length >= 3 &&
      mergedCoverage.ratio < 0.30 &&
      !combinedMethods.includes("file_path")
        ? Math.min(rawMergedScore, 0.29)
        : rawMergedScore;

    merged[mergedIntoIndex] = {
      ...existing,
      startLine: Math.min(existing.startLine, cand.startLine),
      endLine: Math.max(existing.endLine, cand.endLine),
      symbolId: preferredSymbolId,
      symbolName: preferredSymbolName,
      symbolKind: preferredSymbolKind,
      signature: preferredSignature,
      matchedMethods: combinedMethods,
      score: combinedScore,
      rankingReasons: Array.from(new Set([...existing.rankingReasons, ...cand.rankingReasons])),
      ...(mergedRelContext.length > 0 ? { relationshipContext: mergedRelContext } : {}),
    };
  }

  merged.sort((a, b) => {
    const scoreDiff = b.score - a.score;
    if (Math.abs(scoreDiff) > 1e-6) {
      return scoreDiff;
    }
    const pathCmp = a.relativePath.localeCompare(b.relativePath);
    return pathCmp !== 0 ? pathCmp : a.startLine - b.startLine;
  });

  return {
    ranked: merged,
    totalBeforeDeduplication: rawCandidates.length,
    deduplicatedCount: rawCandidates.length - merged.length,
  };
}
