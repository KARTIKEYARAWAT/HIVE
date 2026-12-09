import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import type { ScannerSettings } from "../contracts/messages.js";
import type { Logger } from "../logging/logger.js";
import {
  DEFAULT_EXCLUDED_DIRECTORIES,
  createFileFilter,
  normalizeFsPath,
  toPosixPath,
} from "../workspace/fileFilter.js";
import type { WorkspaceRoot } from "../workspace/types.js";
import type { NormalizedQuery, RetrievalCandidate } from "./types.js";

const DEFAULT_RG_TIMEOUT_MS = 3000;
const MAX_RG_HITS_PER_ROOT = 40;

export function resolveRipgrepBinary(baseDistDir?: string): string {
  const binaryName = process.platform === "win32" ? "rg.exe" : "rg";
  const platformPkg = `ripgrep-${process.platform}-${process.arch}`;

  const candidates = [
    ...(baseDistDir !== undefined ? [path.join(baseDistDir, "bin", binaryName)] : []),
    path.resolve("dist", "bin", binaryName),
    path.resolve("node_modules", "@vscode", platformPkg, "bin", binaryName),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  return binaryName;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const GENERIC_SYNTAX_WORDS: ReadonlySet<string> = new Set([
  "class",
  "classes",
  "interface",
  "interfaces",
  "function",
  "functions",
  "method",
  "methods",
  "enum",
  "type",
  "struct",
  "constructor",
  "def",
  "import",
  "imports",
  "export",
  "exports",
  "calls",
  "called",
  "extends",
  "implements",
]);

function buildRipgrepPattern(query: NormalizedQuery): {
  readonly pattern: string;
  readonly fixedStrings: boolean;
} | null {
  if (query.quotedPhrases.length > 0 && query.quotedPhrases[0] !== undefined) {
    return { pattern: query.quotedPhrases[0], fixedStrings: true };
  }

  const allTerms = [...query.identifierTokens, ...query.tokens]
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
  const specificTerms = allTerms.filter((t) => !GENERIC_SYNTAX_WORDS.has(t.toLowerCase()));
  const chosen = specificTerms.length > 0 ? specificTerms : allTerms;
  const uniqueTerms = Array.from(new Set(chosen)).slice(0, 8);
  if (uniqueTerms.length === 0) {
    return null;
  }

  if (uniqueTerms.length === 1 && uniqueTerms[0] !== undefined) {
    return { pattern: uniqueTerms[0], fixedStrings: true };
  }

  return {
    pattern: uniqueTerms.map(escapeRegex).join("|"),
    fixedStrings: false,
  };
}

interface RgMatchJson {
  readonly type: string;
  readonly data?: {
    readonly path?: { readonly text?: string };
    readonly lines?: { readonly text?: string };
    readonly line_number?: number;
    readonly submatches?: readonly { readonly match?: { readonly text?: string } }[];
  };
}

export interface RipgrepSearchOptions {
  readonly roots: readonly WorkspaceRoot[];
  readonly query: NormalizedQuery;
  readonly scannerSettings: ScannerSettings;
  readonly logger: Logger;
  readonly rgBinaryPath?: string;
  readonly timeoutMs?: number;
}

/**
 * Searches workspace roots using Ripgrep while strictly enforcing HIVE's
 * directory, binary, oversized, and sensitive-file exclusions.
 */
export async function searchWithRipgrep(
  options: RipgrepSearchOptions
): Promise<readonly RetrievalCandidate[]> {
  const { roots, query, scannerSettings, logger } = options;
  const rgLogger = logger.child("ripgrep");
  const patternInfo = buildRipgrepPattern(query);
  if (patternInfo === null || roots.length === 0) {
    return [];
  }

  const rgBinary = options.rgBinaryPath ?? resolveRipgrepBinary();
  const timeoutMs = options.timeoutMs ?? DEFAULT_RG_TIMEOUT_MS;
  const filter = createFileFilter(scannerSettings);

  const baseGlobs: string[] = [];
  for (const dir of DEFAULT_EXCLUDED_DIRECTORIES) {
    baseGlobs.push("--glob", `!**/${dir}/**`);
  }
  for (const pat of scannerSettings.excludePatterns) {
    baseGlobs.push("--glob", `!${pat}`);
  }
  for (const sensitiveGlob of [
    "!.env",
    "!.env.*",
    "!*.pem",
    "!*.key",
    "!*.p12",
    "!*.pfx",
    "!.ssh/**",
    "!.aws/**",
    "!secrets/**",
  ]) {
    baseGlobs.push("--glob", sensitiveGlob);
  }

  const searchRoot = async (root: WorkspaceRoot): Promise<RetrievalCandidate[]> => {
    const resolvedRoot = normalizeFsPath(root.rootPath);
    if (!existsSync(resolvedRoot)) {
      return [];
    }

    const args = [
      "--json",
      "--line-number",
      "--column",
      "--ignore-case",
      "--no-heading",
      "--max-count",
      "10",
      "--max-filesize",
      `${Math.max(1, scannerSettings.maxFileSizeKb)}K`,
      ...(patternInfo.fixedStrings ? ["--fixed-strings"] : []),
      ...baseGlobs,
      "--",
      patternInfo.pattern,
      resolvedRoot,
    ];

    const stdout = await new Promise<string>((resolve) => {
      let settled = false;
      let out = "";

      let child;
      try {
        child = spawn(rgBinary, args, {
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error) {
        rgLogger.warn("Failed to spawn Ripgrep process", {
          message: error instanceof Error ? error.message : String(error),
        });
        resolve("");
        return;
      }

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          child.kill();
          resolve(out);
        }
      }, timeoutMs);

      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (out.length < 512_000) {
          out += chunk;
        }
      });

      child.on("error", (error) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          rgLogger.warn("Ripgrep process error", { message: error.message });
          resolve("");
        }
      });

      child.on("close", () => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          resolve(out);
        }
      });
    });

    if (stdout.trim() === "") {
      return [];
    }

    const candidates: RetrievalCandidate[] = [];
    for (const line of stdout.split(/\r?\n/)) {
      if (candidates.length >= MAX_RG_HITS_PER_ROOT) {
        break;
      }
      if (line.trim() === "") {
        continue;
      }

      let parsed: RgMatchJson;
      try {
        parsed = JSON.parse(line) as RgMatchJson;
      } catch {
        continue;
      }
      if (parsed.type !== "match" || parsed.data === undefined) {
        continue;
      }

      const rawPath = parsed.data.path?.text;
      const lineNum = parsed.data.line_number;
      if (typeof rawPath !== "string" || typeof lineNum !== "number") {
        continue;
      }

      const absPath = normalizeFsPath(rawPath);
      const relPath = toPosixPath(path.relative(resolvedRoot, absPath));
      if (relPath.startsWith("..")) {
        continue;
      }

      // Defense in depth: verify directory ancestors and file filters before surfacing any match.
      const relParts = relPath.split("/");
      let dirPrefix = "";
      let dirAllowed = true;
      for (let i = 0; i < relParts.length - 1; i += 1) {
        const seg = relParts[i];
        if (seg === undefined || seg === "") continue;
        dirPrefix = dirPrefix === "" ? seg : `${dirPrefix}/${seg}`;
        if (!filter.shouldDescendDirectory(seg, dirPrefix)) {
          dirAllowed = false;
          break;
        }
      }
      if (!dirAllowed) {
        continue;
      }

      const preCheck = filter.evaluateFilePreStat(relPath);
      if (!preCheck.eligible) {
        continue;
      }

      const matchedText = parsed.data.lines?.text?.trim() ?? "";
      const submatchCount = parsed.data.submatches?.length ?? 1;
      const startLine = Math.max(1, lineNum);
      const endLine = startLine;

      candidates.push({
        id: `rg::${absPath}::${startLine}`,
        filePath: absPath,
        relativePath: relPath,
        rootName: root.name,
        startLine,
        endLine,
        symbolId: null,
        symbolName: null,
        symbolKind: null,
        signature: matchedText.slice(0, 140) || null,
        method: "ripgrep",
        matchedMethods: ["ripgrep"],
        score: 0.45 + Math.min(0.25, submatchCount * 0.08),
        rankingReasons: [
          `Ripgrep text match (${submatchCount} ${submatchCount === 1 ? "hit" : "hits"} on line ${startLine})`,
        ],
      });
    }

    return candidates;
  };

  const perRootResults = await Promise.all(roots.map(searchRoot));
  return perRootResults.flat();
}
