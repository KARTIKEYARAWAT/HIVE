import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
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
import {
  compareStringsDeterministic,
  expandNaturalLanguageConceptHints,
  splitIdentifierParts,
  stemQueryToken,
} from "./queryNormalizer.js";
import type { CancellationTokenLike, NormalizedQuery, RetrievalCandidate } from "./types.js";

const DEFAULT_RG_TIMEOUT_MS = 3000;
const DEFAULT_RG_CONCURRENCY = 3;
const DEFAULT_MAX_STDOUT_BYTES = 512_000;
const MAX_STDERR_BYTES = 16_384;
const MAX_RG_RAW_LINES_PER_ROOT = 2000;
const MAX_RG_LINES_PER_FILE = 3;
const MAX_RG_HITS_PER_ROOT = 80;

export type RipgrepBinarySource =
  | "explicit"
  | "bundled_platform"
  | "bundled_default"
  | "node_modules"
  | "missing";

export interface RipgrepBinaryResolution {
  readonly found: boolean;
  readonly binaryPath: string | null;
  readonly source: RipgrepBinarySource;
  readonly checkedPaths: readonly string[];
  readonly diagnostic: string | null;
}

function defaultMatchesCurrentPlatform(binDir: string): boolean {
  const targetMarker = path.join(binDir, ".target");
  if (!existsSync(targetMarker)) {
    return true;
  }
  try {
    const recorded = readFileSync(targetMarker, "utf8").trim();
    return recorded === `${process.platform}-${process.arch}` || recorded === "";
  } catch {
    return true;
  }
}

export function resolveRipgrepBinaryWithDiagnostics(
  baseDistDir?: string,
  explicitPath?: string
): RipgrepBinaryResolution {
  if (explicitPath !== undefined && explicitPath.trim() !== "") {
    const trimmed = explicitPath.trim();
    const isFilePath = trimmed.includes("/") || trimmed.includes("\\") || path.isAbsolute(trimmed);
    if (!isFilePath || existsSync(trimmed)) {
      return {
        found: true,
        binaryPath: trimmed,
        source: "explicit",
        checkedPaths: [trimmed],
        diagnostic: null,
      };
    }
    return {
      found: false,
      binaryPath: null,
      source: "missing",
      checkedPaths: [trimmed],
      diagnostic: `Configured Ripgrep binary does not exist at "${trimmed}".`,
    };
  }

  const platformKey = `${process.platform}-${process.arch}`;
  const binaryName = process.platform === "win32" ? "rg.exe" : "rg";
  const platformPkg = `ripgrep-${platformKey}`;
  const checkedPaths: string[] = [];

  const checkCandidates: { readonly path: string; readonly source: RipgrepBinarySource; readonly verifyMarker?: string }[] =
    baseDistDir !== undefined
      ? [
          {
            path: path.join(baseDistDir, "bin", platformKey, binaryName),
            source: "bundled_platform" as const,
          },
          {
            path: path.join(baseDistDir, "bin", binaryName),
            source: "bundled_default" as const,
            verifyMarker: path.join(baseDistDir, "bin"),
          },
        ]
      : [
          {
            path: path.resolve("dist", "bin", platformKey, binaryName),
            source: "bundled_platform" as const,
          },
          {
            path: path.resolve("dist", "bin", binaryName),
            source: "bundled_default" as const,
            verifyMarker: path.resolve("dist", "bin"),
          },
          {
            path: path.resolve("node_modules", "@vscode", platformPkg, "bin", binaryName),
            source: "node_modules" as const,
          },
        ];

  for (const candidate of checkCandidates) {
    checkedPaths.push(candidate.path);
    if (
      candidate.verifyMarker !== undefined &&
      !defaultMatchesCurrentPlatform(candidate.verifyMarker)
    ) {
      continue;
    }
    if (existsSync(candidate.path)) {
      return {
        found: true,
        binaryPath: candidate.path,
        source: candidate.source,
        checkedPaths,
        diagnostic: null,
      };
    }
  }

  return {
    found: false,
    binaryPath: null,
    source: "missing",
    checkedPaths,
    diagnostic: `No bundled Ripgrep binary found for "${platformKey}" (${binaryName}). Checked: ${checkedPaths.join(", ")}.`,
  };
}

