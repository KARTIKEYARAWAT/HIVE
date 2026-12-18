import type {
  HiveSettings,
  PlannedCapability,
  WorkspaceFolderSummary,
  WorkspaceScanSummary,
  WorkspaceStatus,
} from "../contracts/messages.js";
import type { Logger } from "../logging/logger.js";

export interface WorkspaceSnapshotProvider {
  getWorkspaceName(): string;
  getWorkspaceFolders(): readonly WorkspaceFolderSummary[];
}

export const PHASE_05_LABEL = "Phase 05 — VS Code Source Navigation";
export const PHASE_06_LABEL = "Phase 06 — Google ADK & Agent Orchestration";
export const PHASE_07_LABEL = "Phase 07 — Unified Conversation & Personality";
export const PHASE_08_LABEL = "Phase 08 — Local Voice Interaction";
export const PHASE_09_LABEL = "Phase 09 — Memory & Investigation Continuity";
export const PHASE_10_LABEL = "Phase 10 — Advanced Codebase Intelligence";

const ARCHITECTURE_CAPABILITIES: readonly PlannedCapability[] = [
  {
    id: "foundation",
    name: "Extension Host & Typed Bridge",
    phase: "Phase 00",
    status: "active",
    description: "VS Code sidebar view, React Webview, strict message validation, and structured logging.",
  },
  {
    id: "workspace-scanner",
    name: "Workspace Discovery & File Watching",
    phase: "Phase 01",
    status: "active",
    description:
      "Multi-root discovery, language detection, sensitive/binary/oversized filtering, and debounced watchers.",
  },
  {
    id: "tree-sitter",
    name: "Tree-sitter Syntax Intelligence",
    phase: "Phase 02",
    status: "active",
    description:
      "WASM syntax parsing, symbol extraction, parent-child hierarchy, error recovery, and incremental parsing.",
  },
  {
    id: "sqlite-index",
    name: "SQLite Persistent Index",
    phase: "Phase 03",
    status: "active",
    description:
      "Versioned SQLite + FTS5 schema, SHA-256 incremental indexing, transactional updates, and cross-file resolution.",
  },
  {
    id: "hybrid-retrieval",
    name: "Hybrid Retrieval & RAG Context",
    phase: "Phase 04",
    status: "active",
    description:
      "Ripgrep, SQLite FTS5, Tree-sitter symbols, and relationship retrieval with token-aware context assembly.",
  },
  {
    id: "source-navigation",
    name: "VS Code Source Navigation",
    phase: "Phase 05",
    status: "active",
    description:
      "Validated workspace-contained navigation to exact files, symbol ranges, columns, and ambiguous locations.",
  },
  {
    id: "reasoning",
    name: "Google ADK & Grounded Reasoning",
    phase: "Phase 06",
    status: "active",
    description:
      "Controlled Google ADK workflow sidecar, local Ollama provider, narrow HIVE tools, streaming traces, and cancellation.",
  },
  {
    id: "conversation",
    name: "Unified Conversation & Personality",
    phase: "Phase 07",
    status: "active",
    description:
      "Persistent multi-turn companion sessions, editor/symbol context, 5 personality modes, and bounded contextual humour.",
  },
  {
    id: "voice",
    name: "Local Voice Companion",
    phase: "Phase 08",
    status: "active",
    description:
      "Local Moonshine STT, VAD, local WAV speech synthesis, device selection, interruption, and unified conversation.",
  },
  {
    id: "memory",
    name: "Memory & Investigation Continuity",
    phase: "Phase 09",
    status: "active",
    description:
      "SQLite investigation memory, workspace & SHA-256 source revalidation, stale evidence detection, approved notes, and retention.",
  },
  {
    id: "intelligence",
    name: "Advanced Codebase Intelligence",
    phase: "Phase 10",
    status: "active",
    description:
      "Call hierarchy, import graphs, React/Express & Spring Boot cross-layer traces, change impact, selection analysis, and retrieval ablations.",
  },
];

/**
 * Pure core service for HIVE workspace state, settings, and scan summary.
 */
export class HiveService {
  private readonly extensionVersion: string;
  private readonly workspaceProvider: WorkspaceSnapshotProvider;
  private readonly logger: Logger;
  private settings: HiveSettings;
  private scanSummary: WorkspaceScanSummary | null = null;

  constructor(options: {
    extensionVersion: string;
    workspaceProvider: WorkspaceSnapshotProvider;
    settings: HiveSettings;
    logger: Logger;
  }) {
    this.extensionVersion = options.extensionVersion;
    this.workspaceProvider = options.workspaceProvider;
    this.settings = options.settings;
    this.logger = options.logger.child("core");
  }

  getSettings(): HiveSettings {
    return this.settings;
  }

  updateSettings(next: HiveSettings): void {
    this.settings = next;
    this.logger.setLevel(next.logLevel);
    this.logger.info("Settings updated", {
      logLevel: next.logLevel,
      autoRefreshOnFocus: next.autoRefreshOnFocus,
      maxFileSizeKb: next.scanner.maxFileSizeKb,
      concurrency: next.scanner.concurrency,
    });
  }

  setScanSummary(summary: WorkspaceScanSummary | null): void {
    this.scanSummary = summary;
  }

  getScanSummary(): WorkspaceScanSummary | null {
    return this.scanSummary;
  }

  getWorkspaceStatus(): WorkspaceStatus {
    const folders = this.workspaceProvider.getWorkspaceFolders();
    const status: WorkspaceStatus = {
      workspaceName: this.workspaceProvider.getWorkspaceName(),
      folderCount: folders.length,
      folders,
      extensionVersion: this.extensionVersion,
      phase: PHASE_10_LABEL,
      updatedAt: new Date().toISOString(),
      scanSummary: this.scanSummary,
    };
    this.logger.debug("Computed workspace status", {
      workspaceName: status.workspaceName,
      folderCount: status.folderCount,
    });
    return status;
  }

  getCapabilities(): readonly PlannedCapability[] {
    return ARCHITECTURE_CAPABILITIES;
  }
}
