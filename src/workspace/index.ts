export { NONE_CANCELLATION_TOKEN, ScanCancellationTokenSource } from "./cancellation.js";
export {
  DEFAULT_EXCLUDED_DIRECTORIES,
  compileGlob,
  containsBinaryBytes,
  createFileFilter,
  isBinaryExtension,
  isPathEqual,
  isSensitiveRelativePath,
  normalizeFsPath,
  toPosixPath,
} from "./fileFilter.js";
export {
  inspectEligibleFileMetadata,
  nodeFileSystemAdapter,
  toScanErrorRecord,
  type FileSystemAdapter,
  type MetadataInspectionResult,
} from "./fileMetadata.js";
export { WorkspaceWatchCoordinator, type WatchBatchHandler } from "./fileWatcher.js";
export { SUPPORTED_LANGUAGES, detectLanguage } from "./languageDetector.js";
export { ScanScheduler, type ScanSchedulerDependencies } from "./scanScheduler.js";
export type {
  ExclusionReason,
  ScanCancellationToken,
  ScanErrorRecord,
  ScanMetrics,
  ScanProgress,
  WatchEventType,
  WorkspaceFileRecord,
  WorkspaceRoot,
  WorkspaceScanOptions,
  WorkspaceScanResult,
  WorkspaceWatchEvent,
} from "./types.js";
export { buildScanSummary, discoverWorkspaceFiles } from "./workspaceDiscovery.js";
