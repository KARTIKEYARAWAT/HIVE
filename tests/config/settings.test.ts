import { describe, expect, it } from "vitest";
import {
  DEFAULT_LLM_SETTINGS,
  DEFAULT_MEMORY_SETTINGS,
  DEFAULT_PERSONALITY_CONFIG,
  DEFAULT_SETTINGS,
  DEFAULT_VOICE_SETTINGS,
  normalizeSettings,
} from "../../src/config/settings.js";

describe("normalizeSettings", () => {
  it("returns defaults when settings are missing or invalid", () => {
    expect(normalizeSettings({})).toEqual(DEFAULT_SETTINGS);
    expect(
      normalizeSettings({
        logLevel: "verbose",
        autoRefreshOnFocus: "yes",
      })
    ).toEqual(DEFAULT_SETTINGS);
  });

  it("preserves valid settings overrides and clamps scanner and llm bounds", () => {
    expect(
      normalizeSettings({
        logLevel: "debug",
        autoRefreshOnFocus: false,
        scanner: {
          includePatterns: [" src/**/*.ts ", ""],
          excludePatterns: ["**/vendor/**"],
          maxFileSizeKb: 2048,
          concurrency: 100,
          debounceMs: 10,
        },
        llm: {
          provider: "ollama",
          endpoint: "http://127.0.0.1:11434/",
          model: " qwen2.5-coder:3b ",
          runtime: "adk",
          maxSteps: 99,
          maxToolCalls: 0,
          requestTimeoutMs: 500,
        },
        personality: {
          mode: "roast",
          humourLevel: "high",
        },
      })
    ).toEqual({
      logLevel: "debug",
      autoRefreshOnFocus: false,
      scanner: {
        includePatterns: ["src/**/*.ts"],
        excludePatterns: ["**/vendor/**"],
        maxFileSizeKb: 2048,
        concurrency: 32,
        debounceMs: 50,
      },
      llm: {
        ...DEFAULT_LLM_SETTINGS,
        endpoint: "http://127.0.0.1:11434",
        allowRemoteEndpoint: false,
        model: "qwen2.5-coder:3b",
        runtime: "adk",
        maxSteps: 12,
        maxToolCalls: 1,
        requestTimeoutMs: 2000,
      },
      personality: {
        mode: "roast",
        humourLevel: "high",
      },
      voice: DEFAULT_VOICE_SETTINGS,
      memory: DEFAULT_MEMORY_SETTINGS,
    });

    const clampedMemory = normalizeSettings({
      memory: {
        enabled: false,
        maxInvestigations: 9999,
        retentionDays: 0,
        allowExternalResearch: true,
      },
    });
    expect(clampedMemory.memory).toEqual({
      enabled: false,
      maxInvestigations: 500,
      retentionDays: 1,
      allowExternalResearch: true,
    });

    const proSettings = normalizeSettings({
      personality: { mode: "professional", humourLevel: "high" },
    });
    expect(proSettings.personality).toEqual({ mode: "professional", humourLevel: "high" });
    expect(normalizeSettings({ personality: { mode: "bad" } }).personality).toEqual(
      DEFAULT_PERSONALITY_CONFIG
    );

    const clampedVoice = normalizeSettings({
      voice: {
        enabled: false,
        sttModel: "invalid-arch",
        ttsEngine: "moonshine_kokoro",
        ttsRate: 9.5,
        vadSensitivity: 0.01,
        vadSilenceMs: 50,
        maxRecordingMs: 100,
      },
    });
    expect(clampedVoice.voice).toEqual({
      ...DEFAULT_VOICE_SETTINGS,
      enabled: false,
      sttModel: DEFAULT_VOICE_SETTINGS.sttModel,
      ttsEngine: "moonshine_kokoro",
      ttsRate: 2.0,
      vadSensitivity: 0.05,
      vadSilenceMs: 300,
      maxRecordingMs: 5000,
    });
  });

  it("blocks remote endpoints unless allowRemoteEndpoint is explicitly enabled", () => {
    const blocked = normalizeSettings({
      llm: {
        endpoint: "https://remote.example.com:11434",
      },
    });
    expect(blocked.llm?.allowRemoteEndpoint).toBe(false);
    expect(blocked.llm?.endpoint).toBe(DEFAULT_LLM_SETTINGS.endpoint);

    const allowed = normalizeSettings({
      llm: {
        endpoint: "https://ollama.homelab.local:11434/",
        allowRemoteEndpoint: true,
      },
    });
    expect(allowed.llm?.allowRemoteEndpoint).toBe(true);
    expect(allowed.llm?.endpoint).toBe("https://ollama.homelab.local:11434");
  });
});
