import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InvestigationCoordinator } from "../../src/agent/investigationCoordinator.js";
import type { ModelProviderAdapter, ModelStreamChunk } from "../../src/agent/types.js";
import { DEFAULT_LLM_SETTINGS, DEFAULT_SCANNER_SETTINGS } from "../../src/config/settings.js";
import { ConversationManager } from "../../src/conversation/conversationManager.js";
import type {
  ActiveEditorContextSummary,
  AgentInvestigationState,
} from "../../src/contracts/messages.js";
import { createLogger } from "../../src/logging/logger.js";
import { HybridRetriever } from "../../src/retrieval/hybridRetriever.js";
import { SqliteConversationStore } from "../../src/storage/conversationStore.js";
import { openManagedSqliteDatabase } from "../../src/storage/sqliteDatabase.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) => fs.rm(dir, { recursive: true, force: true }))
  );
});

async function setupConversationHarness(options?: {
  readonly handler?: (
    userPrompt: string,
    systemInstruction: string,
    callIndex: number,
    signal?: AbortSignal
  ) => Promise<string>;
}) {
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "hive-conv-test-"));
  tempDirs.push(baseDir);

  const wsRoot = path.join(baseDir, "workspace");
  await fs.mkdir(path.join(wsRoot, "src"), { recursive: true });
  await fs.writeFile(
    path.join(wsRoot, "src", "checkoutService.ts"),
    [
      "export function validateOrder(cartId: string): boolean {",
      "  return cartId.trim().length > 0;",
      "}",
      "export async function submitOrder(cartId: string): Promise<string> {",
      "  if (!validateOrder(cartId)) throw new Error('Invalid cart');",
      "  return `order:${cartId}`;",
      "}",
    ].join("\n"),
    "utf8"
  );

  const dbPath = path.join(baseDir, "hive-conv.sqlite");
  const logger = createLogger("conv-test", { write: () => undefined }, "warn");
  const connection = openManagedSqliteDatabase({ dbPath, logger });
  const store = new SqliteConversationStore(connection);

  const retriever = new HybridRetriever({
    getRoots: () => [{ id: "root-conv-1", name: "commerce", rootPath: wsRoot }],
    getScannerSettings: () => DEFAULT_SCANNER_SETTINGS,
    getRepository: () => undefined,
    logger,
  });

  const recordedCalls: Array<{
    readonly callIndex: number;
    readonly userPrompt: string;
    readonly systemInstruction: string;
  }> = [];

  const mockProvider: ModelProviderAdapter = {
    providerKind: "mock",
    modelName: "qwen2.5-coder:3b",
    async *generate(request): AsyncIterable<ModelStreamChunk> {
      const idx = recordedCalls.length + 1;
      const lastUser = request.messages[request.messages.length - 1]?.content ?? "";
      const sys = request.messages.find((m) => m.role === "system")?.content ?? "";
      recordedCalls.push({ callIndex: idx, userPrompt: lastUser, systemInstruction: sys });

      const text = options?.handler
        ? await options.handler(lastUser, sys, idx, request.signal)
        : `Explaining submitOrder in src/checkoutService.ts cleanly (call #${idx}).`;

      yield { type: "text_delta", text };
      yield {
        type: "done",
        text,
        toolCalls: [],
        promptTokens: 32,
        completionTokens: 24,
      };
    },
  };

  const coordinator = new InvestigationCoordinator({
    retriever,
    getRoots: () => [{ id: "root-conv-1", name: "commerce", rootPath: wsRoot }],
    getScannerSettings: () => DEFAULT_SCANNER_SETTINGS,
    getLlmSettings: () => ({ ...DEFAULT_LLM_SETTINGS, runtime: "direct" }),
    getRepository: () => undefined,
    modelProviderOverride: mockProvider,
    logger,
  });

  const activeContext: ActiveEditorContextSummary = {
    rootId: "root-conv-1",
    rootName: "commerce",
    relativePath: "src/checkoutService.ts",
    cursorLine: 5,
    currentSymbol: {
      name: "submitOrder",
      kind: "function",
      startLine: 4,
      endLine: 7,
    },
    selectedCode: {
      startLine: 5,
      endLine: 5,
      text: "if (!validateOrder(cartId)) throw new Error('Invalid cart');",
    },
  };

  const manager = new ConversationManager({
    coordinator,
    store,
    getWorkspaceInfo: () => ({ workspaceId: "root-conv-1", workspaceName: "commerce" }),
    getDefaultPersonality: () => ({ mode: "senior_developer", humourLevel: "low" }),
    getActiveEditorContext: async () => activeContext,
    logger,
  });

  return {
    baseDir,
    wsRoot,
    dbPath,
    connection,
    store,
    retriever,
    coordinator,
    manager,
    recordedCalls,
  };
}

