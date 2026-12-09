import type { Node as TreeSitterNode } from "web-tree-sitter";
import {
  buildCodeSymbol,
  compactSignature,
  extractHeaderBeforeBody,
} from "../symbolHelpers.js";
import type { CodeSymbol, ExtractionContext, LanguageAdapter } from "../types.js";

function getNameText(node: TreeSitterNode | null): string | null {
  if (node === null) {
    return null;
  }
  const text = node.text.trim();
  return text.length > 0 ? text : null;
}

export const javaAdapter: LanguageAdapter = {
  language: "java",
  grammarFileName: "tree-sitter-java.wasm",

  extractSymbols(rootNode: TreeSitterNode, context: ExtractionContext): readonly CodeSymbol[] {
    const symbols: CodeSymbol[] = [];

    const visit = (node: TreeSitterNode, parentSymbolId: string | null): void => {
      switch (node.type) {
        case "import_declaration": {
          const cleaned = compactSignature(node.text)
            .replace(/^import\s+(static\s+)?/, "")
            .replace(/;$/, "");
          symbols.push(
            buildCodeSymbol(node, context, {
              name: cleaned,
              kind: "import",
              parentSymbolId,
              signature: compactSignature(node.text),
            })
          );
          return;
        }

        case "class_declaration":
        case "record_declaration":
        case "annotation_type_declaration": {
          const name = getNameText(node.childForFieldName("name")) ?? "<anonymous>";
          const sym = buildCodeSymbol(node, context, {
            name,
            kind: "class",
            parentSymbolId,
            signature: extractHeaderBeforeBody(node, ["body"]),
          });
          symbols.push(sym);

          const body = node.childForFieldName("body");
          if (body !== null) {
            visit(body, sym.id);
          }
          return;
        }

        case "interface_declaration": {
          const name = getNameText(node.childForFieldName("name")) ?? "<anonymous>";
          const sym = buildCodeSymbol(node, context, {
            name,
            kind: "interface",
            parentSymbolId,
            signature: extractHeaderBeforeBody(node, ["body"]),
          });
          symbols.push(sym);

          const body = node.childForFieldName("body");
          if (body !== null) {
            visit(body, sym.id);
          }
          return;
        }

        case "enum_declaration": {
          const name = getNameText(node.childForFieldName("name")) ?? "<anonymous>";
          const sym = buildCodeSymbol(node, context, {
            name,
            kind: "enum",
            parentSymbolId,
            signature: extractHeaderBeforeBody(node, ["body"]),
          });
          symbols.push(sym);

          const body = node.childForFieldName("body");
          if (body !== null) {
            visit(body, sym.id);
          }
          return;
        }

        case "method_declaration":
        case "constructor_declaration": {
          const name = getNameText(node.childForFieldName("name")) ?? "<anonymous>";
          const sym = buildCodeSymbol(node, context, {
            name,
            kind: "method",
            parentSymbolId,
            signature: extractHeaderBeforeBody(node, ["body"]),
          });
          symbols.push(sym);

          const body = node.childForFieldName("body");
          if (body !== null) {
            visit(body, sym.id);
          }
          return;
        }
      }

      for (const child of node.namedChildren) {
        if (child !== null) {
          visit(child, parentSymbolId);
        }
      }
    };

    visit(rootNode, null);
    return symbols;
  },
};
