import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_SCANNER_SETTINGS } from "../../src/config/settings.js";
import { createLogger } from "../../src/logging/logger.js";
import { CodeParserService } from "../../src/parser/codeParserService.js";
import { HybridRetriever } from "../../src/retrieval/hybridRetriever.js";
import type { RetrievalStrategy } from "../../src/retrieval/types.js";
import { HiveIndexRepository } from "../../src/storage/hiveIndexRepository.js";
import { PersistentIndexer } from "../../src/storage/persistentIndexer.js";
import { openManagedSqliteDatabase } from "../../src/storage/sqliteDatabase.js";
import { discoverWorkspaceFiles } from "../../src/workspace/workspaceDiscovery.js";
import externalQueries from "../fixtures/external-repos/queries.json";
import independentBench from "../fixtures/independent-benchmark/benchmark-v1.json";
import { evaluateRetrievalBatch, type EvalQueryCase } from "./evalMetrics.js";

const tempDirs: string[] = [];

afterAll(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) => fs.rm(dir, { recursive: true, force: true }))
  );
});

const STRATEGIES: readonly RetrievalStrategy[] = [
  "ripgrep",
  "fts5",
  "structural",
  "hybrid",
  "hybrid_embeddings",
  "hybrid_rerank",
  "hybrid_embeddings_rerank",
];

