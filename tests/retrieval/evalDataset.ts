import type { EvalQueryCase } from "./evalMetrics.js";

export type RetrievalEvalCase = EvalQueryCase;

export const EVALUATION_CORPUS_FILES: Readonly<Record<string, string>> = {
  "src/auth/sessionManager.ts": [
    'import { verifyJwtToken } from "./jwtCodec";',
    'import { AuditLogger } from "../logging/auditLogger";',
    "export interface SessionRecord {",
    "  sessionId: string;",
    "  userId: string;",
    "}",
    "export class SessionManager {",
    "  private audit = new AuditLogger();",
    "  createSession(token: string): SessionRecord | null {",
    "    if (!verifyJwtToken(token)) return null;",
    "    this.audit.recordEvent('session_created');",
    "    return { sessionId: 's1', userId: 'u1' };",
    "  }",
    "  revokeSession(sessionId: string): boolean {",
    "    return sessionId.length > 0;",
    "  }",
    "}",
  ].join("\n"),

  "src/auth/jwtCodec.ts": [
    'export const JWT_SIGNATURE_HEADER = "X-HIVE-JWT-SIG";',
    "export function signJwtPayload(userId: string): string {",
    "  return `tok_${userId}`;",
    "}",
    "export function verifyJwtToken(token: string): boolean {",
    "  return token.startsWith('tok_');",
    "}",
  ].join("\n"),

  "src/logging/auditLogger.ts": [
    "export interface LogSink {",
    "  write(line: string): void;",
    "}",
    "export class AuditLogger implements LogSink {",
    "  write(line: string): void { void line; }",
    "  recordEvent(eventName: string): void {",
    "    this.write(eventName);",
    "  }",
    "}",
  ].join("\n"),

  "src/billing/invoiceCalculator.ts": [
    "export type CurrencyCode = 'USD' | 'EUR' | 'INR';",
    "export function calculateTaxAmount(subtotal: number, rate: number): number {",
    "  return Math.round(subtotal * rate * 100) / 100;",
    "}",
    "export class InvoiceCalculator {",
    "  computeGrandTotal(subtotal: number, taxRate: number): number {",
    "    return subtotal + calculateTaxAmount(subtotal, taxRate);",
    "  }",
    "}",
  ].join("\n"),

  "src/ui/BillingSummaryPanel.tsx": [
    'import { calculateTaxAmount } from "../billing/invoiceCalculator";',
    "export interface BillingSummaryProps { subtotal: number; rate: number; }",
    "export const BillingSummaryPanel = ({ subtotal, rate }: BillingSummaryProps) => {",
    "  const tax = calculateTaxAmount(subtotal, rate);",
    "  return <div>{tax}</div>;",
    "};",
  ].join("\n"),

  "src/legacy/csvExporter.js": [
    "export function exportRowsToCsv(rows) {",
    "  return rows.map((r) => r.join(',')).join('\\n');",
    "}",
  ].join("\n"),

  "services/ml/embedding_cache.py": [
    "class LocalEmbeddingCache:",
    "    def lookup_vector(self, cache_key: str):",
    "        return None",
    "",
    "def normalize_whitespace(raw_text: str) -> str:",
    "    return ' '.join(raw_text.split())",
  ].join("\n"),

  "services/ml/chunk_pipeline.py": [
    "from .embedding_cache import normalize_whitespace",
    "def build_code_chunks(source_text: str) -> list:",
    "    cleaned = normalize_whitespace(source_text)",
    "    return [cleaned]",
  ].join("\n"),

  "backend/com/acme/orders/OrderRepository.java": [
    "package com.acme.orders;",
    "public interface OrderRepository {",
    "  void persistOrder(String orderId);",
    "}",
  ].join("\n"),

  "backend/com/acme/orders/OrderController.java": [
    "package com.acme.orders;",
    "import com.acme.orders.OrderRepository;",
    "public class OrderController implements OrderRepository {",
    "  public void persistOrder(String orderId) {",
    "    validateOrderIdentifier(orderId);",
    "  }",
    "  private boolean validateOrderIdentifier(String orderId) {",
    "    return orderId != null && !orderId.isEmpty();",
    "  }",
    "}",
  ].join("\n"),

  "src/config/featureFlags.ts": [
    "export enum FeatureFlag {",
    "  HybridSearch = 'HYBRID_SEARCH',",
    "  LocalCache = 'LOCAL_CACHE',",
    "}",
    "export function isFeatureEnabled(flag: FeatureFlag): boolean {",
    "  return flag === FeatureFlag.HybridSearch;",
    "}",
  ].join("\n"),
};

