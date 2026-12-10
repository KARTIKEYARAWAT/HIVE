import type { RetrievalResult } from "../../src/retrieval/types.js";

export interface EvalQueryCase {
  readonly id: string;
  readonly query: string;
  readonly category: string;
  /** Expected relative POSIX paths (empty for negative/out-of-scope queries). */
  readonly expectedPaths: readonly string[];
}

export interface CategoryMetricsSummary {
  readonly category: string;
  readonly count: number;
  readonly strictPrecisionAt5: number;
  readonly returnedPrecisionAt5: number;
  readonly recallAt5: number;
  readonly recallAt10: number;
  readonly mrr: number;
  readonly ndcgAt5: number;
  readonly ndcgAt10: number;
  readonly insufficientAccuracy: number;
  readonly meanLatencyMs: number;
}

export interface OverallEvalSummary {
  readonly totalQueries: number;
  readonly positiveQueries: number;
  readonly negativeQueries: number;
  readonly strictPrecisionAt5: number;
  readonly returnedPrecisionAt5: number;
  readonly oracleMaxStrictPrecisionAt5: number;
  readonly recallAt5: number;
  readonly recallAt10: number;
  readonly mrr: number;
  readonly ndcgAt5: number;
  readonly ndcgAt10: number;
  readonly negativeInsufficientRate: number;
  readonly meanLatencyMs: number;
  readonly p95LatencyMs: number;
  readonly meanTokens: number;
  readonly duplicateWindows: number;
  readonly byCategory: readonly CategoryMetricsSummary[];
}

function log2(n: number): number {
  return Math.log(n) / Math.LN2;
}

/**
 * Computes deduplicated file-level nDCG@k so repeated snippets from the same
 * relevant file do not artificially inflate discounted cumulative gain.
 */
export function computeFileNdcgAtK(
  rankedPaths: readonly string[],
  expectedSet: ReadonlySet<string>,
  k: number
): number {
  if (expectedSet.size === 0 || k <= 0) {
    return 0;
  }

  let dcg = 0;
  const seenRelevant = new Set<string>();
  const topK = rankedPaths.slice(0, k);
  for (let i = 0; i < topK.length; i += 1) {
    const p = topK[i];
    if (p !== undefined && expectedSet.has(p) && !seenRelevant.has(p)) {
      seenRelevant.add(p);
      dcg += 1 / log2(i + 2);
    }
  }

  let idcg = 0;
  const idealHits = Math.min(k, expectedSet.size);
  for (let i = 0; i < idealHits; i += 1) {
    idcg += 1 / log2(i + 2);
  }

  return idcg > 0 ? dcg / idcg : 0;
}

