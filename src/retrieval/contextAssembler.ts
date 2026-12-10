import * as fs from "node:fs/promises";
import type { Logger } from "../logging/logger.js";
import { isSensitiveRelativePath, normalizeFsPath } from "../workspace/fileFilter.js";
import type {
  CancellationTokenLike,
  NormalizedQuery,
  RetrievalCandidate,
  RetrievedEvidence,
  TokenEstimator,
} from "./types.js";

const DEFAULT_MAX_RESULTS = 10;
const DEFAULT_MAX_TOKENS = 4000;
const DEFAULT_MAX_SNIPPET_LINES = 40;
const DEFAULT_PADDING_LINES = 2;
const DEFAULT_MIN_CONFIDENCE = 0.32;
const DEFAULT_MAX_RESULTS_PER_FILE = 2;

/**
 * Heuristic character-based token estimate (~4 characters per token).
 * This is an approximation for budget enforcement, not a model-specific BPE count.
 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export interface ContextAssemblyOptions {
  readonly maxResults?: number;
  readonly maxTokens?: number;
  readonly maxSnippetLines?: number;
  readonly contextPaddingLines?: number;
  readonly maxResultsPerFile?: number;
  readonly minConfidenceScore?: number;
  readonly tokenEstimator?: TokenEstimator;
  readonly signal?: AbortSignal;
  readonly cancellationToken?: CancellationTokenLike;
  readonly logger: Logger;
}

export interface ContextAssemblyOutput {
  readonly evidence: readonly RetrievedEvidence[];
  readonly totalTokens: number;
  readonly insufficientEvidence: boolean;
  readonly insufficiencyReason: string | null;
  readonly cancelled?: boolean;
}

function findBestMatchOffset(line: string, query: NormalizedQuery): number {
  const lower = line.toLowerCase();
  const terms = [...query.quotedPhrases, ...query.identifierTokens, ...query.tokens].filter(
    (t) => t.length >= 2
  );
  for (const term of terms) {
    const idx = lower.indexOf(term.toLowerCase());
    if (idx >= 0) {
      return idx;
    }
  }
  return 0;
}

function fitSingleLineToBudget(
  line: string,
  budget: number,
  query: NormalizedQuery,
  estimator: TokenEstimator
): string {
  if (estimator(line) <= budget) {
    return line;
  }
  if (budget <= 0 || line.length === 0) {
    return "";
  }

  const centerOffset = findBestMatchOffset(line, query);
  // Binary search maximum character window centered near match offset that respects estimator(slice) <= budget
  let low = 0;
  let high = line.length;
  let best = "";

  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (mid === 0) {
      low = 1;
      continue;
    }
    const halfLeft = Math.floor(mid * 0.35);
    const start = Math.max(0, Math.min(line.length - mid, centerOffset - halfLeft));
    const end = Math.min(line.length, start + mid);
    const slice = line.slice(start, end);
    const prefix = start > 0 ? "..." : "";
    const suffix = end < line.length ? "..." : "";
    const formatted =
      prefix.length + suffix.length < mid ? `${prefix}${slice}${suffix}` : slice;

    if (estimator(formatted) <= budget) {
      best = formatted;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }

  return best;
}

function sliceLinesWithinBudget(
  lines: readonly string[],
  matchStartLine: number,
  matchEndLine: number,
  paddedStart: number,
  clampedEnd: number,
  budget: number,
  query: NormalizedQuery,
  estimator: TokenEstimator
): {
  readonly snippet: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly tokens: number;
  readonly truncated: boolean;
} {
  const fullLines = lines.slice(paddedStart - 1, clampedEnd);
  const fullText = fullLines.join("\n");
  const fullTokens = estimator(fullText);
  if (fullTokens <= budget) {
    return {
      snippet: fullText,
      startLine: paddedStart,
      endLine: paddedStart + fullLines.length - 1,
      tokens: fullTokens,
      truncated: clampedEnd < Math.min(lines.length, Math.max(matchStartLine, matchEndLine)),
    };
  }

  // First try the unpadded core match range [matchStartLine, clampedCoreEnd]
  const coreEnd = Math.min(clampedEnd, Math.max(matchStartLine, matchEndLine));
  const coreLines = lines.slice(matchStartLine - 1, coreEnd);
  const coreText = coreLines.join("\n");
  const coreTokens = estimator(coreText);

  if (coreTokens <= budget) {
    // Expand with trailing/leading padding while staying within budget
    let start = matchStartLine;
    let end = coreEnd;
    let current = coreText;
    let currentTokens = coreTokens;

    while (start > paddedStart || end < clampedEnd) {
      let expanded = false;
      if (end < clampedEnd) {
        const nextEnd = end + 1;
        const candidate = lines.slice(start - 1, nextEnd).join("\n");
        const candTokens = estimator(candidate);
        if (candTokens <= budget) {
          end = nextEnd;
          current = candidate;
          currentTokens = candTokens;
          expanded = true;
        }
      }
      if (start > paddedStart) {
        const nextStart = start - 1;
        const candidate = lines.slice(nextStart - 1, end).join("\n");
        const candTokens = estimator(candidate);
        if (candTokens <= budget) {
          start = nextStart;
          current = candidate;
          currentTokens = candTokens;
          expanded = true;
        }
      }
      if (!expanded) {
        break;
      }
    }

    return {
      snippet: current,
      startLine: start,
      endLine: end,
      tokens: currentTokens,
      truncated: start > paddedStart || end < clampedEnd,
    };
  }

  // Core range itself exceeds budget: keep complete lines starting from matchStartLine
  const kept: string[] = [];
  for (let i = 0; i < coreLines.length; i += 1) {
    const line = coreLines[i];
    if (line === undefined) continue;
    const attempt = [...kept, line].join("\n");
    if (estimator(attempt) <= budget) {
      kept.push(line);
    } else {
      break;
    }
  }

  if (kept.length > 0) {
    const snippet = kept.join("\n");
    return {
      snippet,
      startLine: matchStartLine,
      endLine: matchStartLine + kept.length - 1,
      tokens: estimator(snippet),
      truncated: true,
    };
  }

  // Even the single matching line exceeds remaining budget: trim centered around the query match
  const matchLineText = lines[matchStartLine - 1] ?? "";
  const fittedLine = fitSingleLineToBudget(matchLineText, budget, query, estimator);
  return {
    snippet: fittedLine,
    startLine: matchStartLine,
    endLine: matchStartLine,
    tokens: estimator(fittedLine),
    truncated: true,
  };
}

/**
 * Reads bounded line windows for top-ranked candidates within a token budget,
 * re-checking sensitive paths, preserving matching lines, ensuring file diversity,
 * and dropping stale/missing files.
 */
