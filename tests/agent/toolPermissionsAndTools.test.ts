import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HiveToolRegistry } from "../../src/agent/hiveTools.js";
import { DEFAULT_TOOL_PERMISSION_POLICY, type ToolExecutionDeps } from "../../src/agent/types.js";
import { DEFAULT_SCANNER_SETTINGS } from "../../src/config/settings.js";
import { createLogger } from "../../src/logging/logger.js";
import { CodeParserService } from "../../src/parser/codeParserService.js";
import { HybridRetriever } from "../../src/retrieval/hybridRetriever.js";
import { HiveIndexRepository } from "../../src/storage/hiveIndexRepository.js";
import { PersistentIndexer } from "../../src/storage/persistentIndexer.js";
import { openManagedSqliteDatabase } from "../../src/storage/sqliteDatabase.js";
import { discoverWorkspaceFiles } from "../../src/workspace/workspaceDiscovery.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) => fs.rm(dir, { recursive: true, force: true }))
  );
});

async function createSampleWorkspaceFixture() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "hive-phase06-tools-"));
  tempDirs.push(base);
  const ws = path.join(base, "app");
  const outsideSecret = path.join(base, "outside-secret.txt");
  const dbDir = path.join(base, "db");

  await fs.mkdir(path.join(ws, "src"), { recursive: true });
  await fs.mkdir(path.join(ws, "node_modules", "pkg"), { recursive: true });
  await fs.writeFile(outsideSecret, "TOP_SECRET_EXTERNAL=1\n", "utf8");
  await fs.writeFile(path.join(ws, ".env"), "DB_PASS=super_secret\n", "utf8");
  await fs.writeFile(path.join(ws, "node_modules", "pkg", "index.js"), "export const x = 1;\n", "utf8");
  await fs.writeFile(
    path.join(ws, "src", "service.ts"),
    [
      "export function computeTotal(price: number, qty: number): number {",
      "  return price * qty;",
      "}",
    ].join("\n"),
    "utf8"
  );
  await fs.writeFile(
    path.join(ws, "src", "controller.ts"),
    [
      "import { computeTotal } from './service';",
      "export function handleOrder(qty: number): number {",
      "  return computeTotal(25, qty);",
      "}",
    ].join("\n"),
    "utf8"
  );

  // Best-effort symlink outside root (may be skipped cleanly if Windows privilege unavailable)
  let symlinkCreated = false;
  try {
    await fs.symlink(outsideSecret, path.join(ws, "src", "escape-link.txt"));
    symlinkCreated = true;
  } catch {
    symlinkCreated = false;
  }

  const logger = createLogger("tools-test", { write: () => undefined }, "warn");
  const parserService = new CodeParserService({ logger });
  const conn = openManagedSqliteDatabase({ dbPath: path.join(dbDir, "idx.sqlite"), logger });
  const repo = new HiveIndexRepository(conn);
  const indexer = new PersistentIndexer({ repository: repo, parserService, logger });
  const roots = [{ id: "root-app-1", name: "app", rootPath: ws }];
  const scan = await discoverWorkspaceFiles({ roots, settings: DEFAULT_SCANNER_SETTINGS, logger });
  await indexer.syncWorkspace(roots, scan.files);

  const retriever = new HybridRetriever({
    getRoots: () => roots,
    getScannerSettings: () => DEFAULT_SCANNER_SETTINGS,
    getRepository: () => repo,
    logger,
    baseDistDir: path.resolve("dist"),
  });

  const navigateSpy = vi.fn(async (ref) => ({
    ok: true,
    status: "navigated" as const,
    relativePath: ref.relativePath,
    startLine: ref.startLine,
    endLine: ref.endLine ?? ref.startLine,
    startColumn: 1,
    endColumn: 1,
    symbolName: ref.symbolName ?? null,
    message: `Opened ${ref.relativePath}`,
  }));

  const deps: ToolExecutionDeps = {
    retriever,
    getRoots: () => roots,
    getScannerSettings: () => DEFAULT_SCANNER_SETTINGS,
    getRepository: () => repo,
    getSelectedCode: async () => ({
      rootId: "root-app-1",
      rootName: "app",
      relativePath: "src/controller.ts",
      startLine: 2,
      endLine: 4,
      selectedText: "export function handleOrder(qty: number): number {",
    }),
    openSourceLocation: navigateSpy,
    policy: { ...DEFAULT_TOOL_PERMISSION_POLICY, allowNavigation: false, maxToolCallsPerRun: 12 },
    logger,
  };

  return {
    symlinkCreated,
    navigateSpy,
    deps,
    dispose: () => {
      parserService.dispose();
      repo.close();
    },
  };
}

