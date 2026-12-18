import { randomUUID } from "node:crypto";
import type {
  ConversationSessionSnapshot,
  ConversationSummaryItem,
  InvestigationMode,
  VoiceAudioDevice,
  VoiceCaptureBackend,
  VoiceRuntimeCapabilities,
  VoiceSessionState,
  VoiceSettings,
} from "../contracts/messages.js";
import type { Logger } from "../logging/logger.js";
import {
  AudioInputConditioner,
  BargeInDetector,
  VoiceActivityDetector,
  computeRms,
  computeWavRmsAtElapsedMs,
  generateTestToneWav,
  int16PcmToFloat32,
  isLikelySelfEchoTranscript,
  resamplePcmMono,
  sliceWavFromElapsedMs,
} from "./audioProcessing.js";
import {
  isExplicitHostDeviceId,
  resolveHostInputDevice,
  resolveOutputDevice,
} from "./deviceMapping.js";
import type {
  HostAudioCaptureAdapter,
  HostCaptureHandle,
  HostPlaybackHandle,
} from "./hostAudioCapture.js";
import type { StreamingSttSession, VoiceSttEngine } from "./moonshineEngine.js";
import type { LocalTtsSynthesizer } from "./ttsSynthesizer.js";

export interface VoiceTransportCallbacks {
  onStateChange(state: VoiceSessionState): void;
  onPlayAudio(payload: {
    readonly utteranceId: string;
    readonly mimeType: "audio/wav";
    readonly audioBase64: string;
    readonly text: string;
    readonly outputDeviceId: string;
    readonly synthLatencyMs: number;
    readonly engine: VoiceSettings["ttsEngine"];
  }): void;
  onStopAudio(reason: "user" | "interrupt" | "error" | "dispose"): void;
}

export interface VoiceManagerDeps {
  readonly sttEngine: VoiceSttEngine;
  readonly ttsSynthesizer: LocalTtsSynthesizer;
  readonly hostCapture: HostAudioCaptureAdapter;
  readonly getVoiceSettings: () => VoiceSettings;
  readonly updateDevicePreference?: (update: {
    readonly inputDeviceId?: string;
    readonly outputDeviceId?: string;
  }) => Promise<void> | void;
  readonly sendConversation: (
    options: {
      readonly query: string;
      readonly mode?: InvestigationMode;
      readonly sessionId?: string;
      readonly modality: "voice";
    },
    onUpdate: (bundle: {
      readonly session: ConversationSessionSnapshot;
      readonly sessions: readonly ConversationSummaryItem[];
    }) => void
  ) => Promise<{
    readonly session: ConversationSessionSnapshot;
    readonly sessions: readonly ConversationSummaryItem[];
  }>;
  readonly logger: Logger;
  readonly callbacks: VoiceTransportCallbacks;
}

/**
 * Coordinates push-to-talk / VAD speech capture, Moonshine STT, user
 * confirmation, unified ConversationManager turns, and local TTS output.
 */
export class VoiceManager {
  private readonly deps: VoiceManagerDeps;
  private readonly logger: Logger;
  private state: VoiceSessionState;

  private sttSession: StreamingSttSession | null = null;
  private capturedPcm16kChunks: Float32Array[] = [];
  private activeHostCapture: HostCaptureHandle | null = null;
  private activeHostPlayback: HostPlaybackHandle | null = null;
  private activeBargeInMonitor: HostCaptureHandle | null = null;
  private activeCaptureAbort: AbortController | null = null;
  private activePlaybackAbort: AbortController | null = null;
  private activeSynthAbort: AbortController | null = null;
  private maxRecordingTimer: ReturnType<typeof setTimeout> | null = null;
  private micTestTimer: ReturnType<typeof setTimeout> | null = null;
  private micTestPeak = 0;
  private webviewDevices: readonly VoiceAudioDevice[] = [];
  private hostDevices: readonly VoiceAudioDevice[] = [];
  private hostOutputDevices: readonly VoiceAudioDevice[] = [];
  private webviewCapabilities: VoiceRuntimeCapabilities | undefined;
  private vad: VoiceActivityDetector;
  private readonly hostConditioner = new AudioInputConditioner();
  private readonly bargeInDetector = new BargeInDetector();
  private activePlaybackWavBytes: Uint8Array | null = null;
  private activePlaybackStartedAtMs = 0;
  private activePlaybackText = "";
  private activeBargeInRequested = false;
  private lastPlaybackEndedAtMs = 0;
  private recentSpokenUtterances: Array<{ readonly text: string; readonly recordedAtMs: number }> = [];
  private captureStartedDuringOrNearPlayback = false;
  private captureSeq = 0;
  private synthSeq = 0;
  private disposed = false;

  constructor(deps: VoiceManagerDeps) {
    this.deps = deps;
    this.logger = deps.logger.child("voice:manager");
    const settings = deps.getVoiceSettings();
    this.vad = new VoiceActivityDetector({
      sensitivity: settings.vadSensitivity,
      silenceMs: settings.vadSilenceMs,
    });
    this.state = {
      status: "idle",
      captureBackend: settings.captureBackend === "webview" ? "webview" : "host",
      sttReady: deps.sttEngine.isLoaded(settings.sttModel),
      ttsReady: settings.ttsEngine === "os" || settings.ttsEngine === "off",
      downloading: false,
      downloadProgress: null,
      downloadLabel: null,
      partialTranscript: "",
      finalTranscript: "",
      awaitingConfirmation: false,
      activeUtteranceId: null,
      inputLevel: 0,
      lastSttLatencyMs: null,
      lastTtsLatencyMs: null,
      inputDevices: [],
      outputDevices: [],
      selectedInputDeviceId: settings.inputDeviceId,
      selectedOutputDeviceId: settings.outputDeviceId,
      captureNotice: null,
      micTestActive: false,
      micTestResult: null,
      speakerTestResult: null,
      errorMessage: null,
    };
  }

