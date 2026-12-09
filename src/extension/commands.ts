import * as vscode from "vscode";
import type { BridgeCommandId } from "../contracts/messages.js";
import type { CommandExecutor } from "../core/messageRouter.js";
import type { Logger } from "../logging/logger.js";
import type { HybridRetriever } from "../retrieval/hybridRetriever.js";
import type { ScanScheduler } from "../workspace/scanScheduler.js";
import { HIVE_SIDEBAR_VIEW_ID, type HiveViewProvider } from "./hiveViewProvider.js";

export interface BridgeCommandDependencies {
  readonly outputChannel: vscode.OutputChannel;
  readonly logger: Logger;
}

export interface CommandDependencies extends BridgeCommandDependencies {
  readonly viewProvider: HiveViewProvider;
  readonly scanScheduler: ScanScheduler;
  readonly retriever?: HybridRetriever;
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
  });
}
