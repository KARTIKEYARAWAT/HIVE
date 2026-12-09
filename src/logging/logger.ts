import type { LogLevel } from "../contracts/messages.js";

export const LOG_LEVEL_PRIORITY: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface SerializedError {
  readonly name: string;
  readonly message: string;
  readonly code?: string;
  readonly stack?: string;
}

export interface LogEntry {
  readonly timestamp: string;
  readonly level: LogLevel;
  readonly scope: string;
  readonly message: string;
  readonly context?: Readonly<Record<string, unknown>>;
  readonly error?: SerializedError;
}

export interface LogSink {
  write(formattedLine: string, entry: LogEntry): void;
}

/**
 * Typed domain error for HIVE extension operations.
 */
export class HiveError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "HiveError";
    this.code = code;
  }
}

export function serializeError(error: unknown): SerializedError {
  if (error instanceof HiveError) {
    return {
      name: error.name,
      message: error.message,
      code: error.code,
      ...(error.stack !== undefined ? { stack: error.stack } : {}),
    };
  }
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      ...(error.stack !== undefined ? { stack: error.stack } : {}),
    };
  }
  return {
    name: "UnknownError",
    message: typeof error === "string" ? error : JSON.stringify(error) ?? String(error),
  };
}

export function formatLogEntry(entry: LogEntry): string {
  const parts = [`[${entry.timestamp}]`, `[${entry.level.toUpperCase()}]`, `[${entry.scope}]`, entry.message];

  if (entry.context !== undefined && Object.keys(entry.context).length > 0) {
    parts.push(`context=${JSON.stringify(entry.context)}`);
  }
  if (entry.error !== undefined) {
    parts.push(`error=${JSON.stringify(entry.error)}`);
  }

  return parts.join(" ");
}

export interface Logger {
  getLevel(): LogLevel;
  setLevel(level: LogLevel): void;
  child(scope: string): Logger;
  debug(message: string, context?: Readonly<Record<string, unknown>>): void;
  info(message: string, context?: Readonly<Record<string, unknown>>): void;
  warn(message: string, context?: Readonly<Record<string, unknown>>): void;
  error(message: string, error?: unknown, context?: Readonly<Record<string, unknown>>): void;
}

class StructuredLogger implements Logger {
  private minLevel: LogLevel;
  private readonly scope: string;
  private readonly sink: LogSink;
  private readonly sharedLevelRef: { current: LogLevel };

  constructor(
    scope: string,
    sink: LogSink,
    sharedLevelRef: { current: LogLevel }
  ) {
    this.scope = scope;
    this.sink = sink;
    this.sharedLevelRef = sharedLevelRef;
    this.minLevel = sharedLevelRef.current;
  }

  getLevel(): LogLevel {
    return this.sharedLevelRef.current;
  }

  setLevel(level: LogLevel): void {
    this.sharedLevelRef.current = level;
    this.minLevel = level;
  }

  child(subScope: string): Logger {
    return new StructuredLogger(`${this.scope}:${subScope}`, this.sink, this.sharedLevelRef);
  }

  debug(message: string, context?: Readonly<Record<string, unknown>>): void {
    this.emit("debug", message, undefined, context);
  }

  info(message: string, context?: Readonly<Record<string, unknown>>): void {
    this.emit("info", message, undefined, context);
  }

  warn(message: string, context?: Readonly<Record<string, unknown>>): void {
    this.emit("warn", message, undefined, context);
  }

  error(message: string, error?: unknown, context?: Readonly<Record<string, unknown>>): void {
    this.emit("error", message, error, context);
  }

  private emit(
    level: LogLevel,
    message: string,
    error?: unknown,
    context?: Readonly<Record<string, unknown>>
  ): void {
    if (LOG_LEVEL_PRIORITY[level] < LOG_LEVEL_PRIORITY[this.sharedLevelRef.current]) {
      return;
    }

    const entry: LogEntry = {
      timestamp: new Date().toISOString(),
      level,
      scope: this.scope,
      message,
      ...(context !== undefined ? { context } : {}),
      ...(error !== undefined ? { error: serializeError(error) } : {}),
    };

    this.sink.write(formatLogEntry(entry), entry);
  }
}

export function createLogger(
  scope: string,
  sink: LogSink,
  initialLevel: LogLevel = "info"
): Logger {
  return new StructuredLogger(scope, sink, { current: initialLevel });
}
