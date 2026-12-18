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

export type VoiceSttModelArch = "tiny" | "tiny_streaming" | "small_streaming";

export type VoiceTtsEngine = "os" | "moonshine_kokoro" | "off";

export type VoiceCaptureBackend = "auto" | "webview" | "host";

export interface VoiceSettings {
  readonly enabled: boolean;
  readonly sttModel: VoiceSttModelArch;
  readonly ttsEngine: VoiceTtsEngine;
  readonly ttsVoice: string;
  readonly ttsRate: number;
  readonly captureBackend: VoiceCaptureBackend;
  readonly vadEnabled: boolean;
  readonly vadSensitivity: number;
  readonly vadSilenceMs: number;
  readonly confirmBeforeSend: boolean;
  readonly autoSpeakResponses: boolean;
  readonly echoCancellation?: boolean;
  readonly bargeInDuringSpeech?: boolean;
  readonly inputDeviceId: string;
  readonly outputDeviceId: string;
  readonly maxRecordingMs: number;
}

export type VoicePipelineStatus =
  | "idle"
  | "downloading_models"
  | "listening"
  | "transcribing"
  | "confirming"
  | "processing"
  | "speaking"
  | "error";

export interface VoiceAudioDevice {
  readonly id: string;
  readonly label: string;
  readonly kind: "audioinput" | "audiooutput";
  readonly backend: "webview" | "host";
  readonly isDefault?: boolean;
}

export type VoiceMicPermissionState = "granted" | "denied" | "prompt" | "unsupported" | "unknown";

export interface VoiceAudioProcessingSupport {
  readonly echoCancellation: boolean;
  readonly noiseSuppression: boolean;
  readonly autoGainControl: boolean;
}

export interface VoiceRuntimeCapabilities {
  readonly mediaDevicesAvailable: boolean;
  readonly getUserMediaSupported: boolean;
  readonly webAudioSupported: boolean;
  readonly outputSelectionSupported: boolean;
  readonly deviceChangeEventsSupported: boolean;
  readonly micPermission: VoiceMicPermissionState;
  readonly audioProcessing?: VoiceAudioProcessingSupport;
}

export interface VoiceSessionState {
  readonly status: VoicePipelineStatus;
  readonly captureBackend: "webview" | "host";
  readonly sttReady: boolean;
  readonly ttsReady: boolean;
  readonly downloading: boolean;
  readonly downloadProgress: number | null;
  readonly downloadLabel: string | null;
  readonly partialTranscript: string;
  readonly finalTranscript: string;
  readonly awaitingConfirmation: boolean;
  readonly activeUtteranceId: string | null;
  readonly inputLevel: number;
  readonly lastSttLatencyMs: number | null;
  readonly lastTtsLatencyMs: number | null;
  readonly inputDevices: readonly VoiceAudioDevice[];
  readonly outputDevices: readonly VoiceAudioDevice[];
  readonly selectedInputDeviceId: string;
  readonly selectedOutputDeviceId: string;
  readonly captureNotice?: string | null;
  readonly capabilities?: VoiceRuntimeCapabilities;
  readonly micTestActive?: boolean;
  readonly micTestResult?: string | null;
  readonly speakerTestResult?: string | null;
  readonly errorMessage: string | null;
}

export interface MemorySettings {
  readonly enabled: boolean;
  readonly maxInvestigations: number;
  readonly retentionDays: number;
  readonly allowExternalResearch: boolean;
}

export type InvestigationLifecycleStatus =
  | "in_progress"
  | "completed"
  | "interrupted"
  | "failed"
  | "cancelled";

export type SourceValidationStatus =
  | "valid"
  | "moved"
  | "modified_hash"
  | "missing_file"
  | "workspace_mismatch"
  | "unverified";

export interface InvestigationSourceRecord {
  readonly id: string;
  readonly investigationId: string;
  readonly rootId: string | null;
  readonly rootName: string | null;
  readonly relativePath: string;
  readonly absolutePath: string | null;
  readonly symbolName: string | null;
  readonly symbolKind: string | null;
  readonly startLine: number;
  readonly endLine: number;
  readonly fileHash: string | null;
  readonly indexVersion: string | null;
  readonly snippetPreview: string;
  readonly essential: boolean;
  readonly validationStatus: SourceValidationStatus;
  readonly staleReason: string | null;
  readonly validatedStartLine?: number;
  readonly validatedEndLine?: number;
  readonly validatedSymbolName?: string | null;
  readonly currentFileHash?: string | null;
}

export interface InvestigationToolRunSummary {
  readonly id: string;
  readonly investigationId: string;
  readonly toolName: string;
  readonly argsSummary: string;
  readonly resultSummary: string;
  readonly ok: boolean;
  readonly durationMs: number;
  readonly createdAt: string;
}

export interface InvestigationMemoryRecord {
  readonly id: string;
  readonly sessionId: string | null;
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly workspaceRootPaths: readonly string[];
  readonly goal: string;
  readonly mode: InvestigationMode;
  readonly status: InvestigationLifecycleStatus;
  readonly progressSummary: string;
  readonly completedSteps: readonly string[];
  readonly findingsSummary: string;
  readonly insufficientEvidence: boolean;
  readonly clarificationRequired: boolean;
  readonly clarificationPrompt: string | null;
  readonly indexVersion: string | null;
  readonly runtime: AgentRuntimeKind;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastResumedAt: string | null;
  readonly sources: readonly InvestigationSourceRecord[];
  readonly toolRuns: readonly InvestigationToolRunSummary[];
}