  getState(): VoiceSessionState {
    return this.state;
  }

  async refreshDevices(
    webviewDevices?: readonly VoiceAudioDevice[],
    capabilities?: VoiceRuntimeCapabilities
  ): Promise<VoiceSessionState> {
    if (webviewDevices !== undefined) {
      this.webviewDevices = webviewDevices;
    }
    if (capabilities !== undefined) {
      this.webviewCapabilities = capabilities;
    }
    this.hostDevices = await this.deps.hostCapture.listInputDevices();
    this.hostOutputDevices =
      typeof this.deps.hostCapture.listOutputDevices === "function"
        ? await this.deps.hostCapture.listOutputDevices()
        : [];

    const inputDevices = mergeInputDevices(this.webviewDevices, this.hostDevices);
    const outputDevices = mergeOutputDevices(this.webviewDevices, this.hostOutputDevices);

    const prevInput = this.state.selectedInputDeviceId;
    const prevOutput = this.state.selectedOutputDeviceId;
    let nextInput = prevInput;
    let nextOutput = prevOutput;
    const disconnectNotices: string[] = [];

    if (
      prevInput !== "default" &&
      inputDevices.length > 0 &&
      !inputDevices.some((d) => d.id === prevInput)
    ) {
      nextInput = "default";
      disconnectNotices.push(
        "Previously selected microphone disconnected; switched to System Default Microphone."
      );
      if (this.state.micTestActive) {
        await this.stopMicTest();
      } else if (this.state.status === "listening") {
        this.captureSeq += 1;
        await this.teardownActiveCapture();
      } else if (this.state.status === "speaking" && this.activeBargeInMonitor !== null) {
        this.teardownBargeInMonitor();
      }
    }

    if (
      prevOutput !== "default" &&
      outputDevices.length > 0 &&
      !outputDevices.some((d) => d.id === prevOutput)
    ) {
      nextOutput = "default";
      disconnectNotices.push(
        "Previously selected output device disconnected; recovered to System Default Output."
      );
    }

    const disconnectedCaptureReset =
      nextInput !== prevInput && this.state.status === "listening" && !this.state.micTestActive;

    this.setState({
      ...(capabilities !== undefined ? { capabilities } : {}),
      inputDevices,
      outputDevices,
      selectedInputDeviceId: nextInput,
      selectedOutputDeviceId: nextOutput,
      ...(disconnectedCaptureReset
        ? { status: "idle" as const, inputLevel: 0, partialTranscript: "" }
        : {}),
      ...(disconnectNotices.length > 0 ? { captureNotice: disconnectNotices.join(" ") } : {}),
    });

    if (
      nextInput !== prevInput &&
      this.state.status === "speaking" &&
      this.activeBargeInRequested &&
      this.deps.getVoiceSettings().bargeInDuringSpeech !== false &&
      !this.webviewCapabilities?.getUserMediaSupported
    ) {
      void this.startHostBargeInMonitor(this.synthSeq);
    }

    return this.state;
  }

  async selectDevices(options: {
    readonly inputDeviceId?: string;
    readonly outputDeviceId?: string;
  }): Promise<VoiceSessionState> {
    const prevInput = this.state.selectedInputDeviceId;
    const nextInput = options.inputDeviceId ?? prevInput;
    const nextOutput = options.outputDeviceId ?? this.state.selectedOutputDeviceId;
    this.setState({
      selectedInputDeviceId: nextInput,
      selectedOutputDeviceId: nextOutput,
      captureNotice: null,
      ...(options.inputDeviceId !== undefined ? { micTestResult: null } : {}),
      ...(options.outputDeviceId !== undefined ? { speakerTestResult: null } : {}),
    });
    if (this.deps.updateDevicePreference !== undefined) {
      await this.deps.updateDevicePreference({
        ...(options.inputDeviceId !== undefined ? { inputDeviceId: nextInput } : {}),
        ...(options.outputDeviceId !== undefined ? { outputDeviceId: nextOutput } : {}),
      });
    }

    if (options.inputDeviceId !== undefined && nextInput !== prevInput) {
      if (this.state.micTestActive) {
        await this.startMicTest({ inputDeviceId: nextInput });
      } else if (this.state.status === "listening" && this.state.captureBackend === "host") {
        await this.startCapture({ backend: "host", inputDeviceId: nextInput });
      } else if (
        this.state.status === "speaking" &&
        this.activeBargeInMonitor !== null &&
        this.activeBargeInRequested &&
        this.deps.getVoiceSettings().bargeInDuringSpeech !== false &&
        !this.webviewCapabilities?.getUserMediaSupported
      ) {
        this.teardownBargeInMonitor();
        void this.startHostBargeInMonitor(this.synthSeq);
      }
    }

    if (
      options.outputDeviceId !== undefined &&
      this.state.status === "speaking" &&
      this.activePlaybackWavBytes !== null
    ) {
      const target = this.resolveCurrentOutputTarget(nextOutput);
      const wasHostPlayback = this.activeHostPlayback !== null;
      const shouldUseHostPlayback = target.transport === "host";
      if (wasHostPlayback || shouldUseHostPlayback) {
        const elapsedMs = Math.max(0, Date.now() - this.activePlaybackStartedAtMs);
        const remainingWav = sliceWavFromElapsedMs(this.activePlaybackWavBytes, elapsedMs);
        // Bump synthSeq BEFORE stopping old playback so the old handle's `done` handler
        // cannot overwrite `status` or clear `activePlaybackWavBytes` during the switch.
        const nextSeq = ++this.synthSeq;
        const uttId = this.state.activeUtteranceId ?? `utt-${randomUUID()}`;
        const uttText = this.activePlaybackText;
        await this.stopActivePlaybackOnly();
        if (nextSeq !== this.synthSeq || this.disposed) {
          return this.state;
        }
        if (remainingWav !== null && remainingWav.byteLength > 44) {
          this.dispatchWavPlayback({
            utteranceId: uttId,
            wavBytes: remainingWav,
            text: uttText,
            requestedOutputId: nextOutput,
            synthLatencyMs: this.state.lastTtsLatencyMs ?? 0,
            engine: this.deps.getVoiceSettings().ttsEngine,
            seq: nextSeq,
          });
          if (
            this.activeBargeInRequested &&
            this.deps.getVoiceSettings().bargeInDuringSpeech !== false &&
            !this.webviewCapabilities?.getUserMediaSupported
          ) {
            void this.startHostBargeInMonitor(nextSeq);
          }
        } else {
          this.finishPlaybackUi(uttId);
        }
      }
    }

    return this.state;
  }

