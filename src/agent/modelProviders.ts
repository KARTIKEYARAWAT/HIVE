import { isLoopbackHttpEndpoint } from "../config/settings.js";
import type {
  ModelGenerateOptions,
  ModelMessage,
  ModelProviderAdapter,
  ModelStreamChunk,
  ModelToolCall,
  ModelToolDeclaration,
} from "./types.js";

export interface ScriptedMockTurn {
  readonly text?: string;
  readonly toolCalls?: readonly {
    readonly name: string;
    readonly args: Record<string, unknown>;
  }[];
  readonly delayMs?: number;
  readonly errorMessage?: string;
}

interface OllamaWireMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_calls?: Array<{
    type?: "function";
    function: {
      name: string;
      arguments: Record<string, unknown> | string;
    };
  }>;
  tool_name?: string;
}

function unwrapSchemaWrapper(value: unknown): unknown {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const keyCount = Object.keys(obj).length;
    if ("value" in obj && keyCount <= 3) {
      return obj["value"];
    }
    if ("default" in obj && typeof obj["type"] === "string") {
      return obj["default"];
    }
    if ("description" in obj && typeof obj["type"] === "string" && keyCount <= 3) {
      return obj["description"];
    }
  }
  return value;
}

function normalizeArgRecord(raw: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(raw)) {
    result[key] = unwrapSchemaWrapper(val);
  }
  return result;
}

export function safeParseToolArguments(
  raw: Record<string, unknown> | string | undefined
): { readonly ok: true; readonly args: Record<string, unknown> } | { readonly ok: false; readonly raw: string } {
  if (raw === undefined) {
    return { ok: true, args: {} };
  }
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    return { ok: true, args: normalizeArgRecord(raw) };
  }
  if (typeof raw === "string") {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        return { ok: true, args: normalizeArgRecord(parsed as Record<string, unknown>) };
      }
      return { ok: false, raw };
    } catch {
      return { ok: false, raw };
    }
  }
  return { ok: false, raw: String(raw) };
}

function splitTopLevelJsonObjects(input: string): string[] {
  const blocks: string[] = [];
  let depth = 0;
  let inString = false;
  let escaped = false;
  let start = -1;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) {
        start = i;
      }
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0 && start !== -1) {
        blocks.push(input.slice(start, i + 1));
        start = -1;
      } else if (depth < 0) {
        depth = 0;
        start = -1;
      }
    }
  }
  return blocks;
}

/**
 * Extracts structured tool calls when small local models emit JSON or NDJSON tool calls
 * in `message.content` instead of native Ollama `tool_calls`.
 */
export function tryExtractTextToolCalls(
  content: string,
  allowedToolNames: ReadonlySet<string>
): readonly ModelToolCall[] {
  const stripped = content
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  if (!stripped.startsWith("{") && !stripped.startsWith("[")) {
    return [];
  }

  const parsedItems: unknown[] = [];
  try {
    const whole: unknown = JSON.parse(stripped);
    if (Array.isArray(whole)) {
      parsedItems.push(...whole);
    } else {
      parsedItems.push(whole);
    }
  } catch {
    for (const block of splitTopLevelJsonObjects(stripped)) {
      try {
        parsedItems.push(JSON.parse(block));
      } catch {
        // Ignore unparseable fragment
      }
    }
  }

  const calls: ModelToolCall[] = [];
  for (let i = 0; i < parsedItems.length; i += 1) {
    const item = parsedItems[i];
    if (item === null || typeof item !== "object" || Array.isArray(item)) {
      continue;
    }
    const obj = item as Record<string, unknown>;
    const name = typeof obj["name"] === "string" ? obj["name"].trim() : "";
    if (!allowedToolNames.has(name)) {
      continue;
    }
    const rawArgs = obj["arguments"] ?? obj["args"] ?? obj["parameters"] ?? {};
    const parsedArgs = safeParseToolArguments(
      typeof rawArgs === "string" || (typeof rawArgs === "object" && rawArgs !== null)
        ? (rawArgs as Record<string, unknown> | string)
        : {}
    );
    calls.push({
      id: `txt_tc_${Date.now()}_${i}`,
      name,
      args: parsedArgs.ok ? parsedArgs.args : {},
    });
  }
  return calls;
}

export function toOllamaWireMessages(messages: readonly ModelMessage[]): OllamaWireMessage[] {
  return messages.map((msg) => ({
    role: msg.role,
    content: msg.content,
    ...(msg.toolName !== undefined ? { tool_name: msg.toolName } : {}),
    ...(msg.toolCalls && msg.toolCalls.length > 0
      ? {
          tool_calls: msg.toolCalls.map((tc) => ({
            type: "function" as const,
            function: {
              name: tc.name,
              arguments: tc.args,
            },
          })),
        }
      : {}),
  }));
}

export function toOllamaToolSpecs(tools: readonly ModelToolDeclaration[]) {
  return tools.map((tool) => ({
    type: "function" as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parametersJsonSchema,
    },
  }));
}

