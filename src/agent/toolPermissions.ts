import * as fs from "node:fs/promises";
import path from "node:path";
import type { ScannerSettings } from "../contracts/messages.js";
import {
  createFileFilter,
  isSensitiveRelativePath,
  normalizeFsPath,
  toPosixPath,
} from "../workspace/fileFilter.js";
import type { WorkspaceRoot } from "../workspace/types.js";
import type { ToolPermissionPolicy } from "./types.js";

function isPathInsideRoot(candidatePath: string, rootPath: string): boolean {
  const normRoot = normalizeFsPath(rootPath);
  const normCandidate = normalizeFsPath(candidatePath);
  if (normRoot === normCandidate) {
    return true;
  }
  const rel = path.relative(normRoot, normCandidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export type PermittedFileResolution =
  | {
      readonly ok: true;
      readonly root: WorkspaceRoot;
      readonly relativePath: string;
      readonly absolutePath: string;
      readonly realPath: string;
      readonly sizeBytes: number;
      readonly dev: number;
      readonly ino: number;
    }
  | {
      readonly ok: false;
      readonly code:
        | "TOOL_DENIED"
        | "INVALID_PATH"
        | "SENSITIVE_FILE"
        | "EXCLUDED_FILE"
        | "OVERSIZED_FILE"
        | "UNKNOWN_ROOT"
        | "AMBIGUOUS_ROOT"
        | "SYMLINK_ESCAPE"
        | "FILE_NOT_FOUND";
      readonly reason: string;
    };

export function validateToolAllowed(
  toolName: string,
  policy: ToolPermissionPolicy
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (policy.allowedTools !== undefined && !policy.allowedTools.includes(toolName)) {
    return {
      ok: false,
      reason: `Tool "${toolName}" is not permitted by the active investigation policy.`,
    };
  }
  if (toolName === "openSourceLocation" && !policy.allowNavigation) {
    return {
      ok: false,
      reason: "Source navigation side effects require explicit allowNavigation permission.",
    };
  }
  return { ok: true };
}

export function isSafeToolRelativePath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (trimmed === "" || trimmed.length > 1024 || trimmed.includes("\0")) {
    return false;
  }
  if (
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\")
  ) {
    return false;
  }
  const normalized = toPosixPath(trimmed);
  const segments = normalized.split("/");
  return segments.every((segment) => segment !== "" && segment !== ".." && segment !== ".");
}

export function resolveRootSelection(
  roots: readonly WorkspaceRoot[],
  rootId?: string,
  rootName?: string
):
  | { readonly ok: true; readonly root: WorkspaceRoot }
  | { readonly ok: false; readonly code: "UNKNOWN_ROOT" | "AMBIGUOUS_ROOT"; readonly reason: string } {
  if (roots.length === 0) {
    return { ok: false, code: "UNKNOWN_ROOT", reason: "No workspace folders are open." };
  }
  if (rootId !== undefined && rootId.trim() !== "") {
    const byId = roots.find((root) => root.id === rootId.trim());
    if (!byId) {
      return {
        ok: false,
        code: "UNKNOWN_ROOT",
        reason: `Workspace root "${rootId}" does not match any open folder.`,
      };
    }
    return { ok: true, root: byId };
  }
  if (rootName !== undefined && rootName.trim() !== "") {
    const matches = roots.filter((root) => root.name === rootName.trim());
    if (matches.length === 0) {
      return {
        ok: false,
        code: "UNKNOWN_ROOT",
        reason: `Workspace root named "${rootName}" does not match any open folder.`,
      };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        code: "AMBIGUOUS_ROOT",
        reason: `Multiple workspace roots share the name "${rootName}". Provide rootId.`,
      };
    }
    return { ok: true, root: matches[0]! };
  }
  if (roots.length === 1) {
    return { ok: true, root: roots[0]! };
  }
  return {
    ok: false,
    code: "AMBIGUOUS_ROOT",
    reason: "Multiple workspace roots are open. Provide rootId to select the target root.",
  };
}

/**
 * Resolves a workspace-relative path safely, blocking path traversal, sensitive files,
 * excluded directories, and symlinks pointing outside the containing workspace root.
 */
