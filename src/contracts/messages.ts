export const PROTOCOL_VERSION = 1 as const;

export type LogLevel = "debug" | "info" | "warn" | "error";

export type SupportedLanguage =
  | "java"
  | "javascript"
  | "typescript"
  | "jsx"
  | "tsx"
  | "python";

export type ScanState = "idle" | "scanning" | "ready" | "cancelled" | "error";

export type LlmProviderKind = "ollama" | "mock";

export type AgentRuntimeKind = "adk" | "direct";

export type InvestigationMode = "search" | "explain" | "investigate";

export type AgentExecutionStatus = "idle" | "running" | "completed" | "cancelled" | "failed";

export type AgentStepStatus = "running" | "completed" | "failed" | "cancelled";

export interface LlmSettings {
  readonly provider: LlmProviderKind;
  readonly endpoint: string;
  readonly allowRemoteEndpoint?: boolean;
  readonly model: string;
  readonly runtime: AgentRuntimeKind;
  readonly maxSteps: number;
  readonly maxToolCalls: number;
  readonly requestTimeoutMs: number;
}

export interface AgentTraceStep {
  readonly id: string;
  readonly kind: "routing" | "workflow" | "tool" | "model";
  readonly name: string;
  readonly status: AgentStepStatus;
  readonly summary: string;
  readonly durationMs?: number;
}

export interface AgentInvestigationState {
  readonly runId: string;
  readonly query: string;
  readonly mode: InvestigationMode;
  readonly runtime: AgentRuntimeKind;
  readonly status: AgentExecutionStatus;
  readonly workflowName: string | null;
  readonly modelText: string;
  readonly insufficientEvidence: boolean;
  readonly errorMessage: string | null;
  readonly steps: readonly AgentTraceStep[];
  readonly evidence: readonly RetrievalEvidenceItem[];
  readonly durationMs: number;
}

export type PersonalityMode =
  | "best_friend"
  | "roast"
  | "professional"
  | "senior_developer"
  | "teaching";

export type HumourLevel = "off" | "low" | "medium" | "high";

export interface PersonalityConfig {
  readonly mode: PersonalityMode;
  readonly humourLevel: HumourLevel;
}

export type ConversationRole = "user" | "assistant" | "system";

export type ConversationModality = "text" | "voice";

export interface ActiveEditorContextSummary {
  readonly rootId?: string;
  readonly rootName?: string;
  readonly relativePath: string | null;
  readonly cursorLine: number | null;
  readonly currentSymbol: {
    readonly name: string;
    readonly kind: string;
    readonly startLine: number;
    readonly endLine: number;
  } | null;
  readonly selectedCode: {
    readonly startLine: number;
    readonly endLine: number;
    readonly text: string;
  } | null;
}

export interface ConversationMessageRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly role: ConversationRole;
  readonly modality: ConversationModality;
  readonly content: string;
  readonly timestamp: string;
  readonly personalityMode: PersonalityMode;
  readonly mode: InvestigationMode;
  readonly evidence: readonly RetrievalEvidenceItem[];
  readonly status: "streaming" | "completed" | "cancelled" | "failed";
  readonly errorMessage: string | null;
}

export interface ConversationSessionSnapshot {
  readonly sessionId: string;
  readonly title: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly workspaceName: string;
  readonly activeEditorContext: ActiveEditorContextSummary | null;
  readonly pinnedFiles: readonly NavigationSourceReference[];
  readonly personality: PersonalityConfig;
  readonly lastInvestigationSummary: string | null;
  readonly lastInvestigationStatus: AgentExecutionStatus | null;
  readonly isRunning: boolean;
  readonly statusMessage: string | null;
  readonly humourSuppressedReason: string | null;
  readonly messages: readonly ConversationMessageRecord[];
}

export interface ConversationSummaryItem {
  readonly sessionId: string;
  readonly title: string;
  readonly updatedAt: string;
  readonly messageCount: number;
  readonly personalityMode: PersonalityMode;
}

export interface ScannerSettings {
  readonly includePatterns: readonly string[];
  readonly excludePatterns: readonly string[];
  readonly maxFileSizeKb: number;
  readonly concurrency: number;
  readonly debounceMs: number;
}

