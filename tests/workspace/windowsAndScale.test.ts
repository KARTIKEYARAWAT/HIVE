import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_SCANNER_SETTINGS } from "../../src/config/settings.js";
import { createLogger } from "../../src/logging/logger.js";
import { CodeParserService } from "../../src/parser/codeParserService.js";
import { HiveIndexRepository } from "../../src/storage/hiveIndexRepository.js";
import { PersistentIndexer } from "../../src/storage/persistentIndexer.js";
import { openManagedSqliteDatabase } from "../../src/storage/sqliteDatabase.js";
import { isPathEqual, normalizeFsPath } from "../../src/workspace/fileFilter.js";
import { discoverWorkspaceFiles } from "../../src/workspace/workspaceDiscovery.js";

const tempDirs: string[] = [];

async function createTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createSilentLogger() {
  return createLogger("test-win-scale", { write: () => undefined }, "debug");
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) =>
      fs.rm(dir, { recursive: true, force: true })
    )
  );
});

describe("Windows path handling, special characters, and parser LRU bounds", () => {
  it("handles spaces and special characters in workspace, file, and SQLite storage paths", async () => {
    const baseDir = await createTempDir("hive-special-");
    const wsDir = path.join(baseDir, "HIVE Workspace (v3) [test] #1");
    const dbDir = path.join(baseDir, "Storage Dir & Cache (1)");
    const dbPath = path.join(dbDir, "hive index.sqlite");
    const logger = createSilentLogger();

    const fileA = path.join(wsDir, "src & lib", "helper (v1).ts");
    const fileB = path.join(wsDir, "src & lib", "consumer [main].ts");
    await fs.mkdir(path.dirname(fileA), { recursive: true });
    await fs.writeFile(fileA, "export function greetUser(name: string): string { return name; }\n");
    await fs.writeFile(
      fileB,
      [
        'import { greetUser } from "./helper (v1)";',
        "export function runApp(): string {",
        "  return greetUser('HIVE');",
        "}",
      ].join("\n")
    );

    const conn = openManagedSqliteDatabase({ dbPath, logger });
    const repo = new HiveIndexRepository(conn);
    const parser = new CodeParserService({ logger });
    const indexer = new PersistentIndexer({ repository: repo, parserService: parser, logger });

    const roots = [{ id: "sp", name: "SpecialRepo", rootPath: wsDir }];
    const scan = await discoverWorkspaceFiles({ roots, settings: DEFAULT_SCANNER_SETTINGS, logger });
    expect(scan.files).toHaveLength(2);

    const stats = await indexer.syncWorkspace(roots, scan.files);
    expect(stats.filesIndexed).toBe(2);

    const storedConsumer = repo.getFileByPath(normalizeFsPath(fileB));
    expect(storedConsumer).not.toBeNull();
    const rels = repo.getRelationshipsForFile(storedConsumer?.id ?? "");
    expect(
      rels.find((r) => r.relationshipType === "calls" && r.targetName === "greetUser")
        ?.resolutionStatus
    ).toBe("confirmed");

    parser.dispose();
    repo.close();
  });

  it("normalizes Windows drive-letter casing consistently", () => {
    if (process.platform === "win32") {
      expect(normalizeFsPath("c:\\Users\\karti\\HIVE")).toBe("C:\\Users\\karti\\HIVE");
      expect(isPathEqual("c:\\Users\\Karti\\HIVE\\a.ts", "C:\\users\\karti\\hive\\a.ts")).toBe(
        true
      );
    } else {
      expect(isPathEqual("/tmp/hive/a.ts", "/tmp/hive/./a.ts")).toBe(true);
    }
  });

  it("enforces bounded LRU tree cache in CodeParserService", async () => {
    const parser = new CodeParserService({
      logger: createSilentLogger(),
      maxCachedTrees: 2,
    });

    try {
      for (let i = 0; i < 4; i += 1) {
        await parser.parseText({
          filePath: `src/f${i}.ts`,
          language: "typescript",
          sourceText: `export const x${i} = ${i};\n`,
        });
      }
      expect(parser.getCachedTreeCount()).toBe(2);
    } finally {
      parser.dispose();
      expect(parser.getCachedTreeCount()).toBe(0);
    }
  });
});
