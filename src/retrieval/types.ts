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
  readonly rootId?: string;
  readonly rootName: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly startColumn?: number;
  readonly endColumn?: number;
  readonly symbolId: string | null;
  readonly symbolName: string | null;
  readonly symbolKind: SymbolKind | null;
  readonly signature: string | null;
  readonly method: RetrievalMethod;
  readonly matchedMethods: readonly RetrievalMethod[];
  readonly score: number;
  readonly rankingReasons: readonly string[];
  readonly relationshipContext?: readonly string[];
  /** Verified query terms/stems matched across lines of this file during Ripgrep search. */
  readonly bodyMatchedTerms?: readonly string[];
}

export interface RetrievedEvidence {
  readonly relativePath: string;
  readonly filePath: string;
  readonly rootId?: string;
  readonly rootName: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly startColumn?: number;
  readonly endColumn?: number;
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

export interface CancellationTokenLike {
  readonly isCancellationRequested: boolean;
  onCancellationRequested?(listener: () => void): { dispose(): void } | void;
}

export type TokenEstimator = (text: string) => number;

export type RetrievalStrategy =
  | "hybrid"
  | "ripgrep"
  | "fts5"
  | "structural"
  | "hybrid_embeddings"
  | "hybrid_rerank"
  | "hybrid_embeddings_rerank";

export interface RetrievalOptions {
  readonly maxResults?: number;
  readonly maxTokens?: number;
  readonly maxSnippetLines?: number;
  readonly contextPaddingLines?: number;
  readonly maxResultsPerFile?: number;
  readonly includeDependencies?: boolean;
  readonly minConfidenceScore?: number;
  readonly strategy?: RetrievalStrategy;
  readonly useLocalEmbeddings?: boolean;
  readonly useReranking?: boolean;
  readonly ripgrepTimeoutMs?: number;
  readonly ripgrepConcurrency?: number;
  readonly signal?: AbortSignal;
  readonly cancellationToken?: CancellationTokenLike;
  readonly tokenEstimator?: TokenEstimator;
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
  readonly warnings?: readonly string[];
}
