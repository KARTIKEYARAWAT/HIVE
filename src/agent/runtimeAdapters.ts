import { spawn } from "node:child_process";
import * as fs from "node:fs";
import path from "node:path";
import * as readline from "node:readline";
import type { LlmSettings } from "../contracts/messages.js";
import type { Logger } from "../logging/logger.js";
import type { MockModelProvider } from "./modelProviders.js";
import type {
  AgentRuntimeAdapter,
  AgentRuntimeEvent,
  AgentRuntimeRunInput,
  ModelMessage,
  ModelProviderAdapter,
  ModelToolDeclaration,
  SidecarInboundCommand,
  SidecarOutboundEvent,
} from "./types.js";

function summarizeToolArgs(args: Record<string, unknown>): string {
  return Object.entries(args)
    .slice(0, 3)
    .map(([k, v]) => `${k}=${typeof v === "string" ? v.slice(0, 40) : JSON.stringify(v)}`)
    .join(", ");
}

function summarizeToolOutput(data: Record<string, unknown>): string {
  if (typeof data["error"] === "string") {
    return data["error"];
  }
  if (Array.isArray(data["matches"])) {
    return `${data["matches"].length} matches`;
  }
  if (Array.isArray(data["symbols"])) {
    return `${data["symbols"].length} symbols`;
  }
  if (typeof data["relativePath"] === "string") {
    return String(data["relativePath"]);
  }
  return "completed";
}

export class DirectModelRuntimeAdapter implements AgentRuntimeAdapter {
  readonly runtimeKind = "direct" as const;
  private readonly provider: ModelProviderAdapter;

  constructor(provider: ModelProviderAdapter) {
    this.provider = provider;
  }

  async *run(
    input: AgentRuntimeRunInput,
    executeTool: (
      toolName: string,
      args: Record<string, unknown>,
      signal?: AbortSignal
    ) => Promise<{ readonly ok: boolean; readonly data: Record<string, unknown> }>,
    toolDeclarations: readonly ModelToolDeclaration[]
  ): AsyncIterable<AgentRuntimeEvent> {
    if (input.signal?.aborted) {
      yield { type: "cancelled", reason: "Investigation cancelled before start." };
      return;
    }

    const messages: ModelMessage[] = [
      { role: "system", content: input.systemInstruction },
      { role: "user", content: input.query },
    ];

    let toolCallsCount = 0;
    let llmCallsCount = 0;
    let finalText = "";
    let callCounter = 0;

    if (input.workflow.stages.length > 0) {
      yield {
        type: "workflow_stage",
        stageId: input.workflow.stages[0]!.id,
        title: input.workflow.stages[0]!.title,
      };
    }

    for (let step = 0; step < input.maxSteps; step += 1) {
      if (input.signal?.aborted) {
        yield { type: "cancelled", reason: "Investigation cancelled during loop." };
        return;
      }

      const stage = input.workflow.stages[Math.min(step, Math.max(0, input.workflow.stages.length - 1))];
      if (stage && step > 0 && step < input.workflow.stages.length) {
        yield { type: "workflow_stage", stageId: stage.id, title: stage.title };
      }

      llmCallsCount += 1;
      let turnText = "";
      let turnDoneCalls: readonly { id: string; name: string; args: Record<string, unknown> }[] = [];
      let turnError: { code: string; message: string } | null = null;
      let streamedAnyText = false;

      const allowToolsThisStep = step < input.maxSteps - 1 && toolCallsCount < input.maxToolCalls;
      const stepMessages: ModelMessage[] = allowToolsThisStep
        ? messages
        : [
            ...messages,
            {
              role: "system",
              content:
                "Tool budget reached. Provide your concise final answer grounded strictly in the already retrieved evidence, without calling tools.",
            },
          ];

      for await (const chunk of this.provider.generate({
        messages: stepMessages,
        tools: allowToolsThisStep ? toolDeclarations : [],
        stream: true,
        ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      })) {
        if (input.signal?.aborted) {
          yield { type: "cancelled", reason: "Investigation cancelled while model responded." };
          return;
        }
        if (chunk.type === "text_delta") {
          streamedAnyText = true;
          yield { type: "text_delta", text: chunk.text };
        } else if (chunk.type === "error") {
          turnError = { code: chunk.code, message: chunk.message };
          break;
        } else if (chunk.type === "done") {
          turnText = chunk.text;
          turnDoneCalls = chunk.toolCalls;
        }
      }

      if (turnError !== null) {
        if (turnError.code === "CANCELLED") {
          yield { type: "cancelled", reason: turnError.message };
        } else {
          yield { type: "failed", code: turnError.code, message: turnError.message };
        }
        return;
      }

      if (turnDoneCalls.length === 0) {
        finalText = turnText;
        if (!streamedAnyText && finalText.length > 0) {
          yield { type: "text_delta", text: finalText };
        }
        yield {
          type: "completed",
          finalText,
          toolCallsCount,
          llmCallsCount,
        };
        return;
      }

      messages.push({
        role: "assistant",
        content: turnText,
        toolCalls: turnDoneCalls,
      });

      for (const tc of turnDoneCalls) {
        if (input.signal?.aborted) {
          yield { type: "cancelled", reason: "Investigation cancelled before tool execution." };
          return;
        }
        if (toolCallsCount >= input.maxToolCalls) {
          messages.push({
            role: "tool",
            toolName: tc.name,
            content: JSON.stringify({
              error: `Reached tool-call limit (${input.maxToolCalls}). Provide final answer with observed evidence.`,
            }),
          });
          continue;
        }

        callCounter += 1;
        const callId = `direct_tc_${callCounter}`;
        yield {
          type: "tool_start",
          callId,
          toolName: tc.name,
          argsSummary: summarizeToolArgs(tc.args),
        };

        const tStart = Date.now();
        toolCallsCount += 1;
        const outcome = await executeTool(tc.name, tc.args, input.signal);
        const durationMs = Math.max(0, Date.now() - tStart);

        yield {
          type: "tool_end",
          callId,
          toolName: tc.name,
          ok: outcome.ok,
          durationMs,
          summary: summarizeToolOutput(outcome.data),
        };

        messages.push({
          role: "tool",
          toolName: tc.name,
          content: JSON.stringify(outcome.data),
        });
      }
    }

    yield {
      type: "completed",
      finalText:
        finalText ||
        "Reached maximum reasoning steps without a final summary; review collected evidence below.",
      toolCallsCount,
      llmCallsCount,
    };
  }
}

