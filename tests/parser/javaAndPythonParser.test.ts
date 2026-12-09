import { afterAll, describe, expect, it } from "vitest";
import { createLogger } from "../../src/logging/logger.js";
import { CodeParserService } from "../../src/parser/codeParserService.js";

const logger = createLogger("test-java-python-parser", { write: () => undefined }, "debug");
const parserService = new CodeParserService({ logger });

afterAll(() => {
  parserService.dispose();
});

describe("Tree-sitter Java adapter", () => {
  it("extracts imports, classes, interfaces, enums, constructors, overloaded methods, nested classes, generics, Unicode, and exact ranges", async () => {
    const javaSource = [
      "import java.util.List;",
      "",
      "public interface Store<T> {",
      "  T get(String id);",
      "}",
      "",
      "public class OrderService<T> implements Store<T> {",
      "  public OrderService() {}",
      "  public T get(String id) { return null; }",
      "  public T get(int index) { return null; }",
      "  // void fakeMethod() {}",
      '  private String text = "class FakeClass {}";',
      "  public void naïveSync() {}",
      "  public static class InnerConfig {}",
      "}",
      "",
      "enum Status { OPEN, CLOSED }",
    ].join("\n");

    const result = await parserService.parseText({
      filePath: "src/OrderService.java",
      language: "java",
      sourceText: javaSource,
    });

    expect(result.status).toBe("ok");
    expect(result.errors).toEqual([]);

    expect(result.symbols.some((s) => s.kind === "import" && s.name === "java.util.List")).toBe(true);

    const storeIface = result.symbols.find((s) => s.name === "Store" && s.kind === "interface");
    expect(storeIface).toMatchObject({ startLine: 3, endLine: 5, parentSymbolId: null });

    const orderClass = result.symbols.find((s) => s.name === "OrderService" && s.kind === "class");
    expect(orderClass).toMatchObject({ startLine: 7, endLine: 15 });

    const getMethods = result.symbols.filter((s) => s.name === "get" && s.kind === "method");
    expect(getMethods).toHaveLength(3); // 1 in interface + 2 overloads in class
    expect(getMethods[0]?.parentSymbolId).toBe(storeIface?.id);
    expect(getMethods[1]?.parentSymbolId).toBe(orderClass?.id);
    expect(getMethods[2]?.parentSymbolId).toBe(orderClass?.id);

    const innerClass = result.symbols.find((s) => s.name === "InnerConfig" && s.kind === "class");
    expect(innerClass?.parentSymbolId).toBe(orderClass?.id);

    expect(result.symbols.some((s) => s.name === "naïveSync" && s.kind === "method")).toBe(true);
    expect(result.symbols.some((s) => s.name === "Status" && s.kind === "enum")).toBe(true);
    expect(result.symbols.some((s) => s.name === "fakeMethod")).toBe(false);
    expect(result.symbols.some((s) => s.name === "FakeClass")).toBe(false);
  });

  it("handles malformed Java source gracefully", async () => {
    const brokenJava = [
      "public class Incomplete {",
      "  public void okMethod() {}",
      "  public void broken(",
    ].join("\n");

    const result = await parserService.parseText({
      filePath: "src/Incomplete.java",
      language: "java",
      sourceText: brokenJava,
    });

    expect(result.status).toBe("partial");
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.symbols.some((s) => s.name === "okMethod")).toBe(true);
  });
});

describe("Tree-sitter Python adapter", () => {
  it("extracts imports, classes, methods, functions, nested functions, Unicode identifiers, and excludes comments/strings", async () => {
    const pySource = [
      "import os",
      "from typing import List",
      "",
      "class Pipeline:",
      "    def run(self, items: List[str]) -> int:",
      "        def inner_step(x: str) -> str:",
      "            return x.strip()",
      "        return len(items)",
      "",
      "def cálculo(n: int) -> int:",
      '    msg = "def fake_in_string(): pass"',
      "    # def fake_in_comment(): pass",
      "    return n + 1",
    ].join("\n");

    const result = await parserService.parseText({
      filePath: "scripts/pipeline.py",
      language: "python",
      sourceText: pySource,
    });

    expect(result.status).toBe("ok");
    expect(result.errors).toEqual([]);

    expect(result.symbols.some((s) => s.kind === "import" && s.name === "os")).toBe(true);
    expect(result.symbols.some((s) => s.kind === "import" && s.name === "typing")).toBe(true);

    const pipelineClass = result.symbols.find((s) => s.name === "Pipeline" && s.kind === "class");
    expect(pipelineClass).toMatchObject({ startLine: 4, endLine: 8, parentSymbolId: null });

    const runMethod = result.symbols.find((s) => s.name === "run" && s.kind === "method");
    expect(runMethod?.parentSymbolId).toBe(pipelineClass?.id);

    const innerFn = result.symbols.find((s) => s.name === "inner_step" && s.kind === "function");
    expect(innerFn?.parentSymbolId).toBe(runMethod?.id);

    const unicodeFn = result.symbols.find((s) => s.name === "cálculo" && s.kind === "function");
    expect(unicodeFn).toMatchObject({ startLine: 10, endLine: 13, parentSymbolId: null });

    expect(result.symbols.some((s) => s.name === "fake_in_string")).toBe(false);
    expect(result.symbols.some((s) => s.name === "fake_in_comment")).toBe(false);
  });

  it("handles malformed Python source gracefully", async () => {
    const brokenPy = [
      "def valid_fn():",
      "    return 1",
      "def broken_fn(:",
    ].join("\n");

    const result = await parserService.parseText({
      filePath: "scripts/broken.py",
      language: "python",
      sourceText: brokenPy,
    });

    expect(result.status).toBe("partial");
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.symbols.some((s) => s.name === "valid_fn" && s.kind === "function")).toBe(true);
  });
});
