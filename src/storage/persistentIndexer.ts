import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";
import type { ScannerSettings, SupportedLanguage } from "../contracts/messages.js";
import type { Logger } from "../logging/logger.js";
import type { CodeParserService } from "../parser/codeParserService.js";
import type { CodeSymbol, ParseResult } from "../parser/types.js";
import { createFileFilter, normalizeFsPath, toPosixPath } from "../workspace/fileFilter.js";
import { detectLanguage } from "../workspace/languageDetector.js";
import type { WorkspaceFileRecord, WorkspaceRoot, WorkspaceWatchEvent } from "../workspace/types.js";
import {
  extractFileArchitectureNodes,
  resolveWorkspaceArchitectureEdges,
} from "./architectureExtractor.js";
import { CrossFileResolver } from "./crossFileResolver.js";
import type { HiveIndexRepository, ReplaceFileArtifactsInput } from "./hiveIndexRepository.js";
import type {
  IncrementalIndexStats,
  StoredArchitectureNodeRecord,
  StoredExportRecord,
  StoredImportRecord,
  StoredRelationshipRecord,
  StoredSymbolRecord,
  StoredSymbolReferenceRecord,
  StoredWorkspaceRecord,
} from "./types.js";

const TRANSACTION_BATCH_SIZE = 25;

