import * as fs from "node:fs";
import path from "node:path";
import { Database } from "node-sqlite3-wasm";
import { HiveError, type Logger } from "../logging/logger.js";
import {
  applyMigrations,
  getAppliedSchemaVersion,
  LATEST_SCHEMA_VERSION,
  SCHEMA_MIGRATIONS,
  type MigrationDefinition,
} from "./migrations.js";
import type { DatabasePragmasReport } from "./types.js";

export interface SqliteConnectionOptions {
  readonly dbPath: string;
  readonly logger: Logger;
  readonly busyTimeoutMs?: number;
  readonly migrations?: readonly MigrationDefinition[];
}

export interface ManagedSqliteConnection {
  readonly dbPath: string;
  readonly backupPath: string;
  readonly pragmas: DatabasePragmasReport;
  readonly schemaVersion: number;
  readonly recoveredFromCorruption: boolean;
  getDatabase(): Database;
  runInTransaction<T>(fn: (db: Database) => T): T;
  createBackup(targetPath?: string): string;
  verifyIntegrity(): boolean;
  close(): void;
}

const REQUIRED_TABLES = [
  "schema_migrations",
  "workspaces",
  "files",
  "symbols",
  "imports",
  "exports",
  "relationships",
  "symbol_references",
  "indexing_metadata",
  "symbols_fts",
  "conversations",
  "conversation_messages",
  "project_summaries",
  "investigations",
  "investigation_sources",
  "investigation_tool_runs",
  "memory_notes",
  "investigation_research",
  "architecture_nodes",
  "architecture_edges",
] as const;

function configurePragmas(db: Database, busyTimeoutMs: number): DatabasePragmasReport {
  // Attempt WAL; node-sqlite3-wasm uses a POSIX-like Node VFS without -shm mmap,
  // so SQLite remains in 'delete' journal mode. We inspect and report actual mode.
  const journalRows = db.all("PRAGMA journal_mode = WAL;");
  const actualJournal = String(journalRows[0]?.["journal_mode"] ?? "delete");

  db.exec("PRAGMA foreign_keys = ON;");
  const fkRows = db.all("PRAGMA foreign_keys;");
  const foreignKeys = Number(fkRows[0]?.["foreign_keys"] ?? 0) === 1;

  const timeoutRows = db.all(`PRAGMA busy_timeout = ${Math.max(100, Math.round(busyTimeoutMs))};`);
  const actualTimeout = Number(timeoutRows[0]?.["timeout"] ?? busyTimeoutMs);

  db.exec("PRAGMA synchronous = NORMAL;");
  const syncRows = db.all("PRAGMA synchronous;");
  const synchronous = String(syncRows[0]?.["synchronous"] ?? "1");

  db.exec("PRAGMA temp_store = MEMORY;");
  const tempRows = db.all("PRAGMA temp_store;");
  const tempStore = String(tempRows[0]?.["temp_store"] ?? "2");

  const ftsRows = db.all("SELECT sqlite_compileoption_used('ENABLE_FTS5') AS enabled;");
  const fts5Available = Number(ftsRows[0]?.["enabled"] ?? 0) === 1;

  return {
    journalMode: actualJournal,
    foreignKeys,
    busyTimeoutMs: actualTimeout,
    synchronous,
    tempStore,
    fts5Available,
  };
}

function checkDatabaseIntegrity(db: Database): boolean {
  try {
    const rows = db.all("PRAGMA quick_check(1);");
    return rows[0]?.["quick_check"] === "ok";
  } catch {
    return false;
  }
}

export function validateSchemaIntegrity(db: Database): void {
  const existingRows = db.all(
    "SELECT name FROM sqlite_master WHERE type IN ('table', 'view')"
  );
  const names = new Set(existingRows.map((row) => String(row["name"] ?? "")));
  for (const required of REQUIRED_TABLES) {
    if (!names.has(required)) {
      throw new HiveError("INVALID_SCHEMA", `Required SQLite table missing: ${required}`);
    }
  }
}

/**
 * Opens and migrates a persistent SQLite database with corruption detection,
 * pre-migration backups, PRAGMA tuning, and transaction helpers.
 */