export interface ProjectSummaryRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly summaryText: string;
  readonly architectureNotes: string;
  readonly keyModules: readonly string[];
  readonly indexVersion: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ApprovedUserNoteRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly investigationId: string | null;
  readonly title: string;
  readonly content: string;
  readonly approvedByUser: true;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ExternalResearchRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly investigationId: string | null;
  readonly query: string;
  readonly sourceTitle: string;
  readonly sourceUrl: string;
  readonly snippet: string;
  readonly retrievedAt: string;
  readonly publishedAt: string | null;
  readonly origin: "external_research";
}

export interface InvestigationResumeResult {
  readonly ok: boolean;
  readonly investigation: InvestigationMemoryRecord | null;
  readonly workspaceMatched: boolean;
  readonly workspaceMatchReason: string | null;
  readonly indexVersionMatched: boolean;
  readonly previousIndexVersion: string | null;
  readonly currentIndexVersion: string | null;
  readonly validSources: readonly InvestigationSourceRecord[];
  readonly staleSources: readonly InvestigationSourceRecord[];
  readonly missingFiles: readonly string[];
  readonly modifiedFiles: readonly string[];
  readonly clarificationRequired: boolean;
  readonly clarificationPrompt: string | null;
  readonly resumeContextSummary: string;
  readonly errorMessage: string | null;
}

export interface MemorySnapshotPayload {
  readonly enabled: boolean;
  readonly workspaceId: string | null;
  readonly workspaceName: string;
  readonly currentIndexVersion: string | null;
  readonly investigations: readonly InvestigationMemoryRecord[];
  readonly projectSummary: ProjectSummaryRecord | null;
  readonly notes: readonly ApprovedUserNoteRecord[];
  readonly externalResearch: readonly ExternalResearchRecord[];
  readonly lastResumeResult: InvestigationResumeResult | null;
}

export interface CallHierarchyEntry {
  readonly symbolName: string;
  readonly symbolKind: string;
  readonly relativePath: string;
  readonly rootId?: string;
  readonly rootName?: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly certainty: "confirmed" | "probable" | "ambiguous";
  readonly relationshipType: string;
  readonly evidenceSnippet: string;
}

export interface CallHierarchyResult {
  readonly targetSymbol: string;
  readonly definitions: readonly CallHierarchyEntry[];
  readonly incomingCallers: readonly CallHierarchyEntry[];
  readonly outgoingCallees: readonly CallHierarchyEntry[];
  readonly incompleteNotes: readonly string[];
}

export interface DependencyGraphEdge {
  readonly sourcePath: string;
  readonly targetPath: string | null;
  readonly targetRootId?: string;
  readonly targetRootName?: string;
  readonly specifier: string;
  readonly resolutionStatus: string;
  readonly certainty: "confirmed" | "probable";
  readonly line: number;
  readonly depth: number;
}

export interface DependencyGraphResult {
  readonly rootFile: string;
  readonly outboundImports: readonly DependencyGraphEdge[];
  readonly inboundDependents: readonly DependencyGraphEdge[];
  readonly unresolvedSpecifiers: readonly string[];
}

export interface LayerTraceNodeSummary {
  readonly layer: string;
  readonly framework: string;
  readonly name: string;
  readonly sourceRef: NavigationSourceReference;
  readonly evidenceSnippet: string;
}

export interface LayerTraceHop {
  readonly stepIndex: number;
  readonly fromLayer: string;
  readonly toLayer: string;
  readonly edgeKind: string;
  readonly certainty: "confirmed" | "probable";
  readonly confidence: number;
  readonly reason: string;
  readonly sourceRef: NavigationSourceReference;
  readonly targetRef: NavigationSourceReference | null;
  readonly evidenceSnippet: string;
}

export interface FeatureTraceResult {
  readonly query: string;
  readonly entryNodes: readonly LayerTraceNodeSummary[];
  readonly hops: readonly LayerTraceHop[];
  readonly warnings: readonly string[];
}

export interface ChangeImpactResult {
  readonly targetSymbol: string;
  readonly targetFiles: readonly string[];
  readonly directCallers: readonly CallHierarchyEntry[];
  readonly dependentModules: readonly DependencyGraphEdge[];
  readonly relevantTests: readonly {
    readonly testFile: string;
    readonly reason: string;
    readonly certainty: "confirmed" | "probable";
    readonly sourceRef: NavigationSourceReference;
  }[];
  readonly affectedFeatures: readonly {
    readonly layer: string;
    readonly name: string;
    readonly reason: string;
    readonly certainty: "confirmed" | "probable";
    readonly sourceRef: NavigationSourceReference;
  }[];
  readonly completenessStatus: "complete" | "partial_due_to_unresolved_refs";
  readonly completenessNotes: readonly string[];
}

export interface SelectedCodeAnalysisResult {
  readonly relativePath: string | null;
  readonly startLine: number | null;
  readonly endLine: number | null;
  readonly enclosingSymbols: readonly CallHierarchyEntry[];
  readonly callers: readonly CallHierarchyEntry[];
  readonly callees: readonly CallHierarchyEntry[];
  readonly architecturalRoles: readonly LayerTraceNodeSummary[];
  readonly relevantTests: readonly {
    readonly testFile: string;
    readonly reason: string;
    readonly sourceRef: NavigationSourceReference;
  }[];
  readonly notes: readonly string[];
}

export type EvidenceVerificationStatus = "VERIFIED" | "INFERRED" | "UNVERIFIED" | "STALE";

export interface VerifiedEvidenceRecord {
  readonly evidenceId: string;
  readonly rootId?: string;
  readonly rootName?: string;
  readonly relativePath: string;
  readonly language: SupportedLanguage | "sql" | "text";
  readonly symbolName: string | null;
  readonly symbolType: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly startColumn?: number;
  readonly endColumn?: number;
  readonly highlightedLines?: readonly number[];
  readonly excerpt: string;
  readonly contentHash: string | null;
  readonly evidenceCategory: "definition" | "architecture_hop" | "source_match";
  readonly relationshipType: string;
  readonly status: EvidenceVerificationStatus;
  readonly statusReason: string | null;
}

