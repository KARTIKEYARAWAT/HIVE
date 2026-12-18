import type { Node as TreeSitterNode } from "web-tree-sitter";
import type { SupportedLanguage } from "../../contracts/messages.js";
import {
  buildCodeSymbol,
  compactSignature,
  extractHeaderBeforeBody,
} from "../symbolHelpers.js";
import type {
  AdapterExtractionOutput,
  CodeSymbol,
  ExportBinding,
  ExtractionContext,
  ImportBinding,
  LanguageAdapter,
  SymbolReference,
} from "../types.js";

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

function nodeRange(node: TreeSitterNode) {
  return {
    startLine: node.startPosition.row + 1,
    startColumn: node.startPosition.column + 1,
    endLine: node.endPosition.row + 1,
    endColumn: node.endPosition.column + 1,
  };
}

function extractEcmaImportBindings(node: TreeSitterNode): ImportBinding[] {
  const specifier = summarizeImportName(node);
  const rawStatement = compactSignature(node.text);
  const range = nodeRange(node);
  const bindings: ImportBinding[] = [];

  const importClause = node.namedChildren.find((c) => c !== null && c.type === "import_clause");
  if (importClause === null || importClause === undefined) {
    bindings.push({
      specifier,
      importedName: "*",
      localName: "",
      importKind: "side_effect",
      rawStatement,
      ...range,
    });
    return bindings;
  }

  for (const child of importClause.namedChildren) {
    if (child === null) {
      continue;
    }
    if (child.type === "identifier") {
      const localName = getNameText(child) ?? "default";
      bindings.push({
        specifier,
        importedName: "default",
        localName,
        importKind: "default",
        rawStatement,
        ...range,
      });
    } else if (child.type === "namespace_import") {
      const idNode = child.namedChildren.find((c) => c !== null && c.type === "identifier");
      const localName = getNameText(idNode ?? null) ?? "*";
      bindings.push({
        specifier,
        importedName: "*",
        localName,
        importKind: "namespace",
        rawStatement,
        ...range,
      });
    } else if (child.type === "named_imports") {
      for (const spec of child.namedChildren) {
        if (spec === null || spec.type !== "import_specifier") {
          continue;
        }
        const importedNode = spec.childForFieldName("name") ?? spec.namedChildren[0] ?? null;
        const aliasNode = spec.childForFieldName("alias");
        const importedName = getNameText(importedNode) ?? "";
        const localName = getNameText(aliasNode) ?? importedName;
        if (importedName !== "") {
          bindings.push({
            specifier,
            importedName,
            localName,
            importKind: "named",
            rawStatement,
            ...range,
          });
        }
      }
    }
  }

  return bindings;
}

