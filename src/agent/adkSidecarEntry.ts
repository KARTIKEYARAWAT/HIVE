import * as readline from "node:readline";
import {
  BaseLlm,
  FunctionNode,
  FunctionTool,
  InMemoryRunner,
  LlmAgent,
  StreamingMode,
  Workflow,
  getFunctionCalls,
  isFinalResponse,
  stringifyContent,
  type LlmRequest,
  type LlmResponse,
} from "@google/adk";
import { z } from "zod";
import { isLoopbackHttpEndpoint } from "../config/settings.js";
import {
  safeParseToolArguments,
  toOllamaToolSpecs,
  tryExtractTextToolCalls,
} from "./modelProviders.js";
import type {
  ModelMessage,
  ModelToolDeclaration,
  SidecarInboundCommand,
  SidecarOutboundEvent,
} from "./types.js";

function emitEvent(event: SidecarOutboundEvent): void {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}

function adkRequestToMessages(req: LlmRequest): ModelMessage[] {
  const messages: ModelMessage[] = [];
  const sys = req.config?.systemInstruction;
  if (typeof sys === "string" && sys.trim() !== "") {
    messages.push({ role: "system", content: sys });
  } else if (sys && typeof sys === "object" && "parts" in sys && Array.isArray(sys.parts)) {
    const sysText = sys.parts
      .map((part) => ("text" in part && typeof part.text === "string" ? part.text : ""))
      .join("\n")
      .trim();
    if (sysText.length > 0) {
      messages.push({ role: "system", content: sysText });
    }
  }

  for (const content of req.contents) {
    const role = content.role === "model" ? "assistant" : "user";
    const parts = content.parts ?? [];
    const textChunks: string[] = [];
    const toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }> = [];
    const toolResponses: Array<{ name: string; response: unknown }> = [];

    for (const part of parts) {
      if (typeof part.text === "string" && part.text.length > 0) {
        textChunks.push(part.text);
      }
      if (part.functionCall?.name) {
        toolCalls.push({
          id: part.functionCall.id ?? `fc_${Date.now()}`,
          name: part.functionCall.name,
          args: (part.functionCall.args ?? {}) as Record<string, unknown>,
        });
      }
      if (part.functionResponse?.name) {
        toolResponses.push({
          name: part.functionResponse.name,
          response: part.functionResponse.response ?? {},
        });
      }
    }

    if (toolResponses.length > 0) {
      for (const tr of toolResponses) {
        messages.push({
          role: "tool",
          toolName: tr.name,
          content: typeof tr.response === "string" ? tr.response : JSON.stringify(tr.response),
        });
      }
    } else if (toolCalls.length > 0) {
      messages.push({
        role: "assistant",
        content: textChunks.join("\n"),
        toolCalls,
      });
    } else if (textChunks.length > 0) {
      messages.push({ role, content: textChunks.join("\n") });
    }
  }

  return messages;
}

class SidecarOllamaAdkLlm extends BaseLlm {
  private readonly endpoint: string;
  private readonly allowRemoteEndpoint: boolean;
  private readonly timeoutMs: number;
  private readonly temperature: number;
  private readonly toolDecls: readonly ModelToolDeclaration[];
  private readonly shouldAllowTools: () => boolean;
  private readonly onLlmCall: () => void;

  constructor(options: {
    endpoint: string;
    allowRemoteEndpoint?: boolean;
    model: string;
    timeoutMs: number;
    temperature: number;
    toolDecls: readonly ModelToolDeclaration[];
    shouldAllowTools: () => boolean;
    onLlmCall: () => void;
  }) {
    super({ model: options.model });
    this.endpoint = options.endpoint.replace(/\/+$/, "");
    this.allowRemoteEndpoint = options.allowRemoteEndpoint === true;
    this.timeoutMs = options.timeoutMs;
    this.temperature = options.temperature;
    this.toolDecls = options.toolDecls;
    this.shouldAllowTools = options.shouldAllowTools;
    this.onLlmCall = options.onLlmCall;
  }

