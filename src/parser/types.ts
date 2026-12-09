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

export interface LanguageAdapter {
  readonly language: SupportedLanguage;
  readonly grammarFileName: string;
  extractSymbols(rootNode: TreeSitterNode, context: ExtractionContext): readonly CodeSymbol[];
}
