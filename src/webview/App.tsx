import { useCallback, useEffect, useRef, useState, type JSX } from "react";
import {
  PROTOCOL_VERSION,
  isExtensionMessage,
  type AgentInvestigationState,
  type BridgeCommandId,
  type CallHierarchyResult,
  type ChangeImpactResult,
  type ConversationSessionSnapshot,
  type ConversationSummaryItem,
  type DependencyGraphResult,
  type DiagnosticEvent,
  type FeatureTraceResult,
  type HiveSettings,
  type HumourLevel,
  type InvestigationMode,
  type InvestigationResumeResult,
  type MemorySnapshotPayload,
  type NavigationOutcome,
  type NavigationSourceReference,
  type PersonalityMode,
  type PlannedCapability,
  type RetrievalSearchResponse,
  type SelectedCodeAnalysisResult,
  type VerifiableAnswerPayload,
  type VoiceSessionState,
  type WorkspaceStatus,
} from "../contracts/messages.js";
import { AgentCard } from "./components/AgentCard.js";
import { CapabilitiesList } from "./components/CapabilitiesList.js";
import { ConversationCard } from "./components/ConversationCard.js";
import { DiagnosticsPanel } from "./components/DiagnosticsPanel.js";
import { Header, type ConnectionState } from "./components/Header.js";
import { IntelligenceCard } from "./components/IntelligenceCard.js";
import { MemoryCard } from "./components/MemoryCard.js";
import { ScanSummaryCard, type LiveScanProgress } from "./components/ScanSummaryCard.js";
import { SearchCard } from "./components/SearchCard.js";
import { WorkspaceCard } from "./components/WorkspaceCard.js";
import { sendToExtension } from "./vscodeApi.js";
import { WebviewAudioEngine } from "./voice/webAudioEngine.js";
import { isExplicitHostDeviceId, resolveHostInputDevice } from "../voice/deviceMapping.js";

const MAX_DIAGNOSTIC_EVENTS = 10;

