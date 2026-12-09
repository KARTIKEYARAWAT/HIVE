import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Database } from "node-sqlite3-wasm";
import { afterEach, describe, expect, it } from "vitest";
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
  return createLogger("test-concurrency", { write: () => undefined }, "debug");
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) =>
      fs.rm(dir, { recursive: true, force: true })
    )
  );
});

describe("SQLite concurrency, shutdown interruption, and backup recovery", () => {
  it("reports DELETE journal mode truthfully and supports simultaneous read/write connections", async () => {
    const wsDir = await createTempDir("hive-rw-ws-");
    const dbDir = await createTempDir("hive-rw-db-");
    const dbPath = path.join(dbDir, "rw.sqlite");
    const logger = createSilentLogger();

    await fs.mkdir(path.join(wsDir, "src"), { recursive: true });
    await fs.writeFile(path.join(wsDir, "src", "one.ts"), "export function one(): number { return 1; }\n");

    const conn = openManagedSqliteDatabase({ dbPath, logger });
    expect(conn.pragmas.journalMode).toBe("delete");

    const repo = new HiveIndexRepository(conn);
    const parser = new CodeParserService({ logger });
    const indexer = new PersistentIndexer({ repository: repo, parserService: parser, logger });

    const roots = [{ id: "r1", name: "Repo", rootPath: wsDir }];
    const scan1 = await discoverWorkspaceFiles({ roots, settings: DEFAULT_SCANNER_SETTINGS, logger });
    await indexer.syncWorkspace(roots, scan1.files);

    // Open an independent read-only connection while writer adds another file
    const reader = new Database(dbPath, { fileMustExist: true, readOnly: true });
    try {
      const initialRows = reader.all("SELECT COUNT(*) AS cnt FROM files");
      expect(initialRows[0]?.["cnt"]).toBe(1);

      const twoPath = path.join(wsDir, "src", "two.ts");
      await fs.writeFile(twoPath, "export function two(): number { return 2; }\n");
      await indexer.applyWatchEvents(
        [{ type: "created", path: twoPath }],
        roots,
        DEFAULT_SCANNER_SETTINGS
      );

      const updatedRows = reader.all("SELECT COUNT(*) AS cnt FROM files");
      expect(updatedRows[0]?.["cnt"]).toBe(2);
      expect(repo.searchSymbolsFts("two")).toHaveLength(1);
    } finally {
      reader.close();
      parser.dispose();
      repo.close();
      expect(repo.isClosed()).toBe(true);
    }
  });

  it("serializes concurrent indexing requests without duplicate rows or lost updates", async () => {
    const wsDir = await createTempDir("hive-serial-ws-");
    const dbDir = await createTempDir("hive-serial-db-");
    const dbPath = path.join(dbDir, "serial.sqlite");
    const logger = createSilentLogger();

    await fs.mkdir(path.join(wsDir, "src"), { recursive: true });
    for (let i = 0; i < 6; i += 1) {
      await fs.writeFile(
        path.join(wsDir, "src", `f${i}.ts`),
        `export function fn${i}(): number { return ${i}; }\n`
      );
    }

    const conn = openManagedSqliteDatabase({ dbPath, logger });
    const repo = new HiveIndexRepository(conn);
    const parser = new CodeParserService({ logger });
    const indexer = new PersistentIndexer({ repository: repo, parserService: parser, logger });

    const roots = [{ id: "r1", name: "Repo", rootPath: wsDir }];
    const scan = await discoverWorkspaceFiles({ roots, settings: DEFAULT_SCANNER_SETTINGS, logger });

    const extraPath = path.join(wsDir, "src", "extra.ts");
    await fs.writeFile(extraPath, "export function extraFn(): number { return 99; }\n");

    await Promise.all([
      indexer.syncWorkspace(roots, scan.files),
      indexer.syncWorkspace(roots, scan.files),
      indexer.applyWatchEvents([{ type: "created", path: extraPath }], roots, DEFAULT_SCANNER_SETTINGS),
    ]);

    expect(repo.getCounts().files).toBe(7);
    expect(repo.getCounts().symbols).toBe(7);
    expect(repo.getCounts().ftsRows).toBe(7);

    parser.dispose();
    repo.close();
  });

  it("handles shutdown interruption during indexing and finishes cleanly on restart", async () => {
    const wsDir = await createTempDir("hive-shutdown-ws-");
    const dbDir = await createTempDir("hive-shutdown-db-");
    const dbPath = path.join(dbDir, "shutdown.sqlite");
    const logger = createSilentLogger();

    await fs.mkdir(path.join(wsDir, "src"), { recursive: true });
    for (let i = 0; i < 15; i += 1) {
      await fs.writeFile(
        path.join(wsDir, "src", `m${i}.ts`),
        `export function m${i}(): number { return ${i}; }\n`
      );
    }

    const conn1 = openManagedSqliteDatabase({ dbPath, logger });
    const repo1 = new HiveIndexRepository(conn1);
    const parser1 = new CodeParserService({ logger });
    const indexer1 = new PersistentIndexer({ repository: repo1, parserService: parser1, logger });

    const roots = [{ id: "r1", name: "Repo", rootPath: wsDir }];
    const scan = await discoverWorkspaceFiles({ roots, settings: DEFAULT_SCANNER_SETTINGS, logger });

    const syncPromise = indexer1.syncWorkspace(roots, scan.files);
    indexer1.requestShutdown();
    await syncPromise;
    await indexer1.waitForIdle();

    expect(repo1.getMetadata("last_run_status")).toBe("interrupted");
    expect(conn1.verifyIntegrity()).toBe(true);
    parser1.dispose();
    repo1.close();

    // Restart and complete full sync cleanly
    const conn2 = openManagedSqliteDatabase({ dbPath, logger });
    const repo2 = new HiveIndexRepository(conn2);
    const parser2 = new CodeParserService({ logger });
    const indexer2 = new PersistentIndexer({ repository: repo2, parserService: parser2, logger });

    await indexer2.syncWorkspace(roots, scan.files);
    expect(repo2.getMetadata("last_run_status")).toBe("ok");
    expect(repo2.getCounts().files).toBe(15);
    expect(repo2.getCounts().symbols).toBe(15);

    const backupFile = conn2.createBackup();
    const backupDb = new Database(backupFile, { fileMustExist: true, readOnly: true });
    expect(backupDb.all("PRAGMA quick_check(1);")[0]?.["quick_check"]).toBe("ok");
    expect(backupDb.all("SELECT COUNT(*) AS cnt FROM files")[0]?.["cnt"]).toBe(15);
    backupDb.close();

    parser2.dispose();
    repo2.close();
  });
});