export function evaluateRetrievalBatch(
  cases: readonly { readonly testCase: EvalQueryCase; readonly result: RetrievalResult }[]
): OverallEvalSummary {
  let duplicateWindows = 0;
  const latenciesMs: number[] = [];

  const catBuckets = new Map<
    string,
    {
      count: number;
      posCount: number;
      negCount: number;
      sumP5: number;
      sumRetP5: number;
      sumR5: number;
      sumR10: number;
      sumMrr: number;
      sumNdcg5: number;
      sumNdcg10: number;
      negCorrect: number;
      sumLatency: number;
    }
  >();

  let posCount = 0;
  let negCount = 0;
  let sumP5 = 0;
  let sumRetP5 = 0;
  let sumOracleMaxP5 = 0;
  let sumR5 = 0;
  let sumR10 = 0;
  let sumMrr = 0;
  let sumNdcg5 = 0;
  let sumNdcg10 = 0;
  let negCorrect = 0;
  let totalPosTokens = 0;

  for (const { testCase, result } of cases) {
    latenciesMs.push(result.durationMs);

    const seenRanges = new Set<string>();
    for (const item of result.evidence) {
      const key = `${item.relativePath}:${item.startLine}-${item.endLine}`;
      if (seenRanges.has(key)) {
        duplicateWindows += 1;
      }
      seenRanges.add(key);
    }

    const bucket = catBuckets.get(testCase.category) ?? {
      count: 0,
      posCount: 0,
      negCount: 0,
      sumP5: 0,
      sumRetP5: 0,
      sumR5: 0,
      sumR10: 0,
      sumMrr: 0,
      sumNdcg5: 0,
      sumNdcg10: 0,
      negCorrect: 0,
      sumLatency: 0,
    };
    bucket.count += 1;
    bucket.sumLatency += result.durationMs;

    if (testCase.expectedPaths.length === 0) {
      negCount += 1;
      bucket.negCount += 1;
      if (result.insufficientEvidence) {
        negCorrect += 1;
        bucket.negCorrect += 1;
      }
      catBuckets.set(testCase.category, bucket);
      continue;
    }

    posCount += 1;
    bucket.posCount += 1;
    totalPosTokens += result.totalTokens;

    const expectedSet = new Set(testCase.expectedPaths);
    const rankedPaths = result.evidence.map((e) => e.relativePath);
    const top5Paths = rankedPaths.slice(0, 5);
    const top10Paths = rankedPaths.slice(0, 10);

    // Strict Precision@5: always divide by k = 5 (unique relevant files in top 5 / 5)
    // Returned Precision@5: unique relevant files in top 5 / unique returned files in top 5
    const uniqueTop5 = new Set(top5Paths);
    const uniqueHitsIn5 = new Set(top5Paths.filter((p) => expectedSet.has(p))).size;
    const uniqueHitsIn10 = new Set(top10Paths.filter((p) => expectedSet.has(p))).size;

    const p5 = uniqueHitsIn5 / 5;
    const retP5 = uniqueTop5.size > 0 ? uniqueHitsIn5 / uniqueTop5.size : 0;
    const r5 = uniqueHitsIn5 / expectedSet.size;
    const r10 = uniqueHitsIn10 / expectedSet.size;
    const firstIdx = rankedPaths.findIndex((p) => expectedSet.has(p));
    const mrrVal = firstIdx !== -1 ? 1 / (firstIdx + 1) : 0;
    const ndcg5 = computeFileNdcgAtK(rankedPaths, expectedSet, 5);
    const ndcg10 = computeFileNdcgAtK(rankedPaths, expectedSet, 10);

    sumP5 += p5;
    sumRetP5 += retP5;
    sumOracleMaxP5 += Math.min(5, expectedSet.size) / 5;
    sumR5 += r5;
    sumR10 += r10;
    sumMrr += mrrVal;
    sumNdcg5 += ndcg5;
    sumNdcg10 += ndcg10;

    bucket.sumP5 += p5;
    bucket.sumRetP5 += retP5;
    bucket.sumR5 += r5;
    bucket.sumR10 += r10;
    bucket.sumMrr += mrrVal;
    bucket.sumNdcg5 += ndcg5;
    bucket.sumNdcg10 += ndcg10;

    catBuckets.set(testCase.category, bucket);
  }

  const byCategory: CategoryMetricsSummary[] = Array.from(catBuckets.entries()).map(
    ([category, b]) => {
      const denom = Math.max(1, b.posCount);
      return {
        category,
        count: b.count,
        strictPrecisionAt5: b.posCount > 0 ? b.sumP5 / denom : 0,
        returnedPrecisionAt5: b.posCount > 0 ? b.sumRetP5 / denom : 0,
        recallAt5: b.posCount > 0 ? b.sumR5 / denom : 0,
        recallAt10: b.posCount > 0 ? b.sumR10 / denom : 0,
        mrr: b.posCount > 0 ? b.sumMrr / denom : 0,
        ndcgAt5: b.posCount > 0 ? b.sumNdcg5 / denom : 0,
        ndcgAt10: b.posCount > 0 ? b.sumNdcg10 / denom : 0,
        insufficientAccuracy: b.negCount > 0 ? b.negCorrect / b.negCount : 0,
        meanLatencyMs: b.sumLatency / Math.max(1, b.count),
      };
    }
  );

  const sortedLatencies = [...latenciesMs].sort((a, b) => a - b);
  const posDenom = Math.max(1, posCount);
  const negDenom = Math.max(1, negCount);

  return {
    totalQueries: cases.length,
    positiveQueries: posCount,
    negativeQueries: negCount,
    strictPrecisionAt5: sumP5 / posDenom,
    returnedPrecisionAt5: sumRetP5 / posDenom,
    oracleMaxStrictPrecisionAt5: sumOracleMaxP5 / posDenom,
    recallAt5: sumR5 / posDenom,
    recallAt10: sumR10 / posDenom,
    mrr: sumMrr / posDenom,
    ndcgAt5: sumNdcg5 / posDenom,
    ndcgAt10: sumNdcg10 / posDenom,
    negativeInsufficientRate: negCount > 0 ? negCorrect / negDenom : 0,
    meanLatencyMs: latenciesMs.reduce((a, b) => a + b, 0) / Math.max(1, latenciesMs.length),
    p95LatencyMs: sortedLatencies[Math.floor(sortedLatencies.length * 0.95)] ?? 0,
    meanTokens: totalPosTokens / posDenom,
    duplicateWindows,
    byCategory,
  };
}
