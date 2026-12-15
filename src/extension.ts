import os from "node:os";
import path from "node:path";
import * as vscode from "vscode";
import { InvestigationCoordinator } from "./agent/investigationCoordinator.js";
import { DEFAULT_LLM_SETTINGS } from "./config/settings.js";
import { HiveService } from "./core/hiveService.js";
import { MessageRouter } from "./core/messageRouter.js";
import { createBridgeCommandExecutor, registerHiveCommands } from "./extension/commands.js";
import { HIVE_SIDEBAR_VIEW_ID, HiveViewProvider } from "./extension/hiveViewProvider.js";
import { NavigationService } from "./extension/navigationService.js";
import { OutputChannelSink } from "./extension/outputChannelSink.js";
import {
  createVscodeWorkspaceProvider,
  getVscodeWorkspaceRoots,
  onDidChangeHiveSettings,
  readVscodeHiveSettings,
} from "./extension/vscodeSettings.js";
import { registerVscodeWorkspaceWatcher } from "./extension/vscodeWorkspaceWatcher.js";
import { createLogger } from "./logging/logger.js";
import { CodeParserService } from "./parser/codeParserService.js";
import { createDefaultWasmAssetPaths } from "./parser/treeSitterRuntime.js";
import { HybridRetriever } from "./retrieval/hybridRetriever.js";
import { resolveRipgrepBinaryWithDiagnostics } from "./retrieval/ripgrepSearcher.js";
import { HiveIndexRepository } from "./storage/hiveIndexRepository.js";
import { PersistentIndexer } from "./storage/persistentIndexer.js";
import { openManagedSqliteDatabase } from "./storage/sqliteDatabase.js";
import { WorkspaceWatchCoordinator } from "./workspace/fileWatcher.js";
import { ScanScheduler } from "./workspace/scanScheduler.js";

let activeShutdownDrain: (() => Promise<void>) | undefined;

/**
 * VS Code extension entry point. Wires host adapters, workspace scanner,
 * Tree-sitter parser, SQLite persistent index, Webview provider, and commands.
 */
