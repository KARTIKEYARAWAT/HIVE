import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SCANNER_SETTINGS } from "../../src/config/settings.js";
import {
  PROTOCOL_VERSION,
  type ExtensionToWebviewMessage,
} from "../../src/contracts/messages.js";
import { HiveService } from "../../src/core/hiveService.js";
import { MessageRouter, type MessageTransport } from "../../src/core/messageRouter.js";
import { createLogger } from "../../src/logging/logger.js";

function createTestSetup() {
  const logs: string[] = [];
  const logger = createLogger("hive-test", {
    write(line) {
      logs.push(line);
    },
  }, "debug");

  const hiveService = new HiveService({
    extensionVersion: "0.1.0",
    workspaceProvider: {
      getWorkspaceName: () => "HIVE",
      getWorkspaceFolders: () => [{ name: "HIVE", uri: "/repo/HIVE" }],
    },
    settings: { logLevel: "debug", autoRefreshOnFocus: true, scanner: DEFAULT_SCANNER_SETTINGS },
    logger,
  });

  const executeBridgeCommand = vi.fn(async () => undefined);
  const openReference = vi.fn(async (ref) => ({
    ok: true,
    status: "navigated" as const,
    relativePath: ref.relativePath,
    startLine: ref.startLine,
    endLine: ref.endLine ?? ref.startLine,
    startColumn: ref.startColumn ?? 1,
    endColumn: ref.endColumn ?? 1,
    symbolName: ref.symbolName ?? null,
    message: `Opened ${ref.relativePath}:L${ref.startLine}`,
  }));
  const router = new MessageRouter({
    hiveService,
    commandExecutor: { executeBridgeCommand },
    navigationActions: { openReference },
    logger,
  });

  const posted: ExtensionToWebviewMessage[] = [];
  const transport: MessageTransport = {
    async postMessage(message) {
      posted.push(message);
      return true;
    },
  };

  return { router, transport, posted, logs, executeBridgeCommand, openReference };
}

