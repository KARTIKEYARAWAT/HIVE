import type { ScannerSettings } from "../contracts/messages.js";
import type { Logger } from "../logging/logger.js";
import type { HiveIndexRepository } from "../storage/hiveIndexRepository.js";
import type { WorkspaceRoot } from "../workspace/types.js";
import { assembleContext } from "./contextAssembler.js";
import { formatEvidenceContext } from "./evidenceFormatter.js";
import { classifyQueryIntent } from "./queryClassifier.js";
import { normalizeQueryText } from "./queryNormalizer.js";
import { rankAndDeduplicateCandidates } from "./rankingAndDeduplication.js";
import { searchWithRipgrepDetailed } from "./ripgrepSearcher.js";
import { applyLocalEmbeddingsAndReranking } from "./semanticReranker.js";
import { retrieveFromSqliteIndex } from "./sqliteCandidateRetriever.js";
import type { RetrievalCandidate, RetrievalOptions, RetrievalResult } from "./types.js";

export interface HybridRetrieverDependencies {
  readonly getRoots: () => readonly WorkspaceRoot[];
  readonly getScannerSettings: () => ScannerSettings;
  readonly getRepository: () => HiveIndexRepository | undefined;
  readonly logger: Logger;
  readonly rgBinaryPath?: string;
  readonly baseDistDir?: string;
}

/**
 * Deterministic hybrid code retrieval engine combining Ripgrep workspace search,
 * SQLite FTS5 full-text search, Tree-sitter symbol index, and cross-file relationships.
 */
export class HybridRetriever {
  private readonly getRoots: () => readonly WorkspaceRoot[];
  private readonly getScannerSettings: () => ScannerSettings;
  private readonly getRepository: () => HiveIndexRepository | undefined;
  private readonly logger: Logger;
  private readonly rgBinaryPath: string | undefined;
  private readonly baseDistDir: string | undefined;

  constructor(deps: HybridRetrieverDependencies) {
    this.getRoots = deps.getRoots;
    this.getScannerSettings = deps.getScannerSettings;
    this.getRepository = deps.getRepository;
    this.logger = deps.logger.child("retrieval");
    this.rgBinaryPath = deps.rgBinaryPath;
    this.baseDistDir = deps.baseDistDir;
  }

