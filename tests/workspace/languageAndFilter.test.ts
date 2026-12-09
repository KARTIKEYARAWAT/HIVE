import { describe, expect, it } from "vitest";
import { DEFAULT_SCANNER_SETTINGS } from "../../src/config/settings.js";
import {
  containsBinaryBytes,
  createFileFilter,
  isSensitiveRelativePath,
} from "../../src/workspace/fileFilter.js";
import { detectLanguage } from "../../src/workspace/languageDetector.js";

describe("detectLanguage", () => {
  it("detects Java, JavaScript, TypeScript, JSX, TSX, and Python extensions", () => {
    expect(detectLanguage("Main.java")).toBe("java");
    expect(detectLanguage("app.js")).toBe("javascript");
    expect(detectLanguage("util.mjs")).toBe("javascript");
    expect(detectLanguage("config.cjs")).toBe("javascript");
    expect(detectLanguage("index.ts")).toBe("typescript");
    expect(detectLanguage("types.mts")).toBe("typescript");
    expect(detectLanguage("Widget.jsx")).toBe("jsx");
    expect(detectLanguage("App.tsx")).toBe("tsx");
    expect(detectLanguage("worker.py")).toBe("python");
    expect(detectLanguage("stubs.pyi")).toBe("python");
  });

  it("returns null for unsupported extensions", () => {
    expect(detectLanguage("README.md")).toBeNull();
    expect(detectLanguage("styles.css")).toBeNull();
    expect(detectLanguage("Makefile")).toBeNull();
  });
});

describe("createFileFilter", () => {
  it("excludes generated directories and virtual environments", () => {
    const filter = createFileFilter(DEFAULT_SCANNER_SETTINGS);

    for (const dir of [
      "node_modules",
      "dist",
      "build",
      "target",
      ".git",
      "vendor",
      "coverage",
      ".venv",
      "venv",
      "env",
      "__pycache__",
    ]) {
      expect(filter.shouldDescendDirectory(dir, dir)).toBe(false);
    }

    expect(filter.shouldDescendDirectory("src", "src")).toBe(true);
  });

  it("identifies sensitive filenames and paths", () => {
    expect(isSensitiveRelativePath(".env")).toBe(true);
    expect(isSensitiveRelativePath("config/.env.production")).toBe(true);
    expect(isSensitiveRelativePath("certs/server.pem")).toBe(true);
    expect(isSensitiveRelativePath("keys/private.key")).toBe(true);
    expect(isSensitiveRelativePath("auth/credentials.json")).toBe(true);
    expect(isSensitiveRelativePath("secrets/tokens.ts")).toBe(true);
    expect(isSensitiveRelativePath(".ssh/id_rsa")).toBe(true);
    expect(isSensitiveRelativePath("src/index.ts")).toBe(false);
  });

  it("applies includePatterns, excludePatterns, binary checks, and size limits", () => {
    const filter = createFileFilter({
      ...DEFAULT_SCANNER_SETTINGS,
      includePatterns: ["src/**/*.ts", "src/**/*.py"],
      excludePatterns: ["**/*.generated.ts", "scratch"],
      maxFileSizeKb: 10,
    });

    expect(filter.shouldDescendDirectory("scratch", "src/scratch")).toBe(false);
    expect(filter.evaluateFilePreStat("src/core/app.ts")).toEqual({
      eligible: true,
      language: "typescript",
    });
    expect(filter.evaluateFilePreStat("src/core/api.generated.ts")).toEqual({
      eligible: false,
      reason: "excluded-pattern",
    });
    expect(filter.evaluateFilePreStat("tests/app.test.ts")).toEqual({
      eligible: false,
      reason: "not-included",
    });
    expect(filter.evaluateFilePreStat("assets/logo.png")).toEqual({
      eligible: false,
      reason: "binary-file",
    });
    expect(filter.evaluateFilePreStat(".env.local")).toEqual({
      eligible: false,
      reason: "sensitive-file",
    });
    expect(filter.evaluateFileSize(10 * 1024 + 1)).toBe("oversized-file");
    expect(filter.evaluateFileSize(10 * 1024)).toBeNull();
    expect(containsBinaryBytes(new Uint8Array([65, 66, 0, 67]))).toBe(true);
    expect(containsBinaryBytes(new Uint8Array([65, 66, 67]))).toBe(false);
  });
});
