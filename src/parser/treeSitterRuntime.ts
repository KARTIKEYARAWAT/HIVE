import { existsSync } from "node:fs";
import path from "node:path";
import { Language, Parser } from "web-tree-sitter";
import type { SupportedLanguage } from "../contracts/messages.js";

const GRAMMAR_FILES: Readonly<Record<SupportedLanguage, string>> = {
  javascript: "tree-sitter-javascript.wasm",
  jsx: "tree-sitter-javascript.wasm",
  typescript: "tree-sitter-typescript.wasm",
  tsx: "tree-sitter-tsx.wasm",
  java: "tree-sitter-java.wasm",
  python: "tree-sitter-python.wasm",
};

export interface WasmAssetPaths {
  readonly runtimeWasmPath: string;
  resolveGrammarPath(language: SupportedLanguage): string;
}

export function createDefaultWasmAssetPaths(baseDir?: string): WasmAssetPaths {
  const candidates = [
    ...(baseDir !== undefined ? [path.join(baseDir, "wasm")] : []),
    path.resolve("dist", "wasm"),
  ];

  const distWasmDir = candidates.find((dir) => existsSync(path.join(dir, "tree-sitter.wasm")));

  const runtimeWasmPath =
    distWasmDir !== undefined
      ? path.join(distWasmDir, "tree-sitter.wasm")
      : path.resolve("node_modules", "web-tree-sitter", "tree-sitter.wasm");

  const grammarDir =
    distWasmDir !== undefined
      ? distWasmDir
      : path.resolve("node_modules", "@vscode", "tree-sitter-wasm", "wasm");

  return {
    runtimeWasmPath,
    resolveGrammarPath(language: SupportedLanguage): string {
      return path.join(grammarDir, GRAMMAR_FILES[language]);
    },
  };
}

/**
 * Manages lazy initialization of the Tree-sitter WASM runtime and cached language grammars.
 */
export class TreeSitterRuntime {
  private readonly assetPaths: WasmAssetPaths;
  private initPromise: Promise<void> | null = null;
  private readonly languagePromises = new Map<SupportedLanguage, Promise<Language>>();
  private parser: Parser | null = null;
  private disposed = false;

  constructor(assetPaths?: WasmAssetPaths) {
    this.assetPaths = assetPaths ?? createDefaultWasmAssetPaths();
  }

  async ensureInitialized(): Promise<void> {
    if (this.disposed) {
      throw new Error("TreeSitterRuntime has been disposed.");
    }
    if (this.initPromise === null) {
      this.initPromise = Parser.init({
        locateFile: () => this.assetPaths.runtimeWasmPath,
      }).then(() => {
        this.parser = new Parser();
      });
    }
    await this.initPromise;
  }

  async getLanguage(language: SupportedLanguage): Promise<Language> {
    await this.ensureInitialized();
    const existing = this.languagePromises.get(language);
    if (existing !== undefined) {
      return existing;
    }

    const grammarPath = this.assetPaths.resolveGrammarPath(language);
    const loadPromise = Language.load(grammarPath).catch((error) => {
      this.languagePromises.delete(language);
      throw error;
    });
    this.languagePromises.set(language, loadPromise);
    return loadPromise;
  }

  async getParserForLanguage(language: SupportedLanguage): Promise<Parser> {
    const lang = await this.getLanguage(language);
    if (this.parser === null || this.disposed) {
      throw new Error("Tree-sitter parser is not available.");
    }
    this.parser.setLanguage(lang);
    return this.parser;
  }

  dispose(): void {
    this.disposed = true;
    this.parser?.delete();
    this.parser = null;
    this.languagePromises.clear();
  }
}
