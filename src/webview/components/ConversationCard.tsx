import { useState, type FormEvent, type JSX } from "react";
import type {
  ConversationSessionSnapshot,
  ConversationSummaryItem,
  HumourLevel,
  InvestigationMode,
  NavigationSourceReference,
  PersonalityMode,
  VoiceSessionState,
  VoiceSettings,
} from "../../contracts/messages.js";
import { VoiceControls } from "./VoiceControls.js";

export interface ConversationCardProps {
  readonly session: ConversationSessionSnapshot | null;
  readonly sessions: readonly ConversationSummaryItem[];
  readonly voiceState?: VoiceSessionState | null;
  readonly voiceSettings?: VoiceSettings | undefined;
  readonly voiceLocalError?: string | null;
  readonly voiceLocalNotice?: string | null;
  readonly onSend: (query: string, mode: InvestigationMode, sessionId?: string) => void;
  readonly onCancel: (sessionId?: string) => void;
  readonly onNewSession: () => void;
  readonly onSwitchSession: (sessionId: string) => void;
  readonly onSetPersonality: (update: {
    readonly mode?: PersonalityMode;
    readonly humourLevel?: HumourLevel;
    readonly sessionId?: string;
  }) => void;
  readonly onNavigate: (reference: NavigationSourceReference) => void;
  readonly onStartVoice?: () => void;
  readonly onStopVoiceCapture?: () => void;
  readonly onCancelVoice?: () => void;
  readonly onStopSpeaking?: () => void;
  readonly onConfirmVoiceTranscript?: (text: string, mode: InvestigationMode, sessionId?: string) => void;
  readonly onSpeakMessage?: (text: string) => void;
  readonly onRefreshVoiceDevices?: () => void;
  readonly onSelectVoiceDevices?: (update: {
    readonly inputDeviceId?: string;
    readonly outputDeviceId?: string;
  }) => void;
  readonly onStartMicTest?: () => void;
  readonly onStopMicTest?: () => void;
  readonly onTestSpeaker?: () => void;
}

const PERSONALITY_LABELS: Readonly<Record<PersonalityMode, string>> = {
  senior_developer: "Senior Developer",
  best_friend: "Best Friend",
  roast: "Roast",
  professional: "Professional",
  teaching: "Teaching",
};

const HUMOUR_LABELS: Readonly<Record<HumourLevel, string>> = {
  off: "Off",
  low: "Low",
  medium: "Medium",
  high: "High",
};

