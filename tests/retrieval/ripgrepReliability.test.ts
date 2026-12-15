import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_SCANNER_SETTINGS } from "../../src/config/settings.js";
import { createLogger } from "../../src/logging/logger.js";
import { CodeParserService } from "../../src/parser/codeParserService.js";
import { HybridRetriever } from "../../src/retrieval/hybridRetriever.js";
import { classifyQueryIntent } from "../../src/retrieval/queryClassifier.js";
import { normalizeQueryText } from "../../src/retrieval/queryNormalizer.js";
import {
  resolveRipgrepBinaryWithDiagnostics,
  searchWithRipgrepDetailed,
} from "../../src/retrieval/ripgrepSearcher.js";
import { HiveIndexRepository } from "../../src/storage/hiveIndexRepository.js";
import { PersistentIndexer } from "../../src/storage/persistentIndexer.js";
import { openManagedSqliteDatabase } from "../../src/storage/sqliteDatabase.js";
import { discoverWorkspaceFiles } from "../../src/workspace/workspaceDiscovery.js";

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
  return createLogger("test-rg-reliability", { write: () => undefined }, "debug");
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) =>
      fs.rm(dir, { recursive: true, force: true })
    )
  );
});

describe("Ripgrep packaging diagnostics and process reliability", () => {
  it("reports missing binary diagnostics instead of silently falling back to PATH", async () => {
    const emptyDist = await createTempDir("hive-empty-dist-");
    const res = resolveRipgrepBinaryWithDiagnostics(emptyDist);
    expect(res.found).toBe(false);
    expect(res.binaryPath).toBeNull();
    expect(res.source).toBe("missing");
    expect(res.diagnostic).toContain("No bundled Ripgrep binary found");

    const explicitMissing = path.join(emptyDist, "nonexistent-rg.exe");
    const explicitRes = resolveRipgrepBinaryWithDiagnostics(undefined, explicitMissing);
    expect(explicitRes.found).toBe(false);
    expect(explicitRes.source).toBe("missing");
    expect(explicitRes.diagnostic).toContain("does not exist");
  });

  it("respects .target platform markers and resolves platform-specific dist/bin folders", async () => {
    const fakeDist = await createTempDir("hive-platform-dist-");
    const binDir = path.join(fakeDist, "bin");
    const platformKey = `${process.platform}-${process.arch}`;
    const binaryName = process.platform === "win32" ? "rg.exe" : "rg";

    // Default binary stamped for a mismatched target must not be trusted
    await writeFile(binDir, binaryName, "stub");
    await writeFile(binDir, ".target", "mismatched-os-arch\n");
    const mismatch = resolveRipgrepBinaryWithDiagnostics(fakeDist);
    expect(mismatch.found).toBe(false);

    // Matching platform-specific binary under dist/bin/<platform>-<arch>/ resolves cleanly
    await writeFile(path.join(binDir, platformKey), binaryName, "stub");
    const matched = resolveRipgrepBinaryWithDiagnostics(fakeDist);
    expect(matched.found).toBe(true);
    expect(matched.source).toBe("bundled_platform");
  });

  it("handles spaces and special characters in workspace paths and enforces exclusions", async () => {
    const base = await createTempDir("hive-rg-spaces-");
    const rootDir = path.join(base, "My Workspace (v3) & [local]");
    await writeFile(rootDir, "src/authHandler.ts", "export function verifySpaceToken() { return true; }\n");
    await writeFile(rootDir, ".env", "verifySpaceToken=SECRET_LEAK\n");
    await writeFile(rootDir, "secrets/prod.key", "verifySpaceToken_PRIVATE\n");

    const query = normalizeQueryText("verifySpaceToken", classifyQueryIntent);
    const out = await searchWithRipgrepDetailed({
      roots: [{ id: "spaced-root", name: "spaced-root", rootPath: rootDir }],
      query,
      scannerSettings: DEFAULT_SCANNER_SETTINGS,
      logger: createSilentLogger(),
    });

    expect(out.diagnostics).toEqual([]);
    expect(out.candidates.some((c) => c.relativePath === "src/authHandler.ts")).toBe(true);
    expect(out.candidates.some((c) => c.relativePath === ".env")).toBe(false);
    expect(out.candidates.some((c) => c.relativePath.includes("secrets"))).toBe(false);
  });

  it("searches multiple roots with bounded concurrency without dropping matches", async () => {
    const base = await createTempDir("hive-rg-multiroot-");
    const roots = [];
    for (let i = 0; i < 6; i += 1) {
      const rootDir = path.join(base, `service-${i}`);
      await writeFile(
        rootDir,
        `src/mod${i}.ts`,
        `export function multiRootTarget_${i}() { return "multiRootTarget"; }\n`
      );
      roots.push({ id: `s-${i}`, name: `service-${i}`, rootPath: rootDir });
    }

    const query = normalizeQueryText("multiRootTarget", classifyQueryIntent);
    const out = await searchWithRipgrepDetailed({
      roots,
      query,
      scannerSettings: DEFAULT_SCANNER_SETTINGS,
      logger: createSilentLogger(),
      maxConcurrency: 2,
      timeoutMs: 8000,
    });

    expect(out.diagnostics).toEqual([]);
    const foundRoots = new Set(out.candidates.map((c) => c.rootName));
    expect(foundRoots.size).toBe(6);
  });

  it("supports cancellation before launch and mid-flight via AbortSignal and CancellationToken", async () => {
    const rootDir = await createTempDir("hive-rg-cancel-");
    await writeFile(rootDir, "src/index.ts", "export const cancelTarget = 1;\n");
    const query = normalizeQueryText("cancelTarget", classifyQueryIntent);

    const preAborted = new AbortController();
    preAborted.abort();
    const outPre = await searchWithRipgrepDetailed({
      roots: [{ id: "r1", name: "root", rootPath: rootDir }],
      query,
      scannerSettings: DEFAULT_SCANNER_SETTINGS,
      logger: createSilentLogger(),
      signal: preAborted.signal,
    });
    expect(outPre.cancelled).toBe(true);
    expect(outPre.candidates).toEqual([]);

    const listeners: (() => void)[] = [];
    let requested = false;
    const token = {
      get isCancellationRequested() {
        return requested;
      },
      onCancellationRequested(cb: () => void) {
        listeners.push(cb);
        return { dispose: () => undefined };
      },
    };
    const promise = searchWithRipgrepDetailed({
      roots: [{ id: "r1", name: "root", rootPath: rootDir }],
      query,
      scannerSettings: DEFAULT_SCANNER_SETTINGS,
      logger: createSilentLogger(),
      cancellationToken: token,
    });
    requested = true;
    for (const cb of listeners) {
      cb();
    }
    const outMid = await promise;
    expect(outMid.cancelled).toBe(true);
  });

  it("caps stdout buffer cleanly and ignores incomplete trailing JSON without crashing", async () => {
    const rootDir = await createTempDir("hive-rg-cap-");
    for (let i = 0; i < 30; i += 1) {
      await writeFile(
        rootDir,
        `src/file${i}.ts`,
        `export function overflowToken_${i}() { return "overflowToken repeated text padding ${"x".repeat(120)}"; }\n`
      );
    }

    const query = normalizeQueryText("overflowToken", classifyQueryIntent);
    const out = await searchWithRipgrepDetailed({
      roots: [{ id: "r1", name: "root", rootPath: rootDir }],
      query,
      scannerSettings: DEFAULT_SCANNER_SETTINGS,
      logger: createSilentLogger(),
      maxOutputBytes: 1024,
    });

    expect(out.candidates.length).toBeGreaterThan(0);
    expect(out.diagnostics.some((d) => d.includes("byte limit"))).toBe(true);
  });

  it("captures non-zero Ripgrep error exit diagnostics while isolating SQLite retrieval", async () => {
    const rootDir = await createTempDir("hive-rg-error-");
    const dbDir = await createTempDir("hive-rg-errdb-");
    const dbPath = path.join(dbDir, "index.sqlite");
    await writeFile(rootDir, "src/fallbackTarget.ts", "export function fallbackTokenCheck() { return 42; }\n");

    const logger = createSilentLogger();
    const roots = [{ id: "app-root", name: "app", rootPath: rootDir }];
    const managed = openManagedSqliteDatabase({ dbPath, logger });
    const repo = new HiveIndexRepository(managed);
    const parser = new CodeParserService({ logger });
    const indexer = new PersistentIndexer({ repository: repo, parserService: parser, logger });
    const scan = await discoverWorkspaceFiles({
      roots,
      settings: DEFAULT_SCANNER_SETTINGS,
      logger,
    });
    await indexer.syncWorkspace(roots, scan.files);

    // 1. Missing Ripgrep binary: SQLite still returns the indexed symbol and warns clearly
    const retrieverMissingRg = new HybridRetriever({
      getRoots: () => roots,
      getScannerSettings: () => DEFAULT_SCANNER_SETTINGS,
      getRepository: () => repo,
      logger,
      rgBinaryPath: path.join(dbDir, "does-not-exist-rg.exe"),
    });
    const resMissingRg = await retrieverMissingRg.retrieve("fallbackTokenCheck");
    expect(resMissingRg.insufficientEvidence).toBe(false);
    expect(resMissingRg.evidence.some((e) => e.symbolName === "fallbackTokenCheck")).toBe(true);
    expect(resMissingRg.warnings?.some((w) => w.includes("does not exist"))).toBe(true);

    // 2. Non-zero Ripgrep exit (>= 2 via malformed glob pattern) records stderr diagnostic cleanly
    const brokenRg = await searchWithRipgrepDetailed({
      roots,
      query: normalizeQueryText("fallbackTokenCheck", classifyQueryIntent),
      scannerSettings: {
        ...DEFAULT_SCANNER_SETTINGS,
        excludePatterns: ["[unclosed-glob"],
      },
      logger,
    });
    expect(brokenRg.diagnostics.some((d) => d.includes("exited with status"))).toBe(true);

    // 3. Throwing SQLite repository mock: Ripgrep still succeeds and surfaces warning
    const brokenRepo = {
      isClosed: () => false,
    } as unknown as HiveIndexRepository;
    const retrieverBrokenDb = new HybridRetriever({
      getRoots: () => roots,
      getScannerSettings: () => DEFAULT_SCANNER_SETTINGS,
      getRepository: () => brokenRepo,
      logger,
    });
    const resBrokenDb = await retrieverBrokenDb.retrieve("fallbackTokenCheck");
    expect(resBrokenDb.evidence.some((e) => e.relativePath === "src/fallbackTarget.ts")).toBe(true);
    expect(resBrokenDb.warnings?.some((w) => w.includes("SQLite retrieval failed"))).toBe(true);

    parser.dispose();
    repo.close();
    managed.close();
  });

  it("handles missing/inaccessible roots and Ripgrep timeouts gracefully without crashing", async () => {
    const dir = await createTempDir("hive-rg-timeout-");
    for (let i = 0; i < 60; i += 1) {
      await writeFile(
        dir,
        `src/mod_${i}.ts`,
        `export function timeoutScanCandidate_${i}(): string { return "timeoutScanCandidate"; }\n`
      );
    }

    const query = normalizeQueryText("timeoutScanCandidate", classifyQueryIntent);
    const out = await searchWithRipgrepDetailed({
      roots: [
        { id: "missing", name: "MissingRoot", rootPath: path.join(dir, "nonexistent-dir") },
        { id: "real", name: "RealRoot", rootPath: dir },
      ],
      query,
      scannerSettings: DEFAULT_SCANNER_SETTINGS,
      logger: createSilentLogger(),
      timeoutMs: 1,
    });

    expect(out.diagnostics.some((d) => d.includes('Workspace root "MissingRoot" does not exist'))).toBe(
      true
    );
    expect(out.cancelled).toBe(false);
    // Under a 1ms timeout on 60 files, Ripgrep either times out cleanly with diagnostic or completes fast with valid hits
    expect(
      out.diagnostics.some((d) => d.includes("timed out after 1ms")) || out.candidates.length > 0
    ).toBe(true);
  });
});
