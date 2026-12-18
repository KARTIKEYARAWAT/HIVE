import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MockModelProvider } from "../../src/agent/modelProviders.js";
import {
  CodebaseAnalyzer,
  FastInvestigationEngine,
} from "../../src/analysis/index.js";
import { DEFAULT_SCANNER_SETTINGS } from "../../src/config/settings.js";
import { NavigationService, type EditorNavigationHost } from "../../src/extension/navigationService.js";
import { createStableWorkspaceRootId } from "../../src/extension/vscodeSettings.js";
import { createLogger } from "../../src/logging/logger.js";
import { CodeParserService } from "../../src/parser/codeParserService.js";
import { HybridRetriever } from "../../src/retrieval/hybridRetriever.js";
import {
  HiveIndexRepository,
  PersistentIndexer,
  openManagedSqliteDatabase,
} from "../../src/storage/index.js";
import type { WorkspaceRoot } from "../../src/workspace/types.js";
import { discoverWorkspaceFiles } from "../../src/workspace/workspaceDiscovery.js";

type BenchmarkCategory =
  | "symbol_discovery"
  | "function_usage"
  | "frontend_to_api"
  | "api_to_controller"
  | "controller_to_service"
  | "service_to_repository"
  | "frontend_to_database"
  | "ambiguous"
  | "missing_symbol"
  | "incomplete_path";

interface InvestigationBenchmarkTask {
  readonly id: string;
  readonly category: BenchmarkCategory;
  readonly query: string;
  readonly expectedPaths: readonly string[];
  readonly expectInsufficientOrMissing?: boolean;
  readonly expectAmbiguous?: boolean;
  readonly expectUnverifiedGap?: boolean;
  readonly reasoningMode?: "auto" | "always_when_needed" | "deterministic_only";
}

const tempDirs: string[] = [];

