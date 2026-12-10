import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLogger } from "../../src/logging/logger.js";
import { assembleContext } from "../../src/retrieval/contextAssembler.js";
import { classifyQueryIntent } from "../../src/retrieval/queryClassifier.js";
import { normalizeQueryText } from "../../src/retrieval/queryNormalizer.js";
import { rankAndDeduplicateCandidates } from "../../src/retrieval/rankingAndDeduplication.js";
import type { RetrievalCandidate } from "../../src/retrieval/types.js";

const tempDirs: string[] = [];

async function createTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeFile(root: string, rel: string, content: string): Promise<string> {
  const full = path.join(root, rel);
  await fs.mkdir(path.dirname(full), { recursive: true });
  await fs.writeFile(full, content, "utf8");
  return full;
}

function createSilentLogger() {
  return createLogger("test-ranking-context", { write: () => undefined }, "debug");
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) =>
      fs.rm(dir, { recursive: true, force: true })
    )
  );
});

describe("Ranking and deduplication quality", () => {
  it("preserves distinct adjacent symbols and child methods instead of merging them", () => {
    const query = normalizeQueryText("verify token", classifyQueryIntent);
    const candidates: RetrievalCandidate[] = [
      {
        id: "sym::foo",
        filePath: "/repo/src/auth.ts",
        relativePath: "src/auth.ts",
        rootName: "repo",
        startLine: 1,
        endLine: 3,
        symbolId: "sym-foo",
        symbolName: "verifyHeader",
        symbolKind: "function",
        signature: "export function verifyHeader()",
        method: "symbol_index",
        matchedMethods: ["symbol_index"],
        score: 0.9,
        rankingReasons: ["Symbol verifyHeader"],
      },
      {
        id: "sym::bar",
        filePath: "/repo/src/auth.ts",
        relativePath: "src/auth.ts",
        rootName: "repo",
        startLine: 4,
        endLine: 6,
        symbolId: "sym-bar",
        symbolName: "verifyToken",
        symbolKind: "function",
        signature: "export function verifyToken()",
        method: "symbol_index",
        matchedMethods: ["symbol_index"],
        score: 0.92,
        rankingReasons: ["Symbol verifyToken"],
      },
      {
        id: "rg::bar",
        filePath: "/repo/src/auth.ts",
        relativePath: "src/auth.ts",
        rootName: "repo",
        startLine: 4,
        endLine: 4,
        symbolId: null,
        symbolName: null,
        symbolKind: null,
        signature: "export function verifyToken()",
        method: "ripgrep",
        matchedMethods: ["ripgrep"],
        score: 0.55,
        rankingReasons: ["Ripgrep line 4"],
      },
      {
        id: "sym::class",
        filePath: "/repo/src/service.ts",
        relativePath: "src/service.ts",
        rootName: "repo",
        startLine: 1,
        endLine: 25,
        symbolId: "sym-cls",
        symbolName: "TokenVerifier",
        symbolKind: "class",
        signature: "export class TokenVerifier",
        method: "symbol_index",
        matchedMethods: ["symbol_index"],
        score: 0.85,
        rankingReasons: ["Class"],
      },
      {
        id: "sym::method",
        filePath: "/repo/src/service.ts",
        relativePath: "src/service.ts",
        rootName: "repo",
        startLine: 8,
        endLine: 12,
        symbolId: "sym-method",
        symbolName: "verifyToken",
        symbolKind: "method",
        signature: "verifyToken()",
        method: "symbol_index",
        matchedMethods: ["symbol_index"],
        score: 0.88,
        rankingReasons: ["Method"],
      },
    ];

    const res = rankAndDeduplicateCandidates(candidates, query);
    // Only rg::bar should merge into sym::bar; all 4 distinct symbols remain separate
    expect(res.deduplicatedCount).toBe(1);
    expect(res.ranked).toHaveLength(4);
    expect(res.ranked.map((c) => c.symbolId).sort()).toEqual([
      "sym-bar",
      "sym-cls",
      "sym-foo",
      "sym-method",
    ]);
    const mergedBar = res.ranked.find((c) => c.symbolId === "sym-bar");
    expect(mergedBar?.matchedMethods).toContain("ripgrep");
    expect(mergedBar?.matchedMethods).toContain("symbol_index");
  });

  it("ranks exact symbol matches above partial, test, and markdown doc hits", () => {
    const query = normalizeQueryText("AuthService", classifyQueryIntent);
    const candidates: RetrievalCandidate[] = [
      {
        id: "doc",
        filePath: "/repo/docs/AuthService.md",
        relativePath: "docs/AuthService.md",
        rootName: "repo",
        startLine: 1,
        endLine: 1,
        symbolId: null,
        symbolName: null,
        symbolKind: null,
        signature: "# AuthService guide",
        method: "ripgrep",
        matchedMethods: ["ripgrep"],
        score: 0.7,
        rankingReasons: ["Doc hit"],
      },
      {
        id: "test",
        filePath: "/repo/tests/authService.test.ts",
        relativePath: "tests/authService.test.ts",
        rootName: "repo",
        startLine: 10,
        endLine: 12,
        symbolId: "sym-test",
        symbolName: "AuthService",
        symbolKind: "class",
        signature: "class AuthService",
        method: "symbol_index",
        matchedMethods: ["symbol_index"],
        score: 0.92,
        rankingReasons: ["Test symbol"],
      },
      {
        id: "partial",
        filePath: "/repo/src/authHelper.ts",
        relativePath: "src/authHelper.ts",
        rootName: "repo",
        startLine: 1,
        endLine: 5,
        symbolId: "sym-partial",
        symbolName: "AuthServiceFactory",
        symbolKind: "class",
        signature: "export class AuthServiceFactory",
        method: "symbol_index",
        matchedMethods: ["symbol_index"],
        score: 0.6,
        rankingReasons: ["Partial"],
      },
      {
        id: "exact",
        filePath: "/repo/src/authService.ts",
        relativePath: "src/authService.ts",
        rootName: "repo",
        startLine: 1,
        endLine: 20,
        symbolId: "sym-exact",
        symbolName: "AuthService",
        symbolKind: "class",
        signature: "export class AuthService",
        method: "symbol_index",
        matchedMethods: ["symbol_index"],
        score: 0.92,
        rankingReasons: ["Exact"],
      },
    ];

    const res = rankAndDeduplicateCandidates(candidates, query);
    expect(res.ranked[0]?.relativePath).toBe("src/authService.ts");
    expect(res.ranked[1]?.relativePath).toBe("tests/authService.test.ts");
    const partialIdx = res.ranked.findIndex((c) => c.relativePath === "src/authHelper.ts");
    const docIdx = res.ranked.findIndex((c) => c.relativePath === "docs/AuthService.md");
    expect(partialIdx).toBeLessThan(docIdx);
  });

  it("matches snake_case candidates when queried via camelCase", () => {
    const query = normalizeQueryText("authHandler", classifyQueryIntent);
    const candidates: RetrievalCandidate[] = [
      {
        id: "snake",
        filePath: "/repo/py/auth_handler.py",
        relativePath: "py/auth_handler.py",
        rootName: "repo",
        startLine: 1,
        endLine: 5,
        symbolId: "sym-snake",
        symbolName: "auth_handler",
        symbolKind: "function",
        signature: "def auth_handler():",
        method: "fts5",
        matchedMethods: ["fts5"],
        score: 0.7,
        rankingReasons: ["FTS"],
      },
    ];

    const res = rankAndDeduplicateCandidates(candidates, query);
    expect(res.ranked[0]?.rankingReasons.some((r) => r.includes("Token coverage"))).toBe(true);
  });

  it("preserves confirmed caller coverage via relationshipContext, supports inflected stems, and documents score contributions", () => {
    // 1. Dependency caller whose own signature omits the callee string
    const depQuery = normalizeQueryText("what calls parseWebviewMessage", classifyQueryIntent);
    const callerCand: RetrievalCandidate = {
      id: "rel::src::caller",
      filePath: "/repo/src/core/router.ts",
      relativePath: "src/core/router.ts",
      rootName: "repo",
      startLine: 10,
      endLine: 20,
      symbolId: "sym-caller",
      symbolName: "handleRawMessage",
      symbolKind: "method",
      signature: "async handleRawMessage(raw: unknown)",
      method: "relationship",
      matchedMethods: ["relationship"],
      score: 0.9425,
      rankingReasons: ["Relationship (calls parseWebviewMessage [confirmed])"],
      relationshipContext: ["calls parseWebviewMessage (src/contracts/messages.ts) [confirmed]"],
    };

    const depRes = rankAndDeduplicateCandidates([callerCand], depQuery);
    expect(depRes.ranked[0]?.score).toBeGreaterThan(1.2);
    expect(depRes.ranked[0]?.rankingReasons.some((r) => r.includes("Intent weight x1.30"))).toBe(
      true
    );

    // 2. Inflected natural-language terms match uninflected symbols via stemQueryToken
    const nlQuery = normalizeQueryText(
      "how are search results ranked deduplicated and assembled within token budget",
      classifyQueryIntent
    );
    expect(nlQuery.tokens).toContain("search");
    expect(nlQuery.tokens).not.toContain("within");

    const nlCand: RetrievalCandidate = {
      id: "sym::rank",
      filePath: "/repo/src/retrieval/rankingAndDeduplication.ts",
      relativePath: "src/retrieval/rankingAndDeduplication.ts",
      rootName: "repo",
      startLine: 100,
      endLine: 150,
      symbolId: "sym-rank",
      symbolName: "rankAndDeduplicateCandidates",
      symbolKind: "function",
      signature: "export function rankAndDeduplicateCandidates(raw, query)",
      method: "symbol_index",
      matchedMethods: ["symbol_index"],
      score: 0.72,
      rankingReasons: ["Partial symbol match"],
    };
    const lowNoiseCand: RetrievalCandidate = {
      id: "noise::search",
      filePath: "/repo/src/core/router.ts",
      relativePath: "src/core/router.ts",
      rootName: "repo",
      startLine: 1,
      endLine: 3,
      symbolId: "sym-search",
      symbolName: "search",
      symbolKind: "method",
      signature: "search()",
      method: "symbol_index",
      matchedMethods: ["symbol_index"],
      score: 0.92,
      rankingReasons: ["Exact symbol"],
    };

    const nlRes = rankAndDeduplicateCandidates([lowNoiseCand, nlCand], nlQuery);
    const rankReasons = nlRes.ranked.find((c) => c.symbolId === "sym-rank")?.rankingReasons ?? [];
    const searchReasons =
      nlRes.ranked.find((c) => c.symbolId === "sym-search")?.rankingReasons ?? [];
    // Lowercase generic word "search" inside 7-token NL query must NOT receive +0.16 Case-exact boost
    expect(searchReasons.some((r) => r.includes("+0.16"))).toBe(false);
    expect(searchReasons.some((r) => r.includes("x0.24"))).toBe(true);
    expect(rankReasons.some((r) => r.includes("Token coverage"))).toBe(true);
  });

  it("caps multi-signal fusion bonus stacking on weak relevance and prunes tail noise after exact path hits", () => {
    // Multi-signal fusion cap (<= +0.18 total, suppressed on low-coverage weak matches)
    const nlQuery = normalizeQueryText(
      "distributed tracing telemetry collector exporter pipeline",
      classifyQueryIntent
    );
    const weakA: RetrievalCandidate = {
      id: "w1",
      filePath: "/repo/src/pipeline.ts",
      relativePath: "src/pipeline.ts",
      rootName: "repo",
      startLine: 10,
      endLine: 12,
      symbolId: "sym-w",
      symbolName: "pipeline",
      symbolKind: "function",
      signature: "function pipeline()",
      method: "symbol_index",
      matchedMethods: ["symbol_index"],
      score: 0.62,
      rankingReasons: ["Partial"],
    };
    const weakB: RetrievalCandidate = { ...weakA, id: "w2", method: "fts5", matchedMethods: ["fts5"], score: 0.55 };
    const weakC: RetrievalCandidate = { ...weakA, id: "w3", method: "ripgrep", matchedMethods: ["ripgrep"], score: 0.50 };
    const weakD: RetrievalCandidate = { ...weakA, id: "w4", method: "relationship", matchedMethods: ["relationship"], score: 0.50 };

    const capped = rankAndDeduplicateCandidates([weakA, weakB, weakC, weakD], nlQuery);
    // Coverage is 1/6 (low < 0.30) -> must stay clamped <= 0.29 despite 4 channels!
    expect(capped.ranked[0]?.score).toBeLessThanOrEqual(0.29);

    // Exact file_path match prunes unrelated low-score tail noise (< 72% of exact top file score)
    const pathQuery = normalizeQueryText("src/extension/hiveViewProvider.ts", classifyQueryIntent);
    const exactFile: RetrievalCandidate = {
      id: "p1",
      filePath: "/repo/src/extension/hiveViewProvider.ts",
      relativePath: "src/extension/hiveViewProvider.ts",
      rootName: "repo",
      startLine: 1,
      endLine: 10,
      symbolId: "s-vp",
      symbolName: "HiveViewProvider",
      symbolKind: "class",
      signature: "export class HiveViewProvider",
      method: "file_path",
      matchedMethods: ["file_path"],
      score: 0.95,
      rankingReasons: ["Exact path"],
    };
    const noisyPeer: RetrievalCandidate = {
      id: "p2",
      filePath: "/repo/src/contracts/messages.ts",
      relativePath: "src/contracts/messages.ts",
      rootName: "repo",
      startLine: 1,
      endLine: 5,
      symbolId: "s-ext",
      symbolName: "isExtensionMessage",
      symbolKind: "function",
      signature: "export function isExtensionMessage",
      method: "fts5",
      matchedMethods: ["fts5"],
      score: 0.65,
      rankingReasons: ["FTS extension"],
    };
    const pathRes = rankAndDeduplicateCandidates([exactFile, noisyPeer], pathQuery);
    expect(pathRes.ranked).toHaveLength(1);
    expect(pathRes.ranked[0]?.relativePath).toBe("src/extension/hiveViewProvider.ts");
  });
});

