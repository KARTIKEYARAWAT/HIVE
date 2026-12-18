export { CrossFileResolver } from "./crossFileResolver.js";
export {
  extractFileArchitectureNodes,
  normalizeRoutePath,
  resolveWorkspaceArchitectureEdges,
} from "./architectureExtractor.js";
export {
  HiveIndexRepository,
  type IndexedRepositorySnapshot,
  type ReplaceFileArtifactsInput,
  type RepositoryCounts,
} from "./hiveIndexRepository.js";
export {
  LATEST_SCHEMA_VERSION,
  SCHEMA_MIGRATIONS,
  applyMigrations,
  getAppliedSchemaVersion,
  type MigrationDefinition,
} from "./migrations.js";
export {
  PersistentIndexer,
  computeContentHash,
  createStableId,
} from "./persistentIndexer.js";
export {
  openManagedSqliteDatabase,
  validateSchemaIntegrity,
  type ManagedSqliteConnection,
  type SqliteConnectionOptions,
} from "./sqliteDatabase.js";
export {
  InMemoryMemoryStore,
  SqliteMemoryStore,
  type InvestigationMemoryStore,
  type MemoryRetentionResult,
} from "./memoryStore.js";
export type {
  ArchitectureCertainty,
  ArchitectureEdgeKind,
  ArchitectureFramework,
  ArchitectureLayer,
  DatabasePragmasReport,
  IncrementalIndexStats,
  RelationshipType,
  ResolutionStatus,
  StoredArchitectureEdgeRecord,
  StoredArchitectureNodeRecord,
  StoredExportRecord,
  StoredFileRecord,
  StoredImportRecord,
  StoredRelationshipRecord,
  StoredSymbolRecord,
  StoredSymbolReferenceRecord,
  StoredWorkspaceRecord,
} from "./types.js";
