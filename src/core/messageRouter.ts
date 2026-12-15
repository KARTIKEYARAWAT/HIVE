import {
  PROTOCOL_VERSION,
  parseWebviewMessage,
  type AgentInvestigationState,
  type AgentRuntimeKind,
  type BridgeCommandId,
  type ConversationModality,
  type ConversationSessionSnapshot,
  type ConversationSummaryItem,
  type DiagnosticEvent,
  type ExtensionToWebviewMessage,
  type HumourLevel,
  type InvestigationMode,
  type NavigationOutcome,
  type NavigationSourceReference,
  type PersonalityMode,
  type RetrievalSearchResponse,
  type ScanState,
  type WebviewToExtensionMessage,
} from "../contracts/messages.js";
import type { Logger } from "../logging/logger.js";
import type { HiveService } from "./hiveService.js";

export interface MessageTransport {
  postMessage(message: ExtensionToWebviewMessage): Promise<boolean>;
}

export interface CommandExecutor {
  executeBridgeCommand(command: BridgeCommandId): Promise<void>;
}

export interface ScanBridgeActions {
  requestScan(): Promise<void>;
  cancelScan(): boolean;
}

export interface RetrievalBridgeActions {
  search(options: {
    readonly query: string;
    readonly maxResults?: number;
    readonly maxTokens?: number;
  }): Promise<RetrievalSearchResponse>;
}

export interface NavigationBridgeActions {
  openReference(reference: NavigationSourceReference): Promise<NavigationOutcome>;
}

export interface AgentBridgeActions {
  investigate(
    options: {
      readonly query: string;
      readonly mode?: InvestigationMode;
      readonly runtime?: AgentRuntimeKind;
    },
    onUpdate: (state: AgentInvestigationState) => void
  ): Promise<AgentInvestigationState>;
  cancel(runId?: string): boolean;
}

export interface ConversationStateBundle {
  readonly session: ConversationSessionSnapshot;
  readonly sessions: readonly ConversationSummaryItem[];
}

export interface ConversationBridgeActions {
  getSnapshot(): Promise<ConversationStateBundle>;
  send(
    options: {
      readonly query: string;
      readonly mode?: InvestigationMode;
      readonly sessionId?: string;
      readonly modality?: ConversationModality;
    },
    onUpdate: (bundle: ConversationStateBundle) => void
  ): Promise<ConversationStateBundle>;
  cancel(sessionId?: string): boolean;
  newSession(title?: string): Promise<ConversationStateBundle>;
  switchSession(sessionId: string): Promise<ConversationStateBundle>;
  setPersonality(options: {
    readonly mode?: PersonalityMode;
    readonly humourLevel?: HumourLevel;
    readonly sessionId?: string;
  }): Promise<ConversationStateBundle>;
}

export interface ScanProgressNotification {
  readonly state: ScanState;
  readonly filesDiscovered: number;
  readonly filesProcessed: number;
  readonly filesExcluded: number;
  readonly currentRoot: string | null;
  readonly message: string;
}

/**
 * Validates and routes incoming Webview messages to core services and host actions.
 */
export class MessageRouter {
  private readonly hiveService: HiveService;
  private readonly commandExecutor: CommandExecutor;
  private readonly scanActions: ScanBridgeActions | undefined;
  private readonly retrievalActions: RetrievalBridgeActions | undefined;
  private readonly navigationActions: NavigationBridgeActions | undefined;
  private readonly agentActions: AgentBridgeActions | undefined;
  private readonly conversationActions: ConversationBridgeActions | undefined;
  private readonly logger: Logger;
  private eventCounter = 0;

  constructor(options: {
    hiveService: HiveService;
    commandExecutor: CommandExecutor;
    scanActions?: ScanBridgeActions;
    retrievalActions?: RetrievalBridgeActions;
    navigationActions?: NavigationBridgeActions;
    agentActions?: AgentBridgeActions;
    conversationActions?: ConversationBridgeActions;
    logger: Logger;
  }) {
    this.hiveService = options.hiveService;
    this.commandExecutor = options.commandExecutor;
    this.scanActions = options.scanActions;
    this.retrievalActions = options.retrievalActions;
    this.navigationActions = options.navigationActions;
    this.agentActions = options.agentActions;
    this.conversationActions = options.conversationActions;
    this.logger = options.logger.child("bridge");
  }

