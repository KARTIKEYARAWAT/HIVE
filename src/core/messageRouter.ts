import {
  PROTOCOL_VERSION,
  parseWebviewMessage,
  type AgentInvestigationState,
  type AgentRuntimeKind,
  type BridgeCommandId,
  type CallHierarchyResult,
  type ChangeImpactResult,
  type ConversationModality,
  type ConversationSessionSnapshot,
  type ConversationSummaryItem,
  type DependencyGraphResult,
  type DiagnosticEvent,
  type ExtensionToWebviewMessage,
  type FeatureTraceResult,
  type HumourLevel,
  type InvestigationMode,
  type InvestigationResumeResult,
  type MemorySnapshotPayload,
  type NavigationOutcome,
  type NavigationSourceReference,
  type PersonalityMode,
  type RetrievalSearchResponse,
  type ScanState,
  type SelectedCodeAnalysisResult,
  type VerifiableAnswerPayload,
  type VerifiedEvidenceRecord,
  type VoiceAudioDevice,
  type VoiceCaptureBackend,
  type VoiceRuntimeCapabilities,
  type VoiceSessionState,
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

export interface VoiceBridgeActions {
  getState(): VoiceSessionState;
  refreshDevices(
    webviewDevices?: readonly VoiceAudioDevice[],
    capabilities?: VoiceRuntimeCapabilities
  ): Promise<VoiceSessionState>;
  selectDevices(options: {
    readonly inputDeviceId?: string;
    readonly outputDeviceId?: string;
  }): Promise<VoiceSessionState>;
  startCapture(options?: {
    readonly mode?: "push_to_talk" | "vad";
    readonly backend?: VoiceCaptureBackend;
    readonly inputDeviceId?: string;
  }): Promise<VoiceSessionState>;
  startMicTest?(options?: {
    readonly backend?: VoiceCaptureBackend;
    readonly inputDeviceId?: string;
  }): Promise<VoiceSessionState>;
  stopMicTest?(): Promise<VoiceSessionState>;
  testSpeaker?(outputDeviceId?: string): VoiceSessionState;
  reportPlaybackStatus?(report: {
    readonly ok: boolean;
    readonly usedDefaultFallback?: boolean;
    readonly message?: string;
  }): VoiceSessionState;
  pushAudioChunk(pcm16Base64: string, sampleRate: number): void;
  stopCapture(reason?: "user" | "vad" | "background" | "timeout"): Promise<VoiceSessionState>;
  cancel(): Promise<VoiceSessionState>;
  confirmTranscript(options: {
    readonly text: string;
    readonly mode?: InvestigationMode;
    readonly sessionId?: string;
    readonly autoSpeak?: boolean;
  }): Promise<VoiceSessionState>;
  speak(text: string, utteranceId?: string): Promise<VoiceSessionState>;
  stopSpeaking(reason?: "user" | "interrupt" | "error" | "dispose"): void;
}

export interface MemoryBridgeActions {
  getSnapshot(workspaceId?: string): MemorySnapshotPayload;
  resumeInvestigation(investigationId: string): Promise<InvestigationResumeResult>;
  deleteInvestigation(investigationId: string): boolean;
  addNote(input: {
    readonly title: string;
    readonly content: string;
    readonly investigationId?: string;
  }): MemorySnapshotPayload;
  deleteNote(noteId: string): MemorySnapshotPayload;
  saveProjectSummary(input: {
    readonly summaryText: string;
    readonly architectureNotes?: string;
    readonly keyModules?: readonly string[];
  }): MemorySnapshotPayload;
  deleteProjectSummary(summaryId: string): MemorySnapshotPayload;
  deleteExternalResearch(researchId: string): MemorySnapshotPayload;
  clearAll(workspaceId?: string): MemorySnapshotPayload;
  runRetention(): MemorySnapshotPayload;
}

export interface AnalysisBridgeActions {
  traceFeature(query: string): FeatureTraceResult;
  callHierarchy(symbolName: string, relativePath?: string): CallHierarchyResult;
  dependencyGraph(relativePath: string, maxDepth?: number): DependencyGraphResult;
  changeImpact(symbolName: string, relativePath?: string): ChangeImpactResult;
  analyzeSelection(): Promise<SelectedCodeAnalysisResult>;
  verifiableInvestigate?(
    options: { readonly query: string; readonly answerId?: string },
    onProgress: (payload: VerifiableAnswerPayload) => void
  ): Promise<VerifiableAnswerPayload>;
  revalidateEvidence?(
    evidence: readonly VerifiedEvidenceRecord[]
  ): Promise<readonly VerifiedEvidenceRecord[]>;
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
  private readonly voiceActions: VoiceBridgeActions | undefined;
  private readonly memoryActions: MemoryBridgeActions | undefined;
  private readonly analysisActions: AnalysisBridgeActions | undefined;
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
    voiceActions?: VoiceBridgeActions;
    memoryActions?: MemoryBridgeActions;
    analysisActions?: AnalysisBridgeActions;
    logger: Logger;
  }) {
    this.hiveService = options.hiveService;
    this.commandExecutor = options.commandExecutor;
    this.scanActions = options.scanActions;
    this.retrievalActions = options.retrievalActions;
    this.navigationActions = options.navigationActions;
    this.agentActions = options.agentActions;
    this.conversationActions = options.conversationActions;
    this.voiceActions = options.voiceActions;
    this.memoryActions = options.memoryActions;
    this.analysisActions = options.analysisActions;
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

  async sendVoiceState(transport: MessageTransport, state?: VoiceSessionState): Promise<void> {
    if (this.voiceActions === undefined && state === undefined) {
      return;
    }
    const resolved = state ?? this.voiceActions!.getState();
    await this.safePost(transport, {
      protocolVersion: PROTOCOL_VERSION,
      type: "voice:state",
      payload: resolved,
    });
  }

  async sendMemoryState(
    transport: MessageTransport,
    snapshot?: MemorySnapshotPayload
  ): Promise<void> {
    if (this.memoryActions === undefined && snapshot === undefined) {
      return;
    }
    const resolved = snapshot ?? this.memoryActions!.getSnapshot();
    await this.safePost(transport, {
      protocolVersion: PROTOCOL_VERSION,
      type: "memory:state",
      payload: resolved,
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
        await this.sendVoiceState(transport);
        await this.sendMemoryState(transport);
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
        // Submitting a new text turn stops any active TTS playback cleanly.
        if (message.payload.modality !== "voice") {
          this.voiceActions?.stopSpeaking("interrupt");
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
        this.voiceActions?.stopSpeaking("interrupt");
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

      case "voice:getState":
        await this.sendVoiceState(transport);
        return;

      case "voice:refreshDevices": {
        if (this.voiceActions === undefined) {
          return;
        }
        const state = await this.voiceActions.refreshDevices(
          message.payload?.webviewDevices,
          message.payload?.capabilities
        );
        await this.sendVoiceState(transport, state);
        return;
      }

      case "voice:selectDevices": {
        if (this.voiceActions === undefined) {
          return;
        }
        const state = await this.voiceActions.selectDevices(message.payload);
        await this.sendVoiceState(transport, state);
        return;
      }

      case "voice:startMicTest": {
        if (this.voiceActions?.startMicTest === undefined) {
          return;
        }
        const state = await this.voiceActions.startMicTest(message.payload);
        await this.sendVoiceState(transport, state);
        return;
      }

      case "voice:stopMicTest": {
        if (this.voiceActions?.stopMicTest === undefined) {
          return;
        }
        const state = await this.voiceActions.stopMicTest();
        await this.sendVoiceState(transport, state);
        return;
      }

      case "voice:testSpeaker": {
        if (this.voiceActions?.testSpeaker === undefined) {
          return;
        }
        const state = this.voiceActions.testSpeaker(message.payload?.outputDeviceId);
        await this.sendVoiceState(transport, state);
        return;
      }

      case "voice:reportPlaybackStatus": {
        if (this.voiceActions?.reportPlaybackStatus === undefined) {
          return;
        }
        const state = this.voiceActions.reportPlaybackStatus(message.payload);
        await this.sendVoiceState(transport, state);
        return;
      }

      case "voice:startCapture": {
        if (this.voiceActions === undefined) {
          return;
        }
        const state = await this.voiceActions.startCapture(message.payload);
        await this.sendVoiceState(transport, state);
        return;
      }

      case "voice:pushAudioChunk":
        this.voiceActions?.pushAudioChunk(
          message.payload.pcm16Base64,
          message.payload.sampleRate
        );
        return;

      case "voice:stopCapture": {
        if (this.voiceActions === undefined) {
          return;
        }
        const state = await this.voiceActions.stopCapture(message.payload?.reason);
        await this.sendVoiceState(transport, state);
        return;
      }

      case "voice:cancel": {
        if (this.voiceActions === undefined) {
          return;
        }
        const state = await this.voiceActions.cancel();
        await this.sendVoiceState(transport, state);
        return;
      }

      case "voice:confirmTranscript": {
        if (this.voiceActions === undefined) {
          return;
        }
        const state = await this.voiceActions.confirmTranscript(message.payload);
        await this.sendVoiceState(transport, state);
        return;
      }

      case "voice:speak": {
        if (this.voiceActions === undefined) {
          return;
        }
        const state = await this.voiceActions.speak(
          message.payload.text,
          message.payload.utteranceId
        );
        await this.sendVoiceState(transport, state);
        return;
      }

      case "voice:stopSpeaking":
        this.voiceActions?.stopSpeaking("user");
        return;

      case "memory:refresh":
        await this.sendMemoryState(
          transport,
          this.memoryActions?.getSnapshot(message.payload?.workspaceId)
        );
        return;

      case "memory:resumeInvestigation": {
        if (this.memoryActions === undefined) {
          return;
        }
        const resumed = await this.memoryActions.resumeInvestigation(
          message.payload.investigationId
        );
        await this.safePost(transport, {
          protocolVersion: PROTOCOL_VERSION,
          type: "memory:resumed",
          payload: resumed,
        });
        await this.sendMemoryState(transport);
        return;
      }

      case "memory:deleteInvestigation": {
        if (this.memoryActions === undefined) {
          return;
        }
        this.memoryActions.deleteInvestigation(message.payload.investigationId);
        await this.sendMemoryState(transport);
        return;
      }

      case "memory:addNote": {
        if (this.memoryActions === undefined) {
          return;
        }
        const snapshot = this.memoryActions.addNote(message.payload);
        await this.sendMemoryState(transport, snapshot);
        return;
      }

      case "memory:deleteNote": {
        if (this.memoryActions === undefined) {
          return;
        }
        const snapshot = this.memoryActions.deleteNote(message.payload.noteId);
        await this.sendMemoryState(transport, snapshot);
        return;
      }

      case "memory:saveProjectSummary": {
        if (this.memoryActions === undefined) {
          return;
        }
        const snapshot = this.memoryActions.saveProjectSummary(message.payload);
        await this.sendMemoryState(transport, snapshot);
        return;
      }

      case "memory:deleteProjectSummary": {
        if (this.memoryActions === undefined) {
          return;
        }
        const snapshot = this.memoryActions.deleteProjectSummary(message.payload.summaryId);
        await this.sendMemoryState(transport, snapshot);
        return;
      }

      case "memory:deleteExternalResearch": {
        if (this.memoryActions === undefined) {
          return;
        }
        const snapshot = this.memoryActions.deleteExternalResearch(message.payload.researchId);
        await this.sendMemoryState(transport, snapshot);
        return;
      }

      case "memory:clearAll": {
        if (this.memoryActions === undefined) {
          return;
        }
        const snapshot = this.memoryActions.clearAll(message.payload?.workspaceId);
        await this.sendMemoryState(transport, snapshot);
        return;
      }

      case "memory:runRetention": {
        if (this.memoryActions === undefined) {
          return;
        }
        const snapshot = this.memoryActions.runRetention();
        await this.sendMemoryState(transport, snapshot);
        return;
      }

      case "analysis:traceFeature": {
        if (this.analysisActions === undefined) {
          return;
        }
        const trace = this.analysisActions.traceFeature(message.payload.query);
        await this.safePost(transport, {
          protocolVersion: PROTOCOL_VERSION,
          type: "analysis:traceResult",
          payload: trace,
        });
        return;
      }

      case "analysis:callHierarchy": {
        if (this.analysisActions === undefined) {
          return;
        }
        const hierarchy = this.analysisActions.callHierarchy(
          message.payload.symbolName,
          message.payload.relativePath
        );
        await this.safePost(transport, {
          protocolVersion: PROTOCOL_VERSION,
          type: "analysis:callHierarchyResult",
          payload: hierarchy,
        });
        return;
      }

      case "analysis:dependencyGraph": {
        if (this.analysisActions === undefined) {
          return;
        }
        const graph = this.analysisActions.dependencyGraph(
          message.payload.relativePath,
          message.payload.maxDepth
        );
        await this.safePost(transport, {
          protocolVersion: PROTOCOL_VERSION,
          type: "analysis:dependencyGraphResult",
          payload: graph,
        });
        return;
      }

      case "analysis:changeImpact": {
        if (this.analysisActions === undefined) {
          return;
        }
        const impact = this.analysisActions.changeImpact(
          message.payload.symbolName,
          message.payload.relativePath
        );
        await this.safePost(transport, {
          protocolVersion: PROTOCOL_VERSION,
          type: "analysis:changeImpactResult",
          payload: impact,
        });
        return;
      }

      case "analysis:analyzeSelection": {
        if (this.analysisActions === undefined) {
          return;
        }
        const sel = await this.analysisActions.analyzeSelection();
        await this.safePost(transport, {
          protocolVersion: PROTOCOL_VERSION,
          type: "analysis:selectionResult",
          payload: sel,
        });
        return;
      }

      case "analysis:verifiableInvestigate": {
        if (this.analysisActions?.verifiableInvestigate === undefined) {
          return;
        }
        const finalPayload = await this.analysisActions.verifiableInvestigate(
          message.payload,
          (partial) => {
            void this.safePost(transport, {
              protocolVersion: PROTOCOL_VERSION,
              type: "analysis:verifiableResult",
              payload: partial,
            });
          }
        );
        await this.safePost(transport, {
          protocolVersion: PROTOCOL_VERSION,
          type: "analysis:verifiableResult",
          payload: finalPayload,
        });
        return;
      }

      case "analysis:revalidateEvidence": {
        if (this.analysisActions?.revalidateEvidence === undefined) {
          return;
        }
        const validated = await this.analysisActions.revalidateEvidence(message.payload.evidence);
        await this.safePost(transport, {
          protocolVersion: PROTOCOL_VERSION,
          type: "analysis:evidenceValidated",
          payload: {
            answerId: message.payload.answerId,
            evidence: validated,
          },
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
