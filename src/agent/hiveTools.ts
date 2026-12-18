import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import { z } from "zod";
import { CodebaseAnalyzer } from "../analysis/codebaseAnalyzer.js";
import type { RetrievalEvidenceItem } from "../contracts/messages.js";
import { classifyQueryIntent } from "../retrieval/queryClassifier.js";
import { normalizeQueryText } from "../retrieval/queryNormalizer.js";
import { searchWithRipgrepDetailed } from "../retrieval/ripgrepSearcher.js";
import { containsBinaryBytes, normalizeFsPath } from "../workspace/fileFilter.js";
import { resolvePermittedWorkspaceFile, validateToolAllowed } from "./toolPermissions.js";
import type {
  ModelToolDeclaration,
  RegisteredHiveTool,
  ToolExecutionDeps,
  ToolExecutionRecord,
} from "./types.js";

function zodObjectToJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  return z.toJSONSchema(schema) as Record<string, unknown>;
}

const searchWorkspaceSchema = z
  .object({
    query: z.string().min(1).max(400).describe("Symbol name, path fragment, or feature question"),
    maxResults: z.number().int().min(1).max(8).optional().describe("Maximum snippets to return (1-8)"),
  })
  .strict();

const searchSymbolSchema = z
  .object({
    symbolName: z.string().min(1).max(200).describe("Function, class, method, or interface name"),
    limit: z.number().int().min(1).max(15).optional().describe("Maximum matches to return (1-15)"),
  })
  .strict();

const retrieveSnippetSchema = z
  .object({
    relativePath: z.string().min(1).max(1024).describe("Workspace-relative file path"),
    startLine: z.number().int().min(1).describe("1-based start line number"),
    endLine: z.number().int().min(1).describe("1-based inclusive end line number"),
    rootId: z.string().max(512).optional().describe("Optional stable workspace rootId"),
  })
  .strict();

const getFileContentsSchema = z
  .object({
    relativePath: z.string().min(1).max(1024).describe("Workspace-relative file path"),
    startLine: z.number().int().min(1).optional().describe("1-based start line (default 1)"),
    maxLines: z.number().int().min(1).max(120).optional().describe("Max lines to return (default 80)"),
    rootId: z.string().max(512).optional().describe("Optional stable workspace rootId"),
  })
  .strict();

const getSelectedCodeSchema = z.object({}).strict();

const findUsagesSchema = z
  .object({
    symbolName: z.string().min(1).max(200).describe("Symbol name to find references/usages for"),
    relativePath: z.string().max(1024).optional().describe("Optional defining file path to prioritize"),
  })
  .strict();

const retrieveImportsSchema = z
  .object({
    relativePath: z.string().min(1).max(1024).describe("Workspace-relative file path"),
    rootId: z.string().max(512).optional().describe("Optional stable workspace rootId"),
  })
  .strict();

const openSourceLocationSchema = z
  .object({
    relativePath: z.string().min(1).max(1024).describe("Workspace-relative file path"),
    startLine: z.number().int().min(1).describe("1-based line number"),
    endLine: z.number().int().min(1).optional(),
    startColumn: z.number().int().min(1).optional(),
    symbolName: z.string().max(200).optional(),
    rootId: z.string().max(512).optional(),
  })
  .strict();

const retrievePreviousInvestigationSchema = z
  .object({
    query: z.string().min(1).max(300).describe("Topic of previous investigation if available"),
  })
  .strict();

function summarizeArgs(args: Record<string, unknown>): string {
  const entries = Object.entries(args)
    .slice(0, 3)
    .map(([k, v]) => `${k}=${typeof v === "string" ? v.slice(0, 40) : JSON.stringify(v)}`);
  return entries.join(", ");
}

