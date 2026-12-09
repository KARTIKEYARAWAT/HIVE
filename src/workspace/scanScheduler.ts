import path from "node:path";
import type { ScannerSettings, WorkspaceScanSummary } from "../contracts/messages.js";
import type { Logger } from "../logging/logger.js";
import { ScanCancellationTokenSource } from "./cancellation.js";
import { createFileFilter, normalizeFsPath, toPosixPath } from "./fileFilter.js";
import {
  inspectEligibleFileMetadata,
  nodeFileSystemAdapter,
  type FileSystemAdapter,
} from "./fileMetadata.js";
import type {
  ScanMetrics,
  ScanProgress,
  WorkspaceFileRecord,
  WorkspaceRoot,
  WorkspaceScanResult,
  WorkspaceWatchEvent,
} from "./types.js";
import { buildScanSummary, discoverWorkspaceFiles } from "./workspaceDiscovery.js";

export interface ScanSchedulerDependencies {
  readonly getRoots: () => readonly WorkspaceRoot[];
  readonly getSettings: () => ScannerSettings;
  readonly logger: Logger;
  readonly fsAdapter?: FileSystemAdapter;
  readonly onProgress?: (progress: ScanProgress) => void;
  readonly onSummaryUpdated?: (summary: WorkspaceScanSummary) => void;
}

/**
 * Coordinates workspace scans, deduplicates overlapping requests,
 * maintains an incremental file index, and applies batched watch events.
 */
export class ScanScheduler {
  private readonly getRoots: () => readonly WorkspaceRoot[];
  private readonly getSettings: () => ScannerSettings;
  private readonly logger: Logger;
  private readonly fsAdapter: FileSystemAdapter;
  private readonly onProgress: ((progress: ScanProgress) => void) | undefined;
  private readonly onSummaryUpdated: ((summary: WorkspaceScanSummary) => void) | undefined;

  private readonly fileIndex = new Map<string, WorkspaceFileRecord>();
  private activeScanPromise: Promise<WorkspaceScanResult> | null = null;
  private activeTokenSource: ScanCancellationTokenSource | null = null;
  private queuedRescan = false;
  private lastResult: WorkspaceScanResult | null = null;

  constructor(deps: ScanSchedulerDependencies) {
    this.getRoots = deps.getRoots;
    this.getSettings = deps.getSettings;
    this.logger = deps.logger.child("scheduler");
    this.fsAdapter = deps.fsAdapter ?? nodeFileSystemAdapter;
    this.onProgress = deps.onProgress;
    this.onSummaryUpdated = deps.onSummaryUpdated;
  }

  isScanning(): boolean {
    return this.activeScanPromise !== null;
  }

  getIndexedFiles(): readonly WorkspaceFileRecord[] {
    return Array.from(this.fileIndex.values());
  }

  getLastSummary(): WorkspaceScanSummary | null {
    return this.lastResult?.summary ?? null;
  }

  /**
   * Requests a workspace scan. Concurrent requests share the active scan or
   * coalesce into a single follow-up scan instead of launching duplicate jobs.
   */
  scheduleScan(reason = "manual"): Promise<WorkspaceScanResult> {
    if (this.activeScanPromise !== null) {
      this.queuedRescan = true;
      this.logger.debug("Coalesced duplicate scan request", { reason });
      return this.activeScanPromise;
    }

    return this.runScanLoop(reason);
  }

  cancelActiveScan(): boolean {
    this.queuedRescan = false;
    if (this.activeTokenSource === null) {
      return false;
    }
    this.logger.info("Cancelling active workspace scan");
    this.activeTokenSource.cancel();
    return true;
  }