describe("MessageRouter", () => {
  it("responds to webview:ready with state:snapshot and diagnostic event", async () => {
    const { router, transport, posted } = createTestSetup();

    await router.handleRawMessage(
      { protocolVersion: PROTOCOL_VERSION, type: "webview:ready" },
      transport
    );

    expect(posted).toHaveLength(2);
    expect(posted[0]?.type).toBe("state:snapshot");
    expect(posted[1]?.type).toBe("diagnostics:event");
  });

  it("handles diagnostics:ping and command:execute", async () => {
    const { router, transport, posted, executeBridgeCommand } = createTestSetup();

    await router.handleRawMessage(
      {
        protocolVersion: PROTOCOL_VERSION,
        type: "diagnostics:ping",
        payload: { nonce: "n-1" },
      },
      transport
    );

    expect(posted[0]).toMatchObject({
      protocolVersion: PROTOCOL_VERSION,
      type: "diagnostics:pong",
      payload: { nonce: "n-1" },
    });

    await router.handleRawMessage(
      {
        protocolVersion: PROTOCOL_VERSION,
        type: "command:execute",
        payload: { command: "hive.showLogs" },
      },
      transport
    );

    expect(executeBridgeCommand).toHaveBeenCalledWith("hive.showLogs");
  });

  it("rejects invalid messages and returns error:protocol without throwing", async () => {
    const { router, transport, posted, logs } = createTestSetup();

    await router.handleRawMessage({ invalid: true }, transport);

    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({
      protocolVersion: PROTOCOL_VERSION,
      type: "error:protocol",
      payload: { code: "INVALID_MESSAGE" },
    });
    expect(logs.some((line) => line.includes("Rejected invalid Webview message"))).toBe(true);
  });

  it("catches handler exceptions and sends HANDLER_ERROR", async () => {
    const { router, transport, posted, executeBridgeCommand } = createTestSetup();
    executeBridgeCommand.mockRejectedValueOnce(new Error("Host unavailable"));

    await router.handleRawMessage(
      {
        protocolVersion: PROTOCOL_VERSION,
        type: "command:execute",
        payload: { command: "hive.openSettings" },
      },
      transport
    );

    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({
      protocolVersion: PROTOCOL_VERSION,
      type: "error:protocol",
      payload: { code: "HANDLER_ERROR", message: "Host unavailable" },
    });
  });

  it("forwards valid navigation:open requests and emits navigation:result", async () => {
    const { router, transport, posted, openReference } = createTestSetup();

    await router.handleRawMessage(
      {
        protocolVersion: PROTOCOL_VERSION,
        type: "navigation:open",
        payload: {
          rootId: "ws-hive-1",
          rootName: "HIVE",
          relativePath: "src/core/hiveService.ts",
          startLine: 15,
          endLine: 20,
          symbolName: "HiveService",
        },
      },
      transport
    );

    expect(openReference).toHaveBeenCalledWith(
      expect.objectContaining({
        rootId: "ws-hive-1",
        rootName: "HIVE",
        relativePath: "src/core/hiveService.ts",
        startLine: 15,
      })
    );
    expect(posted[0]).toMatchObject({
      protocolVersion: PROTOCOL_VERSION,
      type: "navigation:result",
      payload: { ok: true, status: "navigated" },
    });
  });

  it("routes conversation:* messages and cancellation safely", async () => {
    const logs: string[] = [];
    const logger = createLogger("hive-test", { write: (l) => logs.push(l) }, "debug");
    const hiveService = new HiveService({
      extensionVersion: "0.1.0",
      workspaceProvider: {
        getWorkspaceName: () => "HIVE",
        getWorkspaceFolders: () => [{ name: "HIVE", uri: "/repo/HIVE" }],
      },
      settings: { logLevel: "debug", autoRefreshOnFocus: true, scanner: DEFAULT_SCANNER_SETTINGS },
      logger,
    });

    const bundle = {
      session: {
        sessionId: "sess-1",
        title: "Test Session",
        createdAt: "2026-12-15T00:00:00.000Z",
        updatedAt: "2026-12-15T00:00:00.000Z",
        workspaceName: "HIVE",
        activeEditorContext: null,
        pinnedFiles: [],
        personality: { mode: "roast" as const, humourLevel: "low" as const },
        lastInvestigationSummary: null,
        lastInvestigationStatus: null,
        isRunning: false,
        statusMessage: null,
        humourSuppressedReason: null,
        messages: [],
      },
      sessions: [],
    };
    const send = vi.fn(async (_opts, onUpdate) => {
      onUpdate({ ...bundle, session: { ...bundle.session, isRunning: true } });
      return bundle;
    });
    const cancel = vi.fn(() => true);
    const router = new MessageRouter({
      hiveService,
      commandExecutor: { executeBridgeCommand: async () => undefined },
      conversationActions: {
        getSnapshot: async () => bundle,
        send,
        cancel,
        newSession: async () => bundle,
        switchSession: async () => bundle,
        setPersonality: async () => bundle,
      },
      logger,
    });

    const posted: ExtensionToWebviewMessage[] = [];
    const transport: MessageTransport = {
      async postMessage(message) {
        posted.push(message);
        return true;
      },
    };

    await router.handleRawMessage(
      { protocolVersion: PROTOCOL_VERSION, type: "webview:ready" },
      transport
    );
    expect(posted.map((m) => m.type)).toEqual(["state:snapshot", "conversation:state", "diagnostics:event"]);

    posted.length = 0;
    await router.handleRawMessage(
      {
        protocolVersion: PROTOCOL_VERSION,
        type: "conversation:send",
        payload: { query: "Follow up on this", mode: "explain", modality: "voice" },
      },
      transport
    );
    expect(send).toHaveBeenCalledWith(
      { query: "Follow up on this", mode: "explain", modality: "voice" },
      expect.any(Function)
    );
    expect(posted.filter((m) => m.type === "conversation:state")).toHaveLength(2);

    await router.handleRawMessage(
      { protocolVersion: PROTOCOL_VERSION, type: "conversation:cancel", payload: { sessionId: "sess-1" } },
      transport
    );
    expect(cancel).toHaveBeenCalledWith("sess-1");
  });
});
