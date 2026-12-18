import { randomBytes } from "node:crypto";
import * as vscode from "vscode";
import type { HiveService } from "../core/hiveService.js";
import type {
  MessageRouter,
  MessageTransport,
  ScanProgressNotification,
} from "../core/messageRouter.js";
import type { Logger } from "../logging/logger.js";

export const HIVE_SIDEBAR_VIEW_ID = "hive.sidebarView";

export function createNonce(): string {
  return randomBytes(16).toString("hex");
}

export function buildWebviewHtml(options: {
  cspSource: string;
  scriptUri: string;
  styleUri: string;
  nonce: string;
}): string {
  const { cspSource, scriptUri, styleUri, nonce } = options;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta
    http-equiv="Content-Security-Policy"
    content="default-src 'none'; img-src ${cspSource} data:; media-src blob: ${cspSource}; style-src ${cspSource}; script-src 'nonce-${nonce}'; font-src ${cspSource};"
  />
  <link rel="stylesheet" href="${styleUri}" />
  <title>HIVE Companion</title>
</head>
<body>
  <div id="root"></div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}

/**
 * Provides and manages the HIVE sidebar WebviewView lifecycle.
 */
export class HiveViewProvider implements vscode.WebviewViewProvider {
  private readonly extensionUri: vscode.Uri;
  private readonly hiveService: HiveService;
  private readonly messageRouter: MessageRouter;
  private readonly logger: Logger;
  private activeView: vscode.WebviewView | undefined;
  private activeTransport: MessageTransport | undefined;

  constructor(options: {
    extensionUri: vscode.Uri;
    hiveService: HiveService;
    messageRouter: MessageRouter;
    logger: Logger;
  }) {
    this.extensionUri = options.extensionUri;
    this.hiveService = options.hiveService;
    this.messageRouter = options.messageRouter;
    this.logger = options.logger.child("webviewProvider");
  }

  resolveWebviewView(
    webviewView: vscode.WebviewView,
    _context: vscode.WebviewViewResolveContext,
    _token: vscode.CancellationToken
  ): void {
    this.activeView = webviewView;
    const distUri = vscode.Uri.joinPath(this.extensionUri, "dist");

    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [distUri],
    };

    const scriptUri = webviewView.webview
      .asWebviewUri(vscode.Uri.joinPath(distUri, "webview.js"))
      .toString();
    const styleUri = webviewView.webview
      .asWebviewUri(vscode.Uri.joinPath(distUri, "webview.css"))
      .toString();

    webviewView.webview.html = buildWebviewHtml({
      cspSource: webviewView.webview.cspSource,
      scriptUri,
      styleUri,
      nonce: createNonce(),
    });

    const transport: MessageTransport = {
      postMessage: (message) => Promise.resolve(webviewView.webview.postMessage(message)),
    };
    this.activeTransport = transport;

    const messageDisposable = webviewView.webview.onDidReceiveMessage((rawMessage: unknown) => {
      void this.messageRouter.handleRawMessage(rawMessage, transport);
    });

    const visibilityDisposable = webviewView.onDidChangeVisibility(() => {
      if (webviewView.visible && this.hiveService.getSettings().autoRefreshOnFocus) {
        void this.messageRouter.sendSnapshot(transport);
      }
    });

    const disposeDisposable = webviewView.onDidDispose(() => {
      messageDisposable.dispose();
      visibilityDisposable.dispose();
      disposeDisposable.dispose();
      if (this.activeView === webviewView) {
        this.activeView = undefined;
        this.activeTransport = undefined;
      }
      this.logger.debug("WebviewView disposed");
    });

    this.logger.info("Resolved HIVE sidebar WebviewView");
  }

  async refresh(): Promise<void> {
    if (this.activeTransport === undefined) {
      this.logger.debug("Skipping refresh because WebviewView is not active");
      return;
    }
    await this.messageRouter.sendSnapshot(this.activeTransport);
    await this.messageRouter.sendDiagnosticEvent(
      this.activeTransport,
      "info",
      "extension",
      "Workspace status refreshed."
    );
  }

  async refreshConversation(): Promise<void> {
    if (this.activeTransport === undefined) {
      return;
    }
    await this.messageRouter.sendConversationState(this.activeTransport);
  }

  async refreshMemory(): Promise<void> {
    if (this.activeTransport === undefined) {
      return;
    }
    await this.messageRouter.sendMemoryState(this.activeTransport);
  }

  async postMessage(message: Parameters<MessageTransport["postMessage"]>[0]): Promise<void> {
    if (this.activeTransport === undefined) {
      return;
    }
    try {
      await this.activeTransport.postMessage(message);
    } catch (error) {
      this.logger.warn("Failed to post message to active Webview", {
        type: message.type,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async postScanProgress(progress: ScanProgressNotification): Promise<void> {
    if (this.activeTransport === undefined) {
      return;
    }
    await this.messageRouter.sendScanProgress(this.activeTransport, progress);
  }

  reveal(preserveFocus = false): void {
    this.activeView?.show(preserveFocus);
  }
}
