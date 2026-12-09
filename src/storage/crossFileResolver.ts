import * as fs from "node:fs";
import path from "node:path";
import type { Logger } from "../logging/logger.js";
import { toPosixPath } from "../workspace/fileFilter.js";
import type { HiveIndexRepository } from "./hiveIndexRepository.js";
import { createStableId } from "./persistentIndexer.js";
import type {
  ResolutionStatus,
  StoredExportRecord,
  StoredFileRecord,
  StoredImportRecord,
  StoredRelationshipRecord,
  StoredSymbolRecord,
  StoredSymbolReferenceRecord,
  StoredWorkspaceRecord,
} from "./types.js";

interface TsPathAliasConfig {
  readonly baseUrlPosix: string;
  readonly paths: readonly { readonly prefix: string; readonly suffix: string; readonly targets: readonly string[] }[];
}

interface IndexedFileIndexView {
  readonly files: readonly StoredFileRecord[];
  readonly byWorkspaceAndRel: Map<string, StoredFileRecord>;
  readonly symbolsByFile: Map<string, readonly StoredSymbolRecord[]>;
  readonly exportsByFile: Map<string, readonly StoredExportRecord[]>;
  readonly tsConfigByWorkspace: Map<string, TsPathAliasConfig | null>;
}

const ECMA_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
] as const;

const ECMA_INDEX_FILES = [
  "index.ts",
  "index.tsx",
  "index.mts",
  "index.js",
  "index.jsx",
] as const;

function stripJsonCommentsAndTrailingCommas(raw: string): string {
  return raw
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/,\s*([\]}])/g, "$1");
}

