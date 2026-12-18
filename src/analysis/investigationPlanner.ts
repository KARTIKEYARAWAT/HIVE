import { createHash } from "node:crypto";

export type InvestigationIntentKind =
  | "symbol_lookup"
  | "usage_discovery"
  | "dependency_lookup"
  | "frontend_to_api"
  | "api_to_controller"
  | "controller_to_service"
  | "service_to_repository"
  | "end_to_end_trace"
  | "change_impact"
  | "general_explanation";

export type ContextBudgetTier = "simple" | "multi_file" | "complex";

export type InvestigationStepKind =
  | "cached_symbol_lookup"
  | "indexed_search"
  | "call_hierarchy"
  | "dependency_graph"
  | "cross_layer_trace"
  | "change_impact"
  | "hybrid_retrieval";

export interface ExtractedQueryTargets {
  readonly symbols: readonly string[];
  readonly filenames: readonly string[];
  readonly apiRoutes: readonly string[];
  readonly httpMethods: readonly string[];
  readonly featureKeywords: readonly string[];
}

export interface PlannedRetrievalStep {
  readonly stepId: string;
  readonly kind: InvestigationStepKind;
  readonly targetQuery: string;
  readonly relativePath?: string;
  readonly maxDepth: number;
  readonly description: string;
}

export interface InvestigationPlan {
  readonly planId: string;
  readonly query: string;
  readonly normalizedQuery: string;
  readonly intent: InvestigationIntentKind;
  readonly targets: ExtractedQueryTargets;
  readonly complexityTier: ContextBudgetTier;
  readonly tokenBudget: number;
  readonly maxTraversalDepth: number;
  readonly requiresLlmReasoning: boolean;
  readonly reasoningReason: string;
  readonly parallelBatches: readonly (readonly PlannedRetrievalStep[])[];
}

export interface InvestigationPlanningOptions {
  readonly reasoningMode?: "auto" | "always_when_needed" | "deterministic_only";
  readonly tokenBudgetOverride?: number;
  readonly maxTraversalDepth?: number;
  readonly activeRelativePath?: string;
}

const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "between", "by", "can", "connected",
  "do", "does", "explain", "file", "files", "find", "flow", "for", "from", "function",
  "functions", "get", "happens", "how", "i", "if", "in", "into", "is", "it", "layer",
  "layers", "locate", "method", "methods", "modify", "of", "on", "or", "path", "project",
  "receives", "request", "show", "symbol", "that", "the", "this", "to", "trace", "used",
  "using", "what", "where", "which", "who", "will", "with", "work", "works", "affected",
  "change", "called", "button", "end",
]);

const DEFAULT_TIER_BUDGETS: Readonly<Record<ContextBudgetTier, number>> = {
  simple: 1500,
  multi_file: 4000,
  complex: 7000,
};

function clampDepth(depth: number | undefined, fallback: number): number {
  const val = depth ?? fallback;
  return Math.max(1, Math.min(6, Math.round(val)));
}

export function resolveTokenBudget(
  tier: ContextBudgetTier,
  overrideTokens?: number
): number {
  if (overrideTokens !== undefined && Number.isFinite(overrideTokens) && overrideTokens > 0) {
    return Math.max(400, Math.min(12000, Math.round(overrideTokens)));
  }
  return DEFAULT_TIER_BUDGETS[tier];
}

