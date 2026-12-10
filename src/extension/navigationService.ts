import * as fs from "node:fs/promises";
import path from "node:path";
import * as vscode from "vscode";
import type {
  NavigationOutcome,
  NavigationSourceReference,
  NavigationStatus,
} from "../contracts/messages.js";
import type { Logger } from "../logging/logger.js";
import type { HiveIndexRepository } from "../storage/hiveIndexRepository.js";
import type { StoredSymbolRecord } from "../storage/types.js";
import { isSensitiveRelativePath, normalizeFsPath, toPosixPath } from "../workspace/fileFilter.js";
import type { WorkspaceRoot } from "../workspace/types.js";
import { createStableWorkspaceRootId } from "./vscodeSettings.js";

export interface EditorPositionLike {
  readonly line: number;
  readonly character: number;
}

export interface EditorDocumentLike {
  readonly lineCount: number;
  lineAt(line: number): { readonly text: string };
}

export interface EditorNavigationHost {
  openTextDocument(filePath: string): Promise<EditorDocumentLike>;
  showTextDocument(
    doc: EditorDocumentLike,
    selection: {
      readonly startLine: number;
      readonly startCharacter: number;
      readonly endLine: number;
      readonly endCharacter: number;
    }
  ): Promise<void>;
  pickAmbiguousCandidate?(
    symbolLabel: string,
    candidates: readonly NavigationSourceReference[]
  ): Promise<NavigationSourceReference | undefined>;
  showWarningMessage?(message: string): void;
  showErrorMessage?(message: string): void;
}

export interface NavigationServiceDependencies {
  readonly getRoots: () => readonly WorkspaceRoot[];
  readonly getRepository: () => HiveIndexRepository | undefined;
  readonly logger: Logger;
  readonly editorHost?: EditorNavigationHost;
}

function createVscodeEditorHost(): EditorNavigationHost {
  return {
    async openTextDocument(filePath: string): Promise<EditorDocumentLike> {
      return vscode.workspace.openTextDocument(vscode.Uri.file(filePath));
    },
    async showTextDocument(doc, selection): Promise<void> {
      const textDoc = doc as unknown as vscode.TextDocument;
      const startPos = new vscode.Position(selection.startLine, selection.startCharacter);
      const endPos = new vscode.Position(selection.endLine, selection.endCharacter);
      const targetRange = new vscode.Range(startPos, endPos);

      const editor = await vscode.window.showTextDocument(textDoc, {
        preview: false,
        preserveFocus: false,
        selection: targetRange,
      });

      if (editor !== undefined) {
        editor.selection = new vscode.Selection(startPos, endPos);
        if (typeof editor.revealRange === "function") {
          editor.revealRange(targetRange, vscode.TextEditorRevealType.InCenter);
        }
      }
    },
    async pickAmbiguousCandidate(symbolLabel, candidates) {
      if (typeof vscode.window.showQuickPick !== "function") {
        return undefined;
      }
      const rootIdsByName = new Map<string, Set<string>>();
      for (const cand of candidates) {
        if (cand.rootName === undefined) continue;
        const ids = rootIdsByName.get(cand.rootName) ?? new Set<string>();
        ids.add(cand.rootId ?? cand.rootName);
        rootIdsByName.set(cand.rootName, ids);
      }
      const items = candidates.map((cand, index) => {
        const hasDuplicateName =
          cand.rootName !== undefined && (rootIdsByName.get(cand.rootName)?.size ?? 0) > 1;
        const rootPrefix =
          cand.rootName !== undefined
            ? hasDuplicateName && cand.rootId !== undefined
              ? `[${cand.rootName} · ${cand.rootId.slice(0, 6)}] `
              : `[${cand.rootName}] `
            : cand.rootId !== undefined
              ? `[${cand.rootId.slice(0, 6)}] `
              : "";
        return {
          label: cand.symbolName ?? path.posix.basename(cand.relativePath),
          description: `${rootPrefix}${cand.relativePath}:L${cand.startLine}`,
          detail: `${cand.symbolKind ?? "reference"} (L${cand.startLine}-L${cand.endLine ?? cand.startLine})`,
          index,
        };
      });
      const picked = await vscode.window.showQuickPick(items, {
        placeHolder: `Multiple workspace locations found for "${symbolLabel}". Choose one to open:`,
      });
      return picked !== undefined ? candidates[picked.index] : undefined;
    },
    showWarningMessage(message: string): void {
      if (typeof vscode.window.showWarningMessage === "function") {
        void vscode.window.showWarningMessage(message);
      }
    },
    showErrorMessage(message: string): void {
      if (typeof vscode.window.showErrorMessage === "function") {
        void vscode.window.showErrorMessage(message);
      }
    },
  };
}

