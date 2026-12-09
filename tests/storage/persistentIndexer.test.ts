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

function createSilentLogger() {
  return createLogger("test-indexer", { write: () => undefined }, "debug");
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) =>
      fs.rm(dir, { recursive: true, force: true })
    )
  );
});

describe("PersistentIndexer incremental SQLite indexing", () => {
  it("indexes files, persists across restarts, skips unchanged content, and handles updates, renames, deletions, and duplicates", async () => {
    const workspaceDir = await createTempDir("hive-idx-ws-");
    const dbDir = await createTempDir("hive-idx-db-");
    const dbPath = path.join(dbDir, "hive-index.sqlite");
    const logger = createSilentLogger();

    const fileA = path.join(workspaceDir, "src", "service.ts");
    const fileB = path.join(workspaceDir, "src", "util.py");
    await fs.mkdir(path.dirname(fileA), { recursive: true });
    await fs.writeFile(
      fileA,
      [
        'import { helper } from "./helper";',
        "export class AuthService {",
        "  login(user: string): boolean {",
        "    return user.length > 0;",
        "  }",
        "}",
      ].join("\n")
    );
    await fs.writeFile(fileB, "def hash_token(val: str) -> str:\n    return val\n");

    const roots = [{ id: "root-1", name: "Repo", rootPath: workspaceDir }];

    // 1. Initial index
    const conn1 = openManagedSqliteDatabase({ dbPath, logger });
    const repo1 = new HiveIndexRepository(conn1);
    const parser1 = new CodeParserService({ logger });
    const indexer1 = new PersistentIndexer({ repository: repo1, parserService: parser1, logger });

    const scan1 = await discoverWorkspaceFiles({
      roots,
      settings: DEFAULT_SCANNER_SETTINGS,
      logger,
    });
    const stats1 = await indexer1.syncWorkspace(roots, scan1.files);

    expect(stats1.filesIndexed).toBe(2);
    expect(stats1.symbolsStored).toBe(3); // AuthService, login, hash_token
    expect(stats1.importsStored).toBe(1);
    expect(stats1.exportsStored).toBe(1);
    expect(stats1.relationshipsStored).toBe(2); // 1 contains + 1 unresolved import

    // Verify FTS5 table populated
    const ftsMatches = conn1
      .getDatabase()
      .all("SELECT name, kind FROM symbols_fts WHERE symbols_fts MATCH ?", ["AuthService"]);
    expect(ftsMatches).toEqual([{ name: "AuthService", kind: "class" }]);

    // Close DB & parser to simulate VS Code restart
    parser1.dispose();
    repo1.close();

    // 2. Restart: reopen DB and verify unchanged files are skipped without re-parsing
    const conn2 = openManagedSqliteDatabase({ dbPath, logger });
    const repo2 = new HiveIndexRepository(conn2);
    const parser2 = new CodeParserService({ logger });
    const parseTextSpy = vi.spyOn(parser2, "parseText");
    const indexer2 = new PersistentIndexer({ repository: repo2, parserService: parser2, logger });

    const scan2 = await discoverWorkspaceFiles({
      roots,
      settings: DEFAULT_SCANNER_SETTINGS,
      logger,
    });
    const stats2 = await indexer2.syncWorkspace(roots, scan2.files);

    expect(stats2.filesIndexed).toBe(0);
    expect(stats2.filesSkippedUnchanged).toBe(2);
    expect(parseTextSpy).not.toHaveBeenCalled();

    // 3. Touch file mtime/size-preserving rewrite with identical content -> skipped via SHA-256 contentHash
    const originalA = await fs.readFile(fileA, "utf8");
    const futureTime = new Date(Date.now() + 5000);
    await fs.writeFile(fileA, originalA);
    await fs.utimes(fileA, futureTime, futureTime);

    const watchSameHash = await indexer2.applyWatchEvents(
      [{ type: "modified", path: fileA }],
      roots,
      DEFAULT_SCANNER_SETTINGS
    );
    expect(watchSameHash.filesSkippedSameHash).toBe(1);
    expect(watchSameHash.filesIndexed).toBe(0);
    expect(parseTextSpy).not.toHaveBeenCalled();

    // 4. Modify fileA content (replace login with logout) -> stale symbols removed, no duplicates
    await fs.writeFile(
      fileA,
      [
        'import { helper } from "./helper";',
        "export class AuthService {",
        "  logout(): void {}",
        "}",
      ].join("\n")
    );
    const watchModify = await indexer2.applyWatchEvents(
      [
        { type: "modified", path: fileA },
        { type: "modified", path: fileA }, // duplicate event
      ],
      roots,
      DEFAULT_SCANNER_SETTINGS
    );
    expect(watchModify.filesIndexed).toBeGreaterThanOrEqual(1);

    const storedFileA = repo2.getFileByPath(path.resolve(fileA));
    expect(storedFileA).not.toBeNull();
    const symsA = repo2.getSymbolsForFile(storedFileA?.id ?? "");
    expect(symsA.map((s) => s.name)).toEqual(["AuthService", "logout"]);

    const staleFts = conn2
      .getDatabase()
      .all("SELECT name FROM symbols_fts WHERE symbols_fts MATCH ?", ["login"]);
    expect(staleFts).toEqual([]);

    // 5. Rename fileB -> utilRenamed.py
    const fileBRenamed = path.join(workspaceDir, "src", "utilRenamed.py");
    await fs.rename(fileB, fileBRenamed);
    const watchRename = await indexer2.applyWatchEvents(
      [{ type: "renamed", oldPath: fileB, path: fileBRenamed }],
      roots,
      DEFAULT_SCANNER_SETTINGS
    );
    expect(watchRename.filesRenamed).toBe(1);
    expect(repo2.getFileByPath(path.resolve(fileB))).toBeNull();
    expect(repo2.getFileByPath(path.resolve(fileBRenamed))).not.toBeNull();

    // 6. Delete fileBRenamed -> removed from files, symbols, and FTS5
    await fs.unlink(fileBRenamed);
    const watchDelete = await indexer2.applyWatchEvents(
      [{ type: "deleted", path: fileBRenamed }],
      roots,
      DEFAULT_SCANNER_SETTINGS
    );
    expect(watchDelete.filesDeleted).toBe(1);
    expect(repo2.getCounts().files).toBe(1);
    expect(repo2.getCounts().symbols).toBe(2);
    expect(repo2.getCounts().ftsRows).toBe(2);

    parser2.dispose();
    repo2.close();
  });

  it("handles empty/missing workspace and measures 50-file indexing vs warm unchanged sync", async () => {
    const workspaceDir = await createTempDir("hive-perf-ws-");
    const dbDir = await createTempDir("hive-perf-db-");
    const dbPath = path.join(dbDir, "perf.sqlite");
    const logger = createSilentLogger();

    await fs.mkdir(path.join(workspaceDir, "src"), { recursive: true });
    for (let i = 0; i < 50; i += 1) {
      await fs.writeFile(
        path.join(workspaceDir, "src", `mod_${i}.ts`),
        `export function fn_${i}(x: number): number { return x + ${i}; }\n`
      );
    }

    const conn = openManagedSqliteDatabase({ dbPath, logger });
    const repo = new HiveIndexRepository(conn);
    const parser = new CodeParserService({ logger });
    const indexer = new PersistentIndexer({ repository: repo, parserService: parser, logger });

    // Empty workspace check
    const emptyStats = await indexer.syncWorkspace([], []);
    expect(emptyStats.filesIndexed).toBe(0);

    // 50-file cold index
    const roots = [{ id: "perf", name: "PerfRepo", rootPath: workspaceDir }];
    const scan = await discoverWorkspaceFiles({
      roots,
      settings: DEFAULT_SCANNER_SETTINGS,
      logger,
    });
    const coldStats = await indexer.syncWorkspace(roots, scan.files);
    expect(coldStats.filesIndexed).toBe(50);
    expect(coldStats.symbolsStored).toBe(50);

    // 50-file warm incremental sync
    const warmStats = await indexer.syncWorkspace(roots, scan.files);
    expect(warmStats.filesIndexed).toBe(0);
    expect(warmStats.filesSkippedUnchanged).toBe(50);

    // Log measured timings for verification output
    console.info(
      `[Phase03 Benchmark] 50-file cold index: ${coldStats.durationMs}ms; warm unchanged sync: ${warmStats.durationMs}ms`
    );

    parser.dispose();
    repo.close();
  });
});
