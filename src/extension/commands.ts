import * as vscode from "vscode";
import type { InvestigationCoordinator } from "../agent/investigationCoordinator.js";
import type { CodebaseAnalyzer } from "../analysis/codebaseAnalyzer.js";
import type {
  BridgeCommandId,
  HumourLevel,
  PersonalityMode,
} from "../contracts/messages.js";
import type { ConversationManager } from "../conversation/conversationManager.js";
import type { CommandExecutor } from "../core/messageRouter.js";
import type { Logger } from "../logging/logger.js";
import type { InvestigationMemoryManager } from "../memory/investigationMemoryManager.js";
import type { HybridRetriever } from "../retrieval/hybridRetriever.js";
import type { VoiceManager } from "../voice/voiceManager.js";
import type { ScanScheduler } from "../workspace/scanScheduler.js";
import { HIVE_SIDEBAR_VIEW_ID, type HiveViewProvider } from "./hiveViewProvider.js";
import type { NavigationService } from "./navigationService.js";

export interface BridgeCommandDependencies {
  readonly outputChannel: vscode.OutputChannel;
  readonly logger: Logger;
}

export interface CommandDependencies extends BridgeCommandDependencies {
  readonly viewProvider: HiveViewProvider;
  readonly scanScheduler: ScanScheduler;
  readonly retriever?: HybridRetriever;
  readonly navigationService?: NavigationService;
  readonly investigationCoordinator?: InvestigationCoordinator;
  readonly conversationManager?: ConversationManager;
  readonly voiceManager?: VoiceManager;
  readonly memoryManager?: InvestigationMemoryManager;
  readonly codebaseAnalyzer?: CodebaseAnalyzer;
}

export function createBridgeCommandExecutor(deps: BridgeCommandDependencies): CommandExecutor {
  const logger = deps.logger.child("commands");

  return {
    async executeBridgeCommand(command: BridgeCommandId): Promise<void> {
      switch (command) {
        case "hive.openSettings":
          await vscode.commands.executeCommand("workbench.action.openSettings", "hive.");
          return;

        case "hive.showLogs":
          deps.outputChannel.show(true);
          return;

        default: {
          const exhaustive: never = command;
          logger.warn("Unhandled bridge command", { command: exhaustive });
        }
      }
    },
  };
}

