import type {
  ScanState,
  ScannerSettings,
  SupportedLanguage,
  WorkspaceScanSummary,
} from "../contracts/messages.js";

export interface WorkspaceRoot {
  readonly id: string;
  readonly name: string;
  readonly rootPath: string;
}

export type ExclusionReason =
  | "excluded-directory"
  | "excluded-pattern"
  | "not-included"
  | "sensitive-file"
  | "binary-file"
  | "unsupported-language"
  | "oversized-file"
  | "symlink"
  | "unreadable";

export interface WorkspaceFileRecord {
  readonly rootId: string;
  readonly rootName: string;
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly language: SupportedLanguage;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
}

export interface ScanErrorRecord {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

export interface ScanMetrics {
  readonly filesDiscovered: number;
  readonly filesProcessed: number;
  readonly filesExcluded: number;
  readonly sensitiveExcluded: number;
  readonly oversizedExcluded: number;
  readonly binaryExcluded: number;
  readonly unsupportedExcluded: number;
  readonly patternExcluded: number;
  readonly skippedUnchanged: number;
  readonly durationMs: number;
  readonly errors: readonly ScanErrorRecord[];
}

export interface ScanProgress {
  readonly state: ScanState;
  readonly filesDiscovered: number;
  readonly filesProcessed: number;
  readonly filesExcluded: number;
  readonly currentRoot: string | null;
  readonly message: string;
}

export interface ScanCancellationToken {
  readonly isCancellationRequested: boolean;
  onCancellationRequested(listener: () => void): { dispose(): void };
}

export interface WorkspaceScanResult {
  readonly state: ScanState;
  readonly cancelled: boolean;
  readonly files: readonly WorkspaceFileRecord[];
  readonly metrics: ScanMetrics;
  readonly summary: WorkspaceScanSummary;
}

export type WatchEventType = "created" | "modified" | "deleted" | "renamed";

export interface WorkspaceWatchEvent {
  readonly type: WatchEventType;
  readonly path: string;
  readonly oldPath?: string;
}

export interface WorkspaceScanOptions {
  readonly roots: readonly WorkspaceRoot[];
  readonly settings: ScannerSettings;
  readonly cancellationToken?: ScanCancellationToken;
  readonly onProgress?: (progress: ScanProgress) => void;
  readonly previousFiles?: ReadonlyMap<string, WorkspaceFileRecord>;
}