export function resolveRipgrepBinary(baseDistDir?: string): string {
  const res = resolveRipgrepBinaryWithDiagnostics(baseDistDir);
  return res.binaryPath ?? (process.platform === "win32" ? "rg.exe" : "rg");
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
  readonly matchTerms: readonly string[];
} | null {
  if (query.quotedPhrases.length > 0 && query.quotedPhrases[0] !== undefined) {
    return {
      pattern: query.quotedPhrases[0],
      fixedStrings: true,
      matchTerms: [query.quotedPhrases[0].toLowerCase()],
    };
  }

  const expanded: string[] = [];
  const allowStemming = query.intent === "hybrid" || query.intent === "text";
  const seenLower = new Set<string>();
  const addTerm = (term: string): void => {
    const trimmed = term.trim();
    const lower = trimmed.toLowerCase();
    if (trimmed.length < 2 || GENERIC_SYNTAX_WORDS.has(lower) || seenLower.has(lower)) {
      return;
    }
    seenLower.add(lower);
    expanded.push(trimmed);
  };

  for (const raw of query.identifierTokens) {
    addTerm(raw);
  }
  for (const raw of query.tokens) {
    addTerm(raw);
    if (allowStemming) {
      const stem = stemQueryToken(raw);
      if (stem.length >= 4 && stem !== raw.toLowerCase()) {
        addTerm(stem);
      }
    }
  }
  if (allowStemming && query.tokens.length >= 3) {
    for (const hint of expandNaturalLanguageConceptHints(query.tokens)) {
      addTerm(hint);
    }
  }

  const fallback =
    expanded.length > 0
      ? expanded
      : [...query.identifierTokens, ...query.tokens].map((t) => t.trim()).filter((t) => t.length >= 2);
  // Sort deterministically by term length descending for multi-term NL/text queries so rare
  // descriptive words aren't dropped behind short filler terms if > 18 terms exist.
  const orderedTerms = allowStemming
    ? [...fallback].sort((a, b) =>
        b.length !== a.length ? b.length - a.length : compareStringsDeterministic(a, b)
      )
    : fallback;
  const uniqueTerms = Array.from(new Set(orderedTerms)).slice(0, 18);
  if (uniqueTerms.length === 0) {
    return null;
  }

  const matchTerms = Array.from(
    new Set([...uniqueTerms.map((t) => t.toLowerCase()), ...query.tokens.map((t) => t.toLowerCase())])
  ).sort(compareStringsDeterministic);

  if (uniqueTerms.length === 1 && uniqueTerms[0] !== undefined) {
    return { pattern: uniqueTerms[0], fixedStrings: true, matchTerms };
  }

  return {
    pattern: uniqueTerms.map(escapeRegex).join("|"),
    fixedStrings: false,
    matchTerms,
  };
}

interface RgMatchJson {
  readonly type: string;
  readonly data?: {
    readonly path?: { readonly text?: string };
    readonly lines?: { readonly text?: string };
    readonly line_number?: number;
    readonly submatches?: readonly {
      readonly match?: { readonly text?: string };
      readonly start?: number;
      readonly end?: number;
    }[];
  };
}

export interface RipgrepSearchOptions {
  readonly roots: readonly WorkspaceRoot[];
  readonly query: NormalizedQuery;
  readonly scannerSettings: ScannerSettings;
  readonly logger: Logger;
  readonly rgBinaryPath?: string;
  readonly baseDistDir?: string;
  readonly timeoutMs?: number;
  readonly maxConcurrency?: number;
  readonly maxOutputBytes?: number;
  readonly signal?: AbortSignal;
  readonly cancellationToken?: CancellationTokenLike;
}

export interface RipgrepSearchOutput {
  readonly candidates: readonly RetrievalCandidate[];
  readonly diagnostics: readonly string[];
  readonly binaryResolution: RipgrepBinaryResolution;
  readonly cancelled: boolean;
}

