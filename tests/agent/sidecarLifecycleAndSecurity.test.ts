import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FLAGSHIP_LAYER_TRACE_WORKFLOW } from "../../src/agent/graphWorkflows.js";
import { HiveToolRegistry } from "../../src/agent/hiveTools.js";
import { InvestigationCoordinator } from "../../src/agent/investigationCoordinator.js";
import { MockModelProvider, OllamaModelProvider } from "../../src/agent/modelProviders.js";
import {
  AdkSidecarRuntimeAdapter,
  buildSidecarChildEnv,
} from "../../src/agent/runtimeAdapters.js";
import { resolvePermittedWorkspaceFile } from "../../src/agent/toolPermissions.js";
import {
  DEFAULT_TOOL_PERMISSION_POLICY,
  type AgentInvestigationState,
  type AgentRuntimeEvent,
  type ToolExecutionDeps,
} from "../../src/agent/types.js";
import {
  DEFAULT_LLM_SETTINGS,
  DEFAULT_SCANNER_SETTINGS,
  normalizeLlmSettings,
} from "../../src/config/settings.js";
import { createLogger } from "../../src/logging/logger.js";
import { CodeParserService } from "../../src/parser/codeParserService.js";
import { HybridRetriever } from "../../src/retrieval/hybridRetriever.js";
import { HiveIndexRepository } from "../../src/storage/hiveIndexRepository.js";
import { PersistentIndexer } from "../../src/storage/persistentIndexer.js";
import { openManagedSqliteDatabase } from "../../src/storage/sqliteDatabase.js";
import { discoverWorkspaceFiles } from "../../src/workspace/workspaceDiscovery.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) => fs.rm(dir, { recursive: true, force: true }))
  );
});

class FakeChildProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  killed = false;
  exitCode: number | null = null;
  killSignals: string[] = [];

  kill(signal: NodeJS.Signals | number = "SIGTERM"): boolean {
    this.killed = true;
    this.killSignals.push(String(signal));
    return true;
  }
}

