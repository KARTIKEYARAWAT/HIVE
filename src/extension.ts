import os from "node:os";
import path from "node:path";
import * as vscode from "vscode";
import { InvestigationCoordinator } from "./agent/investigationCoordinator.js";
import { CodebaseAnalyzer, EvidenceValidator } from "./analysis/index.js";
import {
  DEFAULT_LLM_SETTINGS,
  DEFAULT_MEMORY_SETTINGS,
  DEFAULT_PERSONALITY_CONFIG,
  DEFAULT_VOICE_SETTINGS,
} from "./config/settings.js";
import {
  PROTOCOL_VERSION,
  type ActiveEditorContextSummary,
} from "./contracts/messages.js";
import { ConversationManager } from "./conversation/conversationManager.js";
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
import { InvestigationMemoryManager } from "./memory/investigationMemoryManager.js";
import { CodeParserService } from "./parser/codeParserService.js";
import { createDefaultWasmAssetPaths } from "./parser/treeSitterRuntime.js";
import { HybridRetriever } from "./retrieval/hybridRetriever.js";
import { resolveRipgrepBinaryWithDiagnostics } from "./retrieval/ripgrepSearcher.js";
import {
  InMemoryConversationStore,
  SqliteConversationStore,
  type ConversationStore,
} from "./storage/conversationStore.js";
import { HiveIndexRepository } from "./storage/hiveIndexRepository.js";
import {
  InMemoryMemoryStore,
  SqliteMemoryStore,
  type InvestigationMemoryStore,
} from "./storage/memoryStore.js";
import { PersistentIndexer } from "./storage/persistentIndexer.js";
import { openManagedSqliteDatabase, type ManagedSqliteConnection } from "./storage/sqliteDatabase.js";
import { HostAudioCaptureService } from "./voice/hostAudioCapture.js";
import { MoonshineEngine } from "./voice/moonshineEngine.js";
import { LocalTtsSynthesizer } from "./voice/ttsSynthesizer.js";
import { VoiceManager } from "./voice/voiceManager.js";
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

  let dbConnection: ManagedSqliteConnection | undefined;
  let repository: HiveIndexRepository | undefined;
  let persistentIndexer: PersistentIndexer | undefined;
  try {
    dbConnection = openManagedSqliteDatabase({ dbPath, logger });
    repository = new HiveIndexRepository(dbConnection);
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
          void viewProviderRef.current?.refreshMemory();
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
          void viewProviderRef.current?.refreshMemory();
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

  let memoryStore: InvestigationMemoryStore;
  if (dbConnection !== undefined) {
    try {
      memoryStore = new SqliteMemoryStore(dbConnection);
    } catch (error) {
      logger.error("Failed to initialize SQLite memory store; using in-memory fallback", error);
      memoryStore = new InMemoryMemoryStore();
    }
  } else {
    memoryStore = new InMemoryMemoryStore();
  }

  const memoryManager = new InvestigationMemoryManager({
    store: memoryStore,
    getRoots: getVscodeWorkspaceRoots,
    getRepository: () => repository,
    getSettings: () => hiveService.getSettings().memory ?? DEFAULT_MEMORY_SETTINGS,
    logger,
  });
  memoryManager.subscribe((snapshot) => {
    void viewProviderRef.current?.postMessage({
      protocolVersion: PROTOCOL_VERSION,
      type: "memory:state",
      payload: snapshot,
    });
  });

  const conversationManagerRef: { current: ConversationManager | undefined } = { current: undefined };

  const codebaseAnalyzer = new CodebaseAnalyzer({
    getRepository: () => repository,
    getRoots: getVscodeWorkspaceRoots,
    logger,
  });
  const evidenceValidator = new EvidenceValidator({
    getRepository: () => repository,
    getRoots: getVscodeWorkspaceRoots,
  });
  let activeVerifiableAbort: AbortController | null = null;

  const getSelectedCodeSnapshot = async () => {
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
  };

  const investigationCoordinator = new InvestigationCoordinator({
    retriever,
    getRoots: getVscodeWorkspaceRoots,
    getScannerSettings: () => hiveService.getSettings().scanner,
    getLlmSettings: () => hiveService.getSettings().llm ?? DEFAULT_LLM_SETTINGS,
    getRepository: () => repository,
    retrievePreviousInvestigation: (query) => memoryManager.lookupForAgentTool(query),
    onInvestigationCompleted: async ({ state, toolRuns }) => {
      const snap = conversationManagerRef.current
        ? await conversationManagerRef.current.getSnapshot()
        : null;
      await memoryManager.recordInvestigation({
        sessionId: snap?.session.sessionId ?? null,
        state,
        toolRuns,
      });
    },
    getSelectedCode: getSelectedCodeSnapshot,
    openSourceLocation: (reference) => navigationService.navigateToReference(reference),
    baseDistDir: distDir,
    logger,
  });

  let conversationStore: ConversationStore;
  if (dbConnection !== undefined) {
    try {
      conversationStore = new SqliteConversationStore(dbConnection);
    } catch (error) {
      logger.error("Failed to initialize SQLite conversation store; using in-memory fallback", error);
      conversationStore = new InMemoryConversationStore();
    }
  } else {
    conversationStore = new InMemoryConversationStore();
  }

  const getActiveEditorContext = async (): Promise<ActiveEditorContextSummary | null> => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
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
    const cursorLine = editor.selection.active.line + 1;

    let currentSymbol: ActiveEditorContextSummary["currentSymbol"] = null;
    if (repository !== undefined && !repository.isClosed()) {
      const fileRecord = repository.getFileByPath(fsPath);
      if (fileRecord !== null) {
        const symbols = repository.getSymbolsForFile(fileRecord.id);
        let bestSpan = Number.POSITIVE_INFINITY;
        for (const sym of symbols) {
          if (sym.startLine <= cursorLine && cursorLine <= sym.endLine) {
            const span = sym.endLine - sym.startLine;
            if (span <= bestSpan) {
              bestSpan = span;
              currentSymbol = {
                name: sym.name,
                kind: sym.kind,
                startLine: sym.startLine,
                endLine: sym.endLine,
              };
            }
          }
        }
      }
    }

    const hasSelection = !editor.selection.isEmpty;
    return {
      rootId: root.id,
      rootName: root.name,
      relativePath,
      cursorLine,
      currentSymbol,
      selectedCode: hasSelection
        ? {
            startLine: editor.selection.start.line + 1,
            endLine: editor.selection.end.line + 1,
            text: editor.document.getText(editor.selection).slice(0, 4000),
          }
        : null,
    };
  };

  const conversationManager = new ConversationManager({
    coordinator: investigationCoordinator,
    store: conversationStore,
    getWorkspaceInfo: () => {
      const roots = getVscodeWorkspaceRoots();
      return {
        workspaceId: roots[0]?.id ?? null,
        workspaceName: hiveService.getWorkspaceStatus().workspaceName,
      };
    },
    getDefaultPersonality: () =>
      hiveService.getSettings().personality ?? DEFAULT_PERSONALITY_CONFIG,
    getActiveEditorContext,
    logger,
  });
  conversationManagerRef.current = conversationManager;

  const moonshineCacheDir = path.join(
    context.globalStorageUri?.fsPath ?? storageBaseDir,
    "voice-models"
  );
  const moonshineEngine = new MoonshineEngine({
    cacheDir: moonshineCacheDir,
    extensionPath: context.extensionUri.fsPath,
    logger,
  });
  const ttsSynthesizer = new LocalTtsSynthesizer({
    logger,
    kokoroEngine: moonshineEngine,
  });
  const hostCapture = new HostAudioCaptureService({ logger });

  const voiceManager = new VoiceManager({
    sttEngine: moonshineEngine,
    ttsSynthesizer,
    hostCapture,
    getVoiceSettings: () => hiveService.getSettings().voice ?? DEFAULT_VOICE_SETTINGS,
    updateDevicePreference: async (update) => {
      const config = vscode.workspace.getConfiguration("hive");
      if (typeof config.update !== "function") {
        return;
      }
      if (update.inputDeviceId !== undefined) {
        await config.update("voice.inputDeviceId", update.inputDeviceId, true);
      }
      if (update.outputDeviceId !== undefined) {
        await config.update("voice.outputDeviceId", update.outputDeviceId, true);
      }
    },
    sendConversation: (opts, onUpdate) => conversationManager.sendMessage(opts, onUpdate),
    logger,
    callbacks: {
      onStateChange: (voiceState) => {
        void viewProviderRef.current?.postMessage({
          protocolVersion: PROTOCOL_VERSION,
          type: "voice:state",
          payload: voiceState,
        });
      },
      onPlayAudio: (payload) => {
        void viewProviderRef.current?.postMessage({
          protocolVersion: PROTOCOL_VERSION,
          type: "voice:playAudio",
          payload,
        });
      },
      onStopAudio: (reason) => {
        void viewProviderRef.current?.postMessage({
          protocolVersion: PROTOCOL_VERSION,
          type: "voice:stopAudio",
          payload: { reason },
        });
      },
    },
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
    conversationActions: {
      getSnapshot: () => conversationManager.getSnapshot(),
      send: (opts, onUpdate) => conversationManager.sendMessage(opts, onUpdate),
      cancel: (sessionId) => conversationManager.cancelActiveTurn(sessionId),
      newSession: (title) => conversationManager.createNewSession(title),
      switchSession: (sessionId) => conversationManager.switchSession(sessionId),
      setPersonality: (opts) => conversationManager.setPersonality(opts),
    },
    voiceActions: {
      getState: () => voiceManager.getState(),
      refreshDevices: (webviewDevices, capabilities) =>
        voiceManager.refreshDevices(webviewDevices, capabilities),
      selectDevices: (opts) => voiceManager.selectDevices(opts),
      startCapture: (opts) => voiceManager.startCapture(opts),
      startMicTest: (opts) => voiceManager.startMicTest(opts),
      stopMicTest: () => voiceManager.stopMicTest(),
      testSpeaker: (outputDeviceId) => voiceManager.testSpeaker(outputDeviceId),
      reportPlaybackStatus: (report) => voiceManager.reportPlaybackStatus(report),
      pushAudioChunk: (pcm16Base64, sampleRate) =>
        voiceManager.pushWebviewAudioChunk(pcm16Base64, sampleRate),
      stopCapture: (reason) => voiceManager.stopCapture(reason),
      cancel: () => voiceManager.cancel(),
      confirmTranscript: (opts) => voiceManager.confirmTranscript(opts),
      speak: (text, utteranceId) => voiceManager.speak(text, utteranceId),
      stopSpeaking: (reason) => voiceManager.interruptSpeaking(reason),
    },
    memoryActions: {
      getSnapshot: (workspaceId) => memoryManager.getSnapshot(workspaceId),
      resumeInvestigation: (investigationId) => memoryManager.resumeInvestigation(investigationId),
      deleteInvestigation: (investigationId) => memoryManager.deleteInvestigation(investigationId),
      addNote: (input) => {
        memoryManager.addApprovedNote(input);
        return memoryManager.getSnapshot();
      },
      deleteNote: (noteId) => {
        memoryManager.deleteNote(noteId);
        return memoryManager.getSnapshot();
      },
      saveProjectSummary: (input) => {
        memoryManager.saveProjectSummary(input);
        return memoryManager.getSnapshot();
      },
      deleteProjectSummary: (summaryId) => {
        memoryManager.deleteProjectSummary(summaryId);
        return memoryManager.getSnapshot();
      },
      deleteExternalResearch: (researchId) => {
        memoryManager.deleteExternalResearch(researchId);
        return memoryManager.getSnapshot();
      },
      clearAll: (workspaceId) => {
        memoryManager.clearMemory(workspaceId);
        return memoryManager.getSnapshot();
      },
      runRetention: () => {
        memoryManager.runRetention();
        return memoryManager.getSnapshot();
      },
    },
    analysisActions: {
      traceFeature: (query) => codebaseAnalyzer.traceFeature(query),
      callHierarchy: (symbolName, relativePath) =>
        codebaseAnalyzer.getCallHierarchy(symbolName, relativePath),
      dependencyGraph: (relativePath, maxDepth) =>
        codebaseAnalyzer.getDependencyGraph(relativePath, maxDepth),
      changeImpact: (symbolName, relativePath) =>
        codebaseAnalyzer.analyzeChangeImpact(symbolName, relativePath),
      analyzeSelection: async () => codebaseAnalyzer.analyzeSelectedCode(await getSelectedCodeSnapshot()),
      verifiableInvestigate: async ({ query, answerId }, onProgress) => {
        activeVerifiableAbort?.abort();
        const ctrl = new AbortController();
        activeVerifiableAbort = ctrl;
        const effectiveId = answerId ?? `ans_${Date.now()}`;
        const fastEngine = investigationCoordinator.getFastEngine();

        const fastResult = await fastEngine.investigate(query, {
          signal: ctrl.signal,
          onProgress: (ev) => {
            if (ctrl.signal.aborted) return;
            if (ev.stage === "initial_matches" && ev.initialLocations.length > 0) {
              onProgress({
                answerId: effectiveId,
                query,
                intent: "initial_matches",
                stage: "initial_matches",
                evidence: [],
                flowNodes: [],
                claims: [],
                sections: {
                  directAnswer: `Found ${ev.initialLocations.length} initial code location(s); validating lines and tracing flow...`,
                  explanation: "",
                  uncertainties: [],
                  suggestedNext: null,
                },
                validationSummary: {
                  verifiedCount: 0,
                  inferredCount: 0,
                  unverifiedCount: 0,
                  staleCount: 0,
                  totalClaims: 0,
                  unsupportedClaims: 0,
                },
                durationMs: ev.elapsedMs,
              });
            }
          },
        });

        return evidenceValidator.buildVerifiableAnswer({
          answerId: effectiveId,
          result: fastResult,
        });
      },
      revalidateEvidence: (evidence) => evidenceValidator.validateAllEvidence(evidence),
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
    conversationManager,
    voiceManager,
    memoryManager,
    codebaseAnalyzer,
    outputChannel,
    logger,
  });

  let disposed = false;
  const shutdownSync = async (): Promise<void> => {
    if (disposed) {
      return;
    }
    disposed = true;
    voiceManager.dispose();
    moonshineEngine.dispose();
    hostCapture.dispose();
    conversationManager.dispose();
    investigationCoordinator.dispose();
    scanScheduler.cancelActiveScan();
    persistentIndexer?.requestShutdown();
    await persistentIndexer?.waitForIdle();
    await syncChain.catch(() => undefined);
    parserService.dispose();
    memoryStore.close();
    conversationStore.close();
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
      void viewProviderRef.current?.refreshConversation();
      void viewProviderRef.current?.refreshMemory();
      void scanScheduler.scheduleScan("workspace-folders-changed");
    }),
    ...(typeof vscode.window.onDidChangeActiveTextEditor === "function"
      ? [
          vscode.window.onDidChangeActiveTextEditor(() => {
            void viewProviderRef.current?.refreshConversation();
          }),
        ]
      : []),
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
