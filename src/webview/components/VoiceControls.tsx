import { useEffect, useState, type JSX } from "react";
import type {
  InvestigationMode,
  VoiceSessionState,
  VoiceSettings,
} from "../../contracts/messages.js";

export interface VoiceControlsProps {
  readonly voiceState: VoiceSessionState | null;
  readonly voiceSettings: VoiceSettings | undefined;
  readonly conversationRunning: boolean;
  readonly execMode: InvestigationMode;
  readonly localError: string | null;
  readonly localNotice?: string | null;
  readonly onStartVoice: () => void;
  readonly onStopVoiceCapture: () => void;
  readonly onCancelVoice: () => void;
  readonly onStopSpeaking: () => void;
  readonly onConfirmTranscript: (editedText: string, mode: InvestigationMode) => void;
  readonly onRefreshDevices: () => void;
  readonly onSelectDevices: (update: {
    readonly inputDeviceId?: string;
    readonly outputDeviceId?: string;
  }) => void;
  readonly onStartMicTest?: () => void;
  readonly onStopMicTest?: () => void;
  readonly onTestSpeaker?: () => void;
}

const STATUS_BADGE_LABELS: Readonly<Record<VoiceSessionState["status"], string>> = {
  idle: "Voice ready",
  downloading_models: "Loading voice model...",
  listening: "Recording",
  transcribing: "Transcribing...",
  confirming: "Confirm transcript",
  processing: "Thinking...",
  speaking: "Speaking",
  error: "Voice error",
};

function describeAudioProtection(
  voiceSettings: VoiceSettings | undefined,
  voiceState: VoiceSessionState | null
): string {
  if (!(voiceSettings?.echoCancellation ?? true)) {
    return "Audio conditioning & transcript echo guard off";
  }
  if (voiceState?.captureBackend === "webview" && voiceState.capabilities?.getUserMediaSupported) {
    const ap = voiceState.capabilities.audioProcessing;
    if (ap) {
      const enabled: string[] = [];
      if (ap.echoCancellation) enabled.push("AEC");
      if (ap.noiseSuppression) enabled.push("NS");
      if (ap.autoGainControl) enabled.push("AGC");
      if (enabled.length > 0) {
        return `WebAudio ${enabled.join("/")} + Transcript Echo Guard`;
      }
    }
    return "WebAudio Capture + Transcript Echo Guard (no hardware AEC)";
  }
  return "Host DSP (High-Pass/NS Gate/AGC) + Transcript Echo Guard (no hardware AEC)";
}

