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

function stripGenerics(text: string): string {
  return text.replace(/<[^>]*>/g, "").trim();
}

function extractJavaTypeRefs(
  typeListNode: TreeSitterNode | null,
  sourceSymbolId: string,
  kind: "extends" | "implements",
  references: SymbolReference[]
): void {
  if (typeListNode === null) {
    return;
  }
  const rawList = stripGenerics(typeListNode.text)
    .replace(/^(extends|implements)\s+/, "")
    .split(",");
  for (const item of rawList) {
    const cleaned = item.trim();
    if (cleaned === "") {
      continue;
    }
    const parts = cleaned.split(".");
    const targetName = parts[parts.length - 1] ?? cleaned;
    const qualifierName = parts.length > 1 ? parts.slice(0, -1).join(".") : null;
    references.push({
      sourceSymbolId,
      targetName,
      qualifierName,
      referenceKind: kind,
      ...nodeRange(typeListNode),
    });
  }
}

export const javaAdapter: LanguageAdapter = {
  language: "java",
  grammarFileName: "tree-sitter-java.wasm",

  extractSymbols(rootNode: TreeSitterNode, context: ExtractionContext): readonly CodeSymbol[] {
    return javaAdapter.extractAll!(rootNode, context).symbols;
  },

  extractAll(rootNode: TreeSitterNode, context: ExtractionContext): AdapterExtractionOutput {
    const symbols: CodeSymbol[] = [];
    const importBindings: ImportBinding[] = [];
    const references: SymbolReference[] = [];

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

          const isWildcard = cleaned.endsWith(".*");
          const parts = cleaned.split(".");
          const importedName = isWildcard ? "*" : (parts[parts.length - 1] ?? cleaned);
          importBindings.push({
            specifier: cleaned,
            importedName,
            localName: importedName,
            importKind: isWildcard ? "wildcard" : "named",
            rawStatement: compactSignature(node.text),
            ...nodeRange(node),
          });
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

          extractJavaTypeRefs(node.childForFieldName("superclass"), sym.id, "extends", references);
          extractJavaTypeRefs(
            node.childForFieldName("interfaces"),
            sym.id,
            "implements",
            references
          );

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

          const extendsNode = node.namedChildren.find(
            (c) => c !== null && c.type === "extends_interfaces"
          );
          extractJavaTypeRefs(extendsNode ?? null, sym.id, "extends", references);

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

        case "method_invocation": {
          const nameNode = node.childForFieldName("name");
          const objNode = node.childForFieldName("object");
          const targetName = getNameText(nameNode);
          const qualifierName =
            objNode !== null && objNode.type === "identifier"
              ? getNameText(objNode)
              : objNode !== null &&
                  objNode.type === "field_access" &&
                  objNode.childForFieldName("object")?.type === "this"
                ? getNameText(objNode.childForFieldName("field"))
                : null;
          if (targetName !== null) {
            references.push({
              sourceSymbolId: parentSymbolId,
              targetName,
              qualifierName,
              referenceKind: "calls",
              ...nodeRange(node),
            });
          }
          break;
        }

        case "object_creation_expression": {
          const typeNode = node.childForFieldName("type");
          const raw = typeNode !== null ? stripGenerics(typeNode.text) : "";
          if (raw !== "") {
            const parts = raw.split(".");
            references.push({
              sourceSymbolId: parentSymbolId,
              targetName: parts[parts.length - 1] ?? raw,
              qualifierName: parts.length > 1 ? parts.slice(0, -1).join(".") : null,
              referenceKind: "references",
              ...nodeRange(typeNode ?? node),
            });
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
    return {
      symbols,
      importBindings,
      exportBindings: [],
      references,
    };
  },
};