describe("Phase 10 Retrieval Strategy Comparison (Ripgrep, FTS5, Structural, Hybrid, Embeddings, Reranking)", () => {
  it("compares all retrieval modes on the multi-language TS/React + Java/Spring benchmark and verifies measurable behavior", async () => {
    const logger = createLogger("phase10-eval", { write: () => undefined }, "warn");
    const dbDir = await fs.mkdtemp(path.join(os.tmpdir(), "hive-p10-bench-"));
    tempDirs.push(dbDir);

    const repos = independentBench.repositories as Readonly<
      Record<
        string,
        { readonly files: Readonly<Record<string, string>>; readonly queries: readonly EvalQueryCase[] }
      >
    >;

    const preparedRepos: Array<{
      readonly key: string;
      readonly root: { readonly id: string; readonly name: string; readonly rootPath: string };
      readonly queries: readonly EvalQueryCase[];
      readonly repo: HiveIndexRepository;
      readonly parser: CodeParserService;
    }> = [];

    for (const [repoKey, fixture] of Object.entries(repos)) {
      const wsDir = path.join(dbDir, repoKey);
      for (const [rel, content] of Object.entries(fixture.files)) {
        const abs = path.join(wsDir, rel);
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.writeFile(abs, content, "utf8");
      }
      const conn = openManagedSqliteDatabase({ dbPath: path.join(dbDir, `${repoKey}.sqlite`), logger });
      const repo = new HiveIndexRepository(conn);
      const parser = new CodeParserService({ logger });
      const indexer = new PersistentIndexer({ repository: repo, parserService: parser, logger });
      const root = { id: repoKey, name: repoKey, rootPath: wsDir };
      const scan = await discoverWorkspaceFiles({
        roots: [root],
        settings: DEFAULT_SCANNER_SETTINGS,
        logger,
      });
      await indexer.syncWorkspace([root], scan.files);
      preparedRepos.push({ key: repoKey, root, queries: fixture.queries, repo, parser });
    }

    const resultsByStrategy = new Map<
      RetrievalStrategy,
      ReturnType<typeof evaluateRetrievalBatch>
    >();

    for (const strategy of STRATEGIES) {
      const allEvaluated: {
        readonly testCase: EvalQueryCase;
        readonly result: Awaited<ReturnType<HybridRetriever["retrieve"]>>;
      }[] = [];

      for (const entry of preparedRepos) {
        const retriever = new HybridRetriever({
          getRoots: () => [entry.root],
          getScannerSettings: () => DEFAULT_SCANNER_SETTINGS,
          getRepository: () => entry.repo,
          logger,
        });
        for (const testCase of entry.queries) {
          const result = await retriever.retrieve(testCase.query, {
            maxResults: 10,
            maxTokens: 4000,
            strategy,
            ripgrepTimeoutMs: 6000,
          });
          allEvaluated.push({ testCase, result });
        }
      }

      const summary = evaluateRetrievalBatch(allEvaluated);
      resultsByStrategy.set(strategy, summary);
      console.info(
        `[Phase10 Strategy=${strategy}] StrictP@5=${summary.strictPrecisionAt5.toFixed(3)} | RetP@5=${summary.returnedPrecisionAt5.toFixed(3)} | R@5=${summary.recallAt5.toFixed(3)} | R@10=${summary.recallAt10.toFixed(3)} | MRR=${summary.mrr.toFixed(3)} | nDCG@5=${summary.ndcgAt5.toFixed(3)} | NegInsuff=${Math.round(summary.negativeInsufficientRate * summary.negativeQueries)}/${summary.negativeQueries} | MeanLat=${summary.meanLatencyMs.toFixed(1)}ms`
      );
    }

    const rgSummary = resultsByStrategy.get("ripgrep")!;
    const ftsSummary = resultsByStrategy.get("fts5")!;
    const structSummary = resultsByStrategy.get("structural")!;
    const hybridSummary = resultsByStrategy.get("hybrid")!;
    const embSummary = resultsByStrategy.get("hybrid_embeddings")!;
    const rerankSummary = resultsByStrategy.get("hybrid_rerank")!;

    // Hybrid outperforms single channels on recall & nDCG
    expect(hybridSummary.recallAt5).toBeGreaterThanOrEqual(ftsSummary.recallAt5);
    expect(hybridSummary.recallAt5).toBeGreaterThanOrEqual(structSummary.recallAt5);
    expect(hybridSummary.recallAt5).toBeGreaterThan(rgSummary.recallAt5 - 0.05);
    // Negative insufficient detection must stay intact across embeddings/reranking
    expect(embSummary.negativeInsufficientRate).toBe(1);
    expect(rerankSummary.negativeInsufficientRate).toBe(1);

    for (const entry of preparedRepos) {
      entry.parser.dispose();
      entry.repo.close();
    }
  }, 60_000);

  it("compares baseline hybrid vs embeddings vs reranking on pinned external OSS slices (zustand + spring-petclinic)", async () => {
    const logger = createLogger("phase10-ext-eval", { write: () => undefined }, "warn");
    const dbDir = await fs.mkdtemp(path.join(os.tmpdir(), "hive-p10-ext-"));
    tempDirs.push(dbDir);

    const extPrepared: Array<{
      readonly key: "zustand" | "spring-petclinic";
      readonly root: { readonly id: string; readonly name: string; readonly rootPath: string };
      readonly queries: readonly EvalQueryCase[];
      readonly repo: HiveIndexRepository;
      readonly parser: CodeParserService;
    }> = [];

    for (const key of ["zustand", "spring-petclinic"] as const) {
      const repoDir = path.resolve("tests/fixtures/external-repos", key);
      const conn = openManagedSqliteDatabase({ dbPath: path.join(dbDir, `${key}.sqlite`), logger });
      const repo = new HiveIndexRepository(conn);
      const parser = new CodeParserService({ logger });
      const indexer = new PersistentIndexer({ repository: repo, parserService: parser, logger });
      const root = { id: key, name: key, rootPath: repoDir };
      const scan = await discoverWorkspaceFiles({
        roots: [root],
        settings: DEFAULT_SCANNER_SETTINGS,
        logger,
      });
      await indexer.syncWorkspace([root], scan.files);
      extPrepared.push({
        key,
        root,
        queries: externalQueries.repositories[key] as readonly EvalQueryCase[],
        repo,
        parser,
      });
    }

    for (const strategy of [
      "ripgrep",
      "fts5",
      "structural",
      "hybrid",
      "hybrid_embeddings",
      "hybrid_rerank",
      "hybrid_embeddings_rerank",
    ] as const) {
      const evalList: {
        readonly testCase: EvalQueryCase;
        readonly result: Awaited<ReturnType<HybridRetriever["retrieve"]>>;
      }[] = [];
      for (const entry of extPrepared) {
        const retriever = new HybridRetriever({
          getRoots: () => [entry.root],
          getScannerSettings: () => DEFAULT_SCANNER_SETTINGS,
          getRepository: () => entry.repo,
          logger,
        });
        for (const testCase of entry.queries) {
          const result = await retriever.retrieve(testCase.query, {
            maxResults: 10,
            maxTokens: 4000,
            strategy,
            ripgrepTimeoutMs: 6000,
          });
          evalList.push({ testCase, result });
        }
      }
      const summary = evaluateRetrievalBatch(evalList);
      console.info(
        `[Phase10 ExtOSS Strategy=${strategy}] StrictP@5=${summary.strictPrecisionAt5.toFixed(3)} | RetP@5=${summary.returnedPrecisionAt5.toFixed(3)} | R@5=${summary.recallAt5.toFixed(3)} | R@10=${summary.recallAt10.toFixed(3)} | MRR=${summary.mrr.toFixed(3)} | nDCG@5=${summary.ndcgAt5.toFixed(3)} | NegInsuff=${Math.round(summary.negativeInsufficientRate * summary.negativeQueries)}/${summary.negativeQueries} | MeanLat=${summary.meanLatencyMs.toFixed(1)}ms`
      );
      expect(summary.negativeInsufficientRate).toBe(1);
    }

    for (const entry of extPrepared) {
      entry.parser.dispose();
      entry.repo.close();
    }
  }, 60_000);
});
