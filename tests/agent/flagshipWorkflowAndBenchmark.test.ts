import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { InvestigationCoordinator } from "../../src/agent/investigationCoordinator.js";
import { ensureAdkSidecarBuilt } from "./ensureSidecar.js";
import { MockModelProvider } from "../../src/agent/modelProviders.js";
import { DEFAULT_LLM_SETTINGS, DEFAULT_SCANNER_SETTINGS } from "../../src/config/settings.js";
import { createLogger } from "../../src/logging/logger.js";
import { CodeParserService } from "../../src/parser/codeParserService.js";
import { HybridRetriever } from "../../src/retrieval/hybridRetriever.js";
import { HiveIndexRepository } from "../../src/storage/hiveIndexRepository.js";
import { PersistentIndexer } from "../../src/storage/persistentIndexer.js";
import { openManagedSqliteDatabase } from "../../src/storage/sqliteDatabase.js";
import { discoverWorkspaceFiles } from "../../src/workspace/workspaceDiscovery.js";

beforeAll(async () => {
  await ensureAdkSidecarBuilt();
});

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) => fs.rm(dir, { recursive: true, force: true }))
  );
});

async function createFullStackCheckoutFixture() {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), "hive-flagship-"));
  tempDirs.push(base);
  const ws = path.join(base, "commerce-app");
  const dbDir = path.join(base, "db");

  const write = async (rel: string, lines: readonly string[]) => {
    const full = path.join(ws, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, lines.join("\n"), "utf8");
  };

  await write("frontend/CheckoutButton.tsx", [
    "import { submitCheckout } from './api/checkoutClient';",
    "export function CheckoutButton({ cartId }: { cartId: string }) {",
    "  const handleCheckoutClick = async () => {",
    "    return submitCheckout(cartId);",
    "  };",
    "  return { label: 'Checkout', onClick: handleCheckoutClick };",
    "}",
  ]);
  await write("frontend/api/checkoutClient.ts", [
    "export async function submitCheckout(cartId: string): Promise<Response> {",
    "  return fetch('/api/checkout', { method: 'POST', body: JSON.stringify({ cartId }) });",
    "}",
  ]);
  await write("backend/routes/checkoutRoutes.ts", [
    "import { CheckoutController } from '../controllers/CheckoutController';",
    "export function registerCheckoutRoutes(router: { post: Function }, ctrl: CheckoutController): void {",
    "  router.post('/api/checkout', (req: { cartId: string }) => ctrl.postCheckout(req.cartId));",
    "}",
  ]);
  await write("backend/controllers/CheckoutController.ts", [
    "import { OrderService } from '../services/OrderService';",
    "export class CheckoutController {",
    "  constructor(private readonly orderService: OrderService) {}",
    "  async postCheckout(cartId: string) {",
    "    return this.orderService.placeOrder(cartId);",
    "  }",
    "}",
  ]);
  await write("backend/services/OrderService.ts", [
    "import { OrderRepository } from '../repositories/OrderRepository';",
    "export class OrderService {",
    "  constructor(private readonly orders: OrderRepository) {}",
    "  async placeOrder(cartId: string) {",
    "    return this.orders.insertOrder(cartId);",
    "  }",
    "}",
  ]);
  await write("backend/repositories/OrderRepository.ts", [
    "export class OrderRepository {",
    "  async insertOrder(cartId: string) {",
    "    const sql = 'INSERT INTO orders (cart_id, status) VALUES (?, ?)';",
    "    return { sql, cartId, status: 'CREATED' };",
    "  }",
    "}",
  ]);

  const logger = createLogger("flagship-test", { write: () => undefined }, "warn");
  const parserService = new CodeParserService({ logger });
  const conn = openManagedSqliteDatabase({ dbPath: path.join(dbDir, "idx.sqlite"), logger });
  const repo = new HiveIndexRepository(conn);
  const indexer = new PersistentIndexer({ repository: repo, parserService, logger });
  const roots = [{ id: "root-commerce", name: "commerce-app", rootPath: ws }];
  const scan = await discoverWorkspaceFiles({ roots, settings: DEFAULT_SCANNER_SETTINGS, logger });
  await indexer.syncWorkspace(roots, scan.files);

  const retriever = new HybridRetriever({
    getRoots: () => roots,
    getScannerSettings: () => DEFAULT_SCANNER_SETTINGS,
    getRepository: () => repo,
    logger,
    baseDistDir: path.resolve("dist"),
  });

  return {
    roots,
    repo,
    retriever,
    logger,
    dispose: () => {
      parserService.dispose();
      repo.close();
    },
  };
}

