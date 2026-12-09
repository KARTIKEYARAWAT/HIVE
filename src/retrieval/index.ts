export { assembleContext, estimateTokens, type ContextAssemblyOptions } from "./contextAssembler.js";
export { formatEvidenceContext } from "./evidenceFormatter.js";
export { HybridRetriever, type HybridRetrieverDependencies } from "./hybridRetriever.js";
export { classifyQueryIntent } from "./queryClassifier.js";
export {
  extractQuotedPhrases,
  normalizeQueryText,
  splitIdentifierParts,
} from "./queryNormalizer.js";
export {
  rankAndDeduplicateCandidates,
  type DeduplicationResult,
} from "./rankingAndDeduplication.js";
export {
  resolveRipgrepBinary,
  resolveRipgrepBinaryWithDiagnostics,
  searchWithRipgrep,
  searchWithRipgrepDetailed,
  type RipgrepBinaryResolution,
  type RipgrepBinarySource,
  type RipgrepSearchOptions,
  type RipgrepSearchOutput,
} from "./ripgrepSearcher.js";
export { retrieveFromSqliteIndex } from "./sqliteCandidateRetriever.js";
export type {
  CancellationTokenLike,
  NormalizedQuery,
  QueryIntent,
  RetrievalCandidate,
  RetrievalMethod,
  RetrievalOptions,
  RetrievalResult,
  RetrievedEvidence,
  TokenEstimator,
} from "./types.js";
