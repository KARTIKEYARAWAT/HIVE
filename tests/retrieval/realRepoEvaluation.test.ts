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
import { evaluateRetrievalBatch, type EvalQueryCase } from "./evalMetrics.js";

const tempDirs: string[] = [];

afterAll(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) =>
      fs.rm(dir, { recursive: true, force: true })
    )
  );
});

/**
 * Real-repository benchmark indexing HIVE's own TypeScript/TSX codebase (~55+ source files)
 * to measure retrieval performance on multi-layer, natural-language, cross-file,
 * ambiguous, partially-answerable, and negative queries without synthetic corpus bias.
 */
const REAL_REPO_EVAL_CASES: readonly EvalQueryCase[] = [
  // Exact symbols & file paths (5)
  {
    id: "r01",
    query: "parseWebviewMessage",
    category: "symbol",
    expectedPaths: ["src/contracts/messages.ts"],
  },
  {
    id: "r02",
    query: "reconcileRenamedFile",
    category: "symbol",
    expectedPaths: ["src/storage/hiveIndexRepository.ts"],
  },
  {
    id: "r03",
    query: "src/extension/hiveViewProvider.ts",
    category: "file_path",
    expectedPaths: ["src/extension/hiveViewProvider.ts"],
  },
  {
    id: "r04",
    query: "isSensitiveRelativePath",
    category: "symbol",
    expectedPaths: ["src/workspace/fileFilter.ts"],
  },
  {
    id: "r05",
    query: "class PersistentIndexer",
    category: "class_function",
    expectedPaths: ["src/storage/persistentIndexer.ts"],
  },

  // Cross-layer dependency & indirect relationship queries (6)
  {
    id: "r06",
    query: "what calls parseWebviewMessage",
    category: "dependency",
    expectedPaths: ["src/core/messageRouter.ts", "src/contracts/messages.ts"],
  },
  {
    id: "r07",
    query: "what calls rankAndDeduplicateCandidates",
    category: "dependency",
    expectedPaths: ["src/retrieval/hybridRetriever.ts", "src/retrieval/rankingAndDeduplication.ts"],
  },
  {
    id: "r08",
    query: "what calls isSensitiveRelativePath",
    category: "dependency",
    expectedPaths: [
      "src/workspace/fileFilter.ts",
      "src/retrieval/contextAssembler.ts",
    ],
  },
  {
    id: "r09",
    query: "implements WorkspaceSnapshotProvider",
    category: "dependency",
    expectedPaths: ["src/core/hiveService.ts", "src/extension/vscodeSettings.ts"],
  },
  {
    id: "r10",
    query: "who calls reconcileRenamedFile",
    category: "dependency",
    expectedPaths: ["src/storage/persistentIndexer.ts", "src/storage/hiveIndexRepository.ts"],
  },
  {
    id: "r11",
    query: "imports openManagedSqliteDatabase",
    category: "dependency",
    expectedPaths: ["src/storage/sqliteDatabase.ts", "src/extension.ts"],
  },

  // Natural-language & multi-file architectural questions (8)
  {
    id: "r12",
    query: "how does sqlite database handle corruption backup and delete journal mode",
    category: "natural_language",
    expectedPaths: ["src/storage/sqliteDatabase.ts"],
  },
  {
    id: "r13",
    query: "where is webview csp nonce and localResourceRoots configured",
    category: "natural_language",
    expectedPaths: ["src/extension/hiveViewProvider.ts"],
  },
  {
    id: "r14",
    query: "how are tree sitter syntax errors and incremental edits parsed",
    category: "natural_language",
    expectedPaths: ["src/parser/codeParserService.ts", "src/parser/incrementalDiff.ts"],
  },
  {
    id: "r15",
    query: "how are search results ranked deduplicated and assembled within token budget",
    category: "natural_language",
    expectedPaths: [
      "src/retrieval/rankingAndDeduplication.ts",
      "src/retrieval/contextAssembler.ts",
    ],
  },
  {
    id: "r16",
    query: "how does cross file resolver handle barrel reexports and tsconfig path aliases",
    category: "natural_language",
    expectedPaths: ["src/storage/crossFileResolver.ts"],
  },
  {
    id: "r17",
    query: "how are workspace scan jobs debounced and scheduled",
    category: "natural_language",
    expectedPaths: ["src/workspace/scanScheduler.ts", "src/workspace/fileWatcher.ts"],
  },
  {
    id: "r18",
    query: "how does webview display search results and citations",
    category: "natural_language",
    expectedPaths: ["src/webview/components/SearchCard.tsx", "src/webview/App.tsx"],
  },
  {
    id: "r19",
    query: "where are bridge commands allowlisted before execution",
    category: "natural_language",
    expectedPaths: ["src/contracts/messages.ts", "src/core/messageRouter.ts"],
  },

  // Ambiguous / partial queries (3)
  {
    id: "r20",
    query: "dispose",
    category: "ambiguous",
    expectedPaths: [
      "src/parser/codeParserService.ts",
      "src/parser/treeSitterRuntime.ts",
      "src/workspace/fileWatcher.ts",
      "src/workspace/scanScheduler.ts",
    ],
  },
  {
    id: "r21",
    query: "normalize",
    category: "ambiguous",
    expectedPaths: [
      "src/retrieval/queryNormalizer.ts",
      "src/config/settings.ts",
      "src/workspace/fileFilter.ts",
    ],
  },
  {
    id: "r22",
    query: "sqlite fts5 semantic embeddings vector search",
    category: "partial",
    expectedPaths: ["src/retrieval/sqliteCandidateRetriever.ts", "src/storage/migrations.ts"],
  },

  // Negative / unimplemented or non-existent feature queries (4)
  {
    id: "r23",
    query: "RedisClusterDistributedSessionLock",
    category: "negative",
    expectedPaths: [],
  },
  {
    id: "r24",
    query: "WebRTC microphone voice transcription pipeline",
    category: "negative",
    expectedPaths: [],
  },
  {
    id: "r25",
    query: "PostgreSQL pgvector cosine similarity table",
    category: "negative",
    expectedPaths: [],
  },
  {
    id: "r26",
    query: "KubernetesHelmAutoscalerOperator",
    category: "negative",
    expectedPaths: [],
  },
];

