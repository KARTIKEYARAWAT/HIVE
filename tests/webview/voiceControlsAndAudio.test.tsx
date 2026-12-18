// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SCANNER_SETTINGS, DEFAULT_VOICE_SETTINGS } from "../../src/config/settings.js";
import { PROTOCOL_VERSION, type VoiceSessionState } from "../../src/contracts/messages.js";
import { App } from "../../src/webview/App.js";
import { resetVsCodeApiCacheForTests } from "../../src/webview/vscodeApi.js";
import { WebviewAudioEngine } from "../../src/webview/voice/webAudioEngine.js";

function makeVoiceState(overrides: Partial<VoiceSessionState> = {}): VoiceSessionState {
  return {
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
    ...overrides,
  };
}

describe("WebviewAudioEngine & VoiceControls UI", () => {
  const postMessageSpy = vi.fn();

  beforeEach(() => {
    resetVsCodeApiCacheForTests();
    postMessageSpy.mockReset();
    (globalThis as Record<string, unknown>)["acquireVsCodeApi"] = () => ({
      postMessage: postMessageSpy,
      getState: () => undefined,
      setState: () => undefined,
    });
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete (globalThis as Record<string, unknown>)["acquireVsCodeApi"];
  });

  it("handles permission denial cleanly and cleans up Audio objects and ObjectURLs", async () => {
    const engine = new WebviewAudioEngine();
    expect(await engine.enumerateDevices()).toEqual([]);

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        enumerateDevices: vi.fn(async () => [
          { deviceId: "mic-1", label: "Desk Mic", kind: "audioinput" },
          { deviceId: "spk-1", label: "Headphones", kind: "audiooutput" },
        ]),
        getUserMedia: vi.fn(async () => {
          const err = new Error("Permissions policy violation");
          err.name = "NotAllowedError";
          throw err;
        }),
      },
    });

    const enumerated = await engine.enumerateDevices();
    expect(enumerated).toHaveLength(2);

    await expect(
      engine.startWebAudioCapture(
        { inputDeviceId: "mic-1", vadEnabled: true, vadSensitivity: 0.5, vadSilenceMs: 1000 },
        {
          onPcm16kBase64: () => undefined,
          onLevel: () => undefined,
          onVadSpeechEnd: () => undefined,
          onError: () => undefined,
        }
      )
    ).rejects.toThrow(/NotAllowedError/);

    const pauseSpy = vi.fn();
    const playSpy = vi.fn(async () => undefined);
    const setSinkSpy = vi.fn(async () => undefined);
    const createUrlSpy = vi.fn(() => "blob:hive-test-wav");
    const revokeUrlSpy = vi.fn();

    vi.stubGlobal("URL", {
      createObjectURL: createUrlSpy,
      revokeObjectURL: revokeUrlSpy,
    });

    let createdAudioUrl = "";

    vi.stubGlobal(
      "Audio",
      class MockAudio {
        src = "";
        onended: (() => void) | null = null;
        onerror: (() => void) | null = null;
        pause = pauseSpy;
        play = playSpy;
        setSinkId = setSinkSpy;
        constructor(url: string) {
          this.src = url;
          createdAudioUrl = url;
        }
      }
    );

    const onEndedSpy = vi.fn();
    await engine.playWavBase64({
      wavBase64: btoa("RIFFtest"),
      outputDeviceId: "spk-1",
      onEnded: onEndedSpy,
      onError: () => undefined,
    });

    expect(createUrlSpy).toHaveBeenCalledTimes(1);
    expect(createdAudioUrl).toBe("blob:hive-test-wav");
    expect(setSinkSpy).toHaveBeenCalledWith("spk-1");
    expect(playSpy).toHaveBeenCalledTimes(1);

    // Interruption / stopPlayback pauses audio and revokes blob URL cleanly.
    engine.stopPlayback();
    expect(pauseSpy).toHaveBeenCalledTimes(1);
    expect(revokeUrlSpy).toHaveBeenCalledWith("blob:hive-test-wav");
    engine.dispose();
  });

  it("renders voice controls, edits confirmed transcripts, falls back cleanly, and interrupts on Stop/backgrounding", async () => {
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        enumerateDevices: vi.fn(async () => []),
        getUserMedia: vi.fn(async () => {
          const err = new Error("Permissions policy blocked mic");
          err.name = "NotAllowedError";
          throw err;
        }),
      },
    });

    render(<App />);

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            protocolVersion: PROTOCOL_VERSION,
            type: "state:snapshot",
            payload: {
              status: {
                workspaceName: "HIVE",
                folderCount: 1,
                folders: [{ name: "HIVE", uri: "/HIVE" }],
                extensionVersion: "0.1.0",
                phase: "Phase 08 — Local Voice Interaction",
                updatedAt: "2026-12-18T00:00:00.000Z",
                scanSummary: null,
              },
              settings: {
                logLevel: "info",
                autoRefreshOnFocus: true,
                scanner: DEFAULT_SCANNER_SETTINGS,
                voice: DEFAULT_VOICE_SETTINGS,
              },
              capabilities: [],
            },
          },
        })
      );
    });

    // Clicking Mic falls back cleanly from blocked Webview getUserMedia to host capture in auto mode.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Start voice input" }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(postMessageSpy).toHaveBeenCalledWith({
      protocolVersion: PROTOCOL_VERSION,
      type: "voice:startCapture",
      payload: { backend: "host", inputDeviceId: "default" },
    });

    // Simulate host emitting recording + live partial transcription.
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            protocolVersion: PROTOCOL_VERSION,
            type: "voice:state",
            payload: makeVoiceState({
              status: "listening",
              captureBackend: "host",
              partialTranscript: "explain retriever",
              inputLevel: 0.72,
            }),
          },
        })
      );
    });
    expect(screen.getByLabelText("Live transcription").textContent).toContain("explain retriever");

    // Host finishes capture and prompts editable confirmation before sending.
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            protocolVersion: PROTOCOL_VERSION,
            type: "voice:state",
            payload: makeVoiceState({
              status: "confirming",
              finalTranscript: "explain hybrid retriever",
              awaitingConfirmation: true,
            }),
          },
        })
      );
    });

    const editBox = screen.getByLabelText("Recognized voice transcript") as HTMLInputElement;
    expect(editBox.value).toBe("explain hybrid retriever");
    fireEvent.change(editBox, { target: { value: "Explain HybridRetriever ranking" } });
    fireEvent.click(screen.getByRole("button", { name: "Send Voice" }));

    expect(postMessageSpy).toHaveBeenCalledWith({
      protocolVersion: PROTOCOL_VERSION,
      type: "voice:confirmTranscript",
      payload: {
        text: "Explain HybridRetriever ranking",
        mode: "explain",
      },
    });

    // While speaking, Stop interrupts TTS playback cleanly.
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            protocolVersion: PROTOCOL_VERSION,
            type: "voice:state",
            payload: makeVoiceState({
              status: "speaking",
              activeUtteranceId: "utt-1",
            }),
          },
        })
      );
    });

    fireEvent.click(screen.getByRole("button", { name: "Stop voice" }));
    expect(postMessageSpy).toHaveBeenCalledWith({
      protocolVersion: PROTOCOL_VERSION,
      type: "voice:stopSpeaking",
    });

    // Backgrounding emits stopCapture(background) and stopSpeaking cleanly.
    Object.defineProperty(document, "hidden", { configurable: true, value: true });
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(postMessageSpy).toHaveBeenCalledWith({
      protocolVersion: PROTOCOL_VERSION,
      type: "voice:stopCapture",
      payload: { reason: "background" },
    });
    Object.defineProperty(document, "hidden", { configurable: true, value: false });
  });

  it("never passes opaque Webview device IDs to host fallback, resolves host matches, preserves host:N, surfaces fallback errors, and stops leaked Webview tracks", async () => {
    const getUserMediaMock = vi.fn(async (): Promise<MediaStream> => {
      const err = new Error("Permissions policy blocked mic");
      err.name = "NotAllowedError";
      throw err;
    });
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        enumerateDevices: vi.fn(async () => []),
        getUserMedia: getUserMediaMock,
      },
    });

    const inputDevices = [
      {
        id: "host:0",
        label: "Built-in Mic",
        kind: "audioinput" as const,
        backend: "host" as const,
        isDefault: true,
      },
      {
        id: "host:1",
        label: "USB Studio Mic",
        kind: "audioinput" as const,
        backend: "host" as const,
      },
      {
        id: "wv-opaque-matched",
        label: "Default - USB Studio Mic",
        kind: "audioinput" as const,
        backend: "webview" as const,
      },
      {
        id: "wv-opaque-unmatched",
        label: "Virtual Mixer Audio",
        kind: "audioinput" as const,
        backend: "webview" as const,
      },
    ];

    const dispatchSnapshot = () => {
      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            data: {
              protocolVersion: PROTOCOL_VERSION,
              type: "state:snapshot",
              payload: {
                status: {
                  workspaceName: "HIVE",
                  folderCount: 1,
                  folders: [{ name: "HIVE", uri: "/HIVE" }],
                  extensionVersion: "0.1.0",
                  phase: "Phase 08 — Local Voice Interaction",
                  updatedAt: "2026-12-18T00:00:00.000Z",
                  scanSummary: null,
                },
                settings: {
                  logLevel: "info",
                  autoRefreshOnFocus: true,
                  scanner: DEFAULT_SCANNER_SETTINGS,
                  voice: DEFAULT_VOICE_SETTINGS,
                },
                capabilities: [],
              },
            },
          })
        );
      });
    };

    const dispatchVoiceState = (overrides: Partial<VoiceSessionState>) => {
      act(() => {
        window.dispatchEvent(
          new MessageEvent("message", {
            data: {
              protocolVersion: PROTOCOL_VERSION,
              type: "voice:state",
              payload: makeVoiceState({ inputDevices, ...overrides }),
            },
          })
        );
      });
    };

    render(<App />);
    dispatchSnapshot();

    // 1) Opaque Webview device WITH matching host device -> maps reliably to host:1.
    dispatchVoiceState({ selectedInputDeviceId: "wv-opaque-matched" });
    postMessageSpy.mockClear();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Start voice input" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(postMessageSpy).toHaveBeenCalledWith({
      protocolVersion: PROTOCOL_VERSION,
      type: "voice:startCapture",
      payload: { backend: "host", inputDeviceId: "host:1" },
    });
    expect(screen.getByLabelText("Voice fallback notice").textContent).toContain("USB Studio Mic");

    // Host responds listening with resolved device -> fallback notice remains visible while listening.
    dispatchVoiceState({
      status: "listening",
      captureBackend: "host",
      selectedInputDeviceId: "host:1",
      captureNotice: 'Webview microphone "Default - USB Studio Mic" is unavailable; switched to matching host microphone "USB Studio Mic".',
    });
    expect(screen.getByLabelText("Voice fallback notice").textContent).toContain("USB Studio Mic");
    dispatchVoiceState({ status: "idle", captureNotice: null });

    // 2) Opaque Webview device WITHOUT matching host device -> selects "default", never sends "wv-opaque-unmatched".
    dispatchVoiceState({ selectedInputDeviceId: "wv-opaque-unmatched" });
    postMessageSpy.mockClear();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Start voice input" }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(postMessageSpy).toHaveBeenCalledWith({
      protocolVersion: PROTOCOL_VERSION,
      type: "voice:startCapture",
      payload: { backend: "host", inputDeviceId: "default" },
    });
    expect(
      postMessageSpy.mock.calls.some(
        (call) =>
          (call[0] as { type?: string; payload?: { inputDeviceId?: string } }).payload
            ?.inputDeviceId === "wv-opaque-unmatched"
      )
    ).toBe(false);
    expect(screen.getByLabelText("Voice fallback notice").textContent).toContain(
      "System Default Microphone"
    );

    // 3) Fallback error from host capture surfaces clearly via alert feedback.
    dispatchVoiceState({
      status: "error",
      selectedInputDeviceId: "default",
      errorMessage:
        'Webview microphone "Virtual Mixer Audio" is unavailable in host capture; using System Default Microphone instead. No microphone input devices were detected.',
    });
    expect(screen.getByLabelText("Voice error feedback").textContent).toContain(
      "No microphone input devices were detected"
    );

    // 4) Explicit host:1 selection preserves ID verbatim and bypasses getUserMedia completely.
    getUserMediaMock.mockClear();
    dispatchVoiceState({ status: "idle", selectedInputDeviceId: "host:1", errorMessage: null });
    postMessageSpy.mockClear();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Start voice input" }));
      await Promise.resolve();
    });
    expect(getUserMediaMock).not.toHaveBeenCalled();
    expect(postMessageSpy).toHaveBeenCalledWith({
      protocolVersion: PROTOCOL_VERSION,
      type: "voice:startCapture",
      payload: { backend: "host", inputDeviceId: "host:1" },
    });

    // 5) Partial Webview capture failure (getUserMedia resolves track, then AudioContext throws) stops track cleanly before fallback.
    const trackStopSpy = vi.fn();
    getUserMediaMock.mockImplementationOnce(async () => ({
      getTracks: () => [{ stop: trackStopSpy }],
    }) as unknown as MediaStream);
    vi.stubGlobal(
      "AudioContext",
      class ThrowingAudioContext {
        constructor() {
          throw new Error("AudioContext suspended");
        }
      }
    );

    dispatchVoiceState({ status: "idle", selectedInputDeviceId: "wv-opaque-unmatched" });
    postMessageSpy.mockClear();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Start voice input" }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(trackStopSpy).toHaveBeenCalledTimes(1);
    expect(postMessageSpy).toHaveBeenCalledWith({
      protocolVersion: PROTOCOL_VERSION,
      type: "voice:startCapture",
      payload: { backend: "host", inputDeviceId: "default" },
    });
  });

  it("detects runtime capabilities, reacts to devicechange connect/disconnect, switches sinks mid-speech, and runs mic & speaker tests", async () => {
    const deviceChangeListeners: Array<() => void> = [];
    const enumerateDevicesMock = vi.fn(async () => [
      { deviceId: "mic-usb", label: "External USB Mic", kind: "audioinput" },
      { deviceId: "spk-builtin", label: "Built-in Speakers", kind: "audiooutput" },
      { deviceId: "spk-bt", label: "Bluetooth Headphones", kind: "audiooutput" },
    ]);

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        enumerateDevices: enumerateDevicesMock,
        getUserMedia: vi.fn(async () => {
          const err = new Error("Permissions policy blocked");
          err.name = "NotAllowedError";
          throw err;
        }),
        addEventListener: vi.fn((evt: string, cb: () => void) => {
          if (evt === "devicechange") {
            deviceChangeListeners.push(cb);
          }
        }),
        removeEventListener: vi.fn(),
      },
    });

    const setSinkSpy = vi.fn(async () => undefined);
    vi.stubGlobal("URL", {
      createObjectURL: vi.fn(() => "blob:hive-live-audio"),
      revokeObjectURL: vi.fn(),
    });
    vi.stubGlobal(
      "Audio",
      class MockLiveAudio {
        src = "";
        onended: (() => void) | null = null;
        onerror: (() => void) | null = null;
        pause = vi.fn();
        play = vi.fn(async () => undefined);
        setSinkId = setSinkSpy;
        constructor(url: string) {
          this.src = url;
        }
      }
    );

    const engine = new WebviewAudioEngine();
    const caps = await engine.detectCapabilities();
    expect(caps.mediaDevicesAvailable).toBe(true);
    expect(caps.deviceChangeEventsSupported).toBe(true);

    render(<App />);

    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            protocolVersion: PROTOCOL_VERSION,
            type: "state:snapshot",
            payload: {
              status: {
                workspaceName: "HIVE",
                folderCount: 1,
                folders: [{ name: "HIVE", uri: "/HIVE" }],
                extensionVersion: "0.1.0",
                phase: "Phase 08 — Local Voice Interaction",
                updatedAt: "2026-12-18T00:00:00.000Z",
                scanSummary: null,
              },
              settings: {
                logLevel: "info",
                autoRefreshOnFocus: true,
                scanner: DEFAULT_SCANNER_SETTINGS,
                voice: DEFAULT_VOICE_SETTINGS,
              },
              capabilities: [],
            },
          },
        })
      );
    });

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Initial handshake enumerates Webview devices + runtime capabilities automatically.
    expect(postMessageSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        protocolVersion: PROTOCOL_VERSION,
        type: "voice:refreshDevices",
        payload: expect.objectContaining({
          webviewDevices: expect.arrayContaining([
            expect.objectContaining({ id: "spk-bt", kind: "audiooutput" }),
          ]),
        }),
      })
    );

    // Hot-plug / devicechange triggers fresh device discovery automatically.
    enumerateDevicesMock.mockResolvedValueOnce([
      { deviceId: "mic-usb", label: "External USB Mic", kind: "audioinput" },
      { deviceId: "spk-builtin", label: "Built-in Speakers", kind: "audiooutput" },
      { deviceId: "spk-bt", label: "Bluetooth Headphones", kind: "audiooutput" },
      { deviceId: "spk-usb", label: "USB Studio Monitors", kind: "audiooutput" },
    ]);
    postMessageSpy.mockClear();
    await act(async () => {
      for (const cb of deviceChangeListeners) {
        cb();
      }
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(postMessageSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "voice:refreshDevices",
        payload: expect.objectContaining({
          webviewDevices: expect.arrayContaining([
            expect.objectContaining({ id: "spk-usb", label: "USB Studio Monitors" }),
          ]),
        }),
      })
    );

    // Push state with devices + open Audio Devices panel -> live indicators, Test Mic, Test Speaker!
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            protocolVersion: PROTOCOL_VERSION,
            type: "voice:state",
            payload: makeVoiceState({
              status: "speaking",
              selectedInputDeviceId: "host:1",
              selectedOutputDeviceId: "spk-bt",
              inputDevices: [
                { id: "host:1", label: "USB Mic", kind: "audioinput", backend: "host" },
              ],
              outputDevices: [
                { id: "spk-builtin", label: "Built-in Speakers", kind: "audiooutput", backend: "webview" },
                { id: "spk-bt", label: "Bluetooth Headphones", kind: "audiooutput", backend: "webview" },
                { id: "spk-usb", label: "USB Studio Monitors", kind: "audiooutput", backend: "webview" },
              ],
              capabilities: caps,
            }),
          },
        })
      );
    });

    // Play audio on Bluetooth headphones, then switch output device LIVE mid-speech to USB Studio Monitors!
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            protocolVersion: PROTOCOL_VERSION,
            type: "voice:playAudio",
            payload: {
              utteranceId: "utt-live",
              mimeType: "audio/wav",
              audioBase64: btoa("RIFFlive"),
              text: "Hello",
              outputDeviceId: "spk-bt",
              synthLatencyMs: 5,
              engine: "os",
            },
          },
        })
      );
      await Promise.resolve();
    });
    expect(setSinkSpy).toHaveBeenCalledWith("spk-bt");

    fireEvent.click(screen.getByRole("button", { name: "Toggle audio devices" }));
    expect(screen.getByLabelText("Active audio device indicators").textContent).toContain("USB Mic");
    expect(screen.getByLabelText("Active audio device indicators").textContent).toContain(
      "Bluetooth Headphones"
    );

    const outputSelect = screen.getByLabelText("Output audio device");
    await act(async () => {
      fireEvent.change(outputSelect, { target: { value: "spk-usb" } });
      await Promise.resolve();
    });
    expect(setSinkSpy).toHaveBeenCalledWith("spk-usb");
    expect(postMessageSpy).toHaveBeenCalledWith({
      protocolVersion: PROTOCOL_VERSION,
      type: "voice:selectDevices",
      payload: { outputDeviceId: "spk-usb" },
    });

    // Test Mic and Test Speaker controls dispatch expected bridge commands.
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            protocolVersion: PROTOCOL_VERSION,
            type: "voice:state",
            payload: makeVoiceState({
              status: "idle",
              selectedInputDeviceId: "host:1",
              selectedOutputDeviceId: "spk-usb",
              inputDevices: [
                { id: "host:1", label: "USB Mic", kind: "audioinput", backend: "host" },
              ],
              outputDevices: [
                { id: "spk-usb", label: "USB Studio Monitors", kind: "audiooutput", backend: "webview" },
              ],
            }),
          },
        })
      );
    });

    postMessageSpy.mockClear();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Test microphone" }));
      await Promise.resolve();
    });
    expect(postMessageSpy).toHaveBeenCalledWith({
      protocolVersion: PROTOCOL_VERSION,
      type: "voice:startMicTest",
      payload: { backend: "host", inputDeviceId: "host:1" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Test speaker" }));
    expect(postMessageSpy).toHaveBeenCalledWith({
      protocolVersion: PROTOCOL_VERSION,
      type: "voice:testSpeaker",
      payload: { outputDeviceId: "spk-usb" },
    });

    // Speaker test remains enabled even while microphone test is active, and UI distinguishes
    // browser WebAudio AEC/NS/AGC from Host DSP conditioning honestly.
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            protocolVersion: PROTOCOL_VERSION,
            type: "voice:state",
            payload: makeVoiceState({
              status: "idle",
              captureBackend: "webview",
              micTestActive: true,
              capabilities: {
                mediaDevicesAvailable: true,
                getUserMediaSupported: true,
                webAudioSupported: true,
                outputSelectionSupported: true,
                deviceChangeEventsSupported: true,
                micPermission: "granted",
                audioProcessing: {
                  echoCancellation: true,
                  noiseSuppression: true,
                  autoGainControl: true,
                },
              },
            }),
          },
        })
      );
    });
    expect(screen.getByLabelText("Echo protection status").textContent).toBe(
      "WebAudio AEC/NS/AGC + Transcript Echo Guard"
    );
    expect((screen.getByRole("button", { name: "Test speaker" }) as HTMLButtonElement).disabled).toBe(
      false
    );

    // Even when Chromium capabilities exist, falling back to host capture MUST NOT claim hardware AEC.
    act(() => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            protocolVersion: PROTOCOL_VERSION,
            type: "voice:state",
            payload: makeVoiceState({
              status: "idle",
              captureBackend: "host",
              capabilities: {
                mediaDevicesAvailable: true,
                getUserMediaSupported: false,
                webAudioSupported: true,
                outputSelectionSupported: false,
                deviceChangeEventsSupported: true,
                micPermission: "denied",
                audioProcessing: {
                  echoCancellation: true,
                  noiseSuppression: true,
                  autoGainControl: true,
                },
              },
            }),
          },
        })
      );
    });
    expect(screen.getByLabelText("Echo protection status").textContent).toBe(
      "Host DSP (High-Pass/NS Gate/AGC) + Transcript Echo Guard (no hardware AEC)"
    );

    engine.dispose();
  });
});
