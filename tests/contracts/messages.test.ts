import { describe, expect, it } from "vitest";
import {
  PROTOCOL_VERSION,
  isExtensionMessage,
  parseWebviewMessage,
} from "../../src/contracts/messages.js";

describe("parseWebviewMessage", () => {
  it("accepts valid webview:ready and workspace:refresh messages", () => {
    expect(
      parseWebviewMessage({ protocolVersion: PROTOCOL_VERSION, type: "webview:ready" })
    ).toEqual({
      ok: true,
      message: { protocolVersion: PROTOCOL_VERSION, type: "webview:ready" },
    });

    expect(
      parseWebviewMessage({ protocolVersion: PROTOCOL_VERSION, type: "workspace:refresh" })
    ).toEqual({
      ok: true,
      message: { protocolVersion: PROTOCOL_VERSION, type: "workspace:refresh" },
    });

    expect(
      parseWebviewMessage({ protocolVersion: PROTOCOL_VERSION, type: "workspace:scan" })
    ).toEqual({
      ok: true,
      message: { protocolVersion: PROTOCOL_VERSION, type: "workspace:scan" },
    });

    expect(
      parseWebviewMessage({ protocolVersion: PROTOCOL_VERSION, type: "workspace:cancelScan" })
    ).toEqual({
      ok: true,
      message: { protocolVersion: PROTOCOL_VERSION, type: "workspace:cancelScan" },
    });

    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "retrieval:search",
        payload: { query: "HiveService", maxResults: 5, maxTokens: 1000 },
      })
    ).toEqual({
      ok: true,
      message: {
        protocolVersion: PROTOCOL_VERSION,
        type: "retrieval:search",
        payload: { query: "HiveService", maxResults: 5, maxTokens: 1000 },
      },
    });

    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "navigation:open",
        payload: {
          rootId: "root-hive-1",
          rootName: "HIVE",
          relativePath: "src/core/hiveService.ts",
          startLine: 10,
          endLine: 12,
          startColumn: 2,
          endColumn: 20,
          symbolName: "HiveService",
          symbolKind: "class",
        },
      })
    ).toEqual({
      ok: true,
      message: {
        protocolVersion: PROTOCOL_VERSION,
        type: "navigation:open",
        payload: {
          rootId: "root-hive-1",
          rootName: "HIVE",
          relativePath: "src/core/hiveService.ts",
          startLine: 10,
          endLine: 12,
          startColumn: 2,
          endColumn: 20,
          symbolName: "HiveService",
          symbolKind: "class",
        },
      },
    });
  });

  it("accepts valid diagnostics:ping and allowed command:execute messages", () => {
    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "diagnostics:ping",
        payload: { nonce: "12345" },
      })
    ).toEqual({
      ok: true,
      message: {
        protocolVersion: PROTOCOL_VERSION,
        type: "diagnostics:ping",
        payload: { nonce: "12345" },
      },
    });

    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "command:execute",
        payload: { command: "hive.openSettings" },
      })
    ).toEqual({
      ok: true,
      message: {
        protocolVersion: PROTOCOL_VERSION,
        type: "command:execute",
        payload: { command: "hive.openSettings" },
      },
    });
  });

  it("rejects non-objects, wrong protocol versions, unknown types, and disallowed commands", () => {
    expect(parseWebviewMessage(null).ok).toBe(false);
    expect(parseWebviewMessage("invalid").ok).toBe(false);
    expect(parseWebviewMessage(["array"]).ok).toBe(false);
    expect(parseWebviewMessage({ protocolVersion: 999, type: "webview:ready" }).ok).toBe(false);
    expect(parseWebviewMessage({ protocolVersion: PROTOCOL_VERSION, type: "unknown:msg" }).ok).toBe(false);
    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "diagnostics:ping",
        payload: { nonce: "   " },
      }).ok
    ).toBe(false);
    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "command:execute",
        payload: { command: "workbench.action.terminal.new" },
      }).ok
    ).toBe(false);
    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "retrieval:search",
        payload: { query: "   " },
      }).ok
    ).toBe(false);
    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "navigation:open",
        payload: { relativePath: "../outside/secret.ts", startLine: 1 },
      }).ok
    ).toBe(false);
    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "navigation:open",
        payload: { relativePath: "file:///etc/passwd", startLine: 1 },
      }).ok
    ).toBe(false);
    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "navigation:open",
        payload: { relativePath: "src/index.ts", startLine: 0 },
      }).ok
    ).toBe(false);
    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "navigation:open",
        payload: { rootId: 42, relativePath: "src/index.ts", startLine: 1 },
      }).ok
    ).toBe(false);
    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "navigation:open",
        payload: { rootName: { bad: true }, relativePath: "src/index.ts", startLine: 1 },
      }).ok
    ).toBe(false);
  });
});

