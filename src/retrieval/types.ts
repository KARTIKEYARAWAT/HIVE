import type { SymbolKind } from "../parser/types.js";

export type QueryIntent =
  | "symbol"
  | "file_path"
  | "dependency"
  | "class_function"
  | "text"
  | "hybrid";

export type RetrievalMethod =
  | "symbol_index"
  | "fts5"
  | "ripgrep"
  | "relationship"
  | "file_path";

export interface NormalizedQuery {
  readonly raw: string;
  readonly normalized: string;
  readonly tokens: readonly string[];
  readonly identifierTokens: readonly string[];
  readonly pathHints: readonly string[];
  readonly quotedPhrases: readonly string[];
  readonly intent: QueryIntent;
}

export interface RetrievalCandidate {
  readonly id: string;
  readonly filePath: string;
  readonly relativePath: string;
  readonly rootName: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly symbolId: string | null;
  readonly symbolName: string | null;
  readonly symbolKind: SymbolKind | null;
  readonly signature: string | null;
  readonly method: RetrievalMethod;
  readonly matchedMethods: readonly RetrievalMethod[];
  readonly score: number;
  readonly rankingReasons: readonly string[];
  readonly relationshipContext?: readonly string[];
}

export interface RetrievedEvidence {
  readonly relativePath: string;
  readonly filePath: string;
  readonly rootName: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly symbolName: string | null;
  readonly symbolKind: SymbolKind | null;
  readonly method: RetrievalMethod;
  readonly matchedMethods: readonly RetrievalMethod[];
  readonly score: number;
  readonly rankingExplanation: string;
  readonly snippet: string;
  readonly estimatedTokens: number;
  readonly truncated: boolean;
}

export interface RetrievalOptions {
  readonly maxResults?: number;
  readonly maxTokens?: number;
  readonly maxSnippetLines?: number;
  readonly contextPaddingLines?: number;
  readonly includeDependencies?: boolean;
  readonly minConfidenceScore?: number;
  readonly ripgrepTimeoutMs?: number;
}

export interface RetrievalResult {
  readonly query: NormalizedQuery;
  readonly evidence: readonly RetrievedEvidence[];
  readonly insufficientEvidence: boolean;
  readonly insufficiencyReason: string | null;
  readonly totalCandidatesFound: number;
  readonly deduplicatedCount: number;
  readonly totalTokens: number;
  readonly durationMs: number;
  readonly formattedContext: string;
}