function isWithinDirectory(candidatePath: string, rootDir: string): boolean {
  const normCandidate = normalizeFsPath(candidatePath);
  const normRoot = normalizeFsPath(rootDir);
  const cmpCandidate = process.platform === "win32" ? normCandidate.toLowerCase() : normCandidate;
  const cmpRoot = process.platform === "win32" ? normRoot.toLowerCase() : normRoot;
  const rel = path.relative(cmpRoot, cmpCandidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function isSafeRelativeInput(relativePath: string): string | null {
  const trimmed = relativePath.trim();
  if (trimmed === "" || trimmed.length > 1024 || trimmed.includes("\0")) {
    return null;
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) || trimmed.startsWith("/") || trimmed.startsWith("\\")) {
    return null;
  }
  const posix = toPosixPath(trimmed);
  const segments = posix.split("/").filter((s) => s.length > 0);
  if (segments.length === 0 || segments.some((seg) => seg === "." || seg === "..")) {
    return null;
  }
  return segments.join("/");
}

async function fileExistsOnDisk(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

function resolveRootsById(roots: readonly WorkspaceRoot[], rootId: string): readonly WorkspaceRoot[] {
  const byDirectId = roots.filter((r) => r.id === rootId);
  if (byDirectId.length > 0) {
    return byDirectId;
  }
  return roots.filter((r) => createStableWorkspaceRootId(r.rootPath) === rootId);
}

function findContainingRoot(
  roots: readonly WorkspaceRoot[],
  filePath: string
): WorkspaceRoot | undefined {
  const matches = roots.filter((r) => isWithinDirectory(filePath, r.rootPath));
  if (matches.length <= 1) {
    return matches[0];
  }
  return [...matches].sort(
    (a, b) => normalizeFsPath(b.rootPath).length - normalizeFsPath(a.rootPath).length
  )[0];
}

function failureOutcome(
  status: NavigationStatus,
  ref: Partial<NavigationSourceReference>,
  message: string,
  candidates?: readonly NavigationSourceReference[]
): NavigationOutcome {
  return {
    ok: false,
    status,
    relativePath: ref.relativePath ?? "",
    ...(ref.rootId !== undefined ? { rootId: ref.rootId } : {}),
    ...(ref.rootName !== undefined ? { rootName: ref.rootName } : {}),
    startLine: Math.max(1, ref.startLine ?? 1),
    endLine: Math.max(1, ref.endLine ?? ref.startLine ?? 1),
    startColumn: Math.max(1, ref.startColumn ?? 1),
    endColumn: Math.max(1, ref.endColumn ?? ref.startColumn ?? 1),
    symbolName: ref.symbolName ?? null,
    message,
    ...(candidates !== undefined && candidates.length > 0 ? { candidates } : {}),
  };
}

/**
 * Validated, local-only VS Code source navigation service.
 * Enforces workspace-root containment, sensitive-file guards, live symbol/line
 * revalidation, ambiguity detection, and centered range selection.
 */
export class NavigationService {
  private readonly getRoots: () => readonly WorkspaceRoot[];
  private readonly getRepository: () => HiveIndexRepository | undefined;
  private readonly logger: Logger;
  private readonly host: EditorNavigationHost;

  constructor(deps: NavigationServiceDependencies) {
    this.getRoots = deps.getRoots;
    this.getRepository = deps.getRepository;
    this.logger = deps.logger.child("navigation");
    this.host = deps.editorHost ?? createVscodeEditorHost();
  }

  /**
   * Validates and navigates to an explicit source reference (e.g., from Webview SearchCard).
   */
  async navigateToReference(reference: NavigationSourceReference): Promise<NavigationOutcome> {
    const safeRel = isSafeRelativeInput(reference.relativePath);
    if (safeRel === null) {
      const outcome = failureOutcome(
        "invalid_reference",
        reference,
        `Rejected invalid source path "${reference.relativePath}": path must be relative to an open workspace root.`
      );
      this.logger.warn("Blocked unsafe navigation reference", { relativePath: reference.relativePath });
      this.host.showErrorMessage?.(outcome.message);
      return outcome;
    }

    if (isSensitiveRelativePath(safeRel)) {
      const outcome = failureOutcome(
        "invalid_reference",
        { ...reference, relativePath: safeRel },
        `Blocked navigation to sensitive file "${safeRel}".`
      );
      this.logger.warn("Blocked navigation to sensitive file", { relativePath: safeRel });
      this.host.showErrorMessage?.(outcome.message);
      return outcome;
    }

    const roots = this.getRoots();
    if (roots.length === 0) {
      const outcome = failureOutcome(
        "missing_file",
        { ...reference, relativePath: safeRel },
        "Cannot navigate because no workspace folder is currently open."
      );
      this.host.showErrorMessage?.(outcome.message);
      return outcome;
    }

    let targetRoot: WorkspaceRoot | undefined;
    const requestedRootId =
      typeof reference.rootId === "string" && reference.rootId.trim() !== ""
        ? reference.rootId.trim()
        : undefined;
    const requestedRootName =
      typeof reference.rootName === "string" && reference.rootName.trim() !== ""
        ? reference.rootName.trim()
        : undefined;

    if (requestedRootId !== undefined) {
      const matchedById = resolveRootsById(roots, requestedRootId);
      if (matchedById.length === 0) {
        const outcome = failureOutcome(
          "invalid_reference",
          { ...reference, relativePath: safeRel },
          `Workspace root "${requestedRootName ?? requestedRootId}" is not open.`
        );
        this.host.showErrorMessage?.(outcome.message);
        return outcome;
      }
      if (matchedById.length > 1) {
        const candidates: NavigationSourceReference[] = matchedById.map((root) => ({
          ...reference,
          relativePath: safeRel,
          rootId: root.id,
          rootName: root.name,
        }));
        const outcome = failureOutcome(
          "ambiguous",
          { ...reference, relativePath: safeRel },
          `Workspace root identifier "${requestedRootId}" matched ${matchedById.length} open roots.`,
          candidates
        );
        this.host.showWarningMessage?.(outcome.message);
        return outcome;
      }
      targetRoot = matchedById[0];
    } else if (requestedRootName !== undefined) {
      const matchingByName = roots.filter((r) => r.name === requestedRootName);
      if (matchingByName.length === 0) {
        const outcome = failureOutcome(
          "invalid_reference",
          { ...reference, relativePath: safeRel },
          `Workspace root "${requestedRootName}" is not open.`
        );
        this.host.showErrorMessage?.(outcome.message);
        return outcome;
      }
      if (matchingByName.length === 1) {
        targetRoot = matchingByName[0];
      } else {
        const resolved = await this.disambiguateCandidateRoots(matchingByName, safeRel, reference);
        if ("outcome" in resolved) {
          return resolved.outcome;
        }
        targetRoot = resolved.root;
      }
    } else if (roots.length === 1) {
      targetRoot = roots[0];
    } else {
      const resolved = await this.disambiguateCandidateRoots(roots, safeRel, reference);
      if ("outcome" in resolved) {
        return resolved.outcome;
      }
      targetRoot = resolved.root;
    }

    if (targetRoot === undefined) {
      const outcome = failureOutcome(
        "missing_file",
        { ...reference, relativePath: safeRel },
        `Could not resolve workspace root for "${safeRel}".`
      );
      this.host.showErrorMessage?.(outcome.message);
      return outcome;
    }

    const rootMetaRef = { rootId: targetRoot.id, rootName: targetRoot.name };
    const joinedAbsPath = path.resolve(targetRoot.rootPath, safeRel);
    if (!isWithinDirectory(joinedAbsPath, targetRoot.rootPath)) {
      const outcome = failureOutcome(
        "invalid_reference",
        { ...reference, relativePath: safeRel, ...rootMetaRef },
        `Rejected path "${safeRel}" outside workspace root "${targetRoot.name}".`
      );
      this.logger.warn("Blocked path escape during navigation", {
        relativePath: safeRel,
        rootId: targetRoot.id,
        rootName: targetRoot.name,
      });
      this.host.showErrorMessage?.(outcome.message);
      return outcome;
    }

    if (!(await fileExistsOnDisk(joinedAbsPath))) {
      const outcome = failureOutcome(
        "missing_file",
        { ...reference, relativePath: safeRel, ...rootMetaRef },
        `File "${safeRel}" could not be found in workspace root "${targetRoot.name}". It may have been deleted or moved.`
      );
      this.logger.warn("Navigation target file missing", {
        relativePath: safeRel,
        rootId: targetRoot.id,
        rootName: targetRoot.name,
      });
      this.host.showErrorMessage?.(outcome.message);
      return outcome;
    }

    // Resolve symlinks to ensure real target on disk cannot escape root or touch sensitive files
    try {
      const [realRoot, realTarget] = await Promise.all([
        fs.realpath(targetRoot.rootPath),
        fs.realpath(joinedAbsPath),
      ]);
      const realRelPosix = toPosixPath(path.relative(realRoot, realTarget));
      if (!isWithinDirectory(realTarget, realRoot) || isSensitiveRelativePath(realRelPosix)) {
        const outcome = failureOutcome(
          "invalid_reference",
          { ...reference, relativePath: safeRel, ...rootMetaRef },
          `Blocked symlink navigation target "${safeRel}" resolving outside "${targetRoot.name}".`
        );
        this.logger.warn("Blocked symlink escape or sensitive target during navigation", {
          relativePath: safeRel,
          rootId: targetRoot.id,
        });
        this.host.showErrorMessage?.(outcome.message);
        return outcome;
      }
    } catch (error) {
      const outcome = failureOutcome(
        "error",
        { ...reference, relativePath: safeRel, ...rootMetaRef },
        `Failed to verify source file "${safeRel}": ${error instanceof Error ? error.message : String(error)}`
      );
      this.host.showErrorMessage?.(outcome.message);
      return outcome;
    }

    // Revalidate against SQLite symbol index (detects relocated symbol ranges after edits)
    let targetStartLine = Math.max(1, Math.round(reference.startLine));
    let targetEndLine = Math.max(targetStartLine, Math.round(reference.endLine ?? targetStartLine));
    let targetStartCol = Math.max(1, Math.round(reference.startColumn ?? 1));
    let targetEndCol = Math.max(targetStartCol, Math.round(reference.endColumn ?? targetStartCol));
    let relocatedBySymbol = false;

    const repo = this.getRepository();
    if (
      repo !== undefined &&
      !repo.isClosed() &&
      typeof reference.symbolName === "string" &&
      reference.symbolName.trim() !== ""
    ) {
      const matchedSymbol = this.matchSymbolInFile(
        repo,
        normalizeFsPath(joinedAbsPath),
        reference.symbolName.trim(),
        targetStartLine
      );
      if (matchedSymbol !== null) {
        if (matchedSymbol.startLine !== targetStartLine) {
          relocatedBySymbol = true;
        }
        targetStartLine = matchedSymbol.startLine;
        targetEndLine = matchedSymbol.endLine;
        targetStartCol = matchedSymbol.startColumn;
        targetEndCol = matchedSymbol.endColumn;
      }
    }

    // Open live TextDocument and clamp lines/columns against current file length
    let doc: EditorDocumentLike;
    try {
      doc = await this.host.openTextDocument(normalizeFsPath(joinedAbsPath));
    } catch (error) {
      const outcome = failureOutcome(
        "error",
        { ...reference, relativePath: safeRel, ...rootMetaRef },
        `Failed to open "${safeRel}" in VS Code editor: ${error instanceof Error ? error.message : String(error)}`
      );
      this.host.showErrorMessage?.(outcome.message);
      return outcome;
    }

    const totalLines = Math.max(1, doc.lineCount);
    const staleLineOverflow = targetStartLine > totalLines || targetEndLine > totalLines;
    const clampedStartLine = Math.min(totalLines, Math.max(1, targetStartLine));
    const clampedEndLine = Math.min(totalLines, Math.max(clampedStartLine, targetEndLine));

    const startLineTextLen = doc.lineAt(clampedStartLine - 1).text.length;
    const endLineTextLen = doc.lineAt(clampedEndLine - 1).text.length;
    const staleColumnOverflow =
      !staleLineOverflow &&
      (targetStartCol > startLineTextLen + 1 || targetEndCol > endLineTextLen + 1);

    const clampedStartCol = Math.min(startLineTextLen + 1, Math.max(1, targetStartCol));
    const clampedEndCol = Math.min(
      endLineTextLen + 1,
      clampedStartLine === clampedEndLine
        ? Math.max(clampedStartCol, targetEndCol)
        : Math.max(1, targetEndCol)
    );

    try {
      await this.host.showTextDocument(doc, {
        startLine: clampedStartLine - 1,
        startCharacter: clampedStartCol - 1,
        endLine: clampedEndLine - 1,
        endCharacter: clampedEndCol - 1,
      });
    } catch (error) {
      const outcome = failureOutcome(
        "error",
        { ...reference, relativePath: safeRel, ...rootMetaRef },
        `Could not reveal "${safeRel}" in editor: ${error instanceof Error ? error.message : String(error)}`
      );
      this.host.showErrorMessage?.(outcome.message);
      return outcome;
    }

    const status: NavigationStatus =
      staleLineOverflow || staleColumnOverflow || relocatedBySymbol
        ? "stale_adjusted"
        : "navigated";
    const symbolLabel = reference.symbolName ?? path.posix.basename(safeRel);
    const message = staleLineOverflow
      ? `Requested line ${reference.startLine} exceeds "${safeRel}" length (${totalLines} lines); navigated to line ${clampedStartLine}.`
      : relocatedBySymbol
        ? `Revalidated "${symbolLabel}" in "${safeRel}" to updated range L${clampedStartLine}-L${clampedEndLine}.`
        : staleColumnOverflow
          ? `Adjusted column range for "${safeRel}" line ${clampedStartLine} (length ${startLineTextLen}).`
          : `Opened ${safeRel}:L${clampedStartLine}:${clampedStartCol}.`;

    if (status === "stale_adjusted") {
      this.host.showWarningMessage?.(message);
    }

    this.logger.info("Navigated to source reference", {
      status,
      rootId: targetRoot.id,
      rootName: targetRoot.name,
      relativePath: safeRel,
      startLine: clampedStartLine,
      startColumn: clampedStartCol,
      endLine: clampedEndLine,
      symbolName: reference.symbolName ?? null,
    });

    return {
      ok: true,
      status,
      relativePath: safeRel,
      rootId: targetRoot.id,
      rootName: targetRoot.name,
      startLine: clampedStartLine,
      endLine: clampedEndLine,
      startColumn: clampedStartCol,
      endColumn: clampedEndCol,
      symbolName: reference.symbolName ?? null,
      message,
    };
  }

  private async disambiguateCandidateRoots(
    candidateRoots: readonly WorkspaceRoot[],
    safeRel: string,
    reference: NavigationSourceReference
  ): Promise<{ readonly root: WorkspaceRoot } | { readonly outcome: NavigationOutcome }> {
    const existingInRoots: WorkspaceRoot[] = [];
    for (const candidateRoot of candidateRoots) {
      const joined = path.resolve(candidateRoot.rootPath, safeRel);
      if (isWithinDirectory(joined, candidateRoot.rootPath) && (await fileExistsOnDisk(joined))) {
        existingInRoots.push(candidateRoot);
      }
    }

    if (existingInRoots.length === 0) {
      const outcome = failureOutcome(
        "missing_file",
        { ...reference, relativePath: safeRel },
        reference.rootName !== undefined
          ? `File "${safeRel}" could not be found in any open workspace root named "${reference.rootName}".`
          : `File "${safeRel}" could not be found in any open workspace root.`
      );
      this.host.showErrorMessage?.(outcome.message);
      return { outcome };
    }

    if (existingInRoots.length === 1 && existingInRoots[0] !== undefined) {
      return { root: existingInRoots[0] };
    }

    const candidates: NavigationSourceReference[] = existingInRoots.map((root) => ({
      ...reference,
      relativePath: safeRel,
      rootId: root.id,
      rootName: root.name,
    }));
    const picked = await this.safePickAmbiguousCandidate(safeRel, candidates);
    if (picked !== undefined && picked.rootId !== undefined) {
      return { outcome: await this.navigateToReference(picked) };
    }

    const outcome = failureOutcome(
      "ambiguous",
      { ...reference, relativePath: safeRel },
      `Ambiguous multi-root file "${safeRel}" exists in ${existingInRoots.length} workspace roots (${existingInRoots.map((r) => r.name).join(", ")}).`,
      candidates
    );
    this.host.showWarningMessage?.(outcome.message);
    return { outcome };
  }

  private async safePickAmbiguousCandidate(
    symbolLabel: string,
    candidates: readonly NavigationSourceReference[]
  ): Promise<NavigationSourceReference | undefined> {
    if (this.host.pickAmbiguousCandidate === undefined) {
      return undefined;
    }
    try {
      return await this.host.pickAmbiguousCandidate(symbolLabel, candidates);
    } catch (error) {
      this.logger.warn("Ambiguity candidate picker threw an error; returning ambiguous outcome", {
        symbolLabel,
        message: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  /**
   * Looks up indexed symbols across open workspace roots, detecting ambiguity before navigating.
   */
  async navigateToSymbol(symbolQuery: string): Promise<NavigationOutcome> {
    const trimmed = symbolQuery.trim();
    if (trimmed === "") {
      const outcome = failureOutcome("invalid_reference", {}, "Symbol query cannot be empty.");
      this.host.showErrorMessage?.(outcome.message);
      return outcome;
    }

    const repo = this.getRepository();
    if (repo === undefined || repo.isClosed()) {
      const outcome = failureOutcome(
        "error",
        { symbolName: trimmed },
        "Workspace symbol index is not initialized yet. Run HIVE: Scan Workspace first."
      );
      this.host.showErrorMessage?.(outcome.message);
      return outcome;
    }

    const hits = repo.findSymbolsByName(trimmed, 25);
    const roots = this.getRoots();
    const validCandidates: NavigationSourceReference[] = [];

    for (const hit of hits) {
      if (isSensitiveRelativePath(hit.relativePath)) {
        continue;
      }
      const matchingRoot = findContainingRoot(roots, hit.filePath);
      if (matchingRoot === undefined || !(await fileExistsOnDisk(hit.filePath))) {
        continue;
      }
      validCandidates.push({
        rootId: matchingRoot.id,
        rootName: matchingRoot.name,
        relativePath: toPosixPath(hit.relativePath),
        startLine: hit.symbol.startLine,
        endLine: hit.symbol.endLine,
        startColumn: hit.symbol.startColumn,
        endColumn: hit.symbol.endColumn,
        symbolName: hit.symbol.name,
        symbolKind: hit.symbol.kind,
      });
    }

    if (validCandidates.length === 0) {
      const outcome = failureOutcome(
        "missing_file",
        { symbolName: trimmed },
        `No existing workspace symbol matched "${trimmed}".`
      );
      this.host.showWarningMessage?.(outcome.message);
      return outcome;
    }

    const exactMatches = validCandidates.filter((c) => c.symbolName === trimmed);
    const pool = exactMatches.length > 0 ? exactMatches : validCandidates;

    if (pool.length === 1 && pool[0] !== undefined) {
      return this.navigateToReference(pool[0]);
    }

    const picked = await this.safePickAmbiguousCandidate(trimmed, pool);
    if (picked !== undefined) {
      return this.navigateToReference(picked);
    }

    const outcome = failureOutcome(
      "ambiguous",
      pool[0] ?? { symbolName: trimmed },
      `Ambiguous symbol "${trimmed}": ${pool.length} matching definitions found.`,
      pool
    );
    this.host.showWarningMessage?.(outcome.message);
    return outcome;
  }

  private matchSymbolInFile(
    repo: HiveIndexRepository,
    normalizedAbsPath: string,
    symbolName: string,
    hintStartLine: number
  ): StoredSymbolRecord | null {
    const file = repo.getFileByPath(normalizedAbsPath);
    if (file === null) {
      return null;
    }
    const symbols = repo.getSymbolsForFile(file.id);
    const exact = symbols.filter((s) => s.name === symbolName);
    const pool =
      exact.length > 0
        ? exact
        : symbols.filter((s) => s.name.toLowerCase() === symbolName.toLowerCase());
    if (pool.length === 0) {
      return null;
    }
    if (pool.length === 1) {
      return pool[0] ?? null;
    }
    // Overloaded methods or nested inner symbols: pick the match closest to hintStartLine
    return [...pool].sort(
      (a, b) =>
        Math.abs(a.startLine - hintStartLine) - Math.abs(b.startLine - hintStartLine) ||
        a.startLine - b.startLine
    )[0] ?? null;
  }
}