export interface HiveSettings {
  readonly logLevel: LogLevel;
  readonly autoRefreshOnFocus: boolean;
  readonly scanner: ScannerSettings;
  readonly llm?: LlmSettings;
  readonly personality?: PersonalityConfig;
}

export interface WorkspaceFolderSummary {
  readonly name: string;
  readonly uri: string;
}

export interface DiscoveredFilePreview {
  readonly relativePath: string;
  readonly rootName: string;
  readonly language: SupportedLanguage;
  readonly sizeBytes: number;
}

export interface WorkspaceScanSummary {
  readonly state: ScanState;
  readonly filesDiscovered: number;
  readonly filesProcessed: number;
  readonly filesExcluded: number;
  readonly sensitiveExcluded: number;
  readonly oversizedExcluded: number;
  readonly errorCount: number;
  readonly durationMs: number;
  readonly languageCounts: Readonly<Record<SupportedLanguage, number>>;
  readonly lastScanAt: string | null;
  readonly sampleFiles: readonly DiscoveredFilePreview[];
}

export interface WorkspaceStatus {
  readonly workspaceName: string;
  readonly folderCount: number;
  readonly folders: readonly WorkspaceFolderSummary[];
  readonly extensionVersion: string;
  readonly phase: string;
  readonly updatedAt: string;
  readonly scanSummary: WorkspaceScanSummary | null;
}

export interface PlannedCapability {
  readonly id: string;
  readonly name: string;
  readonly phase: string;
  readonly status: "active" | "planned";
  readonly description: string;
}

export interface DiagnosticEvent {
  readonly id: string;
  readonly timestamp: string;
  readonly level: LogLevel;
  readonly source: "extension" | "webview" | "bridge";
  readonly message: string;
}

export interface RetrievalEvidenceItem {
  readonly rootId?: string;
  readonly rootName?: string;
  readonly relativePath: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly startColumn?: number;
  readonly endColumn?: number;
  readonly symbolName: string | null;
  readonly symbolKind?: string | null;
  readonly method: string;
  readonly score: number;
  readonly rankingExplanation: string;
  readonly snippet: string;
}

export interface RetrievalSearchResponse {
  readonly query: string;
  readonly intent: string;
  readonly insufficientEvidence: boolean;
  readonly insufficiencyReason: string | null;
  readonly totalTokens: number;
  readonly durationMs: number;
  readonly evidence: readonly RetrievalEvidenceItem[];
}

export interface NavigationSourceReference {
  readonly rootId?: string;
  readonly rootName?: string;
  readonly relativePath: string;
  readonly startLine: number;
  readonly endLine?: number;
  readonly startColumn?: number;
  readonly endColumn?: number;
  readonly symbolName?: string | null;
  readonly symbolKind?: string | null;
}

export type NavigationStatus =
  | "navigated"
  | "stale_adjusted"
  | "ambiguous"
  | "missing_file"
  | "invalid_reference"
  | "error";

export interface NavigationOutcome {
  readonly ok: boolean;
  readonly status: NavigationStatus;
  readonly relativePath: string;
  readonly rootId?: string;
  readonly rootName?: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly startColumn: number;
  readonly endColumn: number;
  readonly symbolName: string | null;
  readonly message: string;
  readonly candidates?: readonly NavigationSourceReference[];
}

export type BridgeCommandId = "hive.openSettings" | "hive.showLogs";

