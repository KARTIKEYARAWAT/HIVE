import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_SCANNER_SETTINGS } from "../../src/config/settings.js";
import { createLogger } from "../../src/logging/logger.js";
import { CodeParserService } from "../../src/parser/codeParserService.js";
import { HybridRetriever } from "../../src/retrieval/hybridRetriever.js";
import { HiveIndexRepository } from "../../src/storage/hiveIndexRepository.js";
import { PersistentIndexer } from "../../src/storage/persistentIndexer.js";
import { openManagedSqliteDatabase } from "../../src/storage/sqliteDatabase.js";
import { discoverWorkspaceFiles } from "../../src/workspace/workspaceDiscovery.js";
import externalProvenance from "../fixtures/external-repos/PROVENANCE.json";
import externalQueries from "../fixtures/external-repos/queries.json";
import { evaluateRetrievalBatch, type EvalQueryCase } from "./evalMetrics.js";

const tempDirs: string[] = [];

afterAll(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) =>
      fs.rm(dir, { recursive: true, force: true })
    )
  );
});

async function evaluateExternalRepo(repoKey: "zustand" | "spring-petclinic") {
  const repoDir = path.resolve("tests/fixtures/external-repos", repoKey);
  const dbDir = await fs.mkdtemp(path.join(os.tmpdir(), `hive-ext-${repoKey}-db-`));
  tempDirs.push(dbDir);

  const logger = createLogger(`ext-bench-${repoKey}`, { write: () => undefined }, "warn");
  const dbPath = path.join(dbDir, "external.sqlite");
  const conn = openManagedSqliteDatabase({ dbPath, logger });
  const repo = new HiveIndexRepository(conn);
  const parser = new CodeParserService({ logger });
  const indexer = new PersistentIndexer({ repository: repo, parserService: parser, logger });

  const roots = [{ id: repoKey, name: repoKey, rootPath: repoDir }];
  const scan = await discoverWorkspaceFiles({
    roots,
    settings: DEFAULT_SCANNER_SETTINGS,
    logger,
  });
  await indexer.syncWorkspace(roots, scan.files);

  const retriever = new HybridRetriever({
    getRoots: () => roots,
    getScannerSettings: () => DEFAULT_SCANNER_SETTINGS,
    getRepository: () => repo,
    logger,
  });

  const cases = externalQueries.repositories[repoKey] as readonly EvalQueryCase[];
  const evaluated: {
    readonly testCase: EvalQueryCase;
    readonly result: Awaited<ReturnType<HybridRetriever["retrieve"]>>;
  }[] = [];

  for (const testCase of cases) {
    const result = await retriever.retrieve(testCase.query, {
      maxResults: 10,
      maxTokens: 4000,
      ripgrepTimeoutMs: 6000,
    });
    evaluated.push({ testCase, result });
  }

  const summary = evaluateRetrievalBatch(evaluated);
  parser.dispose();
  repo.close();

  return {
    fileCount: scan.files.length,
    meta: externalProvenance.repositories[repoKey],
    evaluated,
    summary,
  };
}

describe("Phase 2 Real External Repository Benchmark (pmndrs/zustand + spring-projects/spring-petclinic)", () => {
  it("evaluates offline retrieval quality across pinned external OSS repositories", async () => {
    const repoKeys: readonly ("zustand" | "spring-petclinic")[] = [
      "zustand",
      "spring-petclinic",
    ];
    const allEvaluated: {
      readonly testCase: EvalQueryCase;
      readonly result: Awaited<ReturnType<HybridRetriever["retrieve"]>>;
    }[] = [];

    for (const repoKey of repoKeys) {
      const { fileCount, meta, evaluated, summary } = await evaluateExternalRepo(repoKey);
      allEvaluated.push(...evaluated);
      console.info(
        `[External OSS: ${repoKey}@${meta.commitSha.slice(0, 8)} (${meta.license}, indexedFiles=${fileCount})] queries=${summary.totalQueries} (pos=${summary.positiveQueries}, neg=${summary.negativeQueries}) | StrictP@5=${summary.strictPrecisionAt5.toFixed(3)} (OracleMax=${summary.oracleMaxStrictPrecisionAt5.toFixed(3)}, RetP@5=${summary.returnedPrecisionAt5.toFixed(3)}) | Recall@5=${summary.recallAt5.toFixed(3)} | Recall@10=${summary.recallAt10.toFixed(3)} | MRR=${summary.mrr.toFixed(3)} | nDCG@5=${summary.ndcgAt5.toFixed(3)} | nDCG@10=${summary.ndcgAt10.toFixed(3)} | MeanLatency=${summary.meanLatencyMs.toFixed(1)}ms | P95=${summary.p95LatencyMs}ms | MeanTokens=${summary.meanTokens.toFixed(1)} | Duplicates=${summary.duplicateWindows} | NegInsuff=${Math.round(summary.negativeInsufficientRate * summary.negativeQueries)}/${summary.negativeQueries}`
      );
      expect(fileCount).toBeGreaterThanOrEqual(15);
      expect(summary.duplicateWindows).toBe(0);
    }

    const combined = evaluateRetrievalBatch(allEvaluated);
    console.info(
      `[External OSS Combined (${externalProvenance.version})] queries=${combined.totalQueries} (pos=${combined.positiveQueries}, neg=${combined.negativeQueries}) | StrictP@5=${combined.strictPrecisionAt5.toFixed(3)} (OracleMax=${combined.oracleMaxStrictPrecisionAt5.toFixed(3)}, RetP@5=${combined.returnedPrecisionAt5.toFixed(3)}) | Recall@5=${combined.recallAt5.toFixed(3)} | Recall@10=${combined.recallAt10.toFixed(3)} | MRR=${combined.mrr.toFixed(3)} | nDCG@5=${combined.ndcgAt5.toFixed(3)} | nDCG@10=${combined.ndcgAt10.toFixed(3)} | MeanLatency=${combined.meanLatencyMs.toFixed(1)}ms | P95=${combined.p95LatencyMs}ms | MeanTokens=${combined.meanTokens.toFixed(1)} | Duplicates=${combined.duplicateWindows} | NegInsuff=${Math.round(combined.negativeInsufficientRate * combined.negativeQueries)}/${combined.negativeQueries}`
    );
    for (const cat of combined.byCategory) {
      console.info(
        `  [External OSS Cat: ${cat.category}] n=${cat.count} | StrictP@5=${cat.strictPrecisionAt5.toFixed(3)} | RetP@5=${cat.returnedPrecisionAt5.toFixed(3)} | R@5=${cat.recallAt5.toFixed(3)} | R@10=${cat.recallAt10.toFixed(3)} | MRR=${cat.mrr.toFixed(3)} | nDCG@5=${cat.ndcgAt5.toFixed(3)} | InsuffAcc=${cat.insufficientAccuracy.toFixed(2)}`
      );
    }

    expect(combined.totalQueries).toBe(33);
    expect(combined.duplicateWindows).toBe(0);
    expect(combined.negativeInsufficientRate).toBe(1);
    expect(combined.strictPrecisionAt5).toBeGreaterThanOrEqual(0.28);
    expect(combined.returnedPrecisionAt5).toBeGreaterThanOrEqual(0.45);
    expect(combined.recallAt5).toBeGreaterThanOrEqual(0.9);
    expect(combined.recallAt10).toBeGreaterThanOrEqual(0.92);
    expect(combined.mrr).toBeGreaterThanOrEqual(0.9);
    expect(combined.ndcgAt5).toBeGreaterThanOrEqual(0.88);
  }, 45_000);
});