describe("HiveToolRegistry & permission boundaries (Phase 06)", () => {
  it("executes all 9 narrow tools with typed outputs and blocks sensitive/traversal paths", async () => {
    const fixture = await createSampleWorkspaceFixture();
    const registry = new HiveToolRegistry();

    try {
      expect(registry.getDeclarations().map((d) => d.name).sort()).toEqual([
        "findUsages",
        "getFileContents",
        "getSelectedCode",
        "openSourceLocation",
        "retrieveImports",
        "retrievePreviousInvestigation",
        "retrieveSnippet",
        "searchSymbol",
        "searchWorkspace",
      ]);

      // 1. searchWorkspace & 2. searchSymbol
      const wsRes = await registry.executeTool(
        "searchWorkspace",
        { query: "computeTotal", maxResults: 4 },
        fixture.deps
      );
      expect(wsRes.ok).toBe(true);
      expect(JSON.stringify(wsRes.data)).toContain("src/service.ts");

      const symRes = await registry.executeTool(
        "searchSymbol",
        { symbolName: "handleOrder" },
        fixture.deps
      );
      expect(symRes.ok).toBe(true);
      expect((symRes.data["symbols"] as Array<{ name: string }>)[0]?.name).toBe("handleOrder");

      // 3. retrieveSnippet & 4. getFileContents
      const snipRes = await registry.executeTool(
        "retrieveSnippet",
        { relativePath: "src/service.ts", startLine: 1, endLine: 2 },
        fixture.deps
      );
      expect(snipRes.ok).toBe(true);
      expect(String(snipRes.data["content"])).toContain("computeTotal");

      const fileRes = await registry.executeTool(
        "getFileContents",
        { relativePath: "src/controller.ts", startLine: 1, maxLines: 10 },
        fixture.deps
      );
      expect(fileRes.ok).toBe(true);
      expect(String(fileRes.data["content"])).toContain("handleOrder");

      // 5. getSelectedCode
      const selRes = await registry.executeTool("getSelectedCode", {}, fixture.deps);
      expect(selRes.ok).toBe(true);
      expect(selRes.data["relativePath"]).toBe("src/controller.ts");

      // 6. findUsages & 7. retrieveImports
      const usageRes = await registry.executeTool(
        "findUsages",
        { symbolName: "computeTotal", relativePath: "src/service.ts" },
        fixture.deps
      );
      expect(usageRes.ok).toBe(true);
      expect(JSON.stringify(usageRes.data)).toContain("src/controller.ts");

      const impRes = await registry.executeTool(
        "retrieveImports",
        { relativePath: "src/controller.ts" },
        fixture.deps
      );
      expect(impRes.ok).toBe(true);
      expect(JSON.stringify(impRes.data["imports"])).toContain("./service");

      // 8. openSourceLocation denied by default policy, allowed when explicitly enabled
      const deniedNav = await registry.executeTool(
        "openSourceLocation",
        { relativePath: "src/service.ts", startLine: 1 },
        fixture.deps
      );
      expect(deniedNav.ok).toBe(false);
      expect(deniedNav.denied).toBe(true);
      expect(fixture.navigateSpy).not.toHaveBeenCalled();

      const allowedNav = await registry.executeTool(
        "openSourceLocation",
        { relativePath: "src/service.ts", startLine: 1 },
        { ...fixture.deps, policy: { ...fixture.deps.policy, allowNavigation: true } }
      );
      expect(allowedNav.ok).toBe(true);
      expect(fixture.navigateSpy).toHaveBeenCalledTimes(1);

      // 9. retrievePreviousInvestigation reports unavailability honestly in Phase 06
      const prevRes = await registry.executeTool(
        "retrievePreviousInvestigation",
        { query: "checkout flow" },
        fixture.deps
      );
      expect(prevRes.ok).toBe(true);
      expect(prevRes.data["available"]).toBe(false);

      // Security checks: traversal, sensitive file, excluded directory, symlink escape
      const envRead = await registry.executeTool(
        "getFileContents",
        { relativePath: ".env" },
        fixture.deps
      );
      expect(envRead.ok).toBe(false);
      expect(envRead.denied).toBe(true);

      const traversalRead = await registry.executeTool(
        "getFileContents",
        { relativePath: "../outside-secret.txt" },
        fixture.deps
      );
      expect(traversalRead.ok).toBe(false);
      expect(traversalRead.denied).toBe(true);

      const nodeModulesRead = await registry.executeTool(
        "getFileContents",
        { relativePath: "node_modules/pkg/index.js" },
        fixture.deps
      );
      expect(nodeModulesRead.ok).toBe(false);
      expect(nodeModulesRead.denied).toBe(true);

      if (fixture.symlinkCreated) {
        const symlinkRead = await registry.executeTool(
          "getFileContents",
          { relativePath: "src/escape-link.txt" },
          fixture.deps
        );
        expect(symlinkRead.ok).toBe(false);
        expect(symlinkRead.denied).toBe(true);
      }

      // Unknown tool blocked cleanly
      const unknownTool = await registry.executeTool("runShellCommand", {}, fixture.deps);
      expect(unknownTool.ok).toBe(false);
      expect(unknownTool.denied).toBe(true);
    } finally {
      fixture.dispose();
    }
  });
});
