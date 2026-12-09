import type { Node as TreeSitterNode } from "web-tree-sitter";
import type { SupportedLanguage } from "../../contracts/messages.js";
import {
  buildCodeSymbol,
  compactSignature,
  extractHeaderBeforeBody,
} from "../symbolHelpers.js";
import type { CodeSymbol, ExtractionContext, LanguageAdapter } from "../types.js";

type EcmaLanguage = Extract<SupportedLanguage, "javascript" | "jsx" | "typescript" | "tsx">;

const ECMA_GRAMMAR_FILES: Readonly<Record<EcmaLanguage, string>> = {
  javascript: "tree-sitter-javascript.wasm",
  jsx: "tree-sitter-javascript.wasm",
  typescript: "tree-sitter-typescript.wasm",
  tsx: "tree-sitter-tsx.wasm",
};

function getNameText(node: TreeSitterNode | null): string | null {
  if (node === null) {
    return null;
  }
  const text = node.text.trim();
  return text.length > 0 ? text : null;
}

function isFunctionValueNode(node: TreeSitterNode | null): boolean {
  if (node === null) {
    return false;
  }
  return (
    node.type === "arrow_function" ||
    node.type === "function_expression" ||
    node.type === "function" ||
    node.type === "generator_function"
  );
}

function summarizeImportName(node: TreeSitterNode): string {
  const sourceNode = node.childForFieldName("source");
  const rawSource = sourceNode?.text.trim() ?? compactSignature(node.text, 60);
  return rawSource.replace(/^['"]|['"]$/g, "");
}

function summarizeExportName(node: TreeSitterNode): string {
  const decl = node.childForFieldName("declaration");
  if (decl !== null) {
    const declName = getNameText(decl.childForFieldName("name"));
    if (declName !== null) {
      return declName;
    }
    if (decl.type === "lexical_declaration" || decl.type === "variable_declaration") {
      for (const child of decl.namedChildren) {
        if (child !== null && child.type === "variable_declarator") {
          const varName = getNameText(child.childForFieldName("name"));
          if (varName !== null) {
            return varName;
          }
        }
      }
    }
  }

  for (const child of node.children) {
    if (child !== null && child.type === "default") {
      return "default";
    }
  }

  const exportClause = node.namedChildren.find((c) => c !== null && c.type === "export_clause");
  if (exportClause !== null && exportClause !== undefined) {
    return compactSignature(exportClause.text, 60);
  }

  return compactSignature(node.text, 60);
}

export function createEcmaAdapter(language: EcmaLanguage): LanguageAdapter {
  return {
    language,
    grammarFileName: ECMA_GRAMMAR_FILES[language],

    extractSymbols(rootNode: TreeSitterNode, context: ExtractionContext): readonly CodeSymbol[] {
      const symbols: CodeSymbol[] = [];

      const visit = (node: TreeSitterNode, parentSymbolId: string | null): void => {
        switch (node.type) {
          case "import_statement": {
            symbols.push(
              buildCodeSymbol(node, context, {
                name: summarizeImportName(node),
                kind: "import",
                parentSymbolId,
                signature: compactSignature(node.text),
              })
            );
            return;
          }

          case "export_statement": {
            symbols.push(
              buildCodeSymbol(node, context, {
                name: summarizeExportName(node),
                kind: "export",
                parentSymbolId,
                signature: extractHeaderBeforeBody(node, ["body"]),
              })
            );
            for (const child of node.namedChildren) {
              if (child !== null) {
                visit(child, parentSymbolId);
              }
            }
            return;
          }

          case "function_declaration":
          case "generator_function_declaration":
          case "function_signature": {
            const name = getNameText(node.childForFieldName("name")) ?? "<anonymous>";
            const sym = buildCodeSymbol(node, context, {
              name,
              kind: "function",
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

          case "class_declaration":
          case "abstract_class_declaration": {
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

          case "type_alias_declaration": {
            const name = getNameText(node.childForFieldName("name")) ?? "<anonymous>";
            symbols.push(
              buildCodeSymbol(node, context, {
                name,
                kind: "type_alias",
                parentSymbolId,
                signature: compactSignature(node.text),
              })
            );
            return;
          }

          case "enum_declaration": {
            const name = getNameText(node.childForFieldName("name")) ?? "<anonymous>";
            symbols.push(
              buildCodeSymbol(node, context, {
                name,
                kind: "enum",
                parentSymbolId,
                signature: extractHeaderBeforeBody(node, ["body"]),
              })
            );
            return;
          }

          case "internal_module":
          case "module": {
            const name = getNameText(node.childForFieldName("name")) ?? "<anonymous>";
            const sym = buildCodeSymbol(node, context, {
              name,
              kind: "namespace",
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

          case "method_definition":
          case "method_signature":
          case "abstract_method_signature": {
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

          case "variable_declarator": {
            const nameNode = node.childForFieldName("name");
            const valueNode = node.childForFieldName("value");
            if (nameNode !== null && isFunctionValueNode(valueNode)) {
              const name = getNameText(nameNode) ?? "<anonymous>";
              const sym = buildCodeSymbol(node, context, {
                name,
                kind: "function",
                parentSymbolId,
                signature: extractHeaderBeforeBody(valueNode ?? node, ["body"]),
              });
              symbols.push(sym);

              const body = valueNode?.childForFieldName("body") ?? null;
              if (body !== null) {
                visit(body, sym.id);
              }
              return;
            }
            break;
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
}
