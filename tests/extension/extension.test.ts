import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as vscode from "vscode";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION } from "../../src/contracts/messages.js";
import { activate, deactivate } from "../../src/extension.js";
import { HIVE_SIDEBAR_VIEW_ID } from "../../src/extension/hiveViewProvider.js";
import { createStableWorkspaceRootId } from "../../src/extension/vscodeSettings.js";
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
    expect(__mockState.registeredCommands.has("hive.investigate")).toBe(true);
    expect(__mockState.registeredCommands.has("hive.newConversation")).toBe(true);
    expect(__mockState.registeredCommands.has("hive.switchPersonality")).toBe(true);
    expect(__mockState.registeredCommands.has("hive.toggleVoiceCapture")).toBe(true);
    expect(__mockState.registeredCommands.has("hive.stopVoice")).toBe(true);
    expect(__mockState.registeredCommands.has("hive.resumeInvestigation")).toBe(true);
    expect(__mockState.registeredCommands.has("hive.clearMemoryHistory")).toBe(true);
    expect(__mockState.registeredCommands.has("hive.traceFeature")).toBe(true);
    expect(__mockState.registeredCommands.has("hive.analyzeImpact")).toBe(true);
    expect(vscode.workspace.createFileSystemWatcher).toHaveBeenCalledWith("**/*");

    // Resolve WebviewView
    const provider = __mockState.registeredViewProviders.get(HIVE_SIDEBAR_VIEW_ID);
    expect(provider).toBeDefined();

    const mockView = createMockWebviewView();
    provider?.resolveWebviewView(mockView, {}, {});

    expect(mockView.webview.options).toMatchObject({ enableScripts: true });
    expect(mockView.webview.html).toContain("Content-Security-Policy");
    expect(mockView.webview.html).toContain("media-src blob:");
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

    // Verify dynamic workspace folder changes immediately refresh Webview status snapshot
    const snapshotCountBeforeFolderChange = mockView.webview.postMessage.mock.calls.filter(
      (call) => (call[0] as { type?: string } | undefined)?.type === "state:snapshot"
    ).length;
    __mockState.emitWorkspaceFoldersChanged();
    await new Promise((resolve) => setTimeout(resolve, 10));
    const snapshotCountAfterFolderChange = mockView.webview.postMessage.mock.calls.filter(
      (call) => (call[0] as { type?: string } | undefined)?.type === "state:snapshot"
    ).length;
    expect(snapshotCountAfterFolderChange).toBeGreaterThan(snapshotCountBeforeFolderChange);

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

  it("disambiguates duplicate-named workspace folders cleanly via hive.navigateToSymbol QuickPick", async () => {
    const dirA = await fs.mkdtemp(path.join(os.tmpdir(), "hive-ext-dupA-"));
    const dirB = await fs.mkdtemp(path.join(os.tmpdir(), "hive-ext-dupB-"));
    tempStorageDirs.push(dirA, dirB);

    const subA = path.join(dirA, "src/shared");
    const subB = path.join(dirB, "src/shared");
    await fs.mkdir(subA, { recursive: true });
    await fs.mkdir(subB, { recursive: true });
    const fileA = path.join(subA, "entry.ts");
    const fileB = path.join(subB, "entry.ts");
    await fs.writeFile(fileA, "export function bootApp(): string { return 'A'; }\n", "utf8");
    await fs.writeFile(fileB, "// b\nexport function bootApp(): string { return 'B'; }\n", "utf8");

    (vscode.workspace as unknown as { workspaceFolders: readonly vscode.WorkspaceFolder[] }).workspaceFolders =
      [
        { name: "app", uri: new MockUri(dirA) },
        { name: "app", uri: new MockUri(dirB) },
      ] as unknown as readonly vscode.WorkspaceFolder[];

    const context = await createMockContext();
    activate(context);
    await vscode.commands.executeCommand("hive.scanWorkspace");

    const idB = createStableWorkspaceRootId(dirB);
    await vi.waitFor(
      () => {
        expect(
          __mockState.outputChannels[0]?.lines.some((line) =>
            line.includes("Persistent workspace indexing complete")
          )
        ).toBe(true);
      },
      { timeout: 5000, interval: 20 }
    );

    vi.mocked(vscode.window.showInputBox).mockResolvedValueOnce("bootApp");
    vi.mocked(vscode.window.showQuickPick).mockImplementationOnce(async (items) => {
      const arr = items as unknown as readonly {
        readonly description?: string;
        readonly index: number;
      }[];
      return (arr.find((item) => item.description?.includes(idB.slice(0, 6))) ?? arr[1]) as never;
    });

    await vscode.commands.executeCommand("hive.navigateToSymbol");

    expect(vscode.window.showQuickPick).toHaveBeenCalledTimes(1);
    const pickArgs = vi.mocked(vscode.window.showQuickPick).mock.calls[0]?.[0] as unknown as readonly {
      readonly description?: string;
    }[];
    expect(pickArgs).toHaveLength(2);
    expect(pickArgs[0]?.description).not.toBe(pickArgs[1]?.description);

    const openedUri = vi.mocked(vscode.workspace.openTextDocument).mock.calls.at(-1)?.[0] as
      | MockUri
      | undefined;
    expect(path.normalize(openedUri?.fsPath ?? "")).toBe(path.normalize(fileB));

    // Verify hive.searchCode QuickPick also preserves rootId and opens the chosen duplicate-named root
    vi.mocked(vscode.window.showInputBox).mockResolvedValueOnce("bootApp");
    vi.mocked(vscode.window.showQuickPick).mockImplementationOnce(async (items) => {
      const arr = items as unknown as readonly {
        readonly description?: string;
        readonly index: number;
      }[];
      return (arr.find((item) => item.description?.includes(idB.slice(0, 6))) ?? arr[1]) as never;
    });

    await vscode.commands.executeCommand("hive.searchCode");
    const searchPickedUri = vi.mocked(vscode.workspace.openTextDocument).mock.calls.at(-1)?.[0] as
      | MockUri
      | undefined;
    expect(path.normalize(searchPickedUri?.fsPath ?? "")).toBe(path.normalize(fileB));

    for (const sub of context.subscriptions) {
      sub.dispose();
    }
    await deactivate();
  });
});
