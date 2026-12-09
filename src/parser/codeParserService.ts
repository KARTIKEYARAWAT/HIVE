import * as fs from "node:fs/promises";
import type { Tree } from "web-tree-sitter";
import type { SupportedLanguage } from "../contracts/messages.js";
import type { Logger } from "../logging/logger.js";
import { getLanguageAdapter } from "./adapters/adapterRegistry.js";
import { computeSourceEdit } from "./incrementalDiff.js";
import { collectSyntaxErrors } from "./symbolHelpers.js";
import { TreeSitterRuntime, type WasmAssetPaths } from "./treeSitterRuntime.js";
import type { ParseResult, ParserStatus, SourceEdit } from "./types.js";

interface CachedParseEntry {
  readonly language: SupportedLanguage;
  readonly sourceText: string;
  readonly tree: Tree;
  readonly result: ParseResult;
}

export interface FileParseTarget {
  readonly filePath: string;
  readonly language: SupportedLanguage;
}

/**
 * Syntax-aware Tree-sitter parsing service supporting multi-language symbol extraction,
 * syntax error diagnostics, and incremental re-parsing of edited files.
 */
const DEFAULT_MAX_CACHED_TREES = 128;

export class CodeParserService {
  private readonly runtime: TreeSitterRuntime;
  private readonly logger: Logger;
  private readonly maxCachedTrees: number;
  private readonly cache = new Map<string, CachedParseEntry>();

  constructor(options: {
    readonly logger: Logger;
    readonly assetPaths?: WasmAssetPaths;
    readonly runtime?: TreeSitterRuntime;
    readonly maxCachedTrees?: number;
  }) {
    this.logger = options.logger.child("parser");
    this.runtime = options.runtime ?? new TreeSitterRuntime(options.assetPaths);
    this.maxCachedTrees = Math.max(1, options.maxCachedTrees ?? DEFAULT_MAX_CACHED_TREES);
  }

  getCachedTreeCount(): number {
    return this.cache.size;
  }

  async parseText(options: {
    readonly filePath: string;
    readonly language: SupportedLanguage;
    readonly sourceText: string;
    readonly edit?: SourceEdit;
  }): Promise<ParseResult> {
    const startMs = Date.now();
    const { filePath, language, sourceText, edit } = options;

    const existing = this.cache.get(filePath);
    if (existing !== undefined && existing.language === language && existing.sourceText === sourceText) {
      // Refresh LRU insertion order.
      this.cache.delete(filePath);
      this.cache.set(filePath, existing);
      return existing.result;
    }

    try {
      const parser = await this.runtime.getParserForLanguage(language);
      let oldTreeForParse: Tree | undefined;
      let usedIncremental = false;

      if (existing !== undefined && existing.language === language) {
        const effectiveEdit = edit ?? computeSourceEdit(existing.sourceText, sourceText);
        if (effectiveEdit !== null) {
          existing.tree.edit(effectiveEdit);
          oldTreeForParse = existing.tree;
          usedIncremental = true;
        }
      }

      const newTree = parser.parse(sourceText, oldTreeForParse);
      if (existing !== undefined) {
        existing.tree.delete();
        this.cache.delete(filePath);
      }

      if (newTree === null) {
        return {
          filePath,
          language,
          status: "error",
          symbols: [],
          importBindings: [],
          exportBindings: [],
          references: [],
          errors: [
            {
              message: "Tree-sitter returned a null syntax tree.",
              startLine: 1,
              startColumn: 1,
              endLine: 1,
              endColumn: 1,
              nodeType: "PARSER_ERROR",
            },
          ],
          durationMs: Math.max(0, Date.now() - startMs),
          incremental: usedIncremental,
        };
      }

      const rootNode = newTree.rootNode;
      const syntaxErrors = collectSyntaxErrors(rootNode);
      const status: ParserStatus = rootNode.hasError || syntaxErrors.length > 0 ? "partial" : "ok";
      const adapter = getLanguageAdapter(language);

      const extractionContext = {
        filePath,
        language,
        sourceText,
        parserStatus: status,
      };
      const extracted =
        adapter.extractAll !== undefined
          ? adapter.extractAll(rootNode, extractionContext)
          : {
              symbols: adapter.extractSymbols(rootNode, extractionContext),
              importBindings: [],
              exportBindings: [],
              references: [],
            };

      const result: ParseResult = {
        filePath,
        language,
        status,
        symbols: extracted.symbols,
        importBindings: extracted.importBindings,
        exportBindings: extracted.exportBindings,
        references: extracted.references,
        errors: syntaxErrors,
        durationMs: Math.max(0, Date.now() - startMs),
        incremental: usedIncremental,
      };

      this.cache.set(filePath, {
        language,
        sourceText,
        tree: newTree,
        result,
      });

      while (this.cache.size > this.maxCachedTrees) {
        const oldestKey = this.cache.keys().next().value;
        if (oldestKey === undefined) {
          break;
        }
        const evicted = this.cache.get(oldestKey);
        evicted?.tree.delete();
        this.cache.delete(oldestKey);
      }

      return result;
    } catch (error) {
      this.logger.error("Tree-sitter parse failure", error, { filePath, language });
      return {
        filePath,
        language,
        status: "error",
        symbols: [],
        importBindings: [],
        exportBindings: [],
        references: [],
        errors: [
          {
            message: error instanceof Error ? error.message : String(error),
            startLine: 1,
            startColumn: 1,
            endLine: 1,
            endColumn: 1,
            nodeType: "RUNTIME_ERROR",
          },
        ],
        durationMs: Math.max(0, Date.now() - startMs),
        incremental: false,
      };
    }
  }

  async parseFile(filePath: string, language: SupportedLanguage): Promise<ParseResult> {
    const startMs = Date.now();
    try {
      const sourceText = await fs.readFile(filePath, "utf8");
      return await this.parseText({ filePath, language, sourceText });
    } catch (error) {
      this.invalidateFile(filePath);
      this.logger.warn("Failed to read source file for parsing", {
        filePath,
        message: error instanceof Error ? error.message : String(error),
      });
      return {
        filePath,
        language,
        status: "error",
        symbols: [],
        importBindings: [],
        exportBindings: [],
        references: [],
        errors: [
          {
            message: error instanceof Error ? error.message : String(error),
            startLine: 1,
            startColumn: 1,
            endLine: 1,
            endColumn: 1,
            nodeType: "IO_ERROR",
          },
        ],
        durationMs: Math.max(0, Date.now() - startMs),
        incremental: false,
      };
    }
  }

  async parseFiles(targets: readonly FileParseTarget[]): Promise<readonly ParseResult[]> {
    const results: ParseResult[] = [];
    for (const target of targets) {
      results.push(await this.parseFile(target.filePath, target.language));
    }
    return results;
  }

  getCachedResult(filePath: string): ParseResult | undefined {
    return this.cache.get(filePath)?.result;
  }

  invalidateFile(filePath: string): void {
    const existing = this.cache.get(filePath);
    if (existing !== undefined) {
      existing.tree.delete();
      this.cache.delete(filePath);
    }
  }

  dispose(): void {
    for (const entry of this.cache.values()) {
      entry.tree.delete();
    }
    this.cache.clear();
    this.runtime.dispose();
  }
}