afterEach(() => {
  for (const d of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number((sorted[idx] ?? 0).toFixed(2));
}

function createBenchmarkCorpus(wsDir: string): void {
  const write = (rel: string, lines: readonly string[]) => {
    const full = path.join(wsDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, lines.join("\n"), "utf8");
  };

  // --- Full-Stack React + Express + ORM (Orders, Auth Login, Payments, Profile) ---
  write("src/client/api/httpClient.ts", [
    "export async function postCheckoutApi(cartId: string) {",
    "  return fetch('/api/orders/checkout', { method: 'POST', body: JSON.stringify({ cartId }) });",
    "}",
    "export async function postLoginApi(email: string, password: string) {",
    "  return fetch('/api/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) });",
    "}",
    "export async function postProfileApi(userId: string) {",
    "  return fetch(`/api/users/${userId}/profile`, { method: 'PUT', body: '{}' });",
    "}",
    "export async function callLegacyWebhook() {",
    "  return fetch('/api/unwired-legacy-webhook', { method: 'POST' });",
    "}",
  ]);

  write("src/client/components/PlaceOrderButton.tsx", [
    "import React from 'react';",
    "import { postCheckoutApi } from '../api/httpClient';",
    "export function submitOrderClick(cartId: string) {",
    "  return postCheckoutApi(cartId);",
    "}",
    "export function PlaceOrderButton({ cartId }: { cartId: string }) {",
    "  return <button onClick={() => submitOrderClick(cartId)}>Place Order</button>;",
    "}",
  ]);

  write("src/client/components/LoginForm.tsx", [
    "import React from 'react';",
    "import { postLoginApi } from '../api/httpClient';",
    "export function handleUserLogin(email: string, pw: string) {",
    "  return postLoginApi(email, pw);",
    "}",
    "export function LoginForm() {",
    "  return <form onSubmit={() => handleUserLogin('a@b.c', 'secret')}>Login</form>;",
    "}",
  ]);

  write("src/client/components/ProfileEditor.tsx", [
    "import React from 'react';",
    "import { postProfileApi } from '../api/httpClient';",
    "export function saveUserProfile(userId: string) {",
    "  return postProfileApi(userId);",
    "}",
    "export function ProfileEditor({ userId }: { userId: string }) {",
    "  return <button onClick={() => saveUserProfile(userId)}>Save</button>;",
    "}",
  ]);

  write("src/server/repositories/orderRepository.ts", [
    "export class OrderRepository {",
    "  insertOrderRecord(cartId: string) {",
    "    const sql = 'INSERT INTO orders (cart_id, status) VALUES ($1, $2)';",
    "    return { sql, cartId };",
    "  }",
    "  findOrderById(orderId: string) {",
    "    const sql = 'SELECT id, status FROM orders WHERE id = $1';",
    "    return { sql, orderId };",
    "  }",
    "}",
  ]);

  write("src/server/repositories/userRepository.ts", [
    "export class UserRepository {",
    "  findUserByEmail(email: string) {",
    "    const sql = 'SELECT id, password_hash FROM users WHERE email = $1';",
    "    return { sql, email };",
    "  }",
    "  updateUserProfileRow(userId: string) {",
    "    const sql = 'UPDATE users SET updated_at = NOW() WHERE id = $1';",
    "    return { sql, userId };",
    "  }",
    "}",
  ]);

  write("src/server/services/orderService.ts", [
    "import { OrderRepository } from '../repositories/orderRepository';",
    "export function validatePayload(input: string): boolean {",
    "  return input.trim().length > 0;",
    "}",
    "export class OrderService {",
    "  constructor(private readonly orderRepository: OrderRepository) {}",
    "  placeCustomerOrder(cartId: string) {",
    "    if (!validatePayload(cartId)) return null;",
    "    return this.orderRepository.insertOrderRecord(cartId);",
    "  }",
    "  loadOrderDetails(orderId: string) {",
    "    return this.orderRepository.findOrderById(orderId);",
    "  }",
    "}",
  ]);

  write("src/server/services/authService.ts", [
    "import { UserRepository } from '../repositories/userRepository';",
    "export function validatePayload(token: string): boolean {",
    "  return token.length >= 6;",
    "}",
    "export class AuthService {",
    "  constructor(private readonly userRepository: UserRepository) {}",
    "  authenticateUser(email: string, password: string) {",
    "    if (!validatePayload(password)) return null;",
    "    return this.userRepository.findUserByEmail(email);",
    "  }",
    "  saveProfileSettings(userId: string) {",
    "    return this.userRepository.updateUserProfileRow(userId);",
    "  }",
    "}",
  ]);

  write("src/server/controllers/orderController.ts", [
    "import { OrderService } from '../services/orderService';",
    "export class OrderController {",
    "  constructor(private readonly orderService: OrderService) {}",
    "  createOrder(req: { cartId: string }) {",
    "    return this.orderService.placeCustomerOrder(req.cartId);",
    "  }",
    "  getOrder(req: { id: string }) {",
    "    return this.orderService.loadOrderDetails(req.id);",
    "  }",
    "}",
  ]);

  write("src/server/controllers/authController.ts", [
    "import { AuthService } from '../services/authService';",
    "export class AuthController {",
    "  constructor(private readonly authService: AuthService) {}",
    "  loginUser(req: { email: string; password: string }) {",
    "    return this.authService.authenticateUser(req.email, req.password);",
    "  }",
    "  updateProfile(req: { userId: string }) {",
    "    return this.authService.saveProfileSettings(req.userId);",
    "  }",
    "}",
  ]);

  write("src/server/routes/appRoutes.ts", [
    "import express from 'express';",
    "import { OrderController } from '../controllers/orderController';",
    "import { AuthController } from '../controllers/authController';",
    "import { OrderService } from '../services/orderService';",
    "import { AuthService } from '../services/authService';",
    "import { OrderRepository } from '../repositories/orderRepository';",
    "import { UserRepository } from '../repositories/userRepository';",
    "const router = express.Router();",
    "const orderController = new OrderController(new OrderService(new OrderRepository()));",
    "const authController = new AuthController(new AuthService(new UserRepository()));",
    "export function mountApiRoutes() {",
    "  router.post('/api/orders/checkout', orderController.createOrder);",
    "  router.post('/api/auth/login', authController.loginUser);",
    "  router.put('/api/users/:id/profile', authController.updateProfile);",
    "  return router;",
    "}",
  ]);

  write("src/server/services/dynamicDispatchHelper.ts", [
    "export function runDynamicHook(registry: Record<string, () => unknown>, key: string) {",
    "  return registry[key]?.();",
    "}",
  ]);

  // --- Java Spring Boot (Owners, Pets, Visits) ---
  write("src/main/java/com/acme/clinic/Owner.java", [
    "package com.acme.clinic;",
    "@Entity",
    "@Table(name = \"owners\")",
    "public class Owner {",
    "  private Integer id;",
    "  private String lastName;",
    "}",
  ]);

  write("src/main/java/com/acme/clinic/Visit.java", [
    "package com.acme.clinic;",
    "@Entity",
    "@Table(name = \"visits\")",
    "public class Visit {",
    "  private Integer id;",
    "  private String description;",
    "}",
  ]);

  write("src/main/java/com/acme/clinic/OwnerRepository.java", [
    "package com.acme.clinic;",
    "@Repository",
    "public interface OwnerRepository extends JpaRepository<Owner, Integer> {",
    "  @Query(\"SELECT o FROM owners o WHERE o.lastName = :name\")",
    "  Owner findOwnerByLastName(String name);",
    "}",
  ]);

  write("src/main/java/com/acme/clinic/VisitRepository.java", [
    "package com.acme.clinic;",
    "@Repository",
    "public interface VisitRepository extends JpaRepository<Visit, Integer> {",
    "  @Query(\"SELECT v FROM visits v WHERE v.id = :visitId\")",
    "  Visit findVisitById(Integer visitId);",
    "}",
  ]);

  write("src/main/java/com/acme/clinic/OwnerService.java", [
    "package com.acme.clinic;",
    "@Service",
    "public class OwnerService {",
    "  private final OwnerRepository ownerRepository;",
    "  public Owner fetchOwner(String name) {",
    "    return ownerRepository.findOwnerByLastName(name);",
    "  }",
    "}",
  ]);

  write("src/main/java/com/acme/clinic/VisitService.java", [
    "package com.acme.clinic;",
    "@Service",
    "public class VisitService {",
    "  private final VisitRepository visitRepository;",
    "  public Visit fetchVisit(Integer id) {",
    "    return visitRepository.findVisitById(id);",
    "  }",
    "}",
  ]);

  write("src/main/java/com/acme/clinic/OwnerController.java", [
    "package com.acme.clinic;",
    "@RestController",
    "@RequestMapping(\"/api/clinic/owners\")",
    "public class OwnerController {",
    "  private final OwnerService ownerService;",
    "  @GetMapping(\"/{lastName}\")",
    "  public Owner getClinicOwner(String lastName) {",
    "    return ownerService.fetchOwner(lastName);",
    "  }",
    "}",
  ]);

  write("src/main/java/com/acme/clinic/VisitController.java", [
    "package com.acme.clinic;",
    "@RestController",
    "@RequestMapping(\"/api/clinic/visits\")",
    "public class VisitController {",
    "  private final VisitService visitService;",
    "  @GetMapping(\"/{visitId}\")",
    "  public Visit getClinicVisit(Integer visitId) {",
    "    return visitService.fetchVisit(visitId);",
    "  }",
    "}",
  ]);
}

// 54 reproducible investigation tasks spanning all 10 required categories
const BENCHMARK_TASKS: readonly InvestigationBenchmarkTask[] = [
  // 1. Symbol discovery (6)
  { id: "t01", category: "symbol_discovery", query: "PlaceOrderButton", expectedPaths: ["src/client/components/PlaceOrderButton.tsx"] },
  { id: "t02", category: "symbol_discovery", query: "find symbol OrderService", expectedPaths: ["src/server/services/orderService.ts"] },
  { id: "t03", category: "symbol_discovery", query: "where is AuthController defined", expectedPaths: ["src/server/controllers/authController.ts"] },
  { id: "t04", category: "symbol_discovery", query: "OwnerRepository", expectedPaths: ["src/main/java/com/acme/clinic/OwnerRepository.java"] },
  { id: "t05", category: "symbol_discovery", query: "find symbol VisitController", expectedPaths: ["src/main/java/com/acme/clinic/VisitController.java"] },
  { id: "t06", category: "symbol_discovery", query: "UserRepository", expectedPaths: ["src/server/repositories/userRepository.ts"] },

  // 2. Function usage discovery (6)
  { id: "t07", category: "function_usage", query: "where is insertOrderRecord called", expectedPaths: ["src/server/services/orderService.ts"] },
  { id: "t08", category: "function_usage", query: "callers of placeCustomerOrder", expectedPaths: ["src/server/controllers/orderController.ts"] },
  { id: "t09", category: "function_usage", query: "find usages of authenticateUser", expectedPaths: ["src/server/controllers/authController.ts"] },
  { id: "t10", category: "function_usage", query: "where is findUserByEmail called", expectedPaths: ["src/server/services/authService.ts"] },
  { id: "t11", category: "function_usage", query: "who calls findOwnerByLastName", expectedPaths: ["src/main/java/com/acme/clinic/OwnerService.java"] },
  { id: "t12", category: "function_usage", query: "where is fetchVisit called", expectedPaths: ["src/main/java/com/acme/clinic/VisitController.java"] },

  // 3. Frontend-to-API tracing (6)
  { id: "t13", category: "frontend_to_api", query: "which backend API is connected to PlaceOrderButton", expectedPaths: ["src/client/components/PlaceOrderButton.tsx", "src/client/api/httpClient.ts", "src/server/routes/appRoutes.ts"] },
  { id: "t14", category: "frontend_to_api", query: "which backend API is connected to LoginForm", expectedPaths: ["src/client/components/LoginForm.tsx", "src/client/api/httpClient.ts", "src/server/routes/appRoutes.ts"] },
  { id: "t15", category: "frontend_to_api", query: "which API endpoint is connected to ProfileEditor", expectedPaths: ["src/client/components/ProfileEditor.tsx", "src/client/api/httpClient.ts", "src/server/routes/appRoutes.ts"] },
  { id: "t16", category: "frontend_to_api", query: "trace submitOrderClick to backend API route", expectedPaths: ["src/client/components/PlaceOrderButton.tsx", "src/client/api/httpClient.ts"] },
  { id: "t17", category: "frontend_to_api", query: "trace handleUserLogin to backend endpoint", expectedPaths: ["src/client/components/LoginForm.tsx", "src/client/api/httpClient.ts"] },
  { id: "t18", category: "frontend_to_api", query: "connect frontend saveUserProfile button to route", expectedPaths: ["src/client/components/ProfileEditor.tsx", "src/client/api/httpClient.ts"] },

  // 4. API-to-controller tracing (6)
  { id: "t19", category: "api_to_controller", query: "what happens after /api/orders/checkout receives a request", expectedPaths: ["src/server/routes/appRoutes.ts", "src/server/controllers/orderController.ts"], reasoningMode: "always_when_needed" },
  { id: "t20", category: "api_to_controller", query: "which controller handles /api/auth/login", expectedPaths: ["src/server/routes/appRoutes.ts", "src/server/controllers/authController.ts"] },
  { id: "t21", category: "api_to_controller", query: "which controller handles PUT /api/users/:id/profile", expectedPaths: ["src/server/routes/appRoutes.ts", "src/server/controllers/authController.ts"] },
  { id: "t22", category: "api_to_controller", query: "which Spring controller receives /api/clinic/owners/{lastName}", expectedPaths: ["src/main/java/com/acme/clinic/OwnerController.java"] },
  { id: "t23", category: "api_to_controller", query: "what controller handles /api/clinic/visits/{visitId}", expectedPaths: ["src/main/java/com/acme/clinic/VisitController.java"] },
  { id: "t24", category: "api_to_controller", query: "explain what happens after POST /api/auth/login receives a request", expectedPaths: ["src/server/routes/appRoutes.ts", "src/server/controllers/authController.ts"] },

  // 5. Controller-to-service tracing (5)
  { id: "t25", category: "controller_to_service", query: "which service does OrderController call", expectedPaths: ["src/server/controllers/orderController.ts", "src/server/services/orderService.ts"] },
  { id: "t26", category: "controller_to_service", query: "trace AuthController -> AuthService", expectedPaths: ["src/server/controllers/authController.ts", "src/server/services/authService.ts"] },
  { id: "t27", category: "controller_to_service", query: "which service does OwnerController use", expectedPaths: ["src/main/java/com/acme/clinic/OwnerController.java", "src/main/java/com/acme/clinic/OwnerService.java"] },
  { id: "t28", category: "controller_to_service", query: "which service does VisitController invoke", expectedPaths: ["src/main/java/com/acme/clinic/VisitController.java", "src/main/java/com/acme/clinic/VisitService.java"] },
  { id: "t29", category: "controller_to_service", query: "OrderController service dependency flow", expectedPaths: ["src/server/controllers/orderController.ts", "src/server/services/orderService.ts"] },

  // 6. Service-to-repository tracing (5)
  { id: "t30", category: "service_to_repository", query: "which repository does OrderService use", expectedPaths: ["src/server/services/orderService.ts", "src/server/repositories/orderRepository.ts"] },
  { id: "t31", category: "service_to_repository", query: "which repository does AuthService call for database", expectedPaths: ["src/server/services/authService.ts", "src/server/repositories/userRepository.ts"] },
  { id: "t32", category: "service_to_repository", query: "which repository does OwnerService query", expectedPaths: ["src/main/java/com/acme/clinic/OwnerService.java", "src/main/java/com/acme/clinic/OwnerRepository.java"] },
  { id: "t33", category: "service_to_repository", query: "which repository does VisitService call", expectedPaths: ["src/main/java/com/acme/clinic/VisitService.java", "src/main/java/com/acme/clinic/VisitRepository.java"] },
  { id: "t34", category: "service_to_repository", query: "trace AuthService -> UserRepository database table", expectedPaths: ["src/server/services/authService.ts", "src/server/repositories/userRepository.ts"] },

  // 7. Complete frontend-to-database tracing (6)
  { id: "t35", category: "frontend_to_database", query: "Trace PlaceOrderButton to the database", expectedPaths: ["src/client/components/PlaceOrderButton.tsx", "src/server/routes/appRoutes.ts", "src/server/repositories/orderRepository.ts"], reasoningMode: "always_when_needed" },
  { id: "t36", category: "frontend_to_database", query: "How does user login work from LoginForm to database?", expectedPaths: ["src/client/components/LoginForm.tsx", "src/server/routes/appRoutes.ts", "src/server/repositories/userRepository.ts"] },
  { id: "t37", category: "frontend_to_database", query: "Trace ProfileEditor button to database update", expectedPaths: ["src/client/components/ProfileEditor.tsx", "src/server/routes/appRoutes.ts", "src/server/repositories/userRepository.ts"] },
  { id: "t38", category: "frontend_to_database", query: "Trace PlaceOrderButton -> checkout -> orderRepository", expectedPaths: ["src/client/components/PlaceOrderButton.tsx", "src/server/controllers/orderController.ts", "src/server/repositories/orderRepository.ts"] },
  { id: "t39", category: "frontend_to_database", query: "Trace OwnerController -> OwnerService -> OwnerRepository -> Owner", expectedPaths: ["src/main/java/com/acme/clinic/OwnerController.java", "src/main/java/com/acme/clinic/OwnerService.java", "src/main/java/com/acme/clinic/OwnerRepository.java", "src/main/java/com/acme/clinic/Owner.java"] },
  { id: "t40", category: "frontend_to_database", query: "Trace VisitController -> VisitService -> VisitRepository -> Visit", expectedPaths: ["src/main/java/com/acme/clinic/VisitController.java", "src/main/java/com/acme/clinic/VisitService.java", "src/main/java/com/acme/clinic/VisitRepository.java", "src/main/java/com/acme/clinic/Visit.java"] },

  // 8. Ambiguous relationships (5)
  { id: "t41", category: "ambiguous", query: "validatePayload", expectedPaths: ["src/server/services/orderService.ts", "src/server/services/authService.ts"], expectAmbiguous: true },
  { id: "t42", category: "ambiguous", query: "where is validatePayload called", expectedPaths: ["src/server/services/orderService.ts", "src/server/services/authService.ts"], expectAmbiguous: true },
  { id: "t43", category: "ambiguous", query: "find symbol validatePayload", expectedPaths: ["src/server/services/orderService.ts", "src/server/services/authService.ts"], expectAmbiguous: true },
  { id: "t44", category: "ambiguous", query: "change impact of validatePayload", expectedPaths: ["src/server/services/orderService.ts", "src/server/services/authService.ts"], expectAmbiguous: true },
  { id: "t45", category: "ambiguous", query: "callers of validatePayload", expectedPaths: ["src/server/services/orderService.ts", "src/server/services/authService.ts"], expectAmbiguous: true },

  // 9. Missing symbols (5)
  { id: "t46", category: "missing_symbol", query: "QuantumGraphBillingResolver", expectedPaths: [], expectInsufficientOrMissing: true },
  { id: "t47", category: "missing_symbol", query: "find symbol NonExistentInventorySaga", expectedPaths: [], expectInsufficientOrMissing: true },
  { id: "t48", category: "missing_symbol", query: "where is KafkaOffsetCommitHook called", expectedPaths: [], expectInsufficientOrMissing: true },
  { id: "t49", category: "missing_symbol", query: "RedisDistributedLockManager", expectedPaths: [], expectInsufficientOrMissing: true },
  { id: "t50", category: "missing_symbol", query: "GraphQLFederationGatewayRouter", expectedPaths: [], expectInsufficientOrMissing: true },

  // 10. Incomplete call paths (4)
  { id: "t51", category: "incomplete_path", query: "which backend API is connected to callLegacyWebhook", expectedPaths: ["src/client/api/httpClient.ts"], expectUnverifiedGap: true },
  { id: "t52", category: "incomplete_path", query: "trace runDynamicHook call path", expectedPaths: ["src/server/services/dynamicDispatchHelper.ts"], expectUnverifiedGap: true },
  { id: "t53", category: "incomplete_path", query: "which backend route matches /api/unwired-legacy-webhook", expectedPaths: ["src/client/api/httpClient.ts"], expectUnverifiedGap: true },
  { id: "t54", category: "incomplete_path", query: "where is runDynamicHook called", expectedPaths: ["src/server/services/dynamicDispatchHelper.ts"], expectUnverifiedGap: true },
];

describe("Phase 10A — Reproducible 54-Task Cross-Layer Benchmark & Cold/Warm Latency Gate", () => {
  it("evaluates >= 50 tasks across all 10 categories with measured before/after cold/warm latencies", async () => {
    expect(BENCHMARK_TASKS.length).toBeGreaterThanOrEqual(50);

    const base = fs.mkdtempSync(path.join(os.tmpdir(), "hive-p10a-bench-"));
    tempDirs.push(base);
    const wsDir = path.join(base, "app");
    const dbPath = path.join(base, "bench.sqlite");
    createBenchmarkCorpus(wsDir);

    const logger = createLogger("p10a-bench", { write: () => undefined }, "warn");
    const roots: WorkspaceRoot[] = [
      { id: createStableWorkspaceRootId(wsDir), name: "bench-app", rootPath: wsDir },
    ];
    const conn = openManagedSqliteDatabase({ dbPath, logger });
    const repo = new HiveIndexRepository(conn);
    const parser = new CodeParserService({ logger });
    const indexer = new PersistentIndexer({ repository: repo, parserService: parser, logger });
    const scan = await discoverWorkspaceFiles({ roots, settings: DEFAULT_SCANNER_SETTINGS, logger });
    await indexer.syncWorkspace(roots, scan.files);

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
    const mockProvider = new MockModelProvider([
      {
        text: "Grounded summary based strictly on traced source files and line ranges.",
      },
      {
        text: "Grounded summary of controller to service flow.",
      },
      {
        text: "Grounded summary of PlaceOrderButton to database repository.",
      },
      {
        text: "Grounded summary of LoginForm to UserRepository.",
      },
      {
        text: "Grounded summary of POST /api/auth/login controller flow.",
      },
    ]);

    const engine = new FastInvestigationEngine({
      analyzer,
      retriever,
      getRepository: () => repo,
      getRoots: () => roots,
      getModelProvider: () => mockProvider,
      logger,
    });

    // 1. Measure BEFORE (uncached SQLite full scan) vs AFTER (warmed cached symbol lookup)
    // First measure cold uncached lookup latency on fresh repository queries, then hydrate snapshot and measure warm cached lookups.
    const beforeUncachedSymbolMs: number[] = [];
    const afterCachedSymbolMs: number[] = [];
    const symbolQueries = ["PlaceOrderButton", "OrderService", "AuthController", "OwnerRepository", "UserRepository", "VisitService"];
    for (let round = 0; round < 3; round += 1) {
      for (const sym of symbolQueries) {
        const t0 = Number(process.hrtime.bigint()) / 1_000_000;
        const rows = repo.findSymbolsByName(sym, 25);
        expect(rows.length).toBeGreaterThan(0);
        beforeUncachedSymbolMs.push(Number(process.hrtime.bigint()) / 1_000_000 - t0);
      }
    }
    // Hydrate cached index snapshot once (warm state) and measure cached symbol lookup p95
    repo.getIndexSnapshot();
    for (let round = 0; round < 3; round += 1) {
      for (const sym of symbolQueries) {
        const t1 = Number(process.hrtime.bigint()) / 1_000_000;
        const fastRows = repo.findSymbolsByNameFast(sym, 25);
        expect(fastRows.length).toBeGreaterThan(0);
        afterCachedSymbolMs.push(Number(process.hrtime.bigint()) / 1_000_000 - t1);
      }
    }

    // 2. Measure COLD vs WARM investigation latencies across the 54 tasks
    const indexedFileSet = new Set(repo.getAllFiles().map((f) => f.relativePath));
    const coldRetrievalLatencies: number[] = [];
    const coldFirstResultLatencies: number[] = [];
    const warmLatencies: number[] = [];
    const indexedSearchLatencies: number[] = [];

    let exactPathHits = 0;
    let partialPathHits = 0;
    let totalPositive = 0;
    let unsupportedRelationships = 0;
    let missingCorrect = 0;
    let totalMissing = 0;
    let ambiguousCorrect = 0;
    let totalAmbiguous = 0;
    let incompleteGapCorrect = 0;
    let totalIncomplete = 0;
    let totalModelCalls = 0;
    let totalLlmTokens = 0;
    let totalRetrievalOps = 0;

    for (const task of BENCHMARK_TASKS) {
      // Cold execution
      const coldRes = await engine.investigate(task.query, {
        bypassCache: true,
        skipFallbackRipgrep: true,
        reasoningMode: task.reasoningMode ?? "auto",
      });
      coldRetrievalLatencies.push(coldRes.metrics.retrievalLatencyMs);
      coldFirstResultLatencies.push(coldRes.metrics.firstResultLatencyMs);
      totalModelCalls += coldRes.metrics.modelCallsCount;
      totalLlmTokens += coldRes.metrics.llmPromptTokens + coldRes.metrics.llmCompletionTokens;
      totalRetrievalOps += coldRes.metrics.retrievalOpsCount;

      if (task.category === "symbol_discovery" || task.category === "function_usage") {
        indexedSearchLatencies.push(coldRes.metrics.retrievalLatencyMs);
      }

      // Verify zero fabricated files outside workspace index
      for (const loc of coldRes.locations) {
        if (!indexedFileSet.has(loc.relativePath)) {
          unsupportedRelationships += 1;
        }
      }

      const returnedFiles = new Set<string>([
        ...coldRes.locations.map((l) => l.relativePath),
        ...coldRes.contextBundle.items.map((i) => i.relativePath),
      ]);

      if (task.expectInsufficientOrMissing) {
        totalMissing += 1;
        if (coldRes.insufficientEvidence) {
          missingCorrect += 1;
        } else {
          unsupportedRelationships += 1;
        }
      } else {
        totalPositive += 1;
        const hits = task.expectedPaths.filter((p) => returnedFiles.has(p)).length;
        if (hits === task.expectedPaths.length) {
          exactPathHits += 1;
          partialPathHits += 1;
        } else if (hits > 0) {
          partialPathHits += 1;
        }
      }

      if (task.expectAmbiguous) {
        totalAmbiguous += 1;
        if (coldRes.ambiguousMatches.length > 0 || returnedFiles.size >= 2) {
          ambiguousCorrect += 1;
        }
      }

      if (task.expectUnverifiedGap) {
        totalIncomplete += 1;
        const hasGap =
          coldRes.unverifiedGaps.length > 0 ||
          coldRes.traceHops.some((h) => h.certainty === "unverified");
        if (hasGap) {
          incompleteGapCorrect += 1;
        } else {
          console.info(
            `  [Gap Miss] ${task.id} "${task.query}" intent=${coldRes.plan.intent} entries=${coldRes.featureTrace?.entryNodes.length ?? 0} hops=${coldRes.traceHops.length} gaps=${JSON.stringify(coldRes.unverifiedGaps)} chNotes=${JSON.stringify(coldRes.callHierarchy?.incompleteNotes ?? [])}`
          );
        }
      }

      // Warm execution (run once to populate LRU cache then measure warm read)
      await engine.investigate(task.query, {
        skipFallbackRipgrep: true,
        reasoningMode: "deterministic_only",
      });
      const warmRes = await engine.investigate(task.query, {
        skipFallbackRipgrep: true,
        reasoningMode: "deterministic_only",
      });
      warmLatencies.push(warmRes.metrics.totalLatencyMs);
    }

    // 3. Measure navigation & search+open latency against mock EditorNavigationHost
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
    const navLatencies: number[] = [];
    const searchAndOpenLatencies: number[] = [];
    for (const q of ["OrderService", "AuthController", "OwnerRepository", "PlaceOrderButton", "UserRepository"]) {
      const tSearch = Number(process.hrtime.bigint()) / 1_000_000;
      const inv = await engine.investigate(q, { reasoningMode: "deterministic_only" });
      const ref = inv.locations[0]!;
      const tNav = Number(process.hrtime.bigint()) / 1_000_000;
      const outcome = await navService.navigateToReference(ref);
      const now = Number(process.hrtime.bigint()) / 1_000_000;
      expect(outcome.ok).toBe(true);
      navLatencies.push(now - tNav);
      searchAndOpenLatencies.push(now - tSearch);
    }

    const exactAcc = exactPathHits / totalPositive;
    const partialAcc = partialPathHits / totalPositive;
    const unsupportedRate = unsupportedRelationships / BENCHMARK_TASKS.length;

    console.info(
      `[Phase10A 54-Task Benchmark] tasks=${BENCHMARK_TASKS.length} | ExactPathAcc=${exactAcc.toFixed(3)} (${exactPathHits}/${totalPositive}) | PartialPathAcc=${partialAcc.toFixed(3)} (${partialPathHits}/${totalPositive}) | MissingDet=${missingCorrect}/${totalMissing} | AmbiguousDet=${ambiguousCorrect}/${totalAmbiguous} | GapDet=${incompleteGapCorrect}/${totalIncomplete} | UnsupportedRate=${unsupportedRate.toFixed(3)} | RetrievalOps=${totalRetrievalOps} | ModelCalls=${totalModelCalls} | LlmTokens=${totalLlmTokens}`
    );
    console.info(
      `[Phase10A Latency Before/After] UncachedSQLiteSym p95=${percentile(beforeUncachedSymbolMs, 95)}ms | CachedSym p95=${percentile(afterCachedSymbolMs, 95)}ms | IndexedSearch p95=${percentile(indexedSearchLatencies, 95)}ms | ColdRetrieval p95=${percentile(coldRetrievalLatencies, 95)}ms | ColdFirstResult p95=${percentile(coldFirstResultLatencies, 95)}ms | WarmCache p95=${percentile(warmLatencies, 95)}ms | Nav p95=${percentile(navLatencies, 95)}ms | Search+Open p95=${percentile(searchAndOpenLatencies, 95)}ms`
    );

    // 4. Measure Before (uncached SQLite table reads per call) vs After (warm snapshot) for CodebaseAnalyzer
    const analyzerBeforeMs: number[] = [];
    const analyzerAfterMs: number[] = [];
    const traceQueries = ["PlaceOrderButton", "LoginForm", "OwnerController", "VisitController"];
    for (let r = 0; r < 3; r += 1) {
      for (const q of traceQueries) {
        repo.invalidateSnapshotCache();
        const tb = Number(process.hrtime.bigint()) / 1_000_000;
        analyzer.traceFeature(q);
        analyzer.analyzeChangeImpact("OrderService");
        analyzerBeforeMs.push(Number(process.hrtime.bigint()) / 1_000_000 - tb);
      }
    }
    repo.getIndexSnapshot();
    for (let r = 0; r < 3; r += 1) {
      for (const q of traceQueries) {
        const ta = Number(process.hrtime.bigint()) / 1_000_000;
        analyzer.traceFeature(q);
        analyzer.analyzeChangeImpact("OrderService");
        analyzerAfterMs.push(Number(process.hrtime.bigint()) / 1_000_000 - ta);
      }
    }
    console.info(
      `[Phase10A Analyzer Before/After] UncachedTrace+Impact p95=${percentile(analyzerBeforeMs, 95)}ms -> WarmSnapshotTrace+Impact p95=${percentile(analyzerAfterMs, 95)}ms`
    );

    expect(exactAcc).toBeGreaterThanOrEqual(0.85);
    expect(partialAcc).toBeGreaterThanOrEqual(0.95);
    expect(missingCorrect).toBe(totalMissing);
    expect(ambiguousCorrect).toBe(totalAmbiguous);
    expect(incompleteGapCorrect).toBe(totalIncomplete);
    expect(unsupportedRate).toBe(0);

    // Performance targets (Section 6)
    expect(percentile(afterCachedSymbolMs, 95)).toBeLessThan(20);
    expect(percentile(indexedSearchLatencies, 95)).toBeLessThan(50);
    expect(percentile(navLatencies, 95)).toBeLessThan(150);
    expect(percentile(searchAndOpenLatencies, 95)).toBeLessThan(300);
    expect(percentile(coldFirstResultLatencies, 95)).toBeLessThan(300);

    parser.dispose();
    repo.close();
  }, 45_000);
});
