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
  const activeAgentRunIdRef = useRef<string | null>(null);
  const supersededAgentRunsRef = useRef<Set<string>>(new Set());
  const [isSearching, setIsSearching] = useState(false);
  const [lastError, setLastError] = useState<string | null>(null);
  const [lastPingLatency, setLastPingLatency] = useState<string | null>(null);

  const appendEvent = useCallback((event: DiagnosticEvent) => {
    setEvents((prev) => [event, ...prev].slice(0, MAX_DIAGNOSTIC_EVENTS));
  }, []);

  useEffect(() => {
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
        onSend={handleConversationSend}
        onCancel={handleConversationCancel}
        onNewSession={handleConversationNewSession}
        onSwitchSession={handleConversationSwitchSession}
        onSetPersonality={handleConversationSetPersonality}
        onNavigate={handleNavigate}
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
