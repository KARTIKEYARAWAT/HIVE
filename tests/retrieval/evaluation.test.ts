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

const tempDirs: string[] = [];

afterAll(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) =>
      fs.rm(dir, { recursive: true, force: true })
    )
  );
});

describe("Phase 04 Hybrid Retrieval Evaluation (44-question dataset)", () => {
  it("measures Precision@5, Recall@5, Recall@10, MRR, latency, context size, and duplicates", async () => {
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

    const positiveCases = RETRIEVAL_EVAL_DATASET.filter((c) => c.expectedPaths.length > 0);
    const negativeCases = RETRIEVAL_EVAL_DATASET.filter((c) => c.expectedPaths.length === 0);

    let sumPrecisionAt5 = 0;
    let sumRecallAt5 = 0;
    let sumRecallAt10 = 0;
    let sumReciprocalRank = 0;
    let totalContextTokens = 0;
    let duplicateCount = 0;
    const latenciesMs: number[] = [];

    for (const testCase of positiveCases) {
      const result = await retriever.retrieve(testCase.query, { maxResults: 10, maxTokens: 4000 });
      latenciesMs.push(result.durationMs);
      totalContextTokens += result.totalTokens;

      const seenRanges = new Set<string>();
      for (const item of result.evidence) {
        const key = `${item.relativePath}:${item.startLine}-${item.endLine}`;
        if (seenRanges.has(key)) {
          duplicateCount += 1;
        }
        seenRanges.add(key);
      }

      const expectedSet = new Set(testCase.expectedPaths);
      const top5Paths = result.evidence.slice(0, 5).map((e) => e.relativePath);
      const top10Paths = result.evidence.slice(0, 10).map((e) => e.relativePath);

      const hitsIn5 = top5Paths.filter((p) => expectedSet.has(p)).length;
      const uniqueHitsIn5 = new Set(top5Paths.filter((p) => expectedSet.has(p))).size;
      const uniqueHitsIn10 = new Set(top10Paths.filter((p) => expectedSet.has(p))).size;

      const denom5 = Math.min(5, Math.max(1, result.evidence.length));
      sumPrecisionAt5 += hitsIn5 / denom5;
      sumRecallAt5 += uniqueHitsIn5 / expectedSet.size;
      sumRecallAt10 += uniqueHitsIn10 / expectedSet.size;

      const firstRelevantIdx = result.evidence.findIndex((e) => expectedSet.has(e.relativePath));
      if (firstRelevantIdx !== -1) {
        sumReciprocalRank += 1 / (firstRelevantIdx + 1);
      }
    }

    let negativeCorrectCount = 0;
    for (const negCase of negativeCases) {
      const result = await retriever.retrieve(negCase.query, { maxResults: 10, maxTokens: 4000 });
      latenciesMs.push(result.durationMs);
      if (result.insufficientEvidence) {
        negativeCorrectCount += 1;
      }
    }

    const nPos = positiveCases.length;
    const precisionAt5 = sumPrecisionAt5 / nPos;
    const recallAt5 = sumRecallAt5 / nPos;
    const recallAt10 = sumRecallAt10 / nPos;
    const mrr = sumReciprocalRank / nPos;
    const meanTokens = totalContextTokens / nPos;
    const sortedLatencies = [...latenciesMs].sort((a, b) => a - b);
    const meanLatencyMs = latenciesMs.reduce((a, b) => a + b, 0) / latenciesMs.length;
    const p95LatencyMs = sortedLatencies[Math.floor(sortedLatencies.length * 0.95)] ?? 0;

    console.info(
      `[Phase04 Eval] queries=${RETRIEVAL_EVAL_DATASET.length} (pos=${nPos}, neg=${negativeCases.length}) | Precision@5=${precisionAt5.toFixed(3)} | Recall@5=${recallAt5.toFixed(3)} | Recall@10=${recallAt10.toFixed(3)} | MRR=${mrr.toFixed(3)} | MeanLatency=${meanLatencyMs.toFixed(1)}ms | P95Latency=${p95LatencyMs}ms | MeanTokens=${meanTokens.toFixed(1)} | Duplicates=${duplicateCount} | NegInsufficient=${negativeCorrectCount}/${negativeCases.length}`
    );

    expect(RETRIEVAL_EVAL_DATASET.length).toBeGreaterThanOrEqual(40);
    expect(duplicateCount).toBe(0);
    expect(recallAt5).toBeGreaterThanOrEqual(0.85);
    expect(recallAt10).toBeGreaterThanOrEqual(0.9);
    expect(mrr).toBeGreaterThanOrEqual(0.8);
    expect(negativeCorrectCount).toBe(negativeCases.length);

    parser.dispose();
    repo.close();
  });
});
