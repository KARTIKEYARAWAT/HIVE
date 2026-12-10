import path from "node:path";
import type { DiscoveredFilePreview, SupportedLanguage, WorkspaceScanSummary } from "../contracts/messages.js";
import type { Logger } from "../logging/logger.js";
import { NONE_CANCELLATION_TOKEN } from "./cancellation.js";
import { createFileFilter, normalizeFsPath, toPosixPath } from "./fileFilter.js";
import {
  inspectEligibleFileMetadata,
  nodeFileSystemAdapter,
  toScanErrorRecord,
  type FileSystemAdapter,
} from "./fileMetadata.js";
import type {
  ExclusionReason,
  ScanErrorRecord,
  ScanMetrics,
  WorkspaceFileRecord,
  WorkspaceRoot,
  WorkspaceScanOptions,
  WorkspaceScanResult,
} from "./types.js";

const EVENT_LOOP_YIELD_INTERVAL = 25;
const MAX_SAMPLE_FILES = 20;

interface MutableMetrics {
  filesDiscovered: number;
  filesProcessed: number;
  filesExcluded: number;
  sensitiveExcluded: number;
  oversizedExcluded: number;
  binaryExcluded: number;
  unsupportedExcluded: number;
  patternExcluded: number;
  skippedUnchanged: number;
  errors: ScanErrorRecord[];
}

