import type {
  VoiceAudioDevice,
  VoiceAudioProcessingSupport,
  VoiceMicPermissionState,
  VoiceRuntimeCapabilities,
} from "../../contracts/messages.js";
import {
  BargeInDetector,
  PcmRollingBuffer,
  VoiceActivityDetector,
  float32ToInt16Pcm,
  resamplePcmMono,
} from "../../voice/audioProcessing.js";

export interface WebAudioPlaybackHandle {
  readonly utteranceId: string;
  stop(): void;
}

export interface WebAudioCaptureCallbacks {
  readonly onPcm16kBase64: (pcm16Base64: string, sampleRate: number) => void;
  readonly onLevel: (normalizedLevel: number) => void;
  readonly onVadSpeechEnd: () => void;
  readonly onBargeInSpeech?: () => void;
  readonly onError: (error: Error) => void;
}

export interface OutputSwitchResult {
  readonly ok: boolean;
  readonly usedDefaultFallback: boolean;
  readonly reason?: string;
}

type SinkCapableAudioElement = HTMLAudioElement & {
  setSinkId?(sinkId: string): Promise<void>;
};

/**
 * Converts binary bytes to base64 safely in Webview browser environments without Node Buffer.
 */
export function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/**
 * Decodes base64 WAV audio into binary bytes in browser environments.
 */
export function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

/**
 * Browser Web Audio API helper handling device enumeration, echo-cancelled capture,
 * rolling pre-speech buffers, VAD monitoring, WAV playback, and deterministic cleanup.
 */
export class WebviewAudioEngine {
  private activeAudio: SinkCapableAudioElement | null = null;
  private activeObjectUrl: string | null = null;
  private activeStream: MediaStream | null = null;
  private activeContext: AudioContext | null = null;
  private activeSource: MediaStreamAudioSourceNode | null = null;
  private activeProcessor: ScriptProcessorNode | null = null;
  private activeAnalyser: AnalyserNode | null = null;
  private activeRollingBuffer: PcmRollingBuffer | null = null;
  private trackEndedCleanups: Array<() => void> = [];
  private appliedAudioProcessing: VoiceAudioProcessingSupport | null = null;
  private capturing = false;

  getAppliedAudioProcessing(): VoiceAudioProcessingSupport | null {
    return this.appliedAudioProcessing;
  }

  isCapturing(): boolean {
    return this.capturing;
  }

  async detectCapabilities(): Promise<VoiceRuntimeCapabilities> {
    const mediaDevicesAvailable =
      typeof navigator !== "undefined" && navigator.mediaDevices !== undefined;
    const getUserMediaSupported =
      mediaDevicesAvailable && typeof navigator.mediaDevices.getUserMedia === "function";
    const webAudioSupported =
      typeof window !== "undefined" && typeof window.AudioContext === "function";
    const outputSelectionSupported =
      typeof HTMLMediaElement !== "undefined" &&
      typeof (HTMLMediaElement.prototype as unknown as { setSinkId?: unknown }).setSinkId ===
        "function";
    const deviceChangeEventsSupported =
      mediaDevicesAvailable && typeof navigator.mediaDevices.addEventListener === "function";

    let audioProcessing: VoiceAudioProcessingSupport | undefined;
    if (
      mediaDevicesAvailable &&
      typeof navigator.mediaDevices.getSupportedConstraints === "function"
    ) {
      try {
        const supported = navigator.mediaDevices.getSupportedConstraints();
        audioProcessing = {
          echoCancellation: Boolean(supported.echoCancellation),
          noiseSuppression: Boolean(supported.noiseSuppression),
          autoGainControl: Boolean(supported.autoGainControl),
        };
      } catch {
        // ignore constrained webview probe failure
      }
    }

    let micPermission: VoiceMicPermissionState = getUserMediaSupported ? "unknown" : "unsupported";
    if (
      typeof navigator !== "undefined" &&
      navigator.permissions !== undefined &&
      typeof navigator.permissions.query === "function"
    ) {
      try {
        const status = await navigator.permissions.query({ name: "microphone" as PermissionName });
        if (status.state === "granted" || status.state === "denied" || status.state === "prompt") {
          micPermission = status.state;
        }
      } catch {
        // Firefox / Electron / sandboxed Webviews often reject permissions.query({ name: 'microphone' }).
      }
    }

    return {
      mediaDevicesAvailable,
      getUserMediaSupported,
      webAudioSupported,
      outputSelectionSupported,
      deviceChangeEventsSupported,
      micPermission,
      ...(audioProcessing !== undefined ? { audioProcessing } : {}),
    };
  }