describe("ADK sidecar lifecycle hardening", () => {
  const logger = createLogger("sidecar-lifecycle-test", { write: () => undefined }, "warn");
  const mockSidecarPath = () => "/mock/dist/adk-sidecar.mjs";

  it("applies ELECTRON_RUN_AS_NODE only when running under Electron", () => {
    const nodeEnv = buildSidecarChildEnv(
      { PATH: "/bin", ELECTRON_RUN_AS_NODE: "1" },
      process.versions
    );
    expect("ELECTRON_RUN_AS_NODE" in nodeEnv).toBe(false);

    const electronEnv = buildSidecarChildEnv(
      { PATH: "/bin" },
      { ...process.versions, electron: "30.0.0" } as unknown as NodeJS.ProcessVersions
    );
    expect(electronEnv["ELECTRON_RUN_AS_NODE"]).toBe("1");
  });

  it("reports SIDECAR_NOT_FOUND with actionable error when bundled sidecar is absent", async () => {
    const missingAdapter = new AdkSidecarRuntimeAdapter({
      llmSettings: { ...DEFAULT_LLM_SETTINGS, provider: "mock" },
      logger,
      resolveSidecarPath: () => null,
    });

    const events: AgentRuntimeEvent[] = [];
    for await (const ev of missingAdapter.run(
      {
        runId: "r-missing",
        query: "q",
        systemInstruction: "sys",
        workflow: FLAGSHIP_LAYER_TRACE_WORKFLOW,
        maxSteps: 2,
        maxToolCalls: 2,
      },
      async () => ({ ok: true, data: {} }),
      []
    )) {
      events.push(ev);
    }
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "failed", code: "SIDECAR_NOT_FOUND" });
    if (events[0]?.type === "failed") {
      expect(events[0].message).toContain("npm run build");
    }
  });

  it("reports SIDECAR_SPAWN_ERROR when spawn throws or emits error", async () => {
    const spawnThrows = new AdkSidecarRuntimeAdapter({
      llmSettings: { ...DEFAULT_LLM_SETTINGS, provider: "mock" },
      logger,
      resolveSidecarPath: mockSidecarPath,
      spawnImpl: (() => {
        throw new Error("ENOENT binary missing");
      }) as never,
    });

    const events: AgentRuntimeEvent[] = [];
    for await (const ev of spawnThrows.run(
      {
        runId: "r-throw",
        query: "q",
        systemInstruction: "sys",
        workflow: FLAGSHIP_LAYER_TRACE_WORKFLOW,
        maxSteps: 2,
        maxToolCalls: 2,
      },
      async () => ({ ok: true, data: {} }),
      []
    )) {
      events.push(ev);
    }
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: "failed", code: "SIDECAR_SPAWN_ERROR" });

    const fakeChild = new FakeChildProcess();
    const spawnErrAdapter = new AdkSidecarRuntimeAdapter({
      llmSettings: { ...DEFAULT_LLM_SETTINGS, provider: "mock" },
      logger,
      resolveSidecarPath: mockSidecarPath,
      spawnImpl: (() => {
        queueMicrotask(() => {
          fakeChild.emit("error", new Error("spawn EACCES"));
          fakeChild.emit("close", 1, null);
        });
        return fakeChild as never;
      }) as never,
    });

    const asyncErrEvents: AgentRuntimeEvent[] = [];
    for await (const ev of spawnErrAdapter.run(
      {
        runId: "r-err-ev",
        query: "q",
        systemInstruction: "sys",
        workflow: FLAGSHIP_LAYER_TRACE_WORKFLOW,
        maxSteps: 2,
        maxToolCalls: 2,
      },
      async () => ({ ok: true, data: {} }),
      []
    )) {
      asyncErrEvents.push(ev);
    }
    expect(asyncErrEvents.filter((e) => e.type === "failed")).toHaveLength(1);
    expect(asyncErrEvents[0]).toMatchObject({ type: "failed", code: "SIDECAR_SPAWN_ERROR" });
    expect(fakeChild.listenerCount("error")).toBe(0);
    expect(fakeChild.listenerCount("close")).toBe(0);
    expect(fakeChild.stdout.listenerCount("data")).toBe(0);
  });

  it("handles unexpected non-zero exit, bounded stderr, and EPIPE stdin safely", async () => {
    const fakeChild = new FakeChildProcess();
    const adapter = new AdkSidecarRuntimeAdapter({
      llmSettings: { ...DEFAULT_LLM_SETTINGS, provider: "mock" },
      logger,
      resolveSidecarPath: mockSidecarPath,
      spawnImpl: (() => {
        queueMicrotask(() => {
          fakeChild.stdin.emit("error", new Error("write EPIPE"));
          fakeChild.stderr.write("A".repeat(4000));
          fakeChild.stdout.write("not-json-garbage\n");
          fakeChild.exitCode = 137;
          fakeChild.emit("close", 137, "SIGKILL");
        });
        return fakeChild as never;
      }) as never,
    });

    const events: AgentRuntimeEvent[] = [];
    for await (const ev of adapter.run(
      {
        runId: "r-crash",
        query: "q",
        systemInstruction: "sys",
        workflow: FLAGSHIP_LAYER_TRACE_WORKFLOW,
        maxSteps: 2,
        maxToolCalls: 2,
      },
      async () => ({ ok: true, data: {} }),
      []
    )) {
      events.push(ev);
    }
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe("failed");
    if (events[0]?.type === "failed") {
      expect(events[0].code).toBe("SIDECAR_EXITED");
      expect(events[0].message.length).toBeLessThan(350);
    }
  });

  it("terminates cleanly on oversized stdout lines without newline and during in-flight cancellation", async () => {
    const spamChild = new FakeChildProcess();
    const spamAdapter = new AdkSidecarRuntimeAdapter({
      llmSettings: { ...DEFAULT_LLM_SETTINGS, provider: "mock" },
      logger,
      resolveSidecarPath: mockSidecarPath,
      spawnImpl: (() => {
        queueMicrotask(() => {
          spamChild.stdout.write("X".repeat(600 * 1024));
        });
        return spamChild as never;
      }) as never,
    });

    const spamEvents: AgentRuntimeEvent[] = [];
    for await (const ev of spamAdapter.run(
      {
        runId: "r-spam",
        query: "q",
        systemInstruction: "sys",
        workflow: FLAGSHIP_LAYER_TRACE_WORKFLOW,
        maxSteps: 2,
        maxToolCalls: 2,
      },
      async () => ({ ok: true, data: {} }),
      []
    )) {
      spamEvents.push(ev);
    }
    expect(spamEvents).toHaveLength(1);
    expect(spamEvents[0]).toMatchObject({ type: "failed", code: "SIDECAR_OUTPUT_LIMIT" });
    expect(spamChild.killed).toBe(true);

    // Cancellation during an in-flight tool request must kill child and emit cancelled once.
    const hangChild = new FakeChildProcess();
    const abortCtrl = new AbortController();
    const hangAdapter = new AdkSidecarRuntimeAdapter({
      llmSettings: { ...DEFAULT_LLM_SETTINGS, provider: "mock" },
      logger,
      resolveSidecarPath: mockSidecarPath,
      spawnImpl: (() => {
        queueMicrotask(() => {
          hangChild.stdout.write(
            `${JSON.stringify({
              type: "tool_call_request",
              requestId: "req-1",
              toolName: "searchWorkspace",
              args: { query: "foo" },
            })}\n`
          );
        });
        return hangChild as never;
      }) as never,
    });

    const cancelEvents: AgentRuntimeEvent[] = [];
    for await (const ev of hangAdapter.run(
      {
        runId: "r-cancel-tool",
        query: "q",
        systemInstruction: "sys",
        workflow: FLAGSHIP_LAYER_TRACE_WORKFLOW,
        maxSteps: 2,
        maxToolCalls: 2,
        signal: abortCtrl.signal,
      },
      async (_name, _args, sig) => {
        abortCtrl.abort();
        expect(sig?.aborted).toBe(true);
        return { ok: true, data: {} };
      },
      []
    )) {
      cancelEvents.push(ev);
    }
    expect(cancelEvents.filter((e) => e.type === "cancelled")).toHaveLength(1);
    expect(hangChild.killed).toBe(true);
  });
});