describe("Context assembler token limits and evidence preservation", () => {
  it("preserves matched evidence line under tight budgets, minified code, Unicode, and custom tokenizers", async () => {
    const dir = await createTempDir("hive-ctx-budget-");
    const longPaddingLines = Array.from(
      { length: 4 },
      (_, idx) => `// padding comment line ${idx + 1} with lots of filler text ${"abc ".repeat(15)}`
    );
    const targetFile = await writeFile(
      dir,
      "src/padded.ts",
      [
        ...longPaddingLines,
        'export function criticalVerifyTarget(input: string): string { return input + "日本語"; }',
        "// trailing line",
      ].join("\n")
    );

    const minifiedLine = `${"const a=1;".repeat(400)}function minifiedTargetNeedle(){return 99;}${"const b=2;".repeat(400)}`;
    const minFile = await writeFile(dir, "src/minified.js", minifiedLine);

    const logger = createSilentLogger();
    const customTokenizer = (text: string): number => Math.ceil(text.length / 2);

    // Case 1: tight budget must keep line 5 (criticalVerifyTarget), never drop it in favor of padding line 3!
    const query1 = normalizeQueryText("criticalVerifyTarget", classifyQueryIntent);
    const out1 = await assembleContext(
      [
        {
          id: "c1",
          filePath: targetFile,
          relativePath: "src/padded.ts",
          rootName: "r",
          startLine: 5,
          endLine: 5,
          symbolId: "s1",
          symbolName: "criticalVerifyTarget",
          symbolKind: "function",
          signature: "function criticalVerifyTarget",
          method: "symbol_index",
          matchedMethods: ["symbol_index"],
          score: 0.95,
          rankingReasons: ["Exact"],
        },
      ],
      query1,
      {
        maxTokens: 60,
        contextPaddingLines: 2,
        tokenEstimator: customTokenizer,
        logger,
      }
    );

    expect(out1.evidence).toHaveLength(1);
    expect(out1.totalTokens).toBeLessThanOrEqual(60);
    expect(out1.evidence[0]?.snippet).toContain("criticalVerifyTarget");
    expect(out1.evidence[0]?.startLine).toBe(5);

    // Case 2: huge minified single line centered around the matched token inside tight token budget
    const query2 = normalizeQueryText("minifiedTargetNeedle", classifyQueryIntent);
    const out2 = await assembleContext(
      [
        {
          id: "c2",
          filePath: minFile,
          relativePath: "src/minified.js",
          rootName: "r",
          startLine: 1,
          endLine: 1,
          symbolId: null,
          symbolName: null,
          symbolKind: null,
          signature: null,
          method: "ripgrep",
          matchedMethods: ["ripgrep"],
          score: 0.85,
          rankingReasons: ["Ripgrep match"],
        },
      ],
      query2,
      {
        maxTokens: 80,
        tokenEstimator: customTokenizer,
        logger,
      }
    );

    expect(out2.evidence).toHaveLength(1);
    expect(out2.totalTokens).toBeLessThanOrEqual(80);
    expect(out2.evidence[0]?.truncated).toBe(true);
    expect(out2.evidence[0]?.snippet).toContain("minifiedTargetNeedle");
  });

  it("enforces per-file snippet diversity before backfilling from the same file", async () => {
    const dir = await createTempDir("hive-ctx-diversity-");
    const bigFile = await writeFile(
      dir,
      "src/monolith.ts",
      Array.from({ length: 20 }, (_, i) => `export function mono_${i}() { return ${i}; }`).join("\n")
    );
    const secondFile = await writeFile(
      dir,
      "src/secondary.ts",
      "export function secondaryHelper() { return true; }\n"
    );

    const logger = createSilentLogger();
    const query = normalizeQueryText("mono secondaryHelper", classifyQueryIntent);
    const candidates: RetrievalCandidate[] = [
      ...[0, 4, 8, 12].map((lineIdx, idx) => ({
        id: `m${idx}`,
        filePath: bigFile,
        relativePath: "src/monolith.ts",
        rootName: "r",
        startLine: lineIdx + 1,
        endLine: lineIdx + 1,
        symbolId: `sm${idx}`,
        symbolName: `mono_${lineIdx}`,
        symbolKind: "function" as const,
        signature: `function mono_${lineIdx}()`,
        method: "symbol_index" as const,
        matchedMethods: ["symbol_index"] as const,
        score: 0.95 - idx * 0.01,
        rankingReasons: ["Monolith match"],
      })),
      {
        id: "sec",
        filePath: secondFile,
        relativePath: "src/secondary.ts",
        rootName: "r",
        startLine: 1,
        endLine: 1,
        symbolId: "ssec",
        symbolName: "secondaryHelper",
        symbolKind: "function",
        signature: "function secondaryHelper()",
        method: "symbol_index",
        matchedMethods: ["symbol_index"],
        score: 0.85,
        rankingReasons: ["Secondary file match"],
      },
    ];

    const out = await assembleContext(candidates, query, {
      maxResults: 3,
      maxResultsPerFile: 2,
      logger,
    });

    expect(out.evidence).toHaveLength(3);
    const files = out.evidence.map((e) => e.relativePath);
    expect(files.filter((f) => f === "src/monolith.ts")).toHaveLength(2);
    expect(files).toContain("src/secondary.ts");
  });

  it("handles large functions, Unicode identifiers, multiple windows, multi-root paths, sensitive/stale files, and unresolved uncertainty", async () => {
    const rootA = await createTempDir("hive-ctx-roota-");
    const rootB = await createTempDir("hive-ctx-rootb-");

    // 100-line large function + second distant symbol in the same file + Unicode identifier
    const largeLines = [
      "export function computeLargeMatrix_日本語(input: number): number {",
      ...Array.from({ length: 95 }, (_, idx) => `  const step_${idx} = input + ${idx};`),
      "  return step_94;",
      "}",
      "// separator comment",
      "export function tailSummary_αβ(): number { return 7; }",
    ];
    const largeFileA = await writeFile(rootA, "src/index.ts", largeLines.join("\n"));
    const indexFileB = await writeFile(
      rootB,
      "src/index.ts",
      "export function computeLargeMatrix_日本語(): string { return 'rootB'; }\n"
    );
    const deletedFile = await writeFile(rootA, "src/deleted.ts", "export const gone = 1;\n");
    await fs.unlink(deletedFile);
    const envFile = await writeFile(rootA, ".env", "API_SECRET=should_never_surface\n");

    const logger = createSilentLogger();
    const query = normalizeQueryText("computeLargeMatrix_日本語 tailSummary_αβ", classifyQueryIntent);

    const out = await assembleContext(
      [
        // Sensitive .env must be blocked by assembleContext defense-in-depth
        {
          id: "sens",
          filePath: envFile,
          relativePath: ".env",
          rootName: "RootA",
          startLine: 1,
          endLine: 1,
          symbolId: null,
          symbolName: null,
          symbolKind: null,
          signature: "API_SECRET",
          method: "ripgrep",
          matchedMethods: ["ripgrep"],
          score: 1.5,
          rankingReasons: ["Sensitive"],
        },
        // Stale deleted file must be skipped cleanly
        {
          id: "stale",
          filePath: deletedFile,
          relativePath: "src/deleted.ts",
          rootName: "RootA",
          startLine: 1,
          endLine: 1,
          symbolId: "s-stale",
          symbolName: "gone",
          symbolKind: "variable",
          signature: "gone",
          method: "symbol_index",
          matchedMethods: ["symbol_index"],
          score: 1.4,
          rankingReasons: ["Stale"],
        },
        // Large function in RootA (> maxSnippetLines=40 -> must truncate cleanly within token budget)
        {
          id: "largeA",
          filePath: largeFileA,
          relativePath: "src/index.ts",
          rootName: "RootA",
          startLine: 1,
          endLine: 98,
          symbolId: "s-large",
          symbolName: "computeLargeMatrix_日本語",
          symbolKind: "function",
          signature: "export function computeLargeMatrix_日本語(input: number): number",
          method: "symbol_index",
          matchedMethods: ["symbol_index"],
          score: 1.3,
          rankingReasons: ["Large fn"],
        },
        // Subsumed window inside RootA lines 1..40 -> must be skipped as duplicate coverage
        {
          id: "subsumed",
          filePath: largeFileA,
          relativePath: "src/index.ts",
          rootName: "RootA",
          startLine: 5,
          endLine: 10,
          symbolId: null,
          symbolName: null,
          symbolKind: null,
          signature: "step_4",
          method: "ripgrep",
          matchedMethods: ["ripgrep"],
          score: 1.25,
          rankingReasons: ["Inside large fn"],
        },
        // Second non-overlapping function in RootA at line 100 -> must be preserved
        {
          id: "tailA",
          filePath: largeFileA,
          relativePath: "src/index.ts",
          rootName: "RootA",
          startLine: 100,
          endLine: 100,
          symbolId: "s-tail",
          symbolName: "tailSummary_αβ",
          symbolKind: "function",
          signature: "export function tailSummary_αβ(): number",
          method: "symbol_index",
          matchedMethods: ["symbol_index"],
          score: 1.2,
          rankingReasons: ["Tail fn"],
        },
        // Same relative path `src/index.ts` in RootB -> must NOT be deduplicated against RootA
        {
          id: "rootB",
          filePath: indexFileB,
          relativePath: "src/index.ts",
          rootName: "RootB",
          startLine: 1,
          endLine: 1,
          symbolId: "s-rootb",
          symbolName: "computeLargeMatrix_日本語",
          symbolKind: "function",
          signature: "export function computeLargeMatrix_日本語(): string",
          method: "symbol_index",
          matchedMethods: ["symbol_index"],
          score: 1.1,
          rankingReasons: ["RootB fn"],
        },
      ],
      query,
      {
        maxResults: 6,
        maxTokens: 900,
        maxSnippetLines: 25,
        logger,
      }
    );

    expect(out.totalTokens).toBeLessThanOrEqual(900);
    expect(out.evidence.some((e) => e.relativePath === ".env")).toBe(false);
    expect(out.evidence.some((e) => e.relativePath === "src/deleted.ts")).toBe(false);
    expect(out.evidence.filter((e) => e.rootName === "RootA")).toHaveLength(2);
    expect(out.evidence.some((e) => e.rootName === "RootB" && e.relativePath === "src/index.ts")).toBe(
      true
    );
    const largeEv = out.evidence.find((e) => e.symbolName === "computeLargeMatrix_日本語" && e.rootName === "RootA");
    expect(largeEv?.truncated).toBe(true);
    expect(largeEv?.snippet).toContain("computeLargeMatrix_日本語");

    // Lone unresolved relationship candidate (< minConfidence 0.32) must flag insufficientEvidence and keep [unresolved] label
    const unresolvedOnly = await assembleContext(
      [
        {
          id: "rel-unres",
          filePath: indexFileB,
          relativePath: "src/index.ts",
          rootName: "RootB",
          startLine: 1,
          endLine: 1,
          symbolId: null,
          symbolName: null,
          symbolKind: null,
          signature: null,
          method: "relationship",
          matchedMethods: ["relationship"],
          score: 0.24,
          rankingReasons: ["Relationship (calls dynamicMissing [unresolved])"],
          relationshipContext: ["calls dynamicMissing [unresolved]"],
        },
      ],
      query,
      { logger }
    );
    expect(unresolvedOnly.insufficientEvidence).toBe(true);
    expect(unresolvedOnly.evidence[0]?.rankingExplanation).toContain("[unresolved]");
  });

  it("supports synonym-heavy NL coverage, enforces deterministic equal-score tie-breaking, and prioritizes distinct files in pass 1", async () => {
    const dir = await createTempDir("hive-ctx-determinism-");
    const ssrFile = await writeFile(
      dir,
      "src/ssrSafe.ts",
      [
        "export function guardMiddleware(isSSR: boolean): void {",
        '  if (isSSR) { throw new Error("Cannot set store state in SSR"); }',
        "}",
      ].join("\n")
    );
    const altFileA = await writeFile(
      dir,
      "src/zFile.ts",
      "export function storeHelperZ(): string { return 'store'; }\n"
    );
    const altFileB = await writeFile(
      dir,
      "src/aFile.ts",
      "export function storeHelperA(): string { return 'store'; }\n"
    );

    // 1. Natural-language query ("server side rendering") matches ssr body token without false low-coverage collapse
    const nlQuery = normalizeQueryText(
      "prevent mutating store state during server side rendering",
      classifyQueryIntent
    );
    const ssrCand: RetrievalCandidate = {
      id: "rg::ssr",
      filePath: ssrFile,
      relativePath: "src/ssrSafe.ts",
      rootName: "repo",
      startLine: 2,
      endLine: 2,
      symbolId: null,
      symbolName: null,
      symbolKind: null,
      signature: 'if (isSSR) { throw new Error("Cannot set store state in SSR"); }',
      method: "ripgrep",
      matchedMethods: ["ripgrep"],
      score: 0.72,
      rankingReasons: ["Ripgrep match"],
      bodyMatchedTerms: ["ssr", "state", "store"],
    };

    const rankedNl = rankAndDeduplicateCandidates([ssrCand], nlQuery);
    expect(rankedNl.ranked[0]?.score).toBeGreaterThan(0.5);

    // 2. Permutation-invariant deterministic tie-breaking on identical scores
    const tieA: RetrievalCandidate = {
      id: "t-z",
      filePath: altFileA,
      relativePath: "src/zFile.ts",
      rootName: "repo",
      startLine: 1,
      endLine: 1,
      symbolId: "s-z",
      symbolName: "storeHelperZ",
      symbolKind: "function",
      signature: "function storeHelperZ()",
      method: "symbol_index",
      matchedMethods: ["symbol_index"],
      score: 0.9,
      rankingReasons: ["Sym"],
    };
    const tieB: RetrievalCandidate = {
      ...tieA,
      id: "t-a",
      filePath: altFileB,
      relativePath: "src/aFile.ts",
      symbolId: "s-a",
      symbolName: "storeHelperA",
      signature: "function storeHelperA()",
    };
    const symQuery = normalizeQueryText("store", classifyQueryIntent);
    const forward = rankAndDeduplicateCandidates([tieA, tieB], symQuery);
    const reversed = rankAndDeduplicateCandidates([tieB, tieA], symQuery);
    expect(forward.ranked.map((c) => c.relativePath)).toEqual(["src/aFile.ts", "src/zFile.ts"]);
    expect(reversed.ranked.map((c) => c.relativePath)).toEqual(["src/aFile.ts", "src/zFile.ts"]);
  });
});
