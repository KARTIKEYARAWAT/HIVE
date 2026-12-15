import type {
  AgentRuntimeKind,
  HiveSettings,
  LlmProviderKind,
  LlmSettings,
  LogLevel,
  ScannerSettings,
} from "../contracts/messages.js";

export const DEFAULT_SCANNER_SETTINGS: ScannerSettings = {
  includePatterns: [],
  excludePatterns: [],
  maxFileSizeKb: 1024,
  concurrency: 8,
  debounceMs: 300,
};

export const DEFAULT_LLM_SETTINGS: LlmSettings = {
  provider: "ollama",
  endpoint: "http://127.0.0.1:11434",
  model: "qwen2.5-coder:3b",
  runtime: "adk",
  maxSteps: 6,
  maxToolCalls: 8,
  requestTimeoutMs: 45_000,
};

export const DEFAULT_SETTINGS: HiveSettings = {
  logLevel: "info",
  autoRefreshOnFocus: true,
  scanner: DEFAULT_SCANNER_SETTINGS,
  llm: DEFAULT_LLM_SETTINGS,
};

const VALID_LOG_LEVELS: ReadonlySet<string> = new Set<LogLevel>([
  "debug",
  "info",
  "warn",
  "error",
]);

export function isValidLogLevel(value: unknown): value is LogLevel {
  return typeof value === "string" && VALID_LOG_LEVELS.has(value);
}

function normalizePatternList(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function clampInteger(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  const rounded = Math.round(value);
  return Math.min(max, Math.max(min, rounded));
}

export function normalizeScannerSettings(
  input: Partial<Record<keyof ScannerSettings, unknown>> | undefined
): ScannerSettings {
  if (input === undefined) {
    return DEFAULT_SCANNER_SETTINGS;
  }

  return {
    includePatterns: normalizePatternList(input.includePatterns),
    excludePatterns: normalizePatternList(input.excludePatterns),
    maxFileSizeKb: clampInteger(
      input.maxFileSizeKb,
      DEFAULT_SCANNER_SETTINGS.maxFileSizeKb,
      1,
      51200
    ),
    concurrency: clampInteger(
      input.concurrency,
      DEFAULT_SCANNER_SETTINGS.concurrency,
      1,
      32
    ),
    debounceMs: clampInteger(
      input.debounceMs,
      DEFAULT_SCANNER_SETTINGS.debounceMs,
      50,
      5000
    ),
  };
}

export function normalizeLlmSettings(
  input: Partial<Record<keyof LlmSettings, unknown>> | undefined
): LlmSettings {
  if (input === undefined) {
    return DEFAULT_LLM_SETTINGS;
  }

  const provider: LlmProviderKind =
    input.provider === "ollama" || input.provider === "mock"
      ? input.provider
      : DEFAULT_LLM_SETTINGS.provider;

  const rawEndpoint = typeof input.endpoint === "string" ? input.endpoint.trim() : "";
  const endpoint =
    rawEndpoint.startsWith("http://") || rawEndpoint.startsWith("https://")
      ? rawEndpoint.replace(/\/+$/, "")
      : DEFAULT_LLM_SETTINGS.endpoint;

  const model =
    typeof input.model === "string" && input.model.trim().length > 0
      ? input.model.trim()
      : DEFAULT_LLM_SETTINGS.model;

  const runtime: AgentRuntimeKind =
    input.runtime === "adk" || input.runtime === "direct"
      ? input.runtime
      : DEFAULT_LLM_SETTINGS.runtime;

  return {
    provider,
    endpoint,
    model,
    runtime,
    maxSteps: clampInteger(input.maxSteps, DEFAULT_LLM_SETTINGS.maxSteps, 1, 12),
    maxToolCalls: clampInteger(input.maxToolCalls, DEFAULT_LLM_SETTINGS.maxToolCalls, 1, 20),
    requestTimeoutMs: clampInteger(
      input.requestTimeoutMs,
      DEFAULT_LLM_SETTINGS.requestTimeoutMs,
      2_000,
      180_000
    ),
  };
}

export interface RawHiveSettingsInput {
  readonly logLevel?: unknown;
  readonly autoRefreshOnFocus?: unknown;
  readonly scanner?: Partial<Record<keyof ScannerSettings, unknown>> | undefined;
  readonly llm?: Partial<Record<keyof LlmSettings, unknown>> | undefined;
}

/**
 * Normalizes untrusted or partial configuration values into valid HiveSettings.
 */
export function normalizeSettings(input: RawHiveSettingsInput): HiveSettings {
  const logLevel = isValidLogLevel(input.logLevel) ? input.logLevel : DEFAULT_SETTINGS.logLevel;
  const autoRefreshOnFocus =
    typeof input.autoRefreshOnFocus === "boolean"
      ? input.autoRefreshOnFocus
      : DEFAULT_SETTINGS.autoRefreshOnFocus;

  return {
    logLevel,
    autoRefreshOnFocus,
    scanner: normalizeScannerSettings(input.scanner),
    llm: normalizeLlmSettings(input.llm),
  };
}
