import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { InvestigationCoordinator } from "../../src/agent/investigationCoordinator.js";
import { ensureAdkSidecarBuilt } from "./ensureSidecar.js";
import {
  MockModelProvider,
  OllamaModelProvider,
  tryExtractTextToolCalls,
} from "../../src/agent/modelProviders.js";
import { DEFAULT_LLM_SETTINGS, DEFAULT_SCANNER_SETTINGS } from "../../src/config/settings.js";
import type { AgentInvestigationState } from "../../src/contracts/messages.js";
import { createLogger } from "../../src/logging/logger.js";
import { CodeParserService } from "../../src/parser/codeParserService.js";
import { HybridRetriever } from "../../src/retrieval/hybridRetriever.js";
import { HiveIndexRepository } from "../../src/storage/hiveIndexRepository.js";
import { PersistentIndexer } from "../../src/storage/persistentIndexer.js";
import { openManagedSqliteDatabase } from "../../src/storage/sqliteDatabase.js";
import { discoverWorkspaceFiles } from "../../src/workspace/workspaceDiscovery.js";

beforeAll(async () => {
  await ensureAdkSidecarBuilt();
});

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) => fs.rm(dir, { recursive: true, force: true }))
  );
});

async function createMiniWorkspace() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "hive-phase06-coord-"));
  tempDirs.push(base);
  const ws = path.join(base, "repo");
  const dbDir = path.join(base, "db");
  await fs.mkdir(path.join(ws, "src"), { recursive: true });
  await fs.writeFile(
    path.join(ws, "src", "auth.ts"),
    [
      "export function verifyToken(token: string): boolean {",
      "  return token.startsWith('hive_');",
      "}",
    ].join("\n"),
    "utf8"
  );

  const logger = createLogger("coord-test", { write: () => undefined }, "warn");
  const parserService = new CodeParserService({ logger });
  const conn = openManagedSqliteDatabase({ dbPath: path.join(dbDir, "idx.sqlite"), logger });
  const repo = new HiveIndexRepository(conn);
  const indexer = new PersistentIndexer({ repository: repo, parserService, logger });
  const roots = [{ id: "root-repo", name: "repo", rootPath: ws }];
  const scan = await discoverWorkspaceFiles({ roots, settings: DEFAULT_SCANNER_SETTINGS, logger });
  await indexer.syncWorkspace(roots, scan.files);
  const retriever = new HybridRetriever({
    getRoots: () => roots,
    getScannerSettings: () => DEFAULT_SCANNER_SETTINGS,
    getRepository: () => repo,
    logger,
    baseDistDir: path.resolve("dist"),
  });

  return {
    roots,
    repo,
    retriever,
    logger,
    dispose: () => {
      parserService.dispose();
      repo.close();
    },
  };
}

