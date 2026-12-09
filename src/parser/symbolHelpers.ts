import type { Node as TreeSitterNode } from "web-tree-sitter";
import type {
  CodeSymbol,
  ExtractionContext,
  SymbolKind,
  SyntaxErrorInfo,
} from "./types.js";

const MAX_SIGNATURE_LENGTH = 160;
const MAX_SYNTAX_ERRORS = 100;

export function createSymbolId(options: {
  readonly filePath: string;
  readonly parentSymbolId: string | null;
  readonly kind: SymbolKind;
  readonly name: string;
  readonly startLine: number;
  readonly startColumn: number;
}): string {
  const parentPart = options.parentSymbolId ?? "root";
  return `${options.filePath}::${parentPart}::${options.kind}::${options.name}::${options.startLine}:${options.startColumn}`;
}

export function compactSignature(raw: string, maxLength = MAX_SIGNATURE_LENGTH): string {
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) {
    return normalized;
  }
  return `${normalized.slice(0, maxLength - 3)}...`;
}

export function extractHeaderBeforeBody(
  node: TreeSitterNode,
  bodyFieldNames: readonly string[] = ["body"]
): string {
  let endOffset = node.text.length;
  for (const fieldName of bodyFieldNames) {
    const bodyNode = node.childForFieldName(fieldName);
    if (bodyNode !== null) {
      const rel = bodyNode.startIndex - node.startIndex;
      if (rel > 0 && rel < endOffset) {
        endOffset = rel;
      }
    }
  }
  return compactSignature(node.text.slice(0, endOffset));
}

export function buildCodeSymbol(
  node: TreeSitterNode,
  context: ExtractionContext,
  options: {
    readonly name: string;
    readonly kind: SymbolKind;
    readonly parentSymbolId: string | null;
    readonly signature?: string;
  }
): CodeSymbol {
  const startLine = node.startPosition.row + 1;
  const startColumn = node.startPosition.column + 1;
  const endLine = node.endPosition.row + 1;
  const endColumn = node.endPosition.column + 1;

  const id = createSymbolId({
    filePath: context.filePath,
    parentSymbolId: options.parentSymbolId,
    kind: options.kind,
    name: options.name,
    startLine,
    startColumn,
  });

  return {
    id,
    name: options.name,
    kind: options.kind,
    filePath: context.filePath,
    startLine,
    startColumn,
    endLine,
    endColumn,
    parentSymbolId: options.parentSymbolId,
    language: context.language,
    ...(options.signature !== undefined ? { signature: options.signature } : {}),
    parserStatus: context.parserStatus,
  };
}

/**
 * Iteratively collects syntax errors and missing tokens from a Tree-sitter syntax tree.
 */
export function collectSyntaxErrors(
  rootNode: TreeSitterNode,
  maxErrors = MAX_SYNTAX_ERRORS
): readonly SyntaxErrorInfo[] {
  if (!rootNode.hasError) {
    return [];
  }

  const errors: SyntaxErrorInfo[] = [];
  const stack: TreeSitterNode[] = [rootNode];

  while (stack.length > 0 && errors.length < maxErrors) {
    const current = stack.pop();
    if (current === undefined) {
      continue;
    }

    if (current.type === "ERROR" || current.isMissing) {
      const startLine = current.startPosition.row + 1;
      const startColumn = current.startPosition.column + 1;
      const endLine = current.endPosition.row + 1;
      const endColumn = current.endPosition.column + 1;

      errors.push({
        message: current.isMissing
          ? `Missing expected syntax token (${current.type}) at ${startLine}:${startColumn}`
          : `Syntax error near "${compactSignature(current.text, 40)}" at ${startLine}:${startColumn}`,
        startLine,
        startColumn,
        endLine,
        endColumn,
        nodeType: current.type,
      });

      // Do not descend into ERROR nodes to avoid duplicate nested error noise.
      if (current.type === "ERROR") {
        continue;
      }
    }

    if (current.hasError) {
      for (let i = current.children.length - 1; i >= 0; i -= 1) {
        const child = current.children[i];
        if (
          child !== null &&
          child !== undefined &&
          (child.hasError || child.isMissing || child.type === "ERROR")
        ) {
          stack.push(child);
        }
      }
    }
  }

  return errors;
}
