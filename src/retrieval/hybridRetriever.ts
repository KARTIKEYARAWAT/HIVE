import type { ScannerSettings } from "../contracts/messages.js";
import type { Logger } from "../logging/logger.js";
import type { HiveIndexRepository } from "../storage/hiveIndexRepository.js";
import type { WorkspaceRoot } from "../workspace/types.js";
import { assembleContext } from "./contextAssembler.js";
import { formatEvidenceContext } from "./evidenceFormatter.js";
import { classifyQueryIntent } from "./queryClassifier.js";
import { normalizeQueryText } from "./queryNormalizer.js";
import { rankAndDeduplicateCandidates } from "./rankingAndDeduplication.js";
import { searchWithRipgrep } from "./ripgrepSearcher.js";
import { retrieveFromSqliteIndex } from "./sqliteCandidateRetriever.js";
import type { RetrievalOptions, RetrievalResult } from "./types.js";

export interface HybridRetrieverDependencies {
  readonly getRoots: () => readonly WorkspaceRoot[];
  readonly getScannerSettings: () => ScannerSettings;
  readonly getRepository: () => HiveIndexRepository | undefined;
  readonly logger: Logger;
  readonly rgBinaryPath?: string;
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

  constructor(deps: HybridRetrieverDependencies) {
    this.getRoots = deps.getRoots;
    this.getScannerSettings = deps.getScannerSettings;
    this.getRepository = deps.getRepository;
    this.logger = deps.logger.child("retrieval");
    this.rgBinaryPath = deps.rgBinaryPath;
  }

  async retrieve(rawQuery: string, options: RetrievalOptions = {}): Promise<RetrievalResult> {
    const startMs = Date.now();
    const query = normalizeQueryText(rawQuery, classifyQueryIntent);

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

    const roots = this.getRoots();
    const scannerSettings = this.getScannerSettings();
    const repository = this.getRepository();
    const includeDependencies = options.includeDependencies ?? true;

    const sqliteCandidates =
      repository !== undefined && !repository.isClosed()
        ? retrieveFromSqliteIndex({
            repository,
            query,
            scannerSettings,
            includeDependencies,
          })
        : [];

    const rgCandidates = await searchWithRipgrep({
      roots,
      query,
      scannerSettings,
      logger: this.logger,
      ...(this.rgBinaryPath !== undefined ? { rgBinaryPath: this.rgBinaryPath } : {}),
      ...(options.ripgrepTimeoutMs !== undefined ? { timeoutMs: options.ripgrepTimeoutMs } : {}),
    });

    const combined = [...sqliteCandidates, ...rgCandidates];
    const deduped = rankAndDeduplicateCandidates(combined, query);

    const assembled = await assembleContext(deduped.ranked, query, {
      ...(options.maxResults !== undefined ? { maxResults: options.maxResults } : {}),
      ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
      ...(options.maxSnippetLines !== undefined ? { maxSnippetLines: options.maxSnippetLines } : {}),
      ...(options.contextPaddingLines !== undefined
        ? { contextPaddingLines: options.contextPaddingLines }
        : {}),
      ...(options.minConfidenceScore !== undefined
        ? { minConfidenceScore: options.minConfidenceScore }
        : {}),
      logger: this.logger,
    });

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
    };
  }
}