function buildFlagshipMockTurns() {
  return [
    { toolCalls: [{ name: "searchWorkspace", args: { query: "CheckoutButton handleCheckoutClick" } }] },
    { toolCalls: [{ name: "retrieveImports", args: { relativePath: "frontend/CheckoutButton.tsx" } }] },
    { toolCalls: [{ name: "searchWorkspace", args: { query: "/api/checkout CheckoutController" } }] },
    { toolCalls: [{ name: "retrieveImports", args: { relativePath: "backend/controllers/CheckoutController.ts" } }] },
    { toolCalls: [{ name: "retrieveSnippet", args: { relativePath: "backend/repositories/OrderRepository.ts", startLine: 1, endLine: 6 } }] },
    {
      text: [
        "Checkout flow trace:",
        "1. UI & Handler: `CheckoutButton` (`frontend/CheckoutButton.tsx`:L2-L6) triggers `handleCheckoutClick`.",
        "2. API Request: `submitCheckout` (`frontend/api/checkoutClient.ts`:L1-L3) sends `POST /api/checkout`.",
        "3. Route & Controller: `registerCheckoutRoutes` (`backend/routes/checkoutRoutes.ts`:L3) routes `/api/checkout` to `CheckoutController.postCheckout` (`backend/controllers/CheckoutController.ts`:L4-L6).",
        "4. Service: `OrderService.placeOrder` (`backend/services/OrderService.ts`:L4-L6) delegates to `OrderRepository`.",
        "5. Repository/DB: `OrderRepository.insertOrder` (`backend/repositories/OrderRepository.ts`:L2-L5) executes `INSERT INTO orders`.",
      ].join("\n"),
    },
  ];
}

async function isLocalOllamaReady(endpoint: string, model: string): Promise<boolean> {
  try {
    const res = await fetch(`${endpoint}/api/tags`, { signal: AbortSignal.timeout(1200) });
    if (!res.ok) return false;
    const json = (await res.json()) as { models?: Array<{ name?: string }> };
    return Boolean(json.models?.some((m) => m.name === model));
  } catch {
    return false;
  }
}

