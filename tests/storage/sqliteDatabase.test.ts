import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "node-sqlite3-wasm";
import { afterEach, describe, expect, it } from "vitest";
import { createLogger } from "../../src/logging/logger.js";
import { HiveIndexRepository } from "../../src/storage/hiveIndexRepository.js";
import { SCHEMA_MIGRATIONS } from "../../src/storage/migrations.js";
import { openManagedSqliteDatabase } from "../../src/storage/sqliteDatabase.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createSilentLogger() {
  return createLogger("test-sqlite", { write: () => undefined }, "debug");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Managed SQLite database, PRAGMAs, migrations, and fault recovery", () => {
  it("applies schema v1, configures supported PRAGMAs, enables FTS5, and rolls back failed transactions", () => {
    const dir = createTempDir("hive-db-");
    const dbPath = path.join(dir, "index.sqlite");
    const conn = openManagedSqliteDatabase({
      dbPath,
      logger: createSilentLogger(),
    });

    expect(conn.schemaVersion).toBe(SCHEMA_MIGRATIONS[SCHEMA_MIGRATIONS.length - 1]?.version);
    expect(conn.recoveredFromCorruption).toBe(false);
    expect(conn.pragmas.foreignKeys).toBe(true);
    expect(conn.pragmas.busyTimeoutMs).toBe(5000);
    expect(conn.pragmas.fts5Available).toBe(true);

    // Insert a workspace cleanly, then fail mid-transaction and verify rollback
    const db = conn.getDatabase();
    db.run(
      "INSERT INTO workspaces (id, name, root_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      ["ws-1", "HIVE", "/repo/HIVE", "2026-12-09T00:00:00Z", "2026-12-09T00:00:00Z"]
    );

    expect(() =>
      conn.runInTransaction((txDb) => {
        txDb.run(
          `INSERT INTO files (id, workspace_id, path, relative_path, language, size_bytes, mtime_ms, content_hash, parser_status, indexed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          ["f-1", "ws-1", "/repo/HIVE/a.ts", "a.ts", "typescript", 10, 1, "hash1", "ok", "2026-12-09T00:00:00Z"]
        );
        throw new Error("Simulated write crash");
      })
    ).toThrow("Simulated write crash");

    const fileRow = db.get("SELECT id FROM files WHERE id = ?", ["f-1"]);
    expect(fileRow).toBeNull();

    // Foreign key constraint enforcement
    expect(() =>
      db.run(
        `INSERT INTO files (id, workspace_id, path, relative_path, language, size_bytes, mtime_ms, content_hash, parser_status, indexed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ["f-orphan", "missing-ws", "/repo/x.ts", "x.ts", "typescript", 1, 1, "h", "ok", "2026-12-09T00:00:00Z"]
      )
    ).toThrow();

    conn.close();
  });

  it("runs schema migrations and rejects unknown newer schema versions or failing migrations", () => {
    const dir = createTempDir("hive-migrate-");
    const dbPath = path.join(dir, "migrate.sqlite");
    const logger = createSilentLogger();

    const baseVersion = SCHEMA_MIGRATIONS[SCHEMA_MIGRATIONS.length - 1]?.version ?? 0;
    const conn1 = openManagedSqliteDatabase({ dbPath, logger });
    expect(conn1.schemaVersion).toBe(baseVersion);
    conn1.close();

    // Apply next migration
    const nextVersion = baseVersion + 1;
    const nextMigrations = [
      ...SCHEMA_MIGRATIONS,
      {
        version: nextVersion,
        name: "add_test_note_column",
        statements: ["ALTER TABLE workspaces ADD COLUMN notes TEXT;"],
      },
    ];
    const conn2 = openManagedSqliteDatabase({ dbPath, logger, migrations: nextMigrations });
    expect(conn2.schemaVersion).toBe(nextVersion);
    conn2.close();

    // Opening a newer DB with older migrations must reject with INVALID_SCHEMA_VERSION
    expect(() => openManagedSqliteDatabase({ dbPath, logger })).toThrow(/newer than supported version/i);

    // Failing migration must throw MIGRATION_FAILED and roll back
    const badVersion = baseVersion + 2;
    const badMigration = [
      ...nextMigrations,
      {
        version: badVersion,
        name: "broken_sql",
        statements: ["CREATE TABLE bad_syntax_table (;;;"],
      },
    ];
    expect(() => openManagedSqliteDatabase({ dbPath, logger, migrations: badMigration })).toThrow(
      new RegExp(`Migration v${badVersion}`, "i")
    );
  });

  it("quarantines a corrupted database and recovers from backup", () => {
    const dir = createTempDir("hive-corrupt-");
    const dbPath = path.join(dir, "hive.sqlite");
    const logger = createSilentLogger();

    const conn = openManagedSqliteDatabase({ dbPath, logger });
    const repo = new HiveIndexRepository(conn);
    repo.upsertWorkspace({
      id: "ws-backup",
      name: "BackupRepo",
      rootPath: "/repo/backup",
      createdAt: "2026-12-09T00:00:00Z",
      updatedAt: "2026-12-09T00:00:00Z",
    });
    conn.createBackup();
    repo.close();

    // Corrupt primary database bytes
    fs.writeFileSync(dbPath, "NOT A VALID SQLITE DATABASE HEADER !!");

    const recoveredConn = openManagedSqliteDatabase({ dbPath, logger });
    expect(recoveredConn.recoveredFromCorruption).toBe(true);
    expect(recoveredConn.verifyIntegrity()).toBe(true);

    const recoveredWs = recoveredConn
      .getDatabase()
      .get("SELECT id, name FROM workspaces WHERE id = ?", ["ws-backup"]);
    expect(recoveredWs).toEqual({ id: "ws-backup", name: "BackupRepo" });
    recoveredConn.close();

    const dirEntries = fs.readdirSync(dir);
    expect(dirEntries.some((name) => name.includes(".corrupt."))).toBe(true);
  });

  it("surfaces locked database errors explicitly without silently succeeding", () => {
    const dir = createTempDir("hive-lock-");
    const dbPath = path.join(dir, "locked.sqlite");
    const logger = createSilentLogger();

    const conn1 = openManagedSqliteDatabase({ dbPath, logger, busyTimeoutMs: 100 });
    const conn2 = new Database(dbPath);
    conn2.exec("PRAGMA busy_timeout = 100;");
    conn2.exec("BEGIN EXCLUSIVE;");

    try {
      expect(() =>
        conn1.runInTransaction((db) => {
          db.run(
            "INSERT INTO workspaces (id, name, root_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
            ["ws-lock", "Locked", "/repo/locked", "2026-12-09T00:00:00Z", "2026-12-09T00:00:00Z"]
          );
        })
      ).toThrow();
    } finally {
      if (conn2.inTransaction) {
        conn2.exec("ROLLBACK;");
      }
      conn2.close();
      conn1.close();
    }
  });
});
