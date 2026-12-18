import * as fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HiveToolRegistry } from "../../src/agent/hiveTools.js";
import { InvestigationCoordinator } from "../../src/agent/investigationCoordinator.js";
import {
  DEFAULT_TOOL_PERMISSION_POLICY,
  type ModelGenerateOptions,
  type ModelProviderAdapter,
  type ModelStreamChunk,
} from "../../src/agent/types.js";
import {
  DEFAULT_LLM_SETTINGS,
  DEFAULT_MEMORY_SETTINGS,
  DEFAULT_SCANNER_SETTINGS,
} from "../../src/config/settings.js";
import { PROTOCOL_VERSION, parseWebviewMessage } from "../../src/contracts/messages.js";
import { createStableWorkspaceRootId } from "../../src/extension/vscodeSettings.js";
import { createLogger } from "../../src/logging/logger.js";
import {
  DisabledExternalResearchProvider,
  InvestigationMemoryManager,
  computeWorkspaceIdentity,
  type ExternalResearchProvider,
} from "../../src/memory/index.js";
import { CodeParserService } from "../../src/parser/codeParserService.js";
import { createDefaultWasmAssetPaths } from "../../src/parser/treeSitterRuntime.js";
import { HybridRetriever } from "../../src/retrieval/hybridRetriever.js";
import {
  HiveIndexRepository,
  PersistentIndexer,
  SqliteMemoryStore,
  openManagedSqliteDatabase,
} from "../../src/storage/index.js";
import type { WorkspaceRoot } from "../../src/workspace/types.js";
import { discoverWorkspaceFiles } from "../../src/workspace/workspaceDiscovery.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createSilentLogger() {
  return createLogger("test-memory", { write: () => undefined }, "debug");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function setupWorkspaceAndDb(workspaceDir: string, dbPath: string) {
  const logger = createSilentLogger();
  const root: WorkspaceRoot = {
    id: createStableWorkspaceRootId(workspaceDir),
    name: path.basename(workspaceDir),
    rootPath: workspaceDir,
  };
  const conn = openManagedSqliteDatabase({ dbPath, logger });
  const repo = new HiveIndexRepository(conn);
  const parserService = new CodeParserService({
    logger,
    assetPaths: createDefaultWasmAssetPaths(),
  });
  const indexer = new PersistentIndexer({ repository: repo, parserService, logger });

  const scanRes = await discoverWorkspaceFiles({
    roots: [root],
    settings: DEFAULT_SCANNER_SETTINGS,
    logger,
  });
  await indexer.syncWorkspace([root], scanRes.files);

  const memoryStore = new SqliteMemoryStore(conn);
  return { logger, root, conn, repo, parserService, indexer, memoryStore };
}

