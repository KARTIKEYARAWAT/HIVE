import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, normalizeSettings } from "../../src/config/settings.js";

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

  it("preserves valid settings overrides and clamps scanner bounds", () => {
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
    });
  });
});