export class OllamaModelProvider implements ModelProviderAdapter {
  readonly providerKind = "ollama" as const;
  readonly modelName: string;
  private readonly endpoint: string;
  private readonly allowRemoteEndpoint: boolean;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: {
    readonly endpoint: string;
    readonly allowRemoteEndpoint?: boolean;
    readonly model: string;
    readonly timeoutMs?: number;
    readonly fetchImpl?: typeof fetch;
  }) {
    this.endpoint = options.endpoint.replace(/\/+$/, "");
    this.allowRemoteEndpoint = options.allowRemoteEndpoint === true;
    this.modelName = options.model;
    this.timeoutMs = options.timeoutMs ?? 45_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async *generate(options: ModelGenerateOptions): AsyncIterable<ModelStreamChunk> {
    if (options.signal?.aborted) {
      yield { type: "error", code: "CANCELLED", message: "Generation cancelled before request." };
      return;
    }
    if (!this.allowRemoteEndpoint && !isLoopbackHttpEndpoint(this.endpoint)) {
      yield {
        type: "error",
        code: "REMOTE_ENDPOINT_BLOCKED",
        message:
          "Blocked non-loopback Ollama endpoint under local-first policy. Use 127.0.0.1/localhost or enable hive.llm.allowRemoteEndpoint.",
      };
      return;
    }

    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(), this.timeoutMs);
    const onExternalAbort = (): void => timeoutController.abort();
    options.signal?.addEventListener("abort", onExternalAbort, { once: true });

    const tools = options.tools ?? [];
    const allowedNames = new Set(tools.map((t) => t.name));
    const stream = options.stream ?? true;

    try {
      const response = await this.fetchImpl(`${this.endpoint}/api/chat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: this.modelName,
          messages: toOllamaWireMessages(options.messages),
          tools: toOllamaToolSpecs(tools),
          stream,
          options: {
            temperature: options.temperature ?? 0.1,
            num_ctx: 8192,
          },
        }),
        signal: timeoutController.signal,
      });

      if (!response.ok) {
        const bodyText = await response.text().catch(() => "");
        yield {
          type: "error",
          code: `OLLAMA_HTTP_${response.status}`,
          message: `Ollama returned HTTP ${response.status}${bodyText ? `: ${bodyText.slice(0, 200)}` : "."}`,
        };
        return;
      }

      if (!stream) {
        let json: {
          message?: OllamaWireMessage;
          prompt_eval_count?: number;
          eval_count?: number;
        };
        try {
          json = (await response.json()) as {
            message?: OllamaWireMessage;
            prompt_eval_count?: number;
            eval_count?: number;
          };
        } catch {
          yield {
            type: "error",
            code: "OLLAMA_MALFORMED_JSON",
            message: "Ollama returned malformed JSON in non-streaming response.",
          };
          return;
        }
        const content = json.message?.content ?? "";
        const nativeCalls: ModelToolCall[] = [];
        for (let index = 0; index < (json.message?.tool_calls ?? []).length; index += 1) {
          const tc = json.message!.tool_calls![index]!;
          if (!allowedNames.has(tc.function.name)) {
            continue;
          }
          const parsedArgs = safeParseToolArguments(tc.function.arguments);
          nativeCalls.push({
            id: `ollama_tc_${Date.now()}_${index}`,
            name: tc.function.name,
            args: parsedArgs.ok
              ? parsedArgs.args
              : { __malformedToolArguments: parsedArgs.raw },
          });
        }
        const toolCalls =
          nativeCalls.length > 0 ? nativeCalls : tryExtractTextToolCalls(content, allowedNames);
        yield {
          type: "done",
          text: toolCalls.length > 0 && nativeCalls.length === 0 ? "" : content,
          toolCalls,
          promptTokens: json.prompt_eval_count ?? 0,
          completionTokens: json.eval_count ?? 0,
        };
        return;
      }

      if (!response.body) {
        yield { type: "error", code: "EMPTY_STREAM", message: "Ollama returned an empty stream body." };
        return;
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let fullText = "";
      const collectedNativeCalls: ModelToolCall[] = [];
      let promptTokens = 0;
      let completionTokens = 0;

      const processStreamLine = (line: string): ModelStreamChunk | null => {
        if (line.trim() === "") {
          return null;
        }
        let chunk: {
          message?: OllamaWireMessage;
          done?: boolean;
          prompt_eval_count?: number;
          eval_count?: number;
        };
        try {
          chunk = JSON.parse(line) as {
            message?: OllamaWireMessage;
            done?: boolean;
            prompt_eval_count?: number;
            eval_count?: number;
          };
        } catch {
          return {
            type: "error",
            code: "OLLAMA_MALFORMED_JSON",
            message: `Ollama returned malformed NDJSON stream chunk: ${line.slice(0, 120)}`,
          };
        }
        if (chunk.message?.tool_calls) {
          for (let i = 0; i < chunk.message.tool_calls.length; i += 1) {
            const tc = chunk.message.tool_calls[i]!;
            if (!allowedNames.has(tc.function.name)) {
              continue;
            }
            const parsedArgs = safeParseToolArguments(tc.function.arguments);
            collectedNativeCalls.push({
              id: `ollama_tc_${Date.now()}_${collectedNativeCalls.length + i}`,
              name: tc.function.name,
              args: parsedArgs.ok
                ? parsedArgs.args
                : { __malformedToolArguments: parsedArgs.raw },
            });
          }
        }
        if (chunk.done) {
          promptTokens = chunk.prompt_eval_count ?? 0;
          completionTokens = chunk.eval_count ?? 0;
        }
        if (chunk.message?.content) {
          fullText += chunk.message.content;
          return { type: "text_delta", text: chunk.message.content };
        }
        return null;
      };

      while (true) {
        if (options.signal?.aborted) {
          await reader.cancel().catch(() => undefined);
          yield { type: "error", code: "CANCELLED", message: "Generation cancelled during streaming." };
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
          const out = processStreamLine(line);
          if (out?.type === "error") {
            await reader.cancel().catch(() => undefined);
            yield out;
            return;
          }
          if (out) {
            yield out;
          }
        }
      }

      if (buffer.trim() !== "") {
        const trailing = processStreamLine(buffer);
        if (trailing?.type === "error") {
          yield trailing;
          return;
        }
        if (trailing) {
          yield trailing;
        }
      }

      const finalToolCalls =
        collectedNativeCalls.length > 0
          ? collectedNativeCalls
          : tryExtractTextToolCalls(fullText, allowedNames);

      yield {
        type: "done",
        text: finalToolCalls.length > 0 && collectedNativeCalls.length === 0 ? "" : fullText,
        toolCalls: finalToolCalls,
        promptTokens,
        completionTokens,
      };
    } catch (error) {
      if (options.signal?.aborted) {
        yield { type: "error", code: "CANCELLED", message: "Generation cancelled by caller." };
        return;
      }
      if (timeoutController.signal.aborted) {
        yield {
          type: "error",
          code: "TIMEOUT",
          message: `Ollama request timed out after ${this.timeoutMs}ms.`,
        };
        return;
      }
      yield {
        type: "error",
        code: "OLLAMA_UNREACHABLE",
        message: error instanceof Error ? error.message : String(error),
      };
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onExternalAbort);
    }
  }
}

export class MockModelProvider implements ModelProviderAdapter {
  readonly providerKind = "mock" as const;
  readonly modelName: string;
  private readonly turns: readonly ScriptedMockTurn[];
  private turnIndex = 0;

  constructor(turns: readonly ScriptedMockTurn[], modelName = "mock-hive-local") {
    this.turns = turns;
    this.modelName = modelName;
  }

  getScriptedTurns(): readonly ScriptedMockTurn[] {
    return this.turns;
  }

  async *generate(options: ModelGenerateOptions): AsyncIterable<ModelStreamChunk> {
    if (options.signal?.aborted) {
      yield { type: "error", code: "CANCELLED", message: "Mock generation cancelled." };
      return;
    }
    const turn = this.turns[Math.min(this.turnIndex, Math.max(0, this.turns.length - 1))];
    this.turnIndex += 1;

    if (!turn) {
      yield {
        type: "done",
        text: "No scripted mock response configured.",
        toolCalls: [],
        promptTokens: 0,
        completionTokens: 0,
      };
      return;
    }

    if (turn.delayMs && turn.delayMs > 0) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, turn.delayMs);
        options.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true }
        );
      });
      if (options.signal?.aborted) {
        yield { type: "error", code: "CANCELLED", message: "Mock generation aborted during delay." };
        return;
      }
    }

    if (turn.errorMessage !== undefined) {
      yield { type: "error", code: "MOCK_MODEL_ERROR", message: turn.errorMessage };
      return;
    }

    const text = turn.text ?? "";
    if (options.stream !== false && text.length > 0) {
      const splitPoint = Math.ceil(text.length / 2);
      yield { type: "text_delta", text: text.slice(0, splitPoint) };
      if (options.signal?.aborted) {
        yield { type: "error", code: "CANCELLED", message: "Mock generation aborted mid-stream." };
        return;
      }
      if (splitPoint < text.length) {
        yield { type: "text_delta", text: text.slice(splitPoint) };
      }
    }

    const toolCalls: ModelToolCall[] = (turn.toolCalls ?? []).map((tc, index) => ({
      id: `mock_tc_${this.turnIndex}_${index}`,
      name: tc.name,
      args: tc.args,
    }));

    yield {
      type: "done",
      text,
      toolCalls,
      promptTokens: 32,
      completionTokens: Math.max(8, Math.ceil(text.length / 4)),
    };
  }
}
