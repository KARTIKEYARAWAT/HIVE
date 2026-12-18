import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { InvestigationCoordinator } from "../../src/agent/investigationCoordinator.js";
import { MockModelProvider } from "../../src/agent/modelProviders.js";
import {
  CodebaseAnalyzer,
  FastInvestigationEngine,
  createInvestigationPlan,
  type ProgressiveInvestigationEvent,
} from "../../src/analysis/index.js";
import { DEFAULT_LLM_SETTINGS, DEFAULT_SCANNER_SETTINGS } from "../../src/config/settings.js";
import { createStableWorkspaceRootId } from "../../src/extension/vscodeSettings.js";
import { createLogger } from "../../src/logging/logger.js";
import { CodeParserService } from "../../src/parser/codeParserService.js";
import { HybridRetriever } from "../../src/retrieval/hybridRetriever.js";
import {
  HiveIndexRepository,
  PersistentIndexer,
  openManagedSqliteDatabase,
} from "../../src/storage/index.js";
import type { WorkspaceRoot } from "../../src/workspace/types.js";
import { discoverWorkspaceFiles } from "../../src/workspace/workspaceDiscovery.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const d of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

async function setupWorkspace(files: Readonly<Record<string, string>>, prefix: string) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(base);
  const wsDir = path.join(base, "repo");
  const dbPath = path.join(base, "hive.sqlite");
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(wsDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  const logger = createLogger(prefix, { write: () => undefined }, "warn");
  const roots: WorkspaceRoot[] = [
    { id: createStableWorkspaceRootId(wsDir), name: "repo", rootPath: wsDir },
  ];
  const conn = openManagedSqliteDatabase({ dbPath, logger });
  const repo = new HiveIndexRepository(conn);
  const parser = new CodeParserService({ logger });
  const indexer = new PersistentIndexer({ repository: repo, parserService: parser, logger });
  const scan = await discoverWorkspaceFiles({ roots, settings: DEFAULT_SCANNER_SETTINGS, logger });
  await indexer.syncWorkspace(roots, scan.files);
  const analyzer = new CodebaseAnalyzer({
    getRepository: () => repo,
    getRoots: () => roots,
    logger,
  });
  const retriever = new HybridRetriever({
    getRoots: () => roots,
    getScannerSettings: () => DEFAULT_SCANNER_SETTINGS,
    getRepository: () => repo,
    logger,
    baseDistDir: path.resolve("dist"),
  });
  return { base, wsDir, roots, repo, parser, indexer, analyzer, retriever, logger };
}