  async *generateContentAsync(
    llmRequest: LlmRequest,
    stream = false,
    abortSignal?: AbortSignal
  ): AsyncGenerator<LlmResponse, void> {
    if (abortSignal?.aborted) {
      yield { interrupted: true, errorCode: "CANCELLED", errorMessage: "Cancelled before LLM call." };
      return;
    }
    if (!this.allowRemoteEndpoint && !isLoopbackHttpEndpoint(this.endpoint)) {
      yield {
        errorCode: "REMOTE_ENDPOINT_BLOCKED",
        errorMessage:
          "Blocked non-loopback Ollama endpoint under local-first policy. Use 127.0.0.1/localhost or enable hive.llm.allowRemoteEndpoint.",
      };
      return;
    }

    this.onLlmCall();
    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(), this.timeoutMs);
    const onAbort = (): void => timeoutController.abort();
    abortSignal?.addEventListener("abort", onAbort, { once: true });

    const messages = adkRequestToMessages(llmRequest).map((m) => ({
      role: m.role,
      content: m.content,
      ...(m.toolName !== undefined ? { tool_name: m.toolName } : {}),
      ...(m.toolCalls && m.toolCalls.length > 0
        ? {
            tool_calls: m.toolCalls.map((tc) => ({
              type: "function" as const,
              function: { name: tc.name, arguments: tc.args },
            })),
          }
        : {}),
    }));

    const allowToolsThisTurn = this.shouldAllowTools();
    const activeTools = allowToolsThisTurn ? toOllamaToolSpecs(this.toolDecls) : [];
    const allowedNames = new Set(allowToolsThisTurn ? this.toolDecls.map((t) => t.name) : []);
    if (!allowToolsThisTurn) {
      messages.push({
        role: "system",
        content: "Tool budget reached. Provide your concise final answer grounded strictly in the already retrieved evidence, without requesting tools.",
      });
    }