export function registerHiveCommands(
  context: vscode.ExtensionContext,
  deps: CommandDependencies
): void {
  const logger = deps.logger.child("commands");

  const register = (id: string, handler: () => Promise<void> | void): void => {
    const disposable = vscode.commands.registerCommand(id, async () => {
      try {
        await handler();
      } catch (error) {
        logger.error(`Command ${id} failed`, error);
        void vscode.window.showErrorMessage(
          `HIVE command "${id}" failed: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    });
    context.subscriptions.push(disposable);
  };

  register("hive.openView", async () => {
    await vscode.commands.executeCommand(`${HIVE_SIDEBAR_VIEW_ID}.focus`);
    deps.viewProvider.reveal(false);
    logger.info("Opened HIVE sidebar view");
  });

  register("hive.refreshStatus", async () => {
    await deps.viewProvider.refresh();
    logger.info("Executed hive.refreshStatus");
  });

  register("hive.showLogs", () => {
    deps.outputChannel.show(true);
  });

  register("hive.openSettings", async () => {
    await vscode.commands.executeCommand("workbench.action.openSettings", "hive.");
  });

  register("hive.scanWorkspace", async () => {
    if (typeof vscode.window.withProgress === "function") {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Window,
          title: "HIVE: Scanning workspace",
          cancellable: true,
        },
        async (_progress, token) => {
          const cancelSub = token.onCancellationRequested(() => {
            deps.scanScheduler.cancelActiveScan();
          });
          try {
            await deps.scanScheduler.scheduleScan("command");
          } finally {
            cancelSub.dispose();
          }
        }
      );
    } else {
      await deps.scanScheduler.scheduleScan("command");
    }
    await deps.viewProvider.refresh();
    logger.info("Executed hive.scanWorkspace");
  });

  register("hive.cancelScan", () => {
    const cancelled = deps.scanScheduler.cancelActiveScan();
    logger.info("Executed hive.cancelScan", { cancelled });
  });

  register("hive.searchCode", async () => {
    if (deps.retriever === undefined) {
      logger.warn("Executed hive.searchCode without configured retriever");
      return;
    }
    const query =
      typeof vscode.window.showInputBox === "function"
        ? await vscode.window.showInputBox({
            prompt: "Search symbols, file paths, dependencies, or code snippets",
            placeHolder: "e.g. HiveService, src/storage/migrations.ts, calls parseWebviewMessage",
          })
        : undefined;
    if (query === undefined || query.trim() === "") {
      return;
    }
    const result = await deps.retriever.retrieve(query);
    logger.info("Executed hive.searchCode", {
      query: result.query.normalized,
      intent: result.query.intent,
      evidenceCount: result.evidence.length,
      insufficientEvidence: result.insufficientEvidence,
    });
    deps.outputChannel.appendLine(result.formattedContext);
    deps.outputChannel.show(true);

    if (
      deps.navigationService !== undefined &&
      result.evidence.length > 0 &&
      typeof vscode.window.showQuickPick === "function"
    ) {
      const rootIdsByName = new Map<string, Set<string>>();
      for (const item of result.evidence) {
        const set = rootIdsByName.get(item.rootName) ?? new Set<string>();
        set.add(item.rootId ?? item.rootName);
        rootIdsByName.set(item.rootName, set);
      }
      const items = result.evidence.map((item, index) => {
        const hasDuplicateName = (rootIdsByName.get(item.rootName)?.size ?? 0) > 1;
        const rootBadge =
          hasDuplicateName && item.rootId !== undefined
            ? `[${item.rootName} · ${item.rootId.slice(0, 6)}]`
            : `[${item.rootName}]`;
        return {
          label: item.symbolName ?? item.relativePath,
          description: `${rootBadge} ${item.relativePath}:L${item.startLine}-L${item.endLine}`,
          detail: item.rankingExplanation,
          index,
        };
      });
      const picked = await vscode.window.showQuickPick(items, {
        placeHolder: "Select a retrieved reference to open in the editor (or Esc to dismiss)",
      });
      if (picked !== undefined) {
        const chosen = result.evidence[picked.index];
        if (chosen !== undefined) {
          await deps.navigationService.navigateToReference({
            ...(chosen.rootId !== undefined ? { rootId: chosen.rootId } : {}),
            rootName: chosen.rootName,
            relativePath: chosen.relativePath,
            startLine: chosen.startLine,
            endLine: chosen.endLine,
            ...(chosen.startColumn !== undefined ? { startColumn: chosen.startColumn } : {}),
            ...(chosen.endColumn !== undefined ? { endColumn: chosen.endColumn } : {}),
            symbolName: chosen.symbolName,
            symbolKind: chosen.symbolKind,
          });
        }
      }
    }
  });

  register("hive.navigateToSymbol", async () => {
    if (deps.navigationService === undefined) {
      logger.warn("Executed hive.navigateToSymbol without configured navigation service");
      return;
    }
    const query =
      typeof vscode.window.showInputBox === "function"
        ? await vscode.window.showInputBox({
            prompt: "Enter an indexed symbol name to jump to",
            placeHolder: "e.g. HiveService, parseWebviewMessage, process",
          })
        : undefined;
    if (query === undefined || query.trim() === "") {
      return;
    }
    await deps.navigationService.navigateToSymbol(query);
  });

  register("hive.investigate", async () => {
    if (deps.investigationCoordinator === undefined) {
      logger.warn("Executed hive.investigate without configured InvestigationCoordinator");
      return;
    }
    const query =
      typeof vscode.window.showInputBox === "function"
        ? await vscode.window.showInputBox({
            prompt: "Ask HIVE to explain a symbol or trace a flow across layers",
            placeHolder: "e.g. Trace CheckoutButton -> api -> controller -> service -> repository",
          })
        : undefined;
    if (query === undefined || query.trim() === "") {
      return;
    }

    const controller = new AbortController();
    const runInvestigation = () =>
      deps.investigationCoordinator!.investigate({
        query,
        mode: "investigate",
        signal: controller.signal,
      });

    const outcome =
      typeof vscode.window.withProgress === "function"
        ? await vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Window,
              title: "HIVE: Investigating codebase",
              cancellable: true,
            },
            async (_progress, token) => {
              const sub = token.onCancellationRequested(() => controller.abort());
              try {
                return await runInvestigation();
              } finally {
                sub.dispose();
              }
            }
          )
        : await runInvestigation();

    deps.outputChannel.appendLine(`[HIVE Investigation] (${outcome.status}) ${outcome.query}`);
    if (outcome.modelText.trim() !== "") {
      deps.outputChannel.appendLine(outcome.modelText);
    }
    if (outcome.errorMessage) {
      deps.outputChannel.appendLine(`[Error] ${outcome.errorMessage}`);
    }
    deps.outputChannel.show(true);
  });

  register("hive.newConversation", async () => {
    if (deps.conversationManager === undefined) {
      logger.warn("Executed hive.newConversation without configured ConversationManager");
      return;
    }
    const title =
      typeof vscode.window.showInputBox === "function"
        ? await vscode.window.showInputBox({
            prompt: "Optional title for the new HIVE conversation",
            placeHolder: "Leave empty for automatic title",
          })
        : undefined;
    await deps.conversationManager.createNewSession(title?.trim() || undefined);
    deps.viewProvider.reveal(false);
    await deps.viewProvider.refreshConversation();
  });

  register("hive.switchPersonality", async () => {
    if (deps.conversationManager === undefined) {
      logger.warn("Executed hive.switchPersonality without configured ConversationManager");
      return;
    }
    const modes: Array<vscode.QuickPickItem & { mode: PersonalityMode }> = [
      { label: "Senior Developer", description: "Concise architectural partner (dry wit)", mode: "senior_developer" },
      { label: "Best Friend", description: "Warm collaborative buddy with casual humour", mode: "best_friend" },
      { label: "Roast", description: "Playful snark toward questionable patterns, never inaccurate", mode: "roast" },
      { label: "Professional", description: "Direct, formal engineering prose with humour disabled", mode: "professional" },
      { label: "Teaching", description: "Step-by-step mentor with light analogies", mode: "teaching" },
    ];
    const pickedMode =
      typeof vscode.window.showQuickPick === "function"
        ? await vscode.window.showQuickPick(modes, { placeHolder: "Select HIVE personality mode" })
        : modes[0];
    if (!pickedMode) {
      return;
    }

    let humourLevel: HumourLevel | undefined;
    if (pickedMode.mode !== "professional" && typeof vscode.window.showQuickPick === "function") {
      const levels: Array<vscode.QuickPickItem & { level: HumourLevel }> = [
        { label: "Low", description: "Subtle wit (default)", level: "low" },
        { label: "Medium", description: "Noticeable playful side-comments", level: "medium" },
        { label: "High", description: "Expressive personality while staying strictly factual", level: "high" },
        { label: "Off", description: "Disable humour completely", level: "off" },
      ];
      const pickedLevel = await vscode.window.showQuickPick(levels, {
        placeHolder: "Select humour intensity",
      });
      if (!pickedLevel) {
        return;
      }
      humourLevel = pickedLevel.level;
    }

    await deps.conversationManager.setPersonality({
      mode: pickedMode.mode,
      ...(humourLevel !== undefined ? { humourLevel } : {}),
    });
    await deps.viewProvider.refreshConversation();
  });

  register("hive.toggleVoiceCapture", async () => {
    if (deps.voiceManager === undefined) {
      logger.warn("Executed hive.toggleVoiceCapture without configured VoiceManager");
      return;
    }
    deps.viewProvider.reveal(false);
    const status = deps.voiceManager.getState().status;
    if (status === "listening") {
      await deps.voiceManager.stopCapture("user");
    } else {
      await deps.voiceManager.startCapture({ backend: "host" });
    }
  });

  register("hive.stopVoice", async () => {
    if (deps.voiceManager === undefined) {
      logger.warn("Executed hive.stopVoice without configured VoiceManager");
      return;
    }
    await deps.voiceManager.cancel();
  });

  register("hive.resumeInvestigation", async () => {
    if (deps.memoryManager === undefined) {
      logger.warn("Executed hive.resumeInvestigation without configured InvestigationMemoryManager");
      return;
    }
    const snapshot = deps.memoryManager.getSnapshot();
    if (snapshot.investigations.length === 0) {
      logger.info("No stored investigations available to resume");
      return;
    }
    const items = snapshot.investigations.map((inv) => ({
      label: inv.goal,
      description: `[${inv.status}] ${inv.sources.length} sources · ${inv.updatedAt.slice(0, 16)}`,
      detail: inv.progressSummary,
      id: inv.id,
    }));
    const picked =
      typeof vscode.window.showQuickPick === "function"
        ? await vscode.window.showQuickPick(items, {
            placeHolder: "Select a stored investigation to revalidate and resume",
          })
        : items[0];
    if (!picked) {
      return;
    }
    const resumed = await deps.memoryManager.resumeInvestigation(picked.id);
    deps.outputChannel.appendLine(`[HIVE Memory Resume] ${resumed.resumeContextSummary}`);
    deps.outputChannel.show(true);
    await deps.viewProvider.refreshMemory();
  });

  register("hive.clearMemoryHistory", async () => {
    if (deps.memoryManager === undefined) {
      logger.warn("Executed hive.clearMemoryHistory without configured InvestigationMemoryManager");
      return;
    }
    deps.memoryManager.clearMemory();
    await deps.viewProvider.refreshMemory();
    logger.info("Cleared stored investigation memory history");
  });

  register("hive.traceFeature", async () => {
    if (deps.codebaseAnalyzer === undefined) {
      logger.warn("Executed hive.traceFeature without configured CodebaseAnalyzer");
      return;
    }
    const query =
      typeof vscode.window.showInputBox === "function"
        ? await vscode.window.showInputBox({
            prompt: "Enter a UI component, route (/api/...), controller, service, or feature name to trace",
            placeHolder: "e.g. CheckoutButton, /api/orders, OwnerController",
          })
        : undefined;
    if (query === undefined || query.trim() === "") {
      return;
    }
    const trace = deps.codebaseAnalyzer.traceFeature(query);
    deps.outputChannel.appendLine(`[HIVE Layer Trace] Query: ${trace.query}`);
    for (const hop of trace.hops) {
      deps.outputChannel.appendLine(
        `  ${hop.stepIndex}. [${hop.certainty}] ${hop.fromLayer} -> ${hop.toLayer} (${hop.sourceRef.relativePath}:L${hop.sourceRef.startLine}) : ${hop.reason}`
      );
    }
    if (trace.warnings.length > 0) {
      deps.outputChannel.appendLine(`  [Notes] ${trace.warnings.join(" | ")}`);
    }
    deps.outputChannel.show(true);
  });

  register("hive.analyzeImpact", async () => {
    if (deps.codebaseAnalyzer === undefined) {
      logger.warn("Executed hive.analyzeImpact without configured CodebaseAnalyzer");
      return;
    }
    const symbolName =
      typeof vscode.window.showInputBox === "function"
        ? await vscode.window.showInputBox({
            prompt: "Enter a changed symbol name to analyze downstream/upstream impact",
            placeHolder: "e.g. calculateTax, OrderService, parseWebviewMessage",
          })
        : undefined;
    if (symbolName === undefined || symbolName.trim() === "") {
      return;
    }
    const impact = deps.codebaseAnalyzer.analyzeChangeImpact(symbolName);
    deps.outputChannel.appendLine(
      `[HIVE Change Impact] Symbol: ${impact.targetSymbol} (${impact.completenessStatus})`
    );
    deps.outputChannel.appendLine(
      `  Files: ${impact.targetFiles.join(", ") || "none"} | Direct callers: ${impact.directCallers.length} | Dependent modules: ${impact.dependentModules.length} | Relevant tests: ${impact.relevantTests.length}`
    );
    for (const note of impact.completenessNotes) {
      deps.outputChannel.appendLine(`  [Caveat] ${note}`);
    }
    deps.outputChannel.show(true);
  });
}
