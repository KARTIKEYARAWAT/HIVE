import path from "node:path";
import type { ScannerSettings, SupportedLanguage } from "../contracts/messages.js";
import { detectLanguage } from "./languageDetector.js";
import type { ExclusionReason } from "./types.js";

export const DEFAULT_EXCLUDED_DIRECTORIES: ReadonlySet<string> = new Set([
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
  "virtualenv",
  ".virtualenv",
  "__pycache__",
  ".tox",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".next",
  ".nuxt",
  "out",
]);

const BINARY_EXTENSIONS: ReadonlySet<string> = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".ico",
  ".svgz",
  ".pdf",
  ".zip",
  ".tar",
  ".gz",
  ".tgz",
  ".bz2",
  ".xz",
  ".7z",
  ".rar",
  ".exe",
  ".dll",
  ".so",
  ".dylib",
  ".node",
  ".wasm",
  ".class",
  ".jar",
  ".war",
  ".ear",
  ".pyc",
  ".pyo",
  ".pyd",
  ".sqlite",
  ".sqlite3",
  ".db",
  ".woff",
  ".woff2",
  ".ttf",
  ".otf",
  ".eot",
  ".mp3",
  ".mp4",
  ".wav",
  ".avi",
  ".mov",
  ".mkv",
  ".bin",
  ".dat",
  ".iso",
  ".dmg",
]);

const SENSITIVE_DIRECTORY_SEGMENTS: ReadonlySet<string> = new Set([
  ".aws",
  ".ssh",
  ".gnupg",
  "secrets",
]);

const SENSITIVE_EXACT_FILENAMES: ReadonlySet<string> = new Set([
  ".env",
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".htpasswd",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
]);

const SENSITIVE_EXTENSIONS: ReadonlySet<string> = new Set([
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".jks",
  ".keystore",
  ".token",
]);

export function toPosixPath(inputPath: string): string {
  return inputPath.replace(/\\/g, "/");
}

/**
 * Resolves a filesystem path and normalizes Windows drive letters to uppercase
 * so paths from VS Code URIs and Node fs APIs share identical keys.
 */
export function normalizeFsPath(inputPath: string): string {
  const resolved = path.resolve(inputPath);
  if (process.platform === "win32" && /^[a-z]:/.test(resolved)) {
    return `${resolved[0]?.toUpperCase() ?? ""}${resolved.slice(1)}`;
  }
  return resolved;
}

