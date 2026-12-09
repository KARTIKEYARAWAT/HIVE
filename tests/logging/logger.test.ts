import { describe, expect, it } from "vitest";
import { HiveError, createLogger, serializeError, type LogEntry } from "../../src/logging/logger.js";

describe("StructuredLogger", () => {
  it("respects log level thresholds and shares level changes with child loggers", () => {
    const entries: LogEntry[] = [];
    const lines: string[] = [];
    const logger = createLogger(
      "hive",
      {
        write(line, entry) {
          lines.push(line);
          entries.push(entry);
        },
      },
      "warn"
    );

    const child = logger.child("bridge");
    logger.info("ignored info");
    child.debug("ignored debug");
    child.warn("visible warn", { code: 42 });

    expect(entries).toHaveLength(1);
    expect(entries[0]?.scope).toBe("hive:bridge");
    expect(lines[0]).toContain("[WARN] [hive:bridge] visible warn");
    expect(lines[0]).toContain('context={"code":42}');

    logger.setLevel("debug");
    child.debug("now visible");
    expect(entries).toHaveLength(2);
    expect(entries[1]?.level).toBe("debug");
  });

  it("serializes standard errors, HiveError instances, and unknown values safely", () => {
    const hiveErr = new HiveError("BRIDGE_ERR", "Bad payload");
    expect(serializeError(hiveErr)).toMatchObject({
      name: "HiveError",
      code: "BRIDGE_ERR",
      message: "Bad payload",
    });

    expect(serializeError(new Error("boom"))).toMatchObject({
      name: "Error",
      message: "boom",
    });

    expect(serializeError("plain failure")).toEqual({
      name: "UnknownError",
      message: "plain failure",
    });
  });
});