describe("Phase 10A — Stress Edge Cases, Progressive Streaming, Compact Context & Cancellation", () => {
  it("handles cyclic dependencies, missing imports, dynamic function calls, and Express mounted routes without infinite loops", async () => {
    const env = await setupWorkspace(
      {
        "src/cycles/a.ts": `import { pingB } from "./b";\nimport { doesNotExist } from "./missing-mod";\nexport function pingA() { return [pingB(), doesNotExist()]; }`,
        "src/cycles/b.ts": `import { pingC } from "./c";\nexport function pingB() { return pingC(); }`,
        "src/cycles/c.ts": `import { pingA } from "./a";\nexport function pingC(flag?: boolean) { return flag ? pingA() : "ok"; }`,
        "src/express/server.js": `const express = require("express");\nconst app = express();\nimport { createOrder } from "./ordersRouter";\napp.use("/api/v2", ordersRouter);\n`,
        "src/express/ordersRouter.js": `const router = require("express").Router();\nexport function createOrder(req) { return { created: true }; }\nrouter.post("/orders", createOrder);\n`,
        "src/dynamic/dispatcher.js": `export function dispatchDynamic(map, name, arg) { return map[name](arg); }`,
      },
      "hive-p10a-cycles-"
    );

    const engine = new FastInvestigationEngine({
      analyzer: env.analyzer,
      retriever: env.retriever,
      getRepository: () => env.repo,
      getRoots: () => env.roots,
      logger: env.logger,
    });

    // Cyclic dependency bounded BFS must finish cleanly
    const cycleRes = await engine.investigate("dependencies of src/cycles/a.ts", {
      maxTraversalDepth: 6,
      reasoningMode: "deterministic_only",
    });
    expect(cycleRes.status).toBe("completed");
    expect(cycleRes.dependencyGraph).not.toBeNull();
    expect(cycleRes.dependencyGraph!.unresolvedSpecifiers).toContain("./missing-mod");
    expect(cycleRes.unverifiedGaps.some((g) => g.includes("./missing-mod"))).toBe(true);

    // Dynamic call path surfaces unresolved note honestly without hallucination
    const dynRes = await engine.investigate("trace dispatchDynamic call path", {
      reasoningMode: "deterministic_only",
    });
    expect(dynRes.status).toBe("completed");
    expect(dynRes.locations.some((l) => l.relativePath === "src/dynamic/dispatcher.js")).toBe(true);
    expect(dynRes.metrics.modelCallsCount).toBe(0);

    // JS Express route discovery works
    const expRes = await engine.investigate("which controller handles /api/v2/orders", {
      reasoningMode: "deterministic_only",
    });
    expect(expRes.locations.some((l) => l.relativePath === "src/express/ordersRouter.js")).toBe(true);

    env.parser.dispose();
    env.repo.close();
  });

  it("handles overloaded methods (Java/TS), ambiguous symbols, stale index updates & cache invalidation", async () => {
    const env = await setupWorkspace(
      {
        "src/Overloaded.java": [
          "package com.acme;",
          "public class Overloaded {",
          "  public String formatItem(int id) { return String.valueOf(id); }",
          "  public String formatItem(String name, boolean upper) { return upper ? name.toUpperCase() : name; }",
          "}",
        ].join("\n"),
        "src/dupA.ts": `export function processTask() { return "A"; }`,
        "src/dupB.ts": `export function processTask() { return "B"; }`,
      },
      "hive-p10a-overload-"
    );

    const engine = new FastInvestigationEngine({
      analyzer: env.analyzer,
      retriever: env.retriever,
      getRepository: () => env.repo,
      getRoots: () => env.roots,
      logger: env.logger,
    });

    const overloadRes = await engine.investigate("formatItem", {
      reasoningMode: "deterministic_only",
    });
    expect(overloadRes.status).toBe("completed");
    expect(overloadRes.locations.filter((l) => l.symbolName === "formatItem").length).toBe(2);
    expect(overloadRes.ambiguousMatches.length).toBeGreaterThan(0);

    const ambigRes = await engine.investigate("find symbol processTask", {
      reasoningMode: "deterministic_only",
    });
    expect(ambigRes.locations.some((l) => l.relativePath === "src/dupA.ts")).toBe(true);
    expect(ambigRes.locations.some((l) => l.relativePath === "src/dupB.ts")).toBe(true);

    // Warm cache returns fast, then editing + re-indexing invalidates cache automatically
    const warmBeforeEdit = await engine.investigate("processTask", { reasoningMode: "deterministic_only" });
    expect(warmBeforeEdit.metrics.cacheState).toBe("cold");
    const warmHit = await engine.investigate("processTask", { reasoningMode: "deterministic_only" });
    expect(warmHit.metrics.cacheState).toBe("warm");

    fs.writeFileSync(
      path.join(env.wsDir, "src/dupC.ts"),
      `export function processTask() { return "C"; }\n`,
      "utf8"
    );
    const rescan = await discoverWorkspaceFiles({
      roots: env.roots,
      settings: DEFAULT_SCANNER_SETTINGS,
      logger: env.logger,
    });
    await env.indexer.syncWorkspace(env.roots, rescan.files);

    const afterReindex = await engine.investigate("processTask", { reasoningMode: "deterministic_only" });
    expect(afterReindex.metrics.cacheState).toBe("cold");
    expect(afterReindex.locations.some((l) => l.relativePath === "src/dupC.ts")).toBe(true);

    env.parser.dispose();
    env.repo.close();
  });

  it("scales cleanly on a 220-file repository and preserves compact context budgets, SHA-256 hashes, streaming events, and cancellation", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 220; i += 1) {
      files[`src/modules/mod_${i}.ts`] = [
        `export function helperFn_${i}(x: number) {`,
        `  return x + ${i};`,
        `}`,
        `export class Worker_${i} {`,
        `  run() { return helperFn_${i}(1); }`,
        `}`,
      ].join("\n");
    }
    const env = await setupWorkspace(files, "hive-p10a-large-");

    const streamProvider = new MockModelProvider([
      { text: "Explained Worker_42 from mod_42.ts:L1-L6." },
    ]);

    const engine = new FastInvestigationEngine({
      analyzer: env.analyzer,
      retriever: env.retriever,
      getRepository: () => env.repo,
      getRoots: () => env.roots,
      getModelProvider: () => streamProvider,
      logger: env.logger,
    });

    // Simple deterministic lookup skips LLM even when provider is configured
    const simplePlan = createInvestigationPlan("Worker_42");
    expect(simplePlan.requiresLlmReasoning).toBe(false);
    expect(simplePlan.complexityTier).toBe("simple");

    const simpleRes = await engine.investigate("Worker_42");
    expect(simpleRes.status).toBe("completed");
    expect(simpleRes.metrics.modelCallsCount).toBe(0);
    expect(simpleRes.metrics.retrievalLatencyMs).toBeLessThan(50);
    expect(simpleRes.contextBundle.items.length).toBeGreaterThan(0);
    expect(simpleRes.contextBundle.items[0]?.sourceVersionOrHash).toMatch(/^[a-f0-9]{64}$/);
    expect(simpleRes.contextBundle.totalTokens).toBeLessThanOrEqual(simpleRes.contextBundle.tokenBudget);

    // Warm cache lookup is < 20ms even with 220 indexed files
    const warmStart = Number(process.hrtime.bigint()) / 1_000_000;
    const warmRes = await engine.investigate("Worker_42");
    const warmDuration = Number(process.hrtime.bigint()) / 1_000_000 - warmStart;
    expect(warmRes.metrics.cacheState).toBe("warm");
    expect(warmDuration).toBeLessThan(20);

    // Progressive event ordering when Layer C reasoning runs
    const events: ProgressiveInvestigationEvent[] = [];
    const explainRes = await engine.investigate("explain how Worker_42 works", {
      tokenBudgetOverride: 1200,
      onProgress: (ev) => events.push(ev),
    });
    expect(explainRes.status).toBe("completed");
    expect(explainRes.metrics.modelCallsCount).toBe(1);
    expect(explainRes.metrics.llmFirstTokenLatencyMs).not.toBeNull();
    expect(explainRes.contextBundle.tokenBudget).toBe(1200);
    expect(explainRes.contextBundle.totalTokens).toBeLessThanOrEqual(1200);
    const stages = events.map((e) => e.stage);
    expect(stages.indexOf("planned")).toBe(0);
    expect(stages.indexOf("initial_matches")).toBeGreaterThan(0);
    expect(stages.indexOf("context_built")).toBeGreaterThan(stages.indexOf("initial_matches"));
    expect(stages.indexOf("completed")).toBe(stages.length - 1);

    // Already-aborted AbortSignal skips retrieval and model calls cleanly
    const abortCtrl = new AbortController();
    abortCtrl.abort();
    const cancelledRes = await engine.investigate("explain how Worker_10 works", {
      signal: abortCtrl.signal,
    });
    expect(cancelledRes.status).toBe("cancelled");
    expect(cancelledRes.metrics.modelCallsCount).toBe(0);

    // InvestigationCoordinator exposes fast deterministic-first investigation directly
    const coordinator = new InvestigationCoordinator({
      retriever: env.retriever,
      getRoots: () => env.roots,
      getScannerSettings: () => DEFAULT_SCANNER_SETTINGS,
      getLlmSettings: () => ({ ...DEFAULT_LLM_SETTINGS, provider: "mock" }),
      getRepository: () => env.repo,
      modelProviderOverride: streamProvider,
      logger: env.logger,
    });
    const coordFast = await coordinator.investigateFast("helperFn_99", {
      reasoningMode: "deterministic_only",
    });
    expect(coordFast.status).toBe("completed");
    expect(coordFast.locations.some((l) => l.relativePath === "src/modules/mod_99.ts")).toBe(true);

    env.parser.dispose();
    env.repo.close();
  }, 45_000);
});
