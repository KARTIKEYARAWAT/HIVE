import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as vscode from "vscode";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PROTOCOL_VERSION } from "../../src/contracts/messages.js";
import { activate, deactivate } from "../../src/extension.js";
import { HIVE_SIDEBAR_VIEW_ID } from "../../src/extension/hiveViewProvider.js";
import { __mockState, MockUri, createMockWebviewView } from "../mocks/vscode.js";

const tempStorageDirs: string[] = [];

async function createMockContext(): Promise<vscode.ExtensionContext> {
  const storageDir = await fs.mkdtemp(path.join(os.tmpdir(), "hive-ext-storage-"));
  tempStorageDirs.push(storageDir);
  return {
    subscriptions: [],
    extensionUri: new MockUri("/extension/HIVE"),
    storageUri: new MockUri(storageDir),
    extension: {
      packageJSON: { version: "0.1.0" },
    },
  } as unknown as vscode.ExtensionContext;
}

describe("HIVE VS Code extension integration", () => {
  beforeEach(() => {
    __mockState.reset();
  });

  afterEach(async () => {
    await Promise.all(
      tempStorageDirs.splice(0, tempStorageDirs.length).map((dir) =>
        fs.rm(dir, { recursive: true, force: true })
      )
    );
  });

  it("activates, registers commands and sidebar view, loads Webview HTML, and handles bridge messages", async () => {
    const context = await createMockContext();
    activate(context);

    // Commands and view provider registered
    expect(__mockState.registeredViewProviders.has(HIVE_SIDEBAR_VIEW_ID)).toBe(true);
    expect(__mockState.registeredCommands.has("hive.openView")).toBe(true);
    expect(__mockState.registeredCommands.has("hive.refreshStatus")).toBe(true);
    expect(__mockState.registeredCommands.has("hive.showLogs")).toBe(true);
    expect(__mockState.registeredCommands.has("hive.openSettings")).toBe(true);
    expect(__mockState.registeredCommands.has("hive.scanWorkspace")).toBe(true);
    expect(__mockState.registeredCommands.has("hive.cancelScan")).toBe(true);
    expect(__mockState.registeredCommands.has("hive.searchCode")).toBe(true);
    expect(__mockState.registeredCommands.has("hive.navigateToSymbol")).toBe(true);
    expect(vscode.workspace.createFileSystemWatcher).toHaveBeenCalledWith("**/*");

    // Resolve WebviewView
    const provider = __mockState.registeredViewProviders.get(HIVE_SIDEBAR_VIEW_ID);
    expect(provider).toBeDefined();

    const mockView = createMockWebviewView();
    provider?.resolveWebviewView(mockView, {}, {});

    expect(mockView.webview.options).toMatchObject({ enableScripts: true });
    expect(mockView.webview.html).toContain("Content-Security-Policy");
    expect(mockView.webview.html).toContain("webview.js");
    expect(mockView.webview.html).toContain("webview.css");

    // Simulate Webview sending webview:ready
    mockView.webview.emitReceiveMessage({
      protocolVersion: PROTOCOL_VERSION,
      type: "webview:ready",
    });

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(mockView.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        protocolVersion: PROTOCOL_VERSION,
        type: "state:snapshot",
      })
    );

    // Simulate invalid message from Webview
    mockView.webview.emitReceiveMessage({ type: "bad-message" });
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(mockView.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        protocolVersion: PROTOCOL_VERSION,
        type: "error:protocol",
        payload: expect.objectContaining({ code: "INVALID_MESSAGE" }),
      })
    );

    // Execute commands
    await vscode.commands.executeCommand("hive.refreshStatus");
    await vscode.commands.executeCommand("hive.showLogs");
    await vscode.commands.executeCommand("hive.openSettings");
    await vscode.commands.executeCommand("hive.openView");

    expect(__mockState.outputChannels[0]?.show).toHaveBeenCalled();
    expect(mockView.show).toHaveBeenCalled();

    // Update configuration dynamically
    __mockState.setConfig({ logLevel: "debug", autoRefreshOnFocus: false });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(mockView.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "state:snapshot",
        payload: expect.objectContaining({
          settings: expect.objectContaining({ logLevel: "debug", autoRefreshOnFocus: false }),
        }),
      })
    );

    await vscode.commands.executeCommand("hive.scanWorkspace");
    await vscode.commands.executeCommand("hive.cancelScan");

    // Simulate Webview navigation:open against missing workspace file (safe error response, no throw)
    mockView.webview.emitReceiveMessage({
      protocolVersion: PROTOCOL_VERSION,
      type: "navigation:open",
      payload: {
        rootName: "HIVE",
        relativePath: "src/nonexistentFile.ts",
        startLine: 1,
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(mockView.webview.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        protocolVersion: PROTOCOL_VERSION,
        type: "navigation:result",
        payload: expect.objectContaining({ ok: false, status: "missing_file" }),
      })
    );

    for (const sub of context.subscriptions) {
      sub.dispose();
    }
    await deactivate();
  });
});
