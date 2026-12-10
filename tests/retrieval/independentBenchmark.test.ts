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
import benchmarkFixture from "../fixtures/independent-benchmark/benchmark-v1.json";
import { evaluateRetrievalBatch, type EvalQueryCase } from "./evalMetrics.js";

interface BenchmarkRepoFixture {
  readonly files: Readonly<Record<string, string>>;
  readonly queries: readonly EvalQueryCase[];
}

const tempDirs: string[] = [];

afterAll(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) =>
      fs.rm(dir, { recursive: true, force: true })
    )
  );
});

async function evaluateRepositoryFixture(
  repoKey: string,
  repoFixture: BenchmarkRepoFixture
) {
  const wsDir = await fs.mkdtemp(path.join(os.tmpdir(), `hive-ind-${repoKey}-ws-`));
  const dbDir = await fs.mkdtemp(path.join(os.tmpdir(), `hive-ind-${repoKey}-db-`));
  tempDirs.push(wsDir, dbDir);

  for (const [relPath, content] of Object.entries(repoFixture.files)) {
    const full = path.join(wsDir, relPath);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content, "utf8");
  }

  const logger = createLogger(`ind-bench-${repoKey}`, { write: () => undefined }, "warn");
  const dbPath = path.join(dbDir, "index.sqlite");
  const conn = openManagedSqliteDatabase({ dbPath, logger });
  const repo = new HiveIndexRepository(conn);
  const parser = new CodeParserService({ logger });
  const indexer = new PersistentIndexer({ repository: repo, parserService: parser, logger });

  const roots = [{ id: repoKey, name: repoKey, rootPath: wsDir }];
  const scan = await discoverWorkspaceFiles({ roots, settings: DEFAULT_SCANNER_SETTINGS, logger });
  await indexer.syncWorkspace(roots, scan.files);

  const retriever = new HybridRetriever({
    getRoots: () => roots,
    getScannerSettings: () => DEFAULT_SCANNER_SETTINGS,
    getRepository: () => repo,
    logger,
  });

  const evaluated: { readonly testCase: EvalQueryCase; readonly result: Awaited<ReturnType<HybridRetriever["retrieve"]>> }[] = [];
  for (const testCase of repoFixture.queries) {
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

  return { fileCount: scan.files.length, evaluated, summary };
}

describe("Phase C Controlled Multi-Project Fixture Benchmark (Hand-authored TS/React + Java/Spring Boot)", () => {
  it("evaluates retrieval across hand-authored controlled multi-file fixtures", async () => {
    const repos = benchmarkFixture.repositories as Readonly<Record<string, BenchmarkRepoFixture>>;
    const allEvaluated: { readonly testCase: EvalQueryCase; readonly result: Awaited<ReturnType<HybridRetriever["retrieve"]>> }[] = [];

    for (const [repoKey, fixture] of Object.entries(repos)) {
      const { fileCount, evaluated, summary } = await evaluateRepositoryFixture(repoKey, fixture);
      allEvaluated.push(...evaluated);
      console.info(
        `[Controlled Fixture: ${repoKey} (${benchmarkFixture.fixtureVersion}, files=${fileCount})] queries=${summary.totalQueries} | StrictP@5=${summary.strictPrecisionAt5.toFixed(3)} (OracleMax=${summary.oracleMaxStrictPrecisionAt5.toFixed(3)}, RetP@5=${summary.returnedPrecisionAt5.toFixed(3)}) | Recall@5=${summary.recallAt5.toFixed(3)} | Recall@10=${summary.recallAt10.toFixed(3)} | MRR=${summary.mrr.toFixed(3)} | nDCG@5=${summary.ndcgAt5.toFixed(3)} | nDCG@10=${summary.ndcgAt10.toFixed(3)} | MeanLatency=${summary.meanLatencyMs.toFixed(1)}ms | P95=${summary.p95LatencyMs}ms | MeanTokens=${summary.meanTokens.toFixed(1)} | Duplicates=${summary.duplicateWindows} | NegInsuff=${Math.round(summary.negativeInsufficientRate * summary.negativeQueries)}/${summary.negativeQueries}`
      );
      expect(summary.duplicateWindows).toBe(0);
      expect(summary.negativeInsufficientRate).toBe(1);
    }

    const combined = evaluateRetrievalBatch(allEvaluated);
    console.info(
      `[Controlled Fixture Combined (${benchmarkFixture.fixtureVersion})] queries=${combined.totalQueries} (pos=${combined.positiveQueries}, neg=${combined.negativeQueries}) | StrictP@5=${combined.strictPrecisionAt5.toFixed(3)} (OracleMax=${combined.oracleMaxStrictPrecisionAt5.toFixed(3)}, RetP@5=${combined.returnedPrecisionAt5.toFixed(3)}) | Recall@5=${combined.recallAt5.toFixed(3)} | Recall@10=${combined.recallAt10.toFixed(3)} | MRR=${combined.mrr.toFixed(3)} | nDCG@5=${combined.ndcgAt5.toFixed(3)} | nDCG@10=${combined.ndcgAt10.toFixed(3)} | MeanLatency=${combined.meanLatencyMs.toFixed(1)}ms | P95=${combined.p95LatencyMs}ms | MeanTokens=${combined.meanTokens.toFixed(1)} | Duplicates=${combined.duplicateWindows} | NegInsuff=${Math.round(combined.negativeInsufficientRate * combined.negativeQueries)}/${combined.negativeQueries}`
    );
    for (const cat of combined.byCategory) {
      console.info(
        `  [Controlled Fixture Cat: ${cat.category}] n=${cat.count} | StrictP@5=${cat.strictPrecisionAt5.toFixed(3)} | RetP@5=${cat.returnedPrecisionAt5.toFixed(3)} | R@5=${cat.recallAt5.toFixed(3)} | R@10=${cat.recallAt10.toFixed(3)} | MRR=${cat.mrr.toFixed(3)} | nDCG@5=${cat.ndcgAt5.toFixed(3)} | InsuffAcc=${cat.insufficientAccuracy.toFixed(2)}`
      );
    }

    expect(combined.totalQueries).toBe(30);
    expect(combined.duplicateWindows).toBe(0);
    expect(combined.negativeInsufficientRate).toBe(1);
    expect(combined.strictPrecisionAt5).toBeGreaterThanOrEqual(0.28);
    expect(combined.returnedPrecisionAt5).toBeGreaterThanOrEqual(0.55);
    expect(combined.recallAt5).toBeGreaterThanOrEqual(0.9);
    expect(combined.recallAt10).toBeGreaterThanOrEqual(0.9);
    expect(combined.mrr).toBeGreaterThanOrEqual(0.9);
    expect(combined.ndcgAt5).toBeGreaterThanOrEqual(0.9);
  }, 45_000);
});