export const RETRIEVAL_EVAL_DATASET: readonly RetrievalEvalCase[] = [
  // Symbol queries (10)
  { id: "q01", query: "SessionManager", category: "symbol", expectedPaths: ["src/auth/sessionManager.ts"] },
  { id: "q02", query: "verifyJwtToken", category: "symbol", expectedPaths: ["src/auth/jwtCodec.ts"] },
  { id: "q03", query: "signJwtPayload", category: "symbol", expectedPaths: ["src/auth/jwtCodec.ts"] },
  { id: "q04", query: "AuditLogger", category: "symbol", expectedPaths: ["src/logging/auditLogger.ts"] },
  { id: "q05", query: "calculateTaxAmount", category: "symbol", expectedPaths: ["src/billing/invoiceCalculator.ts"] },
  { id: "q06", query: "BillingSummaryPanel", category: "symbol", expectedPaths: ["src/ui/BillingSummaryPanel.tsx"] },
  { id: "q07", query: "exportRowsToCsv", category: "symbol", expectedPaths: ["src/legacy/csvExporter.js"] },
  { id: "q08", query: "LocalEmbeddingCache", category: "symbol", expectedPaths: ["services/ml/embedding_cache.py"] },
  { id: "q09", query: "OrderController", category: "symbol", expectedPaths: ["backend/com/acme/orders/OrderController.java"] },
  { id: "q10", query: "isFeatureEnabled", category: "symbol", expectedPaths: ["src/config/featureFlags.ts"] },

  // Class / function declaration queries (8)
  { id: "q11", query: "interface SessionRecord", category: "class_function", expectedPaths: ["src/auth/sessionManager.ts"] },
  { id: "q12", query: "class InvoiceCalculator", category: "class_function", expectedPaths: ["src/billing/invoiceCalculator.ts"] },
  { id: "q13", query: "interface OrderRepository", category: "class_function", expectedPaths: ["backend/com/acme/orders/OrderRepository.java"] },
  { id: "q14", query: "function revokeSession", category: "class_function", expectedPaths: ["src/auth/sessionManager.ts"] },
  { id: "q15", query: "method computeGrandTotal", category: "class_function", expectedPaths: ["src/billing/invoiceCalculator.ts"] },
  { id: "q16", query: "function normalize_whitespace", category: "class_function", expectedPaths: ["services/ml/embedding_cache.py"] },
  { id: "q17", query: "method lookup_vector", category: "class_function", expectedPaths: ["services/ml/embedding_cache.py"] },
  { id: "q18", query: "enum FeatureFlag", category: "class_function", expectedPaths: ["src/config/featureFlags.ts"] },

  // File-path queries (7)
  { id: "q19", query: "src/auth/jwtCodec.ts", category: "file_path", expectedPaths: ["src/auth/jwtCodec.ts"] },
  { id: "q20", query: "src/logging/auditLogger.ts", category: "file_path", expectedPaths: ["src/logging/auditLogger.ts"] },
  { id: "q21", query: "src/ui/BillingSummaryPanel.tsx", category: "file_path", expectedPaths: ["src/ui/BillingSummaryPanel.tsx"] },
  { id: "q22", query: "services/ml/chunk_pipeline.py", category: "file_path", expectedPaths: ["services/ml/chunk_pipeline.py"] },
  { id: "q23", query: "OrderController.java", category: "file_path", expectedPaths: ["backend/com/acme/orders/OrderController.java"] },
  { id: "q24", query: "csvExporter.js", category: "file_path", expectedPaths: ["src/legacy/csvExporter.js"] },
  { id: "q25", query: "src/config/featureFlags.ts", category: "file_path", expectedPaths: ["src/config/featureFlags.ts"] },

  // Dependency / relationship queries (7)
  { id: "q26", query: "what calls verifyJwtToken", category: "dependency", expectedPaths: ["src/auth/sessionManager.ts", "src/auth/jwtCodec.ts"] },
  { id: "q27", query: "who calls calculateTaxAmount", category: "dependency", expectedPaths: ["src/ui/BillingSummaryPanel.tsx", "src/billing/invoiceCalculator.ts"] },
  { id: "q28", query: "classes implementing OrderRepository", category: "dependency", expectedPaths: ["backend/com/acme/orders/OrderController.java", "backend/com/acme/orders/OrderRepository.java"] },
  { id: "q29", query: "implements LogSink", category: "dependency", expectedPaths: ["src/logging/auditLogger.ts"] },
  { id: "q30", query: "imports normalize_whitespace", category: "dependency", expectedPaths: ["services/ml/chunk_pipeline.py", "services/ml/embedding_cache.py"] },
  { id: "q31", query: "what calls validateOrderIdentifier", category: "dependency", expectedPaths: ["backend/com/acme/orders/OrderController.java"] },
  { id: "q32", query: "calls recordEvent", category: "dependency", expectedPaths: ["src/logging/auditLogger.ts", "src/auth/sessionManager.ts"] },

  // Text & hybrid natural-language queries (8)
  { id: "q33", query: '"X-HIVE-JWT-SIG"', category: "text", expectedPaths: ["src/auth/jwtCodec.ts"] },
  { id: "q34", query: '"session_created"', category: "text", expectedPaths: ["src/auth/sessionManager.ts"] },
  { id: "q35", query: '"HYBRID_SEARCH"', category: "text", expectedPaths: ["src/config/featureFlags.ts"] },
  { id: "q36", query: "how does session manager create a session", category: "hybrid", expectedPaths: ["src/auth/sessionManager.ts"] },
  { id: "q37", query: "where are invoice tax totals calculated", category: "hybrid", expectedPaths: ["src/billing/invoiceCalculator.ts"] },
  { id: "q38", query: "how are python code chunks built", category: "hybrid", expectedPaths: ["services/ml/chunk_pipeline.py"] },
  { id: "q39", query: "persist java order id validation", category: "hybrid", expectedPaths: ["backend/com/acme/orders/OrderController.java"] },
  { id: "q40", query: "audit logger write event sink", category: "hybrid", expectedPaths: ["src/logging/auditLogger.ts"] },

  // Negative / insufficient-evidence queries (4)
  { id: "q41", query: "KubernetesHelmChartDeployer", category: "negative", expectedPaths: [] },
  { id: "q42", query: "nonexistentQuantumRouter99", category: "negative", expectedPaths: [] },
  { id: "q43", query: "GraphQLApolloFederationGateway", category: "negative", expectedPaths: [] },
  { id: "q44", query: "RedisPubSubClusterAdapter", category: "negative", expectedPaths: [] },

  // Multi-file cross-layer, partial, ambiguous, and indirect dependency cases (6 -> total 50)
  {
    id: "q45",
    query: "authentication session audit token verification",
    category: "hybrid",
    expectedPaths: [
      "src/auth/sessionManager.ts",
      "src/auth/jwtCodec.ts",
      "src/logging/auditLogger.ts",
    ],
  },
  {
    id: "q46",
    query: "tax amount calculation in billing ui panel",
    category: "hybrid",
    expectedPaths: [
      "src/billing/invoiceCalculator.ts",
      "src/ui/BillingSummaryPanel.tsx",
    ],
  },
  {
    id: "q47",
    query: "sessionId",
    category: "ambiguous",
    expectedPaths: ["src/auth/sessionManager.ts"],
  },
  {
    id: "q48",
    query: "jwt signature verification with oauth refresh",
    category: "partial",
    expectedPaths: ["src/auth/jwtCodec.ts", "src/auth/sessionManager.ts"],
  },
  {
    id: "q49",
    query: "feature flag check for hybrid search",
    category: "hybrid",
    expectedPaths: ["src/config/featureFlags.ts"],
  },
  {
    id: "q50",
    query: "order persistence interface and controller validation",
    category: "hybrid",
    expectedPaths: [
      "backend/com/acme/orders/OrderRepository.java",
      "backend/com/acme/orders/OrderController.java",
    ],
  },
];
