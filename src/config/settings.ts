import type {
  AgentRuntimeKind,
  HiveSettings,
  HumourLevel,
  LlmProviderKind,
  LlmSettings,
  LogLevel,
  MemorySettings,
  PersonalityConfig,
  PersonalityMode,
  ScannerSettings,
  VoiceCaptureBackend,
  VoiceSettings,
  VoiceSttModelArch,
  VoiceTtsEngine,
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
  allowRemoteEndpoint: false,
  model: "qwen2.5-coder:3b",
  runtime: "adk",
  maxSteps: 6,
  maxToolCalls: 8,
  requestTimeoutMs: 45_000,
};

export const DEFAULT_PERSONALITY_CONFIG: PersonalityConfig = {
  mode: "senior_developer",
  humourLevel: "low",
};

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  enabled: true,
  sttModel: "tiny_streaming",
  ttsEngine: "os",
  ttsVoice: "kokoro_af_heart",
  ttsRate: 1.0,
  captureBackend: "auto",
  vadEnabled: true,
  vadSensitivity: 0.45,
  vadSilenceMs: 1200,
  confirmBeforeSend: true,
  autoSpeakResponses: true,
  echoCancellation: true,
  bargeInDuringSpeech: true,
  inputDeviceId: "default",
  outputDeviceId: "default",
  maxRecordingMs: 30_000,
};

export const DEFAULT_MEMORY_SETTINGS: MemorySettings = {
  enabled: true,
  maxInvestigations: 50,
  retentionDays: 90,
  allowExternalResearch: false,
};

export const DEFAULT_SETTINGS: HiveSettings = {
  logLevel: "info",
  autoRefreshOnFocus: true,
  scanner: DEFAULT_SCANNER_SETTINGS,
  llm: DEFAULT_LLM_SETTINGS,
  personality: DEFAULT_PERSONALITY_CONFIG,
  voice: DEFAULT_VOICE_SETTINGS,
  memory: DEFAULT_MEMORY_SETTINGS,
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

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  "127.0.0.1",
  "localhost",
  "::1",
  "[::1]",
]);

/**
 * Validates that an HTTP(S) URL points strictly to a loopback host (and contains no embedded credentials).
 */
export function isLoopbackHttpEndpoint(rawEndpoint: string): boolean {
  try {
    const parsed = new URL(rawEndpoint);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    if (parsed.username !== "" || parsed.password !== "") {
      return false;
    }
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function normalizeLlmEndpoint(rawEndpointInput: unknown, allowRemoteEndpoint: boolean): string {
  if (typeof rawEndpointInput !== "string") {
    return DEFAULT_LLM_SETTINGS.endpoint;
  }
  const trimmed = rawEndpointInput.trim();
  if (trimmed === "") {
    return DEFAULT_LLM_SETTINGS.endpoint;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return DEFAULT_LLM_SETTINGS.endpoint;
    }
    if (parsed.username !== "" || parsed.password !== "") {
      return DEFAULT_LLM_SETTINGS.endpoint;
    }
    if (!allowRemoteEndpoint && !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
      return DEFAULT_LLM_SETTINGS.endpoint;
    }
    return trimmed.replace(/\/+$/, "");
  } catch {
    return DEFAULT_LLM_SETTINGS.endpoint;
  }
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

  const allowRemoteEndpoint = input.allowRemoteEndpoint === true;
  const endpoint = normalizeLlmEndpoint(input.endpoint, allowRemoteEndpoint);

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
    allowRemoteEndpoint,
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

const VALID_PERSONALITY_MODES: ReadonlySet<string> = new Set<PersonalityMode>([
  "best_friend",
  "roast",
  "professional",
  "senior_developer",
  "teaching",
]);

const VALID_HUMOUR_LEVELS: ReadonlySet<string> = new Set<HumourLevel>([
  "off",
  "low",
  "medium",
  "high",
]);

export function normalizePersonalityConfig(
  input: Partial<Record<keyof PersonalityConfig, unknown>> | undefined
): PersonalityConfig {
  if (input === undefined) {
    return DEFAULT_PERSONALITY_CONFIG;
  }
  const mode: PersonalityMode =
    typeof input.mode === "string" && VALID_PERSONALITY_MODES.has(input.mode)
      ? (input.mode as PersonalityMode)
      : DEFAULT_PERSONALITY_CONFIG.mode;
  const humourLevel: HumourLevel =
    typeof input.humourLevel === "string" && VALID_HUMOUR_LEVELS.has(input.humourLevel)
      ? (input.humourLevel as HumourLevel)
      : DEFAULT_PERSONALITY_CONFIG.humourLevel;
  return { mode, humourLevel };
}

const VALID_VOICE_STT_MODELS: ReadonlySet<string> = new Set<VoiceSttModelArch>([
  "tiny",
  "tiny_streaming",
  "small_streaming",
]);

const VALID_VOICE_TTS_ENGINES: ReadonlySet<string> = new Set<VoiceTtsEngine>([
  "os",
  "moonshine_kokoro",
  "off",
]);

const VALID_VOICE_CAPTURE_BACKENDS: ReadonlySet<string> = new Set<VoiceCaptureBackend>([
  "auto",
  "webview",
  "host",
]);

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.round(value * 100) / 100));
}

