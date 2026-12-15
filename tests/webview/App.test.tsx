// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SCANNER_SETTINGS } from "../../src/config/settings.js";
import { PROTOCOL_VERSION } from "../../src/contracts/messages.js";
import { App } from "../../src/webview/App.js";
import { resetVsCodeApiCacheForTests } from "../../src/webview/vscodeApi.js";

describe("HIVE Webview App", () => {
  const postMessageSpy = vi.fn();

  beforeEach(() => {
    resetVsCodeApiCacheForTests();
    postMessageSpy.mockReset();
    (globalThis as Record<string, unknown>)["acquireVsCodeApi"] = () => ({
      postMessage: postMessageSpy,
      getState: () => undefined,
      setState: () => undefined,
    });
  });

  afterEach(() => {
    cleanup();
    delete (globalThis as Record<string, unknown>)["acquireVsCodeApi"];
  });

  it("sends webview:ready on mount, renders host snapshot, and handles invalid messages safely", () => {
    render(<App />);

    expect(postMessageSpy).toHaveBeenCalledWith({
      protocolVersion: PROTOCOL_VERSION,
      type: "webview:ready",
    });
    expect(screen.getByText("Connecting")).toBeTruthy();

    // Ignore malformed incoming message without crashing
    act(() => {
      window.dispatchEvent(new MessageEvent("message", { data: { malformed: true } }));
    });
    expect(screen.getByText("Connecting")).toBeTruthy();

    // Deliver valid host snapshot
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            protocolVersion: PROTOCOL_VERSION,
            type: "state:snapshot",
            payload: {
              status: {
                workspaceName: "HIVE-Workspace",
                folderCount: 1,
                folders: [{ name: "HIVE", uri: "/workspace/HIVE" }],
                extensionVersion: "0.1.0",
                phase: "Phase 01 — Workspace Scanner",
                updatedAt: "2026-12-09T00:00:00.000Z",
                scanSummary: {
                  state: "ready",
                  filesDiscovered: 5,
                  filesProcessed: 3,
                  filesExcluded: 2,
                  sensitiveExcluded: 1,
                  oversizedExcluded: 0,
                  errorCount: 0,
                  durationMs: 12,
                  languageCounts: {
                    typescript: 2,
                    tsx: 1,
                    javascript: 0,
                    jsx: 0,
                    python: 0,
                    java: 0,
                  },
                  lastScanAt: "2026-12-09T00:00:00.000Z",
                  sampleFiles: [
                    {
                      relativePath: "src/index.ts",
                      rootName: "HIVE",
                      language: "typescript",
                      sizeBytes: 120,
                    },
                  ],
                },
              },
              settings: {
                logLevel: "info",
                autoRefreshOnFocus: true,
                scanner: DEFAULT_SCANNER_SETTINGS,
              },
              capabilities: [
                {
                  id: "foundation",
                  name: "Extension Host & Typed Bridge",
                  phase: "Phase 00",
                  status: "active",
                  description: "Typed bridge active.",
                },
              ],
            },
          },
        })
      );
    });

    expect(screen.getByText("Connected")).toBeTruthy();
    expect(screen.getByText("HIVE-Workspace")).toBeTruthy();
    expect(screen.getByText("src/index.ts")).toBeTruthy();
    expect(screen.getByText("Extension Host & Typed Bridge")).toBeTruthy();

    // Trigger Scan Workspace, Refresh, and Ping Host buttons
    fireEvent.click(screen.getByRole("button", { name: "Scan Workspace" }));
    expect(postMessageSpy).toHaveBeenCalledWith({
      protocolVersion: PROTOCOL_VERSION,
      type: "workspace:scan",
    });

    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(postMessageSpy).toHaveBeenCalledWith({
      protocolVersion: PROTOCOL_VERSION,
      type: "workspace:refresh",
    });

    fireEvent.click(screen.getByRole("button", { name: "Ping Host" }));
    expect(postMessageSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        protocolVersion: PROTOCOL_VERSION,
        type: "diagnostics:ping",
      })
    );

    // Trigger code retrieval search and display retrieved evidence
    fireEvent.change(screen.getByLabelText("Code retrieval query"), {
      target: { value: "HiveService" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(postMessageSpy).toHaveBeenCalledWith({
      protocolVersion: PROTOCOL_VERSION,
      type: "retrieval:search",
      payload: { query: "HiveService" },
    });

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            protocolVersion: PROTOCOL_VERSION,
            type: "retrieval:result",
            payload: {
              query: "HiveService",
              intent: "symbol",
              insufficientEvidence: false,
              insufficiencyReason: null,
              totalTokens: 25,
              durationMs: 4,
              evidence: [
                {
                  rootName: "HIVE",
                  relativePath: "src/core/hiveService.ts",
                  startLine: 10,
                  endLine: 12,
                  startColumn: 1,
                  endColumn: 26,
                  symbolName: "HiveService",
                  symbolKind: "class",
                  method: "symbol_index+fts5",
                  score: 1.25,
                  rankingExplanation: 'Exact symbol match "HiveService"',
                  snippet: "export class HiveService {}",
                },
              ],
            },
          },
        })
      );
    });
    expect(screen.getByText(/src\/core\/hiveService\.ts:L10-L12/)).toBeTruthy();
    expect(screen.getByText('Exact symbol match "HiveService"')).toBeTruthy();
    expect(screen.getByText("export class HiveService {}")).toBeTruthy();

    // Clicking the retrieved result dispatches navigation:open to the extension host
    fireEvent.click(screen.getByRole("button", { name: /HiveService/ }));
    expect(postMessageSpy).toHaveBeenCalledWith({
      protocolVersion: PROTOCOL_VERSION,
      type: "navigation:open",
      payload: {
        rootName: "HIVE",
        relativePath: "src/core/hiveService.ts",
        startLine: 10,
        endLine: 12,
        startColumn: 1,
        endColumn: 26,
        symbolName: "HiveService",
        symbolKind: "class",
      },
    });

    // Handle protocol error banner
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            protocolVersion: PROTOCOL_VERSION,
            type: "error:protocol",
            payload: {
              code: "INVALID_MESSAGE",
              message: "Unsupported protocolVersion.",
            },
          },
        })
      );
    });

    expect(screen.getByText("Bridge Error")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("INVALID_MESSAGE");
  });

  it("handles searching state, insufficient-evidence warning, and repeated searches cleanly", () => {
    render(<App />);

    const input = screen.getByLabelText("Code retrieval query") as HTMLInputElement;
    expect((screen.getByRole("button", { name: "Search" }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(input, { target: { value: "MissingThing" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(screen.getByRole("button", { name: "Searching..." })).toBeTruthy();

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            protocolVersion: PROTOCOL_VERSION,
            type: "retrieval:result",
            payload: {
              query: "MissingThing",
              intent: "symbol",
              insufficientEvidence: true,
              insufficiencyReason: 'No matching symbols, files, or text evidence found for "MissingThing".',
              totalTokens: 0,
              durationMs: 2,
              evidence: [],
            },
          },
        })
      );
    });

    expect(screen.getByRole("button", { name: "Search" })).toBeTruthy();
    expect(screen.getByText(/No matching symbols, files, or text evidence found/)).toBeTruthy();

    // Repeated search clears insufficient-evidence state upon receiving valid evidence
    fireEvent.change(input, { target: { value: "verifySignature" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            protocolVersion: PROTOCOL_VERSION,
            type: "retrieval:result",
            payload: {
              query: "verifySignature",
              intent: "symbol",
              insufficientEvidence: false,
              insufficiencyReason: null,
              totalTokens: 18,
              durationMs: 3,
              evidence: [
                {
                  relativePath: "src/auth.ts",
                  startLine: 1,
                  endLine: 4,
                  symbolName: "verifySignature",
                  method: "symbol_index",
                  score: 1.15,
                  rankingExplanation: "Exact match",
                  snippet: "export function verifySignature() {}",
                },
              ],
            },
          },
        })
      );
    });

    expect(screen.queryByText(/No matching symbols, files, or text evidence found/)).toBeNull();
    expect(screen.getByText(/src\/auth\.ts:L1-L4/)).toBeTruthy();

    // Ambiguous symbol navigation response displays clickable candidate chooser buttons
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            protocolVersion: PROTOCOL_VERSION,
            type: "navigation:result",
            payload: {
              ok: false,
              status: "ambiguous",
              relativePath: "src/shared/processor.ts",
              startLine: 1,
              endLine: 1,
              startColumn: 1,
              endColumn: 1,
              symbolName: "processTask",
              message: "Ambiguous multi-root file found.",
              candidates: [
                { rootName: "Core", relativePath: "src/shared/processor.ts", startLine: 1 },
                { rootName: "Billing", relativePath: "src/shared/processor.ts", startLine: 1 },
              ],
            },
          },
        })
      );
    });
    fireEvent.click(screen.getByRole("button", { name: /\[Billing\] src\/shared\/processor\.ts:L1/ }));
    expect(postMessageSpy).toHaveBeenCalledWith({
      protocolVersion: PROTOCOL_VERSION,
      type: "navigation:open",
      payload: {
        rootName: "Billing",
        relativePath: "src/shared/processor.ts",
        startLine: 1,
      },
    });

    // Protocol error during an active search must unfreeze the Search button and display error alert
    fireEvent.change(input, { target: { value: "brokenQuery" } });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(screen.getByRole("button", { name: "Searching..." })).toBeTruthy();

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            protocolVersion: PROTOCOL_VERSION,
            type: "error:protocol",
            payload: {
              code: "HANDLER_ERROR",
              message: "Simulated search failure.",
            },
          },
        })
      );
    });

    expect((screen.getByRole("button", { name: "Search" }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByRole("alert").textContent).toContain("Simulated search failure.");
  });

  it("propagates rootId and disambiguates duplicate-named workspace roots in SearchCard", () => {
    render(<App />);

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            protocolVersion: PROTOCOL_VERSION,
            type: "retrieval:result",
            payload: {
              query: "initialize",
              intent: "symbol",
              insufficientEvidence: false,
              insufficiencyReason: null,
              totalTokens: 32,
              durationMs: 3,
              evidence: [
                {
                  rootId: "root-fe-1111",
                  rootName: "app",
                  relativePath: "src/index.ts",
                  startLine: 1,
                  endLine: 3,
                  symbolName: "initialize",
                  symbolKind: "function",
                  method: "symbol_index",
                  score: 1.2,
                  rankingExplanation: "Frontend init",
                  snippet: "export function initialize() { return 'fe'; }",
                },
                {
                  rootId: "root-be-2222",
                  rootName: "app",
                  relativePath: "src/index.ts",
                  startLine: 1,
                  endLine: 3,
                  symbolName: "initialize",
                  symbolKind: "function",
                  method: "symbol_index",
                  score: 1.1,
                  rankingExplanation: "Backend init",
                  snippet: "export function initialize() { return 'be'; }",
                },
              ],
            },
          },
        })
      );
    });

    // Ambiguity banner triggers across duplicate rootName + identical relativePath via rootId
    expect(screen.getByText(/Multiple matches found for/)).toBeTruthy();
    expect(screen.getByText("[app · root-f]")).toBeTruthy();
    expect(screen.getByText("[app · root-b]")).toBeTruthy();

    fireEvent.click(screen.getByText("Backend init"));
    expect(postMessageSpy).toHaveBeenCalledWith({
      protocolVersion: PROTOCOL_VERSION,
      type: "navigation:open",
      payload: expect.objectContaining({
        rootId: "root-be-2222",
        rootName: "app",
        relativePath: "src/index.ts",
        startLine: 1,
      }),
    });
  });

  it("renders AgentCard, dispatches agent:investigate/agent:cancel, and navigates cited evidence", () => {
    render(<App />);

    const input = screen.getByLabelText("Investigation query");
    fireEvent.change(input, { target: { value: "Trace CheckoutButton to OrderRepository" } });
    fireEvent.click(screen.getByRole("button", { name: "Run" }));

    expect(postMessageSpy).toHaveBeenCalledWith({
      protocolVersion: PROTOCOL_VERSION,
      type: "agent:investigate",
      payload: { query: "Trace CheckoutButton to OrderRepository", mode: "investigate" },
    });

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            protocolVersion: PROTOCOL_VERSION,
            type: "agent:state",
            payload: {
              runId: "inv_test_1",
              query: "Trace CheckoutButton to OrderRepository",
              mode: "investigate",
              runtime: "adk",
              status: "running",
              workflowName: "flagship_layer_trace",
              modelText: "Tracing layers...",
              insufficientEvidence: false,
              errorMessage: null,
              steps: [
                {
                  id: "tc_1",
                  kind: "tool",
                  name: "searchWorkspace",
                  status: "completed",
                  summary: "2 matches",
                  durationMs: 14,
                },
              ],
              evidence: [
                {
                  rootId: "root-commerce",
                  rootName: "commerce-app",
                  relativePath: "frontend/CheckoutButton.tsx",
                  startLine: 2,
                  endLine: 6,
                  symbolName: "CheckoutButton",
                  method: "ripgrep",
                  score: 1,
                  rankingExplanation: "Exact match",
                  snippet: "export function CheckoutButton() {}",
                },
              ],
              durationMs: 25,
            },
          },
        })
      );
    });

    expect(screen.getByText(/searchWorkspace: 2 matches/)).toBeTruthy();
    expect(screen.getByText("Tracing layers...")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(postMessageSpy).toHaveBeenCalledWith({
      protocolVersion: PROTOCOL_VERSION,
      type: "agent:cancel",
      payload: { runId: "inv_test_1" },
    });

    fireEvent.click(screen.getByRole("button", { name: "frontend/CheckoutButton.tsx:L2" }));
    expect(postMessageSpy).toHaveBeenCalledWith({
      protocolVersion: PROTOCOL_VERSION,
      type: "navigation:open",
      payload: expect.objectContaining({
        rootId: "root-commerce",
        relativePath: "frontend/CheckoutButton.tsx",
        startLine: 2,
      }),
    });
  });

  it("ignores delayed messages from superseded runs and recovers AgentCard from running on error:protocol", () => {
    render(<App />);

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            protocolVersion: PROTOCOL_VERSION,
            type: "agent:state",
            payload: {
              runId: "inv_run_1",
              query: "first",
              mode: "investigate",
              runtime: "adk",
              status: "running",
              workflowName: "flagship_layer_trace",
              modelText: "first text",
              insufficientEvidence: false,
              errorMessage: null,
              steps: [],
              evidence: [],
              durationMs: 10,
            },
          },
        })
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            protocolVersion: PROTOCOL_VERSION,
            type: "agent:state",
            payload: {
              runId: "inv_run_2",
              query: "second",
              mode: "investigate",
              runtime: "adk",
              status: "running",
              workflowName: "flagship_layer_trace",
              modelText: "second text",
              insufficientEvidence: false,
              errorMessage: null,
              steps: [],
              evidence: [],
              durationMs: 5,
            },
          },
        })
      );
      // Stale cancellation arriving late from inv_run_1 must be ignored
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            protocolVersion: PROTOCOL_VERSION,
            type: "agent:state",
            payload: {
              runId: "inv_run_1",
              query: "first",
              mode: "investigate",
              runtime: "adk",
              status: "cancelled",
              workflowName: "flagship_layer_trace",
              modelText: "stale cancelled",
              insufficientEvidence: false,
              errorMessage: "cancelled",
              steps: [],
              evidence: [],
              durationMs: 25,
            },
          },
        })
      );
    });

    expect(screen.getByText("second text")).toBeTruthy();
    expect(screen.queryByText("stale cancelled")).toBeNull();

    // Protocol error recovers running AgentCard out of running state cleanly
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            protocolVersion: PROTOCOL_VERSION,
            type: "error:protocol",
            payload: { code: "HANDLER_ERROR", message: "Unexpected crash" },
          },
        })
      );
    });

    expect(screen.getByRole("button", { name: "Run" })).toBeTruthy();
    expect(screen.getAllByText("HANDLER_ERROR: Unexpected crash").length).toBeGreaterThanOrEqual(2);
  });

  it("renders ConversationCard, switches personality modes, sends follow-ups, cancels, and cites evidence", () => {
    render(<App />);
    postMessageSpy.mockClear();

    const makeSession = (overrides: Record<string, unknown> = {}) => ({
      sessionId: "sess-ui-1",
      title: "Checkout Trace",
      createdAt: "2026-12-15T00:00:00.000Z",
      updatedAt: "2026-12-15T00:00:01.000Z",
      workspaceName: "HIVE",
      activeEditorContext: {
        rootId: "root-1",
        rootName: "HIVE",
        relativePath: "src/checkout.tsx",
        cursorLine: 42,
        currentSymbol: {
          name: "handleCheckout",
          kind: "function",
          startLine: 35,
          endLine: 55,
        },
        selectedCode: {
          startLine: 40,
          endLine: 45,
          text: "submitOrder(cart)",
        },
      },
      pinnedFiles: [],
      personality: { mode: "senior_developer", humourLevel: "low" },
      lastInvestigationSummary: null,
      lastInvestigationStatus: null,
      isRunning: false,
      statusMessage: null,
      humourSuppressedReason: null,
      messages: [
        {
          id: "msg-1",
          sessionId: "sess-ui-1",
          role: "user",
          modality: "text",
          content: "How does checkout submit?",
          timestamp: "2026-12-15T00:00:00.000Z",
          personalityMode: "senior_developer",
          mode: "explain",
          evidence: [],
          status: "completed",
          errorMessage: null,
        },
        {
          id: "msg-2",
          sessionId: "sess-ui-1",
          role: "assistant",
          modality: "text",
          content: "handleCheckout dispatches POST /api/checkout from src/checkout.tsx.",
          timestamp: "2026-12-15T00:00:01.000Z",
          personalityMode: "senior_developer",
          mode: "explain",
          evidence: [
            {
              rootId: "root-1",
              rootName: "HIVE",
              relativePath: "src/checkout.tsx",
              filePath: "/repo/src/checkout.tsx",
              startLine: 35,
              endLine: 55,
              symbolName: "handleCheckout",
              symbolKind: "function",
              method: "symbol_index",
              matchedMethods: ["symbol_index"],
              score: 0.95,
              rankingExplanation: "Exact symbol",
              snippet: "function handleCheckout() {}",
              estimatedTokens: 10,
              truncated: false,
            },
          ],
          status: "completed",
          errorMessage: null,
        },
      ],
      ...overrides,
    });

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            protocolVersion: PROTOCOL_VERSION,
            type: "conversation:state",
            payload: {
              session: makeSession(),
              sessions: [
                {
                  sessionId: "sess-ui-1",
                  title: "Checkout Trace",
                  updatedAt: "2026-12-15T00:00:01.000Z",
                  messageCount: 2,
                  personalityMode: "senior_developer",
                },
              ],
            },
          },
        })
      );
    });

    expect(screen.getByText("src/checkout.tsx:L42")).toBeTruthy();
    expect(screen.getByText("handleCheckout")).toBeTruthy();
    expect(screen.getByText(/handleCheckout dispatches POST/)).toBeTruthy();

    // Switch personality mode to teaching
    fireEvent.change(screen.getByLabelText("Personality mode"), {
      target: { value: "teaching" },
    });
    expect(postMessageSpy).toHaveBeenCalledWith({
      protocolVersion: PROTOCOL_VERSION,
      type: "conversation:setPersonality",
      payload: { mode: "teaching", sessionId: "sess-ui-1" },
    });

    // Click citation to open source location
    fireEvent.click(screen.getByText("src/checkout.tsx:L35"));
    expect(postMessageSpy).toHaveBeenCalledWith({
      protocolVersion: PROTOCOL_VERSION,
      type: "navigation:open",
      payload: {
        rootId: "root-1",
        rootName: "HIVE",
        relativePath: "src/checkout.tsx",
        startLine: 35,
        endLine: 55,
        symbolName: "handleCheckout",
      },
    });

    // Send a follow-up question
    fireEvent.change(screen.getByLabelText("Conversation message"), {
      target: { value: "Why does it retry there?" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(postMessageSpy).toHaveBeenCalledWith({
      protocolVersion: PROTOCOL_VERSION,
      type: "conversation:send",
      payload: {
        query: "Why does it retry there?",
        mode: "explain",
        sessionId: "sess-ui-1",
        modality: "text",
      },
    });

    // Running turn enables Cancel button & shows suppression reason when serious
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            protocolVersion: PROTOCOL_VERSION,
            type: "conversation:state",
            payload: {
              session: makeSession({
                isRunning: true,
                humourSuppressedReason: "critical debugging / error triage",
              }),
              sessions: [],
            },
          },
        })
      );
    });
    expect(screen.getByLabelText("Humour suppression status").textContent).toContain(
      "critical debugging / error triage"
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(postMessageSpy).toHaveBeenCalledWith({
      protocolVersion: PROTOCOL_VERSION,
      type: "conversation:cancel",
      payload: { sessionId: "sess-ui-1" },
    });
  });
});