export interface ExecutionFlowNodeItem {
  readonly nodeId: string;
  readonly layer: string;
  readonly label: string;
  readonly relationToNext: string | null;
  readonly status: EvidenceVerificationStatus;
  readonly evidenceId: string | null;
  readonly sourceRef: NavigationSourceReference | null;
}

export interface GroundedClaimItem {
  readonly claimId: string;
  readonly statement: string;
  readonly evidenceIds: readonly string[];
  readonly status: EvidenceVerificationStatus;
  readonly supportNote: string;
}

export interface VerifiableAnswerPayload {
  readonly answerId: string;
  readonly query: string;
  readonly intent: string;
  readonly stage:
    | "initial_matches"
    | "evidence_ready"
    | "flow_ready"
    | "streaming"
    | "validated"
    | "cancelled";
  readonly evidence: readonly VerifiedEvidenceRecord[];
  readonly flowNodes: readonly ExecutionFlowNodeItem[];
  readonly claims: readonly GroundedClaimItem[];
  readonly sections: {
    readonly directAnswer: string;
    readonly explanation: string;
    readonly uncertainties: readonly string[];
    readonly suggestedNext: string | null;
  };
  readonly validationSummary: {
    readonly verifiedCount: number;
    readonly inferredCount: number;
    readonly unverifiedCount: number;
    readonly staleCount: number;
    readonly totalClaims: number;
    readonly unsupportedClaims: number;
  };
  readonly durationMs: number;
}