  async startMicTest(options?: {
    readonly backend?: VoiceCaptureBackend;
    readonly inputDeviceId?: string;
  }): Promise<VoiceSessionState> {
    if (this.disposed) {
      throw new Error("Voice manager is disposed.");
    }
    const settings = this.deps.getVoiceSettings();
    await this.teardownActiveCapture();
    this.hostConditioner.reset();

    const seq = ++this.captureSeq;
    const controller = new AbortController();
    this.activeCaptureAbort = controller;
    this.micTestPeak = 0;

    const requestedInput = options?.inputDeviceId ?? this.state.selectedInputDeviceId;
    const backend: "webview" | "host" =
      options?.backend === "webview"
        ? "webview"
        : options?.backend === "host"
          ? "host"
          : settings.captureBackend === "webview"
            ? "webview"
            : "host";

    let resolvedInput = requestedInput;
    let captureNotice: string | null = null;

    if (backend === "host") {
      const known = [...this.webviewDevices, ...this.hostDevices];
      if (
        requestedInput !== "default" &&
        !isExplicitHostDeviceId(requestedInput, known) &&
        this.hostDevices.length === 0
      ) {
        this.hostDevices = await this.deps.hostCapture.listInputDevices();
        this.setState({
          inputDevices: mergeInputDevices(this.webviewDevices, this.hostDevices),
        });
      }
      const res = resolveHostInputDevice({
        requestedDeviceId: requestedInput,
        knownDevices: [...this.webviewDevices, ...this.hostDevices],
      });
      resolvedInput = res.hostDeviceId;
      captureNotice = res.fallbackNotice;
    }

    try {
      if (backend === "host") {
        this.activeHostCapture = await this.deps.hostCapture.startCapture({
          deviceId: resolvedInput,
          signal: controller.signal,
          onPcm16k: (samples) => {
            if (seq !== this.captureSeq || this.disposed) {
              return;
            }
            this.ingestMicTestSamples(samples);
          },
          onError: (error) => {
            if (seq !== this.captureSeq || this.disposed) {
              return;
            }
            void this.failCapture(seq, error.message);
          },
        });
      }

      if (seq !== this.captureSeq || controller.signal.aborted || this.disposed) {
        await this.teardownActiveCapture();
        return this.state;
      }

      this.micTestTimer = setTimeout(() => {
        if (seq === this.captureSeq && this.state.micTestActive) {
          void this.stopMicTest();
        }
      }, 3500);

      this.setState({
        captureBackend: backend,
        selectedInputDeviceId: resolvedInput,
        captureNotice,
        micTestActive: true,
        micTestResult: "Listening for microphone signal...",
        inputLevel: 0,
        errorMessage: null,
      });
    } catch (error) {
      const wasCancelled = controller.signal.aborted;
      if (seq === this.captureSeq && !this.disposed) {
        await this.teardownActiveCapture();
        const rawErr = error instanceof Error ? error.message : String(error);
        this.setState({
          micTestActive: false,
          inputLevel: 0,
          micTestResult: wasCancelled ? null : `Microphone test failed: ${rawErr}`,
          errorMessage: wasCancelled ? null : rawErr,
        });
      }
    }

    return this.state;
  }

  async stopMicTest(): Promise<VoiceSessionState> {
    if (!this.state.micTestActive) {
      return this.state;
    }
    this.clearMicTestTimer();
    this.captureSeq += 1;
    await this.teardownActiveCapture();
    const peakPct = Math.round(Math.min(1, this.micTestPeak * 6) * 100);
    const result =
      peakPct >= 3
        ? `Microphone signal detected (peak ${peakPct}%).`
        : "Microphone connected, but only silence detected (check mute/gain).";
    this.setState({
      micTestActive: false,
      inputLevel: 0,
      micTestResult: result,
    });
    return this.state;
  }

  testSpeaker(outputDeviceId?: string): VoiceSessionState {
    if (this.disposed) {
      return this.state;
    }
    this.interruptSpeaking("interrupt");
    const seq = ++this.synthSeq;
    const requestedOutput = outputDeviceId ?? this.state.selectedOutputDeviceId;
    const toneWav = generateTestToneWav(360, 22050);
    const id = `spk-test-${randomUUID()}`;
    this.setState({
      status: "speaking",
      activeUtteranceId: id,
      speakerTestResult: "Playing speaker test chime...",
      errorMessage: null,
    });
    this.dispatchWavPlayback({
      utteranceId: id,
      wavBytes: toneWav,
      text: "HIVE speaker test chime",
      requestedOutputId: requestedOutput,
      synthLatencyMs: 0,
      engine: "os",
      seq,
    });
    return this.state;
  }