function loadTsConfigAliases(rootPath: string): TsPathAliasConfig | null {
  const tsConfigPath = path.join(rootPath, "tsconfig.json");
  if (!fs.existsSync(tsConfigPath)) {
    return null;
  }

  try {
    const raw = fs.readFileSync(tsConfigPath, "utf8");
    const parsed = JSON.parse(stripJsonCommentsAndTrailingCommas(raw)) as {
      compilerOptions?: {
        baseUrl?: unknown;
        paths?: Record<string, unknown>;
      };
    };
    const opts = parsed.compilerOptions;
    if (opts === undefined) {
      return null;
    }

    const baseUrlRaw = typeof opts.baseUrl === "string" ? opts.baseUrl : ".";
    const baseUrlPosix = toPosixPath(path.posix.normalize(baseUrlRaw)).replace(/^\.\//, "");

    const pathEntries: {
      readonly prefix: string;
      readonly suffix: string;
      readonly targets: readonly string[];
    }[] = [];

    if (opts.paths !== undefined && typeof opts.paths === "object") {
      for (const [pattern, rawTargets] of Object.entries(opts.paths)) {
        if (!Array.isArray(rawTargets)) {
          continue;
        }
        const targets = rawTargets.filter((t): t is string => typeof t === "string");
        if (targets.length === 0) {
          continue;
        }
        const starIdx = pattern.indexOf("*");
        if (starIdx === -1) {
          pathEntries.push({ prefix: pattern, suffix: "", targets });
        } else {
          pathEntries.push({
            prefix: pattern.slice(0, starIdx),
            suffix: pattern.slice(starIdx + 1),
            targets,
          });
        }
      }
    }

    return { baseUrlPosix, paths: pathEntries };
  } catch {
    return null;
  }
}

function normalizeRelPosix(relPath: string): string {
  return toPosixPath(path.posix.normalize(toPosixPath(relPath))).replace(/^\.\//, "");
}

function fileKey(workspaceId: string, relPosix: string): string {
  const normalized = normalizeRelPosix(relPosix);
  return `${workspaceId}::${process.platform === "win32" ? normalized.toLowerCase() : normalized}`;
}

function isEcmaLanguage(lang: StoredFileRecord["language"]): boolean {
  return lang === "javascript" || lang === "jsx" || lang === "typescript" || lang === "tsx";
}

function resolveEcmaModuleFile(
  importer: StoredFileRecord,
  specifier: string,
  index: IndexedFileIndexView
): StoredFileRecord | null {
  const importerDir = path.posix.dirname(toPosixPath(importer.relativePath));

  const tryCandidates = (baseRel: string): StoredFileRecord | null => {
    const clean = normalizeRelPosix(baseRel);
    if (clean.startsWith("../")) {
      return null;
    }

    const direct = index.byWorkspaceAndRel.get(fileKey(importer.workspaceId, clean));
    if (direct !== undefined) {
      return direct;
    }

    // Handle ESM TypeScript convention: import "./foo.js" -> "./foo.ts" or "./foo.tsx"
    if (clean.endsWith(".js") || clean.endsWith(".jsx") || clean.endsWith(".mjs") || clean.endsWith(".cjs")) {
      const stem = clean.replace(/\.(js|jsx|mjs|cjs)$/i, "");
      for (const ext of [".ts", ".tsx", ".mts", ".cts"]) {
        const mapped = index.byWorkspaceAndRel.get(fileKey(importer.workspaceId, `${stem}${ext}`));
        if (mapped !== undefined) {
          return mapped;
        }
      }
    }

    for (const ext of ECMA_EXTENSIONS) {
      const candidate = index.byWorkspaceAndRel.get(fileKey(importer.workspaceId, `${clean}${ext}`));
      if (candidate !== undefined) {
        return candidate;
      }
    }

    for (const indexFile of ECMA_INDEX_FILES) {
      const candidate = index.byWorkspaceAndRel.get(
        fileKey(importer.workspaceId, `${clean}/${indexFile}`)
      );
      if (candidate !== undefined) {
        return candidate;
      }
    }

    return null;
  };

  if (specifier.startsWith("./") || specifier.startsWith("../") || specifier === "." || specifier === "..") {
    const joined = path.posix.join(importerDir === "." ? "" : importerDir, specifier);
    return tryCandidates(joined);
  }

  const tsConfig = index.tsConfigByWorkspace.get(importer.workspaceId);
  if (tsConfig !== null && tsConfig !== undefined) {
    for (const entry of tsConfig.paths) {
      if (specifier.startsWith(entry.prefix) && specifier.endsWith(entry.suffix)) {
        const wildcardMatch = specifier.slice(
          entry.prefix.length,
          specifier.length - entry.suffix.length
        );
        for (const targetPattern of entry.targets) {
          const substituted = targetPattern.replace("*", wildcardMatch);
          const relFromRoot =
            tsConfig.baseUrlPosix === "" || tsConfig.baseUrlPosix === "."
              ? substituted
              : path.posix.join(tsConfig.baseUrlPosix, substituted);
          const found = tryCandidates(relFromRoot);
          if (found !== null) {
            return found;
          }
        }
      }
    }

    if (tsConfig.baseUrlPosix !== "" && tsConfig.baseUrlPosix !== ".") {
      const foundViaBase = tryCandidates(path.posix.join(tsConfig.baseUrlPosix, specifier));
      if (foundViaBase !== null) {
        return foundViaBase;
      }
    }
  }

  return null;
}

function resolvePythonModuleFiles(
  importer: StoredFileRecord,
  specifier: string,
  index: IndexedFileIndexView
): StoredFileRecord | null {
  const importerDir = path.posix.dirname(toPosixPath(importer.relativePath));
  const dotMatch = /^(\.+)(.*)$/.exec(specifier.trim());

  const tryModulePath = (modRelPosix: string): StoredFileRecord | null => {
    const clean = normalizeRelPosix(modRelPosix);
    if (clean.startsWith("../")) {
      return null;
    }
    for (const suffix of [".py", ".pyi", "/__init__.py", "/__init__.pyi"]) {
      const found = index.byWorkspaceAndRel.get(fileKey(importer.workspaceId, `${clean}${suffix}`));
      if (found !== undefined) {
        return found;
      }
    }
    return null;
  };

  if (dotMatch !== null) {
    const dots = dotMatch[1]?.length ?? 1;
    const rest = (dotMatch[2] ?? "").replace(/\./g, "/");
    let baseDir = importerDir === "." ? "" : importerDir;
    for (let i = 1; i < dots; i += 1) {
      baseDir = baseDir === "" || baseDir === "." ? ".." : path.posix.dirname(baseDir);
    }
    if (rest === "") {
      return tryModulePath(baseDir === "" ? "__init__" : baseDir);
    }
    return tryModulePath(path.posix.join(baseDir, rest));
  }

  const dottedAsPath = specifier.trim().replace(/\./g, "/");
  return (
    tryModulePath(dottedAsPath) ??
    tryModulePath(path.posix.join("src", dottedAsPath))
  );
}

function resolveJavaImportTargets(
  importer: StoredFileRecord,
  specifier: string,
  index: IndexedFileIndexView
): readonly StoredFileRecord[] {
  const clean = specifier.trim();
  if (clean.endsWith(".*")) {
    const pkgPath = clean.slice(0, -2).replace(/\./g, "/");
    const suffix = `/${pkgPath}/`;
    return index.files.filter(
      (f) =>
        f.workspaceId === importer.workspaceId &&
        f.language === "java" &&
        (`/${toPosixPath(f.relativePath)}`).includes(suffix)
    );
  }

  const classFileSuffix = `${clean.replace(/\./g, "/")}.java`;
  return index.files.filter((f) => {
    if (f.workspaceId !== importer.workspaceId || f.language !== "java") {
      return false;
    }
    const rel = toPosixPath(f.relativePath);
    return rel === classFileSuffix || rel.endsWith(`/${classFileSuffix}`);
  });
}

function getExportedSymbolsForModule(
  targetFile: StoredFileRecord,
  symbolName: string,
  index: IndexedFileIndexView,
  visitedFileIds = new Set<string>()
): readonly { readonly symbol: StoredSymbolRecord; readonly file: StoredFileRecord }[] {
  if (visitedFileIds.has(targetFile.id)) {
    return [];
  }
  visitedFileIds.add(targetFile.id);

  const fileSymbols = index.symbolsByFile.get(targetFile.id) ?? [];

  if (targetFile.language === "python") {
    if (symbolName === "*") {
      return fileSymbols
        .filter((s) => s.parentSymbolId === null && !s.name.startsWith("_"))
        .map((s) => ({ symbol: s, file: targetFile }));
    }
    return fileSymbols
      .filter((s) => s.parentSymbolId === null && s.name === symbolName)
      .map((s) => ({ symbol: s, file: targetFile }));
  }

  if (targetFile.language === "java") {
    if (symbolName === "*") {
      return fileSymbols
        .filter((s) => s.parentSymbolId === null)
        .map((s) => ({ symbol: s, file: targetFile }));
    }
    return fileSymbols
      .filter((s) => s.parentSymbolId === null && s.name === symbolName)
      .map((s) => ({ symbol: s, file: targetFile }));
  }

  // JS/TS/JSX/TSX explicit exports & barrel re-exports
  const fileExports = index.exportsByFile.get(targetFile.id) ?? [];
  const matches: { readonly symbol: StoredSymbolRecord; readonly file: StoredFileRecord }[] = [];

  if (symbolName === "*") {
    for (const exp of fileExports) {
      if (exp.exportKind === "reexport_all" && exp.sourceSpecifier !== null) {
        const reTarget = resolveEcmaModuleFile(targetFile, exp.sourceSpecifier, index);
        if (reTarget !== null) {
          matches.push(...getExportedSymbolsForModule(reTarget, "*", index, visitedFileIds));
        }
        continue;
      }
      if (exp.sourceSpecifier !== null && exp.localName !== null) {
        const reTarget = resolveEcmaModuleFile(targetFile, exp.sourceSpecifier, index);
        if (reTarget !== null) {
          matches.push(
            ...getExportedSymbolsForModule(reTarget, exp.localName, index, visitedFileIds)
          );
        }
        continue;
      }
      const targetName = exp.localName ?? exp.name;
      for (const sym of fileSymbols) {
        if (sym.parentSymbolId === null && sym.name === targetName) {
          matches.push({ symbol: sym, file: targetFile });
        }
      }
    }
    return matches;
  }

  for (const exp of fileExports) {
    if (exp.name === symbolName) {
      if (exp.sourceSpecifier !== null) {
        const reTarget = resolveEcmaModuleFile(targetFile, exp.sourceSpecifier, index);
        if (reTarget !== null) {
          matches.push(
            ...getExportedSymbolsForModule(
              reTarget,
              exp.localName ?? symbolName,
              index,
              visitedFileIds
            )
          );
        }
      } else {
        const targetLocal = exp.localName ?? exp.name;
        const found = fileSymbols.filter(
          (s) =>
            s.parentSymbolId === null &&
            (s.name === targetLocal || (symbolName === "default" && s.name === exp.localName))
        );
        if (found.length > 0) {
          for (const sym of found) {
            matches.push({ symbol: sym, file: targetFile });
          }
        } else if (symbolName === "default" && fileSymbols.length === 1 && fileSymbols[0] !== undefined) {
          matches.push({ symbol: fileSymbols[0], file: targetFile });
        }
      }
    } else if (exp.exportKind === "reexport_all" && exp.sourceSpecifier !== null) {
      const reTarget = resolveEcmaModuleFile(targetFile, exp.sourceSpecifier, index);
      if (reTarget !== null) {
        matches.push(...getExportedSymbolsForModule(reTarget, symbolName, index, visitedFileIds));
      }
    }
  }

  return matches;
}

interface ResolvedBinding {
  readonly importRecord: StoredImportRecord;
  readonly targetFiles: readonly StoredFileRecord[];
  readonly resolvedSymbols: readonly {
    readonly symbol: StoredSymbolRecord;
    readonly file: StoredFileRecord;
  }[];
  readonly status: ResolutionStatus;
  readonly confidence: number;
}

function resolveImportBindingsForFile(
  file: StoredFileRecord,
  imports: readonly StoredImportRecord[],
  index: IndexedFileIndexView
): readonly ResolvedBinding[] {
  const results: ResolvedBinding[] = [];

  for (const imp of imports) {
    let candidateFiles: readonly StoredFileRecord[] = [];
    if (isEcmaLanguage(file.language)) {
      const resolved = resolveEcmaModuleFile(file, imp.specifier, index);
      if (resolved !== null) {
        candidateFiles = [resolved];
      }
    } else if (file.language === "python") {
      const resolved = resolvePythonModuleFiles(file, imp.specifier, index);
      if (resolved !== null) {
        candidateFiles = [resolved];
      }
    } else if (file.language === "java") {
      candidateFiles = resolveJavaImportTargets(file, imp.specifier, index);
    }

    if (candidateFiles.length === 0) {
      results.push({
        importRecord: imp,
        targetFiles: [],
        resolvedSymbols: [],
        status: "unresolved",
        confidence: 0.0,
      });
      continue;
    }

    if (
      imp.importKind === "side_effect" ||
      imp.importKind === "namespace" ||
      imp.importKind === "wildcard"
    ) {
      results.push({
        importRecord: imp,
        targetFiles: candidateFiles,
        resolvedSymbols: [],
        status: candidateFiles.length === 1 ? "confirmed" : "ambiguous",
        confidence: candidateFiles.length === 1 ? 0.9 : 0.5,
      });
      continue;
    }

    const wantedName = imp.importedName ?? "*";
    const matchedSymbols: { readonly symbol: StoredSymbolRecord; readonly file: StoredFileRecord }[] =
      [];
    for (const targetFile of candidateFiles) {
      matchedSymbols.push(...getExportedSymbolsForModule(targetFile, wantedName, index));
    }

    if (matchedSymbols.length === 1) {
      results.push({
        importRecord: imp,
        targetFiles: candidateFiles,
        resolvedSymbols: matchedSymbols,
        status: "confirmed",
        confidence: 0.95,
      });
    } else if (matchedSymbols.length > 1) {
      results.push({
        importRecord: imp,
        targetFiles: candidateFiles,
        resolvedSymbols: matchedSymbols,
        status: "ambiguous",
        confidence: 0.5,
      });
    } else {
      results.push({
        importRecord: imp,
        targetFiles: candidateFiles,
        resolvedSymbols: [],
        status: "unresolved",
        confidence: 0.0,
      });
    }
  }

  return results;
}

function resolveReference(
  file: StoredFileRecord,
  ref: StoredSymbolReferenceRecord,
  localSymbols: readonly StoredSymbolRecord[],
  resolvedImports: readonly ResolvedBinding[],
  index: IndexedFileIndexView
): StoredRelationshipRecord {
  const makeRel = (options: {
    readonly targetSymbolId: string | null;
    readonly targetFileId: string | null;
    readonly status: ResolutionStatus;
    readonly confidence: number;
  }): StoredRelationshipRecord => ({
    id: createStableId([
      file.id,
      ref.relationshipIdSeed ?? ref.id,
      options.targetSymbolId ?? options.targetFileId ?? "none",
    ]),
    fileId: file.id,
    workspaceId: file.workspaceId,
    sourceSymbolId: ref.sourceSymbolId,
    targetSymbolId: options.targetSymbolId,
    targetFileId: options.targetFileId,
    targetName:
      ref.qualifierName !== null ? `${ref.qualifierName}.${ref.targetName}` : ref.targetName,
    relationshipType: ref.referenceKind,
    resolutionStatus: options.status,
    confidence: options.confidence,
    startLine: ref.startLine,
    startColumn: ref.startColumn,
  });

  if (ref.qualifierName === null) {
    // 1. Check same-file local symbols first
    const sameFileMatches = localSymbols.filter((s) => s.name === ref.targetName);
    if (sameFileMatches.length === 1 && sameFileMatches[0] !== undefined) {
      return makeRel({
        targetSymbolId: sameFileMatches[0].id,
        targetFileId: file.id,
        status: "confirmed",
        confidence: 0.95,
      });
    }
    if (sameFileMatches.length > 1) {
      return makeRel({
        targetSymbolId: sameFileMatches[0]?.id ?? null,
        targetFileId: file.id,
        status: "ambiguous",
        confidence: 0.5,
      });
    }

    // 2. Check explicit imported bindings matching localName
    const matchingImports = resolvedImports.filter(
      (b) => b.importRecord.localName === ref.targetName
    );
    const resolvedMatches = matchingImports.flatMap((b) => b.resolvedSymbols);
    if (resolvedMatches.length === 1 && resolvedMatches[0] !== undefined) {
      return makeRel({
        targetSymbolId: resolvedMatches[0].symbol.id,
        targetFileId: resolvedMatches[0].file.id,
        status: "confirmed",
        confidence: 0.95,
      });
    }
    if (resolvedMatches.length > 1) {
      return makeRel({
        targetSymbolId: resolvedMatches[0]?.symbol.id ?? null,
        targetFileId: resolvedMatches[0]?.file.id ?? null,
        status: "ambiguous",
        confidence: 0.5,
      });
    }

    // 3. Check wildcard imports (Java `import pkg.*` / Python `from mod import *`)
    const wildcardMatches: { readonly symbol: StoredSymbolRecord; readonly file: StoredFileRecord }[] =
      [];
    for (const imp of resolvedImports) {
      if (imp.importRecord.importKind === "wildcard") {
        for (const targetFile of imp.targetFiles) {
          wildcardMatches.push(...getExportedSymbolsForModule(targetFile, ref.targetName, index));
        }
      }
    }
    if (wildcardMatches.length === 1 && wildcardMatches[0] !== undefined) {
      return makeRel({
        targetSymbolId: wildcardMatches[0].symbol.id,
        targetFileId: wildcardMatches[0].file.id,
        status: "confirmed",
        confidence: 0.85,
      });
    }
    if (wildcardMatches.length > 1) {
      return makeRel({
        targetSymbolId: wildcardMatches[0]?.symbol.id ?? null,
        targetFileId: wildcardMatches[0]?.file.id ?? null,
        status: "ambiguous",
        confidence: 0.45,
      });
    }

    // 4. Java same-package lookup
    if (file.language === "java") {
      const dir = path.posix.dirname(toPosixPath(file.relativePath));
      const samePkgFiles = index.files.filter(
        (f) =>
          f.workspaceId === file.workspaceId &&
          f.language === "java" &&
          f.id !== file.id &&
          path.posix.dirname(toPosixPath(f.relativePath)) === dir
      );
      const pkgMatches: { readonly symbol: StoredSymbolRecord; readonly file: StoredFileRecord }[] =
        [];
      for (const peer of samePkgFiles) {
        pkgMatches.push(...getExportedSymbolsForModule(peer, ref.targetName, index));
      }
      if (pkgMatches.length === 1 && pkgMatches[0] !== undefined) {
        return makeRel({
          targetSymbolId: pkgMatches[0].symbol.id,
          targetFileId: pkgMatches[0].file.id,
          status: "confirmed",
          confidence: 0.85,
        });
      }
      if (pkgMatches.length > 1) {
        return makeRel({
          targetSymbolId: pkgMatches[0]?.symbol.id ?? null,
          targetFileId: pkgMatches[0]?.file.id ?? null,
          status: "ambiguous",
          confidence: 0.45,
        });
      }
    }

    return makeRel({
      targetSymbolId: null,
      targetFileId: null,
      status: "unresolved",
      confidence: 0.0,
    });
  }

  // Qualified reference: qualifierName.targetName (e.g. ns.fn() or OrderService.create())
  const qualifierImports = resolvedImports.filter(
    (b) => b.importRecord.localName === ref.qualifierName
  );
  for (const binding of qualifierImports) {
    if (binding.importRecord.importKind === "namespace") {
      const moduleMatches: {
        readonly symbol: StoredSymbolRecord;
        readonly file: StoredFileRecord;
      }[] = [];
      for (const targetFile of binding.targetFiles) {
        moduleMatches.push(...getExportedSymbolsForModule(targetFile, ref.targetName, index));
      }
      if (moduleMatches.length === 1 && moduleMatches[0] !== undefined) {
        return makeRel({
          targetSymbolId: moduleMatches[0].symbol.id,
          targetFileId: moduleMatches[0].file.id,
          status: "confirmed",
          confidence: 0.9,
        });
      }
      if (moduleMatches.length > 1) {
        return makeRel({
          targetSymbolId: moduleMatches[0]?.symbol.id ?? null,
          targetFileId: moduleMatches[0]?.file.id ?? null,
          status: "ambiguous",
          confidence: 0.5,
        });
      }
    }

    if (binding.resolvedSymbols.length === 1 && binding.resolvedSymbols[0] !== undefined) {
      const targetClass = binding.resolvedSymbols[0];
      const classMembers = (index.symbolsByFile.get(targetClass.file.id) ?? []).filter(
        (s) => s.parentSymbolId === targetClass.symbol.id && s.name === ref.targetName
      );
      if (classMembers.length === 1 && classMembers[0] !== undefined) {
        return makeRel({
          targetSymbolId: classMembers[0].id,
          targetFileId: targetClass.file.id,
          status: "confirmed",
          confidence: 0.85,
        });
      }
      if (classMembers.length > 1) {
        return makeRel({
          targetSymbolId: classMembers[0]?.id ?? null,
          targetFileId: targetClass.file.id,
          status: "ambiguous",
          confidence: 0.5,
        });
      }
    }
  }

  // Same-file class static/member call (e.g., LocalClass.helper())
  const localClass = localSymbols.find((s) => s.name === ref.qualifierName);
  if (localClass !== undefined) {
    const members = localSymbols.filter(
      (s) => s.parentSymbolId === localClass.id && s.name === ref.targetName
    );
    if (members.length === 1 && members[0] !== undefined) {
      return makeRel({
        targetSymbolId: members[0].id,
        targetFileId: file.id,
        status: "confirmed",
        confidence: 0.9,
      });
    }
    if (members.length > 1) {
      return makeRel({
        targetSymbolId: members[0]?.id ?? null,
        targetFileId: file.id,
        status: "ambiguous",
        confidence: 0.5,
      });
    }
  }

  return makeRel({
    targetSymbolId: null,
    targetFileId: null,
    status: "unresolved",
    confidence: 0.0,
  });
}

// Type augmentation helper for deterministic seed without modifying StoredSymbolReferenceRecord
declare module "./types.js" {
  interface StoredSymbolReferenceRecord {
    readonly relationshipIdSeed?: string;
  }
}

/**
 * Resolves cross-file imports, re-exports, inheritance, and symbol references
 * conservatively, distinguishing confirmed, ambiguous, and unresolved edges.
 */
export class CrossFileResolver {
  private readonly repository: HiveIndexRepository;
  private readonly logger: Logger;

  constructor(options: {
    readonly repository: HiveIndexRepository;
    readonly logger: Logger;
  }) {
    this.repository = options.repository;
    this.logger = options.logger.child("crossFileResolver");
  }

  resolveFilesIncrementally(changedFileIds: readonly string[]): number {
    if (changedFileIds.length === 0 || this.repository.isClosed()) {
      return 0;
    }

    const dependentIds = this.repository.getFilesTargetingFileOrUnresolved(changedFileIds);
    const targetSet = new Set<string>([...changedFileIds, ...dependentIds]);
    return this.resolveFileSet(targetSet);
  }

  resolveAllFiles(): number {
    if (this.repository.isClosed()) {
      return 0;
    }
    const allIds = new Set(this.repository.getAllFiles().map((f) => f.id));
    return this.resolveFileSet(allIds);
  }

  private resolveFileSet(fileIdsToResolve: ReadonlySet<string>): number {
    const workspaces = this.repository.getAllWorkspaces();
    const files = this.repository.getAllFiles();
    if (files.length === 0) {
      return 0;
    }

    const byWorkspaceAndRel = new Map<string, StoredFileRecord>();
    const symbolsByFile = new Map<string, readonly StoredSymbolRecord[]>();
    const exportsByFile = new Map<string, readonly StoredExportRecord[]>();
    const tsConfigByWorkspace = new Map<string, TsPathAliasConfig | null>();

    for (const ws of workspaces) {
      tsConfigByWorkspace.set(ws.id, loadTsConfigAliases(ws.rootPath));
    }

    for (const file of files) {
      byWorkspaceAndRel.set(fileKey(file.workspaceId, file.relativePath), file);
      symbolsByFile.set(file.id, this.repository.getSymbolsForFile(file.id));
      exportsByFile.set(file.id, this.repository.getExportsForFile(file.id));
    }

    const indexView: IndexedFileIndexView = {
      files,
      byWorkspaceAndRel,
      symbolsByFile,
      exportsByFile,
      tsConfigByWorkspace,
    };

    const batchUpdates: {
      readonly fileId: string;
      readonly relationships: readonly StoredRelationshipRecord[];
    }[] = [];

    let totalResolvedEdges = 0;

    for (const file of files) {
      if (!fileIdsToResolve.has(file.id)) {
        continue;
      }

      const imports = this.repository.getImportsForFile(file.id);
      const localSymbols = symbolsByFile.get(file.id) ?? [];
      const refs = this.repository.getReferencesForFile(file.id);

      const resolvedImports = resolveImportBindingsForFile(file, imports, indexView);
      const relationships: StoredRelationshipRecord[] = [];
      const seenRelIds = new Set<string>();

      const pushUnique = (rel: StoredRelationshipRecord): void => {
        if (!seenRelIds.has(rel.id)) {
          seenRelIds.add(rel.id);
          relationships.push(rel);
        }
      };

      for (const binding of resolvedImports) {
        if (binding.resolvedSymbols.length > 0) {
          for (const target of binding.resolvedSymbols) {
            pushUnique({
              id: createStableId([
                file.id,
                "imports",
                binding.importRecord.id,
                target.symbol.id,
              ]),
              fileId: file.id,
              workspaceId: file.workspaceId,
              sourceSymbolId: null,
              targetSymbolId: target.symbol.id,
              targetFileId: target.file.id,
              targetName: binding.importRecord.specifier,
              relationshipType: "imports",
              resolutionStatus: binding.status,
              confidence: binding.confidence,
              startLine: binding.importRecord.startLine,
              startColumn: binding.importRecord.startColumn,
            });
          }
        } else {
          const targetFile = binding.targetFiles[0] ?? null;
          pushUnique({
            id: createStableId([
              file.id,
              "imports",
              binding.importRecord.id,
              targetFile?.id ?? "unresolved",
            ]),
            fileId: file.id,
            workspaceId: file.workspaceId,
            sourceSymbolId: null,
            targetSymbolId: null,
            targetFileId: targetFile?.id ?? null,
            targetName: binding.importRecord.specifier,
            relationshipType: "imports",
            resolutionStatus: binding.status,
            confidence: binding.confidence,
            startLine: binding.importRecord.startLine,
            startColumn: binding.importRecord.startColumn,
          });
        }
      }

      for (const ref of refs) {
        pushUnique(resolveReference(file, ref, localSymbols, resolvedImports, indexView));
      }

      totalResolvedEdges += relationships.length;
      batchUpdates.push({ fileId: file.id, relationships });
    }

    this.repository.replaceCrossFileRelationshipsBatch(batchUpdates);

    this.logger.debug("Resolved cross-file relationships incrementally", {
      filesUpdated: batchUpdates.length,
      relationshipsWritten: totalResolvedEdges,
    });

    return totalResolvedEdges;
  }
}

export function createWorkspaceMap(
  workspaces: readonly StoredWorkspaceRecord[]
): ReadonlyMap<string, StoredWorkspaceRecord> {
  return new Map(workspaces.map((w) => [w.id, w]));
}