describe("Phase 09 — Memory, Investigation Continuity, Stale Validation & Recovery", () => {
  it("persists investigations, project summaries, and approved notes across SQLite restarts and resumes cleanly when files are unchanged", async () => {
    const base = createTempDir("hive-p9-persist-");
    const wsDir = path.join(base, "repo");
    const dbPath = path.join(base, "hive.sqlite");
    fs.mkdirSync(path.join(wsDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(wsDir, "src", "billing.ts"),
      `export function calculateTax(amount: number): number {\n  return Math.round(amount * 0.1);\n}\n`,
      "utf8"
    );

    const first = await setupWorkspaceAndDb(wsDir, dbPath);
    let currentRepo: HiveIndexRepository | undefined = first.repo;

    const manager1 = new InvestigationMemoryManager({
      store: first.memoryStore,
      getRoots: () => [first.root],
      getRepository: () => currentRepo,
      getSettings: () => DEFAULT_MEMORY_SETTINGS,
      logger: first.logger,
    });

    manager1.saveProjectSummary({
      summaryText: "Billing subsystem computing deterministic regional tax.",
      architectureNotes: "Pure TypeScript pricing module.",
      keyModules: ["billing", "tax"],
    });
    manager1.addApprovedNote({
      title: "Rounding policy",
      content: "Tax must round to nearest integer cent.",
    });

    const recorded = await manager1.recordInvestigation({
      state: {
        runId: "run_1",
        query: "How does calculateTax work?",
        mode: "investigate",
        runtime: "direct",
        status: "completed",
        workflowName: "trace_flow",
        modelText: "calculateTax multiplies amount by 0.1 and rounds.",
        insufficientEvidence: false,
        errorMessage: null,
        steps: [
          {
            id: "s1",
            kind: "tool",
            name: "searchSymbol",
            status: "completed",
            summary: "Found calculateTax in src/billing.ts",
          },
        ],
        evidence: [
          {
            rootId: first.root.id,
            rootName: first.root.name,
            relativePath: "src/billing.ts",
            startLine: 1,
            endLine: 3,
            symbolName: "calculateTax",
            symbolKind: "function",
            method: "symbol",
            score: 1.0,
            rankingExplanation: "Exact symbol match",
            snippet: "export function calculateTax(amount: number): number",
          },
        ],
        durationMs: 42,
      },
      toolRuns: [
        {
          toolName: "searchSymbol",
          argsSummary: '{"query":"calculateTax"}',
          resultSummary: "1 match",
          ok: true,
          durationMs: 12,
        },
      ],
    });

    expect(recorded).not.toBeNull();
    first.memoryStore.close();
    first.parserService.dispose();
    first.repo.close();

    // Reopen SQLite cleanly in a fresh process/manager instance
    const conn2 = openManagedSqliteDatabase({ dbPath, logger: first.logger });
    const repo2 = new HiveIndexRepository(conn2);
    const store2 = new SqliteMemoryStore(conn2);
    currentRepo = repo2;

    const manager2 = new InvestigationMemoryManager({
      store: store2,
      getRoots: () => [first.root],
      getRepository: () => currentRepo,
      getSettings: () => DEFAULT_MEMORY_SETTINGS,
      logger: first.logger,
    });

    const snap = manager2.getSnapshot();
    expect(snap.investigations).toHaveLength(1);
    expect(snap.projectSummary?.summaryText).toContain("Billing subsystem");
    expect(snap.notes).toHaveLength(1);
    expect(snap.notes[0]?.approvedByUser).toBe(true);
    expect(snap.investigations[0]?.toolRuns).toHaveLength(1);

    const resumed = await manager2.resumeInvestigation(recorded!.id);
    expect(resumed.ok).toBe(true);
    expect(resumed.workspaceMatched).toBe(true);
    expect(resumed.indexVersionMatched).toBe(true);
    expect(resumed.validSources).toHaveLength(1);
    expect(resumed.staleSources).toHaveLength(0);
    expect(resumed.clarificationRequired).toBe(false);

    store2.close();
    repo2.close();
  });

  it("detects modified file hashes, moved symbols after reindex, missing files, and workspace mismatches without reusing stale evidence", async () => {
    const base = createTempDir("hive-p9-stale-");
    const wsDir = path.join(base, "repo");
    const otherWsDir = path.join(base, "other-repo");
    const dbPath = path.join(base, "hive.sqlite");
    fs.mkdirSync(path.join(wsDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(otherWsDir, "src"), { recursive: true });

    const authPath = path.join(wsDir, "src", "auth.ts");
    const helperPath = path.join(wsDir, "src", "helper.ts");
    fs.writeFileSync(
      authPath,
      `export function verifyToken(token: string): boolean {\n  return token.startsWith("hive_");\n}\n`,
      "utf8"
    );
    fs.writeFileSync(helperPath, `export const VERSION = 1;\n`, "utf8");

    const env = await setupWorkspaceAndDb(wsDir, dbPath);
    let activeRoots: WorkspaceRoot[] = [env.root];

    const manager = new InvestigationMemoryManager({
      store: env.memoryStore,
      getRoots: () => activeRoots,
      getRepository: () => env.repo,
      getSettings: () => DEFAULT_MEMORY_SETTINGS,
      logger: env.logger,
    });

    const recorded = await manager.recordInvestigation({
      state: {
        runId: "run_stale",
        query: "Check verifyToken and helper VERSION",
        mode: "investigate",
        runtime: "direct",
        status: "completed",
        workflowName: "trace_flow",
        modelText: "Checked verifyToken and VERSION.",
        insufficientEvidence: false,
        errorMessage: null,
        steps: [],
        evidence: [
          {
            rootId: env.root.id,
            rootName: env.root.name,
            relativePath: "src/auth.ts",
            startLine: 1,
            endLine: 3,
            symbolName: "verifyToken",
            symbolKind: "function",
            method: "symbol",
            score: 1,
            rankingExplanation: "match",
            snippet: "verifyToken",
          },
          {
            rootId: env.root.id,
            rootName: env.root.name,
            relativePath: "src/helper.ts",
            startLine: 1,
            endLine: 1,
            symbolName: "VERSION",
            symbolKind: "variable",
            method: "symbol",
            score: 0.8,
            rankingExplanation: "match",
            snippet: "VERSION = 1",
          },
        ],
        durationMs: 25,
      },
    });

    // 1. Modify auth.ts on disk (shifting verifyToken lines) and delete helper.ts, then reindex
    fs.writeFileSync(
      authPath,
      `// Header comment added\n// Second line added\nexport function verifyToken(token: string): boolean {\n  return token.length > 5 && token.startsWith("hive_");\n}\n`,
      "utf8"
    );
    await fsp.rm(helperPath);

    const scanRes2 = await discoverWorkspaceFiles({
      roots: [env.root],
      settings: DEFAULT_SCANNER_SETTINGS,
      logger: env.logger,
    });
    await env.indexer.syncWorkspace([env.root], scanRes2.files);

    const resumedModified = await manager.resumeInvestigation(recorded!.id);
    expect(resumedModified.ok).toBe(true);
    expect(resumedModified.workspaceMatched).toBe(true);
    expect(resumedModified.indexVersionMatched).toBe(false);
    expect(resumedModified.validSources).toHaveLength(0);
    expect(resumedModified.staleSources).toHaveLength(2);
    expect(resumedModified.modifiedFiles).toContain("src/auth.ts");
    expect(resumedModified.missingFiles).toContain("src/helper.ts");
    expect(resumedModified.clarificationRequired).toBe(true);
    expect(resumedModified.clarificationPrompt).toContain("Essential evidence changed");

    const authSrc = resumedModified.staleSources.find((s) => s.relativePath === "src/auth.ts");
    expect(authSrc?.validationStatus).toBe("modified_hash");
    expect(authSrc?.validatedStartLine).toBe(3);

    // 2. Switch active workspace and verify workspace mismatch guard
    activeRoots = [
      {
        id: createStableWorkspaceRootId(otherWsDir),
        name: "other-repo",
        rootPath: otherWsDir,
      },
    ];
    const mismatched = await manager.resumeInvestigation(recorded!.id);
    expect(mismatched.workspaceMatched).toBe(false);
    expect(mismatched.clarificationRequired).toBe(true);
    expect(mismatched.staleSources.every((s) => s.validationStatus === "workspace_mismatch")).toBe(
      true
    );

    env.memoryStore.close();
    env.parserService.dispose();
    env.repo.close();
  });

  it("persists interrupted investigations and connects retrievePreviousInvestigation agent tool with revalidated state", async () => {
    const base = createTempDir("hive-p9-agent-");
    const wsDir = path.join(base, "repo");
    const dbPath = path.join(base, "hive.sqlite");
    fs.mkdirSync(path.join(wsDir, "src"), { recursive: true });
    fs.writeFileSync(
      path.join(wsDir, "src", "engine.ts"),
      `export function startEngine(): string { return "started"; }\n`,
      "utf8"
    );

    const env = await setupWorkspaceAndDb(wsDir, dbPath);
    const manager = new InvestigationMemoryManager({
      store: env.memoryStore,
      getRoots: () => [env.root],
      getRepository: () => env.repo,
      getSettings: () => DEFAULT_MEMORY_SETTINGS,
      logger: env.logger,
    });
    manager.addApprovedNote({
      title: "Startup invariant",
      content: "startEngine must remain synchronous.",
    });

    const retriever = new HybridRetriever({
      getRoots: () => [env.root],
      getScannerSettings: () => DEFAULT_SCANNER_SETTINGS,
      getRepository: () => env.repo,
      logger: env.logger,
    });

    const abortCtrl = new AbortController();
    let callNum = 0;
    const mockProvider: ModelProviderAdapter = {
      providerKind: "mock",
      modelName: "mock-p9",
      async *generate(request: ModelGenerateOptions): AsyncIterable<ModelStreamChunk> {
        callNum += 1;
        if (callNum === 1) {
          yield {
            type: "text_delta",
            text: "Partial finding before interruption",
          };
          abortCtrl.abort();
          yield {
            type: "done",
            text: "Partial finding before interruption",
            toolCalls: [],
            promptTokens: 10,
            completionTokens: 5,
          };
          return;
        }
        yield {
          type: "done",
          text: "",
          toolCalls: [
            {
              id: "call_prev_1",
              name: "retrievePreviousInvestigation",
              args: { query: "startEngine" },
            },
          ],
          promptTokens: 10,
          completionTokens: 5,
        };
        void request;
      },
    };

    const abortedCoordinator = new InvestigationCoordinator({
      retriever,
      getRoots: () => [env.root],
      getScannerSettings: () => DEFAULT_SCANNER_SETTINGS,
      getLlmSettings: () => ({ ...DEFAULT_LLM_SETTINGS, provider: "mock", runtime: "direct" }),
      getRepository: () => env.repo,
      retrievePreviousInvestigation: (q) => manager.lookupForAgentTool(q),
      onInvestigationCompleted: async ({ state, toolRuns }) => {
        await manager.recordInvestigation({ state, toolRuns });
      },
      logger: env.logger,
      modelProviderOverride: mockProvider,
    });

    const interrupted = await abortedCoordinator.investigate({
      query: "startEngine",
      mode: "explain",
      signal: abortCtrl.signal,
    });
    expect(interrupted.status).toBe("cancelled");

    const savedList = env.memoryStore.listInvestigations();
    expect(savedList).toHaveLength(1);
    expect(savedList[0]?.status).toBe("interrupted");
    expect(savedList[0]?.progressSummary).toContain("Interrupted");
    expect(savedList[0]?.sources.length).toBeGreaterThan(0);

    // Verify tool registry lookup calls back into live revalidation
    const registry = new HiveToolRegistry();
    const toolRes = await registry.executeTool(
      "retrievePreviousInvestigation",
      { query: "startEngine" },
      {
        retriever,
        getRoots: () => [env.root],
        getScannerSettings: () => DEFAULT_SCANNER_SETTINGS,
        getRepository: () => env.repo,
        retrievePreviousInvestigation: (q) => manager.lookupForAgentTool(q),
        policy: {
          ...DEFAULT_TOOL_PERMISSION_POLICY,
          allowNavigation: false,
          maxToolCallsPerRun: 5,
        },
        logger: env.logger,
      }
    );

    expect(toolRes.ok).toBe(true);
    expect(toolRes.data["available"]).toBe(true);
    expect(toolRes.data["workspaceMatched"]).toBe(true);
    expect(Array.isArray(toolRes.data["approvedUserNotes"])).toBe(true);
    expect((toolRes.data["approvedUserNotes"] as unknown[]).length).toBe(1);

    abortedCoordinator.dispose();
    env.memoryStore.close();
    env.parserService.dispose();
    env.repo.close();
  });

  it("enforces deletion, retention limits, separate external research metadata, and SQLite backup recovery", async () => {
    const base = createTempDir("hive-p9-retention-");
    const wsDir = path.join(base, "repo");
    const dbPath = path.join(base, "hive.sqlite");
    fs.mkdirSync(path.join(wsDir, "src"), { recursive: true });
    fs.writeFileSync(path.join(wsDir, "src", "index.ts"), "export const ok = true;\n", "utf8");

    const env = await setupWorkspaceAndDb(wsDir, dbPath);

    // Custom optional external research provider
    const mockResearchProvider: ExternalResearchProvider = {
      name: "mock-web",
      isConfigured: () => true,
      async search(query) {
        return [
          {
            title: "TypeScript Handbook",
            url: "https://www.typescriptlang.org/docs/",
            snippet: `Docs relevant to ${query}`,
            retrievedAt: "2026-12-18T12:00:00Z",
            publishedAt: "2026-01-15",
          },
        ];
      },
    };

    // Offline default provider never touches network
    const disabled = new DisabledExternalResearchProvider();
    expect(disabled.isConfigured()).toBe(false);
    expect(await disabled.search()).toEqual([]);

    let allowExternal = false;
    const manager = new InvestigationMemoryManager({
      store: env.memoryStore,
      getRoots: () => [env.root],
      getRepository: () => env.repo,
      getSettings: () => ({
        enabled: true,
        maxInvestigations: 2,
        retentionDays: 7,
        allowExternalResearch: allowExternal,
      }),
      logger: env.logger,
      researchProvider: mockResearchProvider,
    });

    // Disabled by default -> returns []
    expect(await manager.runExternalResearch("TS generics")).toEqual([]);

    allowExternal = true;
    const researchSaved = await manager.runExternalResearch("TS generics");
    expect(researchSaved).toHaveLength(1);
    expect(researchSaved[0]?.sourceTitle).toBe("TypeScript Handbook");
    expect(researchSaved[0]?.sourceUrl).toBe("https://www.typescriptlang.org/docs/");
    expect(researchSaved[0]?.retrievedAt).toBe("2026-12-18T12:00:00Z");
    expect(researchSaved[0]?.publishedAt).toBe("2026-01-15");
    expect(researchSaved[0]?.origin).toBe("external_research");

    // Insert 3 investigations with different ages directly via store to test retentionDays + maxInvestigations
    const identity = computeWorkspaceIdentity([env.root]);
    const mkInv = (id: string, updatedAt: string) => ({
      id,
      sessionId: null,
      workspaceId: identity.workspaceId,
      workspaceName: identity.workspaceName,
      workspaceRootPaths: identity.rootPaths,
      goal: `Goal ${id}`,
      mode: "investigate" as const,
      status: "completed" as const,
      progressSummary: "Done",
      completedSteps: [],
      findingsSummary: "Summary",
      insufficientEvidence: false,
      clarificationRequired: false,
      clarificationPrompt: null,
      indexVersion: "1",
      runtime: "direct" as const,
      createdAt: updatedAt,
      updatedAt,
      lastResumedAt: null,
      sources: [],
      toolRuns: [],
    });

    env.memoryStore.saveInvestigation(mkInv("old_inv", "2026-11-01T00:00:00Z"));
    env.memoryStore.saveInvestigation(mkInv("mid_inv", "2026-12-16T00:00:00Z"));
    env.memoryStore.saveInvestigation(mkInv("recent_inv_1", "2026-12-18T00:00:00Z"));
    env.memoryStore.saveInvestigation(mkInv("recent_inv_2", "2026-12-18T12:00:00Z"));

    const retention = manager.runRetention("2026-12-19T00:00:00Z");
    expect(retention.deletedByAge).toBe(1); // old_inv expired (> 7 days)
    expect(retention.deletedByCap).toBe(1); // mid_inv pruned to keep maxInvestigations=2
    const remainingIds = env.memoryStore.listInvestigations().map((i) => i.id);
    expect(remainingIds).toEqual(["recent_inv_2", "recent_inv_1"]);

    // Backup before simulating primary DB corruption
    env.conn.createBackup();
    env.memoryStore.close();
    env.parserService.dispose();
    env.repo.close();

    fs.writeFileSync(dbPath, "CORRUPTED_MEMORY_BYTES");
    const recoveredConn = openManagedSqliteDatabase({ dbPath, logger: env.logger });
    expect(recoveredConn.recoveredFromCorruption).toBe(true);
    const recoveredStore = new SqliteMemoryStore(recoveredConn);
    expect(recoveredStore.listInvestigations().map((i) => i.id)).toEqual([
      "recent_inv_2",
      "recent_inv_1",
    ]);
    expect(recoveredStore.listExternalResearch()).toHaveLength(1);

    // Individual deletion and full history wipe
    expect(recoveredStore.deleteInvestigation("recent_inv_1")).toBe(true);
    expect(recoveredStore.listInvestigations().map((i) => i.id)).toEqual(["recent_inv_2"]);
    recoveredStore.clearAllMemory();
    expect(recoveredStore.listInvestigations()).toHaveLength(0);
    expect(recoveredStore.listExternalResearch()).toHaveLength(0);

    recoveredStore.close();
    recoveredConn.close();
  });

  it("validates memory:* Webview bridge messages strictly", () => {
    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "memory:resumeInvestigation",
        payload: { investigationId: "inv_123" },
      }).ok
    ).toBe(true);

    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "memory:resumeInvestigation",
        payload: { investigationId: "" },
      }).ok
    ).toBe(false);

    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "memory:addNote",
        payload: { title: "Policy", content: "Never mix retrieval with memory" },
      }).ok
    ).toBe(true);

    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "memory:saveProjectSummary",
        payload: { summaryText: "Core engine", keyModules: ["storage", "memory"] },
      }).ok
    ).toBe(true);

    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "memory:saveProjectSummary",
        payload: { summaryText: "Invalid", keyModules: [123] },
      }).ok
    ).toBe(false);
  });
});