describe("Flagship E2E Checkout Trace & Direct vs ADK Evaluation", () => {
  it("completes the React CheckoutButton -> DB flagship trace and compares Direct vs ADK", async () => {
    const ws = await createFullStackCheckoutFixture();
    try {
      const prompt =
        "Trace CheckoutButton -> event handler -> API request -> route/controller -> OrderService -> OrderRepository database insert.";

      const directCoord = new InvestigationCoordinator({
        retriever: ws.retriever,
        getRoots: () => ws.roots,
        getScannerSettings: () => DEFAULT_SCANNER_SETTINGS,
        getLlmSettings: () => ({
          ...DEFAULT_LLM_SETTINGS,
          provider: "mock",
          runtime: "direct",
          maxSteps: 8,
          maxToolCalls: 8,
        }),
        getRepository: () => ws.repo,
        logger: ws.logger,
        baseDistDir: path.resolve("dist"),
        modelProviderOverride: new MockModelProvider(buildFlagshipMockTurns()),
      });

      const adkCoord = new InvestigationCoordinator({
        retriever: ws.retriever,
        getRoots: () => ws.roots,
        getScannerSettings: () => DEFAULT_SCANNER_SETTINGS,
        getLlmSettings: () => ({
          ...DEFAULT_LLM_SETTINGS,
          provider: "mock",
          runtime: "adk",
          maxSteps: 8,
          maxToolCalls: 8,
        }),
        getRepository: () => ws.repo,
        logger: ws.logger,
        baseDistDir: path.resolve("dist"),
        modelProviderOverride: new MockModelProvider(buildFlagshipMockTurns()),
      });

      const rssBefore = Math.round(process.memoryUsage().rss / 1048576);
      const directOut = await directCoord.investigate({ query: prompt, mode: "investigate", runtime: "direct" });
      const adkOut = await adkCoord.investigate({ query: prompt, mode: "investigate", runtime: "adk" });
      const rssAfter = Math.round(process.memoryUsage().rss / 1048576);

      for (const out of [directOut, adkOut]) {
        expect(out.status).toBe("completed");
        expect(out.modelText).toContain("CheckoutButton");
        expect(out.modelText).toContain("/api/checkout");
        expect(out.modelText).toContain("CheckoutController");
        expect(out.modelText).toContain("OrderService");
        expect(out.modelText).toContain("OrderRepository");
        expect(out.evidence.some((e) => e.relativePath === "frontend/CheckoutButton.tsx")).toBe(true);
        expect(out.evidence.some((e) => e.relativePath === "backend/repositories/OrderRepository.ts")).toBe(true);
      }

      const directTools = directOut.steps.filter((s) => s.kind === "tool");
      const adkTools = adkOut.steps.filter((s) => s.kind === "tool");
      expect(directTools).toHaveLength(5);
      expect(adkTools).toHaveLength(5);
      expect(directTools.every((t) => t.status === "completed")).toBe(true);
      expect(adkTools.every((t) => t.status === "completed")).toBe(true);

      console.info(
        `[Phase06 Scripted Flagship Eval] Direct: ${directOut.durationMs}ms (${directTools.length} tools) | ADK Sidecar: ${adkOut.durationMs}ms (${adkTools.length} tools) | Parent RSS delta: ${rssAfter - rssBefore}MB`
      );
    } finally {
      ws.dispose();
    }
  });

  it("compares live local Ollama Direct vs ADK Sidecar when qwen2.5-coder:3b is running", async () => {
    const endpoint = DEFAULT_LLM_SETTINGS.endpoint;
    const model = DEFAULT_LLM_SETTINGS.model;
    const available = await isLocalOllamaReady(endpoint, model);
    if (!available) {
      console.info(`[Phase06 Live Ollama Eval] Skipped (Ollama ${model} not reachable at ${endpoint}).`);
      return;
    }

    const ws = await createFullStackCheckoutFixture();
    try {
      const prompt =
        "Trace CheckoutButton -> submitCheckout -> CheckoutController -> OrderService -> OrderRepository using searchWorkspace and retrieveImports.";

      const directLive = new InvestigationCoordinator({
        retriever: ws.retriever,
        getRoots: () => ws.roots,
        getScannerSettings: () => DEFAULT_SCANNER_SETTINGS,
        getLlmSettings: () => ({
          ...DEFAULT_LLM_SETTINGS,
          provider: "ollama",
          runtime: "direct",
          maxSteps: 5,
          maxToolCalls: 4,
          requestTimeoutMs: 60_000,
        }),
        getRepository: () => ws.repo,
        logger: ws.logger,
        baseDistDir: path.resolve("dist"),
      });

      const adkLive = new InvestigationCoordinator({
        retriever: ws.retriever,
        getRoots: () => ws.roots,
        getScannerSettings: () => DEFAULT_SCANNER_SETTINGS,
        getLlmSettings: () => ({
          ...DEFAULT_LLM_SETTINGS,
          provider: "ollama",
          runtime: "adk",
          maxSteps: 5,
          maxToolCalls: 4,
          requestTimeoutMs: 60_000,
        }),
        getRepository: () => ws.repo,
        logger: ws.logger,
        baseDistDir: path.resolve("dist"),
      });

      const directRes = await directLive.investigate({ query: prompt, mode: "investigate", runtime: "direct" });
      const adkRes = await adkLive.investigate({ query: prompt, mode: "investigate", runtime: "adk" });

      if (directRes.status !== "completed") {
        throw new Error(`Direct Ollama failed: ${directRes.errorMessage}`);
      }
      if (adkRes.status !== "completed") {
        throw new Error(`ADK Sidecar Ollama failed: ${adkRes.errorMessage}`);
      }

      const dTools = directRes.steps.filter((s) => s.kind === "tool");
      const aTools = adkRes.steps.filter((s) => s.kind === "tool");

      console.info(
        `[Phase06 Live Ollama (${model}) Eval]\n` +
          `  Direct Ollama: status=${directRes.status} duration=${directRes.durationMs}ms tools=${dTools.length} evidence=${directRes.evidence.length} answerLen=${directRes.modelText.length}\n` +
          `  ADK Sidecar:   status=${adkRes.status} duration=${adkRes.durationMs}ms tools=${aTools.length} evidence=${adkRes.evidence.length} answerLen=${adkRes.modelText.length}`
      );
    } finally {
      ws.dispose();
    }
  }, 120_000);
});