  async handleRawMessage(raw: unknown, transport: MessageTransport): Promise<void> {
    const parsed = parseWebviewMessage(raw);
    if (!parsed.ok) {
      this.logger.warn("Rejected invalid Webview message", { reason: parsed.reason });
      await this.safePost(transport, {
        protocolVersion: PROTOCOL_VERSION,
        type: "error:protocol",
        payload: {
          code: "INVALID_MESSAGE",
          message: parsed.reason,
        },
      });
      return;
    }

    try {
      await this.dispatch(parsed.message, transport);
    } catch (error) {
      this.logger.error("Failed to handle Webview message", error, {
        type: parsed.message.type,
      });
      await this.safePost(transport, {
        protocolVersion: PROTOCOL_VERSION,
        type: "error:protocol",
        payload: {
          code: "HANDLER_ERROR",
          message: error instanceof Error ? error.message : "Unexpected bridge handler failure.",
        },
      });
    }
  }

  async sendSnapshot(transport: MessageTransport): Promise<void> {
    await this.safePost(transport, {
      protocolVersion: PROTOCOL_VERSION,
      type: "state:snapshot",
      payload: {
        status: this.hiveService.getWorkspaceStatus(),
        settings: this.hiveService.getSettings(),
        capabilities: this.hiveService.getCapabilities(),
      },
    });
  }

  async sendConversationState(transport: MessageTransport): Promise<void> {
    if (this.conversationActions === undefined) {
      return;
    }
    const bundle = await this.conversationActions.getSnapshot();
    await this.safePost(transport, {
      protocolVersion: PROTOCOL_VERSION,
      type: "conversation:state",
      payload: bundle,
    });
  }

  async sendScanProgress(
    transport: MessageTransport,
    progress: ScanProgressNotification
  ): Promise<void> {
    await this.safePost(transport, {
      protocolVersion: PROTOCOL_VERSION,
      type: "scan:progress",
      payload: progress,
    });
  }

  async sendDiagnosticEvent(
    transport: MessageTransport,
    level: DiagnosticEvent["level"],
    source: DiagnosticEvent["source"],
    message: string
  ): Promise<void> {
    this.eventCounter += 1;
    await this.safePost(transport, {
      protocolVersion: PROTOCOL_VERSION,
      type: "diagnostics:event",
      payload: {
        id: `evt-${this.eventCounter}`,
        timestamp: new Date().toISOString(),
        level,
        source,
        message,
      },
    });
  }