export function App(): JSX.Element {
  const [connectionState, setConnectionState] = useState<ConnectionState>("connecting");
  const [status, setStatus] = useState<WorkspaceStatus | null>(null);
  const [settings, setSettings] = useState<HiveSettings | null>(null);
  const [capabilities, setCapabilities] = useState<readonly PlannedCapability[]>([]);
  const [events, setEvents] = useState<readonly DiagnosticEvent[]>([]);
  const [liveProgress, setLiveProgress] = useState<LiveScanProgress | null>(null);
  const [searchResult, setSearchResult] = useState<RetrievalSearchResponse | null>(null);
  const [navigationOutcome, setNavigationOutcome] = useState<NavigationOutcome | null>(null);
  const [agentState, setAgentState] = useState<AgentInvestigationState | null>(null);
  const [conversationSession, setConversationSession] =
    useState<ConversationSessionSnapshot | null>(null);
  const [conversationSessions, setConversationSessions] = useState<
    readonly ConversationSummaryItem[]
  >([]);
  const [voiceState, setVoiceState] = useState<VoiceSessionState | null>(null);
  const [voiceLocalError, setVoiceLocalError] = useState<string | null>(null);
  const [voiceFallbackNotice, setVoiceFallbackNotice] = useState<string | null>(null);
  const [memorySnapshot, setMemorySnapshot] = useState<MemorySnapshotPayload | null>(null);
  const [lastResumeResult, setLastResumeResult] = useState<InvestigationResumeResult | null>(null);
  const [traceResult, setTraceResult] = useState<FeatureTraceResult | null>(null);
  const [callHierarchyResult, setCallHierarchyResult] = useState<CallHierarchyResult | null>(null);
  const [dependencyGraphResult, setDependencyGraphResult] =
    useState<DependencyGraphResult | null>(null);
  const [changeImpactResult, setChangeImpactResult] = useState<ChangeImpactResult | null>(null);
  const [selectionAnalysisResult, setSelectionAnalysisResult] =
    useState<SelectedCodeAnalysisResult | null>(null);
  const [verifiableAnswer, setVerifiableAnswer] = useState<VerifiableAnswerPayload | null>(null);
  const audioEngineRef = useRef<WebviewAudioEngine | null>(null);
  const settingsRef = useRef<HiveSettings | null>(null);
  const voiceStateRef = useRef<VoiceSessionState | null>(null);
  const bargeInMonitorActiveRef = useRef(false);
  const startVoiceCaptureRef = useRef<(() => void) | null>(null);
  const activeAgentRunIdRef = useRef<string | null>(null);
  const supersededAgentRunsRef = useRef<Set<string>>(new Set());
  const [isSearching, setIsSearching] = useState(false);
  const [lastError, setLastError] = useState<string | null>(null);
  const [lastPingLatency, setLastPingLatency] = useState<string | null>(null);

  const appendEvent = useCallback((event: DiagnosticEvent) => {
    setEvents((prev) => [event, ...prev].slice(0, MAX_DIAGNOSTIC_EVENTS));
  }, []);

  useEffect(() => {
    settingsRef.current = settings;
  }, [settings]);

  useEffect(() => {
    const audioEngine = new WebviewAudioEngine();
    audioEngineRef.current = audioEngine;

    const handleVisibilityChange = (): void => {
      if (document.hidden) {
        audioEngine.stopCapture();
        audioEngine.stopPlayback();
        sendToExtension({
          protocolVersion: PROTOCOL_VERSION,
          type: "voice:stopCapture",
          payload: { reason: "background" },
        });
        sendToExtension({
          protocolVersion: PROTOCOL_VERSION,
          type: "voice:stopSpeaking",
        });
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);

    const handleMessage = (event: MessageEvent<unknown>): void => {
      const data = event.data;
      if (!isExtensionMessage(data)) {
        return;
      }

      switch (data.type) {
        case "state:snapshot":
          setConnectionState("connected");
          setStatus(data.payload.status);
          setSettings(data.payload.settings);
          settingsRef.current = data.payload.settings;
          setCapabilities(data.payload.capabilities);
          if (data.payload.status.scanSummary !== null) {
            setLiveProgress(null);
          }
          setLastError(null);
          void Promise.all([audioEngine.enumerateDevices(), audioEngine.detectCapabilities()]).then(
            ([webviewDevices, voiceCapabilities]) => {
              sendToExtension({
                protocolVersion: PROTOCOL_VERSION,
                type: "voice:refreshDevices",
                payload: { webviewDevices, capabilities: voiceCapabilities },
              });
            }
          );
          return;

        case "scan:progress":
          setLiveProgress(data.payload);
          return;

        case "retrieval:result":
          setIsSearching(false);
          setSearchResult(data.payload);
          setNavigationOutcome(null);
          return;

        case "navigation:result":
          setNavigationOutcome(data.payload);
          return;

        case "agent:state": {
          const incoming = data.payload;
          if (supersededAgentRunsRef.current.has(incoming.runId)) {
            return;
          }
          if (
            activeAgentRunIdRef.current !== null &&
            activeAgentRunIdRef.current !== incoming.runId
          ) {
            // Only accept a new runId if it is starting/active, or if the prior run already finished.
            supersededAgentRunsRef.current.add(activeAgentRunIdRef.current);
          }
          activeAgentRunIdRef.current = incoming.runId;
          setAgentState(incoming);
          return;
        }

        case "conversation:state":
          setConversationSession(data.payload.session);
          setConversationSessions(data.payload.sessions);
          return;

        case "voice:state": {
          const prevVoice = voiceStateRef.current;
          setVoiceState(data.payload);
          voiceStateRef.current = data.payload;
          if (
            data.payload.status !== "listening" &&
            !data.payload.micTestActive &&
            !bargeInMonitorActiveRef.current
          ) {
            audioEngine.stopCapture();
          }
          if (
            prevVoice?.selectedOutputDeviceId !== data.payload.selectedOutputDeviceId &&
            data.payload.status === "speaking"
          ) {
            void audioEngine.switchOutputDevice(data.payload.selectedOutputDeviceId);
          }
          if (data.payload.status === "idle" || data.payload.status === "listening") {
            setVoiceLocalError(null);
          }
          if (data.payload.status === "idle" || data.payload.status === "error") {
            setVoiceFallbackNotice(null);
          }
          return;
        }

        case "voice:playAudio":
          setVoiceLocalError(null);
          void audioEngine.playWavBase64({
            wavBase64: data.payload.audioBase64,
            outputDeviceId: data.payload.outputDeviceId,
            onEnded: () => {
              if (bargeInMonitorActiveRef.current) {
                bargeInMonitorActiveRef.current = false;
                audioEngine.stopCapture();
              }
              sendToExtension({
                protocolVersion: PROTOCOL_VERSION,
                type: "voice:reportPlaybackStatus",
                payload: { ok: true },
              });
              sendToExtension({ protocolVersion: PROTOCOL_VERSION, type: "voice:stopSpeaking" });
            },
            onError: (errMsg) => {
              if (bargeInMonitorActiveRef.current) {
                bargeInMonitorActiveRef.current = false;
                audioEngine.stopCapture();
              }
              setVoiceLocalError(errMsg);
              sendToExtension({
                protocolVersion: PROTOCOL_VERSION,
                type: "voice:reportPlaybackStatus",
                payload: { ok: false, message: errMsg },
              });
              sendToExtension({ protocolVersion: PROTOCOL_VERSION, type: "voice:stopSpeaking" });
            },
            onOutputFallback: (reason) => {
              setVoiceFallbackNotice(reason);
              sendToExtension({
                protocolVersion: PROTOCOL_VERSION,
                type: "voice:reportPlaybackStatus",
                payload: { ok: true, usedDefaultFallback: true, message: reason },
              });
            },
          });
          if (
            !data.payload.utteranceId.startsWith("spk-test-") &&
            settingsRef.current?.voice?.bargeInDuringSpeech !== false &&
            voiceStateRef.current?.capabilities?.getUserMediaSupported &&
            !audioEngine.isCapturing()
          ) {
            const voiceCfg = settingsRef.current?.voice;
            const selectedInput =
              voiceStateRef.current?.selectedInputDeviceId ?? voiceCfg?.inputDeviceId ?? "default";
            if (!isExplicitHostDeviceId(selectedInput, voiceStateRef.current?.inputDevices ?? [])) {
              bargeInMonitorActiveRef.current = true;
              void audioEngine
                .startWebAudioCapture(
                  {
                    inputDeviceId: selectedInput,
                    vadEnabled: false,
                    vadSensitivity: voiceCfg?.vadSensitivity ?? 0.45,
                    vadSilenceMs: voiceCfg?.vadSilenceMs ?? 1200,
                    echoCancellation: voiceCfg?.echoCancellation ?? true,
                    monitorOnly: true,
                  },
                  {
                    onPcm16kBase64: () => undefined,
                    onLevel: () => undefined,
                    onVadSpeechEnd: () => undefined,
                    onBargeInSpeech: () => {
                      bargeInMonitorActiveRef.current = false;
                      audioEngine.stopCapture();
                      audioEngine.stopPlayback();
                      sendToExtension({ protocolVersion: PROTOCOL_VERSION, type: "voice:stopSpeaking" });
                      startVoiceCaptureRef.current?.();
                    },
                    onError: () => {
                      bargeInMonitorActiveRef.current = false;
                    },
                  }
                )
                .catch(() => {
                  bargeInMonitorActiveRef.current = false;
                });
            }
          }
          return;

        case "voice:stopAudio":
          if (bargeInMonitorActiveRef.current) {
            bargeInMonitorActiveRef.current = false;
            audioEngine.stopCapture();
          }
          audioEngine.stopPlayback();
          return;

        case "memory:state":
          setMemorySnapshot(data.payload);
          if (data.payload.lastResumeResult !== undefined) {
            setLastResumeResult(data.payload.lastResumeResult);
          }
          return;

        case "memory:resumed":
          setLastResumeResult(data.payload);
          return;

        case "analysis:traceResult":
          setTraceResult(data.payload);
          return;

        case "analysis:callHierarchyResult":
          setCallHierarchyResult(data.payload);
          return;

        case "analysis:dependencyGraphResult":
          setDependencyGraphResult(data.payload);
          return;

        case "analysis:changeImpactResult":
          setChangeImpactResult(data.payload);
          return;

        case "analysis:selectionResult":
          setSelectionAnalysisResult(data.payload);
          return;

        case "analysis:verifiableResult":
          setVerifiableAnswer(data.payload);
          return;

        case "analysis:evidenceValidated":
          setVerifiableAnswer((prev) => {
            if (!prev || prev.answerId !== data.payload.answerId) {
              return prev;
            }
            const evidence = data.payload.evidence;
            return {
              ...prev,
              evidence,
              validationSummary: {
                ...prev.validationSummary,
                verifiedCount: evidence.filter((e) => e.status === "VERIFIED").length,
                inferredCount: evidence.filter((e) => e.status === "INFERRED").length,
                unverifiedCount: evidence.filter((e) => e.status === "UNVERIFIED").length,
                staleCount: evidence.filter((e) => e.status === "STALE").length,
              },
            };
          });
          return;

        case "diagnostics:pong": {
          const sentMs = Number(data.payload.nonce);
          const label = Number.isFinite(sentMs)
            ? `${Math.max(0, Date.now() - sentMs)} ms`
            : data.payload.respondedAt.slice(11, 19);
          setLastPingLatency(label);
          appendEvent({
            id: `pong-${data.payload.nonce}`,
            timestamp: data.payload.respondedAt,
            level: "info",
            source: "bridge",
            message: `Host responded to ping (${label}).`,
          });
          return;
        }

        case "diagnostics:event":
          appendEvent(data.payload);
          return;

        case "error:protocol":
          setIsSearching(false);
          setAgentState((prev) =>
            prev && prev.status === "running"
              ? {
                  ...prev,
                  status: "failed",
                  errorMessage: `${data.payload.code}: ${data.payload.message}`,
                }
              : prev
          );
          setConversationSession((prev) =>
            prev && prev.isRunning
              ? {
                  ...prev,
                  isRunning: false,
                  statusMessage: `${data.payload.code}: ${data.payload.message}`,
                }
              : prev
          );
          setConnectionState("error");
          setLastError(`${data.payload.code}: ${data.payload.message}`);
          appendEvent({
            id: `err-${Date.now()}`,
            timestamp: new Date().toISOString(),
            level: "error",
            source: "bridge",
            message: `${data.payload.code}: ${data.payload.message}`,
          });
          return;
      }
    };

    const disposeDeviceChange = audioEngine.onDeviceChange(() => {
      void Promise.all([audioEngine.enumerateDevices(), audioEngine.detectCapabilities()]).then(
        ([webviewDevices, voiceCapabilities]) => {
          sendToExtension({
            protocolVersion: PROTOCOL_VERSION,
            type: "voice:refreshDevices",
            payload: { webviewDevices, capabilities: voiceCapabilities },
          });
        }
      );
    });

    window.addEventListener("message", handleMessage);
    sendToExtension({ protocolVersion: PROTOCOL_VERSION, type: "webview:ready" });

    return () => {
      disposeDeviceChange();
      window.removeEventListener("message", handleMessage);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      audioEngine.dispose();
      audioEngineRef.current = null;
    };
  }, [appendEvent]);

  const handleRefresh = useCallback(() => {
    sendToExtension({ protocolVersion: PROTOCOL_VERSION, type: "workspace:refresh" });
  }, []);

  const handleScan = useCallback(() => {
    sendToExtension({ protocolVersion: PROTOCOL_VERSION, type: "workspace:scan" });
  }, []);

  const handleCancelScan = useCallback(() => {
    sendToExtension({ protocolVersion: PROTOCOL_VERSION, type: "workspace:cancelScan" });
  }, []);

  const handleSearch = useCallback((query: string) => {
    setIsSearching(true);
    setNavigationOutcome(null);
    sendToExtension({
      protocolVersion: PROTOCOL_VERSION,
      type: "retrieval:search",
      payload: { query },
    });
  }, []);

  const handleNavigate = useCallback((reference: NavigationSourceReference) => {
    sendToExtension({
      protocolVersion: PROTOCOL_VERSION,
      type: "navigation:open",
      payload: reference,
    });
  }, []);

  const handleInvestigate = useCallback((query: string, mode: InvestigationMode) => {
    sendToExtension({
      protocolVersion: PROTOCOL_VERSION,
      type: "agent:investigate",
      payload: { query, mode },
    });
  }, []);

  const handleCancelInvestigation = useCallback((runId?: string) => {
    sendToExtension({
      protocolVersion: PROTOCOL_VERSION,
      type: "agent:cancel",
      ...(runId !== undefined ? { payload: { runId } } : {}),
    });
  }, []);

  const handleConversationSend = useCallback(
    (query: string, mode: InvestigationMode, sessionId?: string) => {
      sendToExtension({
        protocolVersion: PROTOCOL_VERSION,
        type: "conversation:send",
        payload: {
          query,
          mode,
          ...(sessionId !== undefined ? { sessionId } : {}),
          modality: "text",
        },
      });
    },
    []
  );

  const handleConversationCancel = useCallback((sessionId?: string) => {
    sendToExtension({
      protocolVersion: PROTOCOL_VERSION,
      type: "conversation:cancel",
      ...(sessionId !== undefined ? { payload: { sessionId } } : {}),
    });
  }, []);

  const handleConversationNewSession = useCallback(() => {
    sendToExtension({
      protocolVersion: PROTOCOL_VERSION,
      type: "conversation:newSession",
    });
  }, []);

  const handleConversationSwitchSession = useCallback((sessionId: string) => {
    sendToExtension({
      protocolVersion: PROTOCOL_VERSION,
      type: "conversation:switchSession",
      payload: { sessionId },
    });
  }, []);

  const handleConversationSetPersonality = useCallback(
    (update: {
      readonly mode?: PersonalityMode;
      readonly humourLevel?: HumourLevel;
      readonly sessionId?: string;
    }) => {
      sendToExtension({
        protocolVersion: PROTOCOL_VERSION,
        type: "conversation:setPersonality",
        payload: update,
      });
    },
    []
  );

  const handlePing = useCallback(() => {
    sendToExtension({
      protocolVersion: PROTOCOL_VERSION,
      type: "diagnostics:ping",
      payload: { nonce: String(Date.now()) },
    });
  }, []);

  const handleCommand = useCallback((command: BridgeCommandId) => {
    sendToExtension({
      protocolVersion: PROTOCOL_VERSION,
      type: "command:execute",
      payload: { command },
    });
  }, []);

  const handleRefreshVoiceDevices = useCallback(() => {
    const engine = audioEngineRef.current;
    if (engine === null) {
      sendToExtension({ protocolVersion: PROTOCOL_VERSION, type: "voice:refreshDevices" });
      return;
    }
    void Promise.all([engine.enumerateDevices(), engine.detectCapabilities()]).then(
      ([webviewDevices, voiceCapabilities]) => {
        sendToExtension({
          protocolVersion: PROTOCOL_VERSION,
          type: "voice:refreshDevices",
          payload: { webviewDevices, capabilities: voiceCapabilities },
        });
      }
    );
  }, []);

  const handleSelectVoiceDevices = useCallback(
    (update: { readonly inputDeviceId?: string; readonly outputDeviceId?: string }) => {
      const engine = audioEngineRef.current;
      const currentState = voiceStateRef.current;
      if (update.inputDeviceId !== undefined) {
        setVoiceFallbackNotice(null);
        setVoiceLocalError(null);
      }
      if (
        update.outputDeviceId !== undefined &&
        currentState?.status === "speaking" &&
        engine !== null
      ) {
        void engine.switchOutputDevice(update.outputDeviceId).then((res) => {
          if (!res.ok && res.reason !== undefined) {
            setVoiceFallbackNotice(res.reason);
            sendToExtension({
              protocolVersion: PROTOCOL_VERSION,
              type: "voice:reportPlaybackStatus",
              payload: { ok: true, usedDefaultFallback: true, message: res.reason },
            });
          }
        });
      }
      sendToExtension({
        protocolVersion: PROTOCOL_VERSION,
        type: "voice:selectDevices",
        payload: update,
      });

      // Switch Webview capture stream seamlessly when switching input devices mid-capture.
      if (
        update.inputDeviceId !== undefined &&
        engine !== null &&
        currentState?.captureBackend === "webview" &&
        (currentState.status === "listening" || currentState.micTestActive)
      ) {
        const voiceCfg = settingsRef.current?.voice;
        const newInput = update.inputDeviceId;
        const knownInputs = currentState.inputDevices ?? [];
        if (isExplicitHostDeviceId(newInput, knownInputs)) {
          engine.stopCapture();
          sendToExtension({
            protocolVersion: PROTOCOL_VERSION,
            type: currentState.micTestActive ? "voice:startMicTest" : "voice:startCapture",
            payload: { backend: "host", inputDeviceId: newInput },
          });
          return;
        }
        void engine
          .startWebAudioCapture(
            {
              inputDeviceId: newInput,
              vadEnabled: !currentState.micTestActive && (voiceCfg?.vadEnabled ?? true),
              vadSensitivity: voiceCfg?.vadSensitivity ?? 0.45,
              vadSilenceMs: voiceCfg?.vadSilenceMs ?? 1200,
              echoCancellation: voiceCfg?.echoCancellation ?? true,
            },
            {
              onPcm16kBase64: (pcm16Base64, sampleRate) => {
                sendToExtension({
                  protocolVersion: PROTOCOL_VERSION,
                  type: "voice:pushAudioChunk",
                  payload: { pcm16Base64, sampleRate },
                });
              },
              onLevel: () => undefined,
              onVadSpeechEnd: () => {
                engine.stopCapture();
                sendToExtension({
                  protocolVersion: PROTOCOL_VERSION,
                  type: "voice:stopCapture",
                  payload: { reason: "vad" },
                });
              },
              onError: (err) => {
                engine.stopCapture();
                setVoiceLocalError(err.message);
                sendToExtension({ protocolVersion: PROTOCOL_VERSION, type: "voice:cancel" });
              },
            }
          )
          .catch((error) => {
            engine.stopCapture();
            const message = error instanceof Error ? error.message : String(error);
            if ((voiceCfg?.captureBackend ?? "auto") === "auto") {
              const resolved = resolveHostInputDevice({
                requestedDeviceId: newInput,
                knownDevices: knownInputs,
              });
              setVoiceFallbackNotice(
                resolved.fallbackNotice ?? `${message} Using host microphone fallback instead.`
              );
              sendToExtension({
                protocolVersion: PROTOCOL_VERSION,
                type: currentState.micTestActive ? "voice:startMicTest" : "voice:startCapture",
                payload: { backend: "host", inputDeviceId: resolved.hostDeviceId },
              });
            } else {
              setVoiceLocalError(message);
            }
          });
      }
    },
    []
  );

  const handleStartVoice = useCallback(() => {
    setVoiceLocalError(null);
    setVoiceFallbackNotice(null);
    const engine = audioEngineRef.current;
    engine?.stopPlayback();
    const voiceCfg = settingsRef.current?.voice;
    const capturePref = voiceCfg?.captureBackend ?? "auto";
    const latestVoiceState = voiceStateRef.current;
    const knownInputs = latestVoiceState?.inputDevices ?? [];
    const selectedInput = latestVoiceState?.selectedInputDeviceId ?? voiceCfg?.inputDeviceId ?? "default";

    // Explicit host mode or explicit host-selected device goes straight to OS host capture.
    if (capturePref === "host" || isExplicitHostDeviceId(selectedInput, knownInputs) || engine === null) {
      const resolved = resolveHostInputDevice({
        requestedDeviceId: selectedInput,
        knownDevices: knownInputs,
      });
      if (resolved.fallbackNotice !== null) {
        setVoiceFallbackNotice(resolved.fallbackNotice);
      }
      sendToExtension({
        protocolVersion: PROTOCOL_VERSION,
        type: "voice:startCapture",
        payload: { backend: "host", inputDeviceId: resolved.hostDeviceId },
      });
      return;
    }

    // Try Web Audio capture first; fall back safely to OS host capture when VS Code Webview blocks getUserMedia.
    void engine
      .startWebAudioCapture(
        {
          inputDeviceId: selectedInput,
          vadEnabled: voiceCfg?.vadEnabled ?? true,
          vadSensitivity: voiceCfg?.vadSensitivity ?? 0.45,
          vadSilenceMs: voiceCfg?.vadSilenceMs ?? 1200,
          echoCancellation: voiceCfg?.echoCancellation ?? true,
        },
        {
          onPcm16kBase64: (pcm16Base64, sampleRate) => {
            sendToExtension({
              protocolVersion: PROTOCOL_VERSION,
              type: "voice:pushAudioChunk",
              payload: { pcm16Base64, sampleRate },
            });
          },
          onLevel: () => {
            // Live levels arrive via host voice:state updates.
          },
          onVadSpeechEnd: () => {
            engine.stopCapture();
            sendToExtension({
              protocolVersion: PROTOCOL_VERSION,
              type: "voice:stopCapture",
              payload: { reason: "vad" },
            });
          },
          onError: (err) => {
            engine.stopCapture();
            setVoiceLocalError(err.message);
            sendToExtension({ protocolVersion: PROTOCOL_VERSION, type: "voice:cancel" });
          },
        }
      )
      .then(() => {
        sendToExtension({
          protocolVersion: PROTOCOL_VERSION,
          type: "voice:startCapture",
          payload: { backend: "webview", inputDeviceId: selectedInput },
        });
      })
      .catch((error) => {
        // Ensure no partial/stale Webview MediaStream or AudioContext remains active after failure.
        engine.stopCapture();
        const message = error instanceof Error ? error.message : String(error);
        if (capturePref === "auto") {
          const currentInputs = voiceStateRef.current?.inputDevices ?? knownInputs;
          const resolved = resolveHostInputDevice({
            requestedDeviceId: selectedInput,
            knownDevices: currentInputs,
          });
          setVoiceFallbackNotice(
            resolved.fallbackNotice ?? `${message} Using host microphone fallback instead.`
          );
          sendToExtension({
            protocolVersion: PROTOCOL_VERSION,
            type: "voice:startCapture",
            payload: { backend: "host", inputDeviceId: resolved.hostDeviceId },
          });
        } else {
          setVoiceLocalError(message);
        }
      });
  }, []);

  useEffect(() => {
    startVoiceCaptureRef.current = handleStartVoice;
  }, [handleStartVoice]);

  const handleStopVoiceCapture = useCallback(() => {
    audioEngineRef.current?.stopCapture();
    sendToExtension({
      protocolVersion: PROTOCOL_VERSION,
      type: "voice:stopCapture",
      payload: { reason: "user" },
    });
  }, []);

  const handleCancelVoice = useCallback(() => {
    setVoiceLocalError(null);
    audioEngineRef.current?.dispose();
    sendToExtension({ protocolVersion: PROTOCOL_VERSION, type: "voice:cancel" });
  }, []);

  const handleStopSpeaking = useCallback(() => {
    audioEngineRef.current?.stopPlayback();
    sendToExtension({ protocolVersion: PROTOCOL_VERSION, type: "voice:stopSpeaking" });
  }, []);

  const handleConfirmVoiceTranscript = useCallback(
    (text: string, mode: InvestigationMode, sessionId?: string) => {
      setVoiceLocalError(null);
      sendToExtension({
        protocolVersion: PROTOCOL_VERSION,
        type: "voice:confirmTranscript",
        payload: {
          text,
          mode,
          ...(sessionId !== undefined ? { sessionId } : {}),
        },
      });
    },
    []
  );

  const handleSpeakMessage = useCallback((text: string) => {
    setVoiceLocalError(null);
    sendToExtension({
      protocolVersion: PROTOCOL_VERSION,
      type: "voice:speak",
      payload: { text },
    });
  }, []);

  const handleStartMicTest = useCallback(() => {
    setVoiceLocalError(null);
    setVoiceFallbackNotice(null);
    const engine = audioEngineRef.current;
    const voiceCfg = settingsRef.current?.voice;
    const capturePref = voiceCfg?.captureBackend ?? "auto";
    const latestVoiceState = voiceStateRef.current;
    const knownInputs = latestVoiceState?.inputDevices ?? [];
    const selectedInput = latestVoiceState?.selectedInputDeviceId ?? voiceCfg?.inputDeviceId ?? "default";

    if (capturePref === "host" || isExplicitHostDeviceId(selectedInput, knownInputs) || engine === null) {
      const resolved = resolveHostInputDevice({
        requestedDeviceId: selectedInput,
        knownDevices: knownInputs,
      });
      if (resolved.fallbackNotice !== null) {
        setVoiceFallbackNotice(resolved.fallbackNotice);
      }
      sendToExtension({
        protocolVersion: PROTOCOL_VERSION,
        type: "voice:startMicTest",
        payload: { backend: "host", inputDeviceId: resolved.hostDeviceId },
      });
      return;
    }

    void engine
      .startWebAudioCapture(
        {
          inputDeviceId: selectedInput,
          vadEnabled: false,
          vadSensitivity: voiceCfg?.vadSensitivity ?? 0.45,
          vadSilenceMs: 1200,
          echoCancellation: voiceCfg?.echoCancellation ?? true,
        },
        {
          onPcm16kBase64: (pcm16Base64, sampleRate) => {
            sendToExtension({
              protocolVersion: PROTOCOL_VERSION,
              type: "voice:pushAudioChunk",
              payload: { pcm16Base64, sampleRate },
            });
          },
          onLevel: () => undefined,
          onVadSpeechEnd: () => undefined,
          onError: (err) => {
            engine.stopCapture();
            setVoiceLocalError(err.message);
            sendToExtension({ protocolVersion: PROTOCOL_VERSION, type: "voice:stopMicTest" });
          },
        }
      )
      .then(() => {
        sendToExtension({
          protocolVersion: PROTOCOL_VERSION,
          type: "voice:startMicTest",
          payload: { backend: "webview", inputDeviceId: selectedInput },
        });
      })
      .catch((error) => {
        engine.stopCapture();
        const message = error instanceof Error ? error.message : String(error);
        if (capturePref === "auto") {
          const resolved = resolveHostInputDevice({
            requestedDeviceId: selectedInput,
            knownDevices: voiceStateRef.current?.inputDevices ?? knownInputs,
          });
          setVoiceFallbackNotice(
            resolved.fallbackNotice ?? `${message} Testing via host microphone fallback.`
          );
          sendToExtension({
            protocolVersion: PROTOCOL_VERSION,
            type: "voice:startMicTest",
            payload: { backend: "host", inputDeviceId: resolved.hostDeviceId },
          });
        } else {
          setVoiceLocalError(message);
        }
      });
  }, []);

  const handleStopMicTest = useCallback(() => {
    audioEngineRef.current?.stopCapture();
    sendToExtension({ protocolVersion: PROTOCOL_VERSION, type: "voice:stopMicTest" });
  }, []);

  const handleTestSpeaker = useCallback(() => {
    setVoiceLocalError(null);
    sendToExtension({
      protocolVersion: PROTOCOL_VERSION,
      type: "voice:testSpeaker",
      ...(voiceStateRef.current?.selectedOutputDeviceId !== undefined
        ? { payload: { outputDeviceId: voiceStateRef.current.selectedOutputDeviceId } }
        : {}),
    });
  }, []);

  const handleRefreshMemory = useCallback(() => {
    sendToExtension({ protocolVersion: PROTOCOL_VERSION, type: "memory:refresh" });
  }, []);

  const handleResumeInvestigation = useCallback((investigationId: string) => {
    sendToExtension({
      protocolVersion: PROTOCOL_VERSION,
      type: "memory:resumeInvestigation",
      payload: { investigationId },
    });
  }, []);

  const handleContinueInvestigation = useCallback((resumed: InvestigationResumeResult) => {
    if (!resumed.investigation) {
      return;
    }
    sendToExtension({
      protocolVersion: PROTOCOL_VERSION,
      type: "conversation:send",
      payload: {
        query: `Continue previous investigation "${resumed.investigation.goal}".\n\n${resumed.resumeContextSummary}`,
        mode: "investigate",
        modality: "text",
      },
    });
  }, []);

  const handleDeleteInvestigation = useCallback((investigationId: string) => {
    sendToExtension({
      protocolVersion: PROTOCOL_VERSION,
      type: "memory:deleteInvestigation",
      payload: { investigationId },
    });
  }, []);

  const handleAddMemoryNote = useCallback(
    (input: { readonly title: string; readonly content: string; readonly investigationId?: string }) => {
      sendToExtension({
        protocolVersion: PROTOCOL_VERSION,
        type: "memory:addNote",
        payload: input,
      });
    },
    []
  );

  const handleDeleteMemoryNote = useCallback((noteId: string) => {
    sendToExtension({
      protocolVersion: PROTOCOL_VERSION,
      type: "memory:deleteNote",
      payload: { noteId },
    });
  }, []);

  const handleSaveProjectSummary = useCallback(
    (input: {
      readonly summaryText: string;
      readonly architectureNotes?: string;
      readonly keyModules?: readonly string[];
    }) => {
      sendToExtension({
        protocolVersion: PROTOCOL_VERSION,
        type: "memory:saveProjectSummary",
        payload: input,
      });
    },
    []
  );

  const handleDeleteProjectSummary = useCallback((summaryId: string) => {
    sendToExtension({
      protocolVersion: PROTOCOL_VERSION,
      type: "memory:deleteProjectSummary",
      payload: { summaryId },
    });
  }, []);

  const handleDeleteExternalResearch = useCallback((researchId: string) => {
    sendToExtension({
      protocolVersion: PROTOCOL_VERSION,
      type: "memory:deleteExternalResearch",
      payload: { researchId },
    });
  }, []);

  const handleRunRetention = useCallback(() => {
    sendToExtension({ protocolVersion: PROTOCOL_VERSION, type: "memory:runRetention" });
  }, []);

  const handleClearMemory = useCallback(() => {
    sendToExtension({ protocolVersion: PROTOCOL_VERSION, type: "memory:clearAll" });
  }, []);

  const handleTraceFeature = useCallback((query: string) => {
    sendToExtension({
      protocolVersion: PROTOCOL_VERSION,
      type: "analysis:traceFeature",
      payload: { query },
    });
  }, []);

  const handleCallHierarchy = useCallback((symbolName: string, relativePath?: string) => {
    sendToExtension({
      protocolVersion: PROTOCOL_VERSION,
      type: "analysis:callHierarchy",
      payload: {
        symbolName,
        ...(relativePath !== undefined ? { relativePath } : {}),
      },
    });
  }, []);

  const handleDependencyGraph = useCallback((relativePath: string) => {
    sendToExtension({
      protocolVersion: PROTOCOL_VERSION,
      type: "analysis:dependencyGraph",
      payload: { relativePath, maxDepth: 2 },
    });
  }, []);

  const handleChangeImpact = useCallback((symbolName: string, relativePath?: string) => {
    sendToExtension({
      protocolVersion: PROTOCOL_VERSION,
      type: "analysis:changeImpact",
      payload: {
        symbolName,
        ...(relativePath !== undefined ? { relativePath } : {}),
      },
    });
  }, []);

  const handleAnalyzeSelection = useCallback(() => {
    sendToExtension({ protocolVersion: PROTOCOL_VERSION, type: "analysis:analyzeSelection" });
  }, []);

  const handleVerifiableInvestigate = useCallback((query: string) => {
    const answerId = `ans_${Date.now()}`;
    sendToExtension({
      protocolVersion: PROTOCOL_VERSION,
      type: "analysis:verifiableInvestigate",
      payload: { query, answerId },
    });
  }, []);

  const handleRevalidateEvidence = useCallback((answer: VerifiableAnswerPayload) => {
    sendToExtension({
      protocolVersion: PROTOCOL_VERSION,
      type: "analysis:revalidateEvidence",
      payload: {
        answerId: answer.answerId,
        evidence: answer.evidence,
      },
    });
  }, []);

  return (
    <main className="mx-auto flex max-w-2xl flex-col gap-3 p-3 text-hive-fg">
      <Header connectionState={connectionState} version={status?.extensionVersion} />

      <WorkspaceCard
        status={status}
        settings={settings}
        lastPingLatency={lastPingLatency}
        onRefresh={handleRefresh}
        onPing={handlePing}
        onOpenSettings={() => handleCommand("hive.openSettings")}
        onShowLogs={() => handleCommand("hive.showLogs")}
      />

      <ScanSummaryCard
        summary={status?.scanSummary ?? null}
        liveProgress={liveProgress}
        onScan={handleScan}
        onCancelScan={handleCancelScan}
      />

      <SearchCard
        searchResult={searchResult}
        isSearching={isSearching}
        navigationOutcome={navigationOutcome}
        onSearch={handleSearch}
        onNavigate={handleNavigate}
      />

      <IntelligenceCard
        traceResult={traceResult}
        callHierarchyResult={callHierarchyResult}
        dependencyGraphResult={dependencyGraphResult}
        changeImpactResult={changeImpactResult}
        selectionResult={selectionAnalysisResult}
        verifiableAnswer={verifiableAnswer}
        onTraceFeature={handleTraceFeature}
        onCallHierarchy={handleCallHierarchy}
        onDependencyGraph={handleDependencyGraph}
        onChangeImpact={handleChangeImpact}
        onAnalyzeSelection={handleAnalyzeSelection}
        onVerifiableInvestigate={handleVerifiableInvestigate}
        onRevalidateEvidence={handleRevalidateEvidence}
        onNavigate={handleNavigate}
      />

      <ConversationCard
        session={conversationSession}
        sessions={conversationSessions}
        voiceState={voiceState}
        voiceSettings={settings?.voice}
        voiceLocalError={voiceLocalError}
        voiceLocalNotice={voiceFallbackNotice}
        onSend={handleConversationSend}
        onCancel={handleConversationCancel}
        onNewSession={handleConversationNewSession}
        onSwitchSession={handleConversationSwitchSession}
        onSetPersonality={handleConversationSetPersonality}
        onNavigate={handleNavigate}
        onStartVoice={handleStartVoice}
        onStopVoiceCapture={handleStopVoiceCapture}
        onCancelVoice={handleCancelVoice}
        onStopSpeaking={handleStopSpeaking}
        onConfirmVoiceTranscript={handleConfirmVoiceTranscript}
        onSpeakMessage={handleSpeakMessage}
        onRefreshVoiceDevices={handleRefreshVoiceDevices}
        onSelectVoiceDevices={handleSelectVoiceDevices}
        onStartMicTest={handleStartMicTest}
        onStopMicTest={handleStopMicTest}
        onTestSpeaker={handleTestSpeaker}
      />

      <AgentCard
        state={agentState}
        onInvestigate={handleInvestigate}
        onCancel={handleCancelInvestigation}
        onNavigate={handleNavigate}
      />

      <MemoryCard
        snapshot={memorySnapshot}
        resumeResult={lastResumeResult}
        onRefresh={handleRefreshMemory}
        onResumeInvestigation={handleResumeInvestigation}
        onContinueInvestigation={handleContinueInvestigation}
        onDeleteInvestigation={handleDeleteInvestigation}
        onAddNote={handleAddMemoryNote}
        onDeleteNote={handleDeleteMemoryNote}
        onSaveProjectSummary={handleSaveProjectSummary}
        onDeleteProjectSummary={handleDeleteProjectSummary}
        onDeleteExternalResearch={handleDeleteExternalResearch}
        onRunRetention={handleRunRetention}
        onClearAll={handleClearMemory}
        onNavigate={handleNavigate}
      />

      <CapabilitiesList capabilities={capabilities} />

      <DiagnosticsPanel events={events} lastError={lastError} />
    </main>
  );
}