function createTypedTool<TSchema extends z.ZodTypeAny>(
  name: string,
  description: string,
  schema: TSchema,
  handler: (
    parsed: z.infer<TSchema>,
    deps: ToolExecutionDeps,
    signal?: AbortSignal
  ) => Promise<{ readonly ok: boolean; readonly data: Record<string, unknown>; readonly denied?: boolean }>
): RegisteredHiveTool {
  return {
    name,
    description,
    parametersJsonSchema: zodObjectToJsonSchema(schema),
    async execute(rawArgs, deps, signal) {
      const checked = schema.safeParse(rawArgs);
      if (!checked.success) {
        return {
          ok: false,
          data: {
            error: `Invalid arguments for "${name}": ${checked.error.issues.map((i) => i.message).join("; ")}`,
          },
        };
      }
      return handler(checked.data, deps, signal);
    },
  };
}

export function createDefaultHiveTools(): readonly RegisteredHiveTool[] {
  const searchWorkspace = createTypedTool(
    "searchWorkspace",
    "Search indexed workspace code, file paths, symbols, and snippets using HIVE HybridRetriever.",
    searchWorkspaceSchema,
    async (args, deps, signal) => {
      const result = await deps.retriever.retrieve(args.query, {
        maxResults: args.maxResults ?? 5,
        maxTokens: 1600,
        ...(signal ? { signal } : {}),
      });
      const mapped: RetrievalEvidenceItem[] = result.evidence.map((e) => ({
        ...(e.rootId !== undefined ? { rootId: e.rootId } : {}),
        rootName: e.rootName,
        relativePath: e.relativePath,
        startLine: e.startLine,
        endLine: e.endLine,
        ...(e.startColumn !== undefined ? { startColumn: e.startColumn } : {}),
        ...(e.endColumn !== undefined ? { endColumn: e.endColumn } : {}),
        symbolName: e.symbolName,
        symbolKind: e.symbolKind,
        method: e.matchedMethods.join("+"),
        score: e.score,
        rankingExplanation: e.rankingExplanation,
        snippet: e.snippet,
      }));
      deps.onEvidenceCollected?.(mapped);
      return {
        ok: true,
        data: {
          query: result.query.normalized,
          intent: result.query.intent,
          insufficientEvidence: result.insufficientEvidence,
          ...(result.insufficiencyReason ? { insufficiencyReason: result.insufficiencyReason } : {}),
          matches: mapped.map((item) => ({
            rootId: item.rootId,
            rootName: item.rootName,
            relativePath: item.relativePath,
            startLine: item.startLine,
            endLine: item.endLine,
            symbolName: item.symbolName,
            method: item.method,
            snippet: item.snippet.slice(0, 320),
          })),
        },
      };
    }
  );

  const searchSymbol = createTypedTool(
    "searchSymbol",
    "Look up symbol declarations (functions, classes, methods, interfaces) in the persistent SQLite index.",
    searchSymbolSchema,
    async (args, deps) => {
      const repo = deps.getRepository();
      if (!repo || repo.isClosed()) {
        return {
          ok: false,
          data: { error: "Symbol index is unavailable; run a workspace scan or use searchWorkspace." },
        };
      }
      const limit = args.limit ?? 8;
      const matches = repo.findSymbolsByName(args.symbolName, limit);
      const enriched = matches.map((match) => {
        const file = repo.getFileById(match.symbol.fileId);
        return {
          name: match.symbol.name,
          kind: match.symbol.kind,
          relativePath: match.relativePath,
          rootId: file?.workspaceId,
          startLine: match.symbol.startLine,
          endLine: match.symbol.endLine,
          startColumn: match.symbol.startColumn,
          endColumn: match.symbol.endColumn,
          signature: match.symbol.signature,
        };
      });
      return {
        ok: true,
        data: {
          symbolName: args.symbolName,
          count: enriched.length,
          symbols: enriched,
        },
      };
    }
  );

  const readBoundedLines = async (
    args: {
      readonly relativePath: string;
      readonly startLine: number;
      readonly lineCount: number;
      readonly rootId?: string | undefined;
    },
    deps: ToolExecutionDeps
  ): Promise<{ readonly ok: boolean; readonly data: Record<string, unknown>; readonly denied?: boolean }> => {
    const resolved = await resolvePermittedWorkspaceFile({
      rawRelativePath: args.relativePath,
      ...(args.rootId !== undefined ? { rootId: args.rootId } : {}),
      roots: deps.getRoots(),
      scannerSettings: deps.getScannerSettings(),
    });
    if (!resolved.ok) {
      const denied =
        resolved.code === "SENSITIVE_FILE" ||
        resolved.code === "EXCLUDED_FILE" ||
        resolved.code === "OVERSIZED_FILE" ||
        resolved.code === "INVALID_PATH" ||
        resolved.code === "SYMLINK_ESCAPE";
      return {
        ok: false,
        denied,
        data: { error: resolved.reason, code: resolved.code },
      };
    }

    const maxBytes = deps.getScannerSettings().maxFileSizeKb * 1024;
    const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    const handle = await fs.open(resolved.realPath, openFlags);
    let buffer: Buffer;
    try {
      const fdStat = await handle.stat();
      if (!fdStat.isFile()) {
        return {
          ok: false,
          denied: true,
          data: { error: `Target "${resolved.relativePath}" is not a regular file.` },
        };
      }
      if (
        (resolved.ino > 0 && Number(fdStat.ino) !== resolved.ino) ||
        (resolved.dev > 0 && Number(fdStat.dev) !== resolved.dev)
      ) {
        return {
          ok: false,
          denied: true,
          data: { error: `Access denied: "${resolved.relativePath}" changed unexpectedly during open.` },
        };
      }
      if (fdStat.size > maxBytes) {
        return {
          ok: false,
          denied: true,
          data: {
            error: `Access denied: "${resolved.relativePath}" (${fdStat.size} bytes) exceeds maxFileSizeKb.`,
            code: "OVERSIZED_FILE",
          },
        };
      }
      const chunk = Buffer.allocUnsafe(fdStat.size);
      let totalRead = 0;
      while (totalRead < fdStat.size) {
        const { bytesRead } = await handle.read(chunk, totalRead, fdStat.size - totalRead, totalRead);
        if (bytesRead === 0) {
          break;
        }
        totalRead += bytesRead;
      }
      buffer = chunk.subarray(0, totalRead);
    } finally {
      await handle.close();
    }
    if (containsBinaryBytes(buffer.subarray(0, 4096))) {
      return {
        ok: false,
        denied: true,
        data: { error: `Binary file "${resolved.relativePath}" cannot be inspected.` },
      };
    }
    const lines = buffer.toString("utf8").split(/\r?\n/);
    const maxAllowed = deps.policy.maxFileLinesPerRead;
    const boundedCount = Math.min(maxAllowed, Math.max(1, args.lineCount));
    const startIdx = Math.max(0, Math.min(lines.length, args.startLine - 1));
    const endIdx = Math.min(lines.length, startIdx + boundedCount);
    const snippet = lines.slice(startIdx, endIdx).join("\n");

    deps.onEvidenceCollected?.([
      {
        rootId: resolved.root.id,
        rootName: resolved.root.name,
        relativePath: resolved.relativePath,
        startLine: startIdx + 1,
        endLine: Math.max(startIdx + 1, endIdx),
        symbolName: null,
        symbolKind: null,
        method: "tool:file_slice",
        score: 1,
        rankingExplanation: "Inspected directly by agent tool",
        snippet,
      },
    ]);

    return {
      ok: true,
      data: {
        rootId: resolved.root.id,
        rootName: resolved.root.name,
        relativePath: resolved.relativePath,
        startLine: startIdx + 1,
        endLine: Math.max(startIdx + 1, endIdx),
        totalLines: lines.length,
        truncated: endIdx < lines.length,
        content: snippet,
      },
    };
  };

  const retrieveSnippet = createTypedTool(
    "retrieveSnippet",
    "Read a specific bounded line range from an allowed workspace source file.",
    retrieveSnippetSchema,
    async (args, deps) =>
      readBoundedLines(
        {
          relativePath: args.relativePath,
          startLine: args.startLine,
          lineCount: Math.max(1, args.endLine - args.startLine + 1),
          rootId: args.rootId,
        },
        deps
      )
  );

  const getFileContents = createTypedTool(
    "getFileContents",
    "Read bounded source lines from an allowed workspace file starting at startLine.",
    getFileContentsSchema,
    async (args, deps) =>
      readBoundedLines(
        {
          relativePath: args.relativePath,
          startLine: args.startLine ?? 1,
          lineCount: args.maxLines ?? 80,
          rootId: args.rootId,
        },
        deps
      )
  );

  const getSelectedCode = createTypedTool(
    "getSelectedCode",
    "Return the currently active editor selection within the workspace when available.",
    getSelectedCodeSchema,
    async (_args, deps) => {
      if (!deps.getSelectedCode) {
        return {
          ok: true,
          data: { available: false, reason: "No active editor selection provider is attached." },
        };
      }
      const selection = await deps.getSelectedCode();
      if (!selection) {
        return { ok: true, data: { available: false, reason: "No editor selection is active." } };
      }
      const analyzer = new CodebaseAnalyzer({
        getRepository: deps.getRepository,
        getRoots: deps.getRoots,
        logger: deps.logger,
      });
      return {
        ok: true,
        data: {
          available: true,
          ...selection,
          structuralAnalysis: analyzer.analyzeSelectedCode(selection),
        },
      };
    }
  );

  const findUsages = createTypedTool(
    "findUsages",
    "Find indexed cross-file relationships and Ripgrep callers/references for a symbol.",
    findUsagesSchema,
    async (args, deps, signal) => {
      const repo = deps.getRepository();
      const confirmedRefs: Array<Record<string, unknown>> = [];
      const unresolvedRefs: Array<Record<string, unknown>> = [];

      if (repo && !repo.isClosed()) {
        for (const file of repo.getAllFiles()) {
          const rels = repo.getRelationshipsForFile(file.id);
          for (const rel of rels) {
            if (rel.targetName === args.symbolName || rel.targetName.endsWith(`.${args.symbolName}`)) {
              const entry = {
                relativePath: file.relativePath,
                rootId: file.workspaceId,
                line: rel.startLine,
                relationshipType: rel.relationshipType,
                resolutionStatus: rel.resolutionStatus,
                confidence: rel.confidence,
              };
              if (rel.resolutionStatus === "confirmed") {
                confirmedRefs.push(entry);
              } else {
                unresolvedRefs.push(entry);
              }
            }
          }
        }
      }

      const textMatches = await searchWithRipgrepDetailed({
        query: normalizeQueryText(args.symbolName, classifyQueryIntent),
        roots: deps.getRoots(),
        scannerSettings: deps.getScannerSettings(),
        logger: deps.logger,
        ...(signal ? { signal } : {}),
      });

      const rgHits = textMatches.candidates
        .filter((hit) => hit.relativePath !== args.relativePath)
        .slice(0, 8)
        .map((hit) => ({
          rootId: hit.rootId,
          rootName: hit.rootName,
          relativePath: hit.relativePath,
          line: hit.startLine,
          symbolName: hit.symbolName,
          reason: hit.rankingReasons.join("; "),
          resolutionStatus: "text_match",
        }));

      const analyzer = new CodebaseAnalyzer({
        getRepository: deps.getRepository,
        getRoots: deps.getRoots,
        logger: deps.logger,
      });
      const impact = analyzer.analyzeChangeImpact(args.symbolName, args.relativePath);
      const trace = analyzer.traceFeature(args.symbolName);

      return {
        ok: true,
        data: {
          symbolName: args.symbolName,
          confirmedRelationships: confirmedRefs.slice(0, 10),
          inferredOrAmbiguousRelationships: unresolvedRefs.slice(0, 8),
          textMatches: rgHits,
          changeImpact: impact,
          crossLayerTrace: trace,
        },
      };
    }
  );

  const retrieveImports = createTypedTool(
    "retrieveImports",
    "Retrieve indexed imports, exports, and outbound relationships for a workspace file.",
    retrieveImportsSchema,
    async (args, deps) => {
      const resolved = await resolvePermittedWorkspaceFile({
        rawRelativePath: args.relativePath,
        ...(args.rootId !== undefined ? { rootId: args.rootId } : {}),
        roots: deps.getRoots(),
        scannerSettings: deps.getScannerSettings(),
      });
      if (!resolved.ok) {
        return {
          ok: false,
          denied: resolved.code === "SENSITIVE_FILE" || resolved.code === "INVALID_PATH",
          data: { error: resolved.reason, code: resolved.code },
        };
      }
      const repo = deps.getRepository();
      if (!repo || repo.isClosed()) {
        return { ok: false, data: { error: "SQLite index unavailable for import inspection." } };
      }
      const file = repo.getFileByPath(normalizeFsPath(resolved.absolutePath));
      if (!file) {
        return {
          ok: false,
          data: { error: `No indexed metadata recorded for "${resolved.relativePath}".` },
        };
      }
      const analyzer = new CodebaseAnalyzer({
        getRepository: deps.getRepository,
        getRoots: deps.getRoots,
        logger: deps.logger,
      });
      return {
        ok: true,
        data: {
          relativePath: file.relativePath,
          imports: repo.getImportsForFile(file.id).map((imp) => ({
            specifier: imp.specifier,
            importedName: imp.importedName,
            localName: imp.localName,
            line: imp.startLine,
          })),
          exports: repo.getExportsForFile(file.id).map((exp) => ({
            name: exp.name,
            exportKind: exp.exportKind,
            line: exp.startLine,
          })),
          relationships: repo.getRelationshipsForFile(file.id).map((rel) => ({
            targetName: rel.targetName,
            type: rel.relationshipType,
            status: rel.resolutionStatus,
            confidence: rel.confidence,
            line: rel.startLine,
          })),
          architectureNodes: repo.getArchitectureNodesForFile(file.id).map((node) => ({
            layer: node.layer,
            framework: node.framework,
            name: node.name,
            routeMethod: node.routeMethod,
            routePath: node.routePath,
            tableOrEntity: node.tableOrEntity,
            startLine: node.startLine,
            endLine: node.endLine,
          })),
          dependencyGraph: analyzer.getDependencyGraph(file.relativePath, 2),
        },
      };
    }
  );

  const openSourceLocation = createTypedTool(
    "openSourceLocation",
    "Open a validated workspace source location in VS Code when interactive navigation is enabled.",
    openSourceLocationSchema,
    async (args, deps) => {
      if (!deps.openSourceLocation) {
        return {
          ok: false,
          data: { error: "VS Code navigation adapter is unavailable in this execution context." },
        };
      }
      const outcome = await deps.openSourceLocation({
        relativePath: args.relativePath,
        startLine: args.startLine,
        ...(args.endLine !== undefined ? { endLine: args.endLine } : {}),
        ...(args.startColumn !== undefined ? { startColumn: args.startColumn } : {}),
        ...(args.symbolName !== undefined ? { symbolName: args.symbolName } : {}),
        ...(args.rootId !== undefined ? { rootId: args.rootId } : {}),
      });
      return { ok: outcome.ok, data: { outcome } };
    }
  );

  const retrievePreviousInvestigation = createTypedTool(
    "retrievePreviousInvestigation",
    "Retrieve stored prior investigations with live workspace and source hash revalidation.",
    retrievePreviousInvestigationSchema,
    async (args, deps) => {
      if (deps.retrievePreviousInvestigation) {
        const result = await deps.retrievePreviousInvestigation(args.query);
        return { ok: true, data: result };
      }
      return {
        ok: true,
        data: {
          available: false,
          query: args.query,
          reason:
            "Persistent investigation memory is not connected in this runtime context. Inspect the active workspace instead.",
        },
      };
    }
  );

  return [
    searchWorkspace,
    searchSymbol,
    retrieveSnippet,
    getFileContents,
    getSelectedCode,
    findUsages,
    retrieveImports,
    openSourceLocation,
    retrievePreviousInvestigation,
  ];
}