describe("isExtensionMessage", () => {
  it("recognizes valid extension message envelopes and rejects malformed values", () => {
    expect(
      isExtensionMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "diagnostics:pong",
        payload: { nonce: "abc", respondedAt: "2026-12-09T00:00:00.000Z" },
      })
    ).toBe(true);
    expect(
      isExtensionMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "navigation:result",
        payload: {
          ok: true,
          status: "navigated",
          relativePath: "src/index.ts",
          startLine: 1,
          endLine: 1,
          startColumn: 1,
          endColumn: 1,
          symbolName: null,
          message: "Opened src/index.ts",
        },
      })
    ).toBe(true);

    expect(isExtensionMessage({ protocolVersion: 2, type: "diagnostics:pong" })).toBe(false);
    expect(isExtensionMessage({ protocolVersion: PROTOCOL_VERSION, type: "evil:type" })).toBe(false);
    expect(isExtensionMessage(undefined)).toBe(false);
  });

  it("validates agent:investigate, agent:cancel, and agent:state envelopes", () => {
    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "agent:investigate",
        payload: { query: "Trace CheckoutButton", mode: "investigate", runtime: "adk" },
      })
    ).toEqual({
      ok: true,
      message: {
        protocolVersion: PROTOCOL_VERSION,
        type: "agent:investigate",
        payload: { query: "Trace CheckoutButton", mode: "investigate", runtime: "adk" },
      },
    });
    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "agent:investigate",
        payload: { query: "   " },
      }).ok
    ).toBe(false);
    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "agent:investigate",
        payload: { query: "abc", mode: "invalid_mode" },
      }).ok
    ).toBe(false);
    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "agent:cancel",
        payload: { runId: "inv_1" },
      })
    ).toEqual({
      ok: true,
      message: { protocolVersion: PROTOCOL_VERSION, type: "agent:cancel", payload: { runId: "inv_1" } },
    });
    expect(
      isExtensionMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "agent:state",
        payload: { runId: "inv_1", status: "running" },
      })
    ).toBe(true);
  });

  it("validates conversation:* envelopes and rejects invalid personality or modality", () => {
    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "conversation:send",
        payload: {
          query: "How does this validate inputs?",
          mode: "explain",
          sessionId: "sess-1",
          modality: "voice",
        },
      })
    ).toEqual({
      ok: true,
      message: {
        protocolVersion: PROTOCOL_VERSION,
        type: "conversation:send",
        payload: {
          query: "How does this validate inputs?",
          mode: "explain",
          sessionId: "sess-1",
          modality: "voice",
        },
      },
    });

    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "conversation:send",
        payload: { query: "   " },
      }).ok
    ).toBe(false);

    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "conversation:send",
        payload: { query: "hi", modality: "telepathy" },
      }).ok
    ).toBe(false);

    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "conversation:setPersonality",
        payload: { mode: "best_friend", humourLevel: "medium", sessionId: "sess-1" },
      })
    ).toEqual({
      ok: true,
      message: {
        protocolVersion: PROTOCOL_VERSION,
        type: "conversation:setPersonality",
        payload: { mode: "best_friend", humourLevel: "medium", sessionId: "sess-1" },
      },
    });

    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "conversation:setPersonality",
        payload: { mode: "comedian" },
      }).ok
    ).toBe(false);

    expect(
      isExtensionMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "conversation:state",
        payload: { session: { sessionId: "sess-1" }, sessions: [] },
      })
    ).toBe(true);
  });

  it("validates Phase 08 voice messages and rejects malformed payloads", () => {
    expect(
      parseWebviewMessage({ protocolVersion: PROTOCOL_VERSION, type: "voice:getState" })
    ).toEqual({
      ok: true,
      message: { protocolVersion: PROTOCOL_VERSION, type: "voice:getState" },
    });

    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "voice:startCapture",
        payload: { mode: "vad", backend: "auto", inputDeviceId: "host:0" },
      })
    ).toEqual({
      ok: true,
      message: {
        protocolVersion: PROTOCOL_VERSION,
        type: "voice:startCapture",
        payload: { mode: "vad", backend: "auto", inputDeviceId: "host:0" },
      },
    });

    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "voice:startCapture",
        payload: { backend: "cloud-streaming" },
      }).ok
    ).toBe(false);

    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "voice:pushAudioChunk",
        payload: { pcm16Base64: "AAAA", sampleRate: 16000 },
      }).ok
    ).toBe(true);

    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "voice:pushAudioChunk",
        payload: { pcm16Base64: "AAAA", sampleRate: 100 },
      }).ok
    ).toBe(false);

    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "voice:confirmTranscript",
        payload: { text: "  Explain VoiceManager  ", mode: "explain", autoSpeak: true },
      })
    ).toEqual({
      ok: true,
      message: {
        protocolVersion: PROTOCOL_VERSION,
        type: "voice:confirmTranscript",
        payload: { text: "Explain VoiceManager", mode: "explain", autoSpeak: true },
      },
    });

    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "voice:confirmTranscript",
        payload: { text: "   " },
      }).ok
    ).toBe(false);

    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "voice:speak",
        payload: { text: "Hello", utteranceId: "u-1" },
      }).ok
    ).toBe(true);

    expect(
      isExtensionMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "voice:state",
        payload: {},
      })
    ).toBe(true);
    expect(
      isExtensionMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "voice:playAudio",
        payload: {},
      })
    ).toBe(true);
    expect(
      isExtensionMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "voice:stopAudio",
        payload: { reason: "interrupt" },
      })
    ).toBe(true);

    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "voice:refreshDevices",
        payload: {
          webviewDevices: [
            { id: "spk-1", label: "Bluetooth Headphones", kind: "audiooutput", backend: "webview" },
          ],
          capabilities: {
            mediaDevicesAvailable: true,
            getUserMediaSupported: true,
            webAudioSupported: true,
            outputSelectionSupported: true,
            deviceChangeEventsSupported: true,
            micPermission: "granted",
          },
        },
      }).ok
    ).toBe(true);

    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "voice:startMicTest",
        payload: { backend: "host", inputDeviceId: "host:0" },
      }).ok
    ).toBe(true);

    expect(
      parseWebviewMessage({ protocolVersion: PROTOCOL_VERSION, type: "voice:stopMicTest" }).ok
    ).toBe(true);

    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "voice:testSpeaker",
        payload: { outputDeviceId: "spk-1" },
      }).ok
    ).toBe(true);

    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "voice:reportPlaybackStatus",
        payload: { ok: true, usedDefaultFallback: true, message: "Recovered to default." },
      }).ok
    ).toBe(true);
  });
});