export function isPathEqual(a: string, b: string): boolean {
  const na = normalizeFsPath(a);
  const nb = normalizeFsPath(b);
  return process.platform === "win32" ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function escapeRegexChar(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Converts a simplified glob pattern into a RegExp matching POSIX relative paths.
 */
export function compileGlob(pattern: string): RegExp {
  const normalized = toPosixPath(pattern.trim()).replace(/^\/+/, "");
  const effectivePattern =
    !normalized.includes("/") && !normalized.startsWith("**")
      ? `**/${normalized}`
      : normalized;

  let regex = "^";
  for (let i = 0; i < effectivePattern.length; i += 1) {
    const ch = effectivePattern[i];
    if (ch === undefined) {
      continue;
    }

    if (ch === "*") {
      const next = effectivePattern[i + 1];
      if (next === "*") {
        const afterNext = effectivePattern[i + 2];
        if (afterNext === "/") {
          regex += "(?:.*/)?";
          i += 2;
        } else {
          regex += ".*";
          i += 1;
        }
      } else {
        regex += "[^/]*";
      }
      continue;
    }

    if (ch === "?") {
      regex += "[^/]";
      continue;
    }

    regex += escapeRegexChar(ch);
  }
  regex += "$";
  return new RegExp(regex, "i");
}

export interface CompiledFileFilter {
  shouldDescendDirectory(dirName: string, relativeDirPath: string): boolean;
  isSensitiveDirectory(dirName: string): boolean;
  isSensitivePath(relativePath: string): boolean;
  evaluateFilePreStat(relativePath: string): PreStatDecision;
  evaluateFileSize(sizeBytes: number): ExclusionReason | null;
}

export type PreStatDecision =
  | { readonly eligible: true; readonly language: SupportedLanguage }
  | { readonly eligible: false; readonly reason: ExclusionReason };

export function isSensitiveRelativePath(relativePath: string): boolean {
  const normalized = toPosixPath(relativePath);
  const segments = normalized.split("/").filter((s) => s.length > 0);
  if (segments.length === 0) {
    return false;
  }

  for (let i = 0; i < segments.length - 1; i += 1) {
    const segment = segments[i]?.toLowerCase() ?? "";
    if (SENSITIVE_DIRECTORY_SEGMENTS.has(segment)) {
      return true;
    }
  }

  const fileName = (segments[segments.length - 1] ?? "").toLowerCase();
  if (SENSITIVE_EXACT_FILENAMES.has(fileName)) {
    return true;
  }
  if (fileName.startsWith(".env.")) {
    return true;
  }
  if (
    fileName.startsWith("id_rsa.") ||
    fileName.startsWith("id_ed25519.") ||
    fileName.startsWith("id_ecdsa.") ||
    fileName.startsWith("id_dsa.")
  ) {
    return true;
  }
  if (fileName.includes("credential") || fileName.includes("secret")) {
    return true;
  }

  const ext = path.extname(fileName).toLowerCase();
  if (SENSITIVE_EXTENSIONS.has(ext)) {
    return true;
  }

  if (normalized.toLowerCase().endsWith(".kube/config")) {
    return true;
  }

  return false;
}

export function isBinaryExtension(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return ext !== "" && BINARY_EXTENSIONS.has(ext);
}

export function containsBinaryBytes(buffer: Uint8Array): boolean {
  for (let i = 0; i < buffer.length; i += 1) {
    if (buffer[i] === 0) {
      return true;
    }
  }
  return false;
}

export function createFileFilter(settings: ScannerSettings): CompiledFileFilter {
  const includeMatchers = settings.includePatterns.map(compileGlob);
  const excludeMatchers = settings.excludePatterns.map(compileGlob);
  const customExcludedDirNames = new Set(
    settings.excludePatterns
      .map((p) => toPosixPath(p.trim()).replace(/^\/+|\/+$/g, "").toLowerCase())
      .filter((p) => p.length > 0 && !p.includes("/") && !p.includes("*") && !p.includes("?"))
  );
  const maxBytes = settings.maxFileSizeKb * 1024;

  const matchesExcluded = (relativePath: string): boolean => {
    const posix = toPosixPath(relativePath);
    return excludeMatchers.some((re) => re.test(posix));
  };

  return {
    shouldDescendDirectory(dirName: string, relativeDirPath: string): boolean {
      const lowerName = dirName.toLowerCase();
      if (DEFAULT_EXCLUDED_DIRECTORIES.has(lowerName)) {
        return false;
      }
      if (customExcludedDirNames.has(lowerName)) {
        return false;
      }
      if (SENSITIVE_DIRECTORY_SEGMENTS.has(lowerName)) {
        return false;
      }
      const posixDir = toPosixPath(relativeDirPath);
      if (matchesExcluded(posixDir) || matchesExcluded(`${posixDir}/`)) {
        return false;
      }
      return true;
    },

    isSensitiveDirectory(dirName: string): boolean {
      return SENSITIVE_DIRECTORY_SEGMENTS.has(dirName.toLowerCase());
    },

    isSensitivePath(relativePath: string): boolean {
      return isSensitiveRelativePath(relativePath);
    },

    evaluateFilePreStat(relativePath: string): PreStatDecision {
      if (isSensitiveRelativePath(relativePath)) {
        return { eligible: false, reason: "sensitive-file" };
      }

      if (matchesExcluded(relativePath)) {
        return { eligible: false, reason: "excluded-pattern" };
      }

      if (isBinaryExtension(relativePath)) {
        return { eligible: false, reason: "binary-file" };
      }

      const language = detectLanguage(relativePath);
      if (language === null) {
        return { eligible: false, reason: "unsupported-language" };
      }

      if (includeMatchers.length > 0) {
        const posix = toPosixPath(relativePath);
        const included = includeMatchers.some((re) => re.test(posix));
        if (!included) {
          return { eligible: false, reason: "not-included" };
        }
      }

      return { eligible: true, language };
    },

    evaluateFileSize(sizeBytes: number): ExclusionReason | null {
      if (sizeBytes > maxBytes) {
        return "oversized-file";
      }
      return null;
    },
  };
}