export type WebviewToExtensionMessage =
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "webview:ready";
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "workspace:refresh";
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "workspace:scan";
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "workspace:cancelScan";
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "retrieval:search";
      readonly payload: {
        readonly query: string;
        readonly maxResults?: number;
        readonly maxTokens?: number;
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "navigation:open";
      readonly payload: NavigationSourceReference;
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "agent:investigate";
      readonly payload: {
        readonly query: string;
        readonly mode?: InvestigationMode;
        readonly runtime?: AgentRuntimeKind;
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "agent:cancel";
      readonly payload?: {
        readonly runId?: string;
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "conversation:send";
      readonly payload: {
        readonly query: string;
        readonly mode?: InvestigationMode;
        readonly sessionId?: string;
        readonly modality?: ConversationModality;
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "conversation:cancel";
      readonly payload?: {
        readonly sessionId?: string;
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "conversation:newSession";
      readonly payload?: {
        readonly title?: string;
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "conversation:switchSession";
      readonly payload: {
        readonly sessionId: string;
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "conversation:setPersonality";
      readonly payload: {
        readonly mode?: PersonalityMode;
        readonly humourLevel?: HumourLevel;
        readonly sessionId?: string;
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "diagnostics:ping";
      readonly payload: {
        readonly nonce: string;
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "command:execute";
      readonly payload: {
        readonly command: BridgeCommandId;
      };
    };

export type ExtensionToWebviewMessage =
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "state:snapshot";
      readonly payload: {
        readonly status: WorkspaceStatus;
        readonly settings: HiveSettings;
        readonly capabilities: readonly PlannedCapability[];
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "scan:progress";
      readonly payload: {
        readonly state: ScanState;
        readonly filesDiscovered: number;
        readonly filesProcessed: number;
        readonly filesExcluded: number;
        readonly currentRoot: string | null;
        readonly message: string;
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "retrieval:result";
      readonly payload: RetrievalSearchResponse;
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "navigation:result";
      readonly payload: NavigationOutcome;
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "agent:state";
      readonly payload: AgentInvestigationState;
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "conversation:state";
      readonly payload: {
        readonly session: ConversationSessionSnapshot;
        readonly sessions: readonly ConversationSummaryItem[];
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "diagnostics:pong";
      readonly payload: {
        readonly nonce: string;
        readonly respondedAt: string;
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "diagnostics:event";
      readonly payload: DiagnosticEvent;
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "error:protocol";
      readonly payload: {
        readonly code: string;
        readonly message: string;
      };
    };

export type MessageParseResult =
  | { readonly ok: true; readonly message: WebviewToExtensionMessage }
  | { readonly ok: false; readonly reason: string };

const ALLOWED_BRIDGE_COMMANDS: ReadonlySet<string> = new Set<BridgeCommandId>([
  "hive.openSettings",
  "hive.showLogs",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeRelativeReferencePath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (trimmed === "" || trimmed.length > 1024 || trimmed.includes("\0")) {
    return false;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) || trimmed.startsWith("/") || trimmed.startsWith("\\")) {
    return false;
  }
  const segments = trimmed.replace(/\\/g, "/").split("/");
  return segments.every((seg) => seg !== ".." && seg !== ".");
}

function parsePositiveInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  const rounded = Math.round(value);
  return rounded >= 1 ? rounded : undefined;
}

/**
 * Validates an untrusted message received from the Webview before dispatching.
 */
export function parseWebviewMessage(raw: unknown): MessageParseResult {
  if (!isRecord(raw)) {
    return { ok: false, reason: "Message must be a non-null JSON object." };
  }

  if (raw["protocolVersion"] !== PROTOCOL_VERSION) {
    return {
      ok: false,
      reason: `Unsupported or missing protocolVersion (expected ${PROTOCOL_VERSION}).`,
    };
  }

  const type = raw["type"];
  if (typeof type !== "string") {
    return { ok: false, reason: "Message type must be a string." };
  }

  switch (type) {
    case "webview:ready":
      return {
        ok: true,
        message: { protocolVersion: PROTOCOL_VERSION, type: "webview:ready" },
      };

    case "workspace:refresh":
      return {
        ok: true,
        message: { protocolVersion: PROTOCOL_VERSION, type: "workspace:refresh" },
      };

    case "workspace:scan":
      return {
        ok: true,
        message: { protocolVersion: PROTOCOL_VERSION, type: "workspace:scan" },
      };

    case "workspace:cancelScan":
      return {
        ok: true,
        message: { protocolVersion: PROTOCOL_VERSION, type: "workspace:cancelScan" },
      };

    case "retrieval:search": {
      const payload = raw["payload"];
      if (!isRecord(payload) || typeof payload["query"] !== "string" || payload["query"].trim() === "") {
        return { ok: false, reason: "retrieval:search requires a non-empty string payload.query." };
      }
      const maxResults =
        typeof payload["maxResults"] === "number" && Number.isFinite(payload["maxResults"])
          ? Math.max(1, Math.min(25, Math.round(payload["maxResults"])))
          : undefined;
      const maxTokens =
        typeof payload["maxTokens"] === "number" && Number.isFinite(payload["maxTokens"])
          ? Math.max(128, Math.min(16000, Math.round(payload["maxTokens"])))
          : undefined;

      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "retrieval:search",
          payload: {
            query: payload["query"],
            ...(maxResults !== undefined ? { maxResults } : {}),
            ...(maxTokens !== undefined ? { maxTokens } : {}),
          },
        },
      };
    }

    case "navigation:open": {
      const payload = raw["payload"];
      if (!isRecord(payload) || typeof payload["relativePath"] !== "string") {
        return { ok: false, reason: "navigation:open requires a string payload.relativePath." };
      }
      if (!isSafeRelativeReferencePath(payload["relativePath"])) {
        return {
          ok: false,
          reason: "navigation:open payload.relativePath must be a safe workspace-relative path.",
        };
      }
      const startLine = parsePositiveInt(payload["startLine"]);
      if (startLine === undefined) {
        return { ok: false, reason: "navigation:open requires a positive integer payload.startLine." };
      }
      const endLineRaw = parsePositiveInt(payload["endLine"]);
      const endLine = endLineRaw !== undefined ? Math.max(startLine, endLineRaw) : undefined;
      const startColumn = parsePositiveInt(payload["startColumn"]);
      const endColumn = parsePositiveInt(payload["endColumn"]);
      const rawRootId = payload["rootId"];
      if (rawRootId !== undefined && typeof rawRootId !== "string") {
        return { ok: false, reason: "navigation:open payload.rootId must be a string." };
      }
      if (typeof rawRootId === "string" && (rawRootId.includes("\0") || rawRootId.length > 512)) {
        return { ok: false, reason: "navigation:open payload.rootId is invalid." };
      }
      const rootId =
        typeof rawRootId === "string" && rawRootId.trim() !== "" ? rawRootId.trim() : undefined;

      const rawRootName = payload["rootName"];
      if (rawRootName !== undefined && typeof rawRootName !== "string") {
        return { ok: false, reason: "navigation:open payload.rootName must be a string." };
      }
      if (typeof rawRootName === "string" && (rawRootName.includes("\0") || rawRootName.length > 512)) {
        return { ok: false, reason: "navigation:open payload.rootName is invalid." };
      }
      const rootName =
        typeof rawRootName === "string" && rawRootName.trim() !== ""
          ? rawRootName.trim()
          : undefined;
      const symbolName =
        payload["symbolName"] === undefined || payload["symbolName"] === null
          ? null
          : typeof payload["symbolName"] === "string"
            ? payload["symbolName"]
            : undefined;
      if (symbolName === undefined) {
        return { ok: false, reason: "navigation:open payload.symbolName must be a string or null." };
      }
      const symbolKind =
        payload["symbolKind"] === undefined || payload["symbolKind"] === null
          ? null
          : typeof payload["symbolKind"] === "string"
            ? payload["symbolKind"]
            : undefined;
      if (symbolKind === undefined) {
        return { ok: false, reason: "navigation:open payload.symbolKind must be a string or null." };
      }

      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "navigation:open",
          payload: {
            relativePath: payload["relativePath"].trim().replace(/\\/g, "/"),
            startLine,
            ...(rootId !== undefined ? { rootId } : {}),
            ...(rootName !== undefined ? { rootName } : {}),
            ...(endLine !== undefined ? { endLine } : {}),
            ...(startColumn !== undefined ? { startColumn } : {}),
            ...(endColumn !== undefined ? { endColumn } : {}),
            symbolName,
            symbolKind,
          },
        },
      };
    }

    case "diagnostics:ping": {
      const payload = raw["payload"];
      if (!isRecord(payload) || typeof payload["nonce"] !== "string" || payload["nonce"].trim() === "") {
        return { ok: false, reason: "diagnostics:ping requires a non-empty string payload.nonce." };
      }
      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "diagnostics:ping",
          payload: { nonce: payload["nonce"] },
        },
      };
    }

    case "agent:investigate": {
      const payload = raw["payload"];
      if (!isRecord(payload) || typeof payload["query"] !== "string" || payload["query"].trim() === "") {
        return { ok: false, reason: "agent:investigate requires a non-empty string payload.query." };
      }
      const modeRaw = payload["mode"];
      if (modeRaw !== undefined && modeRaw !== "search" && modeRaw !== "explain" && modeRaw !== "investigate") {
        return { ok: false, reason: "agent:investigate payload.mode must be search, explain, or investigate." };
      }
      const runtimeRaw = payload["runtime"];
      if (runtimeRaw !== undefined && runtimeRaw !== "adk" && runtimeRaw !== "direct") {
        return { ok: false, reason: "agent:investigate payload.runtime must be adk or direct." };
      }
      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "agent:investigate",
          payload: {
            query: payload["query"].trim(),
            ...(modeRaw !== undefined ? { mode: modeRaw } : {}),
            ...(runtimeRaw !== undefined ? { runtime: runtimeRaw } : {}),
          },
        },
      };
    }

    case "agent:cancel": {
      const payload = raw["payload"];
      if (payload === undefined) {
        return {
          ok: true,
          message: { protocolVersion: PROTOCOL_VERSION, type: "agent:cancel" },
        };
      }
      if (!isRecord(payload)) {
        return { ok: false, reason: "agent:cancel payload must be an object when provided." };
      }
      const runIdRaw = payload["runId"];
      if (runIdRaw !== undefined && (typeof runIdRaw !== "string" || runIdRaw.trim() === "")) {
        return { ok: false, reason: "agent:cancel payload.runId must be a non-empty string." };
      }
      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "agent:cancel",
          ...(typeof runIdRaw === "string" ? { payload: { runId: runIdRaw.trim() } } : {}),
        },
      };
    }

    case "conversation:send": {
      const payload = raw["payload"];
      if (!isRecord(payload) || typeof payload["query"] !== "string" || payload["query"].trim() === "") {
        return { ok: false, reason: "conversation:send requires a non-empty string payload.query." };
      }
      const modeRaw = payload["mode"];
      if (modeRaw !== undefined && modeRaw !== "search" && modeRaw !== "explain" && modeRaw !== "investigate") {
        return { ok: false, reason: "conversation:send payload.mode must be search, explain, or investigate." };
      }
      const sessionIdRaw = payload["sessionId"];
      if (sessionIdRaw !== undefined && (typeof sessionIdRaw !== "string" || sessionIdRaw.trim() === "")) {
        return { ok: false, reason: "conversation:send payload.sessionId must be a non-empty string." };
      }
      const modalityRaw = payload["modality"];
      if (modalityRaw !== undefined && modalityRaw !== "text" && modalityRaw !== "voice") {
        return { ok: false, reason: "conversation:send payload.modality must be text or voice." };
      }
      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "conversation:send",
          payload: {
            query: payload["query"].trim(),
            ...(modeRaw !== undefined ? { mode: modeRaw } : {}),
            ...(typeof sessionIdRaw === "string" ? { sessionId: sessionIdRaw.trim() } : {}),
            ...(modalityRaw !== undefined ? { modality: modalityRaw } : {}),
          },
        },
      };
    }

    case "conversation:cancel": {
      const payload = raw["payload"];
      if (payload === undefined) {
        return {
          ok: true,
          message: { protocolVersion: PROTOCOL_VERSION, type: "conversation:cancel" },
        };
      }
      if (!isRecord(payload)) {
        return { ok: false, reason: "conversation:cancel payload must be an object when provided." };
      }
      const sessionIdRaw = payload["sessionId"];
      if (sessionIdRaw !== undefined && (typeof sessionIdRaw !== "string" || sessionIdRaw.trim() === "")) {
        return { ok: false, reason: "conversation:cancel payload.sessionId must be a non-empty string." };
      }
      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "conversation:cancel",
          ...(typeof sessionIdRaw === "string" ? { payload: { sessionId: sessionIdRaw.trim() } } : {}),
        },
      };
    }

    case "conversation:newSession": {
      const payload = raw["payload"];
      if (payload === undefined) {
        return {
          ok: true,
          message: { protocolVersion: PROTOCOL_VERSION, type: "conversation:newSession" },
        };
      }
      if (!isRecord(payload)) {
        return { ok: false, reason: "conversation:newSession payload must be an object when provided." };
      }
      const titleRaw = payload["title"];
      if (titleRaw !== undefined && typeof titleRaw !== "string") {
        return { ok: false, reason: "conversation:newSession payload.title must be a string." };
      }
      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "conversation:newSession",
          ...(typeof titleRaw === "string" && titleRaw.trim() !== ""
            ? { payload: { title: titleRaw.trim().slice(0, 120) } }
            : {}),
        },
      };
    }

    case "conversation:switchSession": {
      const payload = raw["payload"];
      if (
        !isRecord(payload) ||
        typeof payload["sessionId"] !== "string" ||
        payload["sessionId"].trim() === ""
      ) {
        return {
          ok: false,
          reason: "conversation:switchSession requires a non-empty string payload.sessionId.",
        };
      }
      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "conversation:switchSession",
          payload: { sessionId: payload["sessionId"].trim() },
        },
      };
    }

    case "conversation:setPersonality": {
      const payload = raw["payload"];
      if (!isRecord(payload)) {
        return { ok: false, reason: "conversation:setPersonality requires an object payload." };
      }
      const modeRaw = payload["mode"];
      if (
        modeRaw !== undefined &&
        modeRaw !== "best_friend" &&
        modeRaw !== "roast" &&
        modeRaw !== "professional" &&
        modeRaw !== "senior_developer" &&
        modeRaw !== "teaching"
      ) {
        return { ok: false, reason: "conversation:setPersonality payload.mode is invalid." };
      }
      const humourRaw = payload["humourLevel"];
      if (
        humourRaw !== undefined &&
        humourRaw !== "off" &&
        humourRaw !== "low" &&
        humourRaw !== "medium" &&
        humourRaw !== "high"
      ) {
        return { ok: false, reason: "conversation:setPersonality payload.humourLevel is invalid." };
      }
      const sessionIdRaw = payload["sessionId"];
      if (sessionIdRaw !== undefined && (typeof sessionIdRaw !== "string" || sessionIdRaw.trim() === "")) {
        return { ok: false, reason: "conversation:setPersonality payload.sessionId must be a non-empty string." };
      }
      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "conversation:setPersonality",
          payload: {
            ...(modeRaw !== undefined ? { mode: modeRaw } : {}),
            ...(humourRaw !== undefined ? { humourLevel: humourRaw } : {}),
            ...(typeof sessionIdRaw === "string" ? { sessionId: sessionIdRaw.trim() } : {}),
          },
        },
      };
    }

    case "command:execute": {
      const payload = raw["payload"];
      if (!isRecord(payload) || typeof payload["command"] !== "string") {
        return { ok: false, reason: "command:execute requires a string payload.command." };
      }
      if (!ALLOWED_BRIDGE_COMMANDS.has(payload["command"])) {
        return { ok: false, reason: `Disallowed bridge command: ${payload["command"]}.` };
      }
      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "command:execute",
          payload: { command: payload["command"] as BridgeCommandId },
        },
      };
    }

    default:
      return { ok: false, reason: `Unknown message type: ${type}.` };
  }
}

/**
 * Runtime type guard for messages sent from the extension host to the Webview.
 */
export function isExtensionMessage(raw: unknown): raw is ExtensionToWebviewMessage {
  if (!isRecord(raw)) {
    return false;
  }
  if (raw["protocolVersion"] !== PROTOCOL_VERSION) {
    return false;
  }
  const type = raw["type"];
  return (
    type === "state:snapshot" ||
    type === "scan:progress" ||
    type === "retrieval:result" ||
    type === "navigation:result" ||
    type === "agent:state" ||
    type === "conversation:state" ||
    type === "diagnostics:pong" ||
    type === "diagnostics:event" ||
    type === "error:protocol"
  );
}