export function VoiceControls({
  voiceState,
  voiceSettings,
  conversationRunning,
  execMode,
  localError,
  localNotice = null,
  onStartVoice,
  onStopVoiceCapture,
  onCancelVoice,
  onStopSpeaking,
  onConfirmTranscript,
  onRefreshDevices,
  onSelectDevices,
  onStartMicTest,
  onStopMicTest,
  onTestSpeaker,
}: VoiceControlsProps): JSX.Element {
  const [draftTranscript, setDraftTranscript] = useState("");
  const [showDevices, setShowDevices] = useState(false);

  const status = voiceState?.status ?? "idle";
  const enabled = voiceSettings?.enabled ?? true;
  const awaitingConfirmation = voiceState?.awaitingConfirmation ?? false;
  const micTestActive = voiceState?.micTestActive ?? false;
  const combinedError = localError ?? voiceState?.errorMessage ?? null;
  const combinedNotice = voiceState?.captureNotice ?? localNotice ?? null;
  const selectedInputLabel =
    voiceState?.selectedInputDeviceId && voiceState.selectedInputDeviceId !== "default"
      ? (voiceState.inputDevices.find((d) => d.id === voiceState.selectedInputDeviceId)?.label ??
        voiceState.selectedInputDeviceId)
      : "System Default Microphone";
  const selectedOutputLabel =
    voiceState?.selectedOutputDeviceId && voiceState.selectedOutputDeviceId !== "default"
      ? (voiceState.outputDevices.find((d) => d.id === voiceState.selectedOutputDeviceId)?.label ??
        voiceState.selectedOutputDeviceId)
      : "System Default Output";
  const permissionLabel = voiceState?.capabilities?.micPermission ?? "unknown";

  useEffect(() => {
    if (voiceState?.awaitingConfirmation && voiceState.finalTranscript !== "") {
      setDraftTranscript(voiceState.finalTranscript);
    } else if (!voiceState?.awaitingConfirmation && status === "idle") {
      setDraftTranscript("");
    }
  }, [voiceState?.awaitingConfirmation, voiceState?.finalTranscript, status]);

  if (!enabled) {
    return (
      <div className="mb-2 rounded border border-hive-border px-2 py-1 text-[11px] text-hive-muted">
        Local voice is disabled in settings (<code>hive.voice.enabled</code>).
      </div>
    );
  }

  const isListening = status === "listening";
  const isDownloading = status === "downloading_models";
  const isTranscribing = status === "transcribing";
  const isProcessing = status === "processing" || conversationRunning;
  const isSpeaking = status === "speaking";
  const canStopAny = isListening || isDownloading || isTranscribing || isSpeaking;

  return (
    <div
      aria-label="Local Voice Controls"
      className="mb-2 flex flex-col gap-1.5 rounded border border-hive-border bg-black/10 p-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          {isListening ? (
            <button
              type="button"
              onClick={onStopVoiceCapture}
              className="rounded border border-red-500/70 bg-red-600/80 px-2 py-1 text-[11px] font-medium text-white hover:opacity-90"
            >
              Finish Speaking
            </button>
          ) : (
            <button
              type="button"
              disabled={isProcessing || isTranscribing || isDownloading}
              onClick={onStartVoice}
              aria-label="Start voice input"
              className="rounded border border-hive-border bg-hive-surface px-2 py-1 text-[11px] font-medium text-hive-fg hover:border-hive-accent disabled:opacity-50"
            >
              {isSpeaking ? "Interrupt & Speak" : "Mic (Push to Talk)"}
            </button>
          )}

          {canStopAny && (
            <button
              type="button"
              onClick={isSpeaking ? onStopSpeaking : onCancelVoice}
              aria-label="Stop voice"
              className="rounded border border-hive-border px-2 py-1 text-[11px] text-hive-fg hover:border-hive-accent"
            >
              Stop
            </button>
          )}

          <span
            aria-label="Voice pipeline status"
            className="rounded border border-hive-border px-1.5 py-0.5 text-[10px] text-hive-muted"
          >
            {isListening ? "Recording..." : STATUS_BADGE_LABELS[status]}
          </span>

          {voiceState && (voiceState.lastSttLatencyMs !== null || voiceState.lastTtsLatencyMs !== null) && (
            <span className="text-[10px] text-hive-muted">
              {voiceState.lastSttLatencyMs !== null ? `STT ${voiceState.lastSttLatencyMs}ms` : ""}
              {voiceState.lastSttLatencyMs !== null && voiceState.lastTtsLatencyMs !== null
                ? " · "
                : ""}
              {voiceState.lastTtsLatencyMs !== null ? `TTS ${voiceState.lastTtsLatencyMs}ms` : ""}
            </span>
          )}
        </div>

        <button
          type="button"
          onClick={() => {
            if (!showDevices) {
              onRefreshDevices();
            }
            setShowDevices((prev) => !prev);
          }}
          aria-label="Toggle audio devices"
          className="rounded border border-hive-border px-1.5 py-0.5 text-[10px] text-hive-muted hover:text-hive-fg"
        >
          {showDevices ? "Hide Devices" : "Audio Devices"}
        </button>
      </div>

      {(isListening || micTestActive) && (
        <div className="flex items-center gap-2 text-[11px] text-hive-muted">
          <span
            aria-hidden="true"
            className="inline-block h-2 w-2 animate-pulse rounded-full bg-red-500"
          />
          <div
            aria-label="Microphone input level"
            className="h-1.5 flex-1 overflow-hidden rounded bg-hive-surface"
          >
            <div
              className="h-full bg-hive-accent transition-all"
              style={{ width: `${Math.round((voiceState?.inputLevel ?? 0) * 100)}%` }}
            />
          </div>
          <span>
            {micTestActive
              ? "Mic Test"
              : voiceState?.captureBackend === "webview"
                ? "WebAudio"
                : "Host Mic"}
          </span>
        </div>
      )}

      {voiceState?.downloading && voiceState.downloadLabel && (
        <div className="flex flex-col gap-1 text-[11px] text-hive-muted">
          <span>{voiceState.downloadLabel}</span>
          <div className="h-1.5 w-full overflow-hidden rounded bg-hive-surface">
            <div
              className="h-full bg-hive-accent"
              style={{ width: `${Math.round((voiceState.downloadProgress ?? 0) * 100)}%` }}
            />
          </div>
        </div>
      )}

      {isListening && voiceState?.partialTranscript && (
        <p aria-label="Live transcription" className="text-[11px] italic text-hive-fg">
          “{voiceState.partialTranscript}”
        </p>
      )}

      {awaitingConfirmation && (
        <div
          aria-label="Confirm voice transcription"
          className="flex flex-col gap-1.5 rounded border border-hive-border bg-hive-surface p-1.5"
        >
          <label className="text-[10px] font-medium text-hive-muted">
            Review / edit recognized speech before sending:
          </label>
          <div className="flex gap-1.5">
            <input
              type="text"
              aria-label="Recognized voice transcript"
              value={draftTranscript}
              onChange={(e) => setDraftTranscript(e.target.value)}
              className="min-w-0 flex-1 rounded border border-hive-border bg-transparent px-2 py-1 text-xs text-hive-fg focus:outline-none"
            />
            <button
              type="button"
              disabled={draftTranscript.trim().length === 0 || isProcessing}
              onClick={() => onConfirmTranscript(draftTranscript.trim(), execMode)}
              className="rounded bg-hive-accent px-2 py-1 text-[11px] font-medium text-white disabled:opacity-50"
            >
              Send Voice
            </button>
            <button
              type="button"
              onClick={onCancelVoice}
              className="rounded border border-hive-border px-2 py-1 text-[11px] text-hive-muted hover:text-hive-fg"
            >
              Discard
            </button>
          </div>
        </div>
      )}

      {showDevices && (
        <div
          aria-label="Voice device settings"
          className="flex flex-col gap-1.5 border-t border-hive-border pt-1.5 text-[11px]"
        >
          <div
            aria-label="Active audio device indicators"
            className="flex flex-wrap items-center justify-between gap-2 text-[10px] text-hive-muted"
          >
            <span>
              Mic: <strong className="text-hive-fg">{selectedInputLabel}</strong> · Speaker:{" "}
              <strong className="text-hive-fg">{selectedOutputLabel}</strong>
            </span>
            <div className="flex items-center gap-1.5">
              <span aria-label="Webview microphone permission">
                Mic Perm: {permissionLabel}
              </span>
              <button
                type="button"
                onClick={onRefreshDevices}
                aria-label="Refresh audio devices"
                className="rounded border border-hive-border px-1.5 py-0 text-[10px] text-hive-fg hover:border-hive-accent"
              >
                Refresh
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
            <label className="flex flex-col gap-0.5 text-hive-muted">
              <span>Microphone Input:</span>
              <select
                aria-label="Microphone device"
                value={voiceState?.selectedInputDeviceId ?? "default"}
                onChange={(e) => onSelectDevices({ inputDeviceId: e.target.value })}
                className="rounded border border-hive-border bg-hive-surface px-1.5 py-0.5 text-[11px] text-hive-fg"
              >
                <option value="default">System Default Microphone</option>
                {(voiceState?.inputDevices ?? []).map((dev) => (
                  <option key={`${dev.backend}:${dev.id}`} value={dev.id}>
                    {dev.label} ({dev.backend})
                  </option>
                ))}
              </select>
            </label>

            <label className="flex flex-col gap-0.5 text-hive-muted">
              <span>Speaker Output:</span>
              <select
                aria-label="Output audio device"
                value={voiceState?.selectedOutputDeviceId ?? "default"}
                onChange={(e) => onSelectDevices({ outputDeviceId: e.target.value })}
                className="rounded border border-hive-border bg-hive-surface px-1.5 py-0.5 text-[11px] text-hive-fg"
              >
                <option value="default">System Default Output</option>
                {(voiceState?.outputDevices ?? []).map((dev) => (
                  <option key={`${dev.backend}:${dev.id}`} value={dev.id}>
                    {dev.label} ({dev.backend})
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {onStartMicTest && onStopMicTest && (
              <button
                type="button"
                disabled={isListening || isProcessing}
                onClick={micTestActive ? onStopMicTest : onStartMicTest}
                aria-label={micTestActive ? "Stop microphone test" : "Test microphone"}
                className="rounded border border-hive-border bg-hive-surface px-2 py-0.5 text-[10px] text-hive-fg hover:border-hive-accent disabled:opacity-50"
              >
                {micTestActive ? "Stop Mic Test" : "Test Mic"}
              </button>
            )}
            {onTestSpeaker && (
              <button
                type="button"
                disabled={isTranscribing || isProcessing}
                onClick={onTestSpeaker}
                aria-label="Test speaker"
                className="rounded border border-hive-border bg-hive-surface px-2 py-0.5 text-[10px] text-hive-fg hover:border-hive-accent disabled:opacity-50"
              >
                Test Speaker
              </button>
            )}
            <span aria-label="Echo protection status" className="text-[10px] text-hive-muted">
              {describeAudioProtection(voiceSettings, voiceState)}
            </span>
            {voiceState?.capabilities !== undefined &&
              !voiceState.capabilities.outputSelectionSupported &&
              !(voiceState.selectedOutputDeviceId ?? "").startsWith("host-out:") && (
                <span className="text-[10px] text-hive-muted">
                  Webview sink switching unavailable; select OS output or System Default.
                </span>
              )}
          </div>

          {voiceState?.micTestResult && (
            <p aria-label="Microphone test result" className="text-[10px] text-hive-fg">
              {voiceState.micTestResult}
            </p>
          )}
          {voiceState?.speakerTestResult && (
            <p aria-label="Speaker test result" className="text-[10px] text-hive-fg">
              {voiceState.speakerTestResult}
            </p>
          )}
        </div>
      )}

      {combinedNotice && !combinedError && (
        <p
          role="status"
          aria-label="Voice fallback notice"
          className="rounded border border-hive-border bg-hive-surface p-1.5 text-[11px] text-hive-muted"
        >
          {combinedNotice}
        </p>
      )}

      {combinedError && (
        <p
          role="alert"
          aria-label="Voice error feedback"
          className="rounded border border-hive-border bg-hive-surface p-1.5 text-[11px] text-hive-fg"
        >
          {combinedError}
        </p>
      )}
    </div>
  );
}