export interface HiveSettings {
  readonly logLevel: LogLevel;
  readonly autoRefreshOnFocus: boolean;
  readonly scanner: ScannerSettings;
  readonly llm?: LlmSettings;
  readonly personality?: PersonalityConfig;
  readonly voice?: VoiceSettings;
  readonly memory?: MemorySettings;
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
      readonly type: "voice:getState";
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "voice:refreshDevices";
      readonly payload?: {
        readonly webviewDevices?: readonly VoiceAudioDevice[];
        readonly capabilities?: VoiceRuntimeCapabilities;
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "voice:selectDevices";
      readonly payload: {
        readonly inputDeviceId?: string;
        readonly outputDeviceId?: string;
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "voice:startMicTest";
      readonly payload?: {
        readonly backend?: VoiceCaptureBackend;
        readonly inputDeviceId?: string;
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "voice:stopMicTest";
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "voice:testSpeaker";
      readonly payload?: {
        readonly outputDeviceId?: string;
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "voice:reportPlaybackStatus";
      readonly payload: {
        readonly ok: boolean;
        readonly usedDefaultFallback?: boolean;
        readonly message?: string;
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "voice:startCapture";
      readonly payload?: {
        readonly mode?: "push_to_talk" | "vad";
        readonly backend?: VoiceCaptureBackend;
        readonly inputDeviceId?: string;
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "voice:pushAudioChunk";
      readonly payload: {
        readonly pcm16Base64: string;
        readonly sampleRate: number;
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "voice:stopCapture";
      readonly payload?: {
        readonly reason?: "user" | "vad" | "background" | "timeout";
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "voice:cancel";
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "voice:confirmTranscript";
      readonly payload: {
        readonly text: string;
        readonly mode?: InvestigationMode;
        readonly sessionId?: string;
        readonly autoSpeak?: boolean;
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "voice:speak";
      readonly payload: {
        readonly text: string;
        readonly utteranceId?: string;
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "voice:stopSpeaking";
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "memory:refresh";
      readonly payload?: {
        readonly workspaceId?: string;
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "memory:resumeInvestigation";
      readonly payload: {
        readonly investigationId: string;
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "memory:deleteInvestigation";
      readonly payload: {
        readonly investigationId: string;
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "memory:addNote";
      readonly payload: {
        readonly title: string;
        readonly content: string;
        readonly investigationId?: string;
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "memory:deleteNote";
      readonly payload: {
        readonly noteId: string;
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "memory:saveProjectSummary";
      readonly payload: {
        readonly summaryText: string;
        readonly architectureNotes?: string;
        readonly keyModules?: readonly string[];
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "memory:deleteProjectSummary";
      readonly payload: {
        readonly summaryId: string;
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "memory:deleteExternalResearch";
      readonly payload: {
        readonly researchId: string;
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "memory:clearAll";
      readonly payload?: {
        readonly workspaceId?: string;
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "memory:runRetention";
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "analysis:traceFeature";
      readonly payload: {
        readonly query: string;
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "analysis:callHierarchy";
      readonly payload: {
        readonly symbolName: string;
        readonly relativePath?: string;
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "analysis:dependencyGraph";
      readonly payload: {
        readonly relativePath: string;
        readonly maxDepth?: number;
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "analysis:changeImpact";
      readonly payload: {
        readonly symbolName: string;
        readonly relativePath?: string;
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "analysis:analyzeSelection";
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "analysis:verifiableInvestigate";
      readonly payload: {
        readonly query: string;
        readonly answerId?: string;
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "analysis:revalidateEvidence";
      readonly payload: {
        readonly answerId: string;
        readonly evidence: readonly VerifiedEvidenceRecord[];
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
      readonly type: "voice:state";
      readonly payload: VoiceSessionState;
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "voice:playAudio";
      readonly payload: {
        readonly utteranceId: string;
        readonly mimeType: "audio/wav";
        readonly audioBase64: string;
        readonly text: string;
        readonly outputDeviceId: string;
        readonly synthLatencyMs: number;
        readonly engine: VoiceTtsEngine;
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "voice:stopAudio";
      readonly payload: {
        readonly reason: "user" | "interrupt" | "error" | "dispose";
      };
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "memory:state";
      readonly payload: MemorySnapshotPayload;
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "memory:resumed";
      readonly payload: InvestigationResumeResult;
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "analysis:traceResult";
      readonly payload: FeatureTraceResult;
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "analysis:callHierarchyResult";
      readonly payload: CallHierarchyResult;
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "analysis:dependencyGraphResult";
      readonly payload: DependencyGraphResult;
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "analysis:changeImpactResult";
      readonly payload: ChangeImpactResult;
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "analysis:selectionResult";
      readonly payload: SelectedCodeAnalysisResult;
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "analysis:verifiableResult";
      readonly payload: VerifiableAnswerPayload;
    }
  | {
      readonly protocolVersion: typeof PROTOCOL_VERSION;
      readonly type: "analysis:evidenceValidated";
      readonly payload: {
        readonly answerId: string;
        readonly evidence: readonly VerifiedEvidenceRecord[];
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

function isValidVoiceCapabilities(raw: unknown): raw is VoiceRuntimeCapabilities {
  if (!isRecord(raw)) {
    return false;
  }
  const perm = raw["micPermission"];
  const ap = raw["audioProcessing"];
  const apValid =
    ap === undefined ||
    (isRecord(ap) &&
      typeof ap["echoCancellation"] === "boolean" &&
      typeof ap["noiseSuppression"] === "boolean" &&
      typeof ap["autoGainControl"] === "boolean");
  return (
    apValid &&
    typeof raw["mediaDevicesAvailable"] === "boolean" &&
    typeof raw["getUserMediaSupported"] === "boolean" &&
    typeof raw["webAudioSupported"] === "boolean" &&
    typeof raw["outputSelectionSupported"] === "boolean" &&
    typeof raw["deviceChangeEventsSupported"] === "boolean" &&
    (perm === "granted" ||
      perm === "denied" ||
      perm === "prompt" ||
      perm === "unsupported" ||
      perm === "unknown")
  );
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

    case "voice:getState":
      return {
        ok: true,
        message: { protocolVersion: PROTOCOL_VERSION, type: "voice:getState" },
      };

    case "voice:refreshDevices": {
      const payload = raw["payload"];
      if (payload === undefined) {
        return {
          ok: true,
          message: { protocolVersion: PROTOCOL_VERSION, type: "voice:refreshDevices" },
        };
      }
      if (!isRecord(payload)) {
        return { ok: false, reason: "voice:refreshDevices payload must be an object when provided." };
      }
      const rawCapabilities = payload["capabilities"];
      if (rawCapabilities !== undefined && !isValidVoiceCapabilities(rawCapabilities)) {
        return {
          ok: false,
          reason: "voice:refreshDevices payload.capabilities is invalid.",
        };
      }
      const rawDevices = payload["webviewDevices"];
      if (rawDevices === undefined) {
        return {
          ok: true,
          message: {
            protocolVersion: PROTOCOL_VERSION,
            type: "voice:refreshDevices",
            ...(rawCapabilities !== undefined ? { payload: { capabilities: rawCapabilities } } : {}),
          },
        };
      }
      if (!Array.isArray(rawDevices) || rawDevices.length > 64) {
        return {
          ok: false,
          reason: "voice:refreshDevices payload.webviewDevices must be an array of at most 64 items.",
        };
      }
      const webviewDevices: VoiceAudioDevice[] = [];
      for (const item of rawDevices) {
        if (
          !isRecord(item) ||
          typeof item["id"] !== "string" ||
          item["id"].trim() === "" ||
          item["id"].length > 256 ||
          typeof item["label"] !== "string" ||
          item["label"].length > 256 ||
          (item["kind"] !== "audioinput" && item["kind"] !== "audiooutput") ||
          (item["backend"] !== "webview" && item["backend"] !== "host")
        ) {
          return { ok: false, reason: "voice:refreshDevices contains an invalid audio device entry." };
        }
        webviewDevices.push({
          id: item["id"].trim(),
          label: item["label"].trim() || item["id"].trim(),
          kind: item["kind"],
          backend: item["backend"],
          ...(typeof item["isDefault"] === "boolean" ? { isDefault: item["isDefault"] } : {}),
        });
      }
      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "voice:refreshDevices",
          payload: {
            webviewDevices,
            ...(rawCapabilities !== undefined ? { capabilities: rawCapabilities } : {}),
          },
        },
      };
    }

    case "voice:startMicTest": {
      const payload = raw["payload"];
      if (payload === undefined) {
        return {
          ok: true,
          message: { protocolVersion: PROTOCOL_VERSION, type: "voice:startMicTest" },
        };
      }
      if (!isRecord(payload)) {
        return { ok: false, reason: "voice:startMicTest payload must be an object when provided." };
      }
      const backendRaw = payload["backend"];
      if (
        backendRaw !== undefined &&
        backendRaw !== "auto" &&
        backendRaw !== "webview" &&
        backendRaw !== "host"
      ) {
        return { ok: false, reason: "voice:startMicTest payload.backend is invalid." };
      }
      const inputRaw = payload["inputDeviceId"];
      if (inputRaw !== undefined && (typeof inputRaw !== "string" || inputRaw.length > 256)) {
        return { ok: false, reason: "voice:startMicTest payload.inputDeviceId is invalid." };
      }
      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "voice:startMicTest",
          payload: {
            ...(backendRaw !== undefined ? { backend: backendRaw } : {}),
            ...(typeof inputRaw === "string" ? { inputDeviceId: inputRaw.trim() } : {}),
          },
        },
      };
    }

    case "voice:stopMicTest":
      return {
        ok: true,
        message: { protocolVersion: PROTOCOL_VERSION, type: "voice:stopMicTest" },
      };

    case "voice:testSpeaker": {
      const payload = raw["payload"];
      if (payload === undefined) {
        return {
          ok: true,
          message: { protocolVersion: PROTOCOL_VERSION, type: "voice:testSpeaker" },
        };
      }
      if (!isRecord(payload)) {
        return { ok: false, reason: "voice:testSpeaker payload must be an object when provided." };
      }
      const outputRaw = payload["outputDeviceId"];
      if (outputRaw !== undefined && (typeof outputRaw !== "string" || outputRaw.length > 256)) {
        return { ok: false, reason: "voice:testSpeaker payload.outputDeviceId is invalid." };
      }
      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "voice:testSpeaker",
          ...(typeof outputRaw === "string" ? { payload: { outputDeviceId: outputRaw.trim() } } : {}),
        },
      };
    }

    case "voice:reportPlaybackStatus": {
      const payload = raw["payload"];
      if (!isRecord(payload) || typeof payload["ok"] !== "boolean") {
        return {
          ok: false,
          reason: "voice:reportPlaybackStatus requires a boolean payload.ok.",
        };
      }
      const fallbackRaw = payload["usedDefaultFallback"];
      if (fallbackRaw !== undefined && typeof fallbackRaw !== "boolean") {
        return {
          ok: false,
          reason: "voice:reportPlaybackStatus payload.usedDefaultFallback must be boolean.",
        };
      }
      const msgRaw = payload["message"];
      if (msgRaw !== undefined && (typeof msgRaw !== "string" || msgRaw.length > 512)) {
        return {
          ok: false,
          reason: "voice:reportPlaybackStatus payload.message is invalid.",
        };
      }
      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "voice:reportPlaybackStatus",
          payload: {
            ok: payload["ok"],
            ...(fallbackRaw !== undefined ? { usedDefaultFallback: fallbackRaw } : {}),
            ...(typeof msgRaw === "string" ? { message: msgRaw } : {}),
          },
        },
      };
    }

    case "voice:selectDevices": {
      const payload = raw["payload"];
      if (!isRecord(payload)) {
        return { ok: false, reason: "voice:selectDevices requires an object payload." };
      }
      const inputRaw = payload["inputDeviceId"];
      const outputRaw = payload["outputDeviceId"];
      if (inputRaw !== undefined && (typeof inputRaw !== "string" || inputRaw.length > 256)) {
        return { ok: false, reason: "voice:selectDevices payload.inputDeviceId is invalid." };
      }
      if (outputRaw !== undefined && (typeof outputRaw !== "string" || outputRaw.length > 256)) {
        return { ok: false, reason: "voice:selectDevices payload.outputDeviceId is invalid." };
      }
      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "voice:selectDevices",
          payload: {
            ...(typeof inputRaw === "string" ? { inputDeviceId: inputRaw.trim() } : {}),
            ...(typeof outputRaw === "string" ? { outputDeviceId: outputRaw.trim() } : {}),
          },
        },
      };
    }

    case "voice:startCapture": {
      const payload = raw["payload"];
      if (payload === undefined) {
        return {
          ok: true,
          message: { protocolVersion: PROTOCOL_VERSION, type: "voice:startCapture" },
        };
      }
      if (!isRecord(payload)) {
        return { ok: false, reason: "voice:startCapture payload must be an object when provided." };
      }
      const modeRaw = payload["mode"];
      if (modeRaw !== undefined && modeRaw !== "push_to_talk" && modeRaw !== "vad") {
        return { ok: false, reason: "voice:startCapture payload.mode must be push_to_talk or vad." };
      }
      const backendRaw = payload["backend"];
      if (
        backendRaw !== undefined &&
        backendRaw !== "auto" &&
        backendRaw !== "webview" &&
        backendRaw !== "host"
      ) {
        return { ok: false, reason: "voice:startCapture payload.backend is invalid." };
      }
      const inputRaw = payload["inputDeviceId"];
      if (inputRaw !== undefined && (typeof inputRaw !== "string" || inputRaw.length > 256)) {
        return { ok: false, reason: "voice:startCapture payload.inputDeviceId is invalid." };
      }
      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "voice:startCapture",
          payload: {
            ...(modeRaw !== undefined ? { mode: modeRaw } : {}),
            ...(backendRaw !== undefined ? { backend: backendRaw } : {}),
            ...(typeof inputRaw === "string" ? { inputDeviceId: inputRaw.trim() } : {}),
          },
        },
      };
    }

    case "voice:pushAudioChunk": {
      const payload = raw["payload"];
      if (
        !isRecord(payload) ||
        typeof payload["pcm16Base64"] !== "string" ||
        payload["pcm16Base64"].length === 0 ||
        payload["pcm16Base64"].length > 524_288 ||
        typeof payload["sampleRate"] !== "number" ||
        !Number.isFinite(payload["sampleRate"]) ||
        payload["sampleRate"] < 8000 ||
        payload["sampleRate"] > 96000
      ) {
        return {
          ok: false,
          reason: "voice:pushAudioChunk requires valid pcm16Base64 (<=512KB) and sampleRate (8000-96000).",
        };
      }
      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "voice:pushAudioChunk",
          payload: {
            pcm16Base64: payload["pcm16Base64"],
            sampleRate: Math.round(payload["sampleRate"]),
          },
        },
      };
    }

    case "voice:stopCapture": {
      const payload = raw["payload"];
      if (payload === undefined) {
        return {
          ok: true,
          message: { protocolVersion: PROTOCOL_VERSION, type: "voice:stopCapture" },
        };
      }
      if (!isRecord(payload)) {
        return { ok: false, reason: "voice:stopCapture payload must be an object when provided." };
      }
      const reasonRaw = payload["reason"];
      if (
        reasonRaw !== undefined &&
        reasonRaw !== "user" &&
        reasonRaw !== "vad" &&
        reasonRaw !== "background" &&
        reasonRaw !== "timeout"
      ) {
        return { ok: false, reason: "voice:stopCapture payload.reason is invalid." };
      }
      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "voice:stopCapture",
          ...(reasonRaw !== undefined ? { payload: { reason: reasonRaw } } : {}),
        },
      };
    }

    case "voice:cancel":
      return {
        ok: true,
        message: { protocolVersion: PROTOCOL_VERSION, type: "voice:cancel" },
      };

    case "voice:confirmTranscript": {
      const payload = raw["payload"];
      if (!isRecord(payload) || typeof payload["text"] !== "string" || payload["text"].trim() === "") {
        return { ok: false, reason: "voice:confirmTranscript requires a non-empty string payload.text." };
      }
      const modeRaw = payload["mode"];
      if (modeRaw !== undefined && modeRaw !== "search" && modeRaw !== "explain" && modeRaw !== "investigate") {
        return { ok: false, reason: "voice:confirmTranscript payload.mode is invalid." };
      }
      const sessionIdRaw = payload["sessionId"];
      if (sessionIdRaw !== undefined && (typeof sessionIdRaw !== "string" || sessionIdRaw.trim() === "")) {
        return { ok: false, reason: "voice:confirmTranscript payload.sessionId must be a non-empty string." };
      }
      const autoSpeakRaw = payload["autoSpeak"];
      if (autoSpeakRaw !== undefined && typeof autoSpeakRaw !== "boolean") {
        return { ok: false, reason: "voice:confirmTranscript payload.autoSpeak must be a boolean." };
      }
      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "voice:confirmTranscript",
          payload: {
            text: payload["text"].trim().slice(0, 8000),
            ...(modeRaw !== undefined ? { mode: modeRaw } : {}),
            ...(typeof sessionIdRaw === "string" ? { sessionId: sessionIdRaw.trim() } : {}),
            ...(autoSpeakRaw !== undefined ? { autoSpeak: autoSpeakRaw } : {}),
          },
        },
      };
    }

    case "voice:speak": {
      const payload = raw["payload"];
      if (!isRecord(payload) || typeof payload["text"] !== "string" || payload["text"].trim() === "") {
        return { ok: false, reason: "voice:speak requires a non-empty string payload.text." };
      }
      const utteranceIdRaw = payload["utteranceId"];
      if (
        utteranceIdRaw !== undefined &&
        (typeof utteranceIdRaw !== "string" || utteranceIdRaw.trim() === "" || utteranceIdRaw.length > 128)
      ) {
        return { ok: false, reason: "voice:speak payload.utteranceId is invalid." };
      }
      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "voice:speak",
          payload: {
            text: payload["text"].trim().slice(0, 8000),
            ...(typeof utteranceIdRaw === "string" ? { utteranceId: utteranceIdRaw.trim() } : {}),
          },
        },
      };
    }

    case "voice:stopSpeaking":
      return {
        ok: true,
        message: { protocolVersion: PROTOCOL_VERSION, type: "voice:stopSpeaking" },
      };

    case "memory:refresh": {
      const payload = raw["payload"];
      if (payload !== undefined && !isRecord(payload)) {
        return { ok: false, reason: "memory:refresh payload must be an object." };
      }
      const wsId = payload?.["workspaceId"];
      if (wsId !== undefined && (typeof wsId !== "string" || wsId.trim() === "" || wsId.length > 128)) {
        return { ok: false, reason: "memory:refresh payload.workspaceId must be a non-empty string." };
      }
      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "memory:refresh",
          ...(typeof wsId === "string" ? { payload: { workspaceId: wsId.trim() } } : {}),
        },
      };
    }

    case "memory:resumeInvestigation": {
      const payload = raw["payload"];
      if (
        !isRecord(payload) ||
        typeof payload["investigationId"] !== "string" ||
        payload["investigationId"].trim() === "" ||
        payload["investigationId"].length > 128
      ) {
        return { ok: false, reason: "memory:resumeInvestigation requires a valid payload.investigationId." };
      }
      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "memory:resumeInvestigation",
          payload: { investigationId: payload["investigationId"].trim() },
        },
      };
    }

    case "memory:deleteInvestigation": {
      const payload = raw["payload"];
      if (
        !isRecord(payload) ||
        typeof payload["investigationId"] !== "string" ||
        payload["investigationId"].trim() === "" ||
        payload["investigationId"].length > 128
      ) {
        return { ok: false, reason: "memory:deleteInvestigation requires a valid payload.investigationId." };
      }
      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "memory:deleteInvestigation",
          payload: { investigationId: payload["investigationId"].trim() },
        },
      };
    }

    case "memory:addNote": {
      const payload = raw["payload"];
      if (
        !isRecord(payload) ||
        typeof payload["title"] !== "string" ||
        payload["title"].trim() === "" ||
        typeof payload["content"] !== "string" ||
        payload["content"].trim() === ""
      ) {
        return { ok: false, reason: "memory:addNote requires non-empty payload.title and payload.content." };
      }
      const invId = payload["investigationId"];
      if (invId !== undefined && (typeof invId !== "string" || invId.trim() === "" || invId.length > 128)) {
        return { ok: false, reason: "memory:addNote payload.investigationId is invalid." };
      }
      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "memory:addNote",
          payload: {
            title: payload["title"].trim().slice(0, 160),
            content: payload["content"].trim().slice(0, 4000),
            ...(typeof invId === "string" ? { investigationId: invId.trim() } : {}),
          },
        },
      };
    }

