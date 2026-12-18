import { createHash } from "node:crypto";
import path from "node:path";
import type {
  ArchitectureCertainty,
  ArchitectureEdgeKind,
  ArchitectureFramework,
  ArchitectureLayer,
  StoredArchitectureEdgeRecord,
  StoredArchitectureNodeRecord,
  StoredExportRecord,
  StoredFileRecord,
  StoredImportRecord,
  StoredRelationshipRecord,
  StoredSymbolRecord,
  StoredSymbolReferenceRecord,
} from "./types.js";

function createArchId(parts: readonly string[]): string {
  return createHash("sha256").update(parts.join("::")).digest("hex").slice(0, 24);
}

export interface ArchitectureNodeMetadata {
  readonly handlerNames?: readonly string[];
  readonly injectedTypes?: Readonly<Record<string, string>>;
  readonly sqlOperation?: "SELECT" | "INSERT" | "UPDATE" | "DELETE" | "ORM";
  readonly ormEntity?: string;
  readonly eventType?: string;
  readonly targetFilesHint?: readonly string[];
}

export function normalizeRoutePath(raw: string): string {
  const withoutOrigin = raw.replace(/^https?:\/\/[^/]+/i, "");
  const withoutQuery = withoutOrigin.split("?")[0]?.split("#")[0] ?? withoutOrigin;
  const normalizedParams = withoutQuery
    .replace(/\$\{[^}]+\}/g, ":param")
    .replace(/\{[^}]+\}/g, ":param")
    .replace(/:[a-zA-Z0-9_]+/g, ":param");
  const collapsed = normalizedParams.replace(/\/{2,}/g, "/").trim();
  const ensuredLeading = collapsed.startsWith("/") ? collapsed : `/${collapsed}`;
  const trimmedTrailing =
    ensuredLeading.length > 1 ? ensuredLeading.replace(/\/+$/, "") : ensuredLeading;
  return trimmedTrailing.toLowerCase();
}

function parseNodeMetadata(rawJson: string): ArchitectureNodeMetadata {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    if (typeof parsed === "object" && parsed !== null) {
      return parsed as ArchitectureNodeMetadata;
    }
  } catch {
    // Ignore malformed metadata JSON
  }
  return {};
}

function findEnclosingSymbol(
  symbols: readonly StoredSymbolRecord[],
  line: number
): StoredSymbolRecord | null {
  let best: StoredSymbolRecord | null = null;
  let bestSpan = Number.POSITIVE_INFINITY;
  for (const sym of symbols) {
    if (sym.kind === "import" || sym.kind === "export") {
      continue;
    }
    if (sym.startLine <= line && line <= sym.endLine) {
      const span = sym.endLine - sym.startLine;
      if (span <= bestSpan) {
        bestSpan = span;
        best = sym;
      }
    }
  }
  return best;
}

function isTestFilePath(relativePath: string): boolean {
  const posix = relativePath.replace(/\\/g, "/").toLowerCase();
  return (
    posix.includes("/tests/") ||
    posix.includes("/test/") ||
    posix.includes("/__tests__/") ||
    /\.(test|spec)\.(ts|tsx|js|jsx|mts|cts|mjs|cjs|py)$/.test(posix) ||
    /test\.java$/.test(posix) ||
    /tests\.java$/.test(posix)
  );
}

function cleanSnippet(line: string, maxLen = 160): string {
  return line.trim().replace(/\s+/g, " ").slice(0, maxLen);
}