describe("Phase 04 Real-Repository Retrieval Evaluation (HIVE codebase)", () => {
  it("indexes HIVE src/ and measures uninflated multi-category retrieval quality", async () => {
    const repoRoot = path.resolve(".");
    const srcRoot = path.join(repoRoot, "src");
    const dbDir = await fs.mkdtemp(path.join(os.tmpdir(), "hive-real-eval-db-"));
    tempDirs.push(dbDir);

    const logger = createLogger("real-repo-eval", { write: () => undefined }, "warn");
    const dbPath = path.join(dbDir, "real-eval.sqlite");
    const conn = openManagedSqliteDatabase({ dbPath, logger });
    const repo = new HiveIndexRepository(conn);
    const parser = new CodeParserService({ logger });
    const indexer = new PersistentIndexer({ repository: repo, parserService: parser, logger });

    // Point root at HIVE's own repo root with includes narrowed cleanly or directly at repoRoot
    // while using repo-relative paths (`src/...`). Wait: let's index `repoRoot` with includePatterns `src/**`!
    const evalScannerSettings = {
      ...DEFAULT_SCANNER_SETTINGS,
      includePatterns: ["src/**"],
    };
    const roots = [{ id: "hive-repo", name: "HIVE", rootPath: repoRoot }];
    const scan = await discoverWorkspaceFiles({
      roots,
      settings: evalScannerSettings,
      logger,
    });
    expect(scan.files.length).toBeGreaterThanOrEqual(45);
    expect(await fs.stat(srcRoot)).toBeDefined();

    await indexer.syncWorkspace(roots, scan.files);

    const retriever = new HybridRetriever({
      getRoots: () => roots,
      getScannerSettings: () => evalScannerSettings,
      getRepository: () => repo,
      logger,
    });

    const evaluated = [];
    for (const testCase of REAL_REPO_EVAL_CASES) {
      const result = await retriever.retrieve(testCase.query, {
        maxResults: 10,
        maxTokens: 4000,
        ripgrepTimeoutMs: 6000,
      });
      if (testCase.expectedPaths.length === 0 && !result.insufficientEvidence) {
        console.info(
          `  [Neg Miss] ${testCase.id} "${testCase.query}" top=${result.evidence[0]?.relativePath} score=${result.evidence[0]?.score} methods=${result.evidence[0]?.matchedMethods.join("+")} reasons=${result.evidence[0]?.rankingExplanation}`
        );
      }
      if (process.env["HIVE_EVAL_DEBUG"] === "1" && testCase.expectedPaths.length > 0) {
        const expectedSet = new Set(testCase.expectedPaths);
        const top5 = result.evidence.slice(0, 5);
        const foundPaths = new Set(result.evidence.slice(0, 10).map((e) => e.relativePath));
        const missing = testCase.expectedPaths.filter((p) => !foundPaths.has(p));
        const irrelevantInTop5 = top5.filter((e) => !expectedSet.has(e.relativePath));
        if (missing.length > 0 || irrelevantInTop5.length > 0) {
          console.info(
            `  [Debug ${testCase.id}] intent=${result.query.intent} tokens=[${result.query.tokens.join(",")}] query="${testCase.query}"`
          );
          if (missing.length > 0) {
            console.info(`    MISSING from top10: ${missing.join(", ")}`);
          }
          for (let i = 0; i < Math.min(6, result.evidence.length); i += 1) {
            const ev = result.evidence[i];
            if (ev === undefined) continue;
            const mark = expectedSet.has(ev.relativePath) ? "OK" : "NO";
            console.info(
              `    #${i + 1} [${mark}] ${ev.relativePath}:L${ev.startLine} sym=${ev.symbolName ?? "-"} score=${ev.score} methods=${ev.matchedMethods.join("+")} | ${ev.rankingExplanation}`
            );
          }
        }
      }
      evaluated.push({ testCase, result });
    }

    const summary = evaluateRetrievalBatch(evaluated);

    console.info(
      `[RealRepo Eval (HIVE src/, files=${scan.files.length})] queries=${summary.totalQueries} (pos=${summary.positiveQueries}, neg=${summary.negativeQueries}) | StrictP@5=${summary.strictPrecisionAt5.toFixed(3)} (OracleMax=${summary.oracleMaxStrictPrecisionAt5.toFixed(3)}, RetP@5=${summary.returnedPrecisionAt5.toFixed(3)}) | Recall@5=${summary.recallAt5.toFixed(3)} | Recall@10=${summary.recallAt10.toFixed(3)} | MRR=${summary.mrr.toFixed(3)} | nDCG@5=${summary.ndcgAt5.toFixed(3)} | nDCG@10=${summary.ndcgAt10.toFixed(3)} | MeanLatency=${summary.meanLatencyMs.toFixed(1)}ms | P95Latency=${summary.p95LatencyMs}ms | MeanTokens=${summary.meanTokens.toFixed(1)} | Duplicates=${summary.duplicateWindows} | NegInsufficient=${Math.round(summary.negativeInsufficientRate * summary.negativeQueries)}/${summary.negativeQueries}`
    );
    for (const cat of summary.byCategory) {
      console.info(
        `  [RealRepo Cat: ${cat.category}] n=${cat.count} | StrictP@5=${cat.strictPrecisionAt5.toFixed(3)} | R@5=${cat.recallAt5.toFixed(3)} | R@10=${cat.recallAt10.toFixed(3)} | MRR=${cat.mrr.toFixed(3)} | nDCG@5=${cat.ndcgAt5.toFixed(3)} | InsuffAcc=${cat.insufficientAccuracy.toFixed(2)}`
      );
    }

    expect(summary.duplicateWindows).toBe(0);
    expect(summary.strictPrecisionAt5).toBeGreaterThanOrEqual(0.29);
    expect(summary.returnedPrecisionAt5).toBeGreaterThanOrEqual(0.42);
    expect(summary.recallAt5).toBeGreaterThanOrEqual(0.88);
    expect(summary.recallAt10).toBeGreaterThanOrEqual(0.92);
    expect(summary.mrr).toBeGreaterThanOrEqual(0.88);
    expect(summary.ndcgAt5).toBeGreaterThanOrEqual(0.85);
    expect(summary.negativeInsufficientRate).toBe(1);

    parser.dispose();
    repo.close();
  }, 30_000);
});
