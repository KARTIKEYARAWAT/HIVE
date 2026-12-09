import { afterAll, describe, expect, it } from "vitest";
import { createLogger } from "../../src/logging/logger.js";
import { CodeParserService } from "../../src/parser/codeParserService.js";

const logger = createLogger("test-ecma-parser", { write: () => undefined }, "debug");
const parserService = new CodeParserService({ logger });

afterAll(() => {
  parserService.dispose();
});

describe("Tree-sitter ECMA adapters (JS, TS, JSX, TSX)", () => {
  it("extracts TypeScript imports, exports, interfaces, generics, overloads, classes, methods, arrow functions, nested functions, and exact ranges", async () => {
    const source = [
      'import { readFile } from "node:fs/promises";',
      "",
      "export interface Repository<T> {",
      "  find(id: string): Promise<T | null>;",
      "}",
      "",
      "export type EntityId = string | number;",
      "",
      "export enum Role {",
      "  Admin = 'ADMIN',",
      "}",
      "",
      "export class UserService<T extends { id: EntityId }> {",
      "  load(id: string): Promise<T>;",
      "  load(id: number): Promise<T>;",
      "  async load(id: EntityId): Promise<T> {",
      "    const normalize = (raw: EntityId): string => String(raw);",
      "    function innerHelper(): boolean {",
      "      return normalize(id).length > 0;",
      "    }",
      "    return ({ id } as T);",
      "  }",
      "}",
      "",
      "// function fakeInComment() {}",
      'const ignoredString = "class FakeInString {}";',
      "export const caféHandler = <V>(value: V): V => value;",
    ].join("\n");

    const result = await parserService.parseText({
      filePath: "src/userService.ts",
      language: "typescript",
      sourceText: source,
    });

    expect(result.status).toBe("ok");
    expect(result.errors).toEqual([]);

    const byNameAndKind = (name: string, kind: string) =>
      result.symbols.filter((s) => s.name === name && s.kind === kind);

    // Import & exports
    const imports = byNameAndKind("node:fs/promises", "import");
    expect(imports).toHaveLength(1);
    expect(imports[0]).toMatchObject({
      startLine: 1,
      startColumn: 1,
      endLine: 1,
      parentSymbolId: null,
      language: "typescript",
      parserStatus: "ok",
    });

    expect(byNameAndKind("Repository", "export")).toHaveLength(1);
    expect(byNameAndKind("UserService", "export")).toHaveLength(1);
    expect(byNameAndKind("caféHandler", "export")).toHaveLength(1);

    // Interface, type alias, enum
    const repoInterface = byNameAndKind("Repository", "interface")[0];
    expect(repoInterface).toMatchObject({
      startLine: 3,
      endLine: 5,
      parentSymbolId: null,
    });
    const findMethod = byNameAndKind("find", "method")[0];
    expect(findMethod?.parentSymbolId).toBe(repoInterface?.id);

    expect(byNameAndKind("EntityId", "type_alias")).toHaveLength(1);
    expect(byNameAndKind("Role", "enum")).toHaveLength(1);

    // Class + overloaded methods (2 signatures + 1 implementation)
    const userClass = byNameAndKind("UserService", "class")[0];
    expect(userClass).toMatchObject({
      startLine: 13,
      endLine: 23,
    });

    const loadMethods = byNameAndKind("load", "method");
    expect(loadMethods).toHaveLength(3);
    expect(loadMethods.map((m) => m.startLine)).toEqual([14, 15, 16]);
    for (const m of loadMethods) {
      expect(m.parentSymbolId).toBe(userClass?.id);
    }

    // Nested arrow function + nested function declaration inside load implementation
    const loadImpl = loadMethods[2];
    const normalizeFn = byNameAndKind("normalize", "function")[0];
    const innerHelperFn = byNameAndKind("innerHelper", "function")[0];
    expect(normalizeFn?.parentSymbolId).toBe(loadImpl?.id);
    expect(innerHelperFn?.parentSymbolId).toBe(loadImpl?.id);

    // Comments and strings must not produce symbols
    expect(result.symbols.some((s) => s.name === "fakeInComment")).toBe(false);
    expect(result.symbols.some((s) => s.name === "FakeInString")).toBe(false);

    // Unicode identifier + arrow function
    const cafeFn = byNameAndKind("caféHandler", "function")[0];
    expect(cafeFn).toMatchObject({
      startLine: 27,
      parentSymbolId: null,
    });
  });

  it("parses JavaScript and JSX components cleanly", async () => {
    const jsSource = [
      'import util from "./util.js";',
      "export function compute(x) {",
      "  const double = (n) => n * 2;",
      "  return double(x);",
      "}",
      "export default compute;",
    ].join("\n");

    const jsResult = await parserService.parseText({
      filePath: "src/compute.js",
      language: "javascript",
      sourceText: jsSource,
    });

    expect(jsResult.status).toBe("ok");
    const computeFn = jsResult.symbols.find((s) => s.name === "compute" && s.kind === "function");
    const doubleFn = jsResult.symbols.find((s) => s.name === "double" && s.kind === "function");
    expect(computeFn).toMatchObject({ startLine: 2, endLine: 5 });
    expect(doubleFn?.parentSymbolId).toBe(computeFn?.id);
    expect(jsResult.symbols.some((s) => s.kind === "export" && s.name === "default")).toBe(true);

    const jsxSource = [
      'import React from "react";',
      "export function Badge({ label }) {",
      "  const renderLabel = () => <span>{label}</span>;",
      "  return <div className='badge'>{renderLabel()}</div>;",
      "}",
    ].join("\n");

    const jsxResult = await parserService.parseText({
      filePath: "src/Badge.jsx",
      language: "jsx",
      sourceText: jsxSource,
    });

    expect(jsxResult.status).toBe("ok");
    expect(jsxResult.symbols.some((s) => s.name === "Badge" && s.kind === "function")).toBe(true);
    expect(jsxResult.symbols.some((s) => s.name === "renderLabel" && s.kind === "function")).toBe(true);
  });

  it("parses TSX components with typed props and generics", async () => {
    const tsxSource = [
      "export interface CardProps<T> { title: string; item: T; }",
      "export const Card = <T,>({ title }: CardProps<T>) => (",
      "  <section><h2>{title}</h2></section>",
      ");",
    ].join("\n");

    const result = await parserService.parseText({
      filePath: "src/Card.tsx",
      language: "tsx",
      sourceText: tsxSource,
    });

    expect(result.status).toBe("ok");
    expect(result.symbols.some((s) => s.name === "CardProps" && s.kind === "interface")).toBe(true);
    expect(result.symbols.some((s) => s.name === "Card" && s.kind === "function")).toBe(true);
  });

  it("handles incomplete TypeScript code and reports syntax errors without crashing", async () => {
    const incompleteSource = [
      "export function validBeforeError(a: number): number {",
      "  return a + 1;",
      "}",
      "export class BrokenClass {",
      "  method(x: ) {",
      "    return x;",
    ].join("\n");

    const result = await parserService.parseText({
      filePath: "src/broken.ts",
      language: "typescript",
      sourceText: incompleteSource,
    });

    expect(result.status).toBe("partial");
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.symbols.some((s) => s.name === "validBeforeError" && s.kind === "function")).toBe(
      true
    );
  });
});