export function normalizeVoiceSettings(
  input: Partial<Record<keyof VoiceSettings, unknown>> | undefined
): VoiceSettings {
  if (input === undefined) {
    return DEFAULT_VOICE_SETTINGS;
  }
  const sttModel: VoiceSttModelArch =
    typeof input.sttModel === "string" && VALID_VOICE_STT_MODELS.has(input.sttModel)
      ? (input.sttModel as VoiceSttModelArch)
      : DEFAULT_VOICE_SETTINGS.sttModel;
  const ttsEngine: VoiceTtsEngine =
    typeof input.ttsEngine === "string" && VALID_VOICE_TTS_ENGINES.has(input.ttsEngine)
      ? (input.ttsEngine as VoiceTtsEngine)
      : DEFAULT_VOICE_SETTINGS.ttsEngine;
  const captureBackend: VoiceCaptureBackend =
    typeof input.captureBackend === "string" && VALID_VOICE_CAPTURE_BACKENDS.has(input.captureBackend)
      ? (input.captureBackend as VoiceCaptureBackend)
      : DEFAULT_VOICE_SETTINGS.captureBackend;

  return {
    enabled: typeof input.enabled === "boolean" ? input.enabled : DEFAULT_VOICE_SETTINGS.enabled,
    sttModel,
    ttsEngine,
    ttsVoice:
      typeof input.ttsVoice === "string" && input.ttsVoice.trim().length > 0
        ? input.ttsVoice.trim().slice(0, 128)
        : DEFAULT_VOICE_SETTINGS.ttsVoice,
    ttsRate: clampNumber(input.ttsRate, DEFAULT_VOICE_SETTINGS.ttsRate, 0.5, 2.0),
    captureBackend,
    vadEnabled:
      typeof input.vadEnabled === "boolean" ? input.vadEnabled : DEFAULT_VOICE_SETTINGS.vadEnabled,
    vadSensitivity: clampNumber(
      input.vadSensitivity,
      DEFAULT_VOICE_SETTINGS.vadSensitivity,
      0.05,
      1.0
    ),
    vadSilenceMs: clampInteger(
      input.vadSilenceMs,
      DEFAULT_VOICE_SETTINGS.vadSilenceMs,
      300,
      5000
    ),
    confirmBeforeSend:
      typeof input.confirmBeforeSend === "boolean"
        ? input.confirmBeforeSend
        : DEFAULT_VOICE_SETTINGS.confirmBeforeSend,
    autoSpeakResponses:
      typeof input.autoSpeakResponses === "boolean"
        ? input.autoSpeakResponses
        : DEFAULT_VOICE_SETTINGS.autoSpeakResponses,
    echoCancellation:
      typeof input.echoCancellation === "boolean"
        ? input.echoCancellation
        : (DEFAULT_VOICE_SETTINGS.echoCancellation ?? true),
    bargeInDuringSpeech:
      typeof input.bargeInDuringSpeech === "boolean"
        ? input.bargeInDuringSpeech
        : (DEFAULT_VOICE_SETTINGS.bargeInDuringSpeech ?? true),
    inputDeviceId:
      typeof input.inputDeviceId === "string" && input.inputDeviceId.trim().length > 0
        ? input.inputDeviceId.trim().slice(0, 256)
        : DEFAULT_VOICE_SETTINGS.inputDeviceId,
    outputDeviceId:
      typeof input.outputDeviceId === "string" && input.outputDeviceId.trim().length > 0
        ? input.outputDeviceId.trim().slice(0, 256)
        : DEFAULT_VOICE_SETTINGS.outputDeviceId,
    maxRecordingMs: clampInteger(
      input.maxRecordingMs,
      DEFAULT_VOICE_SETTINGS.maxRecordingMs,
      5000,
      120_000
    ),
  };
}

function normalizeMemorySettings(
  raw: Partial<Record<keyof MemorySettings, unknown>> | undefined
): MemorySettings {
  const input = raw ?? {};
  return {
    enabled:
      typeof input.enabled === "boolean" ? input.enabled : DEFAULT_MEMORY_SETTINGS.enabled,
    maxInvestigations: clampInteger(
      input.maxInvestigations,
      DEFAULT_MEMORY_SETTINGS.maxInvestigations,
      5,
      500
    ),
    retentionDays: clampInteger(
      input.retentionDays,
      DEFAULT_MEMORY_SETTINGS.retentionDays,
      1,
      3650
    ),
    allowExternalResearch:
      typeof input.allowExternalResearch === "boolean"
        ? input.allowExternalResearch
        : DEFAULT_MEMORY_SETTINGS.allowExternalResearch,
  };
}

export interface RawHiveSettingsInput {
  readonly logLevel?: unknown;
  readonly autoRefreshOnFocus?: unknown;
  readonly scanner?: Partial<Record<keyof ScannerSettings, unknown>> | undefined;
  readonly llm?: Partial<Record<keyof LlmSettings, unknown>> | undefined;
  readonly personality?: Partial<Record<keyof PersonalityConfig, unknown>> | undefined;
  readonly voice?: Partial<Record<keyof VoiceSettings, unknown>> | undefined;
  readonly memory?: Partial<Record<keyof MemorySettings, unknown>> | undefined;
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
    personality: normalizePersonalityConfig(input.personality),
    voice: normalizeVoiceSettings(input.voice),
    memory: normalizeMemorySettings(input.memory),
  };
}