export async function resolvePermittedWorkspaceFile(options: {
  readonly rawRelativePath: string;
  readonly rootId?: string;
  readonly rootName?: string;
  readonly roots: readonly WorkspaceRoot[];
  readonly scannerSettings: ScannerSettings;
}): Promise<PermittedFileResolution> {
  if (!isSafeToolRelativePath(options.rawRelativePath)) {
    return {
      ok: false,
      code: "INVALID_PATH",
      reason: `Rejected unsafe file path "${options.rawRelativePath}". Only workspace-relative paths without traversal are allowed.`,
    };
  }

  const relativePath = toPosixPath(options.rawRelativePath.trim());
  if (isSensitiveRelativePath(relativePath)) {
    return {
      ok: false,
      code: "SENSITIVE_FILE",
      reason: `Access denied: "${relativePath}" matches HIVE sensitive-file exclusions.`,
    };
  }

  const filter = createFileFilter(options.scannerSettings);
  const segments = relativePath.split("/");
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (!filter.shouldDescendDirectory(segments[i]!, segments.slice(0, i + 1).join("/"))) {
      return {
        ok: false,
        code: "EXCLUDED_FILE",
        reason: `Access denied: "${relativePath}" lies inside an excluded directory.`,
      };
    }
  }
  const preStat = filter.evaluateFilePreStat(relativePath);
  if (
    !preStat.eligible &&
    (preStat.reason === "sensitive-file" ||
      preStat.reason === "excluded-pattern" ||
      preStat.reason === "binary-file")
  ) {
    return {
      ok: false,
      code: preStat.reason === "sensitive-file" ? "SENSITIVE_FILE" : "EXCLUDED_FILE",
      reason: `Access denied: "${relativePath}" is ${preStat.reason} under scanner policy.`,
    };
  }

  let candidateRoots: readonly WorkspaceRoot[];
  if (options.rootId !== undefined || options.rootName !== undefined) {
    const resolved = resolveRootSelection(options.roots, options.rootId, options.rootName);
    if (!resolved.ok) {
      return resolved;
    }
    candidateRoots = [resolved.root];
  } else {
    candidateRoots = options.roots;
  }

  if (candidateRoots.length === 0) {
    return {
      ok: false,
      code: "UNKNOWN_ROOT",
      reason: "No open workspace roots are available.",
    };
  }

  const found: Array<{
    root: WorkspaceRoot;
    absolutePath: string;
    realPath: string;
    sizeBytes: number;
    dev: number;
    ino: number;
  }> = [];
  const maxBytes = options.scannerSettings.maxFileSizeKb * 1024;
  for (const root of candidateRoots) {
    const targetPath = path.resolve(root.rootPath, ...relativePath.split("/"));
    if (!isPathInsideRoot(targetPath, root.rootPath)) {
      return {
        ok: false,
        code: "INVALID_PATH",
        reason: `Resolved path "${relativePath}" escapes workspace root "${root.name}".`,
      };
    }

    try {
      const [realRoot, realTarget, stat] = await Promise.all([
        fs.realpath(root.rootPath),
        fs.realpath(targetPath),
        fs.stat(targetPath),
      ]);
      if (!isPathInsideRoot(normalizeFsPath(realTarget), normalizeFsPath(realRoot))) {
        return {
          ok: false,
          code: "SYMLINK_ESCAPE",
          reason: `Access denied: "${relativePath}" resolves outside workspace root "${root.name}" via symlink.`,
        };
      }
      const canonicalRel = toPosixPath(path.relative(normalizeFsPath(realRoot), normalizeFsPath(realTarget)));
      if (!isSafeToolRelativePath(canonicalRel) || isSensitiveRelativePath(canonicalRel)) {
        return {
          ok: false,
          code: "SENSITIVE_FILE",
          reason: `Access denied: "${relativePath}" resolves to a restricted or sensitive target.`,
        };
      }
      const canonicalSegments = canonicalRel.split("/");
      for (let i = 0; i < canonicalSegments.length - 1; i += 1) {
        if (
          !filter.shouldDescendDirectory(
            canonicalSegments[i]!,
            canonicalSegments.slice(0, i + 1).join("/")
          )
        ) {
          return {
            ok: false,
            code: "EXCLUDED_FILE",
            reason: `Access denied: "${relativePath}" resolves inside an excluded directory.`,
          };
        }
      }
      if (filter.evaluateFileSize(stat.size) !== null || stat.size > maxBytes) {
        return {
          ok: false,
          code: "OVERSIZED_FILE",
          reason: `Access denied: "${relativePath}" (${stat.size} bytes) exceeds maxFileSizeKb (${options.scannerSettings.maxFileSizeKb} KB).`,
        };
      }
      if (stat.isFile()) {
        found.push({
          root,
          absolutePath: targetPath,
          realPath: realTarget,
          sizeBytes: stat.size,
          dev: Number(stat.dev),
          ino: Number(stat.ino),
        });
      }
    } catch {
      // File missing in this candidate root; continue checking other roots if unscoped.
    }
  }

  if (found.length === 0) {
    return {
      ok: false,
      code: "FILE_NOT_FOUND",
      reason: `File "${relativePath}" was not found in the workspace.`,
    };
  }
  if (found.length > 1) {
    return {
      ok: false,
      code: "AMBIGUOUS_ROOT",
      reason: `Multiple workspace roots contain "${relativePath}". Specify rootId.`,
    };
  }

  return {
    ok: true,
    root: found[0]!.root,
    relativePath,
    absolutePath: found[0]!.absolutePath,
    realPath: found[0]!.realPath,
    sizeBytes: found[0]!.sizeBytes,
    dev: found[0]!.dev,
    ino: found[0]!.ino,
  };
}