describe("ConversationManager & Unified SQLite Persistence (Phase 07)", () => {
  it("preserves workspace, active editor, selection, symbol, and follow-up history across personality switches in a single model call", async () => {
    const h = await setupConversationHarness({
      handler: async (_user, _sys, idx) =>
        idx === 1
          ? "submitOrder first calls validateOrder(cartId) in src/checkoutService.ts line 5."
          : "Line 5 raises Error('Invalid cart') whenever cartId is blank after trim().",
    });
    try {
      const turn1 = await h.manager.sendMessage({
        query: "How does submitOrder check the cart?",
        mode: "explain",
        modality: "text",
      });

      // Single-pass rule: exactly 1 model call for explanation + personality
      expect(h.recordedCalls).toHaveLength(1);
      expect(h.recordedCalls[0]?.userPrompt).toContain("src/checkoutService.ts");
      expect(h.recordedCalls[0]?.userPrompt).toContain("submitOrder");
      expect(h.recordedCalls[0]?.userPrompt).toContain("validateOrder(cartId)");
      expect(turn1.session.messages).toHaveLength(2);
      expect(turn1.session.pinnedFiles.some((f) => f.relativePath === "src/checkoutService.ts")).toBe(
        true
      );

      // Switch personality mode mid-conversation
      const switched = await h.manager.setPersonality({
        sessionId: turn1.session.sessionId,
        mode: "roast",
        humourLevel: "high",
      });
      expect(switched.session.personality).toEqual({ mode: "roast", humourLevel: "high" });
      expect(switched.session.messages).toHaveLength(2);

      // Ask a deictic follow-up referencing "it"/"there" without repeating submitOrder explicitly
      const turn2 = await h.manager.sendMessage({
        query: "Why does it throw there?",
        mode: "explain",
        sessionId: turn1.session.sessionId,
        modality: "voice",
      });

      expect(h.recordedCalls).toHaveLength(2);
      expect(h.recordedCalls[1]?.systemInstruction).toContain("Persona — Roast");
      expect(h.recordedCalls[1]?.userPrompt).toContain("How does submitOrder check the cart?");
      expect(turn2.session.messages).toHaveLength(4);
      expect(turn2.session.messages[2]?.modality).toBe("voice");
      expect(turn2.session.messages[3]?.personalityMode).toBe("roast");
    } finally {
      h.manager.dispose();
      h.coordinator.dispose();
      h.connection.close();
    }
  });

  it("caps repetitive humour regeneration at 1 attempt and suppresses humour on security queries", async () => {
    const h = await setupConversationHarness({
      handler: async (_user, _sys, idx) => {
        if (idx === 1) {
          return "Well look at this spaghetti parser pretending validateOrder is a fortress in src/checkoutService.ts.";
        }
        return "Well look at this spaghetti parser still pretending validateOrder is a fortress in src/checkoutService.ts.";
      },
    });

    try {
      const first = await h.manager.sendMessage({
        query: "Explain validateOrder",
        mode: "explain",
      });
      expect(h.recordedCalls).toHaveLength(1);

      const second = await h.manager.sendMessage({
        query: "Explain submitOrder cleanly",
        mode: "explain",
        sessionId: first.session.sessionId,
      });
      // Initial call + at most 1 regeneration attempt = +2 calls (total 3)
      expect(h.recordedCalls).toHaveLength(3);
      expect(h.recordedCalls[2]?.systemInstruction).toContain("Anti-repetition constraint");

      // Serious security query suppresses humour in initial call (no regeneration)
      const third = await h.manager.sendMessage({
        query: "Could an auth bypass or SQL injection vulnerability bypass submitOrder?",
        mode: "explain",
        sessionId: second.session.sessionId,
      });
      expect(h.recordedCalls).toHaveLength(4);
      expect(h.recordedCalls[3]?.systemInstruction).toContain("Humour suppressed");
      expect(third.session.humourSuppressedReason).toBe("Security-sensitive investigation.");
    } finally {
      h.manager.dispose();
      h.coordinator.dispose();
      h.connection.close();
    }
  });

  it("persists unified text+voice sessions in SQLite across restart and recovers cleanly from provider errors and cancellation", async () => {
    let shouldFail = false;
    let waitForAbort = false;

    const h = await setupConversationHarness({
      handler: async (_user, _sys, _idx, signal) => {
        if (shouldFail) {
          throw new Error("Ollama daemon offline on 127.0.0.1:11434");
        }
        if (waitForAbort) {
          await new Promise<void>((resolve, reject) => {
            if (signal?.aborted) {
              reject(new Error("aborted"));
              return;
            }
            signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        }
        return "submitOrder validates non-empty cartId before returning an order string.";
      },
    });

    let persistedSessionId = "";
    try {
      const okTurn = await h.manager.sendMessage({
        query: "What does submitOrder return?",
        mode: "explain",
        modality: "text",
      });
      persistedSessionId = okTurn.session.sessionId;

      shouldFail = true;
      const failedTurn = await h.manager.sendMessage({
        query: "Try again while offline",
        mode: "explain",
        sessionId: persistedSessionId,
        modality: "voice",
      });
      const lastMsg = failedTurn.session.messages[failedTurn.session.messages.length - 1];
      expect(lastMsg?.status).toBe("failed");
      expect(lastMsg?.errorMessage).toContain("Ollama daemon offline");

      // Test mid-flight cancellation
      shouldFail = false;
      waitForAbort = true;
      const pending = h.manager.sendMessage({
        query: "Long trace on validateOrder",
        mode: "explain",
        sessionId: persistedSessionId,
      });
      await new Promise((r) => setTimeout(r, 40));
      expect(h.manager.cancelActiveTurn(persistedSessionId)).toBe(true);
      const cancelledTurn = await pending;
      const cancelledMsg =
        cancelledTurn.session.messages[cancelledTurn.session.messages.length - 1];
      expect(cancelledMsg?.status).toBe("cancelled");
      expect(cancelledTurn.session.isRunning).toBe(false);
    } finally {
      h.manager.dispose();
      h.coordinator.dispose();
      h.connection.close();
    }

    // Reopen fresh SQLite connection + ConversationManager against the same DB file
    const logger2 = createLogger("conv-reopen", { write: () => undefined }, "warn");
    const conn2 = openManagedSqliteDatabase({ dbPath: h.dbPath, logger: logger2 });
    const store2 = new SqliteConversationStore(conn2);
    const mgr2 = new ConversationManager({
      coordinator: h.coordinator,
      store: store2,
      getWorkspaceInfo: () => ({ workspaceId: "root-conv-1", workspaceName: "commerce" }),
      getDefaultPersonality: () => ({ mode: "teaching", humourLevel: "off" }),
      logger: logger2,
    });

    try {
      const restored = await mgr2.getSnapshot();
      expect(restored.session.sessionId).toBe(persistedSessionId);
      expect(restored.session.messages.length).toBeGreaterThanOrEqual(4);
      expect(restored.session.messages.some((m) => m.modality === "text")).toBe(true);
      expect(restored.session.messages.some((m) => m.modality === "voice")).toBe(true);
      expect(restored.sessions).toHaveLength(1);
    } finally {
      mgr2.dispose();
      conn2.close();
    }
  });
});

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function createDeferred<T>(): Deferred<T> {
  let resolveFn!: (value: T) => void;
  let rejectFn!: (error: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolveFn = resolve;
    rejectFn = reject;
  });
  return { promise, resolve: resolveFn, reject: rejectFn };
}

function makeCompletedState(query: string, modelText: string, relPath = "src/checkoutService.ts"): AgentInvestigationState {
  return {
    runId: `run_${query}`,
    query,
    mode: "explain",
    runtime: "direct",
    status: "completed",
    workflowName: "single_call_explain",
    modelText,
    insufficientEvidence: false,
    errorMessage: null,
    steps: [],
    evidence: [
      {
        rootId: "root-conv-1",
        rootName: "commerce",
        relativePath: relPath,
        startLine: 1,
        endLine: 4,
        symbolName: "submitOrder",
        symbolKind: "function",
        method: "symbol_index",
        score: 0.9,
        rankingExplanation: "Exact symbol",
        snippet: "export function submitOrder() {}",
      },
    ],
    durationMs: 12,
  };
}

async function setupDeferredRaceHarness() {
  const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "hive-conv-race-"));
  tempDirs.push(baseDir);

  const dbPath = path.join(baseDir, "race.sqlite");
  const logger = createLogger("conv-race-test", { write: () => undefined }, "warn");
  const connection = openManagedSqliteDatabase({ dbPath, logger });
  const store = new SqliteConversationStore(connection);

  const pendingCalls: Array<{
    readonly query: string;
    readonly signal?: AbortSignal;
    readonly started: Deferred<void>;
    readonly deferred: Deferred<AgentInvestigationState>;
    readonly onStateUpdate?: (state: AgentInvestigationState) => void;
  }> = [];

  const mockCoordinator = {
    investigate: async (opts: {
      readonly query: string;
      readonly signal?: AbortSignal;
      readonly onStateUpdate?: (state: AgentInvestigationState) => void;
    }): Promise<AgentInvestigationState> => {
      const entry = {
        query: opts.query,
        ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
        started: createDeferred<void>(),
        deferred: createDeferred<AgentInvestigationState>(),
        ...(opts.onStateUpdate !== undefined ? { onStateUpdate: opts.onStateUpdate } : {}),
      };
      pendingCalls.push(entry);
      entry.started.resolve();
      return entry.deferred.promise;
    },
    cancelActiveRun: () => true,
    dispose: () => undefined,
  };

  const manager = new ConversationManager({
    coordinator: mockCoordinator as unknown as InvestigationCoordinator,
    store,
    getWorkspaceInfo: () => ({ workspaceId: "root-conv-1", workspaceName: "commerce" }),
    getDefaultPersonality: () => ({ mode: "senior_developer", humourLevel: "low" }),
    logger,
  });

  return { dbPath, connection, store, manager, pendingCalls, logger };
}

