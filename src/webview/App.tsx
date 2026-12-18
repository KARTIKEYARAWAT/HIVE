import { useCallback, useEffect, useRef, useState, type JSX } from "react";
import {
  PROTOCOL_VERSION,
  isExtensionMessage,
  type AgentInvestigationState,
  type BridgeCommandId,
  type ConversationSessionSnapshot,
  type ConversationSummaryItem,
  type DiagnosticEvent,
  type HiveSettings,
  type HumourLevel,
  type InvestigationMode,
  type NavigationOutcome,
  type NavigationSourceReference,
  type PersonalityMode,
  type PlannedCapability,
  type RetrievalSearchResponse,
  type VoiceSessionState,
  type WorkspaceStatus,
} from "../contracts/messages.js";
import { AgentCard } from "./components/AgentCard.js";
import { CapabilitiesList } from "./components/CapabilitiesList.js";
import { ConversationCard } from "./components/ConversationCard.js";
import { DiagnosticsPanel } from "./components/DiagnosticsPanel.js";
import { Header, type ConnectionState } from "./components/Header.js";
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
  const audioEngineRef = useRef<WebviewAudioEngine | null>(null);
  const settingsRef = useRef<HiveSettings | null>(null);
  const voiceStateRef = useRef<VoiceSessionState | null>(null);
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

        case "voice:state":
          setVoiceState(data.payload);
          voiceStateRef.current = data.payload;
          if (data.payload.status !== "listening") {
            audioEngine.stopCapture();
          }
          if (data.payload.status === "idle" || data.payload.status === "listening") {
            setVoiceLocalError(null);
          }
          if (data.payload.status === "idle" || data.payload.status === "error") {
            setVoiceFallbackNotice(null);
          }
          return;

        case "voice:playAudio":
          setVoiceLocalError(null);
          void audioEngine.playWavBase64({
            wavBase64: data.payload.audioBase64,
            outputDeviceId: data.payload.outputDeviceId,
            onEnded: () => {
              sendToExtension({ protocolVersion: PROTOCOL_VERSION, type: "voice:stopSpeaking" });
            },
            onError: (errMsg) => {
              setVoiceLocalError(errMsg);
              sendToExtension({ protocolVersion: PROTOCOL_VERSION, type: "voice:stopSpeaking" });
            },
          });
          return;

        case "voice:stopAudio":
          audioEngine.stopPlayback();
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

    window.addEventListener("message", handleMessage);
    sendToExtension({ protocolVersion: PROTOCOL_VERSION, type: "webview:ready" });

    return () => {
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
    void engine.enumerateDevices().then((webviewDevices) => {
      sendToExtension({
        protocolVersion: PROTOCOL_VERSION,
        type: "voice:refreshDevices",
        payload: { webviewDevices },
      });
    });
  }, []);

  const handleSelectVoiceDevices = useCallback(
    (update: { readonly inputDeviceId?: string; readonly outputDeviceId?: string }) => {
      if (update.inputDeviceId !== undefined) {
        setVoiceFallbackNotice(null);
        setVoiceLocalError(null);
      }
      sendToExtension({
        protocolVersion: PROTOCOL_VERSION,
        type: "voice:selectDevices",
        payload: update,
      });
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
      />

      <AgentCard
        state={agentState}
        onInvestigate={handleInvestigate}
        onCancel={handleCancelInvestigation}
        onNavigate={handleNavigate}
      />

      <CapabilitiesList capabilities={capabilities} />

      <DiagnosticsPanel events={events} lastError={lastError} />
    </main>
  );
}