  private async dispatch(
    message: WebviewToExtensionMessage,
    transport: MessageTransport
  ): Promise<void> {
    switch (message.type) {
      case "webview:ready":
        this.logger.info("Webview connected and ready");
        await this.sendSnapshot(transport);
        await this.sendConversationState(transport);
        await this.sendDiagnosticEvent(
          transport,
          "info",
          "bridge",
          "Webview bridge connected to extension host."
        );
        return;

      case "workspace:refresh":
        this.logger.info("Refreshing workspace status from Webview request");
        await this.sendSnapshot(transport);
        await this.sendDiagnosticEvent(
          transport,
          "info",
          "extension",
          "Workspace status refreshed."
        );
        return;

      case "workspace:scan":
        if (this.scanActions === undefined) {
          await this.sendDiagnosticEvent(
            transport,
            "warn",
            "extension",
            "Workspace scanner is not configured."
          );
          return;
        }
        this.logger.info("Starting workspace scan from Webview request");
        await this.scanActions.requestScan();
        await this.sendSnapshot(transport);
        return;

      case "workspace:cancelScan":
        if (this.scanActions === undefined) {
          return;
        }
        if (this.scanActions.cancelScan()) {
          await this.sendDiagnosticEvent(
            transport,
            "info",
            "extension",
            "Workspace scan cancellation requested."
          );
        }
        return;

      case "retrieval:search": {
        if (this.retrievalActions === undefined) {
          await this.sendDiagnosticEvent(
            transport,
            "warn",
            "extension",
            "Hybrid retrieval is not configured."
          );
          return;
        }
        const response = await this.retrievalActions.search(message.payload);
        await this.safePost(transport, {
          protocolVersion: PROTOCOL_VERSION,
          type: "retrieval:result",
          payload: response,
        });
        return;
      }

      case "navigation:open": {
        if (this.navigationActions === undefined) {
          await this.safePost(transport, {
            protocolVersion: PROTOCOL_VERSION,
            type: "navigation:result",
            payload: {
              ok: false,
              status: "error",
              relativePath: message.payload.relativePath,
              ...(message.payload.rootId !== undefined ? { rootId: message.payload.rootId } : {}),
              ...(message.payload.rootName !== undefined ? { rootName: message.payload.rootName } : {}),
              startLine: message.payload.startLine,
              endLine: message.payload.endLine ?? message.payload.startLine,
              startColumn: message.payload.startColumn ?? 1,
              endColumn: message.payload.endColumn ?? 1,
              symbolName: message.payload.symbolName ?? null,
              message: "Source navigation is not configured in the extension host.",
            },
          });
          return;
        }
        const outcome = await this.navigationActions.openReference(message.payload);
        await this.safePost(transport, {
          protocolVersion: PROTOCOL_VERSION,
          type: "navigation:result",
          payload: outcome,
        });
        if (!outcome.ok) {
          await this.sendDiagnosticEvent(transport, "warn", "extension", outcome.message);
        }
        return;
      }

      case "diagnostics:ping":
        this.logger.debug("Received diagnostics ping", { nonce: message.payload.nonce });
        await this.safePost(transport, {
          protocolVersion: PROTOCOL_VERSION,
          type: "diagnostics:pong",
          payload: {
            nonce: message.payload.nonce,
            respondedAt: new Date().toISOString(),
          },
        });
        return;

      case "command:execute":
        this.logger.info("Executing bridge command", { command: message.payload.command });
        await this.commandExecutor.executeBridgeCommand(message.payload.command);
        await this.sendDiagnosticEvent(
          transport,
          "info",
          "extension",
          `Executed command: ${message.payload.command}`
        );
        return;

      case "agent:investigate": {
        if (this.agentActions === undefined) {
          await this.safePost(transport, {
            protocolVersion: PROTOCOL_VERSION,
            type: "agent:state",
            payload: {
              runId: `unavailable_${Date.now()}`,
              query: message.payload.query,
              mode: message.payload.mode ?? "investigate",
              runtime: message.payload.runtime ?? "adk",
              status: "failed",
              workflowName: null,
              modelText: "",
              insufficientEvidence: true,
              errorMessage: "Agent investigation runtime is not configured in the extension host.",
              steps: [],
              evidence: [],
              durationMs: 0,
            },
          });
          return;
        }
        const finalState = await this.agentActions.investigate(message.payload, (liveState) => {
          void this.safePost(transport, {
            protocolVersion: PROTOCOL_VERSION,
            type: "agent:state",
            payload: liveState,
          });
        });
        await this.safePost(transport, {
          protocolVersion: PROTOCOL_VERSION,
          type: "agent:state",
          payload: finalState,
        });
        return;
      }

      case "agent:cancel": {
        const cancelled = this.agentActions?.cancel(message.payload?.runId) ?? false;
        await this.sendDiagnosticEvent(
          transport,
          "info",
          "extension",
          cancelled ? "Investigation cancellation requested." : "No active investigation to cancel."
        );
        return;
      }

      case "conversation:send": {
        if (this.conversationActions === undefined) {
          await this.safePost(transport, {
            protocolVersion: PROTOCOL_VERSION,
            type: "error:protocol",
            payload: {
              code: "CONVERSATION_UNAVAILABLE",
              message: "Conversation manager is not configured in the extension host.",
            },
          });
          return;
        }
        const finalBundle = await this.conversationActions.send(message.payload, (liveBundle) => {
          void this.safePost(transport, {
            protocolVersion: PROTOCOL_VERSION,
            type: "conversation:state",
            payload: liveBundle,
          });
        });
        await this.safePost(transport, {
          protocolVersion: PROTOCOL_VERSION,
          type: "conversation:state",
          payload: finalBundle,
        });
        return;
      }

      case "conversation:cancel": {
        const cancelled = this.conversationActions?.cancel(message.payload?.sessionId) ?? false;
        await this.sendDiagnosticEvent(
          transport,
          "info",
          "extension",
          cancelled ? "Conversation turn cancellation requested." : "No active conversation turn to cancel."
        );
        return;
      }

      case "conversation:newSession": {
        if (this.conversationActions === undefined) {
          return;
        }
        const bundle = await this.conversationActions.newSession(message.payload?.title);
        await this.safePost(transport, {
          protocolVersion: PROTOCOL_VERSION,
          type: "conversation:state",
          payload: bundle,
        });
        return;
      }

      case "conversation:switchSession": {
        if (this.conversationActions === undefined) {
          return;
        }
        const bundle = await this.conversationActions.switchSession(message.payload.sessionId);
        await this.safePost(transport, {
          protocolVersion: PROTOCOL_VERSION,
          type: "conversation:state",
          payload: bundle,
        });
        return;
      }

      case "conversation:setPersonality": {
        if (this.conversationActions === undefined) {
          return;
        }
        const bundle = await this.conversationActions.setPersonality(message.payload);
        await this.safePost(transport, {
          protocolVersion: PROTOCOL_VERSION,
          type: "conversation:state",
          payload: bundle,
        });
        return;
      }
    }
  }

  private async safePost(
    transport: MessageTransport,
    message: ExtensionToWebviewMessage
  ): Promise<void> {
    try {
      const delivered = await transport.postMessage(message);
      if (!delivered) {
        this.logger.warn("Webview message was not delivered", { type: message.type });
      }
    } catch (error) {
      this.logger.error("Failed to post message to Webview", error, { type: message.type });
    }
  }
}
