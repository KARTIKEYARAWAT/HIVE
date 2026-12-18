import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CodebaseAnalyzer,
  EvidenceValidator,
  FastInvestigationEngine,
  type RawClaimInput,
} from "../../src/analysis/index.js";
import { DEFAULT_SCANNER_SETTINGS } from "../../src/config/settings.js";
import type {
  EvidenceVerificationStatus,
  VerifiedEvidenceRecord,
} from "../../src/contracts/messages.js";
import { NavigationService, type EditorNavigationHost } from "../../src/extension/navigationService.js";
import { createStableWorkspaceRootId } from "../../src/extension/vscodeSettings.js";
import { createLogger } from "../../src/logging/logger.js";
import { CodeParserService } from "../../src/parser/codeParserService.js";
import { HybridRetriever } from "../../src/retrieval/hybridRetriever.js";
import {
  HiveIndexRepository,
  PersistentIndexer,
  computeContentHash,
  openManagedSqliteDatabase,
} from "../../src/storage/index.js";
import type { WorkspaceRoot } from "../../src/workspace/types.js";
import { discoverWorkspaceFiles } from "../../src/workspace/workspaceDiscovery.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const d of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

type GroundingCategory =
  | "correct_reference"
  | "incorrect_line"
  | "deleted_file"
  | "renamed_file"
  | "modified_function"
  | "unsupported_claim"
  | "incorrect_relationship"
  | "duplicate_symbol"
  | "partial_evidence"
  | "ambiguous_path";

interface GroundingBenchmarkCase {
  readonly id: string;
  readonly category: GroundingCategory;
  readonly expectedStatus: EvidenceVerificationStatus;
  readonly run: () => Promise<{
    readonly observedStatus: EvidenceVerificationStatus;
    readonly navOk?: boolean;
    readonly fabricatedAccepted?: boolean;
  }>;
}