export function computeContentHash(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

export function createStableId(parts: readonly string[]): string {
  return createHash("sha256").update(parts.join("::")).digest("hex").slice(0, 24);
}

function buildArtifactsFromParseResult(options: {
  readonly fileId: string;
  readonly workspaceId: string;
  readonly filePath: string;
  readonly relativePath: string;
  readonly language: SupportedLanguage;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly contentHash: string;
  readonly parseResult: ParseResult;
  readonly indexedAt: string;
  readonly sourceText?: string;
}): ReplaceFileArtifactsInput {
  const {
    fileId,
    workspaceId,
    filePath,
    relativePath,
    language,
    sizeBytes,
    mtimeMs,
    contentHash,
    parseResult,
    indexedAt,
    sourceText,
  } = options;

  const symbols: StoredSymbolRecord[] = [];
  const imports: StoredImportRecord[] = [];
  const exports: StoredExportRecord[] = [];
  const references: StoredSymbolReferenceRecord[] = [];
  const relationships: StoredRelationshipRecord[] = [];

  for (const sym of parseResult.symbols) {
    if (sym.kind === "import" || sym.kind === "export") {
      continue;
    }

    symbols.push({
      id: sym.id,
      fileId,
      workspaceId,
      name: sym.name,
      kind: sym.kind,
      startLine: sym.startLine,
      startColumn: sym.startColumn,
      endLine: sym.endLine,
      endColumn: sym.endColumn,
      parentSymbolId: sym.parentSymbolId,
      language: sym.language,
      signature: sym.signature ?? null,
      parserStatus: sym.parserStatus,
    });
  }

  for (let i = 0; i < parseResult.importBindings.length; i += 1) {
    const imp = parseResult.importBindings[i];
    if (imp === undefined) continue;
    imports.push({
      id: createStableId([
        fileId,
        "import",
        imp.specifier,
        imp.importedName,
        imp.localName,
        String(imp.startLine),
        String(imp.startColumn),
        String(i),
      ]),
      fileId,
      workspaceId,
      specifier: imp.specifier,
      importedName: imp.importedName,
      localName: imp.localName,
      importKind: imp.importKind,
      rawStatement: imp.rawStatement,
      startLine: imp.startLine,
      startColumn: imp.startColumn,
      endLine: imp.endLine,
      endColumn: imp.endColumn,
    });
  }

  for (let i = 0; i < parseResult.exportBindings.length; i += 1) {
    const exp = parseResult.exportBindings[i];
    if (exp === undefined) continue;
    exports.push({
      id: createStableId([
        fileId,
        "export",
        exp.exportedName,
        exp.localName,
        exp.sourceSpecifier ?? "",
        String(exp.startLine),
        String(exp.startColumn),
        String(i),
      ]),
      fileId,
      workspaceId,
      name: exp.exportedName,
      localName: exp.localName,
      exportKind: exp.exportKind,
      sourceSpecifier: exp.sourceSpecifier,
      rawStatement: exp.rawStatement,
      startLine: exp.startLine,
      startColumn: exp.startColumn,
      endLine: exp.endLine,
      endColumn: exp.endColumn,
    });
  }

  for (let i = 0; i < parseResult.references.length; i += 1) {
    const ref = parseResult.references[i];
    if (ref === undefined) continue;
    references.push({
      id: createStableId([
        fileId,
        "ref",
        ref.sourceSymbolId ?? "file",
        ref.referenceKind,
        ref.qualifierName ?? "",
        ref.targetName,
        String(ref.startLine),
        String(ref.startColumn),
        String(i),
      ]),
      fileId,
      workspaceId,
      sourceSymbolId: ref.sourceSymbolId,
      targetName: ref.targetName,
      qualifierName: ref.qualifierName,
      referenceKind: ref.referenceKind,
      startLine: ref.startLine,
      startColumn: ref.startColumn,
    });
  }

  const symbolById = new Map<string, CodeSymbol>(
    parseResult.symbols
      .filter((s) => s.kind !== "import" && s.kind !== "export")
      .map((s) => [s.id, s])
  );

  for (const sym of symbolById.values()) {
    if (sym.parentSymbolId !== null && symbolById.has(sym.parentSymbolId)) {
      relationships.push({
        id: createStableId([fileId, "contains", sym.parentSymbolId, sym.id]),
        fileId,
        workspaceId,
        sourceSymbolId: sym.parentSymbolId,
        targetSymbolId: sym.id,
        targetFileId: fileId,
        targetName: sym.name,
        relationshipType: "contains",
        resolutionStatus: "confirmed",
        confidence: 1.0,
        startLine: sym.startLine,
        startColumn: sym.startColumn,
      });
    }
  }

  const fileRecord = {
    id: fileId,
    workspaceId,
    path: filePath,
    relativePath,
    language,
    sizeBytes,
    mtimeMs,
    contentHash,
    parserStatus: parseResult.status,
    indexedAt,
  };

  const architectureNodes: readonly StoredArchitectureNodeRecord[] =
    sourceText !== undefined
      ? extractFileArchitectureNodes({
          file: fileRecord,
          sourceText,
          symbols,
        })
      : [];

  return {
    file: fileRecord,
    symbols,
    imports,
    exports,
    references,
    relationships,
    architectureNodes,
  };
}

/**
 * Coordinates incremental, hash-verified, transactional SQLite indexing
 * across workspace scans, file-watcher events, and cross-file relationship resolution.
 */
export class PersistentIndexer {
  private readonly repository: HiveIndexRepository;
  private readonly parserService: CodeParserService;
  private readonly resolver: CrossFileResolver;
  private readonly logger: Logger;
  private writeQueue: Promise<unknown> = Promise.resolve();
  private shutdownRequested = false;

  constructor(options: {
    readonly repository: HiveIndexRepository;
    readonly parserService: CodeParserService;
    readonly logger: Logger;
  }) {
    this.repository = options.repository;
    this.parserService = options.parserService;
    this.logger = options.logger.child("indexer");
    this.resolver = new CrossFileResolver({
      repository: options.repository,
      logger: this.logger,
    });
  }

  requestShutdown(): void {
    this.shutdownRequested = true;
  }

  isShuttingDown(): boolean {
    return this.shutdownRequested;
  }

  async waitForIdle(): Promise<void> {
    await this.writeQueue.catch(() => undefined);
  }

  private enqueueExclusive<T>(task: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(task, task);
    this.writeQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  syncWorkspace(
    roots: readonly WorkspaceRoot[],
    discoveredFiles: readonly WorkspaceFileRecord[]
  ): Promise<IncrementalIndexStats> {
    return this.enqueueExclusive(() => this.syncWorkspaceInternal(roots, discoveredFiles));
  }

  private async syncWorkspaceInternal(
    roots: readonly WorkspaceRoot[],
    discoveredFiles: readonly WorkspaceFileRecord[]
  ): Promise<IncrementalIndexStats> {
    const startMs = Date.now();
    const now = new Date().toISOString();

    if (this.shutdownRequested || this.repository.isClosed()) {
      if (this.shutdownRequested && !this.repository.isClosed()) {
        this.repository.setMetadata({
          last_indexed_at: now,
          last_run_status: "interrupted",
          last_run_duration_ms: String(Date.now() - startMs),
        });
      }
      return emptyStats(Date.now() - startMs);
    }

    if (roots.length === 0) {
      this.repository.setMetadata({
        last_indexed_at: now,
        last_run_status: "empty_workspace",
        last_run_duration_ms: String(Date.now() - startMs),
      });
      return emptyStats(Date.now() - startMs);
    }

    const storedWorkspacesByRootId = new Map<string, StoredWorkspaceRecord>();
    for (const root of roots) {
      const normalizedRootPath = normalizeFsPath(root.rootPath);
      const ws = this.repository.upsertWorkspace({
        id: createStableId(["workspace", normalizedRootPath]),
        name: root.name,
        rootPath: normalizedRootPath,
        createdAt: now,
        updatedAt: now,
      });
      storedWorkspacesByRootId.set(root.id, ws);
    }

    const discoveredPathSet = new Set(discoveredFiles.map((f) => normalizeFsPath(f.absolutePath)));
    const pathsToDelete: string[] = [];
    const deletedFileIds: string[] = [];
    for (const ws of storedWorkspacesByRootId.values()) {
      const storedFiles = this.repository.getFilesByWorkspace(ws.id);
      for (const stored of storedFiles) {
        if (!discoveredPathSet.has(normalizeFsPath(stored.path))) {
          pathsToDelete.push(stored.path);
          deletedFileIds.push(stored.id);
          this.parserService.invalidateFile(stored.path);
        }
      }
    }
    const filesDeleted = this.repository.deleteFilesByPaths(pathsToDelete);

    let filesEvaluated = 0;
    let filesIndexed = 0;
    let filesSkippedUnchanged = 0;
    let filesSkippedSameHash = 0;
    let symbolsStored = 0;
    let importsStored = 0;
    let exportsStored = 0;
    let relationshipsStored = 0;
    const changedFileIds: string[] = [...deletedFileIds];
    const errors: { path: string; message: string }[] = [];

    const pendingBatch: ReplaceFileArtifactsInput[] = [];
    const flushBatch = (): void => {
      if (pendingBatch.length === 0) {
        return;
      }
      this.repository.replaceFileArtifactsBatch(pendingBatch);
      pendingBatch.length = 0;
    };

    for (const file of discoveredFiles) {
      if (this.shutdownRequested || this.repository.isClosed()) {
        break;
      }
      filesEvaluated += 1;
      const ws = storedWorkspacesByRootId.get(file.rootId);
      if (ws === undefined) {
        continue;
      }

      const normalizedPath = normalizeFsPath(file.absolutePath);
      const existing = this.repository.getFileByPath(normalizedPath);

      if (
        existing !== null &&
        existing.sizeBytes === file.sizeBytes &&
        existing.mtimeMs === file.mtimeMs
      ) {
        filesSkippedUnchanged += 1;
        continue;
      }

      let sourceText: string;
      try {
        sourceText = await fs.readFile(normalizedPath, "utf8");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const code = (error as { code?: unknown })?.code;
        if (code === "ENOENT") {
          if (existing !== null) {
            changedFileIds.push(existing.id);
          }
          this.repository.deleteFileByPath(normalizedPath);
          this.parserService.invalidateFile(normalizedPath);
        } else {
          errors.push({ path: normalizedPath, message });
          this.logger.warn("Skipped unreadable file during persistent indexing", {
            path: normalizedPath,
            message,
          });
        }
        continue;
      }

      const contentHash = computeContentHash(sourceText);
      if (existing !== null && existing.contentHash === contentHash) {
        this.repository.touchUnchangedFile(existing.id, file.sizeBytes, file.mtimeMs, now);
        filesSkippedSameHash += 1;
        continue;
      }

      const parseResult = await this.parserService.parseText({
        filePath: normalizedPath,
        language: file.language,
        sourceText,
      });

      if (this.shutdownRequested || this.repository.isClosed()) {
        break;
      }

      const fileId = existing?.id ?? createStableId(["file", ws.id, normalizedPath]);
      const artifacts = buildArtifactsFromParseResult({
        fileId,
        workspaceId: ws.id,
        filePath: normalizedPath,
        relativePath: file.relativePath,
        language: file.language,
        sizeBytes: file.sizeBytes,
        mtimeMs: file.mtimeMs,
        contentHash,
        parseResult,
        indexedAt: now,
        sourceText,
      });

      pendingBatch.push(artifacts);
      changedFileIds.push(fileId);
      filesIndexed += 1;
      symbolsStored += artifacts.symbols.length;
      importsStored += artifacts.imports.length;
      exportsStored += artifacts.exports.length;
      relationshipsStored += artifacts.relationships.length;

      if (pendingBatch.length >= TRANSACTION_BATCH_SIZE) {
        flushBatch();
      }
    }

    flushBatch();

    if (!this.shutdownRequested && !this.repository.isClosed() && changedFileIds.length > 0) {
      relationshipsStored += this.resolver.resolveFilesIncrementally(changedFileIds);
    }
    if (
      !this.shutdownRequested &&
      !this.repository.isClosed() &&
      (changedFileIds.length > 0 || filesDeleted > 0)
    ) {
      this.rebuildArchitectureEdges();
    }

    const durationMs = Math.max(0, Date.now() - startMs);
    if (!this.repository.isClosed()) {
      const counts = this.repository.getCounts();
      const prevVersion = Number(this.repository.getMetadata("index_version") ?? "0");
      const nextVersion =
        filesIndexed > 0 || filesDeleted > 0
          ? (Number.isFinite(prevVersion) ? prevVersion : 0) + 1
          : Math.max(1, Number.isFinite(prevVersion) ? prevVersion : 1);
      this.repository.setMetadata({
        index_version: String(nextVersion),
        last_indexed_at: now,
        last_run_status: this.shutdownRequested
          ? "interrupted"
          : errors.length > 0
            ? "completed_with_read_errors"
            : "ok",
        last_run_duration_ms: String(durationMs),
        total_files_indexed: String(counts.files),
        total_symbols_indexed: String(counts.symbols),
      });
    }

    this.logger.info("Persistent workspace indexing complete", {
      filesEvaluated,
      filesIndexed,
      filesSkippedUnchanged,
      filesSkippedSameHash,
      filesDeleted,
      symbolsStored,
      durationMs,
    });

    return {
      filesEvaluated,
      filesIndexed,
      filesSkippedUnchanged,
      filesSkippedSameHash,
      filesDeleted,
      filesRenamed: 0,
      symbolsStored,
      importsStored,
      exportsStored,
      relationshipsStored,
      durationMs,
      errors,
    };
  }

  applyWatchEvents(
    events: readonly WorkspaceWatchEvent[],
    roots: readonly WorkspaceRoot[],
    scannerSettings: ScannerSettings
  ): Promise<IncrementalIndexStats> {
    return this.enqueueExclusive(() =>
      this.applyWatchEventsInternal(events, roots, scannerSettings)
    );
  }

  private async applyWatchEventsInternal(
    events: readonly WorkspaceWatchEvent[],
    roots: readonly WorkspaceRoot[],
    scannerSettings: ScannerSettings
  ): Promise<IncrementalIndexStats> {
    const startMs = Date.now();
    const now = new Date().toISOString();
    const filter = createFileFilter(scannerSettings);

    if (this.shutdownRequested || this.repository.isClosed()) {
      return emptyStats(Date.now() - startMs);
    }

    let filesEvaluated = 0;
    let filesIndexed = 0;
    let filesSkippedSameHash = 0;
    let filesDeleted = 0;
    let filesRenamed = 0;
    let symbolsStored = 0;
    let importsStored = 0;
    let exportsStored = 0;
    let relationshipsStored = 0;
    const changedFileIds: string[] = [];
    const errors: { path: string; message: string }[] = [];

    for (const event of events) {
      if (this.shutdownRequested || this.repository.isClosed()) {
        break;
      }
      filesEvaluated += 1;
      const targetPath = normalizeFsPath(event.path);

      if (event.type === "deleted") {
        const existingDel = this.repository.getFileByPath(targetPath);
        this.parserService.invalidateFile(targetPath);
        if (this.repository.deleteFileByPath(targetPath)) {
          filesDeleted += 1;
          if (existingDel !== null) {
            changedFileIds.push(existingDel.id);
          }
        }
        continue;
      }

      const oldPath =
        event.type === "renamed" && event.oldPath !== undefined
          ? normalizeFsPath(event.oldPath)
          : undefined;

      if (oldPath !== undefined) {
        this.parserService.invalidateFile(oldPath);
        const existingOld = this.repository.getFileByPath(oldPath);
        if (existingOld !== null) {
          changedFileIds.push(existingOld.id);
        }
      }

      const ownerRoot = findOwningRoot(targetPath, roots);
      if (ownerRoot === undefined) {
        if (oldPath !== undefined && this.repository.deleteFileByPath(oldPath)) {
          filesDeleted += 1;
        }
        continue;
      }

      const normalizedRoot = normalizeFsPath(ownerRoot.rootPath);
      const relativePath = toPosixPath(path.relative(normalizedRoot, targetPath));
      const preCheck = filter.evaluateFilePreStat(relativePath);
      if (!preCheck.eligible) {
        if (oldPath !== undefined && this.repository.deleteFileByPath(oldPath)) {
          filesDeleted += 1;
        }
        if (this.repository.deleteFileByPath(targetPath)) {
          filesDeleted += 1;
        }
        continue;
      }

      const language = detectLanguage(targetPath);
      if (language === null) {
        continue;
      }

      let stats;
      let sourceText: string;
      try {
        stats = await fs.lstat(targetPath);
        if (!stats.isFile() || filter.evaluateFileSize(stats.size) !== null) {
          if (oldPath !== undefined && this.repository.deleteFileByPath(oldPath)) {
            filesDeleted += 1;
          }
          continue;
        }
        sourceText = await fs.readFile(targetPath, "utf8");
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const code = (error as { code?: unknown })?.code;
        if (code === "ENOENT") {
          this.parserService.invalidateFile(targetPath);
          if (this.repository.deleteFileByPath(targetPath)) {
            filesDeleted += 1;
          }
          if (oldPath !== undefined && this.repository.deleteFileByPath(oldPath)) {
            filesDeleted += 1;
          }
        } else {
          errors.push({ path: targetPath, message });
        }
        continue;
      }

      const ws = this.repository.upsertWorkspace({
        id: createStableId(["workspace", normalizedRoot]),
        name: ownerRoot.name,
        rootPath: normalizedRoot,
        createdAt: now,
        updatedAt: now,
      });

      const contentHash = computeContentHash(sourceText);
      const existing = this.repository.getFileByPath(targetPath);
      if (existing !== null && existing.contentHash === contentHash && oldPath === undefined) {
        this.repository.touchUnchangedFile(existing.id, stats.size, stats.mtimeMs, now);
        filesSkippedSameHash += 1;
        continue;
      }

      const parseResult = await this.parserService.parseText({
        filePath: targetPath,
        language,
        sourceText,
      });

      const fileId = existing?.id ?? createStableId(["file", ws.id, targetPath]);
      const artifacts = buildArtifactsFromParseResult({
        fileId,
        workspaceId: ws.id,
        filePath: targetPath,
        relativePath,
        language,
        sizeBytes: stats.size,
        mtimeMs: stats.mtimeMs,
        contentHash,
        parseResult,
        indexedAt: now,
        sourceText,
      });

      if (oldPath !== undefined) {
        this.repository.reconcileRenamedFile(oldPath, artifacts);
        filesRenamed += 1;
      } else {
        this.repository.replaceFileArtifacts(artifacts);
      }

      changedFileIds.push(fileId);
      filesIndexed += 1;
      symbolsStored += artifacts.symbols.length;
      importsStored += artifacts.imports.length;
      exportsStored += artifacts.exports.length;
      relationshipsStored += artifacts.relationships.length;
    }

    if (!this.shutdownRequested && !this.repository.isClosed() && changedFileIds.length > 0) {
      relationshipsStored += this.resolver.resolveFilesIncrementally(changedFileIds);
    }
    if (
      !this.shutdownRequested &&
      !this.repository.isClosed() &&
      (changedFileIds.length > 0 || filesDeleted > 0)
    ) {
      this.rebuildArchitectureEdges();
    }

    const durationMs = Math.max(0, Date.now() - startMs);
    if (!this.repository.isClosed()) {
      const counts = this.repository.getCounts();
      const prevVersion = Number(this.repository.getMetadata("index_version") ?? "0");
      const nextVersion =
        filesIndexed > 0 || filesDeleted > 0
          ? (Number.isFinite(prevVersion) ? prevVersion : 0) + 1
          : Math.max(1, Number.isFinite(prevVersion) ? prevVersion : 1);
      this.repository.setMetadata({
        index_version: String(nextVersion),
        last_indexed_at: now,
        last_run_status: this.shutdownRequested
          ? "interrupted"
          : errors.length > 0
            ? "completed_with_read_errors"
            : "ok",
        last_run_duration_ms: String(durationMs),
        total_files_indexed: String(counts.files),
        total_symbols_indexed: String(counts.symbols),
      });
    }

    return {
      filesEvaluated,
      filesIndexed,
      filesSkippedUnchanged: 0,
      filesSkippedSameHash,
      filesDeleted,
      filesRenamed,
      symbolsStored,
      importsStored,
      exportsStored,
      relationshipsStored,
      durationMs,
      errors,
    };
  }

  private rebuildArchitectureEdges(): void {
    const files = this.repository.getAllFiles();
    const symbols = this.repository.getAllSymbols();
    const imports = this.repository.getAllImports();
    const exports = this.repository.getAllExports();
    const references = this.repository.getAllReferences();
    const relationships = this.repository.getAllRelationships();
    const nodes = this.repository.getAllArchitectureNodes();
    const edges = resolveWorkspaceArchitectureEdges({
      files,
      symbols,
      imports,
      exports,
      references,
      relationships,
      nodes,
    });
    this.repository.replaceArchitectureEdges(edges);
  }
}

function emptyStats(durationMs: number): IncrementalIndexStats {
  return {
    filesEvaluated: 0,
    filesIndexed: 0,
    filesSkippedUnchanged: 0,
    filesSkippedSameHash: 0,
    filesDeleted: 0,
    filesRenamed: 0,
    symbolsStored: 0,
    importsStored: 0,
    exportsStored: 0,
    relationshipsStored: 0,
    durationMs,
    errors: [],
  };
}

function findOwningRoot(
  targetPath: string,
  roots: readonly WorkspaceRoot[]
): WorkspaceRoot | undefined {
  const normalizedTarget = normalizeFsPath(targetPath);
  for (const root of roots) {
    const resolvedRoot = normalizeFsPath(root.rootPath);
    const rel = path.relative(resolvedRoot, normalizedTarget);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
      return root;
    }
  }
  return undefined;
}
