import path from "node:path";
import type { ScannerSettings } from "../contracts/messages.js";
import type { SymbolKind } from "../parser/types.js";
import type { HiveIndexRepository } from "../storage/hiveIndexRepository.js";
import { createFileFilter, normalizeFsPath, toPosixPath } from "../workspace/fileFilter.js";
import type { WorkspaceRoot } from "../workspace/types.js";
import { expandNaturalLanguageConceptHints, stemQueryToken } from "./queryNormalizer.js";
import type { NormalizedQuery, RetrievalCandidate } from "./types.js";

function sanitizeFtsTerm(term: string): string {
  return term.replace(/[^a-zA-Z0-9_]/g, "");
}

const GENERIC_SYNTAX_WORDS: ReadonlySet<string> = new Set([
  "class",
  "classes",
  "interface",
  "interfaces",
  "function",
  "functions",
  "method",
  "methods",
  "enum",
  "type",
  "struct",
  "constructor",
  "def",
  "import",
  "imports",
  "export",
  "exports",
  "calls",
  "called",
  "extends",
  "implements",
]);

function buildFtsMatchQuery(query: NormalizedQuery): string | null {
  const expanded: string[] = [];
  for (const rawTerm of [...query.identifierTokens, ...query.tokens]) {
    const clean = sanitizeFtsTerm(rawTerm);
    if (clean.length < 2 || GENERIC_SYNTAX_WORDS.has(clean.toLowerCase())) {
      continue;
    }
    expanded.push(clean);
    const stem = sanitizeFtsTerm(stemQueryToken(clean));
    if (stem.length >= 4 && stem !== clean.toLowerCase() && !GENERIC_SYNTAX_WORDS.has(stem)) {
      expanded.push(stem);
    }
  }
  if ((query.intent === "hybrid" || query.intent === "text") && query.tokens.length >= 3) {
    for (const hint of expandNaturalLanguageConceptHints(query.tokens)) {
      const clean = sanitizeFtsTerm(hint);
      if (clean.length >= 2 && !GENERIC_SYNTAX_WORDS.has(clean.toLowerCase())) {
        expanded.push(clean);
      }
    }
  }
  const unique = Array.from(new Set(expanded)).slice(0, 16);
  if (unique.length === 0) {
    return null;
  }
  return unique.map((t) => `"${t}"*`).join(" OR ");
}

interface WorkspaceRootMeta {
  readonly rootId: string;
  readonly rootName: string;
}

function buildWorkspaceMetaMap(
  repository: HiveIndexRepository,
  roots: readonly WorkspaceRoot[] | undefined
): ReadonlyMap<string, WorkspaceRootMeta> {
  const rootByPath = new Map<string, WorkspaceRoot>();
  if (roots !== undefined) {
    for (const r of roots) {
      const norm = normalizeFsPath(r.rootPath);
      rootByPath.set(process.platform === "win32" ? norm.toLowerCase() : norm, r);
    }
  }

  const map = new Map<string, WorkspaceRootMeta>();
  for (const ws of repository.getAllWorkspaces()) {
    const normWsPath = normalizeFsPath(ws.rootPath);
    const matchedRoot = rootByPath.get(
      process.platform === "win32" ? normWsPath.toLowerCase() : normWsPath
    );
    map.set(ws.id, {
      rootId: matchedRoot?.id ?? ws.id,
      rootName: matchedRoot?.name ?? ws.name,
    });
  }
  return map;
}

function rootMetaFromWorkspaces(
  workspaceId: string,
  wsMetaMap: ReadonlyMap<string, WorkspaceRootMeta>
): WorkspaceRootMeta {
  return wsMetaMap.get(workspaceId) ?? { rootId: workspaceId, rootName: "workspace" };
}

function isFileAllowed(
  relativePath: string,
  filter: ReturnType<typeof createFileFilter>
): boolean {
  const parts = toPosixPath(relativePath).split("/");
  let prefix = "";
  for (let i = 0; i < parts.length - 1; i += 1) {
    const seg = parts[i];
    if (seg === undefined || seg === "") continue;
    prefix = prefix === "" ? seg : `${prefix}/${seg}`;
    if (!filter.shouldDescendDirectory(seg, prefix)) {
      return false;
    }
  }
  return filter.evaluateFilePreStat(relativePath).eligible;
}