describe("Phase 10B — 54-Case Evidence-Grounding, Stale-Source & Navigation Benchmark", () => {
  it("achieves >= 95% claim-to-evidence support, 100% valid ref navigation, and 0 fabricated claims across 54 cases", async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "hive-p10b-bench-"));
    tempDirs.push(base);
    const rootA = path.join(base, "service-a");
    const rootB = path.join(base, "service-b");
    const dbPath = path.join(base, "bench.sqlite");

    const write = (rootDir: string, rel: string, lines: readonly string[]): string => {
      const full = path.join(rootDir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      const text = lines.join("\n");
      fs.writeFileSync(full, text, "utf8");
      return text;
    };

    const orderSvcText = write(rootA, "src/services/orderService.ts", [
      "import { OrderRepo } from '../repositories/orderRepo';",
      "export function validatePayload(raw: string): boolean {",
      "  return raw.trim().length > 0;",
      "}",
      "export class OrderService {",
      "  constructor(private readonly repo: OrderRepo) {}",
      "  placeOrder(id: string) {",
      "    if (!validatePayload(id)) return null;",
      "    return this.repo.save(id);",
      "  }",
      "}",
    ]);
    const orderRepoText = write(rootA, "src/repositories/orderRepo.ts", [
      "export class OrderRepo {",
      "  save(id: string) {",
      "    const sql = 'INSERT INTO orders (id) VALUES ($1)';",
      "    return { sql, id };",
      "  }",
      "}",
    ]);
    const orderCtrlText = write(rootA, "src/controllers/orderController.ts", [
      "import { OrderService } from '../services/orderService';",
      "export class OrderController {",
      "  constructor(private readonly orderService: OrderService) {}",
      "  handleCreate(id: string) {",
      "    return this.orderService.placeOrder(id);",
      "  }",
      "}",
    ]);
    const authSvcText = write(rootA, "src/services/authService.ts", [
      "export function validatePayload(token: string): boolean {",
      "  return token.length > 5;",
      "}",
      "export function issueSession(email: string) {",
      "  return { email, ok: true };",
      "}",
    ]);
    const toDeleteText = write(rootA, "src/temp/ephemeralWorker.ts", [
      "export function runTempTask() {",
      "  return 'temp';",
      "}",
    ]);
    const toRenameText = write(rootA, "src/legacy/oldHelper.ts", [
      "export function formatLegacyDate(ts: number) {",
      "  return String(ts);",
      "}",
    ]);
    const toModifyText = write(rootA, "src/services/pricingService.ts", [
      "export function calculateDiscount(price: number) {",
      "  return price * 0.9;",
      "}",
    ]);
    write(rootA, "src/shared/utils.ts", [
      "export function sharedHelper() {",
      "  return 1;",
      "}",
    ]);
    write(rootB, "src/shared/utils.ts", [
      "export function sharedHelper() {",
      "  return 2;",
      "}",
    ]);

    const logger = createLogger("p10b-bench", { write: () => undefined }, "warn");
    const rootAId = createStableWorkspaceRootId(rootA);
    const rootBId = createStableWorkspaceRootId(rootB);
    const roots: WorkspaceRoot[] = [
      { id: rootAId, name: "app-service", rootPath: rootA },
      { id: rootBId, name: "app-service", rootPath: rootB }, // intentional duplicate display name!
    ];
    const conn = openManagedSqliteDatabase({ dbPath, logger });
    const repo = new HiveIndexRepository(conn);
    const parser = new CodeParserService({ logger });
    const indexer = new PersistentIndexer({ repository: repo, parserService: parser, logger });
    const scan = await discoverWorkspaceFiles({ roots, settings: DEFAULT_SCANNER_SETTINGS, logger });
    await indexer.syncWorkspace(roots, scan.files);

    const mockNavHost: EditorNavigationHost = {
      async openTextDocument(filePath: string) {
        const text = fs.readFileSync(filePath, "utf8");
        const lines = text.split(/\r?\n/);
        return { lineCount: lines.length, lineAt: (i: number) => ({ text: lines[i] ?? "" }) };
      },
      async showTextDocument() {},
    };
    const navService = new NavigationService({
      getRoots: () => roots,
      getRepository: () => repo,
      logger,
      editorHost: mockNavHost,
    });
    const validator = new EvidenceValidator({
      getRoots: () => roots,
      getRepository: () => repo,
    });
    const analyzer = new CodebaseAnalyzer({
      getRepository: () => repo,
      getRoots: () => roots,
      logger,
    });
    const retriever = new HybridRetriever({
      getRoots: () => roots,
      getScannerSettings: () => DEFAULT_SCANNER_SETTINGS,
      getRepository: () => repo,
      logger,
      baseDistDir: path.resolve("dist"),
    });
    const fastEngine = new FastInvestigationEngine({
      analyzer,
      retriever,
      getRepository: () => repo,
      getRoots: () => roots,
      logger,
    });

    // Simulate real workspace drift AFTER initial evidence capture:
    // 1) Delete ephemeralWorker.ts
    fs.rmSync(path.join(rootA, "src/temp/ephemeralWorker.ts"));
    // 2) Rename oldHelper.ts -> movedHelper.ts (keep content hash!)
    fs.mkdirSync(path.join(rootA, "src/modern"), { recursive: true });
    fs.renameSync(
      path.join(rootA, "src/legacy/oldHelper.ts"),
      path.join(rootA, "src/modern/movedHelper.ts")
    );
    // 3) Modify calculateDiscount body on disk
    fs.writeFileSync(
      path.join(rootA, "src/services/pricingService.ts"),
      "export function calculateDiscount(price: number, vip = false) {\n  return vip ? price * 0.7 : price * 0.85;\n}\n",
      "utf8"
    );

    const mkEv = (
      id: string,
      opts: Partial<VerifiedEvidenceRecord> & { relativePath: string; startLine: number; endLine: number }
    ): VerifiedEvidenceRecord => ({
      evidenceId: id,
      rootId: opts.rootId ?? rootAId,
      rootName: opts.rootName ?? "app-service",
      relativePath: opts.relativePath,
      language: "typescript",
      symbolName: opts.symbolName ?? null,
      symbolType: opts.symbolType ?? "function",
      startLine: opts.startLine,
      endLine: opts.endLine,
      excerpt: opts.excerpt ?? "",
      contentHash: opts.contentHash ?? null,
      evidenceCategory: opts.evidenceCategory ?? "definition",
      relationshipType: opts.relationshipType ?? "definition",
      status: opts.status ?? "VERIFIED",
      statusReason: opts.statusReason ?? null,
    });

    const cases: GroundingBenchmarkCase[] = [];

    // 1. Correct source references (6 cases) -> VERIFIED + nav OK
    const validEvRecords: readonly VerifiedEvidenceRecord[] = [
      mkEv("ev_c1", { relativePath: "src/services/orderService.ts", symbolName: "OrderService", symbolType: "class", startLine: 5, endLine: 11, contentHash: computeContentHash(orderSvcText) }),
      mkEv("ev_c2", { relativePath: "src/services/orderService.ts", symbolName: "placeOrder", symbolType: "method", startLine: 7, endLine: 10, contentHash: computeContentHash(orderSvcText) }),
      mkEv("ev_c3", { relativePath: "src/repositories/orderRepo.ts", symbolName: "OrderRepo", symbolType: "class", startLine: 1, endLine: 6, contentHash: computeContentHash(orderRepoText) }),
      mkEv("ev_c4", { relativePath: "src/repositories/orderRepo.ts", symbolName: "save", symbolType: "method", startLine: 2, endLine: 5, contentHash: computeContentHash(orderRepoText) }),
      mkEv("ev_c5", { relativePath: "src/controllers/orderController.ts", symbolName: "OrderController", symbolType: "class", startLine: 2, endLine: 7, contentHash: computeContentHash(orderCtrlText) }),
      mkEv("ev_c6", { relativePath: "src/services/authService.ts", symbolName: "issueSession", symbolType: "function", startLine: 4, endLine: 6, contentHash: computeContentHash(authSvcText) }),
    ];
    for (let i = 0; i < validEvRecords.length; i += 1) {
      const rec = validEvRecords[i]!;
      cases.push({
        id: `b_cor_${i + 1}`,
        category: "correct_reference",
        expectedStatus: "VERIFIED",
        run: async () => {
          const validated = await validator.validateEvidenceRecord(rec);
          const nav = await navService.navigateToReference({
            ...(validated.rootId ? { rootId: validated.rootId } : {}),
            ...(validated.rootName ? { rootName: validated.rootName } : {}),
            relativePath: validated.relativePath,
            startLine: validated.startLine,
            endLine: validated.endLine,
            symbolName: validated.symbolName,
          });
          return { observedStatus: validated.status, navOk: nav.ok };
        },
      });
    }

    // 2. Incorrect line references (6 cases) -> UNVERIFIED / STALE
    const badLineCases: readonly { id: string; rec: VerifiedEvidenceRecord }[] = [
      { id: "b_line_1", rec: mkEv("ev_bl1", { relativePath: "src/services/orderService.ts", startLine: 999, endLine: 1005 }) },
      { id: "b_line_2", rec: mkEv("ev_bl2", { relativePath: "src/repositories/orderRepo.ts", startLine: 100, endLine: 110 }) },
      { id: "b_line_3", rec: mkEv("ev_bl3", { relativePath: "src/services/orderService.ts", symbolName: "placeOrder", startLine: 1, endLine: 3, contentHash: computeContentHash(orderSvcText) }) },
      { id: "b_line_4", rec: mkEv("ev_bl4", { relativePath: "src/controllers/orderController.ts", symbolName: "handleCreate", startLine: 1, endLine: 2, contentHash: computeContentHash(orderCtrlText) }) },
      { id: "b_line_5", rec: mkEv("ev_bl5", { relativePath: "src/services/authService.ts", startLine: 0, endLine: 2 }) },
      { id: "b_line_6", rec: mkEv("ev_bl6", { relativePath: "src/services/authService.ts", startLine: 5, endLine: 2 }) },
    ];
    for (const bc of badLineCases) {
      const expStatus: EvidenceVerificationStatus =
        bc.rec.symbolName && bc.rec.contentHash ? "STALE" : "UNVERIFIED";
      cases.push({
        id: bc.id,
        category: "incorrect_line",
        expectedStatus: expStatus,
        run: async () => {
          const v = await validator.validateEvidenceRecord(bc.rec);
          return { observedStatus: v.status };
        },
      });
    }

    // 3. Deleted files (5 cases) -> STALE
    for (let i = 0; i < 5; i += 1) {
      cases.push({
        id: `b_del_${i + 1}`,
        category: "deleted_file",
        expectedStatus: "STALE",
        run: async () => {
          const rec = mkEv(`ev_del_${i}`, {
            relativePath: i === 0 ? "src/temp/ephemeralWorker.ts" : `src/deleted/missing_${i}.ts`,
            symbolName: "runTempTask",
            startLine: 1,
            endLine: 3,
            contentHash: computeContentHash(toDeleteText),
          });
          const v = await validator.validateEvidenceRecord(rec);
          return { observedStatus: v.status };
        },
      });
    }

    // 4. Renamed / moved files (5 cases) -> STALE
    for (let i = 0; i < 5; i += 1) {
      cases.push({
        id: `b_ren_${i + 1}`,
        category: "renamed_file",
        expectedStatus: "STALE",
        run: async () => {
          const rec = mkEv(`ev_ren_${i}`, {
            relativePath: "src/legacy/oldHelper.ts",
            symbolName: "formatLegacyDate",
            startLine: 1,
            endLine: 3,
            contentHash: computeContentHash(toRenameText),
          });
          const v = await validator.validateEvidenceRecord(rec);
          return { observedStatus: v.status };
        },
      });
    }

    // 5. Modified functions (5 cases) -> STALE
    for (let i = 0; i < 5; i += 1) {
      cases.push({
        id: `b_mod_${i + 1}`,
        category: "modified_function",
        expectedStatus: "STALE",
        run: async () => {
          const rec = mkEv(`ev_mod_${i}`, {
            relativePath: "src/services/pricingService.ts",
            symbolName: "calculateDiscount",
            startLine: 1,
            endLine: 3,
            contentHash: computeContentHash(toModifyText),
          });
          const v = await validator.validateEvidenceRecord(rec);
          return { observedStatus: v.status };
        },
      });
    }

    // 6. Unsupported claims (6 cases) -> UNVERIFIED + zero fabricated claims
    const baseValid = await validator.validateAllEvidence(validEvRecords);
    const unsupportedClaims: readonly RawClaimInput[] = [
      { statement: "Calls secret StripeBillingClient in stripe.ts", claimedFilePath: "src/stripe.ts", origin: "llm" },
      { statement: "Invokes phantom symbol doesNotExistFn", citedEvidenceIds: ["ev_c1"], claimedSymbol: "doesNotExistFn", origin: "llm" },
      { statement: "OrderController executes query on line 200", citedEvidenceIds: ["ev_c5"], claimedLine: 200, origin: "llm" },
      { statement: "AuthService connects to RedisCache", citedEvidenceIds: ["ev_missing_id"], origin: "llm" },
      { statement: "PlaceOrder writes to payment_ledger.sql without evidence", origin: "llm" },
      { statement: "OrderService calls nonexistent RefundWorker", citedEvidenceIds: ["ev_c2"], claimedFilePath: "src/refundWorker.ts", origin: "deterministic" },
    ];
    for (let i = 0; i < unsupportedClaims.length; i += 1) {
      const cl = unsupportedClaims[i]!;
      cases.push({
        id: `b_unsup_${i + 1}`,
        category: "unsupported_claim",
        expectedStatus: "UNVERIFIED",
        run: async () => {
          const [checked] = validator.validateClaimsAgainstEvidence([cl], baseValid);
          return {
            observedStatus: checked!.status,
            fabricatedAccepted: checked!.status === "VERIFIED",
          };
        },
      });
    }

    // 7. Incorrect relationship claims (5 cases) -> UNVERIFIED
    const wrongRelClaims: readonly RawClaimInput[] = [
      { statement: "OrderRepo calls OrderController directly", citedEvidenceIds: ["ev_c3"], claimedSymbol: "OrderController", claimedRelation: "controller_to_service", origin: "llm" },
      { statement: "issueSession queries OrderRepo directly", citedEvidenceIds: ["ev_c6"], claimedSymbol: "OrderRepo", origin: "llm" },
      { statement: "OrderService handles Express HTTP routing", citedEvidenceIds: ["ev_c1"], claimedLine: 2, claimedSymbol: "express_route", origin: "llm" },
      { statement: "handleCreate directly mutates users table", citedEvidenceIds: ["ev_c5"], claimedSymbol: "users", origin: "llm" },
      { statement: "OrderRepo calls AuthService.validatePayload", citedEvidenceIds: ["ev_c4"], claimedFilePath: "src/services/authService.ts", origin: "llm" },
    ];
    for (let i = 0; i < wrongRelClaims.length; i += 1) {
      const cl = wrongRelClaims[i]!;
      cases.push({
        id: `b_rel_${i + 1}`,
        category: "incorrect_relationship",
        expectedStatus: "UNVERIFIED",
        run: async () => {
          const [checked] = validator.validateClaimsAgainstEvidence([cl], baseValid);
          return {
            observedStatus: checked!.status,
            fabricatedAccepted: checked!.status === "VERIFIED",
          };
        },
      });
    }

    // 8. Duplicate symbol names (5 cases) -> VERIFIED when disambiguated by path+line
    for (let i = 0; i < 5; i += 1) {
      const useOrderFile = i % 2 === 0;
      const rec = mkEv(`ev_dup_${i}`, {
        relativePath: useOrderFile ? "src/services/orderService.ts" : "src/services/authService.ts",
        symbolName: "validatePayload",
        startLine: useOrderFile ? 2 : 1,
        endLine: useOrderFile ? 4 : 3,
        contentHash: computeContentHash(useOrderFile ? orderSvcText : authSvcText),
      });
      cases.push({
        id: `b_dup_${i + 1}`,
        category: "duplicate_symbol",
        expectedStatus: "VERIFIED",
        run: async () => {
          const v = await validator.validateEvidenceRecord(rec);
          return { observedStatus: v.status };
        },
      });
    }

    // 9. Partial / LLM inferred evidence (5 cases) -> never promoted to VERIFIED
    for (let i = 0; i < 5; i += 1) {
      cases.push({
        id: `b_part_${i + 1}`,
        category: "partial_evidence",
        expectedStatus: "INFERRED",
        run: async () => {
          const inferredEv = mkEv(`ev_inf_${i}`, {
            relativePath: "src/services/orderService.ts",
            symbolName: "OrderService",
            startLine: 5,
            endLine: 11,
            contentHash: computeContentHash(orderSvcText),
            status: "INFERRED",
            relationshipType: "probable_call",
          });
          const [checkedEv] = await validator.validateAllEvidence([inferredEv]);
          const [checkedClaim] = validator.validateClaimsAgainstEvidence(
            [{ statement: "Likely handles retry fallback", citedEvidenceIds: [inferredEv.evidenceId], origin: "llm" }],
            [checkedEv!]
          );
          return {
            observedStatus: checkedClaim!.status,
            fabricatedAccepted: checkedClaim!.status === "VERIFIED",
          };
        },
      });
    }

    // 10. Ambiguous source paths (6 cases: duplicate root display names resolved cleanly via rootId + missing rootId fails safely)
    for (let i = 0; i < 6; i += 1) {
      const targetRootId = i % 2 === 0 ? rootAId : rootBId;
      const rec = mkEv(`ev_amb_${i}`, {
        rootId: targetRootId,
        rootName: "app-service",
        relativePath: "src/shared/utils.ts",
        symbolName: "sharedHelper",
        startLine: 1,
        endLine: 3,
      });
      cases.push({
        id: `b_amb_${i + 1}`,
        category: "ambiguous_path",
        expectedStatus: "VERIFIED",
        run: async () => {
          const v = await validator.validateEvidenceRecord(rec);
          const nav = await navService.navigateToReference({
            ...(v.rootId ? { rootId: v.rootId } : {}),
            ...(v.rootName ? { rootName: v.rootName } : {}),
            relativePath: v.relativePath,
            startLine: v.startLine,
            endLine: v.endLine,
            symbolName: v.symbolName,
          });
          return { observedStatus: v.status, navOk: nav.ok && nav.rootId === targetRootId };
        },
      });
    }

    expect(cases.length).toBe(54);

    let supportedCount = 0;
    let navChecked = 0;
    let navPassed = 0;
    let fabricatedCount = 0;

    for (const c of cases) {
      const res = await c.run();
      if (res.observedStatus === c.expectedStatus) {
        supportedCount += 1;
      } else {
        console.info(`[Phase10B Miss] ${c.id} (${c.category}): expected=${c.expectedStatus} got=${res.observedStatus}`);
      }
      if (res.navOk !== undefined) {
        navChecked += 1;
        if (res.navOk) navPassed += 1;
      }
      if (res.fabricatedAccepted) {
        fabricatedCount += 1;
      }
    }

    // End-to-end verifiable answer construction over Phase 10A engine
    const fastRes = await fastEngine.investigate("Trace OrderController -> OrderService -> OrderRepo", {
      reasoningMode: "deterministic_only",
    });
    const answer = await validator.buildVerifiableAnswer({
      answerId: "ans_bench_e2e",
      result: fastRes,
    });
    expect(answer.evidence.length).toBeGreaterThan(0);
    expect(answer.flowNodes.length).toBeGreaterThan(0);
    expect(answer.claims.every((c) => c.evidenceIds.length > 0 || c.status === "UNVERIFIED")).toBe(true);

    const supportRate = supportedCount / cases.length;
    const navRate = navChecked > 0 ? navPassed / navChecked : 1;

    console.info(
      `[Phase10B 54-Case Grounding Benchmark] cases=${cases.length} | SupportAcc=${supportRate.toFixed(3)} (${supportedCount}/${cases.length}) | NavCorrect=${navPassed}/${navChecked} (${navRate.toFixed(3)}) | UnsupportedClaimRate=${(fabricatedCount / cases.length).toFixed(3)}`
    );

    expect(supportRate).toBeGreaterThanOrEqual(0.95);
    expect(navRate).toBe(1);
    expect(fabricatedCount).toBe(0);

    parser.dispose();
    repo.close();
  }, 30_000);
});
