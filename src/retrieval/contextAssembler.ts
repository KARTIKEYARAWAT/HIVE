import * as fs from "node:fs/promises";
import type { Logger } from "../logging/logger.js";
import { isSensitiveRelativePath } from "../workspace/fileFilter.js";
import type { NormalizedQuery, RetrievalCandidate, RetrievedEvidence } from "./types.js";

const DEFAULT_MAX_RESULTS = 10;
const DEFAULT_MAX_TOKENS = 4000;
const DEFAULT_MAX_SNIPPET_LINES = 40;
const DEFAULT_PADDING_LINES = 2;
const DEFAULT_MIN_CONFIDENCE = 0.32;

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export interface ContextAssemblyOptions {
  readonly maxResults?: number;
  readonly maxTokens?: number;
  readonly maxSnippetLines?: number;
  readonly contextPaddingLines?: number;
  readonly minConfidenceScore?: number;
  readonly logger: Logger;
}

export interface ContextAssemblyOutput {
  readonly evidence: readonly RetrievedEvidence[];
  readonly totalTokens: number;
  readonly insufficientEvidence: boolean;
  readonly insufficiencyReason: string | null;
}

/**
 * Reads bounded line windows for top-ranked candidates within a token budget,
 * re-checking sensitive paths and dropping stale/missing files.
 */
export async function assembleContext(
  candidates: readonly RetrievalCandidate[],
  query: NormalizedQuery,
  options: ContextAssemblyOptions
): Promise<ContextAssemblyOutput> {
  const maxResults = Math.max(1, options.maxResults ?? DEFAULT_MAX_RESULTS);
  const maxTokens = Math.max(64, options.maxTokens ?? DEFAULT_MAX_TOKENS);
  const maxSnippetLines = Math.max(1, options.maxSnippetLines ?? DEFAULT_MAX_SNIPPET_LINES);
  const paddingLines = Math.max(0, options.contextPaddingLines ?? DEFAULT_PADDING_LINES);
  const minConfidence = options.minConfidenceScore ?? DEFAULT_MIN_CONFIDENCE;
  const logger = options.logger.child("contextAssembler");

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

  const loadFileLines = async (filePath: string, relativePath: string): Promise<readonly string[] | null> => {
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
  let usedTokens = 0;

  for (const cand of candidates) {
    if (evidence.length >= maxResults) {
      break;
    }
    if (cand.score < minConfidence && evidence.length > 0) {
      continue;
    }

    const lines = await loadFileLines(cand.filePath, cand.relativePath);
    if (lines === null || lines.length === 0) {
      continue;
    }

    const paddedStart = Math.max(1, cand.startLine - paddingLines);
    const desiredEnd = Math.min(lines.length, Math.max(cand.startLine, cand.endLine) + paddingLines);
    const clampedEnd = Math.min(desiredEnd, paddedStart + maxSnippetLines - 1);
    let truncated = clampedEnd < desiredEnd;

    let snippetLines = lines.slice(paddedStart - 1, clampedEnd);
    let actualEndLine = paddedStart + snippetLines.length - 1;
    let snippet = snippetLines.join("\n");
    let tokens = estimateTokens(snippet);

    const remainingBudget = maxTokens - usedTokens;
    if (remainingBudget <= 0) {
      break;
    }

    if (tokens > remainingBudget) {
      // Fit at least a partial snippet by trimming lines from the bottom
      const trimmed: string[] = [];
      let runningTokens = 0;
      for (const line of snippetLines) {
        const lineTokens = estimateTokens(`${line}\n`);
        if (runningTokens + lineTokens > remainingBudget) {
          break;
        }
        trimmed.push(line);
        runningTokens += lineTokens;
      }

      if (trimmed.length === 0) {
        // Not enough token budget left for even one line of this candidate
        if (evidence.length === 0) {
          // Always return at least a truncated single line if budget >= 64
          const singleLine = snippetLines[0]?.slice(0, remainingBudget * 4) ?? "";
          snippet = singleLine;
          tokens = estimateTokens(snippet);
          actualEndLine = paddedStart;
          truncated = true;
        } else {
          break;
        }
      } else {
        snippetLines = trimmed;
        snippet = trimmed.join("\n");
        tokens = estimateTokens(snippet);
        actualEndLine = paddedStart + trimmed.length - 1;
        truncated = true;
      }
    }

    const relNotes =
      cand.relationshipContext !== undefined && cand.relationshipContext.length > 0
        ? `; relations: ${cand.relationshipContext.slice(0, 3).join(", ")}`
        : "";
    const rankingExplanation = `${cand.rankingReasons.join("; ")}${relNotes}`;

    evidence.push({
      relativePath: cand.relativePath,
      filePath: cand.filePath,
      rootName: cand.rootName,
      startLine: paddedStart,
      endLine: actualEndLine,
      symbolName: cand.symbolName,
      symbolKind: cand.symbolKind,
      method: cand.method,
      matchedMethods: cand.matchedMethods,
      score: Number(cand.score.toFixed(4)),
      rankingExplanation,
      snippet,
      estimatedTokens: tokens,
      truncated,
    });

    usedTokens += tokens;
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