function killChildSafely(child: ChildProcess): void {
  try {
    child.stdout?.destroy();
    child.stderr?.destroy();
    if (!child.killed) {
      const sent = child.kill("SIGTERM");
      if (!sent) {
        child.kill();
      }
    }
  } catch {
    // Process may have already exited.
  }
}

/**
 * Searches workspace roots using Ripgrep with bounded concurrency, cancellation,
 * diagnostics, and strict enforcement of HIVE's file-filtering exclusions.
 */
export async function searchWithRipgrepDetailed(
  options: RipgrepSearchOptions
): Promise<RipgrepSearchOutput> {
  const { roots, query, scannerSettings, logger } = options;
  const rgLogger = logger.child("ripgrep");
  const isCancelled = (): boolean =>
    (options.signal?.aborted ?? false) || (options.cancellationToken?.isCancellationRequested ?? false);

  const resolution = resolveRipgrepBinaryWithDiagnostics(options.baseDistDir, options.rgBinaryPath);
  const patternInfo = buildRipgrepPattern(query);
  if (patternInfo === null || roots.length === 0) {
    return {
      candidates: [],
      diagnostics: [],
      binaryResolution: resolution,
      cancelled: isCancelled(),
    };
  }

  if (isCancelled()) {
    return {
      candidates: [],
      diagnostics: ["Ripgrep search cancelled before launch."],
      binaryResolution: resolution,
      cancelled: true,
    };
  }

  if (!resolution.found || resolution.binaryPath === null) {
    const diagnostic = resolution.diagnostic ?? "Ripgrep binary could not be located.";
    rgLogger.warn("Ripgrep search skipped because binary was not found", {
      diagnostic,
      checkedPaths: resolution.checkedPaths,
    });
    return {
      candidates: [],
      diagnostics: [diagnostic],
      binaryResolution: resolution,
      cancelled: false,
    };
  }

  const rgBinary = resolution.binaryPath;
  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_RG_TIMEOUT_MS);
  const maxOutputBytes = Math.max(1024, options.maxOutputBytes ?? DEFAULT_MAX_STDOUT_BYTES);
  const concurrency = Math.max(
    1,
    Math.min(roots.length, options.maxConcurrency ?? DEFAULT_RG_CONCURRENCY)
  );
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

  const parseJsonCandidates = (
    stdout: string,
    root: WorkspaceRoot,
    resolvedRoot: string,
    diagnostics: string[]
  ): RetrievalCandidate[] => {
    if (stdout.trim() === "") {
      return [];
    }

    interface ParsedFileLineHit {
      readonly absPath: string;
      readonly relPath: string;
      readonly startLine: number;
      readonly startColumn?: number;
      readonly endColumn?: number;
      readonly matchedText: string;
      readonly submatchCount: number;
      readonly lineTerms: ReadonlySet<string>;
    }

    const perFileHits = new Map<string, ParsedFileLineHit[]>();
    let parsedLines = 0;
    let malformedJsonCount = 0;

    for (const line of stdout.split(/\r?\n/)) {
      if (parsedLines >= MAX_RG_RAW_LINES_PER_ROOT) {
        break;
      }
      if (line.trim() === "") {
        continue;
      }

      let parsed: RgMatchJson;
      try {
        parsed = JSON.parse(line) as RgMatchJson;
      } catch {
        malformedJsonCount += 1;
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

      parsedLines += 1;
      const matchedText = parsed.data.lines?.text?.trim() ?? "";
      const lineLower = matchedText.toLowerCase();
      const lineParts = new Set(splitIdentifierParts(matchedText));
      const lineStems = new Set(Array.from(lineParts).map(stemQueryToken));
      const lineTerms = new Set<string>();
      const allowConceptMatch = query.intent === "hybrid" || query.intent === "text";
      const canonicalPool =
        query.tokens.length > 0 ? query.tokens : patternInfo.matchTerms;
      for (const token of canonicalPool) {
        const lowerTok = token.toLowerCase();
        const stem = stemQueryToken(lowerTok);
        const directHit =
          lineLower.includes(lowerTok) ||
          lineParts.has(lowerTok) ||
          (stem.length >= 4 && (lineLower.includes(stem) || lineStems.has(stem)));
        if (directHit) {
          lineTerms.add(lowerTok);
        } else if (
          allowConceptMatch &&
          expandNaturalLanguageConceptHints([lowerTok]).some(
            (hint) => lineLower.includes(hint) || lineParts.has(hint)
          )
        ) {
          lineTerms.add(lowerTok);
        }
      }
      if (allowConceptMatch && query.tokens.length >= 3) {
        for (const hint of expandNaturalLanguageConceptHints(query.tokens)) {
          if (lineLower.includes(hint) || lineParts.has(hint)) {
            lineTerms.add(hint);
          }
        }
      }

      const submatchCount = parsed.data.submatches?.length ?? 1;
      const firstSub = parsed.data.submatches?.[0];
      const startColumn =
        typeof firstSub?.start === "number" ? Math.max(1, firstSub.start + 1) : undefined;
      const endColumn =
        typeof firstSub?.end === "number" && startColumn !== undefined
          ? Math.max(startColumn, firstSub.end + 1)
          : undefined;
      const startLine = Math.max(1, lineNum);
      const bucketKey = process.platform === "win32" ? absPath.toLowerCase() : absPath;
      const bucket = perFileHits.get(bucketKey) ?? [];
      bucket.push({
        absPath,
        relPath,
        startLine,
        ...(startColumn !== undefined ? { startColumn } : {}),
        ...(endColumn !== undefined ? { endColumn } : {}),
        matchedText,
        submatchCount,
        lineTerms,
      });
      perFileHits.set(bucketKey, bucket);
    }

    if (malformedJsonCount > 0) {
      diagnostics.push(
        `Ignored ${malformedJsonCount} malformed or incomplete Ripgrep JSON output line(s) for root "${root.name}".`
      );
    }

    const candidates: RetrievalCandidate[] = [];
    const sortedFileBuckets = Array.from(perFileHits.values()).sort((a, b) =>
      compareStringsDeterministic(a[0]?.relPath ?? "", b[0]?.relPath ?? "")
    );

    for (const fileHits of sortedFileBuckets) {
      fileHits.sort((a, b) => a.startLine - b.startLine);
      const fileMatchedSet = new Set<string>();
      for (const hit of fileHits) {
        for (const t of hit.lineTerms) {
          fileMatchedSet.add(t);
        }
      }
      const bodyMatchedTerms = Array.from(fileMatchedSet).sort(compareStringsDeterministic);

      // Greedily pick up to MAX_RG_LINES_PER_FILE lines maximizing newly covered distinct query terms
      const selected: ParsedFileLineHit[] = [];
      const coveredTerms = new Set<string>();
      const remaining = [...fileHits];
      while (selected.length < MAX_RG_LINES_PER_FILE && remaining.length > 0) {
        remaining.sort((a, b) => {
          let aNew = 0;
          for (const t of a.lineTerms) {
            if (!coveredTerms.has(t)) aNew += 1;
          }
          let bNew = 0;
          for (const t of b.lineTerms) {
            if (!coveredTerms.has(t)) bNew += 1;
          }
          if (bNew !== aNew) return bNew - aNew;
          if (b.lineTerms.size !== a.lineTerms.size) return b.lineTerms.size - a.lineTerms.size;
          if (b.submatchCount !== a.submatchCount) return b.submatchCount - a.submatchCount;
          return a.startLine - b.startLine;
        });
        const best = remaining.shift();
        if (best === undefined) break;
        selected.push(best);
        for (const t of best.lineTerms) {
          coveredTerms.add(t);
        }
      }

      for (const hit of selected) {
        const lineTermCount = Math.max(1, hit.lineTerms.size);
        const fileTermCount = Math.max(lineTermCount, bodyMatchedTerms.length);
        const score = Math.min(
          0.88,
          0.42 +
            Math.min(0.18, lineTermCount * 0.06 + Math.min(2, hit.submatchCount) * 0.02) +
            Math.min(0.28, fileTermCount * 0.045)
        );
        candidates.push({
          id: `rg::${hit.absPath}::${hit.startLine}`,
          filePath: hit.absPath,
          relativePath: hit.relPath,
          rootId: root.id,
          rootName: root.name,
          startLine: hit.startLine,
          endLine: hit.startLine,
          ...(hit.startColumn !== undefined ? { startColumn: hit.startColumn } : {}),
          ...(hit.endColumn !== undefined ? { endColumn: hit.endColumn } : {}),
          symbolId: null,
          symbolName: null,
          symbolKind: null,
          signature: hit.matchedText.slice(0, 140) || null,
          method: "ripgrep",
          matchedMethods: ["ripgrep"],
          score,
          rankingReasons: [
            `Ripgrep text match (${hit.submatchCount} ${hit.submatchCount === 1 ? "hit" : "hits"} on line ${hit.startLine}; ${fileTermCount} file term${fileTermCount === 1 ? "" : "s"})`,
          ],
          ...(bodyMatchedTerms.length > 0 ? { bodyMatchedTerms } : {}),
        });
      }
    }

    candidates.sort((a, b) => {
      const scoreDiff = b.score - a.score;
      if (Math.abs(scoreDiff) > 1e-6) {
        return scoreDiff;
      }
      const pathCmp = compareStringsDeterministic(a.relativePath, b.relativePath);
      return pathCmp !== 0 ? pathCmp : a.startLine - b.startLine;
    });

    return candidates.slice(0, MAX_RG_HITS_PER_ROOT);
  };

  const searchRoot = async (
    root: WorkspaceRoot
  ): Promise<{ readonly candidates: RetrievalCandidate[]; readonly diagnostics: string[] }> => {
    const diagnostics: string[] = [];
    if (isCancelled()) {
      return { candidates: [], diagnostics };
    }

    const resolvedRoot = normalizeFsPath(root.rootPath);
    if (!existsSync(resolvedRoot)) {
      diagnostics.push(`Workspace root "${root.name}" does not exist at "${resolvedRoot}".`);
      return { candidates: [], diagnostics };
    }

    const args = [
      "--json",
      "--line-number",
      "--column",
      "--ignore-case",
      "--no-heading",
      "--sort=path",
      "--max-count",
      "15",
      "--max-filesize",
      `${Math.max(1, scannerSettings.maxFileSizeKb)}K`,
      ...(patternInfo.fixedStrings ? ["--fixed-strings"] : []),
      ...baseGlobs,
      "--",
      patternInfo.pattern,
      resolvedRoot,
    ];

    const runResult = await new Promise<{
      readonly stdout: string;
      readonly stderr: string;
      readonly code: number | null;
      readonly timedOut: boolean;
      readonly cancelled: boolean;
      readonly outputCapped: boolean;
      readonly spawnError: string | null;
    }>((resolve) => {
      let settled = false;
      let out = "";
      let errOut = "";
      let timedOut = false;
      let cancelled = false;
      let outputCapped = false;

      let child: ChildProcess;
      try {
        child = spawn(rgBinary, args, {
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        rgLogger.warn("Failed to spawn Ripgrep process", { message, root: root.name });
        resolve({
          stdout: "",
          stderr: "",
          code: null,
          timedOut: false,
          cancelled: false,
          outputCapped: false,
          spawnError: message,
        });
        return;
      }

      let abortCleanup: (() => void) | undefined;
      let tokenDisposable: { dispose(): void } | undefined;

      const finish = (code: number | null, spawnError: string | null = null): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        abortCleanup?.();
        if (tokenDisposable !== undefined) {
          tokenDisposable.dispose();
        }
        resolve({
          stdout: out,
          stderr: errOut.trim(),
          code,
          timedOut,
          cancelled,
          outputCapped,
          spawnError,
        });
      };

      const cancelExecution = (): void => {
        if (settled || cancelled) {
          return;
        }
        cancelled = true;
        killChildSafely(child);
        finish(null);
      };

      if (options.signal !== undefined) {
        const onAbort = () => cancelExecution();
        options.signal.addEventListener("abort", onAbort, { once: true });
        abortCleanup = () => options.signal?.removeEventListener("abort", onAbort);
      }

      if (options.cancellationToken?.onCancellationRequested !== undefined) {
        const sub = options.cancellationToken.onCancellationRequested(() => cancelExecution());
        if (sub !== undefined) {
          tokenDisposable = sub;
        }
      }

      if (isCancelled()) {
        cancelExecution();
        return;
      }

      const timer = setTimeout(() => {
        if (!settled) {
          timedOut = true;
          killChildSafely(child);
          finish(null);
        }
      }, timeoutMs);

      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        if (outputCapped || settled) {
          return;
        }
        const remaining = maxOutputBytes - out.length;
        if (chunk.length >= remaining) {
          out += chunk.slice(0, Math.max(0, remaining));
          outputCapped = true;
          killChildSafely(child);
        } else {
          out += chunk;
        }
      });

      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        if (errOut.length < MAX_STDERR_BYTES) {
          errOut += chunk.slice(0, MAX_STDERR_BYTES - errOut.length);
        }
      });

      child.on("error", (error) => {
        rgLogger.warn("Ripgrep process error", { message: error.message, root: root.name });
        finish(null, error.message);
      });

      child.on("close", (code) => {
        finish(code);
      });
    });

    if (runResult.spawnError !== null) {
      diagnostics.push(`Ripgrep failed to run for root "${root.name}": ${runResult.spawnError}`);
      return { candidates: [], diagnostics };
    }

    if (runResult.cancelled) {
      diagnostics.push(`Ripgrep search cancelled for root "${root.name}".`);
    } else if (runResult.timedOut) {
      const msg = `Ripgrep timed out after ${timeoutMs}ms for root "${root.name}".`;
      rgLogger.warn(msg);
      diagnostics.push(msg);
    } else if (runResult.outputCapped) {
      const msg = `Ripgrep stdout exceeded ${maxOutputBytes} byte limit for root "${root.name}"; partial matches returned.`;
      rgLogger.warn(msg);
      diagnostics.push(msg);
    } else if (runResult.code !== null && runResult.code !== 0 && runResult.code !== 1) {
      const detail = runResult.stderr !== "" ? `: ${runResult.stderr}` : "";
      const msg = `Ripgrep exited with status ${runResult.code} for root "${root.name}"${detail}`;
      rgLogger.warn(msg);
      diagnostics.push(msg);
    }

    // If truncated by byte limit or timeout, discard potentially incomplete trailing JSON line safely.
    const safeStdout =
      runResult.outputCapped || runResult.timedOut
        ? runResult.stdout.slice(0, Math.max(0, runResult.stdout.lastIndexOf("\n") + 1))
        : runResult.stdout;

    const candidates = parseJsonCandidates(safeStdout, root, resolvedRoot, diagnostics);
    return { candidates, diagnostics };
  };

  const perRootResults: { readonly candidates: RetrievalCandidate[]; readonly diagnostics: string[] }[] =
    new Array(roots.length);
  let nextIndex = 0;

  const workers = Array.from({ length: concurrency }, async () => {
    while (!isCancelled()) {
      const current = nextIndex;
      nextIndex += 1;
      const root = roots[current];
      if (root === undefined) {
        return;
      }
      perRootResults[current] = await searchRoot(root);
    }
  });

  await Promise.all(workers);

  const candidates: RetrievalCandidate[] = [];
  const diagnostics: string[] = [];
  for (const res of perRootResults) {
    if (res === undefined) {
      continue;
    }
    candidates.push(...res.candidates);
    diagnostics.push(...res.diagnostics);
  }

  return {
    candidates,
    diagnostics,
    binaryResolution: resolution,
    cancelled: isCancelled(),
  };
}

/**
 * Searches workspace roots using Ripgrep while strictly enforcing HIVE's
 * directory, binary, oversized, and sensitive-file exclusions.
 */
export async function searchWithRipgrep(
  options: RipgrepSearchOptions
): Promise<readonly RetrievalCandidate[]> {
  const result = await searchWithRipgrepDetailed(options);
  return result.candidates;
}
