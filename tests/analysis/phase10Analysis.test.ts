import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CodebaseAnalyzer } from "../../src/analysis/codebaseAnalyzer.js";
import { DEFAULT_SCANNER_SETTINGS } from "../../src/config/settings.js";
import { PROTOCOL_VERSION, parseWebviewMessage } from "../../src/contracts/messages.js";
import { createStableWorkspaceRootId } from "../../src/extension/vscodeSettings.js";
import { createLogger } from "../../src/logging/logger.js";
import { CodeParserService } from "../../src/parser/codeParserService.js";
import { createDefaultWasmAssetPaths } from "../../src/parser/treeSitterRuntime.js";
import {
  HiveIndexRepository,
  PersistentIndexer,
  openManagedSqliteDatabase,
} from "../../src/storage/index.js";
import type { WorkspaceRoot } from "../../src/workspace/types.js";
import { discoverWorkspaceFiles } from "../../src/workspace/workspaceDiscovery.js";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createSilentLogger() {
  return createLogger("test-p10-analysis", { write: () => undefined }, "debug");
}

afterEach(() => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 10 — Cross-Layer Architecture Tracing, Call Hierarchy, Dependency Graph, Change Impact & Selection Intelligence", () => {
  it("traces React event -> frontend fetch -> Express route -> controller -> service -> SQL repository and computes change impact with tests", async () => {
    const base = createTempDir("hive-p10-ts-");
    const wsDir = path.join(base, "fullstack");
    const dbPath = path.join(base, "hive.sqlite");
    fs.mkdirSync(path.join(wsDir, "src", "client"), { recursive: true });
    fs.mkdirSync(path.join(wsDir, "src", "server", "routes"), { recursive: true });
    fs.mkdirSync(path.join(wsDir, "src", "server", "services"), { recursive: true });
    fs.mkdirSync(path.join(wsDir, "src", "server", "repositories"), { recursive: true });
    fs.mkdirSync(path.join(wsDir, "tests"), { recursive: true });

    fs.writeFileSync(
      path.join(wsDir, "src", "client", "CheckoutButton.tsx"),
      [
        `import React from "react";`,
        `export async function handleCheckout(orderId: string) {`,
        `  return fetch(\`/api/orders/\${orderId}\`, { method: "POST" });`,
        `}`,
        `export function CheckoutButton() {`,
        `  return <button onClick={() => handleCheckout("ord_1")}>Pay</button>;`,
        `}`,
      ].join("\n"),
      "utf8"
    );

    fs.writeFileSync(
      path.join(wsDir, "src", "server", "repositories", "orderRepository.ts"),
      [
        `export class OrderRepository {`,
        `  saveOrder(orderId: string) {`,
        `    const sql = "INSERT INTO orders (id) VALUES ($1)";`,
        `    return { sql, orderId };`,
        `  }`,
        `}`,
      ].join("\n"),
      "utf8"
    );

    fs.writeFileSync(
      path.join(wsDir, "src", "server", "services", "orderService.ts"),
      [
        `import { OrderRepository } from "../repositories/orderRepository";`,
        `export class OrderService {`,
        `  constructor(private readonly repo: OrderRepository) {}`,
        `  placeOrder(orderId: string) {`,
        `    return this.repo.saveOrder(orderId);`,
        `  }`,
        `}`,
      ].join("\n"),
      "utf8"
    );

    fs.writeFileSync(
      path.join(wsDir, "src", "server", "routes", "ordersRouter.ts"),
      [
        `import express from "express";`,
        `import { OrderService } from "../services/orderService";`,
        `import { OrderRepository } from "../repositories/orderRepository";`,
        `const router = express.Router();`,
        `const orderService = new OrderService(new OrderRepository());`,
        `export function createOrderHandler(req: { params: { id: string } }) {`,
        `  return orderService.placeOrder(req.params.id);`,
        `}`,
        `router.post("/api/orders/:id", createOrderHandler);`,
        `export default router;`,
      ].join("\n"),
      "utf8"
    );

    fs.writeFileSync(
      path.join(wsDir, "tests", "orders.test.ts"),
      [
        `import { OrderService } from "../src/server/services/orderService";`,
        `import { OrderRepository } from "../src/server/repositories/orderRepository";`,
        `export function runOrderTest() {`,
        `  const svc = new OrderService(new OrderRepository());`,
        `  return svc.placeOrder("ord_test");`,
        `}`,
      ].join("\n"),
      "utf8"
    );

    const logger = createSilentLogger();
    const root: WorkspaceRoot = {
      id: createStableWorkspaceRootId(wsDir),
      name: "fullstack",
      rootPath: wsDir,
    };
    const conn = openManagedSqliteDatabase({ dbPath, logger });
    const repo = new HiveIndexRepository(conn);
    const parser = new CodeParserService({ logger, assetPaths: createDefaultWasmAssetPaths() });
    const indexer = new PersistentIndexer({ repository: repo, parserService: parser, logger });

    const scan = await discoverWorkspaceFiles({
      roots: [root],
      settings: DEFAULT_SCANNER_SETTINGS,
      logger,
    });
    await indexer.syncWorkspace([root], scan.files);

    const analyzer = new CodebaseAnalyzer({
      getRepository: () => repo,
      getRoots: () => [root],
      logger,
    });

    // 1. Cross-layer trace from UI button -> Express -> Service -> Repository -> DB SQL
    const trace = analyzer.traceFeature("CheckoutButton");
    expect(trace.entryNodes.length).toBeGreaterThan(0);
    expect(trace.hops.some((h) => h.edgeKind === "event_handler")).toBe(true);
    expect(trace.hops.some((h) => h.edgeKind === "frontend_api_call")).toBe(true);
    expect(trace.hops.some((h) => h.edgeKind === "http_route_match")).toBe(true);
    expect(
      trace.hops.some(
        (h) =>
          h.targetRef?.relativePath.includes("ordersRouter.ts") ||
          h.sourceRef.relativePath.includes("ordersRouter.ts")
      )
    ).toBe(true);
    expect(trace.hops.some((h) => h.edgeKind === "database_access")).toBe(true);

    // 2. Call hierarchy on placeOrder
    const hierarchy = analyzer.getCallHierarchy("placeOrder");
    expect(hierarchy.definitions).toHaveLength(1);
    expect(hierarchy.incomingCallers.some((c) => c.relativePath.includes("ordersRouter.ts"))).toBe(
      true
    );
    expect(
      hierarchy.outgoingCallees.some((c) => c.relativePath.includes("orderRepository.ts"))
    ).toBe(true);

    // 3. Import dependency graph on orderRepository.ts (inbound + unresolved express)
    const repoGraph = analyzer.getDependencyGraph("src/server/repositories/orderRepository.ts", 2);
    expect(repoGraph.inboundDependents.some((d) => d.sourcePath.includes("orderService.ts"))).toBe(
      true
    );
    const routerGraph = analyzer.getDependencyGraph("src/server/routes/ordersRouter.ts", 1);
    expect(routerGraph.unresolvedSpecifiers).toContain("express");

    // 4. Change impact on saveOrder (callers + dependents + tests + incomplete external note)
    const impact = analyzer.analyzeChangeImpact("saveOrder");
    expect(impact.targetFiles).toContain("src/server/repositories/orderRepository.ts");
    expect(impact.directCallers.some((c) => c.symbolName === "placeOrder")).toBe(true);
    expect(impact.relevantTests.some((t) => t.testFile === "tests/orders.test.ts")).toBe(true);
    expect(impact.affectedFeatures.some((f) => f.name.includes("/api/orders") || f.layer === "service")).toBe(
      true
    );
    expect(impact.completenessNotes.length).toBeGreaterThan(0);

    // 5. Selected-code intelligence on OrderService.placeOrder lines 4..6
    const selectionAnalysis = analyzer.analyzeSelectedCode({
      rootId: root.id,
      rootName: root.name,
      relativePath: "src/server/services/orderService.ts",
      startLine: 4,
      endLine: 6,
      selectedText: "placeOrder(orderId: string) { return this.repo.saveOrder(orderId); }",
    });
    expect(selectionAnalysis.enclosingSymbols.some((s) => s.symbolName === "placeOrder")).toBe(true);
    expect(selectionAnalysis.callers.length).toBeGreaterThan(0);
    expect(selectionAnalysis.callees.length).toBeGreaterThan(0);
    expect(selectionAnalysis.relevantTests.some((t) => t.testFile === "tests/orders.test.ts")).toBe(
      true
    );

    parser.dispose();
    repo.close();
  });

  it("traces Spring Boot @RestController -> @Service DI -> @Repository JpaRepository -> @Entity & @Query tables", async () => {
    const base = createTempDir("hive-p10-java-");
    const wsDir = path.join(base, "springapp");
    const dbPath = path.join(base, "spring.sqlite");
    fs.mkdirSync(path.join(wsDir, "src", "main", "java", "com", "acme", "clinic"), {
      recursive: true,
    });

    fs.writeFileSync(
      path.join(wsDir, "src", "main", "java", "com", "acme", "clinic", "Owner.java"),
      [
        `package com.acme.clinic;`,
        `@Entity`,
        `@Table(name = "owners")`,
        `public class Owner {`,
        `  private Integer id;`,
        `  private String lastName;`,
        `}`,
      ].join("\n"),
      "utf8"
    );

    fs.writeFileSync(
      path.join(wsDir, "src", "main", "java", "com", "acme", "clinic", "OwnerRepository.java"),
      [
        `package com.acme.clinic;`,
        `@Repository`,
        `public interface OwnerRepository extends JpaRepository<Owner, Integer> {`,
        `  @Query("SELECT o FROM owners o WHERE o.lastName = :name")`,
        `  Owner findByLastName(String name);`,
        `}`,
      ].join("\n"),
      "utf8"
    );

    fs.writeFileSync(
      path.join(wsDir, "src", "main", "java", "com", "acme", "clinic", "OwnerService.java"),
      [
        `package com.acme.clinic;`,
        `@Service`,
        `public class OwnerService {`,
        `  private final OwnerRepository ownerRepository;`,
        `  public Owner findOwnerByName(String name) {`,
        `    return ownerRepository.findByLastName(name);`,
        `  }`,
        `}`,
      ].join("\n"),
      "utf8"
    );

    fs.writeFileSync(
      path.join(wsDir, "src", "main", "java", "com", "acme", "clinic", "OwnerController.java"),
      [
        `package com.acme.clinic;`,
        `@RestController`,
        `@RequestMapping("/api/owners")`,
        `public class OwnerController {`,
        `  private final OwnerService ownerService;`,
        `  @GetMapping("/{lastName}")`,
        `  public Owner getOwner(String lastName) {`,
        `    return ownerService.findOwnerByName(lastName);`,
        `  }`,
        `}`,
      ].join("\n"),
      "utf8"
    );

    const logger = createSilentLogger();
    const root: WorkspaceRoot = {
      id: createStableWorkspaceRootId(wsDir),
      name: "springapp",
      rootPath: wsDir,
    };
    const conn = openManagedSqliteDatabase({ dbPath, logger });
    const repo = new HiveIndexRepository(conn);
    const parser = new CodeParserService({ logger, assetPaths: createDefaultWasmAssetPaths() });
    const indexer = new PersistentIndexer({ repository: repo, parserService: parser, logger });

    const scan = await discoverWorkspaceFiles({
      roots: [root],
      settings: DEFAULT_SCANNER_SETTINGS,
      logger,
    });
    await indexer.syncWorkspace([root], scan.files);

    const nodes = repo.getAllArchitectureNodes();
    expect(
      nodes.some(
        (n) => n.framework === "spring" && n.layer === "controller" && n.routePath === "/api/owners/:param"
      )
    ).toBe(true);
    expect(nodes.some((n) => n.layer === "service" && n.name === "OwnerService")).toBe(true);
    expect(
      nodes.some((n) => n.layer === "repository" && n.name === "OwnerRepository" && n.tableOrEntity === "Owner")
    ).toBe(true);
    expect(nodes.some((n) => n.layer === "entity" && n.tableOrEntity === "owners")).toBe(true);

    const analyzer = new CodebaseAnalyzer({
      getRepository: () => repo,
      getRoots: () => [root],
      logger,
    });

    const trace = analyzer.traceFeature("/api/owners/smith");
    expect(trace.entryNodes.length).toBeGreaterThan(0);
    expect(trace.hops.some((h) => h.edgeKind === "controller_to_service")).toBe(true);
    expect(trace.hops.some((h) => h.edgeKind === "service_to_repository")).toBe(true);
    expect(trace.hops.some((h) => h.edgeKind === "repository_to_entity")).toBe(true);
    expect(trace.hops.some((h) => h.edgeKind === "database_access")).toBe(true);

    const impact = analyzer.analyzeChangeImpact("findByLastName");
    expect(impact.directCallers.some((c) => c.symbolName === "findOwnerByName")).toBe(true);

    parser.dispose();
    repo.close();
  });

  it("validates analysis:* bridge contracts strictly", () => {
    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "analysis:traceFeature",
        payload: { query: "/api/orders" },
      }).ok
    ).toBe(true);
    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "analysis:callHierarchy",
        payload: { symbolName: "" },
      }).ok
    ).toBe(false);
    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "analysis:dependencyGraph",
        payload: { relativePath: "../etc/passwd" },
      }).ok
    ).toBe(false);
    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "analysis:dependencyGraph",
        payload: { relativePath: "src/app.ts", maxDepth: 2 },
      }).ok
    ).toBe(true);
    expect(
      parseWebviewMessage({
        protocolVersion: PROTOCOL_VERSION,
        type: "analysis:analyzeSelection",
      }).ok
    ).toBe(true);
  });
});