  onDeviceChange(callback: () => void): () => void {
    if (
      typeof navigator === "undefined" ||
      navigator.mediaDevices === undefined ||
      typeof navigator.mediaDevices.addEventListener !== "function"
    ) {
      return () => undefined;
    }
    const listener = (): void => {
      callback();
    };
    navigator.mediaDevices.addEventListener("devicechange", listener);
    return () => {
      try {
        navigator.mediaDevices?.removeEventListener?.("devicechange", listener);
      } catch {
        // ignore cleanup failure
      }
    };
  }

  async enumerateDevices(): Promise<readonly VoiceAudioDevice[]> {
    if (
      typeof navigator === "undefined" ||
      navigator.mediaDevices === undefined ||
      typeof navigator.mediaDevices.enumerateDevices !== "function"
    ) {
      return [];
    }
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const out: VoiceAudioDevice[] = [];
      for (const dev of devices) {
        if (dev.kind !== "audioinput" && dev.kind !== "audiooutput") {
          continue;
        }
        const id = dev.deviceId || "default";
        out.push({
          id,
          label:
            dev.label.trim() ||
            (dev.kind === "audioinput" ? `Browser Microphone (${id})` : `Browser Speaker (${id})`),
          kind: dev.kind,
          backend: "webview",
          isDefault: id === "default",
        });
      }
      return out;
    } catch {
      return [];
    }
  }

  async startWebAudioCapture(
    options: {
      readonly inputDeviceId: string;
      readonly vadEnabled: boolean;
      readonly vadSensitivity: number;
      readonly vadSilenceMs: number;
      readonly echoCancellation?: boolean;
      readonly noiseSuppression?: boolean;
      readonly autoGainControl?: boolean;
      readonly monitorOnly?: boolean;
    },
    callbacks: WebAudioCaptureCallbacks
  ): Promise<void> {
    this.stopCapture();

    if (
      typeof navigator === "undefined" ||
      navigator.mediaDevices === undefined ||
      typeof navigator.mediaDevices.getUserMedia !== "function"
    ) {
      throw new Error(
        "Webview MediaDevices.getUserMedia is unavailable in this host. Switching to local host capture."
      );
    }

    const useAec = options.echoCancellation ?? true;
    const useNs = options.noiseSuppression ?? useAec;
    const useAgc = options.autoGainControl ?? useAec;
    const audioConstraints: MediaTrackConstraints = {
      echoCancellation: useAec,
      noiseSuppression: useNs,
      autoGainControl: useAgc,
      channelCount: 1,
      ...(options.inputDeviceId !== "" &&
      options.inputDeviceId !== "default" &&
      !options.inputDeviceId.startsWith("host:")
        ? { deviceId: { exact: options.inputDeviceId } }
        : {}),
    };

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints });
    } catch (error) {
      const errName = error instanceof Error ? error.name : "";
      if (errName === "NotAllowedError" || errName === "SecurityError") {
        throw new Error(
          `Webview microphone access was denied (${errName}). VS Code Webviews often restrict getUserMedia via Permissions-Policy.`
        );
      }
      if (errName === "NotFoundError" || errName === "OverconstrainedError") {
        throw new Error(
          `Selected microphone device "${options.inputDeviceId}" is unavailable (${errName}).`
        );
      }
      throw error instanceof Error ? error : new Error(String(error));
    }

    let context: AudioContext | null = null;
    try {
      const AudioCtx = window.AudioContext;
      if (typeof AudioCtx !== "function") {
        throw new Error("Web Audio AudioContext is not supported in this environment.");
      }

      context = new AudioCtx();
      if (context.state === "suspended") {
        await context.resume();
      }
      const source = context.createMediaStreamSource(stream);
      const analyser = context.createAnalyser();
      analyser.fftSize = 1024;
      const processor = context.createScriptProcessor(4096, 1, 1);

      // Keep 400ms pre-roll @ 16kHz so speech onset syllables are preserved cleanly.
      const preRoll = new PcmRollingBuffer(Math.round(16000 * 0.4));
      const vad = new VoiceActivityDetector({
        sensitivity: options.vadSensitivity,
        silenceMs: options.vadSilenceMs,
      });
      const bargeInDetector = new BargeInDetector();
      let speechActive = false;
      let bargeInTriggered = false;

      const firstTrack = stream.getAudioTracks?.()[0];
      const trackSettings = firstTrack?.getSettings?.();
      this.appliedAudioProcessing = {
        echoCancellation: trackSettings?.echoCancellation ?? useAec,
        noiseSuppression: trackSettings?.noiseSuppression ?? useNs,
        autoGainControl: trackSettings?.autoGainControl ?? useAgc,
      };

      this.activeStream = stream;
      this.activeContext = context;
      this.activeSource = source;
      this.activeAnalyser = analyser;
      this.activeProcessor = processor;
      this.activeRollingBuffer = preRoll;
      this.trackEndedCleanups = [];
      this.capturing = true;

      for (const track of stream.getTracks()) {
        if (typeof track.addEventListener === "function") {
          const onEnded = (): void => {
            if (!this.capturing) {
              return;
            }
            this.stopCapture();
            callbacks.onError(new Error("Selected microphone was disconnected during capture."));
          };
          track.addEventListener("ended", onEnded);
          this.trackEndedCleanups.push(() => {
            try {
              track.removeEventListener?.("ended", onEnded);
            } catch {
              // ignore
            }
          });
        }
      }

      processor.onaudioprocess = (event) => {
        if (!this.capturing) {
          return;
        }
        const input = event.inputBuffer.getChannelData(0);
        const resampled16k = resamplePcmMono(new Float32Array(input), context!.sampleRate, 16000);
        const frameMs = (resampled16k.length / 16000) * 1000;

        if (options.monitorOnly) {
          if (!bargeInTriggered) {
            const barge = bargeInDetector.analyzeFrame(resampled16k, frameMs);
            callbacks.onLevel(Math.min(1, barge.rms * 6));
            if (barge.shouldInterrupt) {
              bargeInTriggered = true;
              callbacks.onBargeInSpeech?.();
            }
          }
          return;
        }

        const vadRes = vad.analyzeFrame(resampled16k, frameMs);
        callbacks.onLevel(vadRes.normalizedLevel);

        if (!speechActive && vadRes.speechStarted) {
          speechActive = true;
          const buffered = preRoll.drain();
          if (buffered.length > 0) {
            callbacks.onPcm16kBase64(uint8ArrayToBase64(float32ToInt16Pcm(buffered)), 16000);
          }
        }

        if (speechActive || !options.vadEnabled) {
          callbacks.onPcm16kBase64(uint8ArrayToBase64(float32ToInt16Pcm(resampled16k)), 16000);
        } else {
          preRoll.push(resampled16k);
        }

        if (options.vadEnabled && vadRes.speechEnded) {
          callbacks.onVadSpeechEnd();
        }
      };

      source.connect(analyser);
      analyser.connect(processor);
      processor.connect(context.destination);
    } catch (error) {
      stream.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch {
          // ignore cleanup failures
        }
      });
      if (context !== null) {
        void context.close().catch(() => undefined);
      }
      this.stopCapture();
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  stopCapture(): void {
    this.capturing = false;
    if (this.activeProcessor !== null) {
      this.activeProcessor.onaudioprocess = null;
      try {
        this.activeProcessor.disconnect();
      } catch {
        // ignore
      }
      this.activeProcessor = null;
    }
    if (this.activeAnalyser !== null) {
      try {
        this.activeAnalyser.disconnect();
      } catch {
        // ignore
      }
      this.activeAnalyser = null;
    }
    if (this.activeSource !== null) {
      try {
        this.activeSource.disconnect();
      } catch {
        // ignore
      }
      this.activeSource = null;
    }
    if (this.activeStream !== null) {
      for (const cleanupTrackListener of this.trackEndedCleanups) {
        cleanupTrackListener();
      }
      this.trackEndedCleanups = [];
      for (const track of this.activeStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      this.activeStream = null;
    }
    if (this.activeContext !== null) {
      void this.activeContext.close().catch(() => undefined);
      this.activeContext = null;
    }
    this.activeRollingBuffer?.clear();
    this.activeRollingBuffer = null;
  }

  async switchOutputDevice(outputDeviceId: string): Promise<OutputSwitchResult> {
    if (this.activeAudio === null) {
      return { ok: true, usedDefaultFallback: false };
    }
    const target = outputDeviceId.trim() === "" || outputDeviceId === "default" ? "" : outputDeviceId;
    if (target !== "" && target.startsWith("host-out:")) {
      if (typeof this.activeAudio.setSinkId === "function") {
        try {
          await this.activeAudio.setSinkId("");
        } catch {
          // ignore
        }
      }
      return {
        ok: false,
        usedDefaultFallback: true,
        reason:
          "Host-enumerated output requires OS default Webview routing; using System Default Output.",
      };
    }

    if (typeof this.activeAudio.setSinkId !== "function") {
      if (target !== "") {
        return {
          ok: false,
          usedDefaultFallback: true,
          reason:
            "Per-device audio output routing (setSinkId) is unavailable in this VS Code runtime; using System Default Output.",
        };
      }
      return { ok: true, usedDefaultFallback: false };
    }

    try {
      await this.activeAudio.setSinkId(target);
      return { ok: true, usedDefaultFallback: false };
    } catch (error) {
      if (target !== "") {
        try {
          await this.activeAudio.setSinkId("");
        } catch {
          // ignore fallback attempt failure
        }
      }
      return {
        ok: false,
        usedDefaultFallback: true,
        reason: `Output device unavailable (${error instanceof Error ? error.message : String(error)}); fell back to System Default Output.`,
      };
    }
  }

  async playWavBase64(options: {
    readonly wavBase64: string;
    readonly outputDeviceId: string;
    readonly onEnded: () => void;
    readonly onError: (message: string) => void;
    readonly onOutputFallback?: (reason: string) => void;
  }): Promise<void> {
    this.stopPlayback();

    if (typeof Audio !== "function" || typeof URL.createObjectURL !== "function") {
      options.onError("Audio playback is not available in this browser context.");
      return;
    }

    const bytes = base64ToUint8Array(options.wavBase64);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const blob = new Blob([copy.buffer], { type: "audio/wav" });
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url) as SinkCapableAudioElement;

    this.activeObjectUrl = url;
    this.activeAudio = audio;

    if (options.outputDeviceId !== "" && options.outputDeviceId !== "default") {
      const switchResult = await this.switchOutputDevice(options.outputDeviceId);
      if (!switchResult.ok && switchResult.reason !== undefined) {
        options.onOutputFallback?.(switchResult.reason);
      }
    }

    const cleanup = (): void => {
      audio.onended = null;
      audio.onerror = null;
      if (this.activeAudio === audio) {
        this.activeAudio = null;
      }
      if (this.activeObjectUrl === url) {
        URL.revokeObjectURL(url);
        this.activeObjectUrl = null;
      }
    };

    audio.onended = () => {
      cleanup();
      options.onEnded();
    };
    audio.onerror = () => {
      cleanup();
      options.onError("Audio playback failed while decoding synthesized speech.");
    };

    try {
      await audio.play();
    } catch (error) {
      cleanup();
      options.onError(
        error instanceof Error
          ? `Audio playback failed: ${error.message}`
          : "Audio playback was blocked or failed."
      );
    }
  }

  stopPlayback(): void {
    if (this.activeAudio !== null) {
      this.activeAudio.onended = null;
      this.activeAudio.onerror = null;
      try {
        this.activeAudio.pause();
        this.activeAudio.src = "";
      } catch {
        // ignore
      }
      this.activeAudio = null;
    }
    if (this.activeObjectUrl !== null) {
      try {
        URL.revokeObjectURL(this.activeObjectUrl);
      } catch {
        // ignore
      }
      this.activeObjectUrl = null;
    }
  }

  dispose(): void {
    this.stopCapture();
    this.stopPlayback();
  }
}