export function resolveAdkSidecarPath(baseDistDir?: string): string | null {
  const candidates = [
    ...(baseDistDir ? [path.join(baseDistDir, "adk-sidecar.mjs")] : []),
    path.resolve(process.cwd(), "dist", "adk-sidecar.mjs"),
    path.resolve(__dirname, "..", "dist", "adk-sidecar.mjs"),
    path.resolve(__dirname, "adk-sidecar.mjs"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

class AsyncEventQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<(item: IteratorResult<T>) => void> = [];
  private ended = false;

  push(item: T): void {
    if (this.ended) {
      return;
    }
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: item, done: false });
    } else {
      this.items.push(item);
    }
  }

  finish(): void {
    if (this.ended) {
      return;
    }
    this.ended = true;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift();
      waiter?.({ value: undefined as never, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.items.length > 0) {
          return Promise.resolve({ value: this.items.shift()!, done: false });
        }
        if (this.ended) {
          return Promise.resolve({ value: undefined as never, done: true });
        }
        return new Promise((resolve) => {
          this.waiters.push(resolve);
        });
      },
    };
  }
}

export class AdkSidecarRuntimeAdapter implements AgentRuntimeAdapter {
  readonly runtimeKind = "adk" as const;
  private readonly llmSettings: LlmSettings;
  private readonly logger: Logger;
  private readonly baseDistDir: string | undefined;
  private readonly mockProvider: MockModelProvider | undefined;

  constructor(options: {
    readonly llmSettings: LlmSettings;
    readonly logger: Logger;
    readonly baseDistDir?: string;
    readonly mockProvider?: MockModelProvider;
  }) {
    this.llmSettings = options.llmSettings;
    this.logger = options.logger.child("adk-sidecar");
    this.baseDistDir = options.baseDistDir;
    this.mockProvider = options.mockProvider;
  }

  async *run(
    input: AgentRuntimeRunInput,
    executeTool: (
      toolName: string,
      args: Record<string, unknown>,
      signal?: AbortSignal
    ) => Promise<{ readonly ok: boolean; readonly data: Record<string, unknown> }>,
    toolDeclarations: readonly ModelToolDeclaration[]
  ): AsyncIterable<AgentRuntimeEvent> {
    if (input.signal?.aborted) {
      yield { type: "cancelled", reason: "Investigation cancelled before spawning ADK sidecar." };
      return;
    }

    const sidecarPath = resolveAdkSidecarPath(this.baseDistDir);
    if (!sidecarPath) {
      yield {
        type: "failed",
        code: "SIDECAR_NOT_FOUND",
        message: "Bundled ADK sidecar (dist/adk-sidecar.mjs) was not found. Run npm run build first.",
      };
      return;
    }

    const queue = new AsyncEventQueue<AgentRuntimeEvent>();
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    if ("electron" in process.versions) {
      childEnv["ELECTRON_RUN_AS_NODE"] = "1";
    }

    const child = spawn(process.execPath, [sidecarPath], {
      stdio: ["pipe", "pipe", "pipe"],
      env: childEnv,
      windowsHide: true,
    });

    const writeCommand = (cmd: SidecarInboundCommand): void => {
      if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
        child.stdin.write(`${JSON.stringify(cmd)}\n`);
      }
    };

