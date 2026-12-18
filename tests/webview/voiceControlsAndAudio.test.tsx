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
  });
});