export function activate(context: vscode.ExtensionContext): void {
  const outputChannel = vscode.window.createOutputChannel("HIVE");
  context.subscriptions.push(outputChannel);

  const initialSettings = readVscodeHiveSettings();
  const logger = createLogger("hive", new OutputChannelSink(outputChannel), initialSettings.logLevel);

  const extensionVersion =
    typeof context.extension.packageJSON?.version === "string"
      ? context.extension.packageJSON.version
      : "0.0.0";

  const hiveService = new HiveService({
    extensionVersion,
    workspaceProvider: createVscodeWorkspaceProvider(),
    settings: initialSettings,
    logger,
  });

  const viewProviderRef: { current: HiveViewProvider | undefined } = { current: undefined };

  const parserService = new CodeParserService({
    logger,
    assetPaths: createDefaultWasmAssetPaths(path.join(context.extensionUri.fsPath, "dist")),
  });

  const storageBaseDir =
    context.storageUri?.fsPath ??
    context.globalStorageUri?.fsPath ??
    path.join(os.tmpdir(), "hive-storage");
  const dbPath = path.join(storageBaseDir, "hive-index.sqlite");

  let repository: HiveIndexRepository | undefined;
  let persistentIndexer: PersistentIndexer | undefined;
  try {
    const connection = openManagedSqliteDatabase({ dbPath, logger });
    repository = new HiveIndexRepository(connection);
    persistentIndexer = new PersistentIndexer({
      repository,
      parserService,
      logger,
    });
  } catch (error) {
    logger.error("Failed to initialize SQLite persistent index", error, { dbPath });
  }

  let syncChain: Promise<void> = Promise.resolve();
  const enqueueIndexTask = (task: () => Promise<void>): void => {
    syncChain = syncChain.then(task).catch((error) => {
      logger.error("Persistent indexing task failed", error);
    });
  };

  const scanSchedulerHolder: { current: ScanScheduler | undefined } = { current: undefined };
  const scanScheduler = new ScanScheduler({
    getRoots: getVscodeWorkspaceRoots,
    getSettings: () => hiveService.getSettings().scanner,
    logger,
    onProgress: (progress) => {
      void viewProviderRef.current?.postScanProgress(progress);
    },
    onSummaryUpdated: (summary) => {
      hiveService.setScanSummary(summary);
      void viewProviderRef.current?.refresh();

      if (summary.state === "ready" && persistentIndexer !== undefined && scanSchedulerHolder.current !== undefined) {
        const indexer = persistentIndexer;
        const roots = getVscodeWorkspaceRoots();
        const files = scanSchedulerHolder.current.getIndexedFiles();
        enqueueIndexTask(async () => {
          await indexer.syncWorkspace(roots, files);
        });
      }
    },
  });
  scanSchedulerHolder.current = scanScheduler;

  const watchCoordinator = new WorkspaceWatchCoordinator({
    getDebounceMs: () => hiveService.getSettings().scanner.debounceMs,
    onBatch: async (events) => {
      for (const event of events) {
        if (event.type === "deleted") {
          parserService.invalidateFile(event.path);
        } else if (event.type === "renamed" && event.oldPath !== undefined) {
          parserService.invalidateFile(event.oldPath);
        }
      }
      await scanScheduler.applyWatchEvents(events);
      if (persistentIndexer !== undefined) {
        const indexer = persistentIndexer;
        const roots = getVscodeWorkspaceRoots();
        const scannerSettings = hiveService.getSettings().scanner;
        enqueueIndexTask(async () => {
          await indexer.applyWatchEvents(events, roots, scannerSettings);
        });
      }
    },
    logger,
  });

  const distDir = path.join(context.extensionUri.fsPath, "dist");
  const rgResolution = resolveRipgrepBinaryWithDiagnostics(distDir);
  if (!rgResolution.found) {
    logger.warn("Bundled Ripgrep binary not found during activation; SQLite retrieval remains active", {
      diagnostic: rgResolution.diagnostic,
    });
  }

  const retriever = new HybridRetriever({
    getRoots: getVscodeWorkspaceRoots,
    getScannerSettings: () => hiveService.getSettings().scanner,
    getRepository: () => repository,
    logger,
    baseDistDir: distDir,
    ...(rgResolution.binaryPath !== null ? { rgBinaryPath: rgResolution.binaryPath } : {}),
  });

  const navigationService = new NavigationService({
    getRoots: getVscodeWorkspaceRoots,
    getRepository: () => repository,
    logger,
  });

  const investigationCoordinator = new InvestigationCoordinator({
    retriever,
    getRoots: getVscodeWorkspaceRoots,
    getScannerSettings: () => hiveService.getSettings().scanner,
    getLlmSettings: () => hiveService.getSettings().llm ?? DEFAULT_LLM_SETTINGS,
    getRepository: () => repository,
    getSelectedCode: async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.selection.isEmpty) {
        return null;
      }
      const fsPath = editor.document.uri.fsPath;
      const root = getVscodeWorkspaceRoots().find((candidate) => {
        const rel = path.relative(candidate.rootPath, fsPath);
        return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
      });
      if (!root) {
        return null;
      }
      const relativePath = path.relative(root.rootPath, fsPath).replace(/\\/g, "/");
      return {
        rootId: root.id,
        rootName: root.name,
        relativePath,
        startLine: editor.selection.start.line + 1,
        endLine: editor.selection.end.line + 1,
        selectedText: editor.document.getText(editor.selection).slice(0, 4000),
      };
    },
    openSourceLocation: (reference) => navigationService.navigateToReference(reference),
    baseDistDir: distDir,
    logger,
  });

  const commandExecutor = createBridgeCommandExecutor({
    outputChannel,
    logger,
  });

  const messageRouter = new MessageRouter({
    hiveService,
    commandExecutor,
    scanActions: {
      requestScan: async () => {
        await scanScheduler.scheduleScan("webview");
      },
      cancelScan: () => scanScheduler.cancelActiveScan(),
    },
    retrievalActions: {
      search: async ({ query, maxResults, maxTokens }) => {
        const result = await retriever.retrieve(query, {
          ...(maxResults !== undefined ? { maxResults } : {}),
          ...(maxTokens !== undefined ? { maxTokens } : {}),
        });
        return {
          query: result.query.normalized,
          intent: result.query.intent,
          insufficientEvidence: result.insufficientEvidence,
          insufficiencyReason: result.insufficiencyReason,
          totalTokens: result.totalTokens,
          durationMs: result.durationMs,
          evidence: result.evidence.map((e) => ({
            ...(e.rootId !== undefined ? { rootId: e.rootId } : {}),
            rootName: e.rootName,
            relativePath: e.relativePath,
            startLine: e.startLine,
            endLine: e.endLine,
            ...(e.startColumn !== undefined ? { startColumn: e.startColumn } : {}),
            ...(e.endColumn !== undefined ? { endColumn: e.endColumn } : {}),
            symbolName: e.symbolName,
            symbolKind: e.symbolKind,
            method: e.matchedMethods.join("+"),
            score: e.score,
            rankingExplanation: e.rankingExplanation,
            snippet: e.snippet,
          })),
        };
      },
    },
    navigationActions: {
      openReference: (reference) => navigationService.navigateToReference(reference),
    },
    agentActions: {
      investigate: (opts, onUpdate) =>
        investigationCoordinator.investigate({
          ...opts,
          allowNavigation: false,
          onStateUpdate: onUpdate,
        }),
      cancel: (runId) => investigationCoordinator.cancelActiveRun(runId),
    },
    logger,
  });

  const viewProvider = new HiveViewProvider({
    extensionUri: context.extensionUri,
    hiveService,
    messageRouter,
    logger,
  });
  viewProviderRef.current = viewProvider;

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(HIVE_SIDEBAR_VIEW_ID, viewProvider)
  );

  registerHiveCommands(context, {
    viewProvider,
    scanScheduler,
    retriever,
    navigationService,
    investigationCoordinator,
    outputChannel,
    logger,
  });

  let disposed = false;
  const shutdownSync = async (): Promise<void> => {
    if (disposed) {
      return;
    }
    disposed = true;
    investigationCoordinator.dispose();
    scanScheduler.cancelActiveScan();
    persistentIndexer?.requestShutdown();
    await persistentIndexer?.waitForIdle();
    await syncChain.catch(() => undefined);
    parserService.dispose();
    repository?.close();
  };
  activeShutdownDrain = shutdownSync;

  context.subscriptions.push(
    registerVscodeWorkspaceWatcher(watchCoordinator, logger),
    onDidChangeHiveSettings((updatedSettings) => {
      hiveService.updateSettings(updatedSettings);
      void viewProviderRef.current?.refresh();
      void scanScheduler.scheduleScan("settings-changed");
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      logger.info("Workspace folders changed; refreshing snapshot and scheduling workspace scan", {
        workspaceName: vscode.workspace.name ?? null,
        folderCount: vscode.workspace.workspaceFolders?.length ?? 0,
      });
      void viewProviderRef.current?.refresh();
      void scanScheduler.scheduleScan("workspace-folders-changed");
    }),
    {
      dispose: () => {
        void shutdownSync();
      },
    }
  );

  // Trigger non-blocking initial workspace discovery after activation completes.
  void scanScheduler.scheduleScan("activation");

  const safeLaunchFlags = process.argv.filter(
    (arg) => arg.startsWith("--extensionDevelopmentPath") || arg.startsWith("--user-data-dir")
  );
  logger.info("HIVE extension activated", {
    version: extensionVersion,
    logLevel: initialSettings.logLevel,
    sqliteReady: persistentIndexer !== undefined,
    appName: vscode.env?.appName ?? "vscode",
    extensionUri: context.extensionUri.toString(),
    extensionPath: context.extensionUri.fsPath,
    workspaceName: vscode.workspace.name ?? null,
    workspaceFile: vscode.workspace.workspaceFile?.toString() ?? null,
    workspaceFolders: (vscode.workspace.workspaceFolders ?? []).map((f) => ({
      name: f.name,
      scheme: f.uri.scheme,
    })),
    launchFlags: safeLaunchFlags,
  });
}

export async function deactivate(): Promise<void> {
  if (activeShutdownDrain !== undefined) {
    const drain = activeShutdownDrain;
    activeShutdownDrain = undefined;
    await drain();
  }
}
