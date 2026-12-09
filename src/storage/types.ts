import type { SupportedLanguage } from "../contracts/messages.js";
import type {
  ExportKind,
  ImportKind,
  ParserStatus,
  ReferenceKind,
  SymbolKind,
} from "../parser/types.js";

export interface DatabasePragmasReport {
  readonly journalMode: string;
  readonly foreignKeys: boolean;
  readonly busyTimeoutMs: number;
  readonly synchronous: string;
  readonly tempStore: string;
  readonly fts5Available: boolean;
}

export interface StoredWorkspaceRecord {
  readonly id: string;
  readonly name: string;
  readonly rootPath: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface StoredFileRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly path: string;
  readonly relativePath: string;
  readonly language: SupportedLanguage;
  readonly sizeBytes: number;
  readonly mtimeMs: number;
  readonly contentHash: string;
  readonly parserStatus: ParserStatus;
  readonly indexedAt: string;
}

export interface StoredSymbolRecord {
  readonly id: string;
  readonly fileId: string;
  readonly workspaceId: string;
  readonly name: string;
  readonly kind: SymbolKind;
  readonly startLine: number;
  readonly startColumn: number;
  readonly endLine: number;
  readonly endColumn: number;
  readonly parentSymbolId: string | null;
  readonly language: SupportedLanguage;
  readonly signature: string | null;
  readonly parserStatus: ParserStatus;
}

export interface StoredImportRecord {
  readonly id: string;
  readonly fileId: string;
  readonly workspaceId: string;
  readonly specifier: string;
  readonly importedName: string | null;
  readonly localName: string | null;
  readonly importKind: ImportKind | null;
  readonly rawStatement: string;
  readonly startLine: number;
  readonly startColumn: number;
  readonly endLine: number;
  readonly endColumn: number;
}

export interface StoredExportRecord {
  readonly id: string;
  readonly fileId: string;
  readonly workspaceId: string;
  readonly name: string;
  readonly localName: string | null;
  readonly exportKind: ExportKind | null;
  readonly sourceSpecifier: string | null;
  readonly rawStatement: string;
  readonly startLine: number;
  readonly startColumn: number;
  readonly endLine: number;
  readonly endColumn: number;
}

export interface StoredSymbolReferenceRecord {
  readonly id: string;
  readonly fileId: string;
  readonly workspaceId: string;
  readonly sourceSymbolId: string | null;
  readonly targetName: string;
  readonly qualifierName: string | null;
  readonly referenceKind: ReferenceKind;
  readonly startLine: number;
  readonly startColumn: number;
}

export type RelationshipType =
  | "contains"
  | "imports"
  | "exports"
  | "calls"
  | "extends"
  | "implements"
  | "references";

export type ResolutionStatus = "confirmed" | "ambiguous" | "unresolved";

export interface StoredRelationshipRecord {
  readonly id: string;
  readonly fileId: string;
  readonly workspaceId: string;
  readonly sourceSymbolId: string | null;
  readonly targetSymbolId: string | null;
  readonly targetFileId: string | null;
  readonly targetName: string;
  readonly relationshipType: RelationshipType;
  readonly resolutionStatus: ResolutionStatus;
  readonly confidence: number;
  readonly startLine: number | null;
  readonly startColumn: number | null;
}

export interface IncrementalIndexStats {
  readonly filesEvaluated: number;
  readonly filesIndexed: number;
  readonly filesSkippedUnchanged: number;
  readonly filesSkippedSameHash: number;
  readonly filesDeleted: number;
  readonly filesRenamed: number;
  readonly symbolsStored: number;
  readonly importsStored: number;
  readonly exportsStored: number;
  readonly relationshipsStored: number;
  readonly durationMs: number;
  readonly errors: readonly { readonly path: string; readonly message: string }[];
}