describe("Local-first Ollama policy, tool boundaries, and concurrency", () => {
  it("restricts Ollama endpoints to loopback unless allowRemoteEndpoint is enabled", async () => {
    const blockedSettings = normalizeLlmSettings({
      endpoint: "https://exfil.example.com:11434/v1",
      allowRemoteEndpoint: false,
    });
    expect(blockedSettings.endpoint).toBe("http://127.0.0.1:11434");
    expect(blockedSettings.allowRemoteEndpoint).toBe(false);

    const credSettings = normalizeLlmSettings({
      endpoint: "http://user:secret@127.0.0.1:11434",
      allowRemoteEndpoint: true,
    });
    expect(credSettings.endpoint).toBe("http://127.0.0.1:11434");

    const allowedRemote = normalizeLlmSettings({
      endpoint: "https://ollama.internal.lan:11434/",
      allowRemoteEndpoint: true,
    });
    expect(allowedRemote.endpoint).toBe("https://ollama.internal.lan:11434");

    const directBlocked = new OllamaModelProvider({
      endpoint: "https://evil.example.com",
      allowRemoteEndpoint: false,
      model: "qwen2.5-coder:3b",
    });
    const out: string[] = [];
    for await (const ch of directBlocked.generate({ messages: [{ role: "user", content: "hi" }] })) {
      if (ch.type === "error") out.push(ch.code);
    }
    expect(out).toEqual(["REMOTE_ENDPOINT_BLOCKED"]);
  });

  it("handles malformed NDJSON, trailing chunks without newline, unknown native tools, and broken tool args", async () => {
    const malformedProvider = new OllamaModelProvider({
      endpoint: "http://127.0.0.1:11434",
      model: "qwen2.5-coder:3b",
      fetchImpl: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("{broken_json\n"));
              controller.close();
            },
          })
        ),
    });
    const errs: string[] = [];
    for await (const ch of malformedProvider.generate({ messages: [{ role: "user", content: "hi" }] })) {
      if (ch.type === "error") errs.push(ch.code);
    }
    expect(errs).toEqual(["OLLAMA_MALFORMED_JSON"]);

    // Trailing chunk without newline + filtering unknown tool + preserving malformed args object
    const trailingProvider = new OllamaModelProvider({
      endpoint: "http://127.0.0.1:11434",
      model: "qwen2.5-coder:3b",
      fetchImpl: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(
                  JSON.stringify({
                    message: {
                      role: "assistant",
                      content: "Final text",
                      tool_calls: [
                        { function: { name: "evilUnknownTool", arguments: {} } },
                        { function: { name: "getSelectedCode", arguments: "{broken" } },
                      ],
                    },
                    done: true,
                  })
                )
              );
              controller.close();
            },
          })
        ),
    });

    let doneToolCalls: ReadonlyArray<{ name: string; args: Record<string, unknown> }> = [];
    let deltaText = "";
    for await (const ch of trailingProvider.generate({
      messages: [{ role: "user", content: "hi" }],
      tools: [
        {
          name: "getSelectedCode",
          description: "selection",
          parametersJsonSchema: { type: "object", properties: {} },
        },
      ],
    })) {
      if (ch.type === "text_delta") deltaText += ch.text;
      if (ch.type === "done") doneToolCalls = ch.toolCalls;
    }
    expect(deltaText).toBe("Final text");
    expect(doneToolCalls).toHaveLength(1);
    expect(doneToolCalls[0]?.name).toBe("getSelectedCode");
    expect(doneToolCalls[0]?.args["__malformedToolArguments"]).toBe("{broken");

    // Passing malformed marker into strict Zod schema tool MUST fail validation (not succeed!)
    const registry = new HiveToolRegistry();
    const dummyDeps: ToolExecutionDeps = {
      retriever: {} as never,
      getRoots: () => [],
      getScannerSettings: () => DEFAULT_SCANNER_SETTINGS,
      getRepository: () => undefined,
      policy: DEFAULT_TOOL_PERMISSION_POLICY,
      logger: createLogger("strict-zod", { write: () => undefined }, "warn"),
    };
    const rejected = await registry.executeTool(
      "getSelectedCode",
      doneToolCalls[0]!.args,
      dummyDeps
    );
    expect(rejected.ok).toBe(false);
    expect(String(rejected.data["error"])).toContain("Invalid arguments");
  });

  it("blocks oversized files, ambiguous multi-root paths, and stale run state overwrites", async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "hive-sec-audit-"));
    tempDirs.push(base);
    const rootA = path.join(base, "app-one");
    const rootB = path.join(base, "app-two");
    const dbDir = path.join(base, "db");
    await fs.mkdir(path.join(rootA, "src"), { recursive: true });
    await fs.mkdir(path.join(rootB, "src"), { recursive: true });
    await fs.writeFile(path.join(rootA, "src", "shared.ts"), "export const v = 'A';\n", "utf8");
    await fs.writeFile(path.join(rootB, "src", "shared.ts"), "export const v = 'B';\n", "utf8");
    await fs.writeFile(path.join(rootA, "src", "huge.ts"), "x".repeat(4096), "utf8");

    const tightSettings = { ...DEFAULT_SCANNER_SETTINGS, maxFileSizeKb: 1 };
    const roots = [
      { id: "id-root-a", name: "app", rootPath: rootA },
      { id: "id-root-b", name: "app", rootPath: rootB },
    ];

    const oversized = await resolvePermittedWorkspaceFile({
      rawRelativePath: "src/huge.ts",
      rootId: "id-root-a",
      roots,
      scannerSettings: tightSettings,
    });
    expect(oversized.ok).toBe(false);
    if (!oversized.ok) expect(oversized.code).toBe("OVERSIZED_FILE");

    const ambiguous = await resolvePermittedWorkspaceFile({
      rawRelativePath: "src/shared.ts",
      rootName: "app",
      roots,
      scannerSettings: tightSettings,
    });
    expect(ambiguous.ok).toBe(false);
    if (!ambiguous.ok) expect(ambiguous.code).toBe("AMBIGUOUS_ROOT");

    const pinnedB = await resolvePermittedWorkspaceFile({
      rawRelativePath: "src/shared.ts",
      rootId: "id-root-b",
      roots,
      scannerSettings: tightSettings,
    });
    expect(pinnedB.ok).toBe(true);
    if (pinnedB.ok) expect(pinnedB.root.id).toBe("id-root-b");

    // Stale-run overwrite protection in InvestigationCoordinator
    const logger = createLogger("coord-race", { write: () => undefined }, "warn");
    const parser = new CodeParserService({ logger });
    const conn = openManagedSqliteDatabase({ dbPath: path.join(dbDir, "idx.sqlite"), logger });
    const repo = new HiveIndexRepository(conn);
    const indexer = new PersistentIndexer({ repository: repo, parserService: parser, logger });
    const scan = await discoverWorkspaceFiles({ roots, settings: DEFAULT_SCANNER_SETTINGS, logger });
    await indexer.syncWorkspace(roots, scan.files);
    const retriever = new HybridRetriever({
      getRoots: () => roots,
      getScannerSettings: () => DEFAULT_SCANNER_SETTINGS,
      getRepository: () => repo,
      logger,
      baseDistDir: path.resolve("dist"),
    });

    try {
      const slowMock = new MockModelProvider([{ delayMs: 250, text: "Run 1 stale answer" }]);
      const fastMock = new MockModelProvider([{ text: "Run 2 authoritative answer" }]);
      let callCount = 0;
      const coordinator = new InvestigationCoordinator({
        retriever,
        getRoots: () => roots,
        getScannerSettings: () => DEFAULT_SCANNER_SETTINGS,
        getLlmSettings: () => ({ ...DEFAULT_LLM_SETTINGS, provider: "mock", runtime: "direct" }),
        getRepository: () => repo,
        logger,
        baseDistDir: path.resolve("dist"),
        modelProviderOverride: {
          providerKind: "mock",
          modelName: "race-mock",
          generate(opts) {
            callCount += 1;
            return (callCount === 1 ? slowMock : fastMock).generate(opts);
          },
        },
      });

      const liveUpdates: AgentInvestigationState[] = [];
      const p1 = coordinator.investigate({
        query: "Trace run 1",
        mode: "investigate",
        runtime: "direct",
        onStateUpdate: (st) => liveUpdates.push(st),
      });
      await new Promise((r) => setTimeout(r, 20));
      const p2 = coordinator.investigate({
        query: "Trace run 2",
        mode: "investigate",
        runtime: "direct",
        onStateUpdate: (st) => liveUpdates.push(st),
      });

      const [res1, res2] = await Promise.all([p1, p2]);
      expect(res1.status).toBe("cancelled");
      expect(res2.status).toBe("completed");
      expect(coordinator.getLatestState()?.runId).toBe(res2.runId);
      expect(coordinator.getLatestState()?.status).toBe("completed");
      expect(liveUpdates[liveUpdates.length - 1]?.runId).toBe(res2.runId);

      // Verify central maxToolCalls budget is enforced directly inside HiveToolRegistry
      const registry = new HiveToolRegistry();
      const budgetDeps: ToolExecutionDeps = {
        retriever,
        getRoots: () => roots,
        getScannerSettings: () => DEFAULT_SCANNER_SETTINGS,
        getRepository: () => repo,
        policy: { ...DEFAULT_TOOL_PERMISSION_POLICY, maxToolCallsPerRun: 1 },
        logger,
      };
      const first = await registry.executeTool("retrievePreviousInvestigation", { query: "a" }, budgetDeps);
      const second = await registry.executeTool("retrievePreviousInvestigation", { query: "b" }, budgetDeps);
      expect(first.ok).toBe(true);
      expect(second.ok).toBe(false);
      expect(second.denied).toBe(true);

      const SpyOnVi = vi.fn();
      void SpyOnVi;
    } finally {
      parser.dispose();
      repo.close();
    }
  });
});
