import type {
  AgentExecutionStatus,
  AgentInvestigationState,
  AgentRuntimeKind,
  AgentTraceStep,
  InvestigationMode,
  NavigationOutcome,
  NavigationSourceReference,
  RetrievalEvidenceItem,
  ScannerSettings,
} from "../contracts/messages.js";
import type { Logger } from "../logging/logger.js";
import type { HybridRetriever } from "../retrieval/hybridRetriever.js";
import type { HiveIndexRepository } from "../storage/hiveIndexRepository.js";
import type { WorkspaceRoot } from "../workspace/types.js";

export interface ModelToolCall {
  readonly id: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
}

export interface ModelToolDeclaration {
  readonly name: string;
  readonly description: string;
  readonly parametersJsonSchema: Record<string, unknown>;
}

export type ModelMessageRole = "system" | "user" | "assistant" | "tool";

export interface ModelMessage {
  readonly role: ModelMessageRole;
  readonly content: string;
  readonly toolCalls?: readonly ModelToolCall[];
  readonly toolName?: string;
}

export interface ModelGenerateOptions {
  readonly messages: readonly ModelMessage[];
  readonly tools?: readonly ModelToolDeclaration[];
  readonly stream?: boolean;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly signal?: AbortSignal;
}

export type ModelStreamChunk =
  | { readonly type: "text_delta"; readonly text: string }
  | {
      readonly type: "done";
      readonly text: string;
      readonly toolCalls: readonly ModelToolCall[];
      readonly promptTokens: number;
      readonly completionTokens: number;
    }
  | {
      readonly type: "error";
      readonly code: string;
      readonly message: string;
    };

export interface ModelProviderAdapter {
  readonly providerKind: "ollama" | "mock";
  readonly modelName: string;
  generate(options: ModelGenerateOptions): AsyncIterable<ModelStreamChunk>;
}

export interface ToolPermissionPolicy {
  readonly allowNavigation: boolean;
  readonly maxFileLinesPerRead: number;
  readonly maxToolCallsPerRun: number;
  readonly allowedTools?: readonly string[];
}

export const DEFAULT_TOOL_PERMISSION_POLICY: ToolPermissionPolicy = {
  allowNavigation: false,
  maxFileLinesPerRead: 120,
  maxToolCallsPerRun: 8,
};

export interface SelectionContextSnapshot {
  readonly rootId?: string;
  readonly rootName?: string;
  readonly relativePath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly selectedText: string;
}

export type SelectionContextProvider = () => Promise<SelectionContextSnapshot | null>;

export type NavigateToLocationFn = (
  reference: NavigationSourceReference
) => Promise<NavigationOutcome>;

export interface ToolExecutionDeps {
  readonly retriever: HybridRetriever;
  readonly getRoots: () => readonly WorkspaceRoot[];
  readonly getScannerSettings: () => ScannerSettings;
  readonly getRepository: () => HiveIndexRepository | undefined;
  readonly getSelectedCode?: SelectionContextProvider;
  readonly openSourceLocation?: NavigateToLocationFn;
  readonly retrievePreviousInvestigation?: (query: string) => Promise<Record<string, unknown>>;
  readonly policy: ToolPermissionPolicy;
  readonly logger: Logger;
  readonly onEvidenceCollected?: (items: readonly RetrievalEvidenceItem[]) => void;
}

export interface ToolExecutionRecord {
  readonly toolName: string;
  readonly argsSummary: string;
  readonly ok: boolean;
  readonly deniedByPermission: boolean;
  readonly durationMs: number;
  readonly errorMessage?: string;
}

export interface RegisteredHiveTool {
  readonly name: string;
  readonly description: string;
  readonly parametersJsonSchema: Record<string, unknown>;
  execute(
    rawArgs: Record<string, unknown>,
    deps: ToolExecutionDeps,
    signal?: AbortSignal
  ): Promise<{ readonly ok: boolean; readonly data: Record<string, unknown>; readonly denied?: boolean }>;
}

export interface WorkflowStageSpec {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly recommendedTools: readonly string[];
}