export async function assembleContext(
  candidates: readonly RetrievalCandidate[],
  query: NormalizedQuery,
  options: ContextAssemblyOptions
): Promise<ContextAssemblyOutput> {
  const maxResults = Math.max(1, options.maxResults ?? DEFAULT_MAX_RESULTS);
  const maxTokens = Math.max(16, options.maxTokens ?? DEFAULT_MAX_TOKENS);
  const maxSnippetLines = Math.max(1, options.maxSnippetLines ?? DEFAULT_MAX_SNIPPET_LINES);
  const paddingLines = Math.max(0, options.contextPaddingLines ?? DEFAULT_PADDING_LINES);
  const maxPerFile = Math.max(1, options.maxResultsPerFile ?? DEFAULT_MAX_RESULTS_PER_FILE);
  const maxTokensPerFile = Math.max(64, Math.floor(maxTokens * 0.55));
  const minConfidence = options.minConfidenceScore ?? DEFAULT_MIN_CONFIDENCE;
  const estimator = options.tokenEstimator ?? estimateTokens;
  const isCancelled = (): boolean =>
    (options.signal?.aborted ?? false) || (options.cancellationToken?.isCancellationRequested ?? false);
  const logger = options.logger.child("contextAssembler");

  if (isCancelled()) {
    return {
      evidence: [],
      totalTokens: 0,
      insufficientEvidence: true,
      insufficiencyReason: "Retrieval was cancelled.",
      cancelled: true,
    };
  }

  if (query.normalized.length === 0) {
    return {
      evidence: [],
      totalTokens: 0,
      insufficientEvidence: true,
      insufficiencyReason: "Query is empty.",
    };
  }

  if (candidates.length === 0) {
    return {
      evidence: [],
      totalTokens: 0,
      insufficientEvidence: true,
      insufficiencyReason: `No matching symbols, files, or text evidence found for "${query.normalized}".`,
    };
  }

  const fileLinesCache = new Map<string, readonly string[] | null>();

  const loadFileLines = async (
    filePath: string,
    relativePath: string
  ): Promise<readonly string[] | null> => {
    if (isSensitiveRelativePath(relativePath)) {
      return null;
    }
    const cached = fileLinesCache.get(filePath);
    if (cached !== undefined) {
      return cached;
    }
    try {
      const content = await fs.readFile(filePath, "utf8");
      const lines = content.split(/\r?\n/);
      fileLinesCache.set(filePath, lines);
      return lines;
    } catch (error) {
      logger.debug("Skipped stale or unreadable candidate file during context assembly", {
        filePath,
        message: error instanceof Error ? error.message : String(error),
      });
      fileLinesCache.set(filePath, null);
      return null;
    }
  };

  const evidence: RetrievedEvidence[] = [];
  const deferred: RetrievalCandidate[] = [];
  const countByFile = new Map<string, number>();
  const tokensByFile = new Map<string, number>();
  const windowsByFile = new Map<string, { readonly startLine: number; readonly endLine: number }[]>();
  let usedTokens = 0;

  const tryAppendCandidate = async (
    cand: RetrievalCandidate,
    perFileLimit: number
  ): Promise<"added" | "deferred" | "exhausted" | "skipped" | "cancelled"> => {
    if (isCancelled()) {
      return "cancelled";
    }
    if (evidence.length >= maxResults) {
      return "exhausted";
    }
    if (cand.score < minConfidence && evidence.length > 0) {
      return "skipped";
    }

    const fileKey =
      process.platform === "win32"
        ? normalizeFsPath(cand.filePath).toLowerCase()
        : normalizeFsPath(cand.filePath);

    const fileCount = countByFile.get(fileKey) ?? 0;
    const fileTokens = tokensByFile.get(fileKey) ?? 0;
    if (fileCount >= perFileLimit || (fileCount >= 1 && fileTokens >= maxTokensPerFile)) {
      return perFileLimit < maxPerFile ? "deferred" : "skipped";
    }

    const remainingBudget = maxTokens - usedTokens;
    if (remainingBudget <= 0) {
      return "exhausted";
    }

    const lines = await loadFileLines(cand.filePath, cand.relativePath);
    if (isCancelled()) {
      return "cancelled";
    }
    if (lines === null || lines.length === 0) {
      return "skipped";
    }

    const matchStartLine = Math.max(1, Math.min(lines.length, cand.startLine));
    const matchEndLine = Math.max(matchStartLine, Math.min(lines.length, cand.endLine));
    const paddedStart = Math.max(1, matchStartLine - paddingLines);
    const desiredEnd = Math.min(lines.length, matchEndLine + paddingLines);
    const clampedEnd = Math.min(desiredEnd, paddedStart + maxSnippetLines - 1);

    const sliced = sliceLinesWithinBudget(
      lines,
      matchStartLine,
      matchEndLine,
      paddedStart,
      clampedEnd,
      remainingBudget,
      query,
      estimator
    );
    if (isCancelled()) {
      return "cancelled";
    }

    if (sliced.snippet.length === 0 || sliced.tokens > remainingBudget) {
      return evidence.length === 0 ? "exhausted" : "skipped";
    }

    // Avoid emitting duplicate or 100%-subsumed line windows for the same file
    const existingWindows = windowsByFile.get(fileKey) ?? [];
    const alreadyCovered = existingWindows.some(
      (w) => w.startLine <= sliced.startLine && w.endLine >= sliced.endLine
    );
    if (alreadyCovered) {
      return "skipped";
    }

    const relNotes =
      cand.relationshipContext !== undefined && cand.relationshipContext.length > 0
        ? `; relations: ${cand.relationshipContext.slice(0, 3).join(", ")}`
        : "";
    const rankingExplanation = `${cand.rankingReasons.join("; ")}${relNotes}`;

    evidence.push({
      relativePath: cand.relativePath,
      filePath: cand.filePath,
      ...(cand.rootId !== undefined ? { rootId: cand.rootId } : {}),
      rootName: cand.rootName,
      startLine: sliced.startLine,
      endLine: sliced.endLine,
      ...(cand.startColumn !== undefined && sliced.startLine === cand.startLine
        ? { startColumn: cand.startColumn }
        : {}),
      ...(cand.endColumn !== undefined && sliced.endLine === cand.endLine
        ? { endColumn: cand.endColumn }
        : {}),
      symbolName: cand.symbolName,
      symbolKind: cand.symbolKind,
      method: cand.method,
      matchedMethods: cand.matchedMethods,
      score: Number(cand.score.toFixed(4)),
      rankingExplanation,
      snippet: sliced.snippet,
      estimatedTokens: sliced.tokens,
      truncated: sliced.truncated || clampedEnd < desiredEnd,
    });

    usedTokens += sliced.tokens;
    countByFile.set(fileKey, (countByFile.get(fileKey) ?? 0) + 1);
    tokensByFile.set(fileKey, (tokensByFile.get(fileKey) ?? 0) + sliced.tokens);
    windowsByFile.set(fileKey, [
      ...existingWindows,
      { startLine: sliced.startLine, endLine: sliced.endLine },
    ]);
    return "added";
  };

  // Pass 1: maximize unique file coverage (1 snippet per file) before backfilling secondary windows
  for (const cand of candidates) {
    const status = await tryAppendCandidate(cand, 1);
    if (status === "cancelled" || isCancelled()) {
      return {
        evidence: [],
        totalTokens: 0,
        insufficientEvidence: true,
        insufficiencyReason: "Retrieval was cancelled.",
        cancelled: true,
      };
    }
    if (status === "deferred") {
      deferred.push(cand);
    } else if (status === "exhausted") {
      break;
    }
  }

  // Pass 2: backfill deferred same-file windows up to maxResultsPerFile while space remains
  for (const cand of deferred) {
    if (evidence.length >= maxResults || usedTokens >= maxTokens) {
      break;
    }
    const status = await tryAppendCandidate(cand, maxPerFile);
    if (status === "cancelled" || isCancelled()) {
      return {
        evidence: [],
        totalTokens: 0,
        insufficientEvidence: true,
        insufficiencyReason: "Retrieval was cancelled.",
        cancelled: true,
      };
    }
    if (status === "exhausted") {
      break;
    }
  }

  if (isCancelled()) {
    return {
      evidence: [],
      totalTokens: 0,
      insufficientEvidence: true,
      insufficiencyReason: "Retrieval was cancelled.",
      cancelled: true,
    };
  }

  const topScore = evidence[0]?.score ?? 0;
  const insufficientEvidence = evidence.length === 0 || topScore < minConfidence;
  const insufficiencyReason =
    evidence.length === 0
      ? `No readable source evidence matched "${query.normalized}".`
      : topScore < minConfidence
        ? `Top retrieval score (${topScore.toFixed(2)}) is below minimum confidence threshold (${minConfidence}).`
        : null;

  return {
    evidence,
    totalTokens: usedTokens,
    insufficientEvidence,
    insufficiencyReason,
  };
}
