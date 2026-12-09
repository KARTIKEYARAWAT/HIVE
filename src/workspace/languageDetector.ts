import path from "node:path";
import type { SupportedLanguage } from "../contracts/messages.js";

const EXTENSION_TO_LANGUAGE: Readonly<Record<string, SupportedLanguage>> = {
  ".java": "java",
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".jsx": "jsx",
  ".tsx": "tsx",
  ".py": "python",
  ".pyi": "python",
};

export const SUPPORTED_LANGUAGES: readonly SupportedLanguage[] = [
  "typescript",
  "tsx",
  "javascript",
  "jsx",
  "python",
  "java",
];

/**
 * Detects supported source language from a file name or path.
 * Returns null for unsupported extensions.
 */
export function detectLanguage(filePath: string): SupportedLanguage | null {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === "") {
    return null;
  }
  return EXTENSION_TO_LANGUAGE[ext] ?? null;
}