  reportPlaybackStatus(report: {
    readonly ok: boolean;
    readonly usedDefaultFallback?: boolean;
    readonly message?: string;
  }): VoiceSessionState {
    const wasSpeakerTest =
      this.state.activeUtteranceId !== null && this.state.activeUtteranceId.startsWith("spk-test-");

    if (!report.ok) {
      this.teardownBargeInMonitor();
      this.activePlaybackAbort?.abort();
      this.activePlaybackAbort = null;
      this.killActiveHostPlayback();
      this.activePlaybackWavBytes = null;
      this.activePlaybackText = "";
      this.lastPlaybackEndedAtMs = Date.now();
      this.setState({
        status: "error",
        activeUtteranceId: null,
        errorMessage: report.message ?? "Audio playback failed.",
        ...(wasSpeakerTest ? { speakerTestResult: report.message ?? "Speaker test failed." } : {}),
      });
      return this.state;
    }

    if (report.usedDefaultFallback) {
      const notice =
        report.message ??
        "Selected speaker/output device is unavailable; using System Default Output.";
      this.setState({
        selectedOutputDeviceId: "default",
        captureNotice: notice,
        ...(wasSpeakerTest ? { speakerTestResult: notice } : {}),
      });
      return this.state;
    }

    if (wasSpeakerTest) {
      this.setState({
        speakerTestResult: "Speaker playback succeeded.",
      });
    }
    return this.state;
  }

  async startCapture(options?: {
    readonly mode?: "push_to_talk" | "vad";
    readonly backend?: VoiceCaptureBackend;
    readonly inputDeviceId?: string;
  }): Promise<VoiceSessionState> {
    if (this.disposed) {
      throw new Error("Voice manager is disposed.");
    }
    const settings = this.deps.getVoiceSettings();
    if (!settings.enabled) {
      this.setState({
        status: "error",
        errorMessage: "Voice interaction is disabled in settings (hive.voice.enabled).",
      });
      return this.state;
    }

    const wasSpeaking = this.state.status === "speaking" || this.state.activeUtteranceId !== null;
    // Speech interruption / barge-in: silence any active TTS immediately when the user starts speaking.
    this.interruptSpeaking("interrupt");
    this.captureStartedDuringOrNearPlayback =
      wasSpeaking || (this.lastPlaybackEndedAtMs > 0 && Date.now() - this.lastPlaybackEndedAtMs < 3500);
    await this.teardownActiveCapture();
    this.hostConditioner.reset();

    const seq = ++this.captureSeq;
    const controller = new AbortController();
    this.activeCaptureAbort = controller;
    const backend: "webview" | "host" =
      options?.backend === "webview"
        ? "webview"
        : options?.backend === "host"
          ? "host"
          : settings.captureBackend === "webview"
            ? "webview"
            : "host";

    const requestedInputDeviceId = options?.inputDeviceId ?? this.state.selectedInputDeviceId;
    let resolvedInputDeviceId = requestedInputDeviceId;
    let captureNotice: string | null = null;

    if (backend === "host") {
      const initialKnown = [...this.webviewDevices, ...this.hostDevices];
      if (
        requestedInputDeviceId !== "default" &&
        !isExplicitHostDeviceId(requestedInputDeviceId, initialKnown) &&
        this.hostDevices.length === 0
      ) {
        this.hostDevices = await this.deps.hostCapture.listInputDevices();
        const inputDevices = mergeInputDevices(this.webviewDevices, this.hostDevices);
        this.setState({ inputDevices });
      }
      const resolution = resolveHostInputDevice({
        requestedDeviceId: requestedInputDeviceId,
        knownDevices: [...this.webviewDevices, ...this.hostDevices],
      });
      resolvedInputDeviceId = resolution.hostDeviceId;
      captureNotice = resolution.fallbackNotice;
      if (resolution.resolution === "mapped_by_label" || resolution.resolution === "fallback_default") {
        this.logger.info("Resolved cross-backend host microphone selection", {
          requestedInputDeviceId,
          resolvedInputDeviceId,
          resolution: resolution.resolution,
        });
      }
    }

    this.capturedPcm16kChunks = [];
    this.vad = new VoiceActivityDetector({
      sensitivity: settings.vadSensitivity,
      silenceMs: settings.vadSilenceMs,
    });

    try {
      if (!this.deps.sttEngine.isLoaded(settings.sttModel)) {
        this.setState({
          status: "downloading_models",
          captureBackend: backend,
          selectedInputDeviceId: resolvedInputDeviceId,
          captureNotice,
          downloading: true,
          downloadProgress: 0,
          downloadLabel: `Loading Moonshine ${settings.sttModel} speech model...`,
          errorMessage: null,
          partialTranscript: "",
          finalTranscript: "",
          awaitingConfirmation: false,
        });
        await this.deps.sttEngine.ensureLoaded(
          settings.sttModel,
          (progress) => {
            if (seq !== this.captureSeq || this.disposed) {
              return;
            }
            this.setState({
              status: "downloading_models",
              downloading: true,
              downloadProgress: progress.fraction,
              downloadLabel: `Downloading ${progress.file} (${Math.round(progress.fraction * 100)}%)`,
            });
          },
          controller.signal
        );
      }

      if (seq !== this.captureSeq || controller.signal.aborted || this.disposed) {
        return this.state;
      }

      this.sttSession = this.deps.sttEngine.createStreamingSession({
        onPartial: (partial) => {
          if (seq === this.captureSeq && !this.disposed) {
            this.setState({ partialTranscript: partial });
          }
        },
        onLine: () => {
          // Final text is aggregated reliably in flushAndClose().
        },
      });

      if (backend === "host") {
        this.activeHostCapture = await this.deps.hostCapture.startCapture({
          deviceId: resolvedInputDeviceId,
          signal: controller.signal,
          onPcm16k: (samples) => {
            if (seq !== this.captureSeq || this.disposed) {
              return;
            }
            this.ingestAudioSamples(samples, 16000, seq, options?.mode ?? "vad");
          },
          onError: (error) => {
            if (seq !== this.captureSeq || this.disposed) {
              return;
            }
            this.logger.warn("Host microphone capture error", { error: error.message });
            void this.failCapture(seq, error.message);
          },
        });
      }

      if (seq !== this.captureSeq || controller.signal.aborted || this.disposed) {
        await this.teardownActiveCapture();
        return this.state;
      }

      this.maxRecordingTimer = setTimeout(() => {
        if (seq === this.captureSeq && this.state.status === "listening") {
          void this.stopCapture("timeout");
        }
      }, settings.maxRecordingMs);

      this.setState({
        status: "listening",
        micTestActive: false,
        captureBackend: backend,
        sttReady: true,
        downloading: false,
        downloadProgress: null,
        downloadLabel: null,
        partialTranscript: "",
        finalTranscript: "",
        awaitingConfirmation: false,
        selectedInputDeviceId: resolvedInputDeviceId,
        captureNotice,
        inputLevel: 0,
        errorMessage: null,
      });
    } catch (error) {
      const wasCancelled = controller.signal.aborted;
      if (seq === this.captureSeq && !this.disposed) {
        await this.teardownActiveCapture();
        const rawErr = error instanceof Error ? error.message : String(error);
        const message = wasCancelled
          ? "Voice capture cancelled."
          : captureNotice !== null
            ? `${captureNotice} ${rawErr}`
            : rawErr;
        this.setState({
          status: wasCancelled ? "idle" : "error",
          selectedInputDeviceId: resolvedInputDeviceId,
          captureNotice: wasCancelled ? null : captureNotice,
          downloading: false,
          downloadProgress: null,
          downloadLabel: null,
          inputLevel: 0,
          errorMessage: wasCancelled ? null : message,
        });
      }
    }

    return this.state;
  }