export class HiveToolRegistry {
  private readonly tools = new Map<string, RegisteredHiveTool>();
  private readonly auditLog: ToolExecutionRecord[] = [];
  private callCount = 0;

  constructor(tools: readonly RegisteredHiveTool[] = createDefaultHiveTools()) {
    for (const tool of tools) {
      this.tools.set(tool.name, tool);
    }
  }

  getDeclarations(policy?: { readonly allowedTools?: readonly string[] }): readonly ModelToolDeclaration[] {
    const result: ModelToolDeclaration[] = [];
    for (const tool of this.tools.values()) {
      if (policy?.allowedTools && !policy.allowedTools.includes(tool.name)) {
        continue;
      }
      result.push({
        name: tool.name,
        description: tool.description,
        parametersJsonSchema: tool.parametersJsonSchema,
      });
    }
    return result;
  }

  getAuditLog(): readonly ToolExecutionRecord[] {
    return this.auditLog;
  }

  resetRunCounters(): void {
    this.callCount = 0;
    this.auditLog.length = 0;
  }

  async executeTool(
    toolName: string,
    rawArgs: Record<string, unknown>,
    deps: ToolExecutionDeps,
    signal?: AbortSignal
  ): Promise<{ readonly ok: boolean; readonly data: Record<string, unknown>; readonly denied?: boolean }> {
    const started = Date.now();
    const argsSummary = summarizeArgs(rawArgs);

    if (signal?.aborted) {
      return { ok: false, data: { error: "Tool execution aborted before start.", cancelled: true } };
    }

    const permission = validateToolAllowed(toolName, deps.policy);
    if (!permission.ok) {
      const record: ToolExecutionRecord = {
        toolName,
        argsSummary,
        ok: false,
        deniedByPermission: true,
        durationMs: Date.now() - started,
        errorMessage: permission.reason,
      };
      this.auditLog.push(record);
      deps.logger.warn("Blocked disallowed agent tool call", { toolName, reason: permission.reason });
      return { ok: false, denied: true, data: { error: permission.reason, permissionDenied: true } };
    }

    const tool = this.tools.get(toolName);
    if (!tool) {
      const message = `Unknown HIVE tool "${toolName}".`;
      this.auditLog.push({
        toolName,
        argsSummary,
        ok: false,
        deniedByPermission: true,
        durationMs: Date.now() - started,
        errorMessage: message,
      });
      return { ok: false, denied: true, data: { error: message } };
    }

    if (this.callCount >= deps.policy.maxToolCallsPerRun) {
      const message = `Reached tool-call limit (${deps.policy.maxToolCallsPerRun}); synthesize an answer from already gathered evidence.`;
      this.auditLog.push({
        toolName,
        argsSummary,
        ok: false,
        deniedByPermission: true,
        durationMs: Date.now() - started,
        errorMessage: message,
      });
      return { ok: false, denied: true, data: { error: message, limitReached: true } };
    }

    this.callCount += 1;
    try {
      const result = await tool.execute(rawArgs, deps, signal);
      this.auditLog.push({
        toolName,
        argsSummary,
        ok: result.ok,
        deniedByPermission: Boolean(result.denied),
        durationMs: Math.max(0, Date.now() - started),
        ...(typeof result.data["error"] === "string" ? { errorMessage: result.data["error"] } : {}),
      });
      return result;
    } catch (error) {
      const rawMsg = error instanceof Error ? error.message : String(error);
      const errCode =
        error !== null && typeof error === "object" && "code" in error && typeof error.code === "string"
          ? error.code
          : "TOOL_ERROR";
      const safeMsg = rawMsg.replace(/[a-zA-Z]:\\[^\s'"]+|\/(?:Users|home|etc|var|tmp)\/[^\s'"]+/g, "[redacted-path]");
      this.auditLog.push({
        toolName,
        argsSummary,
        ok: false,
        deniedByPermission: false,
        durationMs: Math.max(0, Date.now() - started),
        errorMessage: `${errCode}: ${safeMsg}`,
      });
      return { ok: false, data: { error: `Tool "${toolName}" failed (${errCode}): ${safeMsg}` } };
    }
  }
}
