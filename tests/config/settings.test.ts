import { describe, expect, it } from "vitest";
import {
  DEFAULT_LLM_SETTINGS,
  DEFAULT_SETTINGS,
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
        model: "qwen2.5-coder:3b",
        runtime: "adk",
        maxSteps: 12,
        maxToolCalls: 1,
        requestTimeoutMs: 2000,
      },
    });
  });
});
