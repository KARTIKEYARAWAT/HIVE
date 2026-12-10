import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SCANNER_SETTINGS } from "../../src/config/settings.js";
import type { NavigationSourceReference } from "../../src/contracts/messages.js";
import { NavigationService, type EditorNavigationHost } from "../../src/extension/navigationService.js";
import { createLogger } from "../../src/logging/logger.js";
import { CodeParserService } from "../../src/parser/codeParserService.js";
import { HiveIndexRepository } from "../../src/storage/hiveIndexRepository.js";
import { PersistentIndexer } from "../../src/storage/persistentIndexer.js";
import { openManagedSqliteDatabase } from "../../src/storage/sqliteDatabase.js";
import { discoverWorkspaceFiles } from "../../src/workspace/workspaceDiscovery.js";

const tempDirs: string[] = [];

async function createTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeFile(root: string, rel: string, content: string): Promise<string> {
  const full = path.join(root, rel);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, content, "utf8");
  return full;
}

function createMemoryEditorHost(
  quickPickChoice?: (
    symbolLabel: string,
    candidates: readonly NavigationSourceReference[]
  ) => NavigationSourceReference | undefined
) {
  const opened: {
    filePath: string;
    startLine: number;
    startCharacter: number;
    endLine: number;
    endCharacter: number;
  }[] = [];
  const warnings: string[] = [];
  const errors: string[] = [];

  const host: EditorNavigationHost = {
    async openTextDocument(filePath: string) {
      const content = await fs.readFile(filePath, "utf8");
      const lines = content.split(/\r?\n/);
      return {
        lineCount: lines.length,
        lineAt(index: number) {
          return { text: lines[index] ?? "" };
        },
      };
    },
    async showTextDocument(doc, selection) {
      void doc;
      opened.push({
        filePath: "opened",
        startLine: selection.startLine,
        startCharacter: selection.startCharacter,
        endLine: selection.endLine,
        endCharacter: selection.endCharacter,
      });
    },
    ...(quickPickChoice !== undefined
      ? {
          pickAmbiguousCandidate: async (label, cands) => quickPickChoice(label, cands),
        }
      : {}),
    showWarningMessage: (msg) => warnings.push(msg),
    showErrorMessage: (msg) => errors.push(msg),
  };

  return { host, opened, warnings, errors };
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) => fs.rm(dir, { recursive: true, force: true }))
  );
});

