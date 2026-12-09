import path from "node:path";
import type { Logger } from "../logging/logger.js";
import { DEFAULT_EXCLUDED_DIRECTORIES } from "./fileFilter.js";
import type { WorkspaceWatchEvent } from "./types.js";

export interface WatchBatchHandler {
  (events: readonly WorkspaceWatchEvent[]): Promise<void> | void;
}

/**
 * Debounces and deduplicates filesystem watch events before dispatching
 * incremental workspace updates.
 */
export class WorkspaceWatchCoordinator {
  private readonly getDebounceMs: () => number;
  private readonly onBatch: WatchBatchHandler;
  private readonly logger: Logger;
  private readonly pendingByPath = new Map<string, WorkspaceWatchEvent>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(options: {
    readonly getDebounceMs: () => number;
    readonly onBatch: WatchBatchHandler;
    readonly logger: Logger;
  }) {
    this.getDebounceMs = options.getDebounceMs;
    this.onBatch = options.onBatch;
    this.logger = options.logger.child("watcher");
  }

  recordEvent(event: WorkspaceWatchEvent): void {
    if (this.disposed) {
      return;
    }

    const normalizedPath = path.resolve(event.path);
    if (hasDefaultExcludedSegment(normalizedPath)) {
      return;
    }

    if (event.type === "renamed" && event.oldPath !== undefined) {
      const normalizedOld = path.resolve(event.oldPath);
      this.pendingByPath.delete(normalizedOld);
      this.pendingByPath.set(normalizedPath, {
        type: "renamed",
        path: normalizedPath,
        oldPath: normalizedOld,
      });
    } else {
      const existing = this.pendingByPath.get(normalizedPath);
      const coalesced = coalesceEvent(existing, {
        type: event.type,
        path: normalizedPath,
      });
      if (coalesced === null) {
        this.pendingByPath.delete(normalizedPath);
      } else {
        this.pendingByPath.set(normalizedPath, coalesced);
      }
    }

    this.resetTimer();
  }

  async flush(): Promise<void> {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.pendingByPath.size === 0 || this.disposed) {
      return;
    }

    const batch = Array.from(this.pendingByPath.values());
    this.pendingByPath.clear();
    this.logger.debug("Flushing debounced watch batch", { count: batch.length });
    await this.onBatch(batch);
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pendingByPath.clear();
  }

  private resetTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
    }
    const delay = Math.max(50, this.getDebounceMs());
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush().catch((error) => {
        this.logger.error("Failed to flush watch events", error);
      });
    }, delay);
  }
}

function coalesceEvent(
  existing: WorkspaceWatchEvent | undefined,
  incoming: WorkspaceWatchEvent
): WorkspaceWatchEvent | null {
  if (existing === undefined) {
    return incoming;
  }
  if (existing.type === "created" && incoming.type === "deleted") {
    return null;
  }
  if (existing.type === "created" && incoming.type === "modified") {
    return existing;
  }
  if (existing.type === "renamed" && incoming.type === "modified") {
    return existing;
  }
  return incoming;
}

function hasDefaultExcludedSegment(fsPath: string): boolean {
  const segments = fsPath.split(/[/\\]+/);
  for (const seg of segments) {
    if (seg !== "" && DEFAULT_EXCLUDED_DIRECTORIES.has(seg.toLowerCase())) {
      return true;
    }
  }
  return false;
}
