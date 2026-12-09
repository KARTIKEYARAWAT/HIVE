import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { createLogger } from "../../src/logging/logger.js";
import { CodeParserService } from "../../src/parser/codeParserService.js";
import { computeSourceEdit } from "../../src/parser/incrementalDiff.js";

const logger = createLogger("test-incremental-parser", { write: () => undefined }, "debug");
const parserService = new CodeParserService({ logger });
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) =>
      fs.rm(dir, { recursive: true, force: true })
    )
  );
});

afterAll(() => {
  parserService.dispose();
});

describe("CodeParserService incremental parsing and resilience", () => {
  it("handles empty files cleanly", async () => {
    const result = await parserService.parseText({
      filePath: "src/empty.ts",
      language: "typescript",
      sourceText: "",
    });

    expect(result.status).toBe("ok");
    expect(result.symbols).toEqual([]);
    expect(result.errors).toEqual([]);
  });

  it("parses large files cleanly without crashing", async () => {
    const lines: string[] = [];
    for (let i = 0; i < 400; i += 1) {
      lines.push(`export function fn_${i}(x: number): number {`);
      lines.push(`  return x + ${i};`);
      lines.push("}");
    }
    const largeSource = lines.join("\n");

    const result = await parserService.parseText({
      filePath: "src/large.ts",
      language: "typescript",
      sourceText: largeSource,
    });

    expect(result.status).toBe("ok");
    expect(result.errors).toEqual([]);
    expect(result.symbols.filter((s) => s.kind === "function")).toHaveLength(400);
    const lastFn = result.symbols.find((s) => s.name === "fn_399" && s.kind === "function");
    expect(lastFn?.startLine).toBe(399 * 3 + 1);
  });

  it("supports incremental re-parsing when source text changes", async () => {
    const v1 = [
      "export function first(): number {",
      "  return 1;",
      "}",
      "export function second(): number {",
      "  return 2;",
      "}",
    ].join("\n");

    const r1 = await parserService.parseText({
      filePath: "src/incremental.ts",
      language: "typescript",
      sourceText: v1,
    });
    expect(r1.incremental).toBe(false);
    expect(r1.symbols.find((s) => s.name === "second" && s.kind === "function")?.startLine).toBe(4);

    // Same text returns cached non-incremental result
    const rSame = await parserService.parseText({
      filePath: "src/incremental.ts",
      language: "typescript",
      sourceText: v1,
    });
    expect(rSame).toBe(r1);

    // Insert a function above `second`
    const v2 = [
      "export function first(): number {",
      "  return 1;",
      "}",
      "export function inserted(): number {",
      "  return 99;",
      "}",
      "export function second(): number {",
      "  return 2;",
      "}",
    ].join("\n");

    const computedEdit = computeSourceEdit(v1, v2);
    expect(computedEdit).not.toBeNull();

    const r2 = await parserService.parseText({
      filePath: "src/incremental.ts",
      language: "typescript",
      sourceText: v2,
    });
    expect(r2.incremental).toBe(true);
    expect(r2.status).toBe("ok");
    expect(r2.symbols.some((s) => s.name === "inserted" && s.kind === "function")).toBe(true);
    expect(r2.symbols.find((s) => s.name === "second" && s.kind === "function")?.startLine).toBe(7);

    // Explicit SourceEdit path
    const v3 = v2.replace("return 99;", "return 100;");
    const explicitEdit = computeSourceEdit(v2, v3);
    expect(explicitEdit).not.toBeNull();
    const r3 = await parserService.parseText({
      filePath: "src/incremental.ts",
      language: "typescript",
      sourceText: v3,
      ...(explicitEdit !== null ? { edit: explicitEdit } : {}),
    });
    expect(r3.incremental).toBe(true);
    expect(r3.status).toBe("ok");
  });

  it("isolates invalid or unreadable files during batch parsing", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hive-parse-batch-"));
    tempDirs.push(dir);

    const validPath = path.join(dir, "ok.ts");
    const malformedPath = path.join(dir, "bad.py");
    const missingPath = path.join(dir, "missing.js");

    await fs.writeFile(validPath, "export function ok(): number { return 1; }\n");
    await fs.writeFile(malformedPath, "def valid_part():\n  return 1\ndef broken(:\n");

    const results = await parserService.parseFiles([
      { filePath: malformedPath, language: "python" },
      { filePath: missingPath, language: "javascript" },
      { filePath: validPath, language: "typescript" },
    ]);

    expect(results).toHaveLength(3);
    expect(results[0]?.status).toBe("partial");
    expect(results[0]?.symbols.some((s) => s.name === "valid_part")).toBe(true);
    expect(results[1]?.status).toBe("error");
    expect(results[1]?.symbols).toEqual([]);
    expect(results[2]?.status).toBe("ok");
    expect(results[2]?.symbols.some((s) => s.name === "ok" && s.kind === "function")).toBe(true);
  });
});