    case "memory:deleteNote": {
      const payload = raw["payload"];
      if (
        !isRecord(payload) ||
        typeof payload["noteId"] !== "string" ||
        payload["noteId"].trim() === "" ||
        payload["noteId"].length > 128
      ) {
        return { ok: false, reason: "memory:deleteNote requires a valid payload.noteId." };
      }
      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "memory:deleteNote",
          payload: { noteId: payload["noteId"].trim() },
        },
      };
    }

    case "memory:saveProjectSummary": {
      const payload = raw["payload"];
      if (
        !isRecord(payload) ||
        typeof payload["summaryText"] !== "string" ||
        payload["summaryText"].trim() === ""
      ) {
        return { ok: false, reason: "memory:saveProjectSummary requires a non-empty payload.summaryText." };
      }
      const archNotes = payload["architectureNotes"];
      if (archNotes !== undefined && typeof archNotes !== "string") {
        return { ok: false, reason: "memory:saveProjectSummary payload.architectureNotes must be a string." };
      }
      const keyModsRaw = payload["keyModules"];
      if (
        keyModsRaw !== undefined &&
        (!Array.isArray(keyModsRaw) || !keyModsRaw.every((item) => typeof item === "string"))
      ) {
        return { ok: false, reason: "memory:saveProjectSummary payload.keyModules must be an array of strings." };
      }
      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "memory:saveProjectSummary",
          payload: {
            summaryText: payload["summaryText"].trim().slice(0, 4000),
            ...(typeof archNotes === "string"
              ? { architectureNotes: archNotes.trim().slice(0, 4000) }
              : {}),
            ...(Array.isArray(keyModsRaw)
              ? {
                  keyModules: keyModsRaw
                    .map((item) => item.trim())
                    .filter((item) => item.length > 0)
                    .slice(0, 40),
                }
              : {}),
          },
        },
      };
    }

    case "memory:deleteProjectSummary": {
      const payload = raw["payload"];
      if (
        !isRecord(payload) ||
        typeof payload["summaryId"] !== "string" ||
        payload["summaryId"].trim() === "" ||
        payload["summaryId"].length > 128
      ) {
        return { ok: false, reason: "memory:deleteProjectSummary requires a valid payload.summaryId." };
      }
      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "memory:deleteProjectSummary",
          payload: { summaryId: payload["summaryId"].trim() },
        },
      };
    }

    case "memory:deleteExternalResearch": {
      const payload = raw["payload"];
      if (
        !isRecord(payload) ||
        typeof payload["researchId"] !== "string" ||
        payload["researchId"].trim() === "" ||
        payload["researchId"].length > 128
      ) {
        return {
          ok: false,
          reason: "memory:deleteExternalResearch requires a valid payload.researchId.",
        };
      }
      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "memory:deleteExternalResearch",
          payload: { researchId: payload["researchId"].trim() },
        },
      };
    }

    case "memory:clearAll": {
      const payload = raw["payload"];
      if (payload !== undefined && !isRecord(payload)) {
        return { ok: false, reason: "memory:clearAll payload must be an object." };
      }
      const wsId = payload?.["workspaceId"];
      if (wsId !== undefined && (typeof wsId !== "string" || wsId.trim() === "" || wsId.length > 128)) {
        return { ok: false, reason: "memory:clearAll payload.workspaceId is invalid." };
      }
      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "memory:clearAll",
          ...(typeof wsId === "string" ? { payload: { workspaceId: wsId.trim() } } : {}),
        },
      };
    }

    case "memory:runRetention":
      return {
        ok: true,
        message: { protocolVersion: PROTOCOL_VERSION, type: "memory:runRetention" },
      };

    case "analysis:traceFeature": {
      const payload = raw["payload"];
      if (!isRecord(payload) || typeof payload["query"] !== "string" || payload["query"].trim() === "") {
        return { ok: false, reason: "analysis:traceFeature requires a non-empty string payload.query." };
      }
      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "analysis:traceFeature",
          payload: { query: payload["query"].trim().slice(0, 500) },
        },
      };
    }

    case "analysis:callHierarchy": {
      const payload = raw["payload"];
      if (
        !isRecord(payload) ||
        typeof payload["symbolName"] !== "string" ||
        payload["symbolName"].trim() === ""
      ) {
        return {
          ok: false,
          reason: "analysis:callHierarchy requires a non-empty string payload.symbolName.",
        };
      }
      const rel = payload["relativePath"];
      if (rel !== undefined && (typeof rel !== "string" || !isSafeRelativeReferencePath(rel))) {
        return { ok: false, reason: "analysis:callHierarchy payload.relativePath is invalid." };
      }
      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "analysis:callHierarchy",
          payload: {
            symbolName: payload["symbolName"].trim().slice(0, 200),
            ...(typeof rel === "string" ? { relativePath: rel.trim() } : {}),
          },
        },
      };
    }

    case "analysis:dependencyGraph": {
      const payload = raw["payload"];
      if (
        !isRecord(payload) ||
        typeof payload["relativePath"] !== "string" ||
        !isSafeRelativeReferencePath(payload["relativePath"])
      ) {
        return {
          ok: false,
          reason: "analysis:dependencyGraph requires a safe relative payload.relativePath.",
        };
      }
      const depth = payload["maxDepth"];
      if (depth !== undefined && (typeof depth !== "number" || !Number.isInteger(depth) || depth < 1 || depth > 4)) {
        return { ok: false, reason: "analysis:dependencyGraph payload.maxDepth must be 1..4." };
      }
      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "analysis:dependencyGraph",
          payload: {
            relativePath: payload["relativePath"].trim(),
            ...(typeof depth === "number" ? { maxDepth: depth } : {}),
          },
        },
      };
    }

    case "analysis:changeImpact": {
      const payload = raw["payload"];
      if (
        !isRecord(payload) ||
        typeof payload["symbolName"] !== "string" ||
        payload["symbolName"].trim() === ""
      ) {
        return {
          ok: false,
          reason: "analysis:changeImpact requires a non-empty string payload.symbolName.",
        };
      }
      const rel = payload["relativePath"];
      if (rel !== undefined && (typeof rel !== "string" || !isSafeRelativeReferencePath(rel))) {
        return { ok: false, reason: "analysis:changeImpact payload.relativePath is invalid." };
      }
      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "analysis:changeImpact",
          payload: {
            symbolName: payload["symbolName"].trim().slice(0, 200),
            ...(typeof rel === "string" ? { relativePath: rel.trim() } : {}),
          },
        },
      };
    }

    case "analysis:analyzeSelection":
      return {
        ok: true,
        message: { protocolVersion: PROTOCOL_VERSION, type: "analysis:analyzeSelection" },
      };

    case "analysis:verifiableInvestigate": {
      const payload = raw["payload"];
      if (
        !isRecord(payload) ||
        typeof payload["query"] !== "string" ||
        payload["query"].trim() === ""
      ) {
        return {
          ok: false,
          reason: "analysis:verifiableInvestigate requires a non-empty string payload.query.",
        };
      }
      const answerIdRaw = payload["answerId"];
      if (answerIdRaw !== undefined && (typeof answerIdRaw !== "string" || answerIdRaw.length > 100)) {
        return {
          ok: false,
          reason: "analysis:verifiableInvestigate payload.answerId must be a short string.",
        };
      }
      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "analysis:verifiableInvestigate",
          payload: {
            query: payload["query"].trim().slice(0, 500),
            ...(typeof answerIdRaw === "string" ? { answerId: answerIdRaw.trim() } : {}),
          },
        },
      };
    }

    case "analysis:revalidateEvidence": {
      const payload = raw["payload"];
      if (
        !isRecord(payload) ||
        typeof payload["answerId"] !== "string" ||
        payload["answerId"].trim() === "" ||
        !Array.isArray(payload["evidence"]) ||
        payload["evidence"].length > 40
      ) {
        return {
          ok: false,
          reason: "analysis:revalidateEvidence requires answerId and an evidence array (<= 40).",
        };
      }
      const validEvidence: VerifiedEvidenceRecord[] = [];
      for (const item of payload["evidence"]) {
        if (
          !isRecord(item) ||
          typeof item["evidenceId"] !== "string" ||
          typeof item["relativePath"] !== "string" ||
          !isSafeRelativeReferencePath(item["relativePath"])
        ) {
          return { ok: false, reason: "analysis:revalidateEvidence contains an invalid evidence item." };
        }
        const startLine = parsePositiveInt(item["startLine"]);
        const endLine = parsePositiveInt(item["endLine"]);
        if (startLine === undefined || endLine === undefined || endLine < startLine) {
          return { ok: false, reason: "analysis:revalidateEvidence contains invalid line numbers." };
        }
        const rootIdRaw = item["rootId"];
        const rootNameRaw = item["rootName"];
        const symbolNameRaw = item["symbolName"];
        const contentHashRaw = item["contentHash"];
        const statusRaw = item["status"];
        const status: EvidenceVerificationStatus =
          statusRaw === "VERIFIED" ||
          statusRaw === "INFERRED" ||
          statusRaw === "UNVERIFIED" ||
          statusRaw === "STALE"
            ? statusRaw
            : "UNVERIFIED";
        validEvidence.push({
          evidenceId: item["evidenceId"].slice(0, 64),
          ...(typeof rootIdRaw === "string" ? { rootId: rootIdRaw.slice(0, 128) } : {}),
          ...(typeof rootNameRaw === "string" ? { rootName: rootNameRaw.slice(0, 128) } : {}),
          relativePath: item["relativePath"].trim(),
          language: typeof item["language"] === "string" ? (item["language"] as VerifiedEvidenceRecord["language"]) : "text",
          symbolName: typeof symbolNameRaw === "string" ? symbolNameRaw.slice(0, 200) : null,
          symbolType: typeof item["symbolType"] === "string" ? item["symbolType"].slice(0, 64) : "range",
          startLine,
          endLine,
          excerpt: typeof item["excerpt"] === "string" ? item["excerpt"].slice(0, 8000) : "",
          contentHash: typeof contentHashRaw === "string" ? contentHashRaw.slice(0, 128) : null,
          evidenceCategory:
            item["evidenceCategory"] === "definition" || item["evidenceCategory"] === "architecture_hop"
              ? item["evidenceCategory"]
              : "source_match",
          relationshipType:
            typeof item["relationshipType"] === "string" ? item["relationshipType"].slice(0, 64) : "match",
          status,
          statusReason: typeof item["statusReason"] === "string" ? item["statusReason"].slice(0, 500) : null,
        });
      }
      return {
        ok: true,
        message: {
          protocolVersion: PROTOCOL_VERSION,
          type: "analysis:revalidateEvidence",
          payload: {
            answerId: payload["answerId"].trim().slice(0, 100),
            evidence: validEvidence,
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
    type === "voice:state" ||
    type === "voice:playAudio" ||
    type === "voice:stopAudio" ||
    type === "memory:state" ||
    type === "memory:resumed" ||
    type === "analysis:traceResult" ||
    type === "analysis:callHierarchyResult" ||
    type === "analysis:dependencyGraphResult" ||
    type === "analysis:changeImpactResult" ||
    type === "analysis:selectionResult" ||
    type === "analysis:verifiableResult" ||
    type === "analysis:evidenceValidated" ||
    type === "diagnostics:pong" ||
    type === "diagnostics:event" ||
    type === "error:protocol"
  );
}
