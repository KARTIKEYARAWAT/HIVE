import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SCANNER_SETTINGS } from "../../src/config/settings.js";
import { createLogger } from "../../src/logging/logger.js";
import { WorkspaceWatchCoordinator } from "../../src/workspace/fileWatcher.js";
import { ScanScheduler } from "../../src/workspace/scanScheduler.js";

const tempDirs: string[] = [];

async function createTempRoot(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hive-watch-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) =>
      fs.rm(dir, { recursive: true, force: true })
    )
  );
});

describe("ScanScheduler and WorkspaceWatchCoordinator", () => {
  it("handles creation, modification, deletion, rename, debouncing, and duplicate watcher events", async () => {
    const root = await createTempRoot();
    const initialPath = path.join(root, "src", "alpha.ts");
    await fs.mkdir(path.dirname(initialPath), { recursive: true });
    await fs.writeFile(initialPath, "export const alpha = 1;\n");

    const logger = createLogger("test-scheduler", { write: () => undefined }, "debug");
    const scheduler = new ScanScheduler({
      getRoots: () => [{ id: "r1", name: "Repo", rootPath: root }],
      getSettings: () => ({ ...DEFAULT_SCANNER_SETTINGS, debounceMs: 50 }),
      logger,
    });

    const initialResult = await scheduler.scheduleScan("initial");
    expect(initialResult.files.map((f) => f.relativePath)).toEqual(["src/alpha.ts"]);

    const batchHandler = vi.fn(async (events) => {
      await scheduler.applyWatchEvents(events);
    });

    const coordinator = new WorkspaceWatchCoordinator({
      getDebounceMs: () => 50,
      onBatch: batchHandler,
      logger,
    });

    // 1. Creation + duplicate modified events on the same file coalesce into one batch event
    const betaPath = path.join(root, "src", "beta.ts");
    await fs.writeFile(betaPath, "export const beta = 1;\n");
    coordinator.recordEvent({ type: "created", path: betaPath });
    coordinator.recordEvent({ type: "modified", path: betaPath });
    coordinator.recordEvent({ type: "modified", path: betaPath });
    // Ignored directory events should be dropped immediately
    coordinator.recordEvent({ type: "created", path: path.join(root, "node_modules", "x.js") });

    await new Promise((resolve) => setTimeout(resolve, 110));
    await coordinator.flush();

    expect(batchHandler).toHaveBeenCalledTimes(1);
    expect(batchHandler.mock.calls[0]?.[0]).toEqual([{ type: "created", path: path.resolve(betaPath) }]);
    expect(scheduler.getIndexedFiles().map((f) => f.relativePath).sort()).toEqual([
      "src/alpha.ts",
      "src/beta.ts",
    ]);

    // 2. Modification updates size/mtime metadata
    await fs.writeFile(betaPath, "export const beta = 123456789;\n");
    coordinator.recordEvent({ type: "modified", path: betaPath });
    await coordinator.flush();

    const betaRecord = scheduler.getIndexedFiles().find((f) => f.relativePath === "src/beta.ts");
    expect(betaRecord?.sizeBytes).toBeGreaterThan(25);

    // 3. Rename removes old path and indexes new path
    const renamedPath = path.join(root, "src", "betaRenamed.ts");
    await fs.rename(betaPath, renamedPath);
    coordinator.recordEvent({ type: "renamed", oldPath: betaPath, path: renamedPath });
    await coordinator.flush();

    expect(scheduler.getIndexedFiles().map((f) => f.relativePath).sort()).toEqual([
      "src/alpha.ts",
      "src/betaRenamed.ts",
    ]);

    // 4. Deletion removes file from index
    await fs.unlink(initialPath);
    coordinator.recordEvent({ type: "deleted", path: initialPath });
    await coordinator.flush();

    expect(scheduler.getIndexedFiles().map((f) => f.relativePath)).toEqual(["src/betaRenamed.ts"]);

    coordinator.dispose();
  });

  it("deduplicates overlapping scan requests into at most one coalesced follow-up", async () => {
    const root = await createTempRoot();
    await fs.writeFile(path.join(root, "app.ts"), "export const app = true;\n");

    const logger = createLogger("test-dedup", { write: () => undefined }, "debug");
    const onSummaryUpdated = vi.fn();
    const scheduler = new ScanScheduler({
      getRoots: () => [{ id: "r1", name: "Repo", rootPath: root }],
      getSettings: () => DEFAULT_SCANNER_SETTINGS,
      logger,
      onSummaryUpdated,
    });

    const p1 = scheduler.scheduleScan("first");
    const p2 = scheduler.scheduleScan("duplicate-1");
    const p3 = scheduler.scheduleScan("duplicate-2");

    expect(p2).toBe(p1);
    expect(p3).toBe(p1);

    await p1;

    // 1 initial scan + 1 coalesced follow-up scan (not 3 separate scans)
    expect(onSummaryUpdated).toHaveBeenCalledTimes(2);
  });
});