describe("NavigationService (Phase 05 VS Code Source Navigation)", () => {
  it("navigates accurately to files, functions, classes, nested symbols, and revalidated moved symbols", async () => {
    const wsDir = await createTempDir("hive-nav-ws-");
    const dbDir = await createTempDir("hive-nav-db-");
    const logger = createLogger("nav-test", { write: () => undefined }, "debug");

    const sourcePath = await writeFile(
      wsDir,
      "src/service/OrderManager.ts",
      [
        "export class OrderManager {",
        "  calculateTotal(items: readonly number[]): number {",
        "    function addItem(acc: number, next: number): number {",
        "      return acc + next;",
        "    }",
        "    return items.reduce(addItem, 0);",
        "  }",
        "}",
        "export function formatReceipt(total: number): string {",
        "  return `$${total}`;",
        "}",
      ].join("\n")
    );

    const conn = openManagedSqliteDatabase({ dbPath: path.join(dbDir, "nav.sqlite"), logger });
    const repo = new HiveIndexRepository(conn);
    const parser = new CodeParserService({ logger });
    const indexer = new PersistentIndexer({ repository: repo, parserService: parser, logger });
    const roots = [{ id: "root-1", name: "AppRoot", rootPath: wsDir }];

    const scan = await discoverWorkspaceFiles({ roots, settings: DEFAULT_SCANNER_SETTINGS, logger });
    await indexer.syncWorkspace(roots, scan.files);

    const { host, opened, warnings, errors } = createMemoryEditorHost();
    const showTextSpy = vi.spyOn(host, "showTextDocument");
    const openDocSpy = vi.spyOn(host, "openTextDocument");
    const nav = new NavigationService({
      getRoots: () => roots,
      getRepository: () => repo,
      logger,
      editorHost: host,
    });

    // 1. Navigate to file root (no symbol)
    const fileRes = await nav.navigateToReference({
      rootName: "AppRoot",
      relativePath: "src/service/OrderManager.ts",
      startLine: 1,
      symbolName: null,
    });
    expect(fileRes.ok).toBe(true);
    expect(fileRes.status).toBe("navigated");
    expect(openDocSpy).toHaveBeenLastCalledWith(path.resolve(sourcePath));
    expect(showTextSpy).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ startLine: 0, startCharacter: 0 })
    );

    // 2. Navigate to class
    const classRes = await nav.navigateToReference({
      rootName: "AppRoot",
      relativePath: "src/service/OrderManager.ts",
      startLine: 1,
      endLine: 8,
      symbolName: "OrderManager",
      symbolKind: "class",
    });
    expect(classRes.ok).toBe(true);
    expect(classRes.status).toBe("navigated");
    expect(classRes.startLine).toBe(1);
    expect(classRes.endLine).toBe(8);

    // 3. Navigate to nested inner function symbol
    const nestedRes = await nav.navigateToReference({
      rootName: "AppRoot",
      relativePath: "src/service/OrderManager.ts",
      startLine: 3,
      symbolName: "addItem",
      symbolKind: "function",
    });
    expect(nestedRes.ok).toBe(true);
    expect(nestedRes.startLine).toBe(3);
    expect(nestedRes.endLine).toBe(5);
    expect(opened[opened.length - 1]?.startLine).toBe(2); // 0-based line 2 == line 3

    // 4. Stale line revalidation via updated SQLite index when function shifts down by 2 lines
    await writeFile(
      wsDir,
      "src/service/OrderManager.ts",
      [
        "// header 1",
        "// header 2",
        "export class OrderManager {",
        "  calculateTotal(items: readonly number[]): number {",
        "    function addItem(acc: number, next: number): number {",
        "      return acc + next;",
        "    }",
        "    return items.reduce(addItem, 0);",
        "  }",
        "}",
        "export function formatReceipt(total: number): string {",
        "  return `$${total}`;",
        "}",
      ].join("\n")
    );
    const rescan = await discoverWorkspaceFiles({ roots, settings: DEFAULT_SCANNER_SETTINGS, logger });
    await indexer.syncWorkspace(roots, rescan.files);

    const movedFnRes = await nav.navigateToReference({
      rootName: "AppRoot",
      relativePath: "src/service/OrderManager.ts",
      startLine: 9, // old line before edit (now line 11)
      endLine: 11,
      symbolName: "formatReceipt",
      symbolKind: "function",
    });
    expect(movedFnRes.ok).toBe(true);
    expect(movedFnRes.status).toBe("stale_adjusted");
    expect(movedFnRes.startLine).toBe(11);
    expect(movedFnRes.endLine).toBe(13);
    expect(warnings.some((w) => w.includes("Revalidated"))).toBe(true);

    // 5. Stale line past end of shortened file -> clamped cleanly with warning
    const overflowRes = await nav.navigateToReference({
      rootName: "AppRoot",
      relativePath: "src/service/OrderManager.ts",
      startLine: 999,
      endLine: 1005,
      symbolName: null,
    });
    expect(overflowRes.ok).toBe(true);
    expect(overflowRes.status).toBe("stale_adjusted");
    expect(overflowRes.startLine).toBe(13);
    expect(warnings.some((w) => w.includes("exceeds"))).toBe(true);
    expect(errors).toEqual([]);

    parser.dispose();
    repo.close();
  });

  it("rejects invalid paths, path traversal, sensitive files, outside symlinks, and missing files", async () => {
    const wsDir = await createTempDir("hive-nav-sec-ws-");
    const outsideDir = await createTempDir("hive-nav-outside-");
    const logger = createLogger("nav-sec", { write: () => undefined }, "debug");

    await writeFile(wsDir, ".env", "API_SECRET=top_secret\n");
    await writeFile(wsDir, "src/valid.ts", "export const ok = true;\n");
    const outsideSecret = await writeFile(outsideDir, "outside.txt", "OUTSIDE_SECRET\n");

    const { host, opened, errors } = createMemoryEditorHost();
    const nav = new NavigationService({
      getRoots: () => [{ id: "r1", name: "MainRoot", rootPath: wsDir }],
      getRepository: () => undefined,
      logger,
      editorHost: host,
    });

    const invalidCases: NavigationSourceReference[] = [
      { rootName: "MainRoot", relativePath: "../outside.txt", startLine: 1 },
      { rootName: "MainRoot", relativePath: "/etc/passwd", startLine: 1 },
      { rootName: "MainRoot", relativePath: "file:///etc/passwd", startLine: 1 },
      { rootName: "MainRoot", relativePath: ".env", startLine: 1 },
      { rootName: "MainRoot", relativePath: "secrets/prod.key", startLine: 1 },
      { rootName: "UnknownRoot", relativePath: "src/valid.ts", startLine: 1 },
    ];

    for (const ref of invalidCases) {
      const outcome = await nav.navigateToReference(ref);
      expect(outcome.ok).toBe(false);
      expect(outcome.status).toBe("invalid_reference");
    }

    // Missing / deleted file
    const missingOutcome = await nav.navigateToReference({
      rootName: "MainRoot",
      relativePath: "src/deletedFile.ts",
      startLine: 1,
    });
    expect(missingOutcome.ok).toBe(false);
    expect(missingOutcome.status).toBe("missing_file");
    expect(missingOutcome.message).toContain("could not be found");

    // Symlink pointing outside permitted root (skip assertion only if OS blocks symlink creation cleanly)
    const symlinkPath = path.join(wsDir, "src/escape-link.ts");
    let symlinkCreated = false;
    try {
      await fs.symlink(outsideSecret, symlinkPath);
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }
    if (symlinkCreated) {
      const symOutcome = await nav.navigateToReference({
        rootName: "MainRoot",
        relativePath: "src/escape-link.ts",
        startLine: 1,
      });
      expect(symOutcome.ok).toBe(false);
      expect(symOutcome.status).toBe("invalid_reference");
    }

    expect(opened).toHaveLength(0);
    expect(errors.length).toBeGreaterThanOrEqual(7);
  });

  it("handles multi-root workspaces and detects ambiguous symbol definitions cleanly", async () => {
    const rootA = await createTempDir("hive-nav-rootA-");
    const rootB = await createTempDir("hive-nav-rootB-");
    const dbDir = await createTempDir("hive-nav-mrdb-");
    const logger = createLogger("nav-mr", { write: () => undefined }, "debug");

    await writeFile(
      rootA,
      "src/shared/processor.ts",
      "export function processTask(): string { return 'A'; }\n"
    );
    await writeFile(
      rootB,
      "src/shared/processor.ts",
      "export function processTask(): string { return 'B'; }\n"
    );
    await writeFile(
      rootB,
      "src/billing/invoice.ts",
      "export class InvoiceWorker {\n  processTask(): string { return 'Invoice'; }\n}\n"
    );

    const roots = [
      { id: "rA", name: "CoreApp", rootPath: rootA },
      { id: "rB", name: "BillingApp", rootPath: rootB },
    ];
    const conn = openManagedSqliteDatabase({ dbPath: path.join(dbDir, "mr.sqlite"), logger });
    const repo = new HiveIndexRepository(conn);
    const parser = new CodeParserService({ logger });
    const indexer = new PersistentIndexer({ repository: repo, parserService: parser, logger });
    const scan = await discoverWorkspaceFiles({ roots, settings: DEFAULT_SCANNER_SETTINGS, logger });
    await indexer.syncWorkspace(roots, scan.files);

    // Without QuickPick: unpinned relativePath across two roots returns ambiguous status with candidates
    const nonInteractive = createMemoryEditorHost();
    const navNoPick = new NavigationService({
      getRoots: () => roots,
      getRepository: () => repo,
      logger,
      editorHost: nonInteractive.host,
    });

    const ambigFile = await navNoPick.navigateToReference({
      relativePath: "src/shared/processor.ts",
      startLine: 1,
    });
    expect(ambigFile.ok).toBe(false);
    expect(ambigFile.status).toBe("ambiguous");
    expect(ambigFile.candidates?.map((c) => c.rootName)).toEqual(["CoreApp", "BillingApp"]);

    const ambigSym = await navNoPick.navigateToSymbol("processTask");
    expect(ambigSym.ok).toBe(false);
    expect(ambigSym.status).toBe("ambiguous");
    expect(ambigSym.candidates?.length).toBe(3);

    // With QuickPick selection: resolves chosen multi-root match cleanly
    const interactive = createMemoryEditorHost((_label, candidates) =>
      candidates.find((c) => c.rootName === "BillingApp" && c.relativePath === "src/shared/processor.ts")
    );
    const navInteractive = new NavigationService({
      getRoots: () => roots,
      getRepository: () => repo,
      logger,
      editorHost: interactive.host,
    });

    const resolvedPick = await navInteractive.navigateToSymbol("processTask");
    expect(resolvedPick.ok).toBe(true);
    expect(resolvedPick.status).toBe("navigated");
    expect(resolvedPick.rootName).toBe("BillingApp");
    expect(resolvedPick.relativePath).toBe("src/shared/processor.ts");

    parser.dispose();
    repo.close();
  });
});