describe("Model providers, fallback parser, and InvestigationCoordinator", () => {
  it("extracts native, wrapped, and multi-line NDJSON text tool calls cleanly", () => {
    const allowed = new Set(["searchWorkspace", "retrieveImports"]);
    const wrapped = tryExtractTextToolCalls(
      '{"name": "searchWorkspace", "arguments": {"query": {"type": "string", "description": "verifyToken"}}}',
      allowed
    );
    expect(wrapped).toHaveLength(1);
    expect(wrapped[0]?.name).toBe("searchWorkspace");
    expect(wrapped[0]?.args["query"]).toBe("verifyToken");

    const ndjson = tryExtractTextToolCalls(
      '{"name": "searchWorkspace", "arguments": {"query": "Checkout"}}\n{"name": "retrieveImports", "arguments": {"relativePath": "src/a.ts"}}',
      allowed
    );
    expect(ndjson).toHaveLength(2);
    expect(ndjson[1]?.name).toBe("retrieveImports");

    expect(tryExtractTextToolCalls("plain answer without tools", allowed)).toEqual([]);
    expect(
      tryExtractTextToolCalls('{"name": "forbiddenTool", "arguments": {}}', allowed)
    ).toEqual([]);
  });

  it("surfaces Ollama HTTP errors and unreachable endpoints without throwing", async () => {
    const badHttp = new OllamaModelProvider({
      endpoint: "http://127.0.0.1:11434",
      model: "qwen2.5-coder:3b",
      fetchImpl: async () => new Response("model not found", { status: 404 }),
    });
    const events: string[] = [];
    for await (const ch of badHttp.generate({ messages: [{ role: "user", content: "hi" }] })) {
      if (ch.type === "error") {
        events.push(`${ch.code}:${ch.message}`);
      }
    }
    expect(events[0]).toContain("OLLAMA_HTTP_404");

    const unreachable = new OllamaModelProvider({
      endpoint: "http://127.0.0.1:11499",
      model: "qwen2.5-coder:3b",
      fetchImpl: async () => {
        throw new Error("connect ECONNREFUSED 127.0.0.1:11499");
      },
    });
    const netEvents: string[] = [];
    for await (const ch of unreachable.generate({ messages: [{ role: "user", content: "hi" }] })) {
      if (ch.type === "error") {
        netEvents.push(`${ch.code}:${ch.message}`);
      }
    }
    expect(netEvents[0]).toContain("OLLAMA_UNREACHABLE");
  });

  it("enforces deterministic search (0 LLM), 1-call explain, ADK sidecar tracing, and cancellation", async () => {
    const ws = await createMiniWorkspace();
    try {
      // 1. Search mode uses HybridRetriever deterministically (fails if model invoked)
      const failIfCalledModel = new MockModelProvider([{ errorMessage: "Should not call model" }]);
      const searchCoord = new InvestigationCoordinator({
        retriever: ws.retriever,
        getRoots: () => ws.roots,
        getScannerSettings: () => DEFAULT_SCANNER_SETTINGS,
        getLlmSettings: () => ({ ...DEFAULT_LLM_SETTINGS, provider: "mock" }),
        getRepository: () => ws.repo,
        logger: ws.logger,
        baseDistDir: path.resolve("dist"),
        modelProviderOverride: failIfCalledModel,
      });

      const searchOut = await searchCoord.investigate({ query: "verifyToken", mode: "search" });
      expect(searchOut.status).toBe("completed");
      expect(searchOut.evidence.some((e) => e.relativePath === "src/auth.ts")).toBe(true);

      // 2. Explain mode uses 1 model call grounded on retrieved context
      const explainModel = new MockModelProvider([
        { text: "verifyToken in src/auth.ts validates the hive_ prefix on lines 1-3." },
      ]);
      const explainCoord = new InvestigationCoordinator({
        retriever: ws.retriever,
        getRoots: () => ws.roots,
        getScannerSettings: () => DEFAULT_SCANNER_SETTINGS,
        getLlmSettings: () => ({ ...DEFAULT_LLM_SETTINGS, provider: "mock" }),
        getRepository: () => ws.repo,
        logger: ws.logger,
        baseDistDir: path.resolve("dist"),
        modelProviderOverride: explainModel,
      });
      const explainOut = await explainCoord.investigate({
        query: "Explain verifyToken",
        mode: "explain",
      });
      expect(explainOut.status).toBe("completed");
      expect(explainOut.modelText).toContain("verifyToken in src/auth.ts");

      // 3. Investigate mode via real ADK sidecar (`dist/adk-sidecar.mjs`)
      const adkMock = new MockModelProvider([
        { toolCalls: [{ name: "searchWorkspace", args: { query: "verifyToken" } }] },
        { text: "Verified token check at src/auth.ts:L1-L3." },
      ]);
      const adkCoord = new InvestigationCoordinator({
        retriever: ws.retriever,
        getRoots: () => ws.roots,
        getScannerSettings: () => DEFAULT_SCANNER_SETTINGS,
        getLlmSettings: () => ({ ...DEFAULT_LLM_SETTINGS, provider: "mock", runtime: "adk" }),
        getRepository: () => ws.repo,
        logger: ws.logger,
        baseDistDir: path.resolve("dist"),
        modelProviderOverride: adkMock,
      });
      const streamedStates: AgentInvestigationState[] = [];
      const adkOut = await adkCoord.investigate({
        query: "Trace token check",
        mode: "investigate",
        runtime: "adk",
        onStateUpdate: (st) => streamedStates.push(st),
      });
      expect(adkOut.status).toBe("completed");
      expect(adkOut.modelText).toContain("src/auth.ts");
      expect(adkOut.evidence.some((e) => e.relativePath === "src/auth.ts")).toBe(true);
      expect(adkOut.steps.some((s) => s.kind === "tool" && s.name === "searchWorkspace")).toBe(true);
      expect(streamedStates.length).toBeGreaterThan(2);

      // 4. Mid-run cancellation kills sidecar cleanly and sets status="cancelled"
      const slowMock = new MockModelProvider([
        { delayMs: 4000, text: "Should never complete" },
      ]);
      const cancelCoord = new InvestigationCoordinator({
        retriever: ws.retriever,
        getRoots: () => ws.roots,
        getScannerSettings: () => DEFAULT_SCANNER_SETTINGS,
        getLlmSettings: () => ({ ...DEFAULT_LLM_SETTINGS, provider: "mock", runtime: "adk" }),
        getRepository: () => ws.repo,
        logger: ws.logger,
        baseDistDir: path.resolve("dist"),
        modelProviderOverride: slowMock,
      });
      const pending = cancelCoord.investigate({
        query: "Trace slow query",
        mode: "investigate",
        runtime: "adk",
      });
      setTimeout(() => {
        cancelCoord.cancelActiveRun();
      }, 150);
      const cancelledOut = await pending;
      expect(cancelledOut.status).toBe("cancelled");
    } finally {
      ws.dispose();
    }
  });
});