    let terminalEmitted = false;
    let stderrBuffer = "";
    const inFlightTools = new Set<Promise<void>>();

    const terminateChild = (): void => {
      try {
        writeCommand({ type: "abort", runId: input.runId });
      } catch {
        // Ignore broken pipe
      }
      if (!child.killed) {
        child.kill();
      }
    };

    const onAbort = (): void => {
      if (!terminalEmitted) {
        terminalEmitted = true;
        queue.push({ type: "cancelled", reason: "Investigation cancelled by user." });
      }
      terminateChild();
      queue.finish();
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => {
      if (line.trim() === "") {
        return;
      }
      let msg: SidecarOutboundEvent;
      try {
        msg = JSON.parse(line) as SidecarOutboundEvent;
      } catch (error) {
        this.logger.warn("Ignoring malformed line from ADK sidecar", {
          line: line.slice(0, 160),
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      }

      if (msg.type === "tool_call_request") {
        const callId = msg.requestId;
        queue.push({
          type: "tool_start",
          callId,
          toolName: msg.toolName,
          argsSummary: summarizeToolArgs(msg.args),
        });
        const t0 = Date.now();
        const task = executeTool(msg.toolName, msg.args, input.signal)
          .then((outcome) => {
            const durationMs = Math.max(0, Date.now() - t0);
            queue.push({
              type: "tool_end",
              callId,
              toolName: msg.toolName,
              ok: outcome.ok,
              durationMs,
              summary: summarizeToolOutput(outcome.data),
            });
            writeCommand({
              type: "tool_result",
              requestId: msg.requestId,
              ok: outcome.ok,
              data: outcome.data,
            });
          })
          .catch((error) => {
            const errMsg = error instanceof Error ? error.message : String(error);
            queue.push({
              type: "tool_end",
              callId,
              toolName: msg.toolName,
              ok: false,
              durationMs: Math.max(0, Date.now() - t0),
              summary: errMsg,
            });
            writeCommand({
              type: "tool_result",
              requestId: msg.requestId,
              ok: false,
              data: { error: errMsg },
            });
          })
          .finally(() => {
            inFlightTools.delete(task);
          });
        inFlightTools.add(task);
        return;
      }

      if (msg.type === "workflow_stage" || msg.type === "text_delta") {
        queue.push(msg);
        return;
      }

      if (msg.type === "completed" || msg.type === "cancelled" || msg.type === "failed") {
        terminalEmitted = true;
        queue.push(msg);
        queue.finish();
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.end();
        }
      }
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBuffer.length < 2048) {
        stderrBuffer += chunk.toString("utf8");
      }
    });

    child.on("error", (error) => {
      if (!terminalEmitted) {
        terminalEmitted = true;
        queue.push({
          type: "failed",
          code: "SIDECAR_SPAWN_ERROR",
          message: `Failed to launch ADK sidecar: ${error.message}`,
        });
      }
      queue.finish();
    });

    child.on("close", (code, signal) => {
      if (!terminalEmitted) {
        terminalEmitted = true;
        if (input.signal?.aborted) {
          queue.push({ type: "cancelled", reason: "ADK sidecar aborted." });
        } else {
          queue.push({
            type: "failed",
            code: "SIDECAR_EXITED",
            message: `ADK sidecar exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})${stderrBuffer ? `: ${stderrBuffer.trim().slice(0, 240)}` : "."}`,
          });
        }
      }
      queue.finish();
    });

    const modelConfig =
      this.llmSettings.provider === "mock" || this.mockProvider !== undefined
        ? {
            provider: "mock" as const,
            model: this.mockProvider?.modelName ?? this.llmSettings.model,
            scriptedTurns: this.mockProvider?.getScriptedTurns() ?? [],
          }
        : {
            provider: "ollama" as const,
            endpoint: this.llmSettings.endpoint,
            model: this.llmSettings.model,
            timeoutMs: this.llmSettings.requestTimeoutMs,
          };

    writeCommand({
      type: "run",
      runId: input.runId,
      query: input.query,
      systemInstruction: input.systemInstruction,
      workflow: input.workflow,
      modelConfig,
      tools: toolDeclarations,
      maxSteps: input.maxSteps,
      maxToolCalls: input.maxToolCalls,
      temperature: input.temperature ?? 0.1,
    });

    try {
      for await (const ev of queue) {
        yield ev;
      }
    } finally {
      input.signal?.removeEventListener("abort", onAbort);
      rl.close();
      await Promise.allSettled(inFlightTools);
      if (!child.killed && child.exitCode === null) {
        child.kill();
      }
    }
  }
}
