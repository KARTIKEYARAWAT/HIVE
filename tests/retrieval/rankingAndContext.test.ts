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
});