  pushWebviewAudioChunk(pcm16Base64: string, sampleRate: number): void {
    if (this.disposed) {
      return;
    }
    if (this.state.micTestActive) {
      const raw = Buffer.from(pcm16Base64, "base64");
      const samples = int16PcmToFloat32(raw);
      this.ingestMicTestSamples(resamplePcmMono(samples, sampleRate, 16000));
      return;
    }
    if (this.state.status !== "listening") {
      return;
    }
    const raw = Buffer.from(pcm16Base64, "base64");
    const samples = int16PcmToFloat32(raw);
    this.ingestAudioSamples(samples, sampleRate, this.captureSeq, "vad");
  }

  async stopCapture(
    reason: "user" | "vad" | "background" | "timeout" = "user",
    options?: {
      readonly autoSubmitMode?: InvestigationMode;
      readonly sessionId?: string;
    }
  ): Promise<VoiceSessionState> {
    if (this.state.status !== "listening" && this.state.status !== "downloading_models") {
      return this.state;
    }

    const seq = this.captureSeq;
    if (this.state.status === "downloading_models") {
      await this.cancel();
      return this.state;
    }

    this.clearMaxRecordingTimer();
    const hostCap = this.activeHostCapture;
    this.activeHostCapture = null;
    if (hostCap !== null) {
      try {
        await hostCap.stop();
      } catch (error) {
        this.logger.warn("Error closing host audio capture", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (reason === "background") {
      this.sttSession?.cancelAndClose();
      this.sttSession = null;
      this.capturedPcm16kChunks = [];
      this.setState({
        status: "idle",
        inputLevel: 0,
        partialTranscript: "",
        finalTranscript: "",
        awaitingConfirmation: false,
        errorMessage: "Voice capture stopped because the HIVE panel moved to background.",
      });
      return this.state;
    }

    this.setState({ status: "transcribing", inputLevel: 0 });
    const startedSttMs = performance.now();
    let transcript = "";

    try {
      if (this.sttSession !== null) {
        transcript = this.sttSession.flushAndClose();
        this.sttSession = null;
      }
      if (transcript === "" && this.capturedPcm16kChunks.length > 0) {
        const merged = mergeFloat32Chunks(this.capturedPcm16kChunks);
        transcript = this.deps.sttEngine.transcribeBatch16k(merged);
      }
    } catch (error) {
      this.capturedPcm16kChunks = [];
      this.setState({
        status: "error",
        errorMessage: `Speech transcription failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      });
      return this.state;
    } finally {
      this.capturedPcm16kChunks = [];
    }

    if (seq !== this.captureSeq || this.disposed) {
      return this.state;
    }

    const latencyMs = Math.round(performance.now() - startedSttMs);
    if (transcript.trim() === "") {
      this.setState({
        status: "error",
        lastSttLatencyMs: latencyMs,
        partialTranscript: "",
        finalTranscript: "",
        awaitingConfirmation: false,
        errorMessage: "No speech recognized. Check your microphone input and try again.",
      });
      return this.state;
    }

    const settings = this.deps.getVoiceSettings();
    if (
      settings.echoCancellation !== false &&
      (this.captureStartedDuringOrNearPlayback ||
        (this.lastPlaybackEndedAtMs > 0 && Date.now() - this.lastPlaybackEndedAtMs < 3500)) &&
      isLikelySelfEchoTranscript(transcript, this.recentSpokenUtterances)
    ) {
      this.logger.info("Ignored captured transcript matching recent HIVE TTS speech echo");
      this.setState({
        status: "idle",
        lastSttLatencyMs: latencyMs,
        partialTranscript: "",
        finalTranscript: "",
        awaitingConfirmation: false,
        captureNotice: "Ignored speaker echo from HIVE's own spoken response.",
        errorMessage: null,
      });
      return this.state;
    }

    if (settings.confirmBeforeSend) {
      this.setState({
        status: "confirming",
        lastSttLatencyMs: latencyMs,
        partialTranscript: transcript,
        finalTranscript: transcript,
        awaitingConfirmation: true,
        errorMessage: null,
      });
      return this.state;
    }

    return this.confirmTranscript({
      text: transcript,
      ...(options?.autoSubmitMode !== undefined ? { mode: options.autoSubmitMode } : {}),
      ...(options?.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
    });
  }

  async confirmTranscript(options: {
    readonly text: string;
    readonly mode?: InvestigationMode;
    readonly sessionId?: string;
    readonly autoSpeak?: boolean;
  }): Promise<VoiceSessionState> {
    const trimmed = options.text.trim();
    if (trimmed === "") {
      this.setState({
        status: "error",
        awaitingConfirmation: false,
        errorMessage: "Cannot send an empty voice transcript.",
      });
      return this.state;
    }

    this.interruptSpeaking("interrupt");
    this.setState({
      status: "processing",
      awaitingConfirmation: false,
      finalTranscript: trimmed,
      partialTranscript: "",
      errorMessage: null,
    });

    try {
      const bundle = await this.deps.sendConversation(
        {
          query: trimmed,
          mode: options.mode ?? "explain",
          ...(options.sessionId !== undefined ? { sessionId: options.sessionId } : {}),
          modality: "voice",
        },
        () => {
          // Live conversation stream updates go directly via ConversationManager -> conversation:state.
        }
      );

      const lastAssistant = [...bundle.session.messages]
        .reverse()
        .find((m) => m.role === "assistant");

      if (lastAssistant?.status === "cancelled") {
        this.setState({ status: "idle", errorMessage: null });
        return this.state;
      }
      if (lastAssistant?.status === "failed") {
        this.setState({
          status: "error",
          errorMessage: lastAssistant.errorMessage ?? "Companion failed to answer voice query.",
        });
        return this.state;
      }

      const settings = this.deps.getVoiceSettings();
      const shouldSpeak =
        (options.autoSpeak ?? settings.autoSpeakResponses) &&
        settings.ttsEngine !== "off" &&
        lastAssistant !== undefined &&
        lastAssistant.content.trim() !== "";

      if (shouldSpeak) {
        await this.speak(lastAssistant.content, undefined, { enableBargeIn: true });
      } else {
        this.setState({ status: "idle", errorMessage: null });
      }
    } catch (error) {
      this.setState({
        status: "error",
        errorMessage: error instanceof Error ? error.message : String(error),
      });
    }

    return this.state;
  }

  async speak(
    text: string,
    utteranceId?: string,
    options?: { readonly enableBargeIn?: boolean }
  ): Promise<VoiceSessionState> {
    const trimmed = text.trim();
    if (trimmed === "" || this.disposed) {
      return this.state;
    }
    const settings = this.deps.getVoiceSettings();
    if (settings.ttsEngine === "off") {
      this.setState({ status: "idle" });
      return this.state;
    }

    this.interruptSpeaking("interrupt");
    const seq = ++this.synthSeq;
    const synthController = new AbortController();
    this.activeSynthAbort = synthController;
    const id = utteranceId ?? `utt-${randomUUID()}`;

    this.setState({
      status: settings.ttsEngine === "moonshine_kokoro" ? "downloading_models" : "processing",
      activeUtteranceId: id,
      errorMessage: null,
    });

    try {
      const result = await this.deps.ttsSynthesizer.synthesize({
        text: trimmed,
        engine: settings.ttsEngine,
        voiceId: settings.ttsVoice,
        rate: settings.ttsRate,
        signal: synthController.signal,
        onProgress: (progress) => {
          if (seq !== this.synthSeq || this.disposed) {
            return;
          }
          this.setState({
            status: "downloading_models",
            downloading: true,
            downloadProgress: progress.fraction,
            downloadLabel: `Downloading voice asset ${progress.file} (${Math.round(progress.fraction * 100)}%)`,
          });
        },
      });

      if (seq !== this.synthSeq || synthController.signal.aborted || this.disposed) {
        return this.state;
      }

      this.recentSpokenUtterances.push({ text: trimmed, recordedAtMs: Date.now() });
      if (this.recentSpokenUtterances.length > 5) {
        this.recentSpokenUtterances.shift();
      }

      this.setState({
        status: "speaking",
        ttsReady: true,
        downloading: false,
        downloadProgress: null,
        downloadLabel: null,
        lastTtsLatencyMs: result.latencyMs,
      });

      this.dispatchWavPlayback({
        utteranceId: id,
        wavBytes: result.wavBytes,
        text: trimmed,
        requestedOutputId: this.state.selectedOutputDeviceId,
        synthLatencyMs: result.latencyMs,
        engine: result.engine,
        seq,
      });

      this.activeBargeInRequested = Boolean(options?.enableBargeIn);
      if (
        this.activeBargeInRequested &&
        settings.bargeInDuringSpeech !== false &&
        typeof this.deps.hostCapture.startMonitor === "function" &&
        !this.webviewCapabilities?.getUserMediaSupported
      ) {
        void this.startHostBargeInMonitor(seq);
      }
    } catch (error) {
      if (seq === this.synthSeq && !this.disposed) {
        const isCancelled = synthController.signal.aborted;
        this.setState({
          status: isCancelled ? "idle" : "error",
          downloading: false,
          downloadProgress: null,
          downloadLabel: null,
          activeUtteranceId: null,
          errorMessage: isCancelled
            ? null
            : error instanceof Error
              ? error.message
              : String(error),
        });
      }
    } finally {
      if (this.activeSynthAbort === synthController) {
        this.activeSynthAbort = null;
      }
    }

    return this.state;
  }

  interruptSpeaking(reason: "user" | "interrupt" | "error" | "dispose" = "user"): void {
    this.synthSeq += 1;
    this.activeSynthAbort?.abort();
    this.activeSynthAbort = null;
    this.activePlaybackAbort?.abort();
    this.activePlaybackAbort = null;
    this.teardownBargeInMonitor();
    if (this.activePlaybackWavBytes !== null || this.state.status === "speaking") {
      this.lastPlaybackEndedAtMs = Date.now();
    }
    this.activeBargeInRequested = false;
    this.activePlaybackWavBytes = null;
    this.activePlaybackText = "";
    this.killActiveHostPlayback();
    if (this.state.status === "speaking" || this.state.activeUtteranceId !== null) {
      this.setState({
        status: "idle",
        activeUtteranceId: null,
      });
    }
    this.deps.callbacks.onStopAudio(reason);
  }

  async cancel(): Promise<VoiceSessionState> {
    this.captureSeq += 1;
    await this.teardownActiveCapture();
    this.interruptSpeaking("user");
    this.setState({
      status: "idle",
      micTestActive: false,
      micTestResult: null,
      downloading: false,
      downloadProgress: null,
      downloadLabel: null,
      partialTranscript: "",
      finalTranscript: "",
      awaitingConfirmation: false,
      inputLevel: 0,
      captureNotice: null,
      errorMessage: null,
    });
    return this.state;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.captureSeq += 1;
    this.synthSeq += 1;
    this.clearMaxRecordingTimer();
    this.clearMicTestTimer();
    this.activeCaptureAbort?.abort();
    this.activeCaptureAbort = null;
    this.activePlaybackAbort?.abort();
    this.activePlaybackAbort = null;
    this.activeHostCapture?.kill();
    this.activeHostCapture = null;
    this.teardownBargeInMonitor();
    this.killActiveHostPlayback();
    try {
      this.sttSession?.cancelAndClose();
    } catch {
      // ignore teardown errors
    }
    this.sttSession = null;
    this.activeSynthAbort?.abort();
    this.activeSynthAbort = null;
    this.deps.callbacks.onStopAudio("dispose");
  }

  private ingestAudioSamples(
    rawSamples: Float32Array,
    sampleRate: number,
    seq: number,
    captureMode: "push_to_talk" | "vad"
  ): void {
    if (seq !== this.captureSeq || this.state.status !== "listening") {
      return;
    }
    const resampled = resamplePcmMono(rawSamples, sampleRate, 16000);
    if (resampled.length === 0) {
      return;
    }
    const settings = this.deps.getVoiceSettings();
    const samples16k =
      this.state.captureBackend === "host" && settings.echoCancellation !== false
        ? this.hostConditioner.process(resampled)
        : resampled;
    this.capturedPcm16kChunks.push(samples16k);
    try {
      this.sttSession?.addAudio16k(samples16k);
    } catch (error) {
      void this.failCapture(seq, error instanceof Error ? error.message : String(error));
      return;
    }

    const frameDurationMs = (samples16k.length / 16000) * 1000;
    const vadResult = this.vad.analyzeFrame(samples16k, frameDurationMs);
    this.setState({ inputLevel: vadResult.normalizedLevel });

    if (captureMode === "vad" && settings.vadEnabled && vadResult.speechEnded) {
      void this.stopCapture("vad");
    }
  }

  private resolveCurrentOutputTarget(requestedOutputId: string) {
    const hostPlaybackSupported =
      typeof this.deps.hostCapture.playWav === "function" &&
      (this.deps.hostCapture.supportsDirectOutput?.() ?? true);
    const webviewSetSinkIdSupported = this.webviewCapabilities?.outputSelectionSupported ?? true;
    return resolveOutputDevice({
      requestedDeviceId: requestedOutputId,
      knownDevices: [...this.webviewDevices, ...this.hostOutputDevices],
      webviewSetSinkIdSupported,
      hostPlaybackSupported,
    });
  }

  private dispatchWavPlayback(options: {
    readonly utteranceId: string;
    readonly wavBytes: Uint8Array;
    readonly text: string;
    readonly requestedOutputId: string;
    readonly synthLatencyMs: number;
    readonly engine: VoiceSettings["ttsEngine"];
    readonly seq: number;
  }): void {
    this.activePlaybackWavBytes = options.wavBytes;
    this.activePlaybackStartedAtMs = Date.now();
    this.activePlaybackText = options.text;

    const target = this.resolveCurrentOutputTarget(options.requestedOutputId);
    if (target.fallbackNotice !== null) {
      this.setState({ captureNotice: target.fallbackNotice });
    }

    if (target.transport === "host" && typeof this.deps.hostCapture.playWav === "function") {
      this.activePlaybackAbort?.abort();
      const controller = new AbortController();
      this.activePlaybackAbort = controller;
      void this.deps.hostCapture
        .playWav({
          deviceId: target.deviceId,
          wavBytes: options.wavBytes,
          signal: controller.signal,
        })
        .then((handle) => {
          if (options.seq !== this.synthSeq || controller.signal.aborted || this.disposed) {
            handle.kill();
            return;
          }
          this.activeHostPlayback = handle;
          return handle.done
            .then(() => {
              if (options.seq === this.synthSeq && !this.disposed) {
                this.finishPlaybackUi(options.utteranceId);
              }
            })
            .catch((err) => {
              if (options.seq === this.synthSeq && !controller.signal.aborted && !this.disposed) {
                this.reportPlaybackStatus({
                  ok: false,
                  message: err instanceof Error ? err.message : String(err),
                });
              }
            });
        })
        .catch((err) => {
          if (options.seq === this.synthSeq && !controller.signal.aborted && !this.disposed) {
            this.reportPlaybackStatus({
              ok: false,
              message: err instanceof Error ? err.message : String(err),
            });
          }
        });
      return;
    }

    this.deps.callbacks.onPlayAudio({
      utteranceId: options.utteranceId,
      mimeType: "audio/wav",
      audioBase64: Buffer.from(options.wavBytes).toString("base64"),
      text: options.text,
      outputDeviceId: target.deviceId,
      synthLatencyMs: options.synthLatencyMs,
      engine: options.engine,
    });
  }

  private finishPlaybackUi(utteranceId: string): void {
    this.teardownBargeInMonitor();
    this.activeBargeInRequested = false;
    this.activePlaybackWavBytes = null;
    this.activePlaybackText = "";
    this.lastPlaybackEndedAtMs = Date.now();
    this.activeHostPlayback = null;
    const wasSpeakerTest = utteranceId.startsWith("spk-test-");
    this.setState({
      status: "idle",
      activeUtteranceId: null,
      ...(wasSpeakerTest ? { speakerTestResult: "Speaker playback succeeded." } : {}),
    });
  }

  private async stopActivePlaybackOnly(): Promise<void> {
    this.teardownBargeInMonitor();
    this.activePlaybackAbort?.abort();
    this.activePlaybackAbort = null;
    if (this.activeHostPlayback !== null) {
      const pb = this.activeHostPlayback;
      this.activeHostPlayback = null;
      await pb.stop().catch(() => undefined);
    }
    this.deps.callbacks.onStopAudio("interrupt");
  }

  private killActiveHostPlayback(): void {
    if (this.activeHostPlayback !== null) {
      try {
        this.activeHostPlayback.kill();
      } catch {
        // ignore
      }
      this.activeHostPlayback = null;
    }
  }

  private async startHostBargeInMonitor(synthSeq: number): Promise<void> {
    if (
      typeof this.deps.hostCapture.startMonitor !== "function" ||
      this.state.status !== "speaking" ||
      synthSeq !== this.synthSeq ||
      this.disposed
    ) {
      return;
    }
    this.bargeInDetector.reset();
    let triggered = false;
    const res = resolveHostInputDevice({
      requestedDeviceId: this.state.selectedInputDeviceId,
      knownDevices: [...this.webviewDevices, ...this.hostDevices],
    });
    try {
      const handle = await this.deps.hostCapture.startMonitor({
        deviceId: res.hostDeviceId,
        onPcm16k: (samples) => {
          if (
            triggered ||
            synthSeq !== this.synthSeq ||
            this.state.status !== "speaking" ||
            this.disposed
          ) {
            return;
          }
          const frameMs = (samples.length / 16000) * 1000;
          const elapsedMs = Math.max(0, Date.now() - this.activePlaybackStartedAtMs);
          const playbackRmsHint =
            this.activePlaybackWavBytes !== null
              ? computeWavRmsAtElapsedMs(this.activePlaybackWavBytes, elapsedMs, 120)
              : 0;
          const barge = this.bargeInDetector.analyzeFrame(samples, frameMs, playbackRmsHint);
          if (barge.shouldInterrupt) {
            triggered = true;
            this.teardownBargeInMonitor();
            void this.startCapture({ mode: "vad" });
          }
        },
        onError: () => {
          this.teardownBargeInMonitor();
        },
      });
      if (triggered || synthSeq !== this.synthSeq || this.state.status !== "speaking" || this.disposed) {
        handle.kill();
        return;
      }
      this.activeBargeInMonitor = handle;
    } catch (error) {
      this.logger.debug("Optional host barge-in monitor unavailable during playback", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private teardownBargeInMonitor(): void {
    this.bargeInDetector.reset();
    if (this.activeBargeInMonitor !== null) {
      try {
        this.activeBargeInMonitor.kill();
      } catch {
        // ignore
      }
      this.activeBargeInMonitor = null;
    }
  }

  private ingestMicTestSamples(samples16k: Float32Array): void {
    if (samples16k.length === 0) {
      return;
    }
    const rms = computeRms(samples16k);
    if (rms > this.micTestPeak) {
      this.micTestPeak = rms;
    }
    this.setState({
      inputLevel: Math.min(1, rms * 6),
    });
  }

  private async failCapture(seq: number, message: string): Promise<void> {
    if (seq !== this.captureSeq || this.disposed) {
      return;
    }
    await this.teardownActiveCapture();
    this.setState({
      status: "error",
      micTestActive: false,
      inputLevel: 0,
      errorMessage: message,
    });
  }

  private async teardownActiveCapture(): Promise<void> {
    this.clearMaxRecordingTimer();
    this.clearMicTestTimer();
    this.activeCaptureAbort?.abort();
    this.activeCaptureAbort = null;
    if (this.activeHostCapture !== null) {
      const cap = this.activeHostCapture;
      this.activeHostCapture = null;
      await cap.stop();
    }
    if (this.sttSession !== null) {
      try {
        this.sttSession.cancelAndClose();
      } catch {
        // ignore
      }
      this.sttSession = null;
    }
    this.capturedPcm16kChunks = [];
  }

  private clearMaxRecordingTimer(): void {
    if (this.maxRecordingTimer !== null) {
      clearTimeout(this.maxRecordingTimer);
      this.maxRecordingTimer = null;
    }
  }

  private clearMicTestTimer(): void {
    if (this.micTestTimer !== null) {
      clearTimeout(this.micTestTimer);
      this.micTestTimer = null;
    }
  }

  private setState(patch: Partial<VoiceSessionState>): void {
    this.state = {
      ...this.state,
      ...patch,
    };
    this.deps.callbacks.onStateChange(this.state);
  }
}

function mergeInputDevices(
  webviewDevices: readonly VoiceAudioDevice[],
  hostDevices: readonly VoiceAudioDevice[]
): readonly VoiceAudioDevice[] {
  const seen = new Set<string>();
  const merged: VoiceAudioDevice[] = [];
  for (const dev of [...hostDevices, ...webviewDevices]) {
    if (dev.kind !== "audioinput" || seen.has(dev.id)) {
      continue;
    }
    seen.add(dev.id);
    merged.push(dev);
  }
  return merged;
}

function mergeOutputDevices(
  webviewDevices: readonly VoiceAudioDevice[],
  hostOutputDevices: readonly VoiceAudioDevice[]
): readonly VoiceAudioDevice[] {
  const seen = new Set<string>();
  const merged: VoiceAudioDevice[] = [];
  for (const dev of [...webviewDevices, ...hostOutputDevices]) {
    if (dev.kind !== "audiooutput" || seen.has(dev.id)) {
      continue;
    }
    seen.add(dev.id);
    merged.push(dev);
  }
  return merged;
}

function mergeFloat32Chunks(chunks: readonly Float32Array[]): Float32Array {
  const total = chunks.reduce((acc, c) => acc + c.length, 0);
  const out = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}
