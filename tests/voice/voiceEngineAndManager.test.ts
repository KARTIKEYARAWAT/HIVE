import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { InvestigationCoordinator } from "../../src/agent/investigationCoordinator.js";
import { createLogger } from "../../src/logging/logger.js";
import { ConversationManager } from "../../src/conversation/conversationManager.js";
import { InMemoryConversationStore } from "../../src/storage/conversationStore.js";
import {
  AudioInputConditioner,
  BargeInDetector,
  PcmRollingBuffer,
  VoiceActivityDetector,
  computeRms,
  computeWavRmsAtElapsedMs,
  encodeWavMono16,
  estimateWavDurationMs,
  float32ToInt16Pcm,
  int16PcmToFloat32,
  isLikelySelfEchoTranscript,
  resamplePcmMono,
  sliceWavFromElapsedMs,
} from "../../src/voice/audioProcessing.js";
import { MoonshineEngine } from "../../src/voice/moonshineEngine.js";
import {
  LocalTtsSynthesizer,
  sanitizeTextForSpeech,
  splitSpeechChunks,
} from "../../src/voice/ttsSynthesizer.js";
import { VoiceManager } from "../../src/voice/voiceManager.js";
import { resolveHostInputDevice, resolveOutputDevice } from "../../src/voice/deviceMapping.js";
import { HostAudioCaptureService } from "../../src/voice/hostAudioCapture.js";
import { HiveService } from "../../src/core/hiveService.js";
import { MessageRouter } from "../../src/core/messageRouter.js";
import { DEFAULT_SETTINGS, DEFAULT_VOICE_SETTINGS } from "../../src/config/settings.js";
import { PROTOCOL_VERSION } from "../../src/contracts/messages.js";

const tempDirs: string[] = [];

function createTestLogger() {
  return createLogger("voice-test", { write: () => undefined }, "error");
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) => fs.rm(dir, { recursive: true, force: true }))
  );
});

describe("Voice audio processing utilities", () => {
  it("preserves circular pre-roll frames, resamples PCM, and encodes RIFF WAV", () => {
    const rolling = new PcmRollingBuffer(4);
    rolling.push(new Float32Array([0.1, 0.2, 0.3]));
    rolling.push(new Float32Array([0.4, 0.5, 0.6]));
    expect(Array.from(rolling.drain()).map((n) => Number(n.toFixed(2)))).toEqual([
      0.3, 0.4, 0.5, 0.6,
    ]);
    expect(rolling.length).toBe(0);

    const src = new Float32Array([0.25, -0.5, 0.75, -0.25]);
    const int16Bytes = float32ToInt16Pcm(src);
    const roundTrip = int16PcmToFloat32(int16Bytes);
    expect(roundTrip.length).toBe(4);
    expect(roundTrip[0]).toBeCloseTo(0.25, 3);
    expect(roundTrip[1]).toBeCloseTo(-0.5, 3);

    const resampled = resamplePcmMono(new Float32Array(480).fill(0.2), 48000, 16000);
    expect(resampled.length).toBe(160);

    const wav = encodeWavMono16(src, 16000);
    expect(String.fromCharCode(...wav.subarray(0, 4))).toBe("RIFF");
    expect(String.fromCharCode(...wav.subarray(8, 12))).toBe("WAVE");
    expect(wav.byteLength).toBe(44 + src.length * 2);
  });

  it("detects speech start and trailing silence termination in VAD", () => {
    const vad = new VoiceActivityDetector({
      sensitivity: 0.5,
      silenceMs: 400,
      minSpeechMs: 120,
    });
    const speechFrame = new Float32Array(1600).fill(0.25); // 100ms loud speech
    const silenceFrame = new Float32Array(1600).fill(0.0005); // 100ms quiet

    expect(vad.analyzeFrame(speechFrame, 100).speechStarted).toBe(false);
    expect(vad.analyzeFrame(speechFrame, 100).speechStarted).toBe(true);
    expect(vad.analyzeFrame(silenceFrame, 100).speechEnded).toBe(false);
    expect(vad.analyzeFrame(silenceFrame, 350).speechEnded).toBe(true);
  });
});

describe("MoonshineEngine & LocalTtsSynthesizer", () => {
  it("downloads manifests into disk cache once, validates sizes, and rejects broken downloads", async () => {
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), "hive-moonshine-cache-"));
    tempDirs.push(cacheDir);

    const fetchSpy = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("fail.ort")) {
        return new Response("Not Found", { status: 404, statusText: "Not Found" });
      }
      const bytes = url.endsWith("encoder.ort") ? new Uint8Array([1, 2, 3, 4]) : new Uint8Array([5, 6]);
      return new Response(bytes, { status: 200 });
    });

    const loadSttSpy = vi.fn(async () => ({
      createStream: () => ({
        addListener: () => undefined,
        start: () => undefined,
        stop: () => undefined,
        addAudio: () => undefined,
        transcribe: () => ({ lines: [{ text: "hello hive" }] }),
        close: () => undefined,
      }),
      transcribe: () => ({ lines: [{ text: "hello hive" }] }),
      close: vi.fn(),
    }));

    const engine = new MoonshineEngine({
      cacheDir,
      logger: createTestLogger(),
      fetchFn: fetchSpy as unknown as typeof fetch,
      loadBindingsFn: async () => ({
        ModelArch: { Tiny: 0, TinyStreaming: 2, SmallStreaming: 4 },
        TranscribeFlags: { ForceUpdate: 1 },
        loadMoonshineModule: async () => ({
          sttDependencies: (_lang, arch) =>
            JSON.stringify({
              groups: [
                {
                  base_url: "https://example.invalid/models",
                  files:
                    arch === "4"
                      ? [{ name: "fail.ort", size: 10 }]
                      : [
                          { name: "encoder.ort", size: 4 },
                          { name: "tokenizer.bin", size: 2 },
                        ],
                },
              ],
            }),
          ttsDependencies: () => JSON.stringify({ groups: [] }),
        }),
        Transcriber: { load: loadSttSpy },
        TextToSpeech: class {
          language() { return this; }
          voice() { return this; }
          useModule() { return this; }
          assets() { return this; }
          async load() { return this; }
          synthesize() { return { audio: new Float32Array([0.1, -0.1]), sampleRate: 16000 }; }
          close() {}
        } as unknown as never,
      }),
    });

    await engine.ensureLoaded("tiny_streaming");
    expect(engine.isLoaded("tiny_streaming")).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // Reloading into a fresh engine reuses cached files on disk without re-downloading.
    const cachedEngine = new MoonshineEngine({
      cacheDir,
      logger: createTestLogger(),
      fetchFn: fetchSpy as unknown as typeof fetch,
      loadBindingsFn: async () => ({
        ModelArch: { Tiny: 0, TinyStreaming: 2, SmallStreaming: 4 },
        TranscribeFlags: { ForceUpdate: 1 },
        loadMoonshineModule: async () => ({
          sttDependencies: () =>
            JSON.stringify({
              groups: [
                {
                  base_url: "https://example.invalid/models",
                  files: [
                    { name: "encoder.ort", size: 4 },
                    { name: "tokenizer.bin", size: 2 },
                  ],
                },
              ],
            }),
          ttsDependencies: () => JSON.stringify({ groups: [] }),
        }),
        Transcriber: { load: loadSttSpy },
        TextToSpeech: class {} as never,
      }),
    });
    await cachedEngine.ensureLoaded("tiny_streaming");
    expect(fetchSpy).toHaveBeenCalledTimes(2);

    // Download errors surface clearly instead of leaving model marked ready.
    await expect(engine.ensureLoaded("small_streaming")).rejects.toThrow(/Failed to download/);
    engine.dispose();
    cachedEngine.dispose();
  });

  it("sanitizes Markdown code fences and handles TTS cancellation & off-mode errors", async () => {
    const cleaned = sanitizeTextForSpeech(
      "Look at [Hive](src/hive.ts) and ```ts\nconst x = 1;\n``` in `VoiceManager`."
    );
    expect(cleaned).toBe("Look at Hive and Code snippet omitted. in VoiceManager.");
    expect(splitSpeechChunks("First sentence here. Second sentence follows.", 25)).toEqual([
      "First sentence here.",
      "Second sentence follows.",
    ]);

    const synth = new LocalTtsSynthesizer({
      logger: createTestLogger(),
      synthesizeOsWav: async () => encodeWavMono16(new Float32Array(160), 16000),
    });

    await expect(
      synth.synthesize({
        text: "Hello",
        engine: "off",
        voiceId: "kokoro_af_heart",
        rate: 1,
      })
    ).rejects.toThrow(/disabled/i);

    const aborted = new AbortController();
    aborted.abort();
    await expect(
      synth.synthesize({
        text: "Hello",
        engine: "os",
        voiceId: "kokoro_af_heart",
        rate: 1,
        signal: aborted.signal,
      })
    ).rejects.toThrow(/cancelled/i);

    const ok = await synth.synthesize({
      text: "Hello world",
      engine: "os",
      voiceId: "kokoro_af_heart",
      rate: 1,
    });
    expect(ok.wavBytes.byteLength).toBeGreaterThan(44);
  });
});