export function ConversationCard({
  session,
  sessions,
  voiceState = null,
  voiceSettings,
  voiceLocalError = null,
  voiceLocalNotice = null,
  onSend,
  onCancel,
  onNewSession,
  onSwitchSession,
  onSetPersonality,
  onNavigate,
  onStartVoice,
  onStopVoiceCapture,
  onCancelVoice,
  onStopSpeaking,
  onConfirmVoiceTranscript,
  onSpeakMessage,
  onRefreshVoiceDevices,
  onSelectVoiceDevices,
  onStartMicTest,
  onStopMicTest,
  onTestSpeaker,
}: ConversationCardProps): JSX.Element {
  const [query, setQuery] = useState("");
  const [execMode, setExecMode] = useState<InvestigationMode>("explain");

  const isRunning = session?.isRunning ?? false;
  const currentPersonality = session?.personality.mode ?? "senior_developer";
  const currentHumour: HumourLevel =
    currentPersonality === "professional" ? "off" : (session?.personality.humourLevel ?? "low");

  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    const trimmed = query.trim();
    if (trimmed.length === 0 || isRunning) {
      return;
    }
    onSend(trimmed, execMode, session?.sessionId);
    setQuery("");
  };

  return (
    <section
      aria-label="HIVE Companion Conversation"
      className="rounded border border-hive-border bg-hive-surface p-3"
    >
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-hive-muted">
            Companion Chat
          </h2>
          {session && (
            <span className="rounded border border-hive-border px-1.5 py-0.5 text-[11px] text-hive-muted">
              {isRunning ? "thinking..." : session.lastInvestigationStatus ?? "ready"}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {sessions.length > 0 && (
            <select
              aria-label="Conversation session"
              value={session?.sessionId ?? ""}
              disabled={isRunning}
              onChange={(e) => {
                if (e.target.value !== "") {
                  onSwitchSession(e.target.value);
                }
              }}
              className="max-w-[160px] rounded border border-hive-border bg-hive-surface px-1.5 py-0.5 text-[11px] text-hive-fg"
            >
              {sessions.map((item) => (
                <option key={item.sessionId} value={item.sessionId}>
                  {item.title} ({item.messageCount})
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            disabled={isRunning}
            onClick={onNewSession}
            className="rounded border border-hive-border px-2 py-0.5 text-[11px] text-hive-fg hover:border-hive-accent disabled:opacity-50"
          >
            New Chat
          </button>
        </div>
      </div>

      <div className="mb-2 flex flex-wrap items-center gap-2 border-b border-hive-border pb-2">
        <label className="flex items-center gap-1 text-[11px] text-hive-muted">
          <span>Tone:</span>
          <select
            aria-label="Personality mode"
            value={currentPersonality}
            onChange={(e) =>
              onSetPersonality({
                mode: e.target.value as PersonalityMode,
                ...(session !== null ? { sessionId: session.sessionId } : {}),
              })
            }
            className="rounded border border-hive-border bg-hive-surface px-1.5 py-0.5 text-[11px] text-hive-fg"
          >
            {(Object.keys(PERSONALITY_LABELS) as PersonalityMode[]).map((modeKey) => (
              <option key={modeKey} value={modeKey}>
                {PERSONALITY_LABELS[modeKey]}
              </option>
            ))}
          </select>
        </label>

        <label className="flex items-center gap-1 text-[11px] text-hive-muted">
          <span>Humour:</span>
          <select
            aria-label="Humour intensity"
            value={currentHumour}
            disabled={currentPersonality === "professional"}
            onChange={(e) =>
              onSetPersonality({
                humourLevel: e.target.value as HumourLevel,
                ...(session !== null ? { sessionId: session.sessionId } : {}),
              })
            }
            className="rounded border border-hive-border bg-hive-surface px-1.5 py-0.5 text-[11px] text-hive-fg disabled:opacity-50"
          >
            {(Object.keys(HUMOUR_LABELS) as HumourLevel[]).map((lvl) => (
              <option key={lvl} value={lvl}>
                {HUMOUR_LABELS[lvl]}
              </option>
            ))}
          </select>
        </label>

        {session?.humourSuppressedReason && (
          <span
            aria-label="Humour suppression status"
            className="rounded border border-hive-border px-1.5 py-0.5 text-[10px] text-hive-muted"
          >
            Serious mode: {session.humourSuppressedReason}
          </span>
        )}
      </div>

      {session?.activeEditorContext && (
        <div
          aria-label="Active editor context"
          className="mb-2 flex flex-wrap items-center gap-1.5 text-[11px] text-hive-muted"
        >
          <span>Focus:</span>
          <span className="rounded border border-hive-border px-1.5 py-0.5 font-mono text-hive-fg">
            {session.activeEditorContext.relativePath}:L{session.activeEditorContext.cursorLine}
          </span>
          {session.activeEditorContext.currentSymbol && (
            <span className="rounded border border-hive-border px-1.5 py-0.5 font-mono text-hive-fg">
              {session.activeEditorContext.currentSymbol.name}
            </span>
          )}
          {session.activeEditorContext.selectedCode && (
            <span className="rounded border border-hive-border px-1.5 py-0.5 text-[10px]">
              Selection L{session.activeEditorContext.selectedCode.startLine}–L
              {session.activeEditorContext.selectedCode.endLine}
            </span>
          )}
        </div>
      )}

      <div
        aria-label="Conversation messages"
        className="mb-2 flex max-h-80 flex-col gap-2 overflow-y-auto"
      >
        {!session || session.messages.length === 0 ? (
          <p className="py-2 text-xs text-hive-muted">
            Ask a follow-up question about the active file, selection, or recent investigation.
          </p>
        ) : (
          session.messages.map((msg) => (
            <article
              key={msg.id}
              className={`rounded border border-hive-border p-2 ${
                msg.role === "user" ? "bg-black/10" : "bg-hive-surface"
              }`}
            >
              <div className="mb-1 flex items-center justify-between gap-2 text-[10px] text-hive-muted">
                <span className="font-semibold uppercase tracking-wide">
                  {msg.role === "user"
                    ? `You${msg.modality === "voice" ? " (Voice)" : ""}`
                    : `HIVE (${PERSONALITY_LABELS[msg.personalityMode]})`}
                </span>
                <div className="flex items-center gap-1.5">
                  {msg.role === "assistant" &&
                    msg.status === "completed" &&
                    msg.content.trim() !== "" &&
                    onSpeakMessage !== undefined &&
                    voiceSettings?.ttsEngine !== "off" && (
                      <button
                        type="button"
                        onClick={() => onSpeakMessage(msg.content)}
                        className="rounded border border-hive-border px-1 py-0 text-[10px] text-hive-muted hover:text-hive-fg"
                      >
                        Speak
                      </button>
                    )}
                  <span>{msg.status === "streaming" ? "streaming..." : msg.status}</span>
                </div>
              </div>

              {msg.content && (
                <p className="whitespace-pre-wrap text-xs leading-relaxed text-hive-fg">
                  {msg.content}
                </p>
              )}

              {msg.errorMessage && (
                <p
                  role="alert"
                  className="mt-1 rounded border border-hive-border p-1.5 text-[11px] text-hive-fg"
                >
                  {msg.errorMessage}
                </p>
              )}

              {msg.evidence.length > 0 && (
                <div className="mt-1.5 flex flex-wrap gap-1">
                  {msg.evidence.slice(0, 6).map((item, idx) => (
                    <button
                      key={`${msg.id}:${item.relativePath}:${item.startLine}:${idx}`}
                      type="button"
                      onClick={() =>
                        onNavigate({
                          ...(item.rootId !== undefined ? { rootId: item.rootId } : {}),
                          ...(item.rootName !== undefined ? { rootName: item.rootName } : {}),
                          relativePath: item.relativePath,
                          startLine: item.startLine,
                          endLine: item.endLine,
                          symbolName: item.symbolName,
                        })
                      }
                      className="rounded border border-hive-border px-1.5 py-0.5 font-mono text-[10px] text-hive-fg hover:border-hive-accent"
                    >
                      {item.relativePath}:L{item.startLine}
                    </button>
                  ))}
                </div>
              )}
            </article>
          ))
        )}
      </div>

      {session?.statusMessage && (
        <p className="mb-2 text-[11px] text-hive-muted">{session.statusMessage}</p>
      )}

      {onStartVoice &&
        onStopVoiceCapture &&
        onCancelVoice &&
        onStopSpeaking &&
        onConfirmVoiceTranscript &&
        onRefreshVoiceDevices &&
        onSelectVoiceDevices && (
          <VoiceControls
            voiceState={voiceState}
            voiceSettings={voiceSettings}
            conversationRunning={isRunning}
            execMode={execMode}
            localError={voiceLocalError}
            localNotice={voiceLocalNotice}
            onStartVoice={onStartVoice}
            onStopVoiceCapture={onStopVoiceCapture}
            onCancelVoice={onCancelVoice}
            onStopSpeaking={onStopSpeaking}
            onConfirmTranscript={(text, mode) =>
              onConfirmVoiceTranscript(text, mode, session?.sessionId)
            }
            onRefreshDevices={onRefreshVoiceDevices}
            onSelectDevices={onSelectVoiceDevices}
            {...(onStartMicTest !== undefined ? { onStartMicTest } : {})}
            {...(onStopMicTest !== undefined ? { onStopMicTest } : {})}
            {...(onTestSpeaker !== undefined ? { onTestSpeaker } : {})}
          />
        )}

      <form onSubmit={handleSubmit} className="flex flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          {(["search", "explain", "investigate"] as const).map((modeOption) => (
            <button
              key={modeOption}
              type="button"
              disabled={isRunning}
              onClick={() => setExecMode(modeOption)}
              className={`rounded border px-2 py-0.5 text-[10px] ${
                execMode === modeOption
                  ? "border-hive-accent bg-hive-accent text-white"
                  : "border-hive-border text-hive-muted hover:text-hive-fg"
              }`}
            >
              {modeOption === "search"
                ? "Retrieve (0 LLM)"
                : modeOption === "explain"
                  ? "Direct Reply"
                  : "ADK Trace"}
            </button>
          ))}
        </div>

        <div className="flex gap-1.5">
          <input
            type="text"
            aria-label="Conversation message"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Ask a question or follow up on this symbol/file..."
            className="min-w-0 flex-1 rounded border border-hive-border bg-transparent px-2 py-1 text-xs text-hive-fg focus:outline-none"
          />
          {isRunning ? (
            <button
              type="button"
              onClick={() => onCancel(session?.sessionId)}
              className="rounded border border-hive-border px-2.5 py-1 text-xs text-hive-fg hover:opacity-90"
            >
              Cancel
            </button>
          ) : (
            <button
              type="submit"
              disabled={query.trim().length === 0}
              className="rounded bg-hive-accent px-2.5 py-1 text-xs font-medium text-white disabled:opacity-50"
            >
              Send
            </button>
          )}
        </div>
      </form>
    </section>
  );
}
