import type { InvestigationMode, WorkflowDefinition } from "./types.js";

export const FLAGSHIP_LAYER_TRACE_WORKFLOW: WorkflowDefinition = {
  id: "flagship_layer_trace",
  title: "End-to-End Application Layer Trace",
  stages: [
    {
      id: "locate_ui_entry",
      title: "Locate UI / Entry Handler",
      description:
        "Find the UI component, event handler, or entrypoint named in the query using searchWorkspace / searchSymbol.",
      recommendedTools: ["searchWorkspace", "searchSymbol", "getSelectedCode"],
    },
    {
      id: "trace_transport_and_controller",
      title: "Trace API / Transport & Controller",
      description:
        "Follow imports, client API calls, and route/controller entrypoints using retrieveImports, findUsages, and getFileContents.",
      recommendedTools: ["retrieveImports", "findUsages", "getFileContents"],
    },
    {
      id: "trace_service_and_storage",
      title: "Trace Service & Repository / Database",
      description:
        "Resolve downstream service and repository/database layers and read bounded source snippets to verify exact call flow.",
      recommendedTools: ["searchSymbol", "findUsages", "retrieveSnippet"],
    },
    {
      id: "synthesize_evidence",
      title: "Synthesize Cited Architecture Trace",
      description:
        "Stop once sufficient evidence is gathered and present the traced flow strictly grounded on observed files and line numbers.",
      recommendedTools: [],
    },
  ],
};

export const GENERAL_INVESTIGATION_WORKFLOW: WorkflowDefinition = {
  id: "general_code_investigation",
  title: "Structured Multi-Step Code Investigation",
  stages: [
    {
      id: "discover_candidates",
      title: "Discover Relevant Symbols & Files",
      description: "Query HybridRetriever and symbol index to locate candidate implementations.",
      recommendedTools: ["searchWorkspace", "searchSymbol", "getSelectedCode"],
    },
    {
      id: "inspect_relationships",
      title: "Inspect Imports, Usages & Source Slices",
      description:
        "Verify dependencies and bounded source slices before synthesizing conclusions.",
      recommendedTools: ["retrieveImports", "findUsages", "retrieveSnippet"],
    },
    {
      id: "synthesize_evidence",
      title: "Synthesize Cited Explanation",
      description:
        "Explain verified code behavior with explicit file and line citations or report insufficient evidence.",
      recommendedTools: [],
    },
  ],
};

const MULTI_LAYER_TRACE_PATTERN =
  /(->|→|\btrace\b|\bflow\b|\bend[- ]?to[- ]?end\b|\bacross\b|\bbutton\b.*\b(?:database|repository|service|controller|api)\b|\b(?:ui|react|frontend)\b.*\b(?:backend|server|controller|service|repository|database)\b)/i;

const EXPLAIN_PATTERN = /^\s*(explain|what does|how does|summarize|describe)\b/i;

/**
 * Classifies whether a request belongs to deterministic search, 1-call explanation,
 * or full multi-step ADK workflow investigation when mode is omitted or `"search"`.
 */
export function resolveExecutionMode(
  query: string,
  requestedMode?: InvestigationMode
): InvestigationMode {
  if (requestedMode !== undefined) {
    return requestedMode;
  }
  if (MULTI_LAYER_TRACE_PATTERN.test(query)) {
    return "investigate";
  }
  if (EXPLAIN_PATTERN.test(query)) {
    return "explain";
  }
  return "search";
}

export function selectWorkflowForQuery(query: string): WorkflowDefinition {
  if (MULTI_LAYER_TRACE_PATTERN.test(query)) {
    return FLAGSHIP_LAYER_TRACE_WORKFLOW;
  }
  return GENERAL_INVESTIGATION_WORKFLOW;
}

export function buildInvestigationSystemInstruction(workflow: WorkflowDefinition): string {
  const stageList = workflow.stages
    .map((stage, idx) => `${idx + 1}. ${stage.title}: ${stage.description}`)
    .join("\n");

  return [
    "You are HIVE's local codebase investigation agent.",
    "Only state file paths, symbol names, line numbers, and relationships you directly observed in tool outputs.",
    "Never invent files, line numbers, or successful results when a tool fails or returns empty evidence.",
    "Stop calling tools once you have gathered enough verified evidence across the relevant layers.",
    "Follow these investigation stages:",
    stageList,
  ].join("\n");
}