export function openManagedSqliteDatabase(options: SqliteConnectionOptions): ManagedSqliteConnection {
  const logger = options.logger.child("sqlite");
  const dbPath = path.resolve(options.dbPath);
  const backupPath = `${dbPath}.bak`;
  const busyTimeoutMs = options.busyTimeoutMs ?? 5000;
  const migrations = options.migrations ?? SCHEMA_MIGRATIONS;

  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  let recoveredFromCorruption = false;
  let db: Database;

  const openAndCheck = (targetPath: string): Database => {
    const instance = new Database(targetPath);
    try {
      instance.exec(`PRAGMA busy_timeout = ${Math.max(100, Math.round(busyTimeoutMs))};`);
      if (!checkDatabaseIntegrity(instance)) {
        throw new HiveError("CORRUPT_DATABASE", `Integrity check failed for ${targetPath}`);
      }
      return instance;
    } catch (err) {
      if (instance.isOpen) {
        instance.close();
      }
      throw err;
    }
  };

  try {
    db = openAndCheck(dbPath);
  } catch (error) {
    logger.error("SQLite database failed to open or failed integrity check; attempting recovery", error, {
      dbPath,
    });
    recoveredFromCorruption = true;

    if (fs.existsSync(dbPath)) {
      const quarantinePath = `${dbPath}.corrupt.${Date.now()}`;
      fs.renameSync(dbPath, quarantinePath);
      logger.warn("Quarantined corrupted SQLite file", { quarantinePath });
    }

    if (fs.existsSync(backupPath)) {
      try {
        fs.copyFileSync(backupPath, dbPath);
        db = openAndCheck(dbPath);
        logger.info("Restored SQLite database from backup", { backupPath });
      } catch (backupError) {
        logger.warn("Backup restore also failed; creating fresh SQLite database", {
          message: backupError instanceof Error ? backupError.message : String(backupError),
        });
        if (fs.existsSync(dbPath)) {
          fs.rmSync(dbPath, { force: true });
        }
        db = openAndCheck(dbPath);
      }
    } else {
      db = openAndCheck(dbPath);
    }
  }

  let pragmas: DatabasePragmasReport;
  let schemaVersion: number;

  try {
    pragmas = configurePragmas(db, busyTimeoutMs);
    const existingVersion = getAppliedSchemaVersion(db);
    if (existingVersion > 0 && existingVersion < LATEST_SCHEMA_VERSION && fs.existsSync(dbPath)) {
      fs.copyFileSync(dbPath, backupPath);
      logger.info("Created pre-migration database backup", { backupPath, existingVersion });
    }

    schemaVersion = applyMigrations(db, logger, migrations);
    if (migrations === SCHEMA_MIGRATIONS) {
      validateSchemaIntegrity(db);
    }
  } catch (error) {
    if (db.isOpen) {
      db.close();
    }
    throw error;
  }

  logger.info("Opened persistent SQLite database", {
    dbPath,
    schemaVersion,
    journalMode: pragmas.journalMode,
    foreignKeys: pragmas.foreignKeys,
    fts5Available: pragmas.fts5Available,
    recoveredFromCorruption,
  });

  const connection: ManagedSqliteConnection = {
    dbPath,
    backupPath,
    pragmas,
    schemaVersion,
    recoveredFromCorruption,

    getDatabase(): Database {
      if (!db.isOpen) {
        throw new HiveError("DB_CLOSED", "SQLite database connection is closed.");
      }
      return db;
    },

    runInTransaction<T>(fn: (activeDb: Database) => T): T {
      const activeDb = connection.getDatabase();
      activeDb.exec("BEGIN IMMEDIATE;");
      try {
        const result = fn(activeDb);
        activeDb.exec("COMMIT;");
        return result;
      } catch (error) {
        try {
          if (activeDb.inTransaction) {
            activeDb.exec("ROLLBACK;");
          }
        } catch (rollbackError) {
          logger.error("Failed to rollback transaction", rollbackError);
        }
        throw error;
      }
    },

    createBackup(targetPath = backupPath): string {
      const activeDb = connection.getDatabase();
      if (activeDb.inTransaction) {
        throw new HiveError("BACKUP_IN_TRANSACTION", "Cannot backup while a transaction is active.");
      }
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      const tempBackup = `${targetPath}.tmp`;
      fs.copyFileSync(dbPath, tempBackup);

      // Verify the copied snapshot before replacing the previous backup.
      let verifyDb: Database | undefined;
      try {
        verifyDb = new Database(tempBackup, { fileMustExist: true, readOnly: true });
        if (!checkDatabaseIntegrity(verifyDb)) {
          throw new HiveError("CORRUPT_BACKUP", "Backup snapshot failed SQLite integrity check.");
        }
      } finally {
        if (verifyDb !== undefined && verifyDb.isOpen) {
          verifyDb.close();
        }
      }

      fs.renameSync(tempBackup, targetPath);
      logger.info("Created verified SQLite database backup", { targetPath });
      return targetPath;
    },

    verifyIntegrity(): boolean {
      return checkDatabaseIntegrity(connection.getDatabase());
    },

    close(): void {
      if (db.isOpen) {
        db.close();
        logger.debug("Closed SQLite database connection", { dbPath });
      }
    },
  };

  return connection;
}