  async retrieve(rawQuery: string, options: RetrievalOptions = {}): Promise<RetrievalResult> {
    const startMs = Date.now();
    const query = normalizeQueryText(rawQuery, classifyQueryIntent);
    const isCancelled = (): boolean =>
      (options.signal?.aborted ?? false) || (options.cancellationToken?.isCancellationRequested ?? false);

    if (query.normalized.length === 0) {
      const formattedContext = formatEvidenceContext(query, [], true, "Query is empty.");
      return {
        query,
        evidence: [],
        insufficientEvidence: true,
        insufficiencyReason: "Query is empty.",
        totalCandidatesFound: 0,
        deduplicatedCount: 0,
        totalTokens: 0,
        durationMs: Math.max(0, Date.now() - startMs),
        formattedContext,
      };
    }

    if (isCancelled()) {
      const reason = "Retrieval was cancelled before execution.";
      return {
        query,
        evidence: [],
        insufficientEvidence: true,
        insufficiencyReason: reason,
        totalCandidatesFound: 0,
        deduplicatedCount: 0,
        totalTokens: 0,
        durationMs: Math.max(0, Date.now() - startMs),
        formattedContext: formatEvidenceContext(query, [], true, reason),
        warnings: [reason],
      };
    }

    const roots = this.getRoots();
    const scannerSettings = this.getScannerSettings();
    const repository = this.getRepository();
    const includeDependencies = options.includeDependencies ?? true;
    const strategy = options.strategy ?? "hybrid";
    const useSqliteChannel = strategy !== "ripgrep";
    const useRipgrepChannel =
      strategy === "hybrid" ||
      strategy === "ripgrep" ||
      strategy === "hybrid_embeddings" ||
      strategy === "hybrid_rerank" ||
      strategy === "hybrid_embeddings_rerank";
    const useLocalEmbeddings =
      options.useLocalEmbeddings ??
      (strategy === "hybrid_embeddings" || strategy === "hybrid_embeddings_rerank");
    const useReranking =
      options.useReranking ??
      (strategy === "hybrid_rerank" || strategy === "hybrid_embeddings_rerank");
    const warnings: string[] = [];

    let sqliteCandidates: readonly RetrievalCandidate[] = [];
    if (useSqliteChannel && repository !== undefined && !repository.isClosed()) {
      try {
        const rawSqlite = retrieveFromSqliteIndex({
          repository,
          query,
          scannerSettings,
          includeDependencies,
          roots,
        });
        if (strategy === "fts5") {
          sqliteCandidates = rawSqlite.filter((c) => c.method === "fts5");
        } else if (strategy === "structural") {
          sqliteCandidates = rawSqlite.filter(
            (c) => c.method === "symbol_index" || c.method === "relationship" || c.method === "file_path"
          );
        } else {
          sqliteCandidates = rawSqlite;
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        this.logger.warn("SQLite candidate retrieval failed; continuing with Ripgrep", { message: msg });
        warnings.push(`SQLite retrieval failed: ${msg}`);
      }
    }

    const rgOutput = useRipgrepChannel
      ? await searchWithRipgrepDetailed({
          roots,
          query,
          scannerSettings,
          logger: this.logger,
          ...(this.rgBinaryPath !== undefined ? { rgBinaryPath: this.rgBinaryPath } : {}),
          ...(this.baseDistDir !== undefined ? { baseDistDir: this.baseDistDir } : {}),
          ...(options.ripgrepTimeoutMs !== undefined ? { timeoutMs: options.ripgrepTimeoutMs } : {}),
          ...(options.ripgrepConcurrency !== undefined
            ? { maxConcurrency: options.ripgrepConcurrency }
            : {}),
          ...(options.signal !== undefined ? { signal: options.signal } : {}),
          ...(options.cancellationToken !== undefined
            ? { cancellationToken: options.cancellationToken }
            : {}),
        })
      : { candidates: [], diagnostics: [], cancelled: false };
    warnings.push(...rgOutput.diagnostics);

    if (isCancelled() || rgOutput.cancelled) {
      const reason = "Retrieval was cancelled.";
      return {
        query,
        evidence: [],
        insufficientEvidence: true,
        insufficiencyReason: reason,
        totalCandidatesFound: 0,
        deduplicatedCount: 0,
        totalTokens: 0,
        durationMs: Math.max(0, Date.now() - startMs),
        formattedContext: formatEvidenceContext(query, [], true, reason),
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    }

    const combined = [...sqliteCandidates, ...rgOutput.candidates];
    const deduped = rankAndDeduplicateCandidates(combined, query);
    const rankedCandidates = applyLocalEmbeddingsAndReranking({
      candidates: deduped.ranked,
      query,
      repository,
      useLocalEmbeddings,
      useReranking,
    });

    const assembled = await assembleContext(rankedCandidates, query, {
      ...(options.maxResults !== undefined ? { maxResults: options.maxResults } : {}),
      ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
      ...(options.maxSnippetLines !== undefined ? { maxSnippetLines: options.maxSnippetLines } : {}),
      ...(options.contextPaddingLines !== undefined
        ? { contextPaddingLines: options.contextPaddingLines }
        : {}),
      ...(options.maxResultsPerFile !== undefined
        ? { maxResultsPerFile: options.maxResultsPerFile }
        : {}),
      ...(options.minConfidenceScore !== undefined
        ? { minConfidenceScore: options.minConfidenceScore }
        : {}),
      ...(options.tokenEstimator !== undefined ? { tokenEstimator: options.tokenEstimator } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.cancellationToken !== undefined
        ? { cancellationToken: options.cancellationToken }
        : {}),
      logger: this.logger,
    });

    if (isCancelled() || (assembled.cancelled ?? false)) {
      const reason = "Retrieval was cancelled.";
      return {
        query,
        evidence: [],
        insufficientEvidence: true,
        insufficiencyReason: reason,
        totalCandidatesFound: 0,
        deduplicatedCount: 0,
        totalTokens: 0,
        durationMs: Math.max(0, Date.now() - startMs),
        formattedContext: formatEvidenceContext(query, [], true, reason),
        ...(warnings.length > 0 ? { warnings } : {}),
      };
    }

    const formattedContext = formatEvidenceContext(
      query,
      assembled.evidence,
      assembled.insufficientEvidence,
      assembled.insufficiencyReason
    );

    const durationMs = Math.max(0, Date.now() - startMs);
    this.logger.info("Completed hybrid code retrieval", {
      intent: query.intent,
      totalCandidatesFound: deduped.totalBeforeDeduplication,
      deduplicatedCount: deduped.deduplicatedCount,
      evidenceCount: assembled.evidence.length,
      totalTokens: assembled.totalTokens,
      insufficientEvidence: assembled.insufficientEvidence,
      warningCount: warnings.length,
      durationMs,
    });

    return {
      query,
      evidence: assembled.evidence,
      insufficientEvidence: assembled.insufficientEvidence,
      insufficiencyReason: assembled.insufficiencyReason,
      totalCandidatesFound: deduped.totalBeforeDeduplication,
      deduplicatedCount: deduped.deduplicatedCount,
      totalTokens: assembled.totalTokens,
      durationMs,
      formattedContext,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }
}