function extractSqlTables(
  lineText: string
): readonly { readonly op: "SELECT" | "INSERT" | "UPDATE" | "DELETE"; readonly table: string }[] {
  const results: { readonly op: "SELECT" | "INSERT" | "UPDATE" | "DELETE"; readonly table: string }[] = [];
  const patterns: readonly {
    readonly op: "SELECT" | "INSERT" | "UPDATE" | "DELETE";
    readonly regex: RegExp;
  }[] = [
    { op: "SELECT", regex: /\bSELECT\b[\s\S]*?\bFROM\s+[`"']?([a-zA-Z_][a-zA-Z0-9_]*)[`"']?/gi },
    { op: "SELECT", regex: /\bJOIN\s+[`"']?([a-zA-Z_][a-zA-Z0-9_]*)[`"']?/gi },
    { op: "INSERT", regex: /\bINSERT\s+INTO\s+[`"']?([a-zA-Z_][a-zA-Z0-9_]*)[`"']?/gi },
    { op: "UPDATE", regex: /\bUPDATE\s+[`"']?([a-zA-Z_][a-zA-Z0-9_]*)[`"']?\s+SET\b/gi },
    { op: "DELETE", regex: /\bDELETE\s+FROM\s+[`"']?([a-zA-Z_][a-zA-Z0-9_]*)[`"']?/gi },
  ];
  const seen = new Set<string>();
  for (const { op, regex } of patterns) {
    regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = regex.exec(lineText)) !== null) {
      const table = m[1];
      if (!table) continue;
      const lower = table.toLowerCase();
      if (lower === "where" || lower === "set" || lower === "values" || lower === "dual") {
        continue;
      }
      const key = `${op}:${lower}`;
      if (!seen.has(key)) {
        seen.add(key);
        results.push({ op, table });
      }
    }
  }
  return results;
}

function inferRoleLayerFromName(name: string, relativePath: string): ArchitectureLayer | null {
  const lowerName = name.toLowerCase();
  const lowerPath = relativePath.toLowerCase();
  if (lowerName.endsWith("controller") || lowerPath.includes("/controllers/")) {
    return "controller";
  }
  if (lowerName.endsWith("service") || lowerPath.includes("/services/")) {
    return "service";
  }
  if (
    lowerName.endsWith("repository") ||
    lowerName.endsWith("repo") ||
    lowerName.endsWith("dao") ||
    lowerPath.includes("/repositories/") ||
    lowerPath.includes("/repository/")
  ) {
    return "repository";
  }
  if (lowerName.endsWith("entity") || lowerName.endsWith("model") || lowerPath.includes("/entities/")) {
    return "entity";
  }
  if (lowerPath.includes("/routes/") || lowerName.endsWith("router") || lowerName.endsWith("routes")) {
    return "express_route";
  }
  return null;
}

export function extractFileArchitectureNodes(options: {
  readonly file: StoredFileRecord;
  readonly sourceText: string;
  readonly symbols: readonly StoredSymbolRecord[];
}): readonly StoredArchitectureNodeRecord[] {
  const { file, sourceText, symbols } = options;
  const lines = sourceText.split(/\r?\n/);
  const nodes: StoredArchitectureNodeRecord[] = [];
  const seenIds = new Set<string>();

  const pushNode = (input: {
    readonly symbolId: string | null;
    readonly layer: ArchitectureLayer;
    readonly framework: ArchitectureFramework;
    readonly name: string;
    readonly routeMethod?: string | null;
    readonly routePath?: string | null;
    readonly tableOrEntity?: string | null;
    readonly metadata?: ArchitectureNodeMetadata;
    readonly startLine: number;
    readonly endLine: number;
    readonly evidenceSnippet: string;
  }): void => {
    const id = createArchId([
      file.id,
      input.layer,
      input.name,
      String(input.startLine),
      input.routeMethod ?? "",
      input.routePath ?? "",
      input.tableOrEntity ?? "",
    ]);
    if (seenIds.has(id)) {
      return;
    }
    seenIds.add(id);
    nodes.push({
      id,
      fileId: file.id,
      workspaceId: file.workspaceId,
      symbolId: input.symbolId,
      layer: input.layer,
      framework: input.framework,
      name: input.name,
      routeMethod: input.routeMethod ?? null,
      routePath: input.routePath ?? null,
      tableOrEntity: input.tableOrEntity ?? null,
      metadataJson: JSON.stringify(input.metadata ?? {}),
      startLine: input.startLine,
      endLine: input.endLine,
      evidenceSnippet: input.evidenceSnippet,
    });
  };

  if (isTestFilePath(file.relativePath)) {
    const primary = symbols.find((s) => s.kind !== "import" && s.kind !== "export") ?? null;
    pushNode({
      symbolId: primary?.id ?? null,
      layer: "test_suite",
      framework: "generic",
      name: path.posix.basename(file.relativePath.replace(/\\/g, "/")),
      startLine: 1,
      endLine: Math.max(1, lines.length),
      evidenceSnippet: cleanSnippet(lines[0] ?? file.relativePath),
    });
    return nodes;
  }

  const isEcma =
    file.language === "javascript" ||
    file.language === "jsx" ||
    file.language === "typescript" ||
    file.language === "tsx";

  if (isEcma) {
    // 1. Collect injected constructor/local types for DI tracking in TS/JS
    const fileInjectedTypes: Record<string, string> = {};
    for (const line of lines) {
      const paramMatch = /(?:private|protected|public)?\s*(?:readonly\s+)?([a-zA-Z_$][a-zA-Z0-9_$]*)\s*:\s*([A-Z][a-zA-Z0-9_]*)/.exec(
        line
      );
      if (paramMatch?.[1] && paramMatch[2]) {
        fileInjectedTypes[paramMatch[1]] = paramMatch[2];
      }
      const newMatch = /(?:const|let|var)\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\s*=\s*new\s+([A-Z][a-zA-Z0-9_]*)\s*\(/.exec(
        line
      );
      if (newMatch?.[1] && newMatch[2]) {
        fileInjectedTypes[newMatch[1]] = newMatch[2];
      }
    }

    // 2. Symbol-level architectural roles (Controller / Service / Repository / React component)
    for (const sym of symbols) {
      if (sym.kind !== "class" && sym.kind !== "function" && sym.kind !== "method") {
        continue;
      }
      const role = inferRoleLayerFromName(sym.name, file.relativePath);
      if (role !== null) {
        pushNode({
          symbolId: sym.id,
          layer: role,
          framework: role === "express_route" ? "express" : "generic",
          name: sym.name,
          metadata:
            Object.keys(fileInjectedTypes).length > 0
              ? { injectedTypes: fileInjectedTypes }
              : {},
          startLine: sym.startLine,
          endLine: sym.endLine,
          evidenceSnippet: cleanSnippet(sym.signature ?? lines[sym.startLine - 1] ?? sym.name),
        });
      }
    }

    // 3. Scan source lines for UI event handlers, frontend API calls, Express routes, Prisma/ORM/SQL
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx] ?? "";
      const trimmed = line.trim();
      if (trimmed === "" || trimmed.startsWith("//") || trimmed.startsWith("*")) {
        continue;
      }
      const lineNum = idx + 1;
      const enclosing = findEnclosingSymbol(symbols, lineNum);

      // React JSX event handlers: onClick={handleSubmit} / onSubmit={(e) => doSave(e)} / addEventListener
      const jsxRegex = /\b(on[A-Z][a-zA-Z0-9]*)\s*=\s*\{([^}]+)\}/g;
      let jsxMatch: RegExpExecArray | null;
      while ((jsxMatch = jsxRegex.exec(line)) !== null) {
        const eventType = jsxMatch[1] ?? "onEvent";
        const expr = jsxMatch[2]?.trim() ?? "";
        const handlerNames = Array.from(
          new Set(
            [...expr.matchAll(/\b([a-zA-Z_$][a-zA-Z0-9_$]*)\b/g)]
              .map((m) => m[1] ?? "")
              .filter((id) => id !== "" && id !== "e" && id !== "event" && id !== "this")
          )
        ).slice(0, 5);
        pushNode({
          symbolId: enclosing?.id ?? null,
          layer: "ui_event",
          framework: "react",
          name: enclosing ? `${enclosing.name}.${eventType}` : eventType,
          metadata: { eventType, handlerNames },
          startLine: lineNum,
          endLine: lineNum,
          evidenceSnippet: cleanSnippet(line),
        });
      }

      const domEvtMatch = /\.addEventListener\(\s*['"`]([a-zA-Z0-9_-]+)['"`]\s*,\s*([a-zA-Z_$][a-zA-Z0-9_$.]*)/.exec(
        line
      );
      if (domEvtMatch?.[1] && domEvtMatch[2]) {
        pushNode({
          symbolId: enclosing?.id ?? null,
          layer: "ui_event",
          framework: "react",
          name: enclosing ? `${enclosing.name}.${domEvtMatch[1]}` : domEvtMatch[1],
          metadata: { eventType: domEvtMatch[1], handlerNames: [domEvtMatch[2].split(".").pop() ?? domEvtMatch[2]] },
          startLine: lineNum,
          endLine: lineNum,
          evidenceSnippet: cleanSnippet(line),
        });
      }

      // Frontend API calls: fetch("/api/...", { method: "POST" }) or fetch(`/api/${id}`)
      const fetchMatch = /\bfetch\(\s*(['"`])([^'"`]+)\1(?:\s*,\s*([^;]+))?/.exec(line);
      if (fetchMatch?.[2]) {
        const nextTwoLines = `${line} ${lines[idx + 1] ?? ""} ${lines[idx + 2] ?? ""}`;
        const methodMatch = /\bmethod\s*:\s*['"`]([A-Za-z]+)['"`]/i.exec(nextTwoLines);
        const routeMethod = (methodMatch?.[1] ?? "GET").toUpperCase();
        const rawRoute = fetchMatch[2];
        pushNode({
          symbolId: enclosing?.id ?? null,
          layer: "frontend_api",
          framework: "react",
          name: `${routeMethod} ${rawRoute}`,
          routeMethod,
          routePath: normalizeRoutePath(rawRoute),
          startLine: lineNum,
          endLine: lineNum,
          evidenceSnippet: cleanSnippet(line),
        });
      }

      // axios.post("/api/...") / apiClient.get("/api/...") / http.put(...)
      const axiosMatch = /\b(?:axios|api|apiClient|http|client)\.(get|post|put|patch|delete)\s*(?:<[^>]*>)?\(\s*(['"`])([^'"`]+)\2/i.exec(
        line
      );
      if (axiosMatch?.[1] && axiosMatch[3]) {
        const routeMethod = axiosMatch[1].toUpperCase();
        const rawRoute = axiosMatch[3];
        pushNode({
          symbolId: enclosing?.id ?? null,
          layer: "frontend_api",
          framework: "react",
          name: `${routeMethod} ${rawRoute}`,
          routeMethod,
          routePath: normalizeRoutePath(rawRoute),
          startLine: lineNum,
          endLine: lineNum,
          evidenceSnippet: cleanSnippet(line),
        });
      }

      // Express routes & middleware: app.post("/api/orders", authMiddleware, createOrder)
      const expressMatch = /\b(app|router|[a-zA-Z_$][a-zA-Z0-9_$]*Router)\.(get|post|put|patch|delete|all|use)\(\s*(['"`])([^'"`]+)\3\s*,\s*([^)]+)/i.exec(
        line
      );
      if (expressMatch?.[2] && expressMatch[4]) {
        const rawVerb = expressMatch[2].toUpperCase();
        const rawRoute = expressMatch[4];
        const handlersRaw = expressMatch[5] ?? "";
        const handlerNames = handlersRaw
          .split(",")
          .map((part) => part.trim())
          .map((part) => {
            const bound = part.match(/^([a-zA-Z_$][a-zA-Z0-9_$.]*)/);
            return (bound?.[1] ?? "").replace(/\.bind$/, "");
          })
          .filter((h) => h.length > 0 && h !== "async" && h !== "function");

        pushNode({
          symbolId: enclosing?.id ?? null,
          layer: rawVerb === "USE" ? "express_middleware" : "express_route",
          framework: "express",
          name: `${rawVerb} ${rawRoute}`,
          routeMethod: rawVerb,
          routePath: normalizeRoutePath(rawRoute),
          metadata: { handlerNames, injectedTypes: fileInjectedTypes },
          startLine: lineNum,
          endLine: lineNum,
          evidenceSnippet: cleanSnippet(line),
        });
      }

      // Express chained route: router.route("/path").get(listFn).post(createFn)
      const routeChainMatch = /\.route\(\s*(['"`])([^'"`]+)\1\s*\)/.exec(line);
      if (routeChainMatch?.[2]) {
        const chainWindow = `${line} ${lines[idx + 1] ?? ""} ${lines[idx + 2] ?? ""}`;
        const verbMatches = [...chainWindow.matchAll(/\.(get|post|put|patch|delete)\(\s*([a-zA-Z_$][a-zA-Z0-9_$.]*)/gi)];
        for (const vm of verbMatches) {
          const verb = (vm[1] ?? "GET").toUpperCase();
          const handler = vm[2] ?? "";
          pushNode({
            symbolId: enclosing?.id ?? null,
            layer: "express_route",
            framework: "express",
            name: `${verb} ${routeChainMatch[2]}`,
            routeMethod: verb,
            routePath: normalizeRoutePath(routeChainMatch[2]),
            metadata: { handlerNames: handler ? [handler] : [], injectedTypes: fileInjectedTypes },
            startLine: lineNum,
            endLine: lineNum,
            evidenceSnippet: cleanSnippet(line),
          });
        }
      }

      // Prisma / TypeORM / Sequelize / raw SQL database interaction
      const prismaMatch = /\bprisma\.([a-zA-Z_][a-zA-Z0-9_]*)\.(findMany|findFirst|findUnique|create|update|delete|upsert|count)\s*\(/.exec(
        line
      );
      if (prismaMatch?.[1] && prismaMatch[2]) {
        pushNode({
          symbolId: enclosing?.id ?? null,
          layer: "database_query",
          framework: "prisma_or_orm",
          name: `prisma.${prismaMatch[1]}.${prismaMatch[2]}`,
          tableOrEntity: prismaMatch[1],
          metadata: { sqlOperation: "ORM", ormEntity: prismaMatch[1] },
          startLine: lineNum,
          endLine: lineNum,
          evidenceSnippet: cleanSnippet(line),
        });
      }

      const typeormMatch = /\bgetRepository\(\s*([A-Z][a-zA-Z0-9_]*)\s*\)|\.createQueryBuilder\(\s*['"`]([a-zA-Z_][a-zA-Z0-9_]*)['"`]/.exec(
        line
      );
      const ormEntity = typeormMatch?.[1] ?? typeormMatch?.[2];
      if (ormEntity) {
        pushNode({
          symbolId: enclosing?.id ?? null,
          layer: "database_query",
          framework: "prisma_or_orm",
          name: `orm:${ormEntity}`,
          tableOrEntity: ormEntity,
          metadata: { sqlOperation: "ORM", ormEntity },
          startLine: lineNum,
          endLine: lineNum,
          evidenceSnippet: cleanSnippet(line),
        });
      }

      for (const sqlHit of extractSqlTables(line)) {
        pushNode({
          symbolId: enclosing?.id ?? null,
          layer: "database_query",
          framework: "sql",
          name: `${sqlHit.op} ${sqlHit.table}`,
          tableOrEntity: sqlHit.table,
          metadata: { sqlOperation: sqlHit.op },
          startLine: lineNum,
          endLine: lineNum,
          evidenceSnippet: cleanSnippet(line),
        });
      }
    }
    return nodes;
  }

  if (file.language === "java") {
    const classSymbols = symbols.filter((s) => s.kind === "class" || s.kind === "interface");
    const methodSymbols = symbols.filter((s) => s.kind === "method");

    const collectDeclarationAnnotations = (
      startLine: number,
      endLine: number
    ): readonly { readonly line: number; readonly text: string }[] => {
      const above: { readonly line: number; readonly text: string }[] = [];
      for (let ln = startLine - 1; ln >= Math.max(1, startLine - 8); ln -= 1) {
        const text = (lines[ln - 1] ?? "").trim();
        if (text === "") {
          continue;
        }
        if (text.startsWith("@")) {
          above.unshift({ line: ln, text });
          continue;
        }
        break;
      }
      const insideHeader: { readonly line: number; readonly text: string }[] = [];
      const scanTo = Math.min(endLine, startLine + 8);
      for (let ln = startLine; ln <= scanTo; ln += 1) {
        const text = (lines[ln - 1] ?? "").trim();
        if (text.startsWith("@")) {
          insideHeader.push({ line: ln, text });
        } else if (text.includes("{") || text.includes(";")) {
          break;
        }
      }
      return [...above, ...insideHeader];
    };

    const classInjectedTypes: Record<string, string> = {};
    for (const line of lines) {
      const fieldMatch = /(?:private|protected|public)?\s*(?:final\s+)?([A-Z][a-zA-Z0-9_<>,\s]*?)\s+([a-z][a-zA-Z0-9_]*)\s*(?:;|,|\))/.exec(
        line
      );
      if (fieldMatch?.[1] && fieldMatch[2]) {
        const cleanType = fieldMatch[1].replace(/<[^>]*>/g, "").trim();
        if (/^[A-Z][a-zA-Z0-9_]*$/.test(cleanType)) {
          classInjectedTypes[fieldMatch[2]] = cleanType;
        }
      }
    }

    let classBaseRoute = "";
    for (const cls of classSymbols) {
      const anns = collectDeclarationAnnotations(cls.startLine, cls.endLine);
      const annText = anns.map((a) => a.text).join(" ");
      const header = cls.signature ?? lines[cls.startLine - 1] ?? "";

      const baseMapMatch = /@RequestMapping\(\s*(?:value\s*=\s*|path\s*=\s*)?["']([^"']+)["']/.exec(
        annText
      );
      if (baseMapMatch?.[1]) {
        classBaseRoute = baseMapMatch[1];
      }

      const tableMatch = /@Table\([^)]*\bname\s*=\s*["']([^"']+)["']/.exec(annText);
      const jpaRepoMatch = /extends\s+(?:JpaRepository|CrudRepository|PagingAndSortingRepository|Repository)<\s*([A-Z][a-zA-Z0-9_]*)/.exec(
        header
      );

      let layer: ArchitectureLayer | null = inferRoleLayerFromName(cls.name, file.relativePath);
      if (/@(?:RestController|Controller)\b/.test(annText)) {
        layer = "controller";
      } else if (/@(?:Service|Component)\b/.test(annText)) {
        layer = "service";
      } else if (/@Repository\b/.test(annText) || jpaRepoMatch) {
        layer = "repository";
      } else if (/@Entity\b/.test(annText)) {
        layer = "entity";
      }

      if (layer !== null) {
        pushNode({
          symbolId: cls.id,
          layer,
          framework: "spring",
          name: cls.name,
          routePath: classBaseRoute ? normalizeRoutePath(classBaseRoute) : null,
          tableOrEntity:
            tableMatch?.[1] ??
            jpaRepoMatch?.[1] ??
            (layer === "entity" ? cls.name : null),
          metadata: {
            injectedTypes: classInjectedTypes,
            ...(jpaRepoMatch?.[1] ? { ormEntity: jpaRepoMatch[1] } : {}),
          },
          startLine: cls.startLine,
          endLine: cls.endLine,
          evidenceSnippet: cleanSnippet(`${annText} ${header}`),
        });
      }
    }

    for (const m of methodSymbols) {
      const anns = collectDeclarationAnnotations(m.startLine, m.endLine);
      const annText = anns.map((a) => a.text).join(" ");

      const mapMatch = /@(GetMapping|PostMapping|PutMapping|DeleteMapping|PatchMapping|RequestMapping)\(([^)]*)\)/.exec(
        annText
      );
      if (mapMatch?.[1]) {
        const annName = mapMatch[1];
        const params = mapMatch[2] ?? "";
        const pathMatch = /(?:value\s*=\s*|path\s*=\s*)?["']([^"']+)["']/.exec(params);
        const rawSubPath = pathMatch?.[1] ?? "";
        const joinedRaw =
          classBaseRoute && rawSubPath
            ? `${classBaseRoute.replace(/\/+$/, "")}/${rawSubPath.replace(/^\/+/, "")}`
            : classBaseRoute || rawSubPath || "/";

        let routeMethod = "GET";
        if (annName === "PostMapping") routeMethod = "POST";
        else if (annName === "PutMapping") routeMethod = "PUT";
        else if (annName === "DeleteMapping") routeMethod = "DELETE";
        else if (annName === "PatchMapping") routeMethod = "PATCH";
        else if (annName === "RequestMapping") {
          const explicitMethod = /RequestMethod\.(GET|POST|PUT|DELETE|PATCH)/.exec(params);
          routeMethod = explicitMethod?.[1] ?? "REQUEST";
        }

        pushNode({
          symbolId: m.id,
          layer: "controller",
          framework: "spring",
          name: `${routeMethod} ${joinedRaw} -> ${m.name}`,
          routeMethod,
          routePath: normalizeRoutePath(joinedRaw),
          metadata: { injectedTypes: classInjectedTypes, handlerNames: [m.name] },
          startLine: m.startLine,
          endLine: m.endLine,
          evidenceSnippet: cleanSnippet(`${annText} ${m.signature ?? m.name}`),
        });
      }

      const queryMatch = /@Query\(\s*(?:value\s*=\s*)?["']([^"']+)["']/.exec(annText);
      if (queryMatch?.[1]) {
        for (const sqlHit of extractSqlTables(queryMatch[1])) {
          pushNode({
            symbolId: m.id,
            layer: "database_query",
            framework: "spring",
            name: `@Query ${sqlHit.op} ${sqlHit.table}`,
            tableOrEntity: sqlHit.table,
            metadata: { sqlOperation: sqlHit.op },
            startLine: m.startLine,
            endLine: m.endLine,
            evidenceSnippet: cleanSnippet(annText),
          });
        }
      }
    }

    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx] ?? "";
      if (line.includes("createNativeQuery") || line.includes("createQuery") || line.includes("jdbcTemplate")) {
        const enclosing = findEnclosingSymbol(symbols, idx + 1);
        for (const sqlHit of extractSqlTables(line)) {
          pushNode({
            symbolId: enclosing?.id ?? null,
            layer: "database_query",
            framework: "sql",
            name: `${sqlHit.op} ${sqlHit.table}`,
            tableOrEntity: sqlHit.table,
            metadata: { sqlOperation: sqlHit.op },
            startLine: idx + 1,
            endLine: idx + 1,
            evidenceSnippet: cleanSnippet(line),
          });
        }
      }
    }
    return nodes;
  }

  // Python: keep structural parsing lightweight without claiming full framework semantics
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx] ?? "";
    const enclosing = findEnclosingSymbol(symbols, idx + 1);
    for (const sqlHit of extractSqlTables(line)) {
      pushNode({
        symbolId: enclosing?.id ?? null,
        layer: "database_query",
        framework: "sql",
        name: `${sqlHit.op} ${sqlHit.table}`,
        tableOrEntity: sqlHit.table,
        metadata: { sqlOperation: sqlHit.op },
        startLine: idx + 1,
        endLine: idx + 1,
        evidenceSnippet: cleanSnippet(line),
      });
    }
  }
  return nodes;
}

export interface ArchitectureResolutionInput {
  readonly files: readonly StoredFileRecord[];
  readonly symbols: readonly StoredSymbolRecord[];
  readonly imports: readonly StoredImportRecord[];
  readonly exports: readonly StoredExportRecord[];
  readonly references: readonly StoredSymbolReferenceRecord[];
  readonly relationships: readonly StoredRelationshipRecord[];
  readonly nodes: readonly StoredArchitectureNodeRecord[];
}

export function resolveWorkspaceArchitectureEdges(
  input: ArchitectureResolutionInput
): readonly StoredArchitectureEdgeRecord[] {
  const fileById = new Map(input.files.map((f) => [f.id, f]));
  const symbolsByFile = new Map<string, StoredSymbolRecord[]>();
  for (const sym of input.symbols) {
    const arr = symbolsByFile.get(sym.fileId) ?? [];
    arr.push(sym);
    symbolsByFile.set(sym.fileId, arr);
  }

  const symbolById = new Map(input.symbols.map((s) => [s.id, s]));
  const nodesByFile = new Map<string, StoredArchitectureNodeRecord[]>();
  for (const n of input.nodes) {
    const arr = nodesByFile.get(n.fileId) ?? [];
    arr.push(n);
    nodesByFile.set(n.fileId, arr);
  }

  const edges: StoredArchitectureEdgeRecord[] = [];
  const seenIds = new Set<string>();

  const pushEdge = (edge: Omit<StoredArchitectureEdgeRecord, "id">): void => {
    const id = createArchId([
      edge.sourceFileId,
      edge.sourceNodeId ?? "",
      edge.sourceSymbolId ?? "",
      edge.targetFileId ?? "",
      edge.targetNodeId ?? "",
      edge.targetSymbolId ?? "",
      edge.edgeKind,
      String(edge.evidenceLine),
    ]);
    if (seenIds.has(id)) {
      return;
    }
    seenIds.add(id);
    edges.push({ id, ...edge });
  };

  // Index backend route nodes (Express & Spring)
  const backendRoutes = input.nodes.filter(
    (n) =>
      (n.layer === "express_route" || (n.layer === "controller" && n.routePath !== null)) &&
      n.routePath !== null
  );

  // Express mount prefixes: e.g. app.use("/api/orders", ordersRouter)
  const mountPrefixes = input.nodes.filter((n) => n.layer === "express_middleware" && n.routePath);

  const expandRouteVariants = (routeNode: StoredArchitectureNodeRecord): readonly string[] => {
    const basePath = routeNode.routePath ?? "";
    const variants = [basePath];
    if (routeNode.framework === "express") {
      const fileRels = input.relationships.filter(
        (r) => r.targetFileId === routeNode.fileId && r.relationshipType === "imports"
      );
      for (const rel of fileRels) {
        const mounterMounts = mountPrefixes.filter((m) => m.fileId === rel.fileId && m.routePath);
        for (const m of mounterMounts) {
          const prefix = m.routePath === "/" ? "" : (m.routePath ?? "");
          const combined = normalizeRoutePath(`${prefix}${basePath}`);
          if (!variants.includes(combined)) {
            variants.push(combined);
          }
        }
      }
    }
    return variants;
  };

  const expandedRoutes = backendRoutes.map((node) => ({
    node,
    variants: expandRouteVariants(node),
  }));

  // 1. UI Event -> handler & UI Component -> frontend_api call
  for (const uiNode of input.nodes.filter((n) => n.layer === "ui_event")) {
    const meta = parseNodeMetadata(uiNode.metadataJson);
    const handlers = meta.handlerNames ?? [];
    const fileSymbols = symbolsByFile.get(uiNode.fileId) ?? [];
    for (const hName of handlers) {
      const localTarget = fileSymbols.find((s) => s.name === hName);
      if (localTarget) {
        pushEdge({
          workspaceId: uiNode.workspaceId,
          sourceFileId: uiNode.fileId,
          sourceNodeId: uiNode.id,
          sourceSymbolId: uiNode.symbolId,
          targetFileId: uiNode.fileId,
          targetNodeId: null,
          targetSymbolId: localTarget.id,
          edgeKind: "event_handler",
          certainty: "confirmed",
          confidence: 0.92,
          reason: `JSX/DOM event ${meta.eventType ?? ""} invokes handler ${hName}`,
          evidenceLine: uiNode.startLine,
          evidenceSnippet: uiNode.evidenceSnippet,
        });
      }
    }
  }

  const allUiEvents = input.nodes.filter((n) => n.layer === "ui_event");
  for (const apiNode of input.nodes.filter((n) => n.layer === "frontend_api")) {
    // Link enclosing symbol / UI event (same-file or cross-file API client module) to frontend API node
    if (apiNode.symbolId) {
      const encSym = symbolById.get(apiNode.symbolId);
      if (encSym) {
        for (const ui of allUiEvents) {
          const uiMeta = parseNodeMetadata(ui.metadataJson);
          const sameFileMatch = ui.fileId === apiNode.fileId && uiMeta.handlerNames?.includes(encSym.name);
          const crossFileRel =
            !sameFileMatch && ui.fileId !== apiNode.fileId
              ? input.relationships.find(
                  (r) =>
                    r.fileId === ui.fileId &&
                    (r.relationshipType === "calls" || r.relationshipType === "imports") &&
                    (r.targetSymbolId === apiNode.symbolId ||
                      (r.targetFileId === apiNode.fileId &&
                        (uiMeta.handlerNames?.includes(encSym.name) ?? false)))
                )
              : undefined;

          if (sameFileMatch || crossFileRel) {
            const certainty: ArchitectureCertainty =
              sameFileMatch || crossFileRel?.resolutionStatus === "confirmed" ? "confirmed" : "probable";
            pushEdge({
              workspaceId: apiNode.workspaceId,
              sourceFileId: ui.fileId,
              sourceNodeId: ui.id,
              sourceSymbolId: ui.symbolId,
              targetFileId: apiNode.fileId,
              targetNodeId: apiNode.id,
              targetSymbolId: apiNode.symbolId,
              edgeKind: "frontend_api_call",
              certainty,
              confidence: certainty === "confirmed" ? 0.9 : 0.72,
              reason: `Handler ${ui.name} triggers HTTP ${apiNode.name} via ${encSym.name}`,
              evidenceLine: apiNode.startLine,
              evidenceSnippet: apiNode.evidenceSnippet,
            });
          }
        }
      }
    }

    // 2. HTTP route match: Frontend API -> Express / Spring route
    const callPath = apiNode.routePath;
    if (!callPath) continue;
    const callMethod = (apiNode.routeMethod ?? "GET").toUpperCase();

    for (const candidate of expandedRoutes) {
      const rMethod = (candidate.node.routeMethod ?? "GET").toUpperCase();
      const exactPath = candidate.variants.includes(callPath);
      const suffixMatch =
        !exactPath &&
        candidate.variants.some(
          (v) =>
            v.length > 1 &&
            (callPath.endsWith(v) || v.endsWith(callPath))
        );

      if (!exactPath && !suffixMatch) {
        continue;
      }

      const methodMatches =
        rMethod === callMethod || rMethod === "REQUEST" || rMethod === "ALL";
      const certainty: ArchitectureCertainty =
        exactPath && methodMatches && expandedRoutes.filter((r) => r.variants.includes(callPath)).length === 1
          ? "confirmed"
          : "probable";

      pushEdge({
        workspaceId: apiNode.workspaceId,
        sourceFileId: apiNode.fileId,
        sourceNodeId: apiNode.id,
        sourceSymbolId: apiNode.symbolId,
        targetFileId: candidate.node.fileId,
        targetNodeId: candidate.node.id,
        targetSymbolId: candidate.node.symbolId,
        edgeKind: "http_route_match",
        certainty,
        confidence: certainty === "confirmed" ? 0.9 : 0.62,
        reason: `${apiNode.name} matches backend route ${candidate.node.name}`,
        evidenceLine: apiNode.startLine,
        evidenceSnippet: apiNode.evidenceSnippet,
      });
    }
  }

  // 3. Route/Controller -> Service -> Repository via relationships, handlerNames, and DI field calls
  const allRoleNodes = input.nodes.filter(
    (n) =>
      n.layer === "express_route" ||
      n.layer === "controller" ||
      n.layer === "service" ||
      n.layer === "repository"
  );

  for (const node of allRoleNodes) {
    const meta = parseNodeMetadata(node.metadataJson);
    const fileNodes = nodesByFile.get(node.fileId) ?? [];
    const fileRefs = input.references.filter((r) => r.fileId === node.fileId);
    const fileRels = input.relationships.filter((r) => r.fileId === node.fileId);

    // 3a. Express route -> handler function/controller symbol (e.g. controller.create or local handler)
    if (node.layer === "express_route" && meta.handlerNames) {
      for (const hExpr of meta.handlerNames) {
        const parts = hExpr.split(".");
        const fnName = parts[parts.length - 1] ?? hExpr;
        const qual = parts.length > 1 ? parts[0] : null;

        // Check confirmed/ambiguous relationship from CrossFileResolver
        const matchingRel = fileRels.find(
          (r) =>
            r.targetSymbolId !== null &&
            (symbolById.get(r.targetSymbolId)?.name === fnName || r.targetName === fnName)
        );
        if (matchingRel?.targetSymbolId && matchingRel.targetFileId) {
          const targetRole = input.nodes.find((n) => n.symbolId === matchingRel.targetSymbolId);
          pushEdge({
            workspaceId: node.workspaceId,
            sourceFileId: node.fileId,
            sourceNodeId: node.id,
            sourceSymbolId: node.symbolId,
            targetFileId: matchingRel.targetFileId,
            targetNodeId: targetRole?.id ?? null,
            targetSymbolId: matchingRel.targetSymbolId,
            edgeKind: "controller_to_service",
            certainty: matchingRel.resolutionStatus === "confirmed" ? "confirmed" : "probable",
            confidence: matchingRel.confidence,
            reason: `Route ${node.name} dispatches to ${hExpr}`,
            evidenceLine: node.startLine,
            evidenceSnippet: node.evidenceSnippet,
          });
        } else {
          // Resolve via injected type or local/exported symbol name
          const resolvedType = qual ? meta.injectedTypes?.[qual] : undefined;
          const peerSym = input.symbols.find(
            (s) =>
              s.name === fnName &&
              (!resolvedType ||
                (symbolsByFile.get(s.fileId) ?? []).some((p) => p.name === resolvedType && p.id === s.parentSymbolId))
          );
          if (peerSym) {
            const targetRole =
              input.nodes.find((n) => n.symbolId === peerSym.id && n.id !== node.id) ??
              input.nodes.find((n) => n.fileId === peerSym.fileId && n.id !== node.id);
            pushEdge({
              workspaceId: node.workspaceId,
              sourceFileId: node.fileId,
              sourceNodeId: node.id,
              sourceSymbolId: node.symbolId,
              targetFileId: peerSym.fileId,
              targetNodeId: targetRole?.id ?? null,
              targetSymbolId: peerSym.id,
              edgeKind: "controller_to_service",
              certainty: resolvedType ? "confirmed" : "probable",
              confidence: resolvedType ? 0.85 : 0.6,
              reason: `Route ${node.name} references handler ${hExpr}`,
              evidenceLine: node.startLine,
              evidenceSnippet: node.evidenceSnippet,
            });
          }
        }
      }
    }

    // 3b. Cross-layer calls from controller -> service, service -> repository via CrossFileResolver OR DI type bindings
    const relevantRefs = fileRefs.filter(
      (r) =>
        r.referenceKind === "calls" &&
        r.startLine >= node.startLine &&
        r.startLine <= node.endLine
    );

    for (const ref of relevantRefs) {
      // Check resolved relationship first
      const resolvedRel = fileRels.find(
        (rel) =>
          rel.relationshipType === "calls" &&
          rel.startLine === ref.startLine &&
          rel.targetFileId !== null &&
          rel.targetSymbolId !== null
      );

      let targetSymbol: StoredSymbolRecord | undefined = resolvedRel?.targetSymbolId
        ? symbolById.get(resolvedRel.targetSymbolId)
        : undefined;
      let certainty: ArchitectureCertainty =
        resolvedRel?.resolutionStatus === "confirmed" ? "confirmed" : "probable";

      if (!targetSymbol && ref.qualifierName && meta.injectedTypes?.[ref.qualifierName]) {
        const typeName = meta.injectedTypes[ref.qualifierName]!;
        const typeClass = input.symbols.find(
          (s) => s.name === typeName && (s.kind === "class" || s.kind === "interface")
        );
        if (typeClass) {
          const methodSym = (symbolsByFile.get(typeClass.fileId) ?? []).find(
            (s) => s.parentSymbolId === typeClass.id && s.name === ref.targetName
          );
          targetSymbol = methodSym ?? typeClass;
          certainty = methodSym ? "confirmed" : "probable";
        }
      }

      if (!targetSymbol) continue;

      const targetNodes = nodesByFile.get(targetSymbol.fileId) ?? [];
      const targetLayerNode =
        targetNodes.find(
          (tn) =>
            tn.symbolId === targetSymbol.id &&
            (tn.layer === "service" ||
              tn.layer === "repository" ||
              tn.layer === "controller" ||
              tn.layer === "express_route")
        ) ??
        targetNodes.find(
          (tn) =>
            tn.layer === "service" || tn.layer === "repository" || tn.layer === "controller"
        );
      if (!targetLayerNode) continue;

      let edgeKind: ArchitectureEdgeKind | null = null;
      if (
        (node.layer === "controller" || node.layer === "express_route") &&
        (targetLayerNode.layer === "service" || targetLayerNode.layer === "repository")
      ) {
        edgeKind = "controller_to_service";
      } else if (
        node.layer === "service" &&
        targetLayerNode.layer === "repository"
      ) {
        edgeKind = "service_to_repository";
      } else if (
        node.layer === "controller" &&
        targetLayerNode.layer === "controller" &&
        node.fileId !== targetLayerNode.fileId
      ) {
        edgeKind = "controller_to_service";
      }

      if (edgeKind !== null) {
        pushEdge({
          workspaceId: node.workspaceId,
          sourceFileId: node.fileId,
          sourceNodeId: node.id,
          sourceSymbolId: node.symbolId,
          targetFileId: targetSymbol.fileId,
          targetNodeId: targetLayerNode.id,
          targetSymbolId: targetSymbol.id,
          edgeKind,
          certainty,
          confidence: certainty === "confirmed" ? 0.88 : 0.62,
          reason: `${node.name} invokes ${ref.qualifierName ? `${ref.qualifierName}.` : ""}${ref.targetName} -> ${targetLayerNode.name}`,
          evidenceLine: ref.startLine,
          evidenceSnippet: `${ref.qualifierName ? `${ref.qualifierName}.` : ""}${ref.targetName}()`,
        });
      }
    }

    // Check database queries within same file/symbol bounds
    const matchingQueries = fileNodes.filter(
      (qn) =>
        qn.layer === "database_query" &&
        qn.startLine >= node.startLine &&
        qn.endLine <= node.endLine
    );
    for (const qn of matchingQueries) {
      pushEdge({
        workspaceId: node.workspaceId,
        sourceFileId: node.fileId,
        sourceNodeId: node.id,
        sourceSymbolId: node.symbolId,
        targetFileId: qn.fileId,
        targetNodeId: qn.id,
        targetSymbolId: qn.symbolId,
        edgeKind: "database_access",
        certainty: "confirmed",
        confidence: 0.9,
        reason: `${node.name} executes ${qn.name}`,
        evidenceLine: qn.startLine,
        evidenceSnippet: qn.evidenceSnippet,
      });
    }
  }

  // 4. Repository -> Entity & Database Query -> Entity links
  const entities = input.nodes.filter((n) => n.layer === "entity");
  for (const repoNode of input.nodes.filter((n) => n.layer === "repository")) {
    const entityTarget = repoNode.tableOrEntity;
    if (!entityTarget) continue;
    const matchedEntity = entities.find(
      (e) =>
        e.name.toLowerCase() === entityTarget.toLowerCase() ||
        e.tableOrEntity?.toLowerCase() === entityTarget.toLowerCase()
    );
    if (matchedEntity) {
      pushEdge({
        workspaceId: repoNode.workspaceId,
        sourceFileId: repoNode.fileId,
        sourceNodeId: repoNode.id,
        sourceSymbolId: repoNode.symbolId,
        targetFileId: matchedEntity.fileId,
        targetNodeId: matchedEntity.id,
        targetSymbolId: matchedEntity.symbolId,
        edgeKind: "repository_to_entity",
        certainty: "confirmed",
        confidence: 0.92,
        reason: `Repository ${repoNode.name} manages entity ${matchedEntity.name}`,
        evidenceLine: repoNode.startLine,
        evidenceSnippet: repoNode.evidenceSnippet,
      });
    }
  }

  for (const dbNode of input.nodes.filter((n) => n.layer === "database_query")) {
    if (!dbNode.tableOrEntity) continue;
    const targetLower = dbNode.tableOrEntity.toLowerCase();
    const matchedEntity = entities.find(
      (e) =>
        e.name.toLowerCase() === targetLower ||
        e.tableOrEntity?.toLowerCase() === targetLower ||
        e.name.toLowerCase() === targetLower.replace(/s$/, "")
    );
    if (matchedEntity) {
      pushEdge({
        workspaceId: dbNode.workspaceId,
        sourceFileId: dbNode.fileId,
        sourceNodeId: dbNode.id,
        sourceSymbolId: dbNode.symbolId,
        targetFileId: matchedEntity.fileId,
        targetNodeId: matchedEntity.id,
        targetSymbolId: matchedEntity.symbolId,
        edgeKind: "database_access",
        certainty: "probable",
        confidence: 0.72,
        reason: `Query ${dbNode.name} targets ${matchedEntity.name} (${dbNode.tableOrEntity})`,
        evidenceLine: dbNode.startLine,
        evidenceSnippet: dbNode.evidenceSnippet,
      });
    }
  }

  // 5. Test suite -> tested files/symbols links
  for (const testNode of input.nodes.filter((n) => n.layer === "test_suite")) {
    const testRels = input.relationships.filter(
      (r) =>
        r.fileId === testNode.fileId &&
        r.targetFileId !== null &&
        r.targetFileId !== testNode.fileId &&
        (r.relationshipType === "imports" || r.relationshipType === "calls")
    );
    for (const rel of testRels) {
      const targetFile = rel.targetFileId ? fileById.get(rel.targetFileId) : undefined;
      if (!targetFile || isTestFilePath(targetFile.relativePath)) {
        continue;
      }
      pushEdge({
        workspaceId: testNode.workspaceId,
        sourceFileId: testNode.fileId,
        sourceNodeId: testNode.id,
        sourceSymbolId: rel.sourceSymbolId,
        targetFileId: targetFile.id,
        targetNodeId: null,
        targetSymbolId: rel.targetSymbolId,
        edgeKind: "tests_symbol",
        certainty: rel.resolutionStatus === "confirmed" ? "confirmed" : "probable",
        confidence: rel.confidence,
        reason: `Test ${testNode.name} covers ${targetFile.relativePath} (${rel.targetName})`,
        evidenceLine: rel.startLine ?? 1,
        evidenceSnippet: `${rel.relationshipType} ${rel.targetName}`,
      });
    }
  }

  return edges;
}
