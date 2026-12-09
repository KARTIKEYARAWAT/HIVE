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

export const pythonAdapter: LanguageAdapter = {
  language: "python",
  grammarFileName: "tree-sitter-python.wasm",

  extractSymbols(rootNode: TreeSitterNode, context: ExtractionContext): readonly CodeSymbol[] {
    const symbols: CodeSymbol[] = [];

    const visit = (
      node: TreeSitterNode,
      parentSymbolId: string | null,
      insideClassBody: boolean
    ): void => {
      switch (node.type) {
        case "import_statement": {
          const names = node.namedChildren
            .filter((c): c is TreeSitterNode => c !== null)
            .map((c) => compactSignature(c.text, 60))
            .filter((s) => s.length > 0)
            .join(", ");
          symbols.push(
            buildCodeSymbol(node, context, {
              name: names.length > 0 ? names : compactSignature(node.text, 60),
              kind: "import",
              parentSymbolId,
              signature: compactSignature(node.text),
            })
          );
          return;
        }

        case "import_from_statement": {
          const moduleNode = node.childForFieldName("module_name");
          const moduleName = getNameText(moduleNode) ?? compactSignature(node.text, 60);
          symbols.push(
            buildCodeSymbol(node, context, {
              name: moduleName,
              kind: "import",
              parentSymbolId,
              signature: compactSignature(node.text),
            })
          );
          return;
        }

        case "class_definition": {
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
            visit(body, sym.id, true);
          }
          return;
        }

        case "function_definition": {
          const name = getNameText(node.childForFieldName("name")) ?? "<anonymous>";
          const sym = buildCodeSymbol(node, context, {
            name,
            kind: insideClassBody ? "method" : "function",
            parentSymbolId,
            signature: extractHeaderBeforeBody(node, ["body"]),
          });
          symbols.push(sym);

          const body = node.childForFieldName("body");
          if (body !== null) {
            visit(body, sym.id, false);
          }
          return;
        }
      }

      for (const child of node.namedChildren) {
        if (child !== null) {
          visit(child, parentSymbolId, insideClassBody);
        }
      }
    };

    visit(rootNode, null, false);
    return symbols;
  },
};
