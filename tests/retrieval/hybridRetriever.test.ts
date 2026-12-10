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
  await fs.writeFile(full, content);
  return full;
}

function createSilentLogger() {
  return createLogger("test-retrieval", { write: () => undefined }, "debug");
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) =>
      fs.rm(dir, { recursive: true, force: true })
    )
  );
});

describe("Query normalization and classification", () => {
  it("normalizes camelCase/snake_case identifiers and classifies query intents deterministically", () => {
    const sym = normalizeQueryText("AuthService", classifyQueryIntent);
    expect(sym.intent).toBe("symbol");
    expect(sym.tokens).toContain("auth");
    expect(sym.tokens).toContain("service");

    const fileQ = normalizeQueryText("src/auth/tokenService.ts", classifyQueryIntent);
    expect(fileQ.intent).toBe("file_path");
    expect(fileQ.pathHints).toEqual(["src/auth/tokenService.ts"]);

    const depQ = normalizeQueryText("what calls verifySignature", classifyQueryIntent);
    expect(depQ.intent).toBe("dependency");

    const declQ = normalizeQueryText("class TokenValidator", classifyQueryIntent);
    expect(declQ.intent).toBe("class_function");

    const textQ = normalizeQueryText('"JWT_EXPIRED_ERR"', classifyQueryIntent);
    expect(textQ.intent).toBe("text");
    expect(textQ.quotedPhrases).toEqual(["JWT_EXPIRED_ERR"]);
  });
});