  /**
   * Applies deduplicated watcher events incrementally when possible,
   * updating the cached index without a full workspace walk.
   */
  async applyWatchEvents(events: readonly WorkspaceWatchEvent[]): Promise<WorkspaceScanSummary | null> {
    if (events.length === 0) {
      return this.getLastSummary();
    }

    if (this.activeScanPromise !== null) {
      this.queuedRescan = true;
      this.logger.debug("Watch events arrived during active scan; queued follow-up scan", {
        eventCount: events.length,
      });
      await this.activeScanPromise;
      return this.getLastSummary();
    }

    const startMs = Date.now();
    const roots = this.getRoots();
    const settings = this.getSettings();
    const filter = createFileFilter(settings);

    let filesExcluded = 0;
    let sensitiveExcluded = 0;
    let oversizedExcluded = 0;
    let binaryExcluded = 0;
    let unsupportedExcluded = 0;
    let patternExcluded = 0;
    const errors: { path: string; code: string; message: string }[] = [];

    for (const event of events) {
      if (event.type === "deleted") {
        this.fileIndex.delete(normalizeFsPath(event.path));
        continue;
      }

      if (event.type === "renamed") {
        if (event.oldPath !== undefined) {
          this.fileIndex.delete(normalizeFsPath(event.oldPath));
        }
      }

      const targetPath = normalizeFsPath(event.path);
      const ownerRoot = findOwningRoot(targetPath, roots);
      if (ownerRoot === undefined) {
        this.fileIndex.delete(targetPath);
        continue;
      }

      const relativePath = toPosixPath(
        path.relative(normalizeFsPath(ownerRoot.rootPath), targetPath)
      );
      if (hasExcludedAncestor(relativePath, filter)) {
        this.fileIndex.delete(targetPath);
        filesExcluded += 1;
        patternExcluded += 1;
        continue;
      }

      const preCheck = filter.evaluateFilePreStat(relativePath);
      if (!preCheck.eligible) {
        this.fileIndex.delete(targetPath);
        filesExcluded += 1;
        if (preCheck.reason === "sensitive-file") sensitiveExcluded += 1;
        else if (preCheck.reason === "binary-file") binaryExcluded += 1;
        else if (preCheck.reason === "unsupported-language") unsupportedExcluded += 1;
        else patternExcluded += 1;
        continue;
      }

      const inspection = await inspectEligibleFileMetadata({
        rootId: ownerRoot.id,
        rootName: ownerRoot.name,
        absolutePath: targetPath,
        relativePath,
        language: preCheck.language,
        filter,
        previousRecord: this.fileIndex.get(targetPath),
        fsAdapter: this.fsAdapter,
      });

      if (inspection.kind === "accepted") {
        this.fileIndex.set(targetPath, inspection.record);
      } else if (inspection.kind === "excluded") {
        this.fileIndex.delete(targetPath);
        filesExcluded += 1;
        if (inspection.reason === "oversized-file") oversizedExcluded += 1;
        else if (inspection.reason === "binary-file") binaryExcluded += 1;
        else patternExcluded += 1;
      } else {
        this.fileIndex.delete(targetPath);
        if (inspection.error.code !== "ENOENT") {
          errors.push(inspection.error);
        }
      }
    }

    const files = Array.from(this.fileIndex.values()).sort((a, b) => {
      const rootCmp = a.rootName.localeCompare(b.rootName);
      return rootCmp !== 0 ? rootCmp : a.relativePath.localeCompare(b.relativePath);
    });

    const metrics: ScanMetrics = {
      filesDiscovered: files.length + filesExcluded,
      filesProcessed: files.length,
      filesExcluded,
      sensitiveExcluded,
      oversizedExcluded,
      binaryExcluded,
      unsupportedExcluded,
      patternExcluded,
      skippedUnchanged: 0,
      durationMs: Math.max(0, Date.now() - startMs),
      errors,
    };

    const summary = buildScanSummary("ready", files, metrics, new Date().toISOString());
    this.lastResult = {
      state: "ready",
      cancelled: false,
      files,
      metrics,
      summary,
    };
    this.onSummaryUpdated?.(summary);
    return summary;
  }

  private runScanLoop(reason: string): Promise<WorkspaceScanResult> {
    const executeSingle = async (): Promise<WorkspaceScanResult> => {
      const tokenSource = new ScanCancellationTokenSource();
      this.activeTokenSource = tokenSource;

      try {
        const result = await discoverWorkspaceFiles({
          roots: this.getRoots(),
          settings: this.getSettings(),
          cancellationToken: tokenSource.token,
          previousFiles: this.fileIndex,
          logger: this.logger,
          fsAdapter: this.fsAdapter,
          ...(this.onProgress !== undefined ? { onProgress: this.onProgress } : {}),
        });

        if (!result.cancelled) {
          this.fileIndex.clear();
          for (const file of result.files) {
            this.fileIndex.set(file.absolutePath, file);
          }
        }

        this.lastResult = result;
        this.onSummaryUpdated?.(result.summary);
        return result;
      } finally {
        tokenSource.dispose();
        if (this.activeTokenSource === tokenSource) {
          this.activeTokenSource = null;
        }
      }
    };

    const run = async (): Promise<WorkspaceScanResult> => {
      this.logger.info("Starting scheduled workspace scan", { reason });
      let result = await executeSingle();
      while (this.queuedRescan && !result.cancelled) {
        this.queuedRescan = false;
        this.logger.debug("Running coalesced follow-up scan");
        result = await executeSingle();
      }
      return result;
    };

    const promise = run().finally(() => {
      if (this.activeScanPromise === promise) {
        this.activeScanPromise = null;
      }
    });

    this.activeScanPromise = promise;
    return promise;
  }
}

function findOwningRoot(
  targetPath: string,
  roots: readonly WorkspaceRoot[]
): WorkspaceRoot | undefined {
  const normalizedTarget = normalizeFsPath(targetPath);
  for (const root of roots) {
    const resolvedRoot = normalizeFsPath(root.rootPath);
    const rel = path.relative(resolvedRoot, normalizedTarget);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
      return root;
    }
  }
  return undefined;
}

function hasExcludedAncestor(
  relativePath: string,
  filter: ReturnType<typeof createFileFilter>
): boolean {
  const parts = relativePath.split("/");
  let prefix = "";
  for (let i = 0; i < parts.length - 1; i += 1) {
    const segment = parts[i];
    if (segment === undefined || segment.length === 0) {
      continue;
    }
    prefix = prefix === "" ? segment : `${prefix}/${segment}`;
    if (!filter.shouldDescendDirectory(segment, prefix)) {
      return true;
    }
  }
  return false;
}
