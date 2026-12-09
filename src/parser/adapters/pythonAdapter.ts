import type { Node as TreeSitterNode } from "web-tree-sitter";
import {
  buildCodeSymbol,
  compactSignature,
  extractHeaderBeforeBody,
} from "../symbolHelpers.js";
import type {
  AdapterExtractionOutput,
  CodeSymbol,
  ExtractionContext,
  ImportBinding,
  LanguageAdapter,
  SymbolReference,
} from "../types.js";

function getNameText(node: TreeSitterNode | null): string | null {
  if (node === null) {
    return null;
  }
  const text = node.text.trim();
  return text.length > 0 ? text : null;
}

function nodeRange(node: TreeSitterNode) {
  return {
    startLine: node.startPosition.row + 1,
    startColumn: node.startPosition.column + 1,
    endLine: node.endPosition.row + 1,
    endColumn: node.endPosition.column + 1,
  };
}

export const pythonAdapter: LanguageAdapter = {
  language: "python",
  grammarFileName: "tree-sitter-python.wasm",

  extractSymbols(rootNode: TreeSitterNode, context: ExtractionContext): readonly CodeSymbol[] {
    return pythonAdapter.extractAll!(rootNode, context).symbols;
  },

  extractAll(rootNode: TreeSitterNode, context: ExtractionContext): AdapterExtractionOutput {
    const symbols: CodeSymbol[] = [];
    const importBindings: ImportBinding[] = [];
    const references: SymbolReference[] = [];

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
          const rawStatement = compactSignature(node.text);
          const range = nodeRange(node);
          symbols.push(
            buildCodeSymbol(node, context, {
              name: names.length > 0 ? names : compactSignature(node.text, 60),
              kind: "import",
              parentSymbolId,
              signature: rawStatement,
            })
          );

          for (const child of node.namedChildren) {
            if (child === null) {
              continue;
            }
            if (child.type === "dotted_name") {
              const mod = child.text.trim();
              const topName = mod.split(".")[0] ?? mod;
              importBindings.push({
                specifier: mod,
                importedName: "*",
                localName: topName,
                importKind: "namespace",
                rawStatement,
                ...range,
              });
            } else if (child.type === "aliased_import") {
              const modNode = child.childForFieldName("name");
              const aliasNode = child.childForFieldName("alias");
              const mod = getNameText(modNode) ?? "";
              const localName = getNameText(aliasNode) ?? mod;
              if (mod !== "") {
                importBindings.push({
                  specifier: mod,
                  importedName: "*",
                  localName,
                  importKind: "namespace",
                  rawStatement,
                  ...range,
                });
              }
            }
          }
          return;
        }

        case "import_from_statement": {
          const moduleNode = node.childForFieldName("module_name");
          const moduleName = getNameText(moduleNode) ?? compactSignature(node.text, 60);
          const rawStatement = compactSignature(node.text);
          const range = nodeRange(node);
          symbols.push(
            buildCodeSymbol(node, context, {
              name: moduleName,
              kind: "import",
              parentSymbolId,
              signature: rawStatement,
            })
          );

          const hasWildcard = node.children.some((c) => c !== null && c.type === "wildcard_import");
          if (hasWildcard) {
            importBindings.push({
              specifier: moduleName,
              importedName: "*",
              localName: "*",
              importKind: "wildcard",
              rawStatement,
              ...range,
            });
            return;
          }

          for (const child of node.namedChildren) {
            if (child === null || child === moduleNode) {
              continue;
            }
            if (child.type === "dotted_name") {
              const imported = child.text.trim();
              importBindings.push({
                specifier: moduleName,
                importedName: imported,
                localName: imported,
                importKind: "named",
                rawStatement,
                ...range,
              });
            } else if (child.type === "aliased_import") {
              const nameNode = child.childForFieldName("name");
              const aliasNode = child.childForFieldName("alias");
              const imported = getNameText(nameNode) ?? "";
              const localName = getNameText(aliasNode) ?? imported;
              if (imported !== "") {
                importBindings.push({
                  specifier: moduleName,
                  importedName: imported,
                  localName,
                  importKind: "named",
                  rawStatement,
                  ...range,
                });
              }
            }
          }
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

          const superclasses = node.childForFieldName("superclasses");
          if (superclasses !== null) {
            for (const arg of superclasses.namedChildren) {
              if (arg === null) {
                continue;
              }
              if (arg.type === "identifier") {
                const baseName = getNameText(arg);
                if (baseName !== null) {
                  references.push({
                    sourceSymbolId: sym.id,
                    targetName: baseName,
                    qualifierName: null,
                    referenceKind: "extends",
                    ...nodeRange(arg),
                  });
                }
              } else if (arg.type === "attribute") {
                const obj = getNameText(arg.childForFieldName("object"));
                const attr = getNameText(arg.childForFieldName("attribute"));
                if (attr !== null) {
                  references.push({
                    sourceSymbolId: sym.id,
                    targetName: attr,
                    qualifierName: obj,
                    referenceKind: "extends",
                    ...nodeRange(arg),
                  });
                }
              }
            }
          }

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

        case "call": {
          const fnNode = node.childForFieldName("function");
          if (fnNode !== null) {
            if (fnNode.type === "identifier") {
              const targetName = getNameText(fnNode);
              if (targetName !== null) {
                references.push({
                  sourceSymbolId: parentSymbolId,
                  targetName,
                  qualifierName: null,
                  referenceKind: "calls",
                  ...nodeRange(fnNode),
                });
              }
            } else if (fnNode.type === "attribute") {
              const objNode = fnNode.childForFieldName("object");
              const attrNode = fnNode.childForFieldName("attribute");
              const targetName = getNameText(attrNode);
              const qualifierName =
                objNode !== null && objNode.type === "identifier" ? getNameText(objNode) : null;
              if (targetName !== null) {
                references.push({
                  sourceSymbolId: parentSymbolId,
                  targetName,
                  qualifierName,
                  referenceKind: "calls",
                  ...nodeRange(fnNode),
                });
              }
            }
          }
          break;
        }
      }

      for (const child of node.namedChildren) {
        if (child !== null) {
          visit(child, parentSymbolId, insideClassBody);
        }
      }
    };

    visit(rootNode, null, false);
    return {
      symbols,
      importBindings,
      exportBindings: [],
      references,
    };
  },
};