describe("VoiceManager unified conversation, interruption, and error handling", () => {
  it("routes confirmed voice transcripts through ConversationManager, supports TTS interruption, and cleans up resources", async () => {
    const coordinator = {
      investigate: vi.fn(async ({ query }: { query: string }) => ({
        runId: "run-voice-1",
        query,
        mode: "explain" as const,
        runtime: "direct" as const,
        status: "completed" as const,
        workflowName: null,
        modelText: `Explained from workspace: ${query}`,
        insufficientEvidence: false,
        errorMessage: null,
        steps: [],
        evidence: [],
        durationMs: 18,
      })),
      cancelActiveRun: () => false,
    } as unknown as InvestigationCoordinator;

    const conversationManager = new ConversationManager({
      coordinator,
      store: new InMemoryConversationStore(),
      getWorkspaceInfo: () => ({ workspaceId: "ws-1", workspaceName: "HIVE" }),
      getDefaultPersonality: () => ({ mode: "senior_developer", humourLevel: "low" }),
      logger: createTestLogger(),
    });

    const playAudioSpy = vi.fn();
    const stopAudioSpy = vi.fn();
    const killSpy = vi.fn();
    let capturePcmCb: ((samples: Float32Array) => void) | undefined;

    const sttEngine = {
      isLoaded: () => true,
      ensureLoaded: vi.fn(async () => undefined),
      createStreamingSession: (cbs: { onPartial: (t: string) => void; onLine: (t: string) => void }) => ({
        addAudio16k: () => {
          cbs.onPartial("trace check");
        },
        flushAndClose: () => "Trace checkout button handler",
        cancelAndClose: vi.fn(),
      }),
      transcribeBatch16k: () => "Trace checkout button handler",
      dispose: vi.fn(),
    };

    let voiceSettings = { ...DEFAULT_VOICE_SETTINGS };
    const ttsSynth = new LocalTtsSynthesizer({
      logger: createTestLogger(),
      synthesizeOsWav: async () => encodeWavMono16(new Float32Array(320).fill(0.1), 16000),
    });

    const manager = new VoiceManager({
      sttEngine,
      ttsSynthesizer: ttsSynth,
      hostCapture: {
        listInputDevices: async () => [
          {
            id: "host:0",
            label: "Studio USB Mic",
            kind: "audioinput",
            backend: "host",
            isDefault: true,
          },
        ],
        startCapture: async (opts) => {
          capturePcmCb = opts.onPcm16k;
          return {
            stop: vi.fn(async () => undefined),
            kill: killSpy,
          };
        },
      },
      getVoiceSettings: () => voiceSettings,
      sendConversation: (opts, onUpdate) => conversationManager.sendMessage(opts, onUpdate),
      logger: createTestLogger(),
      callbacks: {
        onStateChange: () => undefined,
        onPlayAudio: playAudioSpy,
        onStopAudio: stopAudioSpy,
      },
    });

    await manager.refreshDevices();
    expect(manager.getState().inputDevices).toHaveLength(1);

    await manager.startCapture({ backend: "host", inputDeviceId: "host:0" });
    expect(manager.getState().status).toBe("listening");

    capturePcmCb?.(new Float32Array(1600).fill(0.2));
    expect(manager.getState().partialTranscript).toBe("trace check");

    await manager.stopCapture("user");
    expect(manager.getState().status).toBe("confirming");
    expect(manager.getState().awaitingConfirmation).toBe(true);
    expect(manager.getState().finalTranscript).toBe("Trace checkout button handler");

    // Edit and confirm transcript -> enters unified ConversationManager as modality="voice" and speaks response!
    await manager.confirmTranscript({
      text: "Trace CheckoutButton click handler",
      mode: "explain",
    });

    const convSnapshot = await conversationManager.getSnapshot();
    expect(convSnapshot.session.messages).toHaveLength(2);
    expect(convSnapshot.session.messages[0]?.modality).toBe("voice");
    expect(convSnapshot.session.messages[0]?.content).toBe("Trace CheckoutButton click handler");
    expect(convSnapshot.session.messages[1]?.content).toContain("Explained from workspace:");
    expect(playAudioSpy).toHaveBeenCalledTimes(1);
    expect(manager.getState().status).toBe("speaking");

    // Starting a new capture while speaking triggers barge-in interruption immediately.
    await manager.startCapture({ backend: "host" });
    expect(stopAudioSpy).toHaveBeenCalledWith("interrupt");

    // Backgrounding stops active capture and reports cleanly without crashing.
    await manager.stopCapture("background");
    expect(manager.getState().status).toBe("idle");
    expect(manager.getState().errorMessage).toContain("background");

    // Direct text followup continues in the SAME unified conversation session!
    await conversationManager.sendMessage(
      { query: "What about validation?", mode: "explain", modality: "text" },
      () => undefined
    );
    const updatedSnap = await conversationManager.getSnapshot();
    expect(updatedSnap.session.messages).toHaveLength(4);
    expect(updatedSnap.session.messages.map((m) => `${m.role}:${m.modality}`)).toEqual([
      "user:voice",
      "assistant:voice",
      "user:text",
      "assistant:text",
    ]);

    voiceSettings = { ...DEFAULT_VOICE_SETTINGS, enabled: false };
    await manager.startCapture();
    expect(manager.getState().status).toBe("error");

    manager.dispose();
    expect(stopAudioSpy).toHaveBeenCalledWith("dispose");
    conversationManager.dispose();
  });

  it("handles missing microphones, model loading failures, and transcription failures cleanly", async () => {
    const manager = new VoiceManager({
      sttEngine: {
        isLoaded: () => false,
        ensureLoaded: async () => {
          throw new Error("Offline model download failed");
        },
        createStreamingSession: () => {
          throw new Error("Should not create session");
        },
        transcribeBatch16k: () => "",
        dispose: vi.fn(),
      },
      ttsSynthesizer: new LocalTtsSynthesizer({ logger: createTestLogger() }),
      hostCapture: {
        listInputDevices: async () => [],
        startCapture: async () => {
          throw new Error("No microphone input devices were detected");
        },
      },
      getVoiceSettings: () => DEFAULT_VOICE_SETTINGS,
      sendConversation: async () => {
        throw new Error("unused");
      },
      logger: createTestLogger(),
      callbacks: {
        onStateChange: () => undefined,
        onPlayAudio: () => undefined,
        onStopAudio: () => undefined,
      },
    });

    const errState = await manager.startCapture({ backend: "host" });
    expect(errState.status).toBe("error");
    expect(errState.errorMessage).toContain("Offline model download failed");
    manager.dispose();
  });

  it("handles HostAudioCaptureService missing tools/devices and MessageRouter voice interruption", async () => {
    const capture = new HostAudioCaptureService({
      logger: createTestLogger(),
      platform: "win32",
    });
    const controller = new AbortController();
    controller.abort();
    await expect(
      capture.startCapture({
        deviceId: "default",
        onPcm16k: () => undefined,
        onError: () => undefined,
        signal: controller.signal,
      })
    ).rejects.toThrow(/cancelled/i);
    capture.dispose();

    const hiveService = new HiveService({
      extensionVersion: "0.1.0",
      workspaceProvider: {
        getWorkspaceName: () => "HIVE",
        getWorkspaceFolders: () => [{ name: "HIVE", uri: "/HIVE" }],
      },
      settings: DEFAULT_SETTINGS,
      logger: createTestLogger(),
    });
    expect(hiveService.getCapabilities().find((c) => c.id === "voice")?.status).toBe("active");

    const stopSpeakingSpy = vi.fn();
    const posted: unknown[] = [];
    const sampleSession = {
      sessionId: "s1",
      title: "Test",
      createdAt: "2026-12-18T00:00:00.000Z",
      updatedAt: "2026-12-18T00:00:00.000Z",
      workspaceName: "HIVE",
      activeEditorContext: null,
      pinnedFiles: [],
      personality: { mode: "senior_developer" as const, humourLevel: "low" as const },
      lastInvestigationSummary: null,
      lastInvestigationStatus: null,
      isRunning: false,
      statusMessage: null,
      humourSuppressedReason: null,
      messages: [],
    };
    const router = new MessageRouter({
      hiveService,
      commandExecutor: { executeBridgeCommand: vi.fn(async () => undefined) },
      conversationActions: {
        getSnapshot: vi.fn(async () => ({ session: sampleSession, sessions: [] })),
        send: vi.fn(async () => ({ session: sampleSession, sessions: [] })),
        cancel: () => false,
        newSession: vi.fn(async () => {
          throw new Error("unused");
        }),
        switchSession: vi.fn(async () => {
          throw new Error("unused");
        }),
        setPersonality: vi.fn(async () => {
          throw new Error("unused");
        }),
      },
      voiceActions: {
        getState: () => ({
          status: "idle",
          captureBackend: "host",
          sttReady: false,
          ttsReady: true,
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
          selectedInputDeviceId: "default",
          selectedOutputDeviceId: "default",
          errorMessage: null,
        }),
        refreshDevices: vi.fn(async () => {
          throw new Error("unused");
        }),
        selectDevices: vi.fn(async () => {
          throw new Error("unused");
        }),
        startCapture: vi.fn(async () => {
          throw new Error("unused");
        }),
        pushAudioChunk: vi.fn(),
        stopCapture: vi.fn(async () => {
          throw new Error("unused");
        }),
        cancel: vi.fn(async () => {
          throw new Error("unused");
        }),
        confirmTranscript: vi.fn(async () => {
          throw new Error("unused");
        }),
        speak: vi.fn(async () => {
          throw new Error("unused");
        }),
        stopSpeaking: stopSpeakingSpy,
      },
      logger: createTestLogger(),
    });

    await router.handleRawMessage(
      {
        protocolVersion: PROTOCOL_VERSION,
        type: "conversation:send",
        payload: { query: "hello", mode: "explain", modality: "text" },
      },
      { postMessage: async (msg) => { posted.push(msg); return true; } }
    );
    expect(stopSpeakingSpy).toHaveBeenCalledWith("interrupt");
    expect(posted.some((m) => (m as { type?: string }).type === "conversation:state")).toBe(true);
  });

  it("maps opaque Webview device IDs safely onto matching host devices or defaults explicitly", async () => {
    const knownDevices = [
      {
        id: "host:0",
        label: "Microphone Array (Realtek(R) Au",
        kind: "audioinput" as const,
        backend: "host" as const,
        isDefault: true,
      },
      {
        id: "host:1",
        label: "Blue Yeti Nano USB",
        kind: "audioinput" as const,
        backend: "host" as const,
      },
      {
        id: "wv-realtek-hash",
        label: "Default - Microphone Array (Realtek(R) Audio)",
        kind: "audioinput" as const,
        backend: "webview" as const,
      },
      {
        id: "wv-usb-hash",
        label: "Blue Yeti Nano USB",
        kind: "audioinput" as const,
        backend: "webview" as const,
      },
      {
        id: "wv-unmatched-hash",
        label: "Bluetooth Headset Hands-Free",
        kind: "audioinput" as const,
        backend: "webview" as const,
      },
    ];

    expect(
      resolveHostInputDevice({ requestedDeviceId: "host:1", knownDevices })
    ).toMatchObject({
      hostDeviceId: "host:1",
      resolution: "explicit_host",
      fallbackNotice: null,
    });

    // Exact normalized label match -> host:1
    expect(
      resolveHostInputDevice({ requestedDeviceId: "wv-usb-hash", knownDevices })
    ).toMatchObject({
      hostDeviceId: "host:1",
      resolution: "mapped_by_label",
    });

    // Chromium "Default - " prefix + WinMM 31-char truncated prefix match -> host:0
    expect(
      resolveHostInputDevice({ requestedDeviceId: "wv-realtek-hash", knownDevices })
    ).toMatchObject({
      hostDeviceId: "host:0",
      resolution: "mapped_by_label",
    });

    // Shorter Webview label that is merely a prefix of a longer host label must NOT match reverse-directionally.
    const reversePrefix = resolveHostInputDevice({
      requestedDeviceId: "wv-short-label",
      knownDevices: [
        {
          id: "wv-short-label",
          label: "Studio USB Microphone",
          kind: "audioinput",
          backend: "webview",
        },
        {
          id: "host:0",
          label: "Studio USB Microphone Pro (External)",
          kind: "audioinput",
          backend: "host",
        },
      ],
    });
    expect(reversePrefix.hostDeviceId).toBe("default");
    expect(reversePrefix.resolution).toBe("fallback_default");
    expect(reversePrefix.fallbackNotice).toContain("Studio USB Microphone");

    // Multiple possible truncated prefix matches -> refuse guessing and choose "default".
    const ambiguousPrefix = resolveHostInputDevice({
      requestedDeviceId: "wv-long-multi",
      knownDevices: [
        {
          id: "wv-long-multi",
          label: "Microphone Array (Realtek High Definition Audio)",
          kind: "audioinput",
          backend: "webview",
        },
        {
          id: "host:0",
          label: "Microphone Array (Realtek ",
          kind: "audioinput",
          backend: "host",
        },
        {
          id: "host:1",
          label: "Microphone Array (Realtek High",
          kind: "audioinput",
          backend: "host",
        },
      ],
    });
    expect(ambiguousPrefix.hostDeviceId).toBe("default");
    expect(ambiguousPrefix.resolution).toBe("fallback_default");

    // Unmatched opaque ID -> explicit "default" with fallback notice
    const unmatched = resolveHostInputDevice({
      requestedDeviceId: "wv-unmatched-hash",
      knownDevices,
    });
    expect(unmatched.hostDeviceId).toBe("default");
    expect(unmatched.resolution).toBe("fallback_default");
    expect(unmatched.fallbackNotice).toContain("Bluetooth Headset Hands-Free");

    // Ambiguous duplicate host labels -> refuse unsafe guess and choose "default"
    const ambiguous = resolveHostInputDevice({
      requestedDeviceId: "wv-dup",
      knownDevices: [
        { id: "wv-dup", label: "USB Audio Device", kind: "audioinput", backend: "webview" },
        { id: "host:0", label: "USB Audio Device", kind: "audioinput", backend: "host" },
        { id: "host:1", label: "USB Audio Device", kind: "audioinput", backend: "host" },
      ],
    });
    expect(ambiguous.hostDeviceId).toBe("default");
    expect(ambiguous.resolution).toBe("fallback_default");

    // Verify VoiceManager enforces mapping even when an opaque ID is selected before host startCapture.
    const hostStartCalls: string[] = [];
    let shouldFailHost = false;
    const manager = new VoiceManager({
      sttEngine: {
        isLoaded: () => true,
        ensureLoaded: async () => undefined,
        createStreamingSession: () => ({
          addAudio16k: () => undefined,
          flushAndClose: () => "ok",
          cancelAndClose: () => undefined,
        }),
        transcribeBatch16k: () => "ok",
        dispose: () => undefined,
      },
      ttsSynthesizer: new LocalTtsSynthesizer({ logger: createTestLogger() }),
      hostCapture: {
        listInputDevices: async () => knownDevices.filter((d) => d.backend === "host"),
        startCapture: async (opts) => {
          hostStartCalls.push(opts.deviceId);
          if (shouldFailHost) {
            throw new Error("WinMM device busy");
          }
          return { stop: async () => undefined, kill: () => undefined };
        },
      },
      getVoiceSettings: () => DEFAULT_VOICE_SETTINGS,
      sendConversation: async () => {
        throw new Error("unused");
      },
      logger: createTestLogger(),
      callbacks: {
        onStateChange: () => undefined,
        onPlayAudio: () => undefined,
        onStopAudio: () => undefined,
      },
    });

    await manager.refreshDevices(knownDevices.filter((d) => d.backend === "webview"));

    // Matching Webview ID -> maps cleanly to host:1 and updates selectedInputDeviceId truthfully.
    await manager.selectDevices({ inputDeviceId: "wv-usb-hash" });
    const mappedState = await manager.startCapture({ backend: "host" });
    expect(hostStartCalls).toEqual(["host:1"]);
    expect(mappedState.selectedInputDeviceId).toBe("host:1");
    expect(mappedState.captureNotice).toContain("Blue Yeti Nano USB");

    // Unmatched Webview ID -> falls back to "default" cleanly without passing "wv-unmatched-hash".
    await manager.cancel();
    await manager.selectDevices({ inputDeviceId: "wv-unmatched-hash" });
    const fallbackState = await manager.startCapture({ backend: "host" });
    expect(hostStartCalls).toEqual(["host:1", "default"]);
    expect(fallbackState.selectedInputDeviceId).toBe("default");
    expect(fallbackState.captureNotice).toContain("System Default Microphone");

    // Explicit host:1 -> preserved verbatim without fallback notice.
    await manager.cancel();
    await manager.selectDevices({ inputDeviceId: "host:1" });
    const explicitState = await manager.startCapture({ backend: "host", inputDeviceId: "host:1" });
    expect(hostStartCalls).toEqual(["host:1", "default", "host:1"]);
    expect(explicitState.selectedInputDeviceId).toBe("host:1");
    expect(explicitState.captureNotice).toBeNull();

    // Host fallback failure surfaces combined context + host failure cleanly.
    await manager.cancel();
    await manager.selectDevices({ inputDeviceId: "wv-unmatched-hash" });
    shouldFailHost = true;
    const failedFallbackState = await manager.startCapture({ backend: "host" });
    expect(failedFallbackState.status).toBe("error");
    expect(failedFallbackState.errorMessage).toContain("WinMM device busy");
    expect(failedFallbackState.errorMessage).toContain("System Default Microphone");

    manager.dispose();
  });

  it("supports built-in/USB/Bluetooth device combinations, active session switching, disconnect recovery, and mic/speaker tests", async () => {
    const builtinMic = {
      id: "host:0",
      label: "Built-in Laptop Mic",
      kind: "audioinput" as const,
      backend: "host" as const,
      isDefault: true,
    };
    const usbMic = {
      id: "host:1",
      label: "External USB Condenser Mic",
      kind: "audioinput" as const,
      backend: "host" as const,
    };
    const btHeadsetMic = {
      id: "host:2",
      label: "Bluetooth Headset Mic",
      kind: "audioinput" as const,
      backend: "host" as const,
    };
    const builtinSpeaker = {
      id: "wv-spk-builtin",
      label: "Built-in Laptop Speakers",
      kind: "audiooutput" as const,
      backend: "webview" as const,
      isDefault: true,
    };
    const btHeadphones = {
      id: "wv-spk-bt",
      label: "Bluetooth Headphones",
      kind: "audiooutput" as const,
      backend: "webview" as const,
    };
    const usbSpeakers = {
      id: "wv-spk-usb",
      label: "External USB Speakers",
      kind: "audiooutput" as const,
      backend: "webview" as const,
    };

    let currentHostInputs = [builtinMic, usbMic];
    let currentHostOutputs = [
      { id: "host-out:0", label: "Built-in Speakers (OS)", kind: "audiooutput" as const, backend: "host" as const },
    ];
    let currentWebviewDevices = [builtinSpeaker, btHeadphones, usbSpeakers];
    const startedDeviceIds: string[] = [];
    const playAudioPayloads: Array<{ outputDeviceId: string; utteranceId: string; audioBase64: string }> = [];
    const prefUpdates: Array<{ inputDeviceId?: string; outputDeviceId?: string }> = [];
    let micCb: ((samples: Float32Array) => void) | undefined;

    const manager = new VoiceManager({
      sttEngine: {
        isLoaded: () => true,
        ensureLoaded: async () => undefined,
        createStreamingSession: () => ({
          addAudio16k: () => undefined,
          flushAndClose: () => "check output routing",
          cancelAndClose: () => undefined,
        }),
        transcribeBatch16k: () => "check output routing",
        dispose: () => undefined,
      },
      ttsSynthesizer: new LocalTtsSynthesizer({
        logger: createTestLogger(),
        synthesizeOsWav: async () => encodeWavMono16(new Float32Array(200), 16000),
      }),
      hostCapture: {
        listInputDevices: async () => currentHostInputs,
        listOutputDevices: async () => currentHostOutputs,
        startCapture: async (opts) => {
          startedDeviceIds.push(opts.deviceId);
          micCb = opts.onPcm16k;
          return { stop: async () => undefined, kill: () => undefined };
        },
      },
      getVoiceSettings: () => DEFAULT_VOICE_SETTINGS,
      updateDevicePreference: (upd) => {
        prefUpdates.push(upd);
      },
      sendConversation: async () => {
        throw new Error("unused");
      },
      logger: createTestLogger(),
      callbacks: {
        onStateChange: () => undefined,
        onPlayAudio: (payload) => {
          playAudioPayloads.push(payload);
        },
        onStopAudio: () => undefined,
      },
    });

    await manager.refreshDevices(currentWebviewDevices);
    expect(manager.getState().inputDevices).toHaveLength(2);
    expect(manager.getState().outputDevices.map((d) => d.id)).toEqual([
      "wv-spk-builtin",
      "wv-spk-bt",
      "wv-spk-usb",
      "host-out:0",
    ]);

    // 1) Built-in mic + Built-in speakers
    await manager.selectDevices({ inputDeviceId: "host:0", outputDeviceId: "wv-spk-builtin" });
    await manager.startCapture({ backend: "host" });
    expect(startedDeviceIds.at(-1)).toBe("host:0");

    // 2) Active session switch: Built-in mic -> USB mic mid-capture without restarting HIVE
    await manager.selectDevices({ inputDeviceId: "host:1" });
    expect(startedDeviceIds.at(-1)).toBe("host:1");
    expect(manager.getState().status).toBe("listening");
    expect(prefUpdates.some((p) => p.inputDeviceId === "host:1")).toBe(true);

    // 3) Speak onto Built-in mic + Bluetooth headphones, then switch to External USB speakers mid-speech
    await manager.cancel();
    await manager.selectDevices({ inputDeviceId: "host:0", outputDeviceId: "wv-spk-bt" });
    await manager.speak("Testing Bluetooth headphone playback.");
    expect(playAudioPayloads.at(-1)?.outputDeviceId).toBe("wv-spk-bt");
    await manager.selectDevices({ outputDeviceId: "wv-spk-usb" });
    expect(manager.getState().selectedOutputDeviceId).toBe("wv-spk-usb");

    // 4) Connect Bluetooth headset mic dynamically & disconnect active USB headphones mid-session
    currentHostInputs = [builtinMic, usbMic, btHeadsetMic];
    currentWebviewDevices = [builtinSpeaker]; // btHeadphones and usbSpeakers unplugged
    currentHostOutputs = [];
    const refreshedAfterUnplug = await manager.refreshDevices(currentWebviewDevices);
    expect(refreshedAfterUnplug.inputDevices.some((d) => d.id === "host:2")).toBe(true);
    expect(refreshedAfterUnplug.selectedOutputDeviceId).toBe("default");
    expect(refreshedAfterUnplug.captureNotice).toContain("output device disconnected");

    // 5) Disconnect selected Bluetooth headset mic while actively listening -> stops cleanly & recovers to "default"
    await manager.selectDevices({ inputDeviceId: "host:2" });
    await manager.startCapture({ backend: "host" });
    expect(manager.getState().status).toBe("listening");
    currentHostInputs = [builtinMic];
    const afterMicUnplug = await manager.refreshDevices(currentWebviewDevices);
    expect(afterMicUnplug.status).toBe("idle");
    expect(afterMicUnplug.selectedInputDeviceId).toBe("default");
    expect(afterMicUnplug.captureNotice).toContain("microphone disconnected");

    // 6) Dedicated Mic Test captures RMS level peak without touching STT
    await manager.startMicTest({ backend: "host", inputDeviceId: "host:0" });
    expect(manager.getState().micTestActive).toBe(true);
    micCb?.(new Float32Array(1600).fill(0.15));
    expect(manager.getState().inputLevel).toBeGreaterThan(0.5);
    const micDone = await manager.stopMicTest();
    expect(micDone.micTestActive).toBe(false);
    expect(micDone.micTestResult).toContain("Microphone signal detected");

    // 7) Dedicated Speaker Test emits test tone WAV & handles OS default fallback report
    const spkState = manager.testSpeaker("wv-spk-builtin");
    expect(spkState.speakerTestResult).toContain("Playing speaker test chime");
    expect(playAudioPayloads.at(-1)?.utteranceId.startsWith("spk-test-")).toBe(true);
    const fallbackReported = manager.reportPlaybackStatus({
      ok: true,
      usedDefaultFallback: true,
      message: "Sink unavailable; using System Default Output.",
    });
    expect(fallbackReported.selectedOutputDeviceId).toBe("default");
    expect(fallbackReported.speakerTestResult).toContain("System Default Output");

    manager.dispose();
  });

  it("supports simultaneous independent host input/output, mid-speech output switching, echo guard, DSP conditioning, and presenter barge-in", async () => {
    const conditioner = new AudioInputConditioner();
    const quietSpeechWithDc = new Float32Array(1600);
    for (let i = 0; i < quietSpeechWithDc.length; i++) {
      quietSpeechWithDc[i] = 0.08 + 0.03 * Math.sin((2 * Math.PI * 220 * i) / 16000);
    }
    const conditioned = conditioner.process(quietSpeechWithDc);
    expect(computeRms(conditioned)).toBeGreaterThan(0.02);

    const bargeDetector = new BargeInDetector({ minSustainedMs: 200, baseThreshold: 0.06 });
    expect(
      bargeDetector.analyzeFrame(new Float32Array(1600).fill(0.03), 100, 0.04).shouldInterrupt
    ).toBe(false);
    expect(
      bargeDetector.analyzeFrame(new Float32Array(1600).fill(0.22), 100, 0.04).shouldInterrupt
    ).toBe(false);
    expect(
      bargeDetector.analyzeFrame(new Float32Array(1600).fill(0.22), 120, 0.04).shouldInterrupt
    ).toBe(true);

    expect(
      isLikelySelfEchoTranscript(
        "The checkout service validates payment tokens before creating orders",
        [
          {
            text: "The checkout service validates payment tokens before creating orders.",
            recordedAtMs: Date.now(),
          },
        ]
      )
    ).toBe(true);
    expect(
      isLikelySelfEchoTranscript("Open database migration file", [
        {
          text: "The checkout service validates payment tokens before creating orders.",
          recordedAtMs: Date.now(),
        },
      ])
    ).toBe(false);

    const fullWav = encodeWavMono16(new Float32Array(16000).fill(0.05), 16000);
    expect(estimateWavDurationMs(fullWav)).toBe(1000);
    const slicedWav = sliceWavFromElapsedMs(fullWav, 500);
    expect(slicedWav).not.toBeNull();
    expect(estimateWavDurationMs(slicedWav!)).toBe(500);

    expect(
      resolveOutputDevice({
        requestedDeviceId: "host-out:1",
        knownDevices: [
          { id: "host-out:0", label: "Built-in Laptop Speakers", kind: "audiooutput", backend: "host" },
          { id: "host-out:1", label: "External USB Speakers", kind: "audiooutput", backend: "host" },
        ],
        webviewSetSinkIdSupported: false,
        hostPlaybackSupported: true,
      })
    ).toMatchObject({ transport: "host", deviceId: "host-out:1" });

    let monitorCb: ((samples: Float32Array) => void) | undefined;
    let playbackResolve: (() => void) | undefined;
    const hostPlayCalls: Array<{ deviceId: string; bytes: number }> = [];
    const hostStopPlaySpy = vi.fn(async () => undefined);
    const hostCaptureDevices: string[] = [];
    let currentTranscript = "The checkout service validates payment tokens";
    const sendConversationSpy = vi.fn(async () => ({
      session: {
        sessionId: "s-duplex",
        title: "Duplex",
        createdAt: "2026-12-19T00:00:00.000Z",
        updatedAt: "2026-12-19T00:00:00.000Z",
        workspaceName: "HIVE",
        activeEditorContext: null,
        pinnedFiles: [],
        personality: { mode: "senior_developer" as const, humourLevel: "low" as const },
        lastInvestigationSummary: null,
        lastInvestigationStatus: null,
        isRunning: false,
        statusMessage: null,
        humourSuppressedReason: null,
        messages: [
          {
            id: "m1",
            sessionId: "s-duplex",
            role: "user" as const,
            content: "Trace checkout",
            timestamp: "2026-12-19T00:00:00.000Z",
            modality: "voice" as const,
            personalityMode: "senior_developer" as const,
            mode: "explain" as const,
            evidence: [],
            status: "completed" as const,
            errorMessage: null,
          },
          {
            id: "m2",
            sessionId: "s-duplex",
            role: "assistant" as const,
            content: "The checkout service validates payment tokens before creating orders.",
            timestamp: "2026-12-19T00:00:01.000Z",
            modality: "voice" as const,
            personalityMode: "senior_developer" as const,
            mode: "explain" as const,
            evidence: [],
            status: "completed" as const,
            errorMessage: null,
          },
        ],
      },
      sessions: [],
    }));

    const manager = new VoiceManager({
      sttEngine: {
        isLoaded: () => true,
        ensureLoaded: async () => undefined,
        createStreamingSession: () => ({
          addAudio16k: () => undefined,
          flushAndClose: () => currentTranscript,
          cancelAndClose: () => undefined,
        }),
        transcribeBatch16k: () => currentTranscript,
        dispose: () => undefined,
      },
      ttsSynthesizer: new LocalTtsSynthesizer({
        logger: createTestLogger(),
        synthesizeOsWav: async () => encodeWavMono16(new Float32Array(16000).fill(0.1), 16000),
      }),
      hostCapture: {
        listInputDevices: async () => [
          { id: "host:0", label: "Laptop Mic", kind: "audioinput", backend: "host", isDefault: true },
          { id: "host:1", label: "External USB Mic", kind: "audioinput", backend: "host" },
        ],
        listOutputDevices: async () => [
          { id: "host-out:0", label: "Laptop Speakers", kind: "audiooutput", backend: "host", isDefault: true },
          { id: "host-out:1", label: "External USB Speakers", kind: "audiooutput", backend: "host" },
        ],
        startCapture: async (opts) => {
          hostCaptureDevices.push(opts.deviceId);
          return { stop: async () => undefined, kill: () => undefined };
        },
        startMonitor: async (opts) => {
          monitorCb = opts.onPcm16k;
          return { stop: async () => undefined, kill: () => undefined };
        },
        supportsDirectOutput: () => true,
        playWav: async (opts) => {
          hostPlayCalls.push({ deviceId: opts.deviceId, bytes: opts.wavBytes.byteLength });
          return {
            done: new Promise<void>((res) => {
              playbackResolve = res;
            }),
            stop: hostStopPlaySpy,
            kill: vi.fn(),
          };
        },
      },
      getVoiceSettings: () => ({
        ...DEFAULT_VOICE_SETTINGS,
        captureBackend: "host",
        echoCancellation: true,
        bargeInDuringSpeech: true,
      }),
      sendConversation: sendConversationSpy,
      logger: createTestLogger(),
      callbacks: {
        onStateChange: () => undefined,
        onPlayAudio: () => undefined,
        onStopAudio: () => undefined,
      },
    });

    await manager.refreshDevices([], {
      mediaDevicesAvailable: true,
      getUserMediaSupported: false,
      webAudioSupported: true,
      outputSelectionSupported: false,
      deviceChangeEventsSupported: true,
      micPermission: "denied",
    });

    // Independent simultaneous External USB Mic (host:1) + Laptop Speakers (host-out:0) testing
    await manager.selectDevices({ inputDeviceId: "host:1", outputDeviceId: "host-out:0" });
    await manager.startMicTest({ backend: "host" });
    manager.testSpeaker("host-out:0");
    await Promise.resolve();
    await Promise.resolve();
    expect(manager.getState().micTestActive).toBe(true);
    expect(manager.getState().status).toBe("speaking");
    expect(hostPlayCalls.at(-1)?.deviceId).toBe("host-out:0");
    playbackResolve?.();
    await Promise.resolve();
    await manager.stopMicTest();

    // Voice turn speaks on External USB Speakers (host-out:1) while barge-in monitors External USB Mic (host:1)
    await manager.selectDevices({ outputDeviceId: "host-out:1" });
    await manager.confirmTranscript({ text: "Trace checkout", mode: "explain" });
    await Promise.resolve();
    await Promise.resolve();
    expect(hostPlayCalls.at(-1)?.deviceId).toBe("host-out:1");
    expect(manager.getState().status).toBe("speaking");

    // Live mid-speech switch to host-out:0 slices and transfers audio without restarting HIVE
    await manager.selectDevices({ outputDeviceId: "host-out:0" });
    await Promise.resolve();
    expect(hostStopPlaySpy).toHaveBeenCalled();
    expect(hostPlayCalls.at(-1)?.deviceId).toBe("host-out:0");

    // Self-echo transcript captured right after playback is blocked from re-triggering ConversationManager
    await manager.startCapture({ backend: "host" });
    const echoRejected = await manager.stopCapture("user");
    expect(echoRejected.status).toBe("idle");
    expect(echoRejected.captureNotice).toContain("echo");
    expect(sendConversationSpy).toHaveBeenCalledTimes(1);

    // Hands-free presenter speech over active monitor interrupts TTS playback and switches into listening
    currentTranscript = "Explain payment verification";
    await manager.speak("Explaining checkout details", undefined, { enableBargeIn: true });
    await Promise.resolve();
    expect(manager.getState().status).toBe("speaking");
    monitorCb?.(new Float32Array(2400).fill(0.25));
    monitorCb?.(new Float32Array(2400).fill(0.25));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(hostCaptureDevices.at(-1)).toBe("host:1");
    expect(manager.getState().status).toBe("listening");

    manager.dispose();
  });

  it("covers barge-in robustness against clicks/bleed/noise, quiet speech, self-echo edge cases, malformed WAVs, and async cleanup races", async () => {
    const makeSine = (amp: number, freqHz = 240, samples = 1600): Float32Array => {
      const out = new Float32Array(samples);
      for (let i = 0; i < samples; i++) {
        out[i] = amp * Math.sin((2 * Math.PI * freqHz * i) / 16000);
      }
      return out;
    };

    // 1) Loudspeaker bleed without user speech does not trip BargeInDetector
    const bleedDetector = new BargeInDetector({ minSustainedMs: 240, sampleRate: 16000 });
    const ttsWave = encodeWavMono16(makeSine(0.16, 300, 16000), 16000);
    const liveHint = computeWavRmsAtElapsedMs(ttsWave, 100, 120);
    expect(liveHint).toBeGreaterThan(0.1);
    for (let i = 0; i < 6; i++) {
      expect(bleedDetector.analyzeFrame(makeSine(0.11, 300), 100, liveHint).shouldInterrupt).toBe(
        false
      );
    }

    // 2) Steady background noise adapts noiseFloor without false interruption,
    // while loud transient keyboard clicks (<60% sub-frame continuity) are rejected
    const noiseDetector = new BargeInDetector({ minSustainedMs: 240, sampleRate: 16000 });
    for (let i = 0; i < 8; i++) {
      expect(noiseDetector.analyzeFrame(makeSine(0.025, 110), 100, 0).shouldInterrupt).toBe(false);
    }
    const clickFrame = new Float32Array(1600);
    for (let i = 0; i < 120; i++) {
      clickFrame[i] = 0.55; // brief 7.5 ms transient click inside 100 ms chunk
    }
    for (let i = 0; i < 5; i++) {
      expect(noiseDetector.analyzeFrame(clickFrame, 100, 0).shouldInterrupt).toBe(false);
    }

    // 3) Quiet sustained presenter speech triggers interruption when noise/playback are quiet
    const quietDetector = new BargeInDetector({ minSustainedMs: 240, sampleRate: 16000 });
    expect(quietDetector.analyzeFrame(makeSine(0.055, 220), 100, 0.005).shouldInterrupt).toBe(
      false
    );
    expect(quietDetector.analyzeFrame(makeSine(0.055, 220), 100, 0.005).shouldInterrupt).toBe(
      false
    );
    expect(quietDetector.analyzeFrame(makeSine(0.055, 220), 100, 0.005).shouldInterrupt).toBe(true);

    // 4) Self-echo false positive regression matrix
    const now = 1_000_000;
    const utts = [
      {
        text: "The CheckoutButton component dispatches the payment request to OrderController and saves the order.",
        recordedAtMs: now - 1500,
      },
      {
        text: "Future timestamp utterance should be ignored",
        recordedAtMs: now + 5000,
      },
      {
        text: "Expired utterance from long ago",
        recordedAtMs: now - 30_000,
      },
    ];
    expect(isLikelySelfEchoTranscript("", utts, now)).toBe(false);
    expect(isLikelySelfEchoTranscript("the database", utts, now)).toBe(false);
    expect(isLikelySelfEchoTranscript("explain this", utts, now)).toBe(false);
    expect(isLikelySelfEchoTranscript("payment request", utts, now)).toBe(false);
    expect(isLikelySelfEchoTranscript("checkout checkout checkout checkout", utts, now)).toBe(false);
    expect(
      isLikelySelfEchoTranscript("order the request payment dispatches component", utts, now)
    ).toBe(false);
    expect(
      isLikelySelfEchoTranscript("Open OrderController to check order validation", utts, now)
    ).toBe(false);
    expect(
      isLikelySelfEchoTranscript("Future timestamp utterance should be ignored", utts, now)
    ).toBe(false);
    expect(isLikelySelfEchoTranscript("Expired utterance from long ago", utts, now)).toBe(false);
    expect(
      isLikelySelfEchoTranscript(
        "dispatches the payment request to OrderController",
        utts,
        now
      )
    ).toBe(true);

    // 5) Invalid and truncated WAV boundary validation
    expect(estimateWavDurationMs(new Uint8Array(10))).toBe(0);
    expect(sliceWavFromElapsedMs(new Uint8Array(10), 100)).toBeNull();
    expect(computeWavRmsAtElapsedMs(new Uint8Array(10), 100)).toBe(0);
    const badHeader = new Uint8Array(64).fill(0x41);
    expect(sliceWavFromElapsedMs(badHeader, 0)).toBeNull();
    // Truncated PCM WAV declaring more data bytes than exist in buffer must be rejected safely.
    const oddTruncated = encodeWavMono16(new Float32Array(200).fill(0.1), 16000).subarray(0, 44 + 399);
    expect(sliceWavFromElapsedMs(oddTruncated, 5)).toBeNull();
    expect(estimateWavDurationMs(oddTruncated)).toBe(0);
    expect(computeWavRmsAtElapsedMs(oddTruncated, 5)).toBe(0);

    // 6) Repeated barge-in frames trigger AT MOST ONCE + stale `done` on switch + error cleanup
    let oldDoneResolve!: () => void;
    const oldDone = new Promise<void>((res) => {
      oldDoneResolve = res;
    });
    const playAbortSignals: AbortSignal[] = [];
    const monitorKillSpy = vi.fn();
    let repeatedMonitorCb: ((s: Float32Array) => void) | undefined;
    const startCaptureCalls: number[] = [];

    const raceManager = new VoiceManager({
      sttEngine: {
        isLoaded: () => true,
        ensureLoaded: async () => undefined,
        createStreamingSession: () => ({
          addAudio16k: () => undefined,
          flushAndClose: () => "interrupt query",
          cancelAndClose: () => undefined,
        }),
        transcribeBatch16k: () => "interrupt query",
        dispose: () => undefined,
      },
      ttsSynthesizer: new LocalTtsSynthesizer({
        logger: createTestLogger(),
        synthesizeOsWav: async () => encodeWavMono16(makeSine(0.08, 220, 16000), 16000),
      }),
      hostCapture: {
        listInputDevices: async () => [
          { id: "host:0", label: "Mic", kind: "audioinput", backend: "host", isDefault: true },
        ],
        listOutputDevices: async () => [
          { id: "host-out:0", label: "Out 0", kind: "audiooutput", backend: "host", isDefault: true },
          { id: "host-out:1", label: "Out 1", kind: "audiooutput", backend: "host" },
        ],
        startCapture: async () => {
          startCaptureCalls.push(1);
          return { stop: async () => undefined, kill: () => undefined };
        },
        startMonitor: async (opts) => {
          repeatedMonitorCb = opts.onPcm16k;
          return { stop: async () => undefined, kill: monitorKillSpy };
        },
        supportsDirectOutput: () => true,
        playWav: async (opts) => {
          if (opts.signal) {
            playAbortSignals.push(opts.signal);
          }
          if (opts.deviceId === "host-out:0") {
            return {
              done: oldDone,
              stop: async () => {
                oldDoneResolve();
              },
              kill: vi.fn(),
            };
          }
          return {
            done: new Promise<void>(() => undefined),
            stop: async () => undefined,
            kill: vi.fn(),
          };
        },
      },
      getVoiceSettings: () => ({
        ...DEFAULT_VOICE_SETTINGS,
        captureBackend: "host",
        echoCancellation: true,
        bargeInDuringSpeech: true,
      }),
      sendConversation: async () => {
        throw new Error("unused");
      },
      logger: createTestLogger(),
      callbacks: {
        onStateChange: () => undefined,
        onPlayAudio: () => undefined,
        onStopAudio: () => undefined,
      },
    });

    await raceManager.refreshDevices([], {
      mediaDevicesAvailable: true,
      getUserMediaSupported: false,
      webAudioSupported: true,
      outputSelectionSupported: false,
      deviceChangeEventsSupported: true,
      micPermission: "denied",
    });

    await raceManager.selectDevices({ outputDeviceId: "host-out:0" });
    await raceManager.speak("Testing mid-speech switch race safety", undefined, { enableBargeIn: true });
    await Promise.resolve();
    await Promise.resolve();

    // Switching mid-speech resolves old `done`; stale-seq guard prevents clearing new speaking state.
    await raceManager.selectDevices({ outputDeviceId: "host-out:1" });
    await Promise.resolve();
    await Promise.resolve();
    expect(playAbortSignals[0]?.aborted).toBe(true);
    expect(raceManager.getState().status).toBe("speaking");
    expect(raceManager.getState().selectedOutputDeviceId).toBe("host-out:1");

    // Repeated barge-in frames fire startCapture only ONCE and clean up monitor.
    monitorKillSpy.mockClear();
    for (let i = 0; i < 10; i++) {
      repeatedMonitorCb?.(makeSine(0.3, 250, 2400));
    }
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(startCaptureCalls).toHaveLength(1);
    expect(monitorKillSpy).toHaveBeenCalled();

    // Playback error cleans up barge-in monitor & transitions cleanly to error state.
    await raceManager.speak("Trigger playback error cleanup", undefined, { enableBargeIn: true });
    await Promise.resolve();
    const errOut = raceManager.reportPlaybackStatus({ ok: false, message: "Output device lost" });
    expect(errOut.status).toBe("error");
    expect(playAbortSignals.at(-1)?.aborted).toBe(true);

    raceManager.dispose();
  });

  it("enforces WAV header invariants, non-finite/negative offsets, bleed-safe noise floor, punctuation echo checks, and mid-speech mic switching", async () => {
    const makeSine = (amp: number, freqHz = 240, samples = 1600): Float32Array => {
      const out = new Float32Array(samples);
      for (let i = 0; i < samples; i++) {
        out[i] = amp * Math.sin((2 * Math.PI * freqHz * i) / 16000);
      }
      return out;
    };

    // 1) BargeInDetector: speaker bleed during active playback must NOT raise noiseFloor,
    // so quiet user speech right afterward can still trigger interruption cleanly.
    const bleedSafeDetector = new BargeInDetector({ minSustainedMs: 240, sampleRate: 16000 });
    for (let i = 0; i < 10; i++) {
      // speakerPlaybackRmsHint = 0.055 -> threshold = ~0.0798; bleed 0.06 < 0.0798
      expect(bleedSafeDetector.analyzeFrame(makeSine(0.085, 280), 100, 0.055).shouldInterrupt).toBe(
        false
      );
    }
    expect(bleedSafeDetector.getNoiseFloor()).toBeLessThan(0.015);
    // Quiet genuine speech (~0.045 RMS) after playback drops now interrupts within 300ms
    expect(bleedSafeDetector.analyzeFrame(makeSine(0.064, 220), 100, 0).shouldInterrupt).toBe(false);
    expect(bleedSafeDetector.analyzeFrame(makeSine(0.064, 220), 100, 0).shouldInterrupt).toBe(false);
    expect(bleedSafeDetector.analyzeFrame(makeSine(0.064, 220), 100, 0).shouldInterrupt).toBe(true);

    // Gradually increasing ambient noise (calm level) adapts floor upward without false trigger
    const rampDetector = new BargeInDetector({ minSustainedMs: 240, sampleRate: 16000 });
    for (const amp of [0.012, 0.018, 0.025, 0.032, 0.04, 0.048, 0.055]) {
      for (let rep = 0; rep < 3; rep++) {
        expect(rampDetector.analyzeFrame(makeSine(amp, 120), 100, 0).shouldInterrupt).toBe(false);
      }
    }
    // Silence and reset cleanly clear sustained state
    expect(rampDetector.analyzeFrame(new Float32Array(1600), 100, 0).shouldInterrupt).toBe(false);
    rampDetector.reset();
    expect(rampDetector.getNoiseFloor()).toBeCloseTo(0.006, 4);

    // 2) WAV parser invariants
    const validWav = encodeWavMono16(makeSine(0.15, 300, 8000), 16000);
    const corrupt = (mutate: (v: DataView) => void): Uint8Array => {
      const copy = new Uint8Array(validWav);
      mutate(new DataView(copy.buffer));
      return copy;
    };

    // Inconsistent byteRate (expected 32000, set 1234)
    const badByteRate = corrupt((v) => v.setUint32(28, 1234, true));
    expect(estimateWavDurationMs(badByteRate)).toBe(0);
    expect(sliceWavFromElapsedMs(badByteRate, 0)).toBeNull();
    expect(computeWavRmsAtElapsedMs(badByteRate, 0)).toBe(0);

    // Inconsistent blockAlign (expected 2 for mono 16-bit, set 3)
    const badBlockAlign = corrupt((v) => v.setUint16(32, 3, true));
    expect(sliceWavFromElapsedMs(badBlockAlign, 0)).toBeNull();
    expect(computeWavRmsAtElapsedMs(badBlockAlign, 0)).toBe(0);

    // Unsupported bit depth (12-bit) & invalid channels (0 / 9)
    const badBits = corrupt((v) => {
      v.setUint16(34, 12, true);
    });
    expect(sliceWavFromElapsedMs(badBits, 0)).toBeNull();
    const badChannels = corrupt((v) => {
      v.setUint16(22, 9, true);
    });
    expect(sliceWavFromElapsedMs(badChannels, 0)).toBeNull();

    // Non-16-bit (valid 8-bit mono PCM: blockAlign=1, byteRate=16000): slices safely, RMS returns 0
    const pcm8Header = encodeWavMono16(new Float32Array(800), 16000);
    const pv8 = new DataView(pcm8Header.buffer);
    pv8.setUint16(34, 8, true);
    pv8.setUint16(32, 1, true);
    pv8.setUint32(28, 16000, true);
    expect(sliceWavFromElapsedMs(pcm8Header, 10)).not.toBeNull();
    expect(computeWavRmsAtElapsedMs(pcm8Header, 10)).toBe(0);

    // Truncated pre-data RIFF chunk size must return null cleanly without throwing
    const junkHeaderWav = new Uint8Array(validWav.length + 12);
    junkHeaderWav.set(validWav.subarray(0, 12), 0);
    const jv = new DataView(junkHeaderWav.buffer);
    // Insert "JUNK" chunk claiming 5000 bytes before actual "fmt "
    junkHeaderWav.set([0x4a, 0x55, 0x4e, 0x4b], 12);
    jv.setUint32(16, 5000, true);
    junkHeaderWav.set(validWav.subarray(12), 20);
    expect(sliceWavFromElapsedMs(junkHeaderWav, 0)).toBeNull();

    // Odd-sized metadata chunk ("JUNK" size = 3 + 1 padding byte) parses accurately to "data"
    const oddMetaWav = new Uint8Array(validWav.length + 12);
    oddMetaWav.set(validWav.subarray(0, 36), 0); // RIFF + fmt
    oddMetaWav.set([0x4a, 0x55, 0x4e, 0x4b], 36); // "JUNK"
    new DataView(oddMetaWav.buffer).setUint32(40, 3, true); // 3 bytes payload -> padded to 4
    oddMetaWav.set([1, 2, 3, 0], 44);
    oddMetaWav.set(validWav.subarray(36), 48); // "data" starts on padded boundary 48
    new DataView(oddMetaWav.buffer).setUint32(4, oddMetaWav.length - 8, true);
    expect(estimateWavDurationMs(oddMetaWav)).toBe(500);
    expect(sliceWavFromElapsedMs(oddMetaWav, 0)).not.toBeNull();

    // Missing required RIFF padding byte on odd-sized trailing chunk must be rejected.
    const oddUnpadded = new Uint8Array(36 + 8 + 3);
    oddUnpadded.set(validWav.subarray(0, 36), 0);
    oddUnpadded.set([0x4a, 0x55, 0x4e, 0x4b], 36); // "JUNK"
    new DataView(oddUnpadded.buffer).setUint32(40, 3, true);
    new DataView(oddUnpadded.buffer).setUint32(4, oddUnpadded.length - 8, true);
    expect(sliceWavFromElapsedMs(oddUnpadded, 0)).toBeNull();

    // 1) Declared data size larger than available data (even when RIFF header matches buffer length)
    const oversizedData = corrupt((v) => v.setUint32(40, 50_000, true));
    expect(estimateWavDurationMs(oversizedData)).toBe(0);
    expect(sliceWavFromElapsedMs(oversizedData, 0)).toBeNull();
    expect(computeWavRmsAtElapsedMs(oversizedData, 0)).toBe(0);

    // 2) RIFF size larger than actual file buffer
    const riffTooLarge = corrupt((v) => v.setUint32(4, validWav.length + 50, true));
    expect(estimateWavDurationMs(riffTooLarge)).toBe(0);
    expect(sliceWavFromElapsedMs(riffTooLarge, 0)).toBeNull();

    // 3) RIFF size smaller than required chunks (< 36 payload bytes or smaller than data end)
    const riffTooTiny = corrupt((v) => v.setUint32(4, 30, true));
    expect(sliceWavFromElapsedMs(riffTooTiny, 0)).toBeNull();
    const riffSmallerThanData = corrupt((v) => v.setUint32(4, 100, true));
    expect(sliceWavFromElapsedMs(riffSmallerThanData, 0)).toBeNull();

    // 4) Truncated data chunk containing complete PCM frames (e.g. 200 bytes left, data declares 16000)
    const truncatedWithFrames = validWav.subarray(0, 44 + 200);
    expect(sliceWavFromElapsedMs(truncatedWithFrames, 0)).toBeNull();
    expect(estimateWavDurationMs(truncatedWithFrames)).toBe(0);
    expect(computeWavRmsAtElapsedMs(truncatedWithFrames, 0)).toBe(0);
    // Even if RIFF size is altered to match truncated length while data declares 16000 -> reject
    const truncatedRiffAdjusted = new Uint8Array(truncatedWithFrames);
    new DataView(truncatedRiffAdjusted.buffer).setUint32(4, truncatedRiffAdjusted.length - 8, true);
    expect(sliceWavFromElapsedMs(truncatedRiffAdjusted, 0)).toBeNull();

    // 5) Empty / <1 frame PCM data rejected cleanly
    const oneBytePcm = validWav.subarray(0, 45);
    expect(sliceWavFromElapsedMs(oneBytePcm, 0)).toBeNull();
    expect(computeWavRmsAtElapsedMs(oneBytePcm, 0)).toBe(0);

    // 6) Valid normal mono (1ch, 16kHz) and valid stereo (2ch, 44.1kHz, 16-bit) PCM WAV files
    expect(estimateWavDurationMs(validWav)).toBe(500);
    const monoHalf = sliceWavFromElapsedMs(validWav, 250);
    expect(monoHalf).not.toBeNull();
    expect(estimateWavDurationMs(monoHalf!)).toBe(250);

    const stereoFrames = 4410; // 100 ms @ 44100 Hz stereo 16-bit (blockAlign=4, byteRate=176400)
    const stereoPcmLen = stereoFrames * 4;
    const stereoWav = new Uint8Array(44 + stereoPcmLen);
    stereoWav.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
    const sv = new DataView(stereoWav.buffer);
    sv.setUint32(4, 36 + stereoPcmLen, true);
    stereoWav.set([0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20], 8); // WAVEfmt
    sv.setUint32(16, 16, true);
    sv.setUint16(20, 1, true); // PCM
    sv.setUint16(22, 2, true); // stereo
    sv.setUint32(24, 44100, true);
    sv.setUint32(28, 44100 * 4, true);
    sv.setUint16(32, 4, true);
    sv.setUint16(34, 16, true);
    stereoWav.set([0x64, 0x61, 0x74, 0x61], 36); // data
    sv.setUint32(40, stereoPcmLen, true);
    for (let i = 0; i < stereoFrames * 2; i++) {
      sv.setInt16(44 + i * 2, Math.round(0.2 * 32767 * Math.sin((2 * Math.PI * 300 * i) / 44100)), true);
    }
    expect(estimateWavDurationMs(stereoWav)).toBe(100);
    expect(computeWavRmsAtElapsedMs(stereoWav, 0, 50)).toBeGreaterThan(0.05);
    const stereoSliced = sliceWavFromElapsedMs(stereoWav, 50);
    expect(stereoSliced).not.toBeNull();
    expect(estimateWavDurationMs(stereoSliced!)).toBe(50);

    // Non-finite, negative, zero, and huge elapsedMs offsets
    expect(sliceWavFromElapsedMs(validWav, Number.NaN)).toBeNull();
    expect(sliceWavFromElapsedMs(validWav, Number.POSITIVE_INFINITY)).toBeNull();
    expect(sliceWavFromElapsedMs(validWav, -50)).toBeNull();
    expect(sliceWavFromElapsedMs(validWav, 1e20)).toBeNull();
    expect(sliceWavFromElapsedMs(validWav, 0)).not.toBeNull();
    expect(computeWavRmsAtElapsedMs(validWav, Number.NaN)).toBe(0);
    expect(computeWavRmsAtElapsedMs(validWav, Number.POSITIVE_INFINITY)).toBe(0);
    expect(computeWavRmsAtElapsedMs(validWav, -50)).toBe(0);
    expect(computeWavRmsAtElapsedMs(validWav, 1e20)).toBe(0);
    expect(computeWavRmsAtElapsedMs(validWav, 0, Number.NaN)).toBe(0);
    expect(computeWavRmsAtElapsedMs(validWav, 0, 120)).toBeGreaterThan(0.05);

    // 3) Punctuation-only self-echo transcript returns false
    expect(
      isLikelySelfEchoTranscript("?! ... ---", [
        { text: "Explaining source files now.", recordedAtMs: Date.now() },
      ])
    ).toBe(false);

    // 4) Switching or disconnecting active input device mid-speech cleanly switches/resets barge-in monitor
    const monitorDevices: string[] = [];
    const monitorKill = vi.fn();
    let currentInputs = [
      { id: "host:0", label: "Mic 0", kind: "audioinput" as const, backend: "host" as const, isDefault: true },
      { id: "host:1", label: "Mic 1", kind: "audioinput" as const, backend: "host" as const },
    ];
    const micSwitchManager = new VoiceManager({
      sttEngine: {
        isLoaded: () => true,
        ensureLoaded: async () => undefined,
        createStreamingSession: () => ({
          addAudio16k: () => undefined,
          flushAndClose: () => "ok",
          cancelAndClose: () => undefined,
        }),
        transcribeBatch16k: () => "ok",
        dispose: () => undefined,
      },
      ttsSynthesizer: new LocalTtsSynthesizer({
        logger: createTestLogger(),
        synthesizeOsWav: async () => encodeWavMono16(makeSine(0.08, 220, 16000), 16000),
      }),
      hostCapture: {
        listInputDevices: async () => currentInputs,
        startCapture: async () => ({ stop: async () => undefined, kill: () => undefined }),
        startMonitor: async (opts) => {
          monitorDevices.push(opts.deviceId);
          return { stop: async () => undefined, kill: monitorKill };
        },
      },
      getVoiceSettings: () => ({
        ...DEFAULT_VOICE_SETTINGS,
        captureBackend: "host",
        bargeInDuringSpeech: true,
      }),
      sendConversation: async () => {
        throw new Error("unused");
      },
      logger: createTestLogger(),
      callbacks: {
        onStateChange: () => undefined,
        onPlayAudio: () => undefined,
        onStopAudio: () => undefined,
      },
    });

    await micSwitchManager.refreshDevices([], {
      mediaDevicesAvailable: true,
      getUserMediaSupported: false,
      webAudioSupported: true,
      outputSelectionSupported: false,
      deviceChangeEventsSupported: true,
      micPermission: "denied",
    });
    await micSwitchManager.selectDevices({ inputDeviceId: "host:0" });
    await micSwitchManager.speak("Speaking with mid-speech input switch", undefined, {
      enableBargeIn: true,
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(monitorDevices).toEqual(["host:0"]);

    await micSwitchManager.selectDevices({ inputDeviceId: "host:1" });
    await Promise.resolve();
    await Promise.resolve();
    expect(monitorKill).toHaveBeenCalledTimes(1);
    expect(monitorDevices).toEqual(["host:0", "host:1"]);

    // Disconnect selected host:1 mid-speech -> tears down monitor & falls back to default cleanly
    currentInputs = [currentInputs[0]!];
    const afterDisconnect = await micSwitchManager.refreshDevices([]);
    await Promise.resolve();
    await Promise.resolve();
    expect(afterDisconnect.selectedInputDeviceId).toBe("default");
    expect(monitorDevices.at(-1)).toBe("default");

    // 5) HostAudioCaptureService.playWav handles pre-abort cleanly and (on win32) rejects truncated WAVs without leaking temp dirs
    const hostPlaybackSvc = new HostAudioCaptureService({ logger: createTestLogger() });
    const abortPre = new AbortController();
    abortPre.abort();
    await expect(
      hostPlaybackSvc.playWav({
        deviceId: "host-out:0",
        wavBytes: validWav,
        signal: abortPre.signal,
      })
    ).rejects.toThrow(/cancelled/i);

    if (process.platform === "win32") {
      const beforeTmp = new Set(
        (await fs.readdir(os.tmpdir())).filter((name) => name.startsWith("hive-wav-"))
      );
      const handle = await hostPlaybackSvc.playWav({
        deviceId: "host-out:0",
        wavBytes: truncatedWithFrames,
      });
      await expect(handle.done).rejects.toThrow(/Truncated RIFF chunk|RIFF/i);
      const afterTmp = (await fs.readdir(os.tmpdir())).filter(
        (name) => name.startsWith("hive-wav-") && !beforeTmp.has(name)
      );
      expect(afterTmp).toEqual([]);
    }
    hostPlaybackSvc.dispose();

    micSwitchManager.dispose();
  });
});