    try {
      const response = await fetch(`${this.endpoint}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: this.model,
          messages,
          ...(activeTools.length > 0 ? { tools: activeTools } : {}),
          stream,
          options: { temperature: this.temperature, num_ctx: 8192 },
        }),
        signal: timeoutController.signal,
      });

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        yield {
          errorCode: `OLLAMA_HTTP_${response.status}`,
          errorMessage: `Ollama HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : "."}`,
        };
        return;
      }

      if (!stream) {
        const json = (await response.json()) as {
          message?: {
            content?: string;
            tool_calls?: Array<{ function: { name: string; arguments: Record<string, unknown> | string } }>;
          };
          prompt_eval_count?: number;
          eval_count?: number;
        };
        const content = json.message?.content ?? "";
        const nativeCalls = json.message?.tool_calls ?? [];
        const parts: Array<Record<string, unknown>> = [];

        if (nativeCalls.length > 0) {
          if (content.length > 0) {
            parts.push({ text: content });
          }
          nativeCalls.forEach((tc, i) => {
            if (!allowedNames.has(tc.function.name)) {
              return;
            }
            const parsed = safeParseToolArguments(tc.function.arguments);
            parts.push({
              functionCall: {
                id: `ollama_fc_${Date.now()}_${i}`,
                name: tc.function.name,
                args: parsed.ok
                  ? parsed.args
                  : { __malformedToolArguments: parsed.raw },
              },
            });
          });
        } else {
          const textCalls = tryExtractTextToolCalls(content, allowedNames);
          if (textCalls.length > 0) {
            textCalls.forEach((tc, i) => {
              parts.push({
                functionCall: {
                  id: `ollama_txt_fc_${Date.now()}_${i}`,
                  name: tc.name,
                  args: tc.args,
                },
              });
            });
          } else if (content.length > 0) {
            parts.push({ text: content });
          }
        }

        yield {
          content: { role: "model", parts: parts as never },
          turnComplete: true,
          usageMetadata: {
            promptTokenCount: json.prompt_eval_count ?? 0,
            candidatesTokenCount: json.eval_count ?? 0,
            totalTokenCount: (json.prompt_eval_count ?? 0) + (json.eval_count ?? 0),
          },
        };
        return;
      }

      if (!response.body) {
        yield { errorCode: "EMPTY_STREAM", errorMessage: "Ollama returned empty stream." };
        return;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let fullText = "";
      const collectedNative: Array<Record<string, unknown>> = [];

      const processLine = (line: string): LlmResponse | null => {
        if (line.trim() === "") {
          return null;
        }
        let chunk: {
          message?: {
            content?: string;
            tool_calls?: Array<{ function: { name: string; arguments: Record<string, unknown> | string } }>;
          };
          done?: boolean;
          prompt_eval_count?: number;
          eval_count?: number;
        };
        try {
          chunk = JSON.parse(line) as {
            message?: {
              content?: string;
              tool_calls?: Array<{ function: { name: string; arguments: Record<string, unknown> | string } }>;
            };
            done?: boolean;
            prompt_eval_count?: number;
            eval_count?: number;
          };
        } catch {
          return {
            errorCode: "OLLAMA_MALFORMED_JSON",
            errorMessage: `Ollama returned malformed NDJSON stream chunk: ${line.slice(0, 120)}`,
          };
        }
        if (chunk.message?.tool_calls) {
          chunk.message.tool_calls.forEach((tc, i) => {
            if (!allowedNames.has(tc.function.name)) {
              return;
            }
            const parsed = safeParseToolArguments(tc.function.arguments);
            collectedNative.push({
              functionCall: {
                id: `ollama_fc_${Date.now()}_${collectedNative.length + i}`,
                name: tc.function.name,
                args: parsed.ok
                  ? parsed.args
                  : { __malformedToolArguments: parsed.raw },
              },
            });
          });
        }
        if (chunk.done) {
          const finalParts: Array<Record<string, unknown>> = [];
          if (chunk.message?.content) {
            fullText += chunk.message.content;
          }
          const textFallback =
            collectedNative.length === 0 ? tryExtractTextToolCalls(fullText, allowedNames) : [];
          if (textFallback.length > 0) {
            textFallback.forEach((tc, i) => {
              finalParts.push({
                functionCall: { id: `ollama_txt_${Date.now()}_${i}`, name: tc.name, args: tc.args },
              });
            });
          } else {
            if (fullText.length > 0) {
              finalParts.push({ text: fullText });
            }
            finalParts.push(...collectedNative);
          }
          return {
            content: { role: "model", parts: finalParts as never },
            partial: false,
            turnComplete: true,
            usageMetadata: {
              promptTokenCount: chunk.prompt_eval_count ?? 0,
              candidatesTokenCount: chunk.eval_count ?? 0,
              totalTokenCount: (chunk.prompt_eval_count ?? 0) + (chunk.eval_count ?? 0),
            },
          };
        }
        if (chunk.message?.content) {
          fullText += chunk.message.content;
          return {
            content: { role: "model", parts: [{ text: chunk.message.content }] },
            partial: true,
          };
        }
        return null;
      };

      let finalTurnYielded = false;
      while (true) {
        if (abortSignal?.aborted) {
          await reader.cancel().catch(() => undefined);
          yield { interrupted: true, errorCode: "CANCELLED", errorMessage: "Cancelled mid-stream." };
          return;
        }
        const { value, done } = await reader.read();
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          const out = processLine(line);
          if (out) {
            if (out.errorCode) {
              await reader.cancel().catch(() => undefined);
              yield out;
              return;
            }
            if (out.turnComplete) {
              finalTurnYielded = true;
            }
            yield out;
          }
        }
      }

      if (buffer.trim() !== "") {
        const trailing = processLine(buffer);
        if (trailing) {
          if (trailing.errorCode) {
            yield trailing;
            return;
          }
          if (trailing.turnComplete) {
            finalTurnYielded = true;
          }
          yield trailing;
        }
      }

      if (!finalTurnYielded) {
        const finalParts: Array<Record<string, unknown>> = [];
        const textFallback =
          collectedNative.length === 0 ? tryExtractTextToolCalls(fullText, allowedNames) : [];
        if (textFallback.length > 0) {
          textFallback.forEach((tc, i) => {
            finalParts.push({
              functionCall: { id: `ollama_txt_${Date.now()}_${i}`, name: tc.name, args: tc.args },
            });
          });
        } else {
          if (fullText.length > 0) {
            finalParts.push({ text: fullText });
          }
          finalParts.push(...collectedNative);
        }
        yield {
          content: { role: "model", parts: finalParts as never },
          partial: false,
          turnComplete: true,
        };
      }
    } catch (error) {
      if (abortSignal?.aborted) {
        yield { interrupted: true, errorCode: "CANCELLED", errorMessage: "Cancelled." };
        return;
      }
      if (timeoutController.signal.aborted) {
        yield {
          errorCode: "TIMEOUT",
          errorMessage: `Ollama request timed out after ${this.timeoutMs}ms.`,
        };
        return;
      }
      yield {
        errorCode: "OLLAMA_UNREACHABLE",
        errorMessage: error instanceof Error ? error.message : String(error),
      };
    } finally {
      clearTimeout(timer);
      abortSignal?.removeEventListener("abort", onAbort);
    }
  }

  async connect(): Promise<never> {
    throw new Error("Live bidi connection is unused in local HIVE investigations.");
  }
}

class SidecarMockAdkLlm extends BaseLlm {
  private readonly turns: readonly {
    readonly text?: string;
    readonly toolCalls?: readonly { readonly name: string; readonly args: Record<string, unknown> }[];
    readonly delayMs?: number;
    readonly errorMessage?: string;
  }[];
  private turnIdx = 0;
  private readonly onLlmCall: () => void;

  constructor(options: {
    model: string;
    turns: readonly {
      readonly text?: string;
      readonly toolCalls?: readonly { readonly name: string; readonly args: Record<string, unknown> }[];
      readonly delayMs?: number;
      readonly errorMessage?: string;
    }[];
    onLlmCall: () => void;
  }) {
    super({ model: options.model });
    this.turns = options.turns;
    this.onLlmCall = options.onLlmCall;
  }

  async *generateContentAsync(
    _llmRequest: LlmRequest,
    stream = false,
    abortSignal?: AbortSignal
  ): AsyncGenerator<LlmResponse, void> {
    if (abortSignal?.aborted) {
      yield { interrupted: true, errorCode: "CANCELLED", errorMessage: "Mock ADK aborted." };
      return;
    }
    this.onLlmCall();
    const turn = this.turns[Math.min(this.turnIdx, Math.max(0, this.turns.length - 1))];
    this.turnIdx += 1;

    if (!turn) {
      yield {
        content: { role: "model", parts: [{ text: "No mock ADK response." }] },
        turnComplete: true,
      };
      return;
    }

    if (turn.delayMs && turn.delayMs > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, turn.delayMs);
        abortSignal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true }
        );
      });
      if (abortSignal?.aborted) {
        yield { interrupted: true, errorCode: "CANCELLED", errorMessage: "Mock ADK cancelled." };
        return;
      }
    }

    if (turn.errorMessage !== undefined) {
      yield { errorCode: "MOCK_MODEL_ERROR", errorMessage: turn.errorMessage };
      return;
    }

    const parts: Array<Record<string, unknown>> = [];
    if (turn.toolCalls) {
      turn.toolCalls.forEach((tc, i) => {
        parts.push({
          functionCall: { id: `mock_fc_${this.turnIdx}_${i}`, name: tc.name, args: tc.args },
        });
      });
    }
    const text = turn.text ?? "";
    if (stream && text.length > 0) {
      const mid = Math.ceil(text.length / 2);
      yield { content: { role: "model", parts: [{ text: text.slice(0, mid) }] }, partial: true };
      if (abortSignal?.aborted) {
        yield { interrupted: true, errorCode: "CANCELLED", errorMessage: "Cancelled mid-stream." };
        return;
      }
      if (mid < text.length) {
        yield { content: { role: "model", parts: [{ text: text.slice(mid) }] }, partial: true };
      }
    }
    if (text.length > 0) {
      parts.push({ text });
    }
    yield {
      content: { role: "model", parts: parts as never },
      partial: false,
      turnComplete: true,
    };
  }

  async connect(): Promise<never> {
    throw new Error("Live connection unused.");
  }
}

const pendingToolRequests = new Map<
  string,
  {
    readonly resolve: (result: { ok: boolean; data: Record<string, unknown> }) => void;
    readonly reject: (err: Error) => void;
  }
>();

const activeAbortControllers = new Map<string, AbortController>();
let toolReqSeq = 0;

function invokeHostTool(
  toolName: string,
  args: Record<string, unknown>,
  signal?: AbortSignal
): Promise<{ ok: boolean; data: Record<string, unknown> }> {
  if (signal?.aborted) {
    return Promise.resolve({ ok: false, data: { error: "Aborted before host tool RPC." } });
  }
  toolReqSeq += 1;
  const requestId = `rpc_${Date.now()}_${toolReqSeq}`;
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      pendingToolRequests.delete(requestId);
      resolve({ ok: false, data: { error: "Tool call cancelled by abort signal." } });
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    pendingToolRequests.set(requestId, {
      resolve: (res) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(res);
      },
      reject: (err) => {
        signal?.removeEventListener("abort", onAbort);
        reject(err);
      },
    });
    emitEvent({ type: "tool_call_request", requestId, toolName, args });
  });
}

async function handleRunCommand(
  cmd: Extract<SidecarInboundCommand, { type: "run" }>
): Promise<void> {
  const abortController = new AbortController();
  activeAbortControllers.set(cmd.runId, abortController);
  let llmCallsCount = 0;
  let toolCallsCount = 0;

  try {
    const adkModel =
      cmd.modelConfig.provider === "ollama"
        ? new SidecarOllamaAdkLlm({
            endpoint: cmd.modelConfig.endpoint,
            allowRemoteEndpoint: cmd.modelConfig.allowRemoteEndpoint === true,
            model: cmd.modelConfig.model,
            timeoutMs: cmd.modelConfig.timeoutMs,
            temperature: cmd.temperature,
            toolDecls: cmd.tools,
            shouldAllowTools: () => llmCallsCount < cmd.maxSteps - 1 && toolCallsCount < cmd.maxToolCalls,
            onLlmCall: () => {
              llmCallsCount += 1;
            },
          })
        : new SidecarMockAdkLlm({
            model: cmd.modelConfig.model,
            turns: cmd.modelConfig.scriptedTurns,
            onLlmCall: () => {
              llmCallsCount += 1;
            },
          });

    const adkTools = cmd.tools.map(
      (decl) =>
        new FunctionTool({
          name: decl.name,
          description: decl.description,
          // Accept flexible object input in ADK while host HiveToolRegistry enforces strict per-tool Zod validation.
          parameters: z.object({}).catchall(z.unknown()).describe(decl.description),
          execute: async (input) => {
            if (abortController.signal.aborted) {
              return { error: "Cancelled during execution." };
            }
            if (toolCallsCount >= cmd.maxToolCalls) {
              return {
                error: `Reached tool-call limit (${cmd.maxToolCalls}); conclude using collected evidence.`,
              };
            }
            toolCallsCount += 1;
            const res = await invokeHostTool(
              decl.name,
              (input ?? {}) as Record<string, unknown>,
              abortController.signal
            );
            return res.data;
          },
        })
    );

    const leadAgent = new LlmAgent({
      name: "hive_code_investigator",
      model: adkModel,
      instruction: cmd.systemInstruction,
      tools: adkTools,
    });

    // Stage 1 uses ADK Workflow + FunctionNode to validate the stage plan deterministically,
    // followed by running the ADK LlmAgent through InMemoryRunner with streaming & abort control.
    const planWorkflow = new Workflow({
      name: `hive_wf_${cmd.workflow.id}`,
      edges: [
        [
          "START",
          new FunctionNode("prepare_stage_plan", async (ctx, input) => {
            ctx.state.set("workflowId", cmd.workflow.id);
            ctx.state.set("stages", cmd.workflow.stages.map((s) => s.id));
            return { ok: true, workflowId: cmd.workflow.id, query: input };
          }),
        ],
      ],
    });

    if (cmd.workflow.stages.length > 0) {
      emitEvent({
        type: "workflow_stage",
        stageId: cmd.workflow.stages[0]!.id,
        title: cmd.workflow.stages[0]!.title,
      });
    }

    const wfRunner = new InMemoryRunner({ agent: planWorkflow, appName: "hive-adk-workflow" });
    const wfSession = await wfRunner.sessionService.createSession({
      appName: "hive-adk-workflow",
      userId: "hive-user",
    });
    for await (const _wfEv of wfRunner.runAsync({
      userId: "hive-user",
      sessionId: wfSession.id,
      newMessage: { role: "user", parts: [{ text: cmd.query }] },
      abortSignal: abortController.signal,
    })) {
      if (abortController.signal.aborted) {
        break;
      }
    }
    await wfRunner.close();

    if (abortController.signal.aborted) {
      emitEvent({ type: "cancelled", reason: "Investigation cancelled before agent reasoning." });
      return;
    }

    if (cmd.workflow.stages.length > 1) {
      emitEvent({
        type: "workflow_stage",
        stageId: cmd.workflow.stages[1]!.id,
        title: cmd.workflow.stages[1]!.title,
      });
    }

    const runner = new InMemoryRunner({ agent: leadAgent, appName: "hive-adk-agent" });
    const session = await runner.sessionService.createSession({
      appName: "hive-adk-agent",
      userId: "hive-user",
    });

    let finalText = "";
    let observedError: { code: string; message: string } | null = null;
    let streamedChunks = false;

    for await (const ev of runner.runAsync({
      userId: "hive-user",
      sessionId: session.id,
      newMessage: { role: "user", parts: [{ text: cmd.query }] },
      runConfig: { streamingMode: StreamingMode.SSE },
      abortSignal: abortController.signal,
    })) {
      if (abortController.signal.aborted || ev.interrupted) {
        await runner.close();
        emitEvent({ type: "cancelled", reason: "Investigation cancelled during execution." });
        return;
      }
      if (ev.errorCode && ev.errorMessage) {
        observedError = { code: ev.errorCode, message: ev.errorMessage };
        break;
      }
      const fCalls = getFunctionCalls(ev);
      if (fCalls.length === 0) {
        if (ev.partial) {
          const piece = stringifyContent(ev);
          if (piece.length > 0) {
            streamedChunks = true;
            emitEvent({ type: "text_delta", text: piece });
          }
        } else if (isFinalResponse(ev)) {
          const text = stringifyContent(ev);
          if (text.length > 0) {
            finalText = text;
          }
        }
      }
    }

    await runner.close();

    if (abortController.signal.aborted) {
      emitEvent({ type: "cancelled", reason: "Investigation aborted." });
      return;
    }
    if (observedError !== null) {
      emitEvent({
        type: "failed",
        code: observedError.code,
        message: observedError.message,
      });
      return;
    }
    if (!streamedChunks && finalText.length > 0) {
      emitEvent({ type: "text_delta", text: finalText });
    }
    emitEvent({
      type: "completed",
      finalText,
      toolCallsCount,
      llmCallsCount,
    });
  } catch (error) {
    if (abortController.signal.aborted) {
      emitEvent({ type: "cancelled", reason: "Investigation cancelled." });
      return;
    }
    emitEvent({
      type: "failed",
      code: "SIDECAR_RUNTIME_ERROR",
      message: error instanceof Error ? error.message : String(error),
    });
  } finally {
    activeAbortControllers.delete(cmd.runId);
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (line.trim() === "") {
    return;
  }
  let cmd: SidecarInboundCommand;
  try {
    cmd = JSON.parse(line) as SidecarInboundCommand;
  } catch (error) {
    emitEvent({
      type: "failed",
      code: "INVALID_SIDECAR_COMMAND",
      message: error instanceof Error ? error.message : "Failed to parse JSON command",
    });
    return;
  }

  if (cmd.type === "tool_result") {
    const pending = pendingToolRequests.get(cmd.requestId);
    if (pending) {
      pendingToolRequests.delete(cmd.requestId);
      pending.resolve({ ok: cmd.ok, data: cmd.data });
    }
    return;
  }

  if (cmd.type === "abort") {
    activeAbortControllers.get(cmd.runId)?.abort();
    for (const [reqId, pending] of pendingToolRequests.entries()) {
      pendingToolRequests.delete(reqId);
      pending.resolve({ ok: false, data: { error: "Aborted" } });
    }
    return;
  }

  if (cmd.type === "run") {
    void handleRunCommand(cmd);
  }
});

rl.on("close", () => {
  for (const ctrl of activeAbortControllers.values()) {
    ctrl.abort();
  }
  for (const [reqId, pending] of pendingToolRequests.entries()) {
    pendingToolRequests.delete(reqId);
    pending.reject(new Error("Sidecar stdin closed"));
  }
});
