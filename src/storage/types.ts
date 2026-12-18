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

export type ArchitectureLayer =
  | "ui_event"
  | "frontend_api"
  | "express_route"
  | "express_middleware"
  | "controller"
  | "service"
  | "repository"
  | "entity"
  | "database_query"
  | "test_suite"
  | "module";

export type ArchitectureFramework =
  | "react"
  | "express"
  | "spring"
  | "prisma_or_orm"
  | "sql"
  | "generic";

export type ArchitectureEdgeKind =
  | "event_handler"
  | "frontend_api_call"
  | "http_route_match"
  | "controller_to_service"
  | "service_to_repository"
  | "repository_to_entity"
  | "database_access"
  | "tests_symbol";

export type ArchitectureCertainty = "confirmed" | "probable";

export interface StoredArchitectureNodeRecord {
  readonly id: string;
  readonly fileId: string;
  readonly workspaceId: string;
  readonly symbolId: string | null;
  readonly layer: ArchitectureLayer;
  readonly framework: ArchitectureFramework;
  readonly name: string;
  readonly routeMethod: string | null;
  readonly routePath: string | null;
  readonly tableOrEntity: string | null;
  readonly metadataJson: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly evidenceSnippet: string;
}

export interface StoredArchitectureEdgeRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly sourceFileId: string;
  readonly sourceNodeId: string | null;
  readonly sourceSymbolId: string | null;
  readonly targetFileId: string | null;
  readonly targetNodeId: string | null;
  readonly targetSymbolId: string | null;
  readonly edgeKind: ArchitectureEdgeKind;
  readonly certainty: ArchitectureCertainty;
  readonly confidence: number;
  readonly reason: string;
  readonly evidenceLine: number;
  readonly evidenceSnippet: string;
}
