import type { Node as TreeSitterNode } from "web-tree-sitter";
import type { SupportedLanguage } from "../contracts/messages.js";

export type SymbolKind =
  | "function"
  | "method"
  | "class"
  | "interface"
  | "type_alias"
  | "enum"
  | "namespace"
  | "variable"
  | "import"
  | "export";

export type ParserStatus = "ok" | "partial" | "error" | "unsupported";

export type ImportKind = "named" | "default" | "namespace" | "side_effect" | "wildcard";

export type ExportKind = "declaration" | "default" | "named" | "reexport" | "reexport_all";

export type ReferenceKind = "calls" | "extends" | "implements" | "references";

export interface ImportBinding {
  readonly specifier: string;
  readonly importedName: string;
  readonly localName: string;
  readonly importKind: ImportKind;
  readonly rawStatement: string;
  readonly startLine: number;
  readonly startColumn: number;
  readonly endLine: number;
  readonly endColumn: number;
}

export interface ExportBinding {
  readonly exportedName: string;
  readonly localName: string;
  readonly exportKind: ExportKind;
  readonly sourceSpecifier: string | null;
  readonly rawStatement: string;
  readonly startLine: number;
  readonly startColumn: number;
  readonly endLine: number;
  readonly endColumn: number;
}

export interface SymbolReference {
  readonly sourceSymbolId: string | null;
  readonly targetName: string;
  readonly qualifierName: string | null;
  readonly referenceKind: ReferenceKind;
  readonly startLine: number;
  readonly startColumn: number;
  readonly endLine: number;
  readonly endColumn: number;
}

export interface SyntaxErrorInfo {
  readonly message: string;
  /** 1-based start line number. */
  readonly startLine: number;
  /** 1-based start column number. */
  readonly startColumn: number;
  /** 1-based end line number. */
  readonly endLine: number;
  /** 1-based end column number. */
  readonly endColumn: number;
  readonly nodeType: string;
}

/**
 * Stable, syntax-aware symbol record extracted by Tree-sitter.
 * Line and column numbers are 1-based.
 */
export interface CodeSymbol {
  readonly id: string;
  readonly name: string;
  readonly kind: SymbolKind;
  readonly filePath: string;
  readonly startLine: number;
  readonly startColumn: number;
  readonly endLine: number;
  readonly endColumn: number;
  readonly parentSymbolId: string | null;
  readonly language: SupportedLanguage;
  readonly signature?: string;
  readonly parserStatus: ParserStatus;
}

export interface TextPoint {
  /** 0-based row index (Tree-sitter internal coordinate). */
  readonly row: number;
  /** 0-based column index (Tree-sitter internal coordinate). */
  readonly column: number;
}

export interface SourceEdit {
  readonly startIndex: number;
  readonly oldEndIndex: number;
  readonly newEndIndex: number;
  readonly startPosition: TextPoint;
  readonly oldEndPosition: TextPoint;
  readonly newEndPosition: TextPoint;
}

export interface ParseResult {
  readonly filePath: string;
  readonly language: SupportedLanguage;
  readonly status: ParserStatus;
  readonly symbols: readonly CodeSymbol[];
  readonly importBindings: readonly ImportBinding[];
  readonly exportBindings: readonly ExportBinding[];
  readonly references: readonly SymbolReference[];
  readonly errors: readonly SyntaxErrorInfo[];
  readonly durationMs: number;
  readonly incremental: boolean;
}

export interface ExtractionContext {
  readonly filePath: string;
  readonly language: SupportedLanguage;
  readonly sourceText: string;
  readonly parserStatus: ParserStatus;
}

export interface AdapterExtractionOutput {
  readonly symbols: readonly CodeSymbol[];
  readonly importBindings: readonly ImportBinding[];
  readonly exportBindings: readonly ExportBinding[];
  readonly references: readonly SymbolReference[];
}

export interface LanguageAdapter {
  readonly language: SupportedLanguage;
  readonly grammarFileName: string;
  extractSymbols(rootNode: TreeSitterNode, context: ExtractionContext): readonly CodeSymbol[];
  extractAll?(rootNode: TreeSitterNode, context: ExtractionContext): AdapterExtractionOutput;
}
