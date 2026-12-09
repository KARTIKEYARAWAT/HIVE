export { getLanguageAdapter } from "./adapters/adapterRegistry.js";
export { CodeParserService, type FileParseTarget } from "./codeParserService.js";
export { computeSourceEdit } from "./incrementalDiff.js";
export { collectSyntaxErrors, compactSignature, createSymbolId } from "./symbolHelpers.js";
export {
  TreeSitterRuntime,
  createDefaultWasmAssetPaths,
  type WasmAssetPaths,
} from "./treeSitterRuntime.js";
export type {
  CodeSymbol,
  ExtractionContext,
  LanguageAdapter,
  ParseResult,
  ParserStatus,
  SourceEdit,
  SymbolKind,
  SyntaxErrorInfo,
  TextPoint,
} from "./types.js";
