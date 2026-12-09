import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SCANNER_SETTINGS } from "../../src/config/settings.js";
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

async function writeProjectFile(root: string, rel: string, content: string): Promise<string> {
  const full = path.join(root, rel);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, content);
  return full;
}

function createSilentLogger() {
  return createLogger("test-crossfile", { write: () => undefined }, "debug");
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) =>
      fs.rm(dir, { recursive: true, force: true })
    )
  );
});

describe("CrossFileResolver and multi-file semantic resolution", () => {
  it("resolves TypeScript relative, directory index, .js->.ts, tsconfig alias, barrel, inheritance, calls, circular, and unresolved references", async () => {
    const wsDir = await createTempDir("hive-xref-ts-");
    const dbDir = await createTempDir("hive-xref-db-");
    const dbPath = path.join(dbDir, "xref.sqlite");
    const logger = createSilentLogger();

    await writeProjectFile(
      wsDir,
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          paths: {
            "@core/*": ["src/core/*"],
          },
        },
      })
    );

    await writeProjectFile(
      wsDir,
      "src/core/base.ts",
      [
        "export interface Identifiable { id: string; }",
        "export class BaseEntity implements Identifiable {",
        "  id = '1';",
        "}",
      ].join("\n")
    );

    await writeProjectFile(
      wsDir,
      "src/core/index.ts",
      'export { BaseEntity, Identifiable } from "./base";\n'
    );

    await writeProjectFile(
      wsDir,
      "src/utils/format.ts",
      "export function formatLabel(raw: string): string { return raw.trim(); }\n"
    );

    // Circular import between cycleA.ts and cycleB.ts
    await writeProjectFile(
      wsDir,
      "src/cycle/cycleA.ts",
      [
        'import { fromB } from "./cycleB";',
        "export function fromA(): number { return fromB(); }",
      ].join("\n")
    );
    await writeProjectFile(
      wsDir,
      "src/cycle/cycleB.ts",
      [
        'import { fromA } from "./cycleA";',
        "export function fromB(): number { return 1; }",
        "export function callA(): number { return fromA(); }",
      ].join("\n")
    );

    const appFile = await writeProjectFile(
      wsDir,
      "src/app.tsx",
      [
        'import { readFile } from "node:fs/promises";',
        'import { BaseEntity } from "@core/index";',
        'import * as fmt from "./utils/format.js";',
        'import { missingSymbol } from "./doesNotExist";',
        "export class UserModel extends BaseEntity {",
        "  render(name: string): string {",
        "    missingSymbol();",
        "    return fmt.formatLabel(name);",
        "  }",
        "}",
        "export function boot() {",
        "  const m = new UserModel();",
        "  return readFile('x') && m;",
        "}",
      ].join("\n")
    );

    const conn = openManagedSqliteDatabase({ dbPath, logger });
    const repo = new HiveIndexRepository(conn);
    const parser = new CodeParserService({ logger });
    const indexer = new PersistentIndexer({ repository: repo, parserService: parser, logger });

    const roots = [{ id: "ts", name: "TSApp", rootPath: wsDir }];
    const scan = await discoverWorkspaceFiles({ roots, settings: DEFAULT_SCANNER_SETTINGS, logger });
    await indexer.syncWorkspace(roots, scan.files);

    const storedApp = repo.getFileByPath(path.resolve(appFile));
    expect(storedApp).not.toBeNull();
    const rels = repo.getRelationshipsForFile(storedApp?.id ?? "");

    // Confirmed extends BaseEntity via @core/index -> ./base barrel re-export
    const extendsRel = rels.find(
      (r) => r.relationshipType === "extends" && r.targetName === "BaseEntity"
    );
    expect(extendsRel?.resolutionStatus).toBe("confirmed");
    expect(extendsRel?.confidence).toBeGreaterThanOrEqual(0.9);
    expect(extendsRel?.targetFileId).not.toBeNull();

    // Confirmed namespace call fmt.formatLabel via .js -> .ts ESM mapping
    const fmtCall = rels.find(
      (r) => r.relationshipType === "calls" && r.targetName === "fmt.formatLabel"
    );
    expect(fmtCall?.resolutionStatus).toBe("confirmed");
    expect(fmtCall?.targetSymbolId).not.toBeNull();

    // External node:fs/promises import and missingSymbol call remain unresolved (never guessed)
    const extImport = rels.find(
      (r) => r.relationshipType === "imports" && r.targetName === "node:fs/promises"
    );
    expect(extImport?.resolutionStatus).toBe("unresolved");
    expect(extImport?.confidence).toBe(0);

    const missingCall = rels.find(
      (r) => r.relationshipType === "calls" && r.targetName === "missingSymbol"
    );
    expect(missingCall?.resolutionStatus).toBe("unresolved");

    // Same-file new UserModel() confirmed
    const newRef = rels.find(
      (r) => r.relationshipType === "references" && r.targetName === "UserModel"
    );
    expect(newRef?.resolutionStatus).toBe("confirmed");

    // Incremental cross-file re-resolution: create ./doesNotExist.ts and verify app.tsx resolves without reparsing app.tsx!
    const parseSpy = vi.spyOn(parser, "parseText");
    const newDep = await writeProjectFile(
      wsDir,
      "src/doesNotExist.ts",
      "export function missingSymbol(): void {}\n"
    );

    await indexer.applyWatchEvents(
      [{ type: "created", path: newDep }],
      roots,
      DEFAULT_SCANNER_SETTINGS
    );

    // Only doesNotExist.ts should have been parsed, NOT app.tsx
    expect(parseSpy.mock.calls.map((c) => path.resolve(c[0].filePath))).toEqual([
      path.resolve(newDep),
    ]);

    const updatedRels = repo.getRelationshipsForFile(storedApp?.id ?? "");
    const nowResolvedCall = updatedRels.find(
      (r) => r.relationshipType === "calls" && r.targetName === "missingSymbol"
    );
    expect(nowResolvedCall?.resolutionStatus).toBe("confirmed");
    expect(nowResolvedCall?.targetFileId).not.toBeNull();

    parser.dispose();
    repo.close();
  });

  it("resolves Python and Java cross-file imports, inheritance, calls, and ambiguity", async () => {
    const wsDir = await createTempDir("hive-xref-pyjava-");
    const dbDir = await createTempDir("hive-xref-pyjava-db-");
    const dbPath = path.join(dbDir, "pyjava.sqlite");
    const logger = createSilentLogger();

    // Python multi-file
    await writeProjectFile(wsDir, "pkg/__init__.py", "");
    await writeProjectFile(
      wsDir,
      "pkg/base.py",
      "class BaseWorker:\n    pass\n\ndef clean_text(s: str) -> str:\n    return s.strip()\n"
    );
    const pyChild = await writeProjectFile(
      wsDir,
      "pkg/worker.py",
      [
        "from .base import BaseWorker, clean_text as normalize",
        "class SyncWorker(BaseWorker):",
        "    def run(self, val: str) -> str:",
        "        return normalize(val)",
      ].join("\n")
    );

    // Java multi-file (explicit import + overloaded call ambiguity)
    await writeProjectFile(
      wsDir,
      "java/com/acme/Repo.java",
      [
        "package com.acme;",
        "public interface Repo {",
        "  void save(String id);",
        "}",
      ].join("\n")
    );
    await writeProjectFile(
      wsDir,
      "java/com/acme/Helper.java",
      [
        "package com.acme;",
        "public class Helper {",
        "  public static void run(String a) {}",
        "  public static void run(int b) {}",
        "}",
      ].join("\n")
    );
    const javaSvc = await writeProjectFile(
      wsDir,
      "java/com/acme/Service.java",
      [
        "package com.acme;",
        "import com.acme.Repo;",
        "import com.acme.Helper;",
        "public class Service implements Repo {",
        "  public void save(String id) { Helper.run(id); }",
        "}",
      ].join("\n")
    );

    const conn = openManagedSqliteDatabase({ dbPath, logger });
    const repo = new HiveIndexRepository(conn);
    const parser = new CodeParserService({ logger });
    const indexer = new PersistentIndexer({ repository: repo, parserService: parser, logger });

    const roots = [{ id: "pj", name: "Mixed", rootPath: wsDir }];
    const scan = await discoverWorkspaceFiles({ roots, settings: DEFAULT_SCANNER_SETTINGS, logger });
    await indexer.syncWorkspace(roots, scan.files);

    const storedPy = repo.getFileByPath(path.resolve(pyChild));
    const pyRels = repo.getRelationshipsForFile(storedPy?.id ?? "");
    expect(
      pyRels.find((r) => r.relationshipType === "extends" && r.targetName === "BaseWorker")
        ?.resolutionStatus
    ).toBe("confirmed");
    expect(
      pyRels.find((r) => r.relationshipType === "calls" && r.targetName === "normalize")
        ?.resolutionStatus
    ).toBe("confirmed");

    const storedJava = repo.getFileByPath(path.resolve(javaSvc));
    const javaRels = repo.getRelationshipsForFile(storedJava?.id ?? "");
    expect(
      javaRels.find((r) => r.relationshipType === "implements" && r.targetName === "Repo")
        ?.resolutionStatus
    ).toBe("confirmed");
    expect(
      javaRels.find((r) => r.relationshipType === "calls" && r.targetName === "Helper.run")
        ?.resolutionStatus
    ).toBe("ambiguous");

    parser.dispose();
    repo.close();
  });
});