describe("HybridRetriever end-to-end search and RAG context assembly", () => {
  it("handles exact, partial, symbol, file-path, dependency, ambiguous, excluded, stale, no-result, deduplication, and token limits", async () => {
    const wsDir = await createTempDir("hive-ret-ws-");
    const dbDir = await createTempDir("hive-ret-db-");
    const dbPath = path.join(dbDir, "retrieval.sqlite");
    const logger = createSilentLogger();

    await writeFile(
      wsDir,
      "src/auth/cryptoUtils.ts",
      [
        'export const JWT_EXPIRED_ERR = "JWT_EXPIRED_ERR";',
        "export function verifySignature(token: string, secret: string): boolean {",
        "  return token.length > 0 && secret.length > 0;",
        "}",
      ].join("\n")
    );

    await writeFile(
      wsDir,
      "src/auth/tokenService.ts",
      [
        'import { verifySignature } from "./cryptoUtils";',
        "export interface TokenValidator {",
        "  validate(raw: string): boolean;",
        "}",
        "export class JwtTokenValidator implements TokenValidator {",
        "  validate(raw: string): boolean {",
        "    return verifySignature(raw, 'local');",
        "  }",
        "  process(raw: string): string { return raw.trim(); }",
        "}",
      ].join("\n")
    );

    await writeFile(
      wsDir,
      "src/billing/invoiceProcessor.ts",
      [
        "export class InvoiceProcessor {",
        "  process(id: string): string { return id; }",
        "}",
      ].join("\n")
    );

    const staleFile = await writeFile(
      wsDir,
      "src/temp/staleModule.ts",
      "export function staleOnlyFunction(): number { return 42; }\n"
    );

    // Excluded and sensitive files that must NEVER surface in retrieval results
    await writeFile(
      wsDir,
      "node_modules/fake/index.ts",
      "export function verifySignature(): boolean { return false; }\n"
    );
    await writeFile(
      wsDir,
      ".env",
      "verifySignature=SUPER_SECRET_ENV_VALUE\n"
    );

    const conn = openManagedSqliteDatabase({ dbPath, logger });
    const repo = new HiveIndexRepository(conn);
    const parser = new CodeParserService({ logger });
    const indexer = new PersistentIndexer({ repository: repo, parserService: parser, logger });

    const roots = [{ id: "r1", name: "AppRepo", rootPath: wsDir }];
    const scan = await discoverWorkspaceFiles({ roots, settings: DEFAULT_SCANNER_SETTINGS, logger });
    await indexer.syncWorkspace(roots, scan.files);

    const retriever = new HybridRetriever({
      getRoots: () => roots,
      getScannerSettings: () => DEFAULT_SCANNER_SETTINGS,
      getRepository: () => repo,
      logger,
    });

    // 1. Exact symbol query + deduplication across symbol_index, fts5, and ripgrep
    const exactRes = await retriever.retrieve("verifySignature");
    expect(exactRes.insufficientEvidence).toBe(false);
    expect(exactRes.evidence[0]?.relativePath).toBe("src/auth/cryptoUtils.ts");
    expect(exactRes.evidence[0]?.symbolName).toBe("verifySignature");
    expect(exactRes.evidence[0]?.matchedMethods.length).toBeGreaterThanOrEqual(2);
    expect(exactRes.deduplicatedCount).toBeGreaterThan(0);
    // Ensure excluded/sensitive files are never returned
    expect(exactRes.evidence.some((e) => e.relativePath.includes("node_modules"))).toBe(false);
    expect(exactRes.evidence.some((e) => e.relativePath.includes(".env"))).toBe(false);
    expect(exactRes.formattedContext).toContain("src/auth/cryptoUtils.ts:L");

    // 2. Partial/class query
    const partialRes = await retriever.retrieve("class TokenValidator");
    expect(partialRes.insufficientEvidence).toBe(false);
    expect(
      partialRes.evidence.some((e) => e.relativePath === "src/auth/tokenService.ts")
    ).toBe(true);

    // 3. File-path query
    const pathRes = await retriever.retrieve("src/billing/invoiceProcessor.ts");
    expect(pathRes.query.intent).toBe("file_path");
    expect(pathRes.evidence[0]?.relativePath).toBe("src/billing/invoiceProcessor.ts");

    // 4. Dependency query (who calls verifySignature)
    const depRes = await retriever.retrieve("what calls verifySignature");
    expect(depRes.query.intent).toBe("dependency");
    expect(
      depRes.evidence.some((e) => e.relativePath === "src/auth/tokenService.ts")
    ).toBe(true);

    // 5. Ambiguous symbol name (`process` exists in both tokenService.ts and invoiceProcessor.ts)
    const ambigRes = await retriever.retrieve("process");
    const ambigFiles = new Set(ambigRes.evidence.map((e) => e.relativePath));
    expect(ambigFiles.has("src/auth/tokenService.ts")).toBe(true);
    expect(ambigFiles.has("src/billing/invoiceProcessor.ts")).toBe(true);

    // 6. Exact quoted literal text match
    const textRes = await retriever.retrieve('"JWT_EXPIRED_ERR"');
    expect(textRes.evidence[0]?.relativePath).toBe("src/auth/cryptoUtils.ts");

    // 7. No-result / insufficient evidence
    const emptyRes = await retriever.retrieve("nonexistentQuantumRouter999");
    expect(emptyRes.insufficientEvidence).toBe(true);
    expect(emptyRes.evidence).toEqual([]);
    expect(emptyRes.formattedContext).toContain("INSUFFICIENT_EVIDENCE");

    // 8. Stale DB record (delete file on disk without reindexing)
    await fs.unlink(staleFile);
    const staleRes = await retriever.retrieve("staleOnlyFunction");
    expect(staleRes.evidence).toEqual([]);
    expect(staleRes.insufficientEvidence).toBe(true);

    // 9. Token budget & result limit enforcement
    const budgetRes = await retriever.retrieve("TokenValidator", {
      maxResults: 2,
      maxTokens: 70,
    });
    expect(budgetRes.evidence.length).toBeLessThanOrEqual(2);
    expect(budgetRes.totalTokens).toBeLessThanOrEqual(70);

    parser.dispose();
    repo.close();
  });

  it("retrieves multi-layer NL feature descriptions deterministically while preserving exact lookup", async () => {
    const wsDir = await createTempDir("hive-ret-nl-det-");
    const dbDir = await createTempDir("hive-ret-nl-db-");
    const logger = createSilentLogger();

    await writeFile(
      wsDir,
      "src/order/OrderRepository.ts",
      [
        "export interface OrderRecord { readonly id: string; readonly totalCents: number; }",
        "export class OrderRepository {",
        "  findPendingByCustomer(customerId: string): OrderRecord[] {",
        "    return customerId.length > 0 ? [] : [];",
        "  }",
        "}",
      ].join("\n")
    );
    await writeFile(
      wsDir,
      "src/order/OrderService.ts",
      [
        'import { OrderRepository } from "./OrderRepository";',
        "export class OrderService {",
        "  constructor(private readonly repo: OrderRepository) {}",
        "  calculateCheckoutTotal(customerId: string): number {",
        "    const rows = this.repo.findPendingByCustomer(customerId);",
        "    return rows.reduce((sum, item) => sum + item.totalCents, 0);",
        "  }",
        "}",
      ].join("\n")
    );
    await writeFile(
      wsDir,
      "src/order/OrderController.ts",
      [
        'import { OrderService } from "./OrderService";',
        "export class OrderController {",
        "  constructor(private readonly service: OrderService) {}",
        "  submitOrder(customerId: string): number {",
        "    if (customerId.trim() === '') {",
        "      throw new Error('Reject blank customer identifier exceeding retry window');",
        "    }",
        "    return this.service.calculateCheckoutTotal(customerId);",
        "  }",
        "}",
      ].join("\n")
    );

    const dbPath = path.join(dbDir, "nl.sqlite");
    const conn = openManagedSqliteDatabase({ dbPath, logger });
    const repo = new HiveIndexRepository(conn);
    const parser = new CodeParserService({ logger });
    const indexer = new PersistentIndexer({ repository: repo, parserService: parser, logger });
    const roots = [{ id: "nl-root", name: "OrderApp", rootPath: wsDir }];
    const scan = await discoverWorkspaceFiles({ roots, settings: DEFAULT_SCANNER_SETTINGS, logger });
    await indexer.syncWorkspace(roots, scan.files);

    const retriever = new HybridRetriever({
      getRoots: () => roots,
      getScannerSettings: () => DEFAULT_SCANNER_SETTINGS,
      getRepository: () => repo,
      logger,
    });

    // Feature description & multi-concept NL query across body lines
    const nlFirst = await retriever.retrieve("reject blank customer identifier exceeding retry window");
    const nlSecond = await retriever.retrieve("reject blank customer identifier exceeding retry window");
    expect(nlFirst.insufficientEvidence).toBe(false);
    expect(nlFirst.evidence[0]?.relativePath).toBe("src/order/OrderController.ts");
    // Exact repeatability across runs
    expect(
      nlFirst.evidence.map((e) => `${e.relativePath}:${e.startLine}-${e.endLine}:${e.score}`)
    ).toEqual(
      nlSecond.evidence.map((e) => `${e.relativePath}:${e.startLine}-${e.endLine}:${e.score}`)
    );

    // Cross-file controller -> service -> repository caller resolution
    const depService = await retriever.retrieve("what uses OrderService");
    const depPaths = new Set(depService.evidence.slice(0, 5).map((e) => e.relativePath));
    expect(depPaths.has("src/order/OrderService.ts")).toBe(true);
    expect(depPaths.has("src/order/OrderController.ts")).toBe(true);

    // Exact lookup still pins top result cleanly
    const exactOrderRepo = await retriever.retrieve("OrderRepository");
    expect(exactOrderRepo.evidence[0]?.relativePath).toBe("src/order/OrderRepository.ts");

    // Pre-aborted retrieval short-circuits cleanly without surfacing partial results
    const aborted = new AbortController();
    aborted.abort();
    const cancelledRes = await retriever.retrieve("OrderRepository", { signal: aborted.signal });
    expect(cancelledRes.evidence).toEqual([]);
    expect(cancelledRes.insufficientEvidence).toBe(true);
    expect(cancelledRes.insufficiencyReason).toContain("cancelled");

    // Deterministic cancellation triggered *during* asynchronous context assembly (AbortSignal + CancellationToken)
    const midAssemblyAbort = new AbortController();
    let abortEstimatorCalls = 0;
    const midAbortRes = await retriever.retrieve("OrderRepository", {
      signal: midAssemblyAbort.signal,
      tokenEstimator: (text) => {
        abortEstimatorCalls += 1;
        midAssemblyAbort.abort();
        return Math.ceil(text.length / 4);
      },
    });
    expect(abortEstimatorCalls).toBeGreaterThan(0);
    expect(midAbortRes.evidence).toEqual([]);
    expect(midAbortRes.insufficientEvidence).toBe(true);
    expect(midAbortRes.totalTokens).toBe(0);
    expect(midAbortRes.insufficiencyReason).toContain("cancelled");

    let tokenCancelled = false;
    let tokenEstimatorCalls = 0;
    const midTokenRes = await retriever.retrieve("OrderRepository", {
      cancellationToken: {
        get isCancellationRequested() {
          return tokenCancelled;
        },
      },
      tokenEstimator: (text) => {
        tokenEstimatorCalls += 1;
        tokenCancelled = true;
        return Math.ceil(text.length / 4);
      },
    });
    expect(tokenEstimatorCalls).toBeGreaterThan(0);
    expect(midTokenRes.evidence).toEqual([]);
    expect(midTokenRes.insufficientEvidence).toBe(true);
    expect(midTokenRes.totalTokens).toBe(0);
    expect(midTokenRes.insufficiencyReason).toContain("cancelled");

    parser.dispose();
    repo.close();
  });
});