/**
 * Retrieves structured candidates from SQLite symbols, FTS5 index,
 * file paths, and cross-file relationships.
 */
export function retrieveFromSqliteIndex(options: {
  readonly repository: HiveIndexRepository;
  readonly query: NormalizedQuery;
  readonly scannerSettings: ScannerSettings;
  readonly includeDependencies: boolean;
  readonly roots?: readonly WorkspaceRoot[];
}): readonly RetrievalCandidate[] {
  const { repository, query, scannerSettings, includeDependencies, roots } = options;
  if (repository.isClosed()) {
    return [];
  }

  const db = repository.getConnection().getDatabase();
  const filter = createFileFilter(scannerSettings);
  const wsMetaMap = buildWorkspaceMetaMap(repository, roots);

  const candidates: RetrievalCandidate[] = [];

  // 1. Symbol exact + prefix/qualified lookup
  // Filter out generic syntax words so "what calls Foo" does not look up symbols named "calls"
  // or split root subwords like "parse" when an explicit compound identifier ("parseWebviewMessage") exists.
  const hasExplicitCompoundId = query.identifierTokens.some(
    (t) => !GENERIC_SYNTAX_WORDS.has(t.toLowerCase()) && (/[A-Z_]/.test(t) || t.includes("."))
  );
  const rawSymbolPool =
    hasExplicitCompoundId && (query.intent === "dependency" || query.intent === "symbol" || query.intent === "class_function")
      ? query.identifierTokens
      : [...query.identifierTokens, ...query.tokens];

  const symbolTermsExpanded: string[] = [];
  for (const rawTerm of rawSymbolPool) {
    const trimmed = rawTerm.trim();
    if (trimmed.length < 2 || GENERIC_SYNTAX_WORDS.has(trimmed.toLowerCase())) {
      continue;
    }
    symbolTermsExpanded.push(trimmed);
    if (!hasExplicitCompoundId) {
      const stem = stemQueryToken(trimmed);
      if (stem.length >= 4 && stem !== trimmed.toLowerCase()) {
        symbolTermsExpanded.push(stem);
      }
    }
  }

  const symbolSearchTerms = Array.from(new Set(symbolTermsExpanded)).slice(0, 10);

  if (symbolSearchTerms.length > 0) {
    const seenSymbolIds = new Set<string>();

    for (const term of symbolSearchTerms) {
      const dotParts = term.split(".");
      const leafName = dotParts[dotParts.length - 1] ?? term;
      const qualifier = dotParts.length > 1 ? dotParts[dotParts.length - 2] : undefined;

      const rows = db.all(
        `SELECT s.id, s.name, s.kind, s.start_line, s.start_column, s.end_line, s.end_column,
                s.parent_symbol_id, s.signature, s.workspace_id, f.path AS file_path, f.relative_path
         FROM symbols s
         INNER JOIN files f ON f.id = s.file_id
         WHERE LOWER(s.name) = LOWER(?)
            OR LOWER(s.name) LIKE LOWER(?)
         ORDER BY CASE WHEN LOWER(s.name) = LOWER(?) THEN 0 ELSE 1 END,
                  LENGTH(s.name) ASC,
                  f.relative_path ASC,
                  s.start_line ASC,
                  s.id ASC
         LIMIT 25`,
        [leafName, `%${leafName}%`, leafName]
      );

      for (const row of rows) {
        const symId = String(row["id"]);
        if (seenSymbolIds.has(symId)) {
          continue;
        }
        const relPath = String(row["relative_path"]);
        if (!isFileAllowed(relPath, filter)) {
          continue;
        }
        seenSymbolIds.add(symId);

        const symName = String(row["name"]);
        const exactMatch = symName.toLowerCase() === leafName.toLowerCase();
        const caseExact = symName === leafName;
        const isLowercaseNlSubword =
          query.intent === "hybrid" &&
          query.tokens.length >= 4 &&
          !/[A-Z_.]/.test(symName) &&
          !/[A-Z_.]/.test(leafName);
        let score = isLowercaseNlSubword
          ? 0.62
          : caseExact
            ? 0.92
            : exactMatch
              ? 0.85
              : 0.6;
        const reasons: string[] = [
          exactMatch && !isLowercaseNlSubword
            ? `Exact symbol match "${symName}"`
            : `Partial symbol match "${symName}"`,
        ];

        if (qualifier !== undefined && String(row["signature"] ?? "").includes(qualifier)) {
          score += 0.05;
          reasons.push(`Matches qualifier "${qualifier}"`);
        }

        const rootMeta = rootMetaFromWorkspaces(String(row["workspace_id"]), wsMetaMap);
        candidates.push({
          id: `sym::${symId}`,
          filePath: String(row["file_path"]),
          relativePath: relPath,
          rootId: rootMeta.rootId,
          rootName: rootMeta.rootName,
          startLine: Number(row["start_line"]),
          endLine: Number(row["end_line"]),
          ...(typeof row["start_column"] === "number" ? { startColumn: row["start_column"] } : {}),
          ...(typeof row["end_column"] === "number" ? { endColumn: row["end_column"] } : {}),
          symbolId: symId,
          symbolName: symName,
          symbolKind: String(row["kind"]) as SymbolKind,
          signature: typeof row["signature"] === "string" ? row["signature"] : null,
          method: "symbol_index",
          matchedMethods: ["symbol_index"],
          score,
          rankingReasons: reasons,
        });
      }
    }
  }

  // 2. SQLite FTS5 full-text search over symbols_fts
  const ftsQuery = buildFtsMatchQuery(query);
  if (ftsQuery !== null) {
    try {
      const ftsRows = db.all(
        `SELECT fts.symbol_id, fts.name, fts.signature, fts.file_path, fts.kind,
                bm25(symbols_fts) AS rank_score,
                s.start_line, s.start_column, s.end_line, s.end_column, s.workspace_id, f.relative_path
         FROM symbols_fts fts
         INNER JOIN symbols s ON s.id = fts.symbol_id
         INNER JOIN files f ON f.id = s.file_id
         WHERE symbols_fts MATCH ?
         ORDER BY rank_score ASC, f.relative_path ASC, s.start_line ASC, fts.symbol_id ASC
         LIMIT 25`,
        [ftsQuery]
      );

      for (const row of ftsRows) {
        const relPath = String(row["relative_path"]);
        if (!isFileAllowed(relPath, filter)) {
          continue;
        }
        const symId = String(row["symbol_id"]);
        const symName = String(row["name"]);
        const bm25Raw = Number(row["rank_score"] ?? 0);
        // SQLite bm25() returns negative scores where smaller (more negative) is better.
        const normalizedBm25 = Math.min(0.85, 0.5 + Math.min(0.35, Math.abs(bm25Raw) * 0.05));

        const ftsRootMeta = rootMetaFromWorkspaces(String(row["workspace_id"]), wsMetaMap);
        candidates.push({
          id: `fts::${symId}`,
          filePath: String(row["file_path"]),
          relativePath: relPath,
          rootId: ftsRootMeta.rootId,
          rootName: ftsRootMeta.rootName,
          startLine: Number(row["start_line"]),
          endLine: Number(row["end_line"]),
          ...(typeof row["start_column"] === "number" ? { startColumn: row["start_column"] } : {}),
          ...(typeof row["end_column"] === "number" ? { endColumn: row["end_column"] } : {}),
          symbolId: symId,
          symbolName: symName,
          symbolKind: String(row["kind"]) as SymbolKind,
          signature: typeof row["signature"] === "string" ? row["signature"] : null,
          method: "fts5",
          matchedMethods: ["fts5"],
          score: normalizedBm25,
          rankingReasons: [`SQLite FTS5 match on "${symName}"`],
        });
      }
    } catch {
      // Malformed FTS query fallback: skip FTS without breaking other channels.
    }
  }

  // 3. File-path lookup
  // When explicit pathHints are present (e.g. "src/extension/hiveViewProvider.ts"), do not
  // match individual parent directory tokens (like "extension") against unrelated file stems.
  const pathCandidates =
    query.pathHints.length > 0
      ? query.pathHints.slice(0, 6)
      : query.tokens.filter((t) => t.length >= 3).slice(0, 6);
  if (pathCandidates.length > 0) {
    const allFiles = repository.getAllFiles();
    for (const file of allFiles) {
      if (!isFileAllowed(file.relativePath, filter)) {
        continue;
      }
      const relLower = toPosixPath(file.relativePath).toLowerCase();
      const baseLower = path.posix.basename(relLower);

      let bestPathScore = 0;
      let matchedHint = "";
      for (const hint of pathCandidates) {
        const hintLower = toPosixPath(hint).toLowerCase();
        const isExplicitPathHint = query.pathHints.includes(hint);
        const baseStem = baseLower.replace(/\.[^.]+$/, "");
        if (relLower === hintLower || baseLower === hintLower || baseStem === hintLower) {
          bestPathScore = Math.max(bestPathScore, 0.95);
          matchedHint = hint;
        } else if (
          isExplicitPathHint &&
          (relLower.endsWith(`/${hintLower}`) || baseLower.includes(hintLower))
        ) {
          bestPathScore = Math.max(bestPathScore, 0.78);
          matchedHint = hint;
        } else if (isExplicitPathHint && relLower.includes(hintLower)) {
          bestPathScore = Math.max(bestPathScore, 0.7);
          matchedHint = hint;
        } else if (hintLower.length >= 5 && baseLower.includes(hintLower)) {
          bestPathScore = Math.max(bestPathScore, 0.48);
          matchedHint = hint;
        }
      }

      if (bestPathScore > 0) {
        const fileSymbols = repository.getSymbolsForFile(file.id);
        const topSymbol = fileSymbols[0];
        const fileRootMeta = rootMetaFromWorkspaces(file.workspaceId, wsMetaMap);
        candidates.push({
          id: `path::${file.id}`,
          filePath: file.path,
          relativePath: file.relativePath,
          rootId: fileRootMeta.rootId,
          rootName: fileRootMeta.rootName,
          startLine: topSymbol?.startLine ?? 1,
          endLine: topSymbol?.endLine ?? 35,
          ...(topSymbol !== undefined
            ? { startColumn: topSymbol.startColumn, endColumn: topSymbol.endColumn }
            : {}),
          symbolId: topSymbol?.id ?? null,
          symbolName: topSymbol?.name ?? path.posix.basename(file.relativePath),
          symbolKind: topSymbol?.kind ?? null,
          signature: topSymbol?.signature ?? null,
          method: "file_path",
          matchedMethods: ["file_path"],
          score: bestPathScore,
          rankingReasons: [`File path matches "${matchedHint}"`],
        });
      }
    }
  }

  // 4. Import / dependency & cross-file relationship retrieval
  if (includeDependencies && symbolSearchTerms.length > 0) {
    for (const term of symbolSearchTerms.slice(0, 4)) {
      const dotParts = term.split(".");
      const leafTerm = dotParts[dotParts.length - 1] ?? term;
      const relRows = db.all(
        `SELECT r.id, r.relationship_type, r.resolution_status, r.confidence,
                r.target_name, r.start_line,
                sf.path AS source_file_path, sf.relative_path AS source_rel, sf.workspace_id,
                ss.id AS source_sym_id, ss.name AS source_sym_name, ss.kind AS source_sym_kind,
                ss.start_line AS ss_start, ss.end_line AS ss_end, ss.signature AS ss_sig,
                tf.path AS target_file_path, tf.relative_path AS target_rel, tf.workspace_id AS target_workspace_id,
                ts.id AS target_sym_id, ts.name AS target_sym_name, ts.kind AS target_sym_kind,
                ts.start_line AS ts_start, ts.end_line AS ts_end, ts.signature AS ts_sig
         FROM relationships r
         INNER JOIN files sf ON sf.id = r.file_id
         LEFT JOIN symbols ss ON ss.id = r.source_symbol_id
         LEFT JOIN files tf ON tf.id = r.target_file_id
         LEFT JOIN symbols ts ON ts.id = r.target_symbol_id
         WHERE r.relationship_type != 'contains'
           AND (
             LOWER(r.target_name) = LOWER(?)
             OR (r.relationship_type != 'imports' AND LOWER(r.target_name) LIKE LOWER(?))
             OR (r.relationship_type = 'imports' AND LOWER(r.target_name) LIKE LOWER(?))
             OR LOWER(COALESCE(ss.name, '')) = LOWER(?)
             OR LOWER(COALESCE(ts.name, '')) = LOWER(?)
           )
         ORDER BY CASE
                    WHEN LOWER(sf.relative_path) LIKE 'tests/%'
                      OR LOWER(sf.relative_path) LIKE 'test/%'
                      OR LOWER(sf.relative_path) LIKE '%/test/%'
                      OR LOWER(sf.relative_path) LIKE '%/tests/%'
                    THEN 1 ELSE 0
                  END ASC,
                  r.confidence DESC,
                  sf.relative_path ASC,
                  r.start_line ASC,
                  r.target_name ASC,
                  r.id ASC
         LIMIT 40`,
        [leafTerm, `%${leafTerm}%`, `%/${leafTerm}%`, leafTerm, leafTerm]
      );

      for (const row of relRows) {
        const sourceRel = String(row["source_rel"]);
        if (!isFileAllowed(sourceRel, filter)) {
          continue;
        }
        const relType = String(row["relationship_type"]);
        const status = String(row["resolution_status"]);
        const confidence = Number(row["confidence"] ?? 0);
        const targetName = String(row["target_name"]);
        const startLine =
          typeof row["ss_start"] === "number"
            ? row["ss_start"]
            : typeof row["start_line"] === "number"
              ? row["start_line"]
              : 1;
        const endLine =
          typeof row["ss_end"] === "number" ? row["ss_end"] : startLine + 5;

        const relWeight =
          relType === "imports" && query.intent !== "dependency" ? 0.85 : 1.0;
        const baseRelScore =
          (status === "confirmed" ? 0.8 + confidence * 0.15 : status === "ambiguous" ? 0.5 : 0.24) *
          relWeight;

        const sourceSymName =
          typeof row["source_sym_name"] === "string" ? row["source_sym_name"] : null;
        const targetRel =
          typeof row["target_rel"] === "string" ? row["target_rel"] : null;
        const contextLabel = `${relType} ${targetName}${targetRel !== null ? ` (${targetRel})` : ""} [${status}]`;

        const srcRootMeta = rootMetaFromWorkspaces(String(row["workspace_id"]), wsMetaMap);
        candidates.push({
          id: `rel::src::${String(row["id"])}`,
          filePath: String(row["source_file_path"]),
          relativePath: sourceRel,
          rootId: srcRootMeta.rootId,
          rootName: srcRootMeta.rootName,
          startLine,
          endLine,
          symbolId: typeof row["source_sym_id"] === "string" ? row["source_sym_id"] : null,
          symbolName: sourceSymName,
          symbolKind:
            typeof row["source_sym_kind"] === "string"
              ? (row["source_sym_kind"] as SymbolKind)
              : null,
          signature: typeof row["ss_sig"] === "string" ? row["ss_sig"] : null,
          method: "relationship",
          matchedMethods: ["relationship"],
          score: baseRelScore,
          rankingReasons: [`Relationship (${contextLabel})`],
          relationshipContext: [contextLabel],
        });

        if (
          typeof row["target_file_path"] === "string" &&
          targetRel !== null &&
          isFileAllowed(targetRel, filter) &&
          typeof row["target_sym_id"] === "string"
        ) {
          const tgtRootMeta = rootMetaFromWorkspaces(
            String(row["target_workspace_id"] ?? row["workspace_id"]),
            wsMetaMap
          );
          candidates.push({
            id: `rel::tgt::${String(row["id"])}`,
            filePath: row["target_file_path"],
            relativePath: targetRel,
            rootId: tgtRootMeta.rootId,
            rootName: tgtRootMeta.rootName,
            startLine: Number(row["ts_start"] ?? 1),
            endLine: Number(row["ts_end"] ?? 10),
            symbolId: row["target_sym_id"],
            symbolName:
              typeof row["target_sym_name"] === "string" ? row["target_sym_name"] : targetName,
            symbolKind:
              typeof row["target_sym_kind"] === "string"
                ? (row["target_sym_kind"] as SymbolKind)
                : null,
            signature: typeof row["ts_sig"] === "string" ? row["ts_sig"] : null,
            method: "relationship",
            matchedMethods: ["relationship"],
            score: baseRelScore,
            rankingReasons: [`Target of ${relType} from ${sourceRel} [${status}]`],
            relationshipContext: [`Target of ${relType} from ${sourceRel}`],
          });
        }
      }
    }
  }

  return candidates;
}