export interface WorkflowDefinition {
  readonly id: string;
  readonly title: string;
  readonly stages: readonly WorkflowStageSpec[];
}

export type AgentRuntimeEvent =
  | { readonly type: "workflow_stage"; readonly stageId: string; readonly title: string }
  | { readonly type: "text_delta"; readonly text: string }
  | {
      readonly type: "tool_start";
      readonly callId: string;
      readonly toolName: string;
      readonly argsSummary: string;
    }
  | {
      readonly type: "tool_end";
      readonly callId: string;
      readonly toolName: string;
      readonly ok: boolean;
      readonly durationMs: number;
      readonly summary: string;
    }
  | {
      readonly type: "completed";
      readonly finalText: string;
      readonly toolCallsCount: number;
      readonly llmCallsCount: number;
    }
  | { readonly type: "cancelled"; readonly reason: string }
  | { readonly type: "failed"; readonly code: string; readonly message: string };

export interface AgentRuntimeRunInput {
  readonly runId: string;
  readonly query: string;
  readonly systemInstruction: string;
  readonly workflow: WorkflowDefinition;
  readonly maxSteps: number;
  readonly maxToolCalls: number;
  readonly temperature?: number;
  readonly signal?: AbortSignal;
}

export interface AgentRuntimeAdapter {
  readonly runtimeKind: AgentRuntimeKind;
  run(
    input: AgentRuntimeRunInput,
    executeTool: (
      toolName: string,
      args: Record<string, unknown>,
      signal?: AbortSignal
    ) => Promise<{ readonly ok: boolean; readonly data: Record<string, unknown> }>,
    toolDeclarations: readonly ModelToolDeclaration[]
  ): AsyncIterable<AgentRuntimeEvent>;
}

export type SidecarInboundCommand =
  | {
      readonly type: "run";
      readonly runId: string;
      readonly query: string;
      readonly systemInstruction: string;
      readonly workflow: WorkflowDefinition;
      readonly modelConfig:
        | {
            readonly provider: "ollama";
            readonly endpoint: string;
            readonly allowRemoteEndpoint?: boolean;
            readonly model: string;
            readonly timeoutMs: number;
          }
        | {
            readonly provider: "mock";
            readonly model: string;
            readonly scriptedTurns: readonly {
              readonly text?: string;
              readonly toolCalls?: readonly {
                readonly name: string;
                readonly args: Record<string, unknown>;
              }[];
              readonly delayMs?: number;
              readonly errorMessage?: string;
            }[];
          };
      readonly tools: readonly ModelToolDeclaration[];
      readonly maxSteps: number;
      readonly maxToolCalls: number;
      readonly temperature: number;
    }
  | {
      readonly type: "tool_result";
      readonly requestId: string;
      readonly ok: boolean;
      readonly data: Record<string, unknown>;
    }
  | {
      readonly type: "abort";
      readonly runId: string;
    };

export type SidecarOutboundEvent =
  | {
      readonly type: "tool_call_request";
      readonly requestId: string;
      readonly toolName: string;
      readonly args: Record<string, unknown>;
    }
  | {
      readonly type: "workflow_stage";
      readonly stageId: string;
      readonly title: string;
    }
  | {
      readonly type: "text_delta";
      readonly text: string;
    }
  | {
      readonly type: "completed";
      readonly finalText: string;
      readonly toolCallsCount: number;
      readonly llmCallsCount: number;
    }
  | {
      readonly type: "cancelled";
      readonly reason: string;
    }
  | {
      readonly type: "failed";
      readonly code: string;
      readonly message: string;
    };

export interface InvestigationRequestOptions {
  readonly query: string;
  readonly mode?: InvestigationMode;
  readonly runtime?: AgentRuntimeKind;
  readonly allowNavigation?: boolean;
  readonly onStateUpdate?: (state: AgentInvestigationState) => void;
  readonly signal?: AbortSignal;
}

export type {
  AgentExecutionStatus,
  AgentInvestigationState,
  AgentRuntimeKind,
  AgentTraceStep,
  InvestigationMode,
};