export function extractQueryTargets(query: string, activeRelativePath?: string): ExtractedQueryTargets {
  const trimmed = query.trim();

  // Extract filenames like src/foo/bar.ts, CheckoutButton.tsx, OwnerController.java
  const filenameRegex = /\b(?:[a-zA-Z0-9_.-]+[\\/])*[a-zA-Z0-9_.-]+\.(?:ts|tsx|js|jsx|mts|cts|mjs|cjs|java|py|pyi|sql|json)\b/g;
  const filenamesSet = new Set<string>(
    [...trimmed.matchAll(filenameRegex)].map((m) => m[0].replace(/\\/g, "/"))
  );
  if (activeRelativePath && filenamesSet.size === 0 && /\bthis\s+(?:file|function|method|component|class)\b/i.test(trimmed)) {
    filenamesSet.add(activeRelativePath.replace(/\\/g, "/"));
  }

  // Extract API routes like /api/orders/:id or /owners/{lastName}
  const routeRegex = /(?:^|[\s"'`(])(\/[a-zA-Z0-9_{}:-]+(?:\/[a-zA-Z0-9_{}:-]+)*)/g;
  const apiRoutesSet = new Set<string>();
  for (const m of trimmed.matchAll(routeRegex)) {
    const raw = m[1];
    if (!raw) continue;
    // Ignore file paths like src/a/b.ts or posix filenames captured with extension
    if (filenamesSet.has(raw.replace(/^\//, "")) || /\.[a-z0-9]{1,5}$/i.test(raw)) {
      continue;
    }
    apiRoutesSet.add(raw);
  }

  // HTTP methods
  const httpMethods = Array.from(
    new Set(
      [...trimmed.matchAll(/\b(GET|POST|PUT|PATCH|DELETE)\b/g)].map((m) => (m[1] ?? "GET").toUpperCase())
    )
  );

  // Extract likely code identifiers (camelCase, PascalCase, snake_case, quoted tokens)
  const symbolsSet = new Set<string>();
  for (const qm of trimmed.matchAll(/[`"']([a-zA-Z_$][a-zA-Z0-9_$.]*)[`"']/g)) {
    if (qm[1]) {
      const leaf = qm[1].split(".").pop() ?? qm[1];
      if (!filenamesSet.has(qm[1])) {
        symbolsSet.add(leaf);
      }
    }
  }

  const rawWords = trimmed
    .replace(/(?:->|→|[`"'()[\]{},;?*<>!])/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 0);

  const featureKeywordsSet = new Set<string>();
  for (const word of rawWords) {
    if (word.startsWith("/") || word.includes("/") || word.includes("\\")) {
      continue;
    }
    const clean = word.replace(/[.:]+$/, "");
    if (clean.length < 2) continue;

    // Strip filename base from symbols if directly matched
    const isFilename = Array.from(filenamesSet).some((fn) => fn.endsWith(clean));
    if (isFilename) continue;

    const looksCamelOrPascal = /^[a-zA-Z_$][a-z0-9_]*[A-Z][a-zA-Z0-9_$]*$/.test(clean) ||
      /^[A-Z][a-zA-Z0-9_$]{2,}$/.test(clean);
    const looksSnake = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(clean);

    if (looksCamelOrPascal || looksSnake) {
      symbolsSet.add(clean);
      featureKeywordsSet.add(clean);
      continue;
    }

    const lower = clean.toLowerCase();
    if (!STOP_WORDS.has(lower) && !/^(get|post|put|patch|delete)$/i.test(clean)) {
      featureKeywordsSet.add(lower);
    }
  }

  // If no explicit camel/snake symbols were detected, treat significant non-stopword identifier-like words as symbol fallback
  if (symbolsSet.size === 0 && rawWords.length <= 2) {
    for (const kw of featureKeywordsSet) {
      if (/^[a-zA-Z_$][a-zA-Z0-9_$]{2,}$/.test(kw)) {
        symbolsSet.add(kw);
      }
    }
  }

  return {
    symbols: Array.from(symbolsSet).slice(0, 6),
    filenames: Array.from(filenamesSet).slice(0, 4),
    apiRoutes: Array.from(apiRoutesSet).slice(0, 4),
    httpMethods,
    featureKeywords: Array.from(featureKeywordsSet).slice(0, 8),
  };
}

export function classifyInvestigationIntent(
  query: string,
  targets: ExtractedQueryTargets
): InvestigationIntentKind {
  const lower = query.toLowerCase().trim();

  if (/\b(affected|impact|breaks|breakage|if i change|modify)\b/.test(lower)) {
    return "change_impact";
  }

  if (
    (/\b(trace|flow|end[- ]?to[- ]?end)\b/.test(lower) &&
      (/\b(database|db|sql|table|entity|repository|storage)\b/.test(lower) ||
        /\b(frontend|button|component|react|ui)\b/.test(lower))) ||
    /\bto\s+(?:the\s+)?database\b/.test(lower) ||
    /->|→/.test(query)
  ) {
    return "end_to_end_trace";
  }

  if (
    /\b(frontend|component|button|ui|react)\b/.test(lower) &&
    /\b(api|backend|endpoint|route|connected)\b/.test(lower)
  ) {
    return "frontend_to_api";
  }

  if (
    targets.apiRoutes.length > 0 ||
    (/\b(api|endpoint|route)\b/.test(lower) && /\b(controller|handler|receives a request|after)\b/.test(lower))
  ) {
    return "api_to_controller";
  }

  if (/\bcontroller\b/.test(lower) && /\bservice\b/.test(lower)) {
    return "controller_to_service";
  }

  if (/\bservice\b/.test(lower) && /\b(repository|repo|dao|database|entity|table)\b/.test(lower)) {
    return "service_to_repository";
  }

  if (
    /\b(where is .* called|callers?|usages?|who calls|references to|called from|call\s+path)\b/.test(
      lower
    )
  ) {
    return "usage_discovery";
  }

  if (/\b(imports?|imported by|dependenc(?:y|ies)|depends on|dependents?)\b/.test(lower)) {
    return "dependency_lookup";
  }

  // Pure symbol or file lookup: short single/two-word identifier or explicit definition query
  if (
    /\b(where is .* defined|definition of|find symbol|go to|open)\b/.test(lower) ||
    (targets.symbols.length === 1 && query.trim().split(/\s+/).length <= 3 && !/^(how|why|explain)\b/.test(lower)) ||
    (targets.filenames.length === 1 && query.trim().split(/\s+/).length <= 3)
  ) {
    return "symbol_lookup";
  }

  if (/\b(how does .* work|login|checkout|authentication|explain|summarize|why)\b/.test(lower)) {
    return targets.featureKeywords.some((k) =>
      ["login", "auth", "checkout", "order", "payment", "owner", "pet", "visit"].includes(k)
    )
      ? "end_to_end_trace"
      : "general_explanation";
  }

  if (targets.symbols.length > 0 && targets.featureKeywords.length <= 2) {
    return "symbol_lookup";
  }

  return "general_explanation";
}

export function createInvestigationPlan(
  rawQuery: string,
  options: InvestigationPlanningOptions = {}
): InvestigationPlan {
  const query = rawQuery.trim();
  const normalizedQuery = query.replace(/\s+/g, " ");
  const targets = extractQueryTargets(normalizedQuery, options.activeRelativePath);
  const intent = classifyInvestigationIntent(normalizedQuery, targets);
  const primarySymbol = targets.symbols[0] ?? targets.featureKeywords[0] ?? "";
  const primaryFile = targets.filenames[0];
  const traceTargetQuery =
    targets.apiRoutes[0] ??
    (targets.symbols.length > 0 ? targets.symbols.join(" ") : targets.featureKeywords.join(" ")) ??
    normalizedQuery;

  const complexityTier: ContextBudgetTier =
    intent === "end_to_end_trace" || intent === "change_impact"
      ? "complex"
      : intent === "frontend_to_api" ||
          intent === "api_to_controller" ||
          intent === "controller_to_service" ||
          intent === "service_to_repository" ||
          intent === "general_explanation"
        ? "multi_file"
        : "simple";

  const tokenBudget = resolveTokenBudget(complexityTier, options.tokenBudgetOverride);
  const maxTraversalDepth = clampDepth(
    options.maxTraversalDepth,
    complexityTier === "complex" ? 6 : complexityTier === "multi_file" ? 4 : 2
  );

  const parallelBatches: PlannedRetrievalStep[][] = [];

  if (intent === "symbol_lookup") {
    const wave1: PlannedRetrievalStep[] = [];
    if (primarySymbol) {
      wave1.push({
        stepId: "sym_fast",
        kind: "cached_symbol_lookup",
        targetQuery: primarySymbol,
        ...(primaryFile ? { relativePath: primaryFile } : {}),
        maxDepth: 1,
        description: `Cached symbol lookup for "${primarySymbol}"`,
      });
    }
    wave1.push({
      stepId: "idx_fast",
      kind: "indexed_search",
      targetQuery: primaryFile ?? (primarySymbol || normalizedQuery),
      ...(primaryFile ? { relativePath: primaryFile } : {}),
      maxDepth: 1,
      description: `Indexed FTS5/file search for "${primaryFile ?? primarySymbol}"`,
    });
    parallelBatches.push(wave1);
  } else if (intent === "usage_discovery") {
    const sym = primarySymbol || normalizedQuery;
    parallelBatches.push([
      {
        stepId: "sym_def",
        kind: "cached_symbol_lookup",
        targetQuery: sym,
        ...(primaryFile ? { relativePath: primaryFile } : {}),
        maxDepth: 1,
        description: `Locate definition of "${sym}"`,
      },
      {
        stepId: "call_hier",
        kind: "call_hierarchy",
        targetQuery: sym,
        ...(primaryFile ? { relativePath: primaryFile } : {}),
        maxDepth: 2,
        description: `Resolve incoming callers and outgoing callees for "${sym}"`,
      },
    ]);
  } else if (intent === "dependency_lookup") {
    const target = primaryFile ?? (primarySymbol || normalizedQuery);
    const wave: PlannedRetrievalStep[] = [
      {
        stepId: "dep_graph",
        kind: "dependency_graph",
        targetQuery: target,
        ...(primaryFile ? { relativePath: primaryFile } : {}),
        maxDepth: clampDepth(maxTraversalDepth, 3),
        description: `Compute bounded import/dependent graph for "${target}"`,
      },
    ];
    if (primarySymbol && !primaryFile) {
      wave.push({
        stepId: "sym_for_dep",
        kind: "cached_symbol_lookup",
        targetQuery: primarySymbol,
        maxDepth: 1,
        description: `Resolve defining file for symbol "${primarySymbol}"`,
      });
    }
    parallelBatches.push(wave);
  } else if (intent === "change_impact") {
    const target = primarySymbol || primaryFile || normalizedQuery;
    parallelBatches.push([
      {
        stepId: "impact",
        kind: "change_impact",
        targetQuery: target,
        ...(primaryFile ? { relativePath: primaryFile } : {}),
        maxDepth: clampDepth(maxTraversalDepth, 3),
        description: `Analyze callers, dependent modules, affected features, and tests for "${target}"`,
      },
      {
        stepId: "call_hier_impact",
        kind: "call_hierarchy",
        targetQuery: target,
        ...(primaryFile ? { relativePath: primaryFile } : {}),
        maxDepth: 2,
        description: `Collect direct call hierarchy entries for "${target}"`,
      },
    ]);
  } else if (
    intent === "frontend_to_api" ||
    intent === "api_to_controller" ||
    intent === "controller_to_service" ||
    intent === "service_to_repository" ||
    intent === "end_to_end_trace"
  ) {
    const wave1: PlannedRetrievalStep[] = [
      {
        stepId: "layer_trace",
        kind: "cross_layer_trace",
        targetQuery: traceTargetQuery || normalizedQuery,
        maxDepth: maxTraversalDepth,
        description: `Trace architecture graph across layers for "${traceTargetQuery || normalizedQuery}"`,
      },
      {
        stepId: "idx_candidates",
        kind: "indexed_search",
        targetQuery: traceTargetQuery || normalizedQuery,
        ...(primaryFile ? { relativePath: primaryFile } : {}),
        maxDepth: 1,
        description: `Query indexed FTS5/symbol candidates for "${traceTargetQuery || normalizedQuery}"`,
      },
    ];
    if (primarySymbol) {
      wave1.push({
        stepId: "sym_trace",
        kind: "call_hierarchy",
        targetQuery: primarySymbol,
        ...(primaryFile ? { relativePath: primaryFile } : {}),
        maxDepth: 2,
        description: `Fetch call hierarchy around "${primarySymbol}"`,
      });
    }
    parallelBatches.push(wave1);
  } else {
    parallelBatches.push([
      {
        stepId: "idx_general",
        kind: "indexed_search",
        targetQuery: normalizedQuery,
        ...(primaryFile ? { relativePath: primaryFile } : {}),
        maxDepth: 1,
        description: `Search SQLite symbol/FTS5 index for "${normalizedQuery}"`,
      },
      {
        stepId: "trace_general",
        kind: "cross_layer_trace",
        targetQuery: traceTargetQuery || normalizedQuery,
        maxDepth: maxTraversalDepth,
        description: `Check architecture graph connections for "${traceTargetQuery || normalizedQuery}"`,
      },
    ]);
  }

  const lower = normalizedQuery.toLowerCase();
  const asksConceptualReasoning =
    /\b(how does|why|explain|summarize|business logic|failure point|failure points|what happens)\b/.test(lower);

  const reasoningMode = options.reasoningMode ?? "auto";
  let requiresLlmReasoning = false;
  let reasoningReason = "Deterministic indexed/graph resolution sufficient (0 LLM calls).";

  if (reasoningMode === "deterministic_only") {
    requiresLlmReasoning = false;
    reasoningReason = "Deterministic-only mode enforced.";
  } else if (
    intent === "symbol_lookup" ||
    intent === "usage_discovery" ||
    intent === "dependency_lookup"
  ) {
    requiresLlmReasoning = false;
    reasoningReason = `Intent "${intent}" uses direct deterministic lookup without LLM invocation.`;
  } else if (intent === "general_explanation" || asksConceptualReasoning) {
    requiresLlmReasoning = true;
    reasoningReason = "Query asks to explain business logic, failure modes, or general execution flow.";
  } else if (reasoningMode === "always_when_needed") {
    requiresLlmReasoning = true;
    reasoningReason = "Cross-layer/impact trace will optionally summarize discovered or ambiguous hops.";
  }

  const planId = createHash("sha256")
    .update(`${normalizedQuery}|${intent}|${reasoningMode}|${tokenBudget}|${maxTraversalDepth}`)
    .digest("hex")
    .slice(0, 16);

  return {
    planId,
    query,
    normalizedQuery,
    intent,
    targets,
    complexityTier,
    tokenBudget,
    maxTraversalDepth,
    requiresLlmReasoning,
    reasoningReason,
    parallelBatches,
  };
}
