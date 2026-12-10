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
import { EVALUATION_CORPUS_FILES, RETRIEVAL_EVAL_DATASET } from "./evalDataset.js";
import { evaluateRetrievalBatch } from "./evalMetrics.js";

const tempDirs: string[] = [];

afterAll(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) =>
      fs.rm(dir, { recursive: true, force: true })
    )
  );
});

describe("Phase 04 Synthetic Regression Retrieval Evaluation (50-question corpus)", () => {
  it("measures strict Precision@5, Recall@5, Recall@10, MRR, nDCG@5/10, and per-category breakdown", async () => {
    const wsDir = await fs.mkdtemp(path.join(os.tmpdir(), "hive-eval-ws-"));
    const dbDir = await fs.mkdtemp(path.join(os.tmpdir(), "hive-eval-db-"));
    tempDirs.push(wsDir, dbDir);

    for (const [relPath, content] of Object.entries(EVALUATION_CORPUS_FILES)) {
      const fullPath = path.join(wsDir, relPath);
      await fs.mkdir(path.dirname(fullPath), { recursive: true });
      await fs.writeFile(fullPath, content);
    }

    const logger = createLogger("test-eval", { write: () => undefined }, "warn");
    const dbPath = path.join(dbDir, "eval.sqlite");
    const conn = openManagedSqliteDatabase({ dbPath, logger });
    const repo = new HiveIndexRepository(conn);
    const parser = new CodeParserService({ logger });
    const indexer = new PersistentIndexer({ repository: repo, parserService: parser, logger });

    const roots = [{ id: "eval", name: "EvalRepo", rootPath: wsDir }];
    const scan = await discoverWorkspaceFiles({ roots, settings: DEFAULT_SCANNER_SETTINGS, logger });
    await indexer.syncWorkspace(roots, scan.files);

    const retriever = new HybridRetriever({
      getRoots: () => roots,
      getScannerSettings: () => DEFAULT_SCANNER_SETTINGS,
      getRepository: () => repo,
      logger,
    });

    const evaluated = [];
    for (const testCase of RETRIEVAL_EVAL_DATASET) {
      const result = await retriever.retrieve(testCase.query, { maxResults: 10, maxTokens: 4000 });
      evaluated.push({ testCase, result });
    }

    const summary = evaluateRetrievalBatch(evaluated);

    console.info(
      `[Synthetic Regression Eval] queries=${summary.totalQueries} (pos=${summary.positiveQueries}, neg=${summary.negativeQueries}) | StrictP@5=${summary.strictPrecisionAt5.toFixed(3)} (OracleMax=${summary.oracleMaxStrictPrecisionAt5.toFixed(3)}, RetP@5=${summary.returnedPrecisionAt5.toFixed(3)}) | Recall@5=${summary.recallAt5.toFixed(3)} | Recall@10=${summary.recallAt10.toFixed(3)} | MRR=${summary.mrr.toFixed(3)} | nDCG@5=${summary.ndcgAt5.toFixed(3)} | nDCG@10=${summary.ndcgAt10.toFixed(3)} | MeanLatency=${summary.meanLatencyMs.toFixed(1)}ms | P95Latency=${summary.p95LatencyMs}ms | MeanTokens=${summary.meanTokens.toFixed(1)} | Duplicates=${summary.duplicateWindows} | NegInsufficient=${Math.round(summary.negativeInsufficientRate * summary.negativeQueries)}/${summary.negativeQueries}`
    );
    for (const cat of summary.byCategory) {
      console.info(
        `  [Synthetic Cat: ${cat.category}] n=${cat.count} | StrictP@5=${cat.strictPrecisionAt5.toFixed(3)} | R@5=${cat.recallAt5.toFixed(3)} | R@10=${cat.recallAt10.toFixed(3)} | MRR=${cat.mrr.toFixed(3)} | nDCG@5=${cat.ndcgAt5.toFixed(3)} | InsuffAcc=${cat.insufficientAccuracy.toFixed(2)}`
      );
    }

    expect(RETRIEVAL_EVAL_DATASET.length).toBeGreaterThanOrEqual(40);
    expect(summary.duplicateWindows).toBe(0);
    expect(summary.strictPrecisionAt5).toBeGreaterThanOrEqual(0.22);
    expect(summary.returnedPrecisionAt5).toBeGreaterThanOrEqual(0.8);
    expect(summary.recallAt5).toBeGreaterThanOrEqual(0.95);
    expect(summary.recallAt10).toBeGreaterThanOrEqual(0.95);
    expect(summary.mrr).toBeGreaterThanOrEqual(0.95);
    expect(summary.ndcgAt5).toBeGreaterThanOrEqual(0.95);
    expect(summary.negativeInsufficientRate).toBe(1);

    parser.dispose();
    repo.close();
  }, 30_000);
});