describe("ConversationManager concurrency and persistence race hardening", () => {
  it("prevents an earlier slower message in the same session from overwriting a newer completed message or personality", async () => {
    const h = await setupDeferredRaceHarness();
    try {
      const snap0 = await h.manager.createNewSession("Race Session");
      const sessionId = snap0.session.sessionId;

      const updates: Array<readonly string[]> = [];
      const p1 = h.manager.sendMessage(
        { query: "first slow question", mode: "explain", sessionId },
        (s) => updates.push(s.session.messages.map((m) => `${m.role}:${m.status}:${m.content}`))
      );
      while (h.pendingCalls.length < 1) {
        await new Promise((r) => setTimeout(r, 5));
      }
      const call1 = h.pendingCalls[0]!;

      // Switch personality AND submit second message before call1 completes
      await h.manager.setPersonality({ sessionId, mode: "best_friend", humourLevel: "high" });
      const p2 = h.manager.sendMessage(
        { query: "second fast question", mode: "explain", sessionId },
        (s) => updates.push(s.session.messages.map((m) => `${m.role}:${m.status}:${m.content}`))
      );
      while (h.pendingCalls.length < 2) {
        await new Promise((r) => setTimeout(r, 5));
      }
      const call2 = h.pendingCalls[1]!;
      expect(call1.signal?.aborted).toBe(true);

      // Call 2 completes first
      call2.deferred.resolve(makeCompletedState("second fast question", "Valid answer for second."));
      const res2 = await p2;
      expect(res2.session.messages.map((m) => `${m.role}:${m.status}`)).toEqual([
        "user:completed",
        "assistant:cancelled",
        "user:completed",
        "assistant:completed",
      ]);

      // Call 1 finishes LAST with stale completed output (ignoring abort signal)
      call1.deferred.resolve(makeCompletedState("first slow question", "STALE FIRST ANSWER"));
      await p1;

      const persisted = h.store.getSession(sessionId);
      expect(persisted).not.toBeNull();
      expect(persisted?.personality).toEqual({ mode: "best_friend", humourLevel: "high" });
      expect(persisted?.messages).toHaveLength(4);
      expect(persisted?.messages[1]?.status).toBe("cancelled");
      expect(persisted?.messages[1]?.content).toBe("");
      expect(persisted?.messages[2]?.content).toBe("second fast question");
      expect(persisted?.messages[3]?.status).toBe("completed");
      expect(persisted?.messages[3]?.content).toBe("Valid answer for second.");
      expect(persisted?.lastInvestigationSummary).toContain("Valid answer for second.");

      // Active snapshot matches SQLite cleanly
      const finalSnap = await h.manager.getSnapshot();
      expect(finalSnap.session.messages).toHaveLength(4);
      expect(finalSnap.session.isRunning).toBe(false);
    } finally {
      h.manager.dispose();
      h.connection.close();
    }
  });

  it("prevents session switching during an in-flight request from mutating or overwriting the newly active session", async () => {
    const h = await setupDeferredRaceHarness();
    try {
      const s1Snap = await h.manager.createNewSession("Session One");
      const s2Snap = await h.manager.createNewSession("Session Two");
      const s1Id = s1Snap.session.sessionId;
      const s2Id = s2Snap.session.sessionId;

      await h.manager.switchSession(s1Id);
      const p1 = h.manager.sendMessage({ query: "in-flight on S1", sessionId: s1Id });
      while (h.pendingCalls.length < 1) {
        await new Promise((r) => setTimeout(r, 5));
      }
      const call1 = h.pendingCalls[0]!;

      // Switch to S2 and complete a legitimate message there
      const switched = await h.manager.switchSession(s2Id);
      expect(switched.session.sessionId).toBe(s2Id);
      expect(switched.session.isRunning).toBe(false);

      const s2Updates: string[] = [];
      const p2 = h.manager.sendMessage(
        { query: "question in S2", sessionId: s2Id },
        (s) => s2Updates.push(s.session.sessionId)
      );
      while (h.pendingCalls.length < 2) {
        await new Promise((r) => setTimeout(r, 5));
      }
      const call2 = h.pendingCalls[1]!;
      call2.deferred.resolve(makeCompletedState("question in S2", "Answer inside Session Two."));
      await p2;

      // Old S1 request rejects late
      call1.deferred.reject(new Error("Late timeout from S1"));
      await p1;

      // Active session MUST remain S2, and S1's cancelled state must not overwrite S2
      const activeSnap = await h.manager.getSnapshot();
      expect(activeSnap.session.sessionId).toBe(s2Id);
      expect(activeSnap.session.messages).toHaveLength(2);
      expect(activeSnap.session.messages[1]?.content).toBe("Answer inside Session Two.");
      expect(s2Updates.every((id) => id === s2Id)).toBe(true);

      const s1Persisted = h.store.getSession(s1Id);
      expect(s1Persisted?.messages).toHaveLength(2);
      expect(s1Persisted?.messages[1]?.status).toBe("cancelled");
      expect(s1Persisted?.lastInvestigationStatus).toBe("cancelled");
    } finally {
      h.manager.dispose();
      h.connection.close();
    }
  });

  it("records cancelled status cleanly when a cancelled turn receives a late successful coordinator response", async () => {
    const h = await setupDeferredRaceHarness();
    try {
      const created = await h.manager.createNewSession("Cancel Late Success");
      const sessionId = created.session.sessionId;

      const p1 = h.manager.sendMessage({ query: "cancel me please", sessionId });
      while (h.pendingCalls.length < 1) {
        await new Promise((r) => setTimeout(r, 5));
      }
      const call1 = h.pendingCalls[0]!;

      expect(h.manager.cancelActiveTurn(sessionId)).toBe(true);

      // Coordinator ignores AbortSignal and still resolves "completed" later
      call1.deferred.resolve(
        makeCompletedState("cancel me please", "Ghost completion after cancellation")
      );
      const outcome = await p1;

      const assistant = outcome.session.messages[1];
      expect(assistant?.status).toBe("cancelled");
      expect(assistant?.errorMessage).toBe("Conversation turn cancelled.");
      expect(outcome.session.isRunning).toBe(false);
      expect(outcome.session.lastInvestigationSummary).toBeNull();
      expect(outcome.session.lastInvestigationStatus).toBe("cancelled");

      const stored = h.store.getSession(sessionId);
      expect(stored?.messages[1]?.status).toBe("cancelled");
      expect(stored?.messages[1]?.content).toBe("");
    } finally {
      h.manager.dispose();
      h.connection.close();
    }
  });

  it("ignores late failures from an outdated request and preserves legitimate completed messages and personality", async () => {
    const h = await setupDeferredRaceHarness();
    try {
      const created = await h.manager.createNewSession("Late Failure Session");
      const sessionId = created.session.sessionId;

      const p1 = h.manager.sendMessage({ query: "first request that fails late", sessionId });
      while (h.pendingCalls.length < 1) {
        await new Promise((r) => setTimeout(r, 5));
      }
      const call1 = h.pendingCalls[0]!;

      // Legitimate second request runs and succeeds cleanly
      const p2 = h.manager.sendMessage({ query: "second legitimate question", sessionId });
      while (h.pendingCalls.length < 2) {
        await new Promise((r) => setTimeout(r, 5));
      }
      const call2 = h.pendingCalls[1]!;

      // Change personality while call2 is in-flight (not superseded) and confirm call2 preserves it
      await h.manager.setPersonality({ sessionId, mode: "teaching", humourLevel: "medium" });
      call2.deferred.resolve(
        makeCompletedState("second legitimate question", "Verified legitimate teaching reply.")
      );
      await p2;

      // Late failure arrives from call1 AFTER call2 succeeded
      call1.deferred.reject(new Error("Stale connection failure from run 1"));
      await p1;

      const persisted = h.store.getSession(sessionId);
      expect(persisted?.personality).toEqual({ mode: "teaching", humourLevel: "medium" });
      expect(persisted?.messages).toHaveLength(4);
      expect(persisted?.messages[1]?.status).toBe("cancelled");
      expect(persisted?.messages[3]?.status).toBe("completed");
      expect(persisted?.messages[3]?.content).toBe("Verified legitimate teaching reply.");
      expect(persisted?.lastInvestigationStatus).toBe("completed");
      expect(persisted?.lastInvestigationSummary).toBe("Verified legitimate teaching reply.");
    } finally {
      h.manager.dispose();
      h.connection.close();
    }
  });

  it("handles an already-aborted external AbortSignal without invoking coordinator and persists cancellation", async () => {
    const h = await setupDeferredRaceHarness();
    try {
      const created = await h.manager.createNewSession("Pre-aborted Signal");
      const sessionId = created.session.sessionId;

      const extController = new AbortController();
      extController.abort();
      const addSpy = vi.spyOn(extController.signal, "addEventListener");

      const result = await h.manager.sendMessage({
        query: "pre-cancelled prompt",
        sessionId,
        signal: extController.signal,
      });

      expect(h.pendingCalls).toHaveLength(0);
      expect(addSpy).not.toHaveBeenCalled();
      expect(result.session.isRunning).toBe(false);
      expect(result.session.lastInvestigationStatus).toBe("cancelled");
      expect(result.session.messages).toHaveLength(2);
      expect(result.session.messages[0]?.status).toBe("completed");
      expect(result.session.messages[0]?.content).toBe("pre-cancelled prompt");
      expect(result.session.messages[1]?.status).toBe("cancelled");
      expect(result.session.messages[1]?.errorMessage).toBe("Conversation turn cancelled.");

      const persisted = h.store.getSession(sessionId);
      expect(persisted?.messages).toHaveLength(2);
      expect(persisted?.messages[1]?.status).toBe("cancelled");
      expect(persisted?.lastInvestigationStatus).toBe("cancelled");
    } finally {
      h.manager.dispose();
      h.connection.close();
    }
  });

  it("cancels cleanly and removes the abort listener when aborted while active-editor context is pending", async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "hive-conv-ctx-abort-"));
    tempDirs.push(baseDir);

    const dbPath = path.join(baseDir, "ctx-abort.sqlite");
    const logger = createLogger("conv-ctx-abort", { write: () => undefined }, "warn");
    const connection = openManagedSqliteDatabase({ dbPath, logger });
    const store = new SqliteConversationStore(connection);
    const investigateSpy = vi.fn();
    const ctxDeferred = createDeferred<ActiveEditorContextSummary | null>();
    let stallContext = false;

    const manager = new ConversationManager({
      coordinator: {
        investigate: investigateSpy,
        cancelActiveRun: () => true,
        dispose: () => undefined,
      } as unknown as InvestigationCoordinator,
      store,
      getWorkspaceInfo: () => ({ workspaceId: "root-conv-1", workspaceName: "commerce" }),
      getDefaultPersonality: () => ({ mode: "senior_developer", humourLevel: "low" }),
      getActiveEditorContext: () => (stallContext ? ctxDeferred.promise : Promise.resolve(null)),
      logger,
    });

    try {
      const created = await manager.createNewSession("Pending Context Abort");
      const sessionId = created.session.sessionId;
      const extController = new AbortController();
      const removeSpy = vi.spyOn(extController.signal, "removeEventListener");

      stallContext = true;
      const sendPromise = manager.sendMessage({
        query: "explain active symbol while context loads",
        sessionId,
        signal: extController.signal,
      });

      // Abort while getActiveEditorContext() is still unresolved
      extController.abort();
      stallContext = false;
      ctxDeferred.resolve({
        rootId: "root-conv-1",
        rootName: "commerce",
        relativePath: "src/checkoutService.ts",
        cursorLine: 4,
        currentSymbol: null,
        selectedCode: null,
      });

      const outcome = await sendPromise;
      expect(investigateSpy).not.toHaveBeenCalled();
      expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
      expect(outcome.session.isRunning).toBe(false);
      expect(outcome.session.lastInvestigationStatus).toBe("cancelled");
      expect(outcome.session.messages).toHaveLength(2);
      expect(outcome.session.messages[1]?.status).toBe("cancelled");

      const persisted = store.getSession(sessionId);
      expect(persisted?.messages).toHaveLength(2);
      expect(persisted?.messages[1]?.status).toBe("cancelled");
    } finally {
      manager.dispose();
      connection.close();
    }
  });

  it("prevents a pending-context cancelled request from mutating a newly switched session", async () => {
    const baseDir = await fs.mkdtemp(path.join(os.tmpdir(), "hive-conv-ctx-switch-"));
    tempDirs.push(baseDir);

    const dbPath = path.join(baseDir, "ctx-switch.sqlite");
    const logger = createLogger("conv-ctx-switch", { write: () => undefined }, "warn");
    const connection = openManagedSqliteDatabase({ dbPath, logger });
    const store = new SqliteConversationStore(connection);
    const investigateSpy = vi.fn(async () =>
      makeCompletedState("prompt in S2", "Answer inside S2 only.")
    );
    const ctxDeferred1 = createDeferred<ActiveEditorContextSummary | null>();
    let stallFirstSend = false;

    const manager = new ConversationManager({
      coordinator: {
        investigate: investigateSpy,
        cancelActiveRun: () => true,
        dispose: () => undefined,
      } as unknown as InvestigationCoordinator,
      store,
      getWorkspaceInfo: () => ({ workspaceId: "root-conv-1", workspaceName: "commerce" }),
      getDefaultPersonality: () => ({ mode: "senior_developer", humourLevel: "low" }),
      getActiveEditorContext: () => {
        if (stallFirstSend) {
          stallFirstSend = false;
          return ctxDeferred1.promise;
        }
        return Promise.resolve(null);
      },
      logger,
    });

    try {
      const s1Snap = await manager.createNewSession("Session One");
      const s2Snap = await manager.createNewSession("Session Two");
      const s1Id = s1Snap.session.sessionId;
      const s2Id = s2Snap.session.sessionId;

      await manager.switchSession(s1Id);
      const extController = new AbortController();
      const removeSpy = vi.spyOn(extController.signal, "removeEventListener");

      // S1 starts and stalls in getActiveEditorContext()
      stallFirstSend = true;
      const s1Promise = manager.sendMessage({
        query: "prompt in S1",
        sessionId: s1Id,
        signal: extController.signal,
      });

      // Switch to S2 while S1 context is still pending, then send in S2
      await manager.switchSession(s2Id);
      const s2Result = await manager.sendMessage({
        query: "prompt in S2",
        sessionId: s2Id,
      });
      expect(s2Result.session.sessionId).toBe(s2Id);
      expect(s2Result.session.messages[1]?.content).toBe("Answer inside S2 only.");

      // Now abort and unblock S1's old context promise
      extController.abort();
      ctxDeferred1.resolve(null);
      await s1Promise;

      expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
      expect(investigateSpy).toHaveBeenCalledTimes(1);

      const finalSnap = await manager.getSnapshot();
      expect(finalSnap.session.sessionId).toBe(s2Id);
      expect(finalSnap.session.messages).toHaveLength(2);
      expect(finalSnap.session.messages[1]?.content).toBe("Answer inside S2 only.");
      expect(finalSnap.session.isRunning).toBe(false);
    } finally {
      manager.dispose();
      connection.close();
    }
  });
});