function recordExclusion(metrics: MutableMetrics, reason: ExclusionReason): void {
  metrics.filesExcluded += 1;
  switch (reason) {
    case "sensitive-file":
      metrics.sensitiveExcluded += 1;
      return;
    case "oversized-file":
      metrics.oversizedExcluded += 1;
      return;
    case "binary-file":
      metrics.binaryExcluded += 1;
      return;
    case "unsupported-language":
      metrics.unsupportedExcluded += 1;
      return;
    case "excluded-pattern":
    case "not-included":
    case "excluded-directory":
      metrics.patternExcluded += 1;
      return;
    case "symlink":
    case "unreadable":
      return;
  }
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function createEmptyLanguageCounts(): Record<SupportedLanguage, number> {
  return {
    typescript: 0,
    tsx: 0,
    javascript: 0,
    jsx: 0,
    python: 0,
    java: 0,
  };
}

export function buildScanSummary(
  state: WorkspaceScanResult["state"],
  files: readonly WorkspaceFileRecord[],
  metrics: ScanMetrics,
  timestampIso: string | null
): WorkspaceScanSummary {
  const languageCounts = createEmptyLanguageCounts();
  for (const file of files) {
    languageCounts[file.language] += 1;
  }

  const sampleFiles: DiscoveredFilePreview[] = files.slice(0, MAX_SAMPLE_FILES).map((file) => ({
    relativePath: file.relativePath,
    rootName: file.rootName,
    language: file.language,
    sizeBytes: file.sizeBytes,
  }));

  return {
    state,
    filesDiscovered: metrics.filesDiscovered,
    filesProcessed: metrics.filesProcessed,
    filesExcluded: metrics.filesExcluded,
    sensitiveExcluded: metrics.sensitiveExcluded,
    oversizedExcluded: metrics.oversizedExcluded,
    errorCount: metrics.errors.length,
    durationMs: metrics.durationMs,
    languageCounts,
    lastScanAt: timestampIso,
    sampleFiles,
  };
}

interface PendingFileTask {
  readonly root: WorkspaceRoot;
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly language: SupportedLanguage;
}

/**
 * Discovers eligible project files across single-root or multi-root workspaces
 * using bounded concurrency, incremental stat checks, and non-blocking yields.
 */
export async function discoverWorkspaceFiles(
  options: WorkspaceScanOptions & {
    readonly logger: Logger;
    readonly fsAdapter?: FileSystemAdapter;
  }
): Promise<WorkspaceScanResult> {
  const startMs = Date.now();
  const logger = options.logger.child("discovery");
  const fsAdapter = options.fsAdapter ?? nodeFileSystemAdapter;
  const token = options.cancellationToken ?? NONE_CANCELLATION_TOKEN;
  const filter = createFileFilter(options.settings);
  const previousFiles = options.previousFiles ?? new Map<string, WorkspaceFileRecord>();

  const metrics: MutableMetrics = {
    filesDiscovered: 0,
    filesProcessed: 0,
    filesExcluded: 0,
    sensitiveExcluded: 0,
    oversizedExcluded: 0,
    binaryExcluded: 0,
    unsupportedExcluded: 0,
    patternExcluded: 0,
    skippedUnchanged: 0,
    errors: [],
  };

  const pendingTasks: PendingFileTask[] = [];
  let entryIterations = 0;

  const emitProgress = (
    state: WorkspaceScanResult["state"],
    currentRoot: string | null,
    message: string
  ): void => {
    options.onProgress?.({
      state,
      filesDiscovered: metrics.filesDiscovered,
      filesProcessed: metrics.filesProcessed,
      filesExcluded: metrics.filesExcluded,
      currentRoot,
      message,
    });
  };

  emitProgress("scanning", null, "Starting workspace discovery...");

  for (const root of options.roots) {
    if (token.isCancellationRequested) {
      break;
    }

    const resolvedRoot = normalizeFsPath(root.rootPath);
    const dirQueue: string[] = [resolvedRoot];
    let dirQueueIndex = 0;
    const visitedDirs = new Set<string>();

    emitProgress("scanning", root.name, `Scanning ${root.name}...`);

    while (dirQueueIndex < dirQueue.length) {
      if (token.isCancellationRequested) {
        break;
      }

      const currentDir = dirQueue[dirQueueIndex];
      dirQueueIndex += 1;
      if (currentDir === undefined || visitedDirs.has(currentDir)) {
        continue;
      }
      visitedDirs.add(currentDir);

      let entries;
      try {
        entries = await fsAdapter.readdir(currentDir);
      } catch (error) {
        const record = toScanErrorRecord(currentDir, error);
        metrics.errors.push(record);
        logger.warn("Failed to read directory", { path: currentDir, code: record.code });
        continue;
      }

      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

      for (const entry of entries) {
        if (token.isCancellationRequested) {
          break;
        }

        entryIterations += 1;
        if (entryIterations % EVENT_LOOP_YIELD_INTERVAL === 0) {
          await yieldToEventLoop();
        }

        const absolutePath = path.join(currentDir, entry.name);
        const relativePath = toPosixPath(path.relative(resolvedRoot, absolutePath));

        if (entry.isSymbolicLink()) {
          metrics.filesDiscovered += 1;
          recordExclusion(metrics, "symlink");
          continue;
        }

        if (entry.isDirectory()) {
          if (!filter.shouldDescendDirectory(entry.name, relativePath)) {
            recordExclusion(
              metrics,
              filter.isSensitiveDirectory(entry.name) ? "sensitive-file" : "excluded-directory"
            );
            continue;
          }
          dirQueue.push(absolutePath);
          continue;
        }

        if (!entry.isFile()) {
          continue;
        }

        metrics.filesDiscovered += 1;
        const preCheck = filter.evaluateFilePreStat(relativePath);
        if (!preCheck.eligible) {
          recordExclusion(metrics, preCheck.reason);
          continue;
        }

        pendingTasks.push({
          root,
          absolutePath,
          relativePath,
          language: preCheck.language,
        });
      }
    }
  }

  const acceptedFiles: WorkspaceFileRecord[] = [];
  let taskIndex = 0;
  const workerCount = Math.min(
    Math.max(1, options.settings.concurrency),
    Math.max(1, pendingTasks.length)
  );

  const worker = async (): Promise<void> => {
    while (!token.isCancellationRequested) {
      const currentIdx = taskIndex;
      taskIndex += 1;
      const task = pendingTasks[currentIdx];
      if (task === undefined) {
        return;
      }

      const inspection = await inspectEligibleFileMetadata({
        rootId: task.root.id,
        rootName: task.root.name,
        absolutePath: task.absolutePath,
        relativePath: task.relativePath,
        language: task.language,
        filter,
        previousRecord: previousFiles.get(task.absolutePath),
        fsAdapter,
      });

      if (inspection.kind === "accepted") {
        acceptedFiles.push(inspection.record);
        metrics.filesProcessed += 1;
        if (inspection.reusedFromCache) {
          metrics.skippedUnchanged += 1;
        }
      } else if (inspection.kind === "excluded") {
        recordExclusion(metrics, inspection.reason);
      } else {
        metrics.errors.push(inspection.error);
        logger.warn("Failed to inspect file", {
          path: inspection.error.path,
          code: inspection.error.code,
        });
      }

      if (metrics.filesProcessed === 1 || metrics.filesProcessed % EVENT_LOOP_YIELD_INTERVAL === 0) {
        emitProgress(
          "scanning",
          task.root.name,
          `Processed ${metrics.filesProcessed} eligible files...`
        );
        await yieldToEventLoop();
      }
    }
  };

  if (!token.isCancellationRequested && pendingTasks.length > 0) {
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  }

  acceptedFiles.sort((a, b) => {
    const rootCmp = a.rootName < b.rootName ? -1 : a.rootName > b.rootName ? 1 : 0;
    if (rootCmp !== 0) {
      return rootCmp;
    }
    const relCmp =
      a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0;
    if (relCmp !== 0) {
      return relCmp;
    }
    return a.absolutePath < b.absolutePath ? -1 : a.absolutePath > b.absolutePath ? 1 : 0;
  });

  const cancelled = token.isCancellationRequested;
  const durationMs = Math.max(0, Date.now() - startMs);
  const finalState: WorkspaceScanResult["state"] = cancelled ? "cancelled" : "ready";

  const finalMetrics: ScanMetrics = {
    filesDiscovered: metrics.filesDiscovered,
    filesProcessed: metrics.filesProcessed,
    filesExcluded: metrics.filesExcluded,
    sensitiveExcluded: metrics.sensitiveExcluded,
    oversizedExcluded: metrics.oversizedExcluded,
    binaryExcluded: metrics.binaryExcluded,
    unsupportedExcluded: metrics.unsupportedExcluded,
    patternExcluded: metrics.patternExcluded,
    skippedUnchanged: metrics.skippedUnchanged,
    durationMs,
    errors: metrics.errors,
  };

  const completedAt = cancelled ? null : new Date().toISOString();
  const summary = buildScanSummary(finalState, acceptedFiles, finalMetrics, completedAt);

  emitProgress(
    finalState,
    null,
    cancelled
      ? "Workspace scan cancelled."
      : `Scan complete: ${summary.filesProcessed} eligible files in ${durationMs} ms.`
  );

  logger.info("Workspace discovery finished", {
    state: finalState,
    filesDiscovered: finalMetrics.filesDiscovered,
    filesProcessed: finalMetrics.filesProcessed,
    filesExcluded: finalMetrics.filesExcluded,
    sensitiveExcluded: finalMetrics.sensitiveExcluded,
    oversizedExcluded: finalMetrics.oversizedExcluded,
    skippedUnchanged: finalMetrics.skippedUnchanged,
    errorCount: finalMetrics.errors.length,
    durationMs,
  });

  return {
    state: finalState,
    cancelled,
    files: acceptedFiles,
    metrics: finalMetrics,
    summary,
  };
}