function extractEcmaExportBindings(node: TreeSitterNode): ExportBinding[] {
  const rawStatement = extractHeaderBeforeBody(node, ["body"]);
  const range = nodeRange(node);
  const sourceNode = node.childForFieldName("source");
  const sourceSpecifier =
    sourceNode !== null ? sourceNode.text.trim().replace(/^['"]|['"]$/g, "") : null;
  const hasDefault = node.children.some((c) => c !== null && c.type === "default");
  const decl = node.childForFieldName("declaration");

  if (decl !== null) {
    const names: string[] = [];
    const directName = getNameText(decl.childForFieldName("name"));
    if (directName !== null) {
      names.push(directName);
    } else if (decl.type === "lexical_declaration" || decl.type === "variable_declaration") {
      for (const child of decl.namedChildren) {
        if (child !== null && child.type === "variable_declarator") {
          const vName = getNameText(child.childForFieldName("name"));
          if (vName !== null) {
            names.push(vName);
          }
        }
      }
    }

    if (hasDefault) {
      return [
        {
          exportedName: "default",
          localName: names[0] ?? "default",
          exportKind: "default",
          sourceSpecifier: null,
          rawStatement,
          ...range,
        },
      ];
    }

    if (names.length > 0) {
      return names.map((name) => ({
        exportedName: name,
        localName: name,
        exportKind: "declaration" as const,
        sourceSpecifier: null,
        rawStatement,
        ...range,
      }));
    }
  }

  if (hasDefault) {
    const valueNode = node.childForFieldName("value");
    const localName =
      valueNode !== null && valueNode.type === "identifier"
        ? (getNameText(valueNode) ?? "default")
        : "default";
    return [
      {
        exportedName: "default",
        localName,
        exportKind: "default",
        sourceSpecifier: null,
        rawStatement,
        ...range,
      },
    ];
  }

  const exportClause = node.namedChildren.find((c) => c !== null && c.type === "export_clause");
  if (exportClause !== null && exportClause !== undefined) {
    const results: ExportBinding[] = [];
    for (const spec of exportClause.namedChildren) {
      if (spec === null || spec.type !== "export_specifier") {
        continue;
      }
      const localNode = spec.childForFieldName("name") ?? spec.namedChildren[0] ?? null;
      const aliasNode = spec.childForFieldName("alias");
      const localName = getNameText(localNode) ?? "";
      const exportedName = getNameText(aliasNode) ?? localName;
      if (localName !== "") {
        results.push({
          exportedName,
          localName,
          exportKind: sourceSpecifier !== null ? "reexport" : "named",
          sourceSpecifier,
          rawStatement,
          ...range,
        });
      }
    }
    return results;
  }

  if (sourceSpecifier !== null && node.text.includes("*")) {
    return [
      {
        exportedName: "*",
        localName: "*",
        exportKind: "reexport_all",
        sourceSpecifier,
        rawStatement,
        ...range,
      },
    ];
  }

  return [];
}

function stripGenerics(text: string): string {
  return text.replace(/<[^>]*>/g, "").trim();
}

function extractHeritageReferences(
  node: TreeSitterNode,
  sourceSymbolId: string,
  references: SymbolReference[]
): void {
  const pushTypeRef = (typeNode: TreeSitterNode, kind: "extends" | "implements"): void => {
    const raw = stripGenerics(typeNode.text);
    if (raw === "") {
      return;
    }
    const parts = raw.split(".");
    const targetName = parts[parts.length - 1] ?? raw;
    const qualifierName = parts.length > 1 ? parts.slice(0, -1).join(".") : null;
    references.push({
      sourceSymbolId,
      targetName,
      qualifierName,
      referenceKind: kind,
      ...nodeRange(typeNode),
    });
  };

  for (const child of node.namedChildren) {
    if (child === null) {
      continue;
    }
    if (child.type === "class_heritage") {
      for (const clause of child.namedChildren) {
        if (clause === null) {
          continue;
        }
        if (clause.type === "extends_clause") {
          for (const item of clause.namedChildren) {
            if (item !== null && (item.type === "identifier" || item.type === "type_identifier" || item.type === "member_expression")) {
              pushTypeRef(item, "extends");
            }
          }
        } else if (clause.type === "implements_clause") {
          for (const item of clause.namedChildren) {
            if (item !== null && (item.type === "type_identifier" || item.type === "generic_type" || item.type === "nested_type_identifier")) {
              const nameNode = item.type === "generic_type" ? item.childForFieldName("name") ?? item : item;
              pushTypeRef(nameNode, "implements");
            }
          }
        }
      }
    } else if (child.type === "extends_type_clause") {
      for (const item of child.namedChildren) {
        if (item !== null && (item.type === "type_identifier" || item.type === "generic_type" || item.type === "nested_type_identifier")) {
          const nameNode = item.type === "generic_type" ? item.childForFieldName("name") ?? item : item;
          pushTypeRef(nameNode, "extends");
        }
      }
    }
  }
}

export function createEcmaAdapter(language: EcmaLanguage): LanguageAdapter {
  const extractAll = (
    rootNode: TreeSitterNode,
    context: ExtractionContext
  ): AdapterExtractionOutput => {
    const symbols: CodeSymbol[] = [];
    const importBindings: ImportBinding[] = [];
    const exportBindings: ExportBinding[] = [];
    const references: SymbolReference[] = [];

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
          importBindings.push(...extractEcmaImportBindings(node));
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
          exportBindings.push(...extractEcmaExportBindings(node));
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
          extractHeritageReferences(node, sym.id, references);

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
          extractHeritageReferences(node, sym.id, references);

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

        case "call_expression": {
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
            } else if (fnNode.type === "member_expression") {
              const objNode = fnNode.childForFieldName("object");
              const propNode = fnNode.childForFieldName("property");
              const targetName = getNameText(propNode);
              const qualifierName =
                objNode !== null && objNode.type === "identifier"
                  ? getNameText(objNode)
                  : objNode !== null &&
                      objNode.type === "member_expression" &&
                      objNode.childForFieldName("object")?.type === "this"
                    ? getNameText(objNode.childForFieldName("property"))
                    : null;
              if (targetName !== null) {
                references.push({
                  sourceSymbolId: parentSymbolId,
                  targetName,
                  qualifierName,
                  referenceKind: "calls",
                  ...nodeRange(fnNode),
                });
              }
            } else if (fnNode.type === "subscript_expression") {
              const objNode = fnNode.childForFieldName("object");
              const qualifierName = objNode ? getNameText(objNode) : null;
              references.push({
                sourceSymbolId: parentSymbolId,
                targetName: qualifierName ? `${qualifierName}[dynamic]` : "<dynamic_call>",
                qualifierName,
                referenceKind: "calls",
                ...nodeRange(fnNode),
              });
            }
          }
          break;
        }

        case "new_expression": {
          const ctorNode = node.childForFieldName("constructor");
          if (ctorNode !== null) {
            if (ctorNode.type === "identifier") {
              const targetName = getNameText(ctorNode);
              if (targetName !== null) {
                references.push({
                  sourceSymbolId: parentSymbolId,
                  targetName,
                  qualifierName: null,
                  referenceKind: "references",
                  ...nodeRange(ctorNode),
                });
              }
            } else if (ctorNode.type === "member_expression") {
              const objNode = ctorNode.childForFieldName("object");
              const propNode = ctorNode.childForFieldName("property");
              const targetName = getNameText(propNode);
              const qualifierName =
                objNode !== null && objNode.type === "identifier"
                  ? getNameText(objNode)
                  : objNode !== null &&
                      objNode.type === "member_expression" &&
                      objNode.childForFieldName("object")?.type === "this"
                    ? getNameText(objNode.childForFieldName("property"))
                    : null;
              if (targetName !== null) {
                references.push({
                  sourceSymbolId: parentSymbolId,
                  targetName,
                  qualifierName,
                  referenceKind: "references",
                  ...nodeRange(ctorNode),
                });
              }
            }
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
    return { symbols, importBindings, exportBindings, references };
  };

  return {
    language,
    grammarFileName: ECMA_GRAMMAR_FILES[language],
    extractSymbols(rootNode, context) {
      return extractAll(rootNode, context).symbols;
    },
    extractAll,
  };
}
