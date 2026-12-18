import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { VoiceSttModelArch } from "../contracts/messages.js";
import type { Logger } from "../logging/logger.js";
import { encodeWavMono16 } from "./audioProcessing.js";

/**
 * Progress event emitted while downloading Moonshine ONNX assets on demand.
 */
export interface ModelDownloadProgress {
  readonly fraction: number;
  readonly file: string;
  readonly loadedBytes: number;
  readonly totalBytes: number | undefined;
}

export interface SttTranscriptCallbacks {
  readonly onPartial: (text: string) => void;
  readonly onLine: (text: string) => void;
}

export interface StreamingSttSession {
  addAudio16k(samples: Float32Array): void;
  flushAndClose(): string;
  cancelAndClose(): void;
}

export interface VoiceSttEngine {
  isLoaded(arch: VoiceSttModelArch): boolean;
  ensureLoaded(
    arch: VoiceSttModelArch,
    onProgress?: (progress: ModelDownloadProgress) => void,
    signal?: AbortSignal
  ): Promise<void>;
  createStreamingSession(callbacks: SttTranscriptCallbacks): StreamingSttSession;
  transcribeBatch16k(samples: Float32Array): string;
  dispose(): void;
}

export interface KokoroTtsEngine {
  synthesizeWav(
    text: string,
    voiceId: string,
    onProgress?: (progress: ModelDownloadProgress) => void,
    signal?: AbortSignal
  ): Promise<{ readonly wavBytes: Uint8Array; readonly sampleRate: number }>;
  dispose(): void;
}

interface ManifestFileEntry {
  readonly name: string;
  readonly url?: string;
  readonly size?: number | null;
}

interface ManifestGroup {
  readonly base_url: string;
  readonly files: readonly ManifestFileEntry[];
}

interface MoonshineManifest {
  readonly groups?: readonly ManifestGroup[];
}

interface MoonshineStreamHandle {
  addListener(listener: {
    onLineTextChanged?: (event: { readonly line: { readonly text: string } }) => void;
    onLineCompleted?: (event: { readonly line: { readonly text: string } }) => void;
  }): void;
  start(): void;
  stop(): void;
  addAudio(audio: Float32Array, sampleRate: number): void;
  transcribe(flags?: number): { readonly lines: readonly { readonly text: string }[] };
  close(): void;
}

interface MoonshineTranscriberHandle {
  createStream(updateIntervalSec?: number): MoonshineStreamHandle;
  transcribe(
    audio: Float32Array,
    options?: { readonly sampleRate?: number }
  ): { readonly lines: readonly { readonly text: string }[] };
  close(): void;
}

interface MoonshineTtsHandle {
  language(code: string): MoonshineTtsHandle;
  voice(id: string): MoonshineTtsHandle;
  useModule(mod: unknown): MoonshineTtsHandle;
  assets(files: Map<string, Uint8Array>): MoonshineTtsHandle;
  load(): Promise<MoonshineTtsHandle>;
  synthesize(text: string): { readonly audio: Float32Array; readonly sampleRate: number };
  close(): void;
}

interface MoonshineRawModule {
  sttDependencies(language: string, arch: string, includeSpelling: boolean): string;
  ttsDependencies(language: string, voice: string, extra?: string): string;
}

interface MoonshineBindingsNamespace {
  readonly ModelArch: Record<string, number>;
  readonly TranscribeFlags: { readonly ForceUpdate: number };
  loadMoonshineModule(): Promise<MoonshineRawModule>;
  readonly Transcriber: {
    load(options: {
      module: MoonshineRawModule;
      modelArch: number;
      files: Map<string, Uint8Array>;
    }): Promise<MoonshineTranscriberHandle>;
  };
  readonly TextToSpeech: new () => MoonshineTtsHandle;
}

export interface MoonshineEngineOptions {
  readonly cacheDir: string;
  readonly extensionPath?: string;
  readonly logger: Logger;
  readonly fetchFn?: typeof fetch;
  readonly loadBindingsFn?: () => Promise<MoonshineBindingsNamespace>;
}

const MAX_MODEL_FILE_BYTES = 256 * 1024 * 1024;

function resolveMoonshineEntryPath(extensionPath?: string): string {
  const candidates: string[] = [];
  if (extensionPath !== undefined && extensionPath.trim() !== "") {
    candidates.push(path.join(extensionPath, "dist", "voice", "moonshine-wasm", "index.js"));
  }
  candidates.push(path.resolve("dist", "voice", "moonshine-wasm", "index.js"));
  candidates.push(
    path.resolve("node_modules", "@moonshine-ai", "moonshine-wasm", "dist", "index.js")
  );
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    "Moonshine WASM runtime files were not found. Run `npm run build` or reinstall dependencies."
  );
}

function mapSttArchToEnumValue(
  arch: VoiceSttModelArch,
  modelArchEnum: Record<string, number>
): number {
  switch (arch) {
    case "tiny":
      return modelArchEnum["Tiny"] ?? 0;
    case "tiny_streaming":
      return modelArchEnum["TinyStreaming"] ?? 2;
    case "small_streaming":
      return modelArchEnum["SmallStreaming"] ?? 4;
  }
}

function sanitizeRelativeAssetName(name: string): string {
  const normalized = name.replace(/\\/g, "/").replace(/^\/+/, "");
  if (
    normalized === "" ||
    normalized.includes("\0") ||
    normalized.split("/").some((segment) => segment === ".." || segment === ".")
  ) {
    throw new Error(`Unsafe model asset filename rejected: "${name}"`);
  }
  return normalized;
}

/**
 * Local Moonshine WASM STT + Kokoro TTS runtime with disk model caching.
 */
export class MoonshineEngine implements VoiceSttEngine, KokoroTtsEngine {
  private readonly cacheDir: string;
  private readonly extensionPath: string | undefined;
  private readonly logger: Logger;
  private readonly fetchFn: typeof fetch;
  private readonly loadBindingsFn: (() => Promise<MoonshineBindingsNamespace>) | undefined;

  private bindings: MoonshineBindingsNamespace | null = null;
  private rawModule: MoonshineRawModule | null = null;
  private activeTranscriber: MoonshineTranscriberHandle | null = null;
  private activeArch: VoiceSttModelArch | null = null;
  private activeTts: MoonshineTtsHandle | null = null;
  private activeTtsVoice: string | null = null;
  private sttLoadPromise: Promise<void> | null = null;
  private ttsLoadPromise: Promise<void> | null = null;

  constructor(options: MoonshineEngineOptions) {
    this.cacheDir = options.cacheDir;
    this.extensionPath = options.extensionPath;
    this.logger = options.logger.child("voice:moonshine");
    this.fetchFn = options.fetchFn ?? fetch;
    this.loadBindingsFn = options.loadBindingsFn;
  }

  isLoaded(arch: VoiceSttModelArch): boolean {
    return this.activeTranscriber !== null && this.activeArch === arch;
  }

  async ensureLoaded(
    arch: VoiceSttModelArch,
    onProgress?: (progress: ModelDownloadProgress) => void,
    signal?: AbortSignal
  ): Promise<void> {
    if (this.isLoaded(arch)) {
      return;
    }
    if (this.sttLoadPromise !== null) {
      await this.sttLoadPromise;
      if (this.isLoaded(arch)) {
        return;
      }
    }

    const loadTask = (async () => {
      throwIfAborted(signal);
      const { bindings, rawModule } = await this.ensureWasmModule(signal);
      const enumVal = mapSttArchToEnumValue(arch, bindings.ModelArch);
      const manifestJson = rawModule.sttDependencies("en", String(enumVal), false);
      const files = await this.downloadAndCacheManifest(
        manifestJson,
        `stt-${arch}-en`,
        onProgress,
        signal
      );
      throwIfAborted(signal);

      this.activeTranscriber?.close();
      this.activeTranscriber = null;
      this.activeArch = null;

      const transcriber = await bindings.Transcriber.load({
        module: rawModule,
        modelArch: enumVal,
        files,
      });
      if (signal?.aborted) {
        transcriber.close();
        throw new Error("Cancelled loading speech recognition model.");
      }
      this.activeTranscriber = transcriber;
      this.activeArch = arch;
      this.logger.info("Moonshine STT model loaded", { arch, fileCount: files.size });
    })();

    this.sttLoadPromise = loadTask;
    try {
      await loadTask;
    } finally {
      if (this.sttLoadPromise === loadTask) {
        this.sttLoadPromise = null;
      }
    }
  }

  createStreamingSession(callbacks: SttTranscriptCallbacks): StreamingSttSession {
    if (this.activeTranscriber === null) {
      throw new Error("Speech recognition model is not loaded yet.");
    }
    const stream = this.activeTranscriber.createStream(0.35);
    const completedLines: string[] = [];
    let closed = false;

    stream.addListener({
      onLineTextChanged: (event) => {
        if (!closed) {
          callbacks.onPartial(event.line.text.trim());
        }
      },
      onLineCompleted: (event) => {
        if (!closed) {
          const text = event.line.text.trim();
          if (text !== "") {
            completedLines.push(text);
            callbacks.onLine(text);
          }
        }
      },
    });
    stream.start();

    return {
      addAudio16k: (samples: Float32Array): void => {
        if (closed || samples.length === 0) {
          return;
        }
        stream.addAudio(samples, 16000);
        stream.transcribe();
      },
      flushAndClose: (): string => {
        if (closed) {
          return completedLines.join(" ").trim();
        }
        closed = true;
        try {
          stream.stop();
          const forceFlag = this.bindings?.TranscribeFlags.ForceUpdate ?? 1;
          const finalTranscript = stream.transcribe(forceFlag);
          const merged = finalTranscript.lines
            .map((line) => line.text.trim())
            .filter((text) => text.length > 0)
            .join(" ")
            .trim();
          return merged !== "" ? merged : completedLines.join(" ").trim();
        } finally {
          stream.close();
        }
      },
      cancelAndClose: (): void => {
        if (closed) {
          return;
        }
        closed = true;
        try {
          stream.stop();
        } finally {
          stream.close();
        }
      },
    };
  }

  transcribeBatch16k(samples: Float32Array): string {
    if (this.activeTranscriber === null) {
      throw new Error("Speech recognition model is not loaded yet.");
    }
    if (samples.length === 0) {
      return "";
    }
    const transcript = this.activeTranscriber.transcribe(samples, { sampleRate: 16000 });
    return transcript.lines
      .map((line) => line.text.trim())
      .filter((text) => text.length > 0)
      .join(" ")
      .trim();
  }

  async synthesizeWav(
    text: string,
    voiceId: string,
    onProgress?: (progress: ModelDownloadProgress) => void,
    signal?: AbortSignal
  ): Promise<{ readonly wavBytes: Uint8Array; readonly sampleRate: number }> {
    throwIfAborted(signal);
    const trimmed = text.trim();
    if (trimmed === "") {
      throw new Error("Cannot synthesize empty text.");
    }
    const safeVoice = voiceId.startsWith("kokoro_") ? voiceId : "kokoro_af_heart";
    await this.ensureTtsLoaded(safeVoice, onProgress, signal);
    throwIfAborted(signal);

    if (this.activeTts === null) {
      throw new Error("Moonshine Kokoro TTS model failed to initialize.");
    }
    const synthesized = this.activeTts.synthesize(trimmed);
    throwIfAborted(signal);
    const wavBytes = encodeWavMono16(synthesized.audio, synthesized.sampleRate);
    return {
      wavBytes,
      sampleRate: synthesized.sampleRate,
    };
  }

  dispose(): void {
    try {
      this.activeTranscriber?.close();
    } catch {
      // ignore teardown errors
    }
    try {
      this.activeTts?.close();
    } catch {
      // ignore teardown errors
    }
    this.activeTranscriber = null;
    this.activeArch = null;
    this.activeTts = null;
    this.activeTtsVoice = null;
  }

  private async ensureWasmModule(
    signal?: AbortSignal
  ): Promise<{ readonly bindings: MoonshineBindingsNamespace; readonly rawModule: MoonshineRawModule }> {
    throwIfAborted(signal);
    if (this.bindings !== null && this.rawModule !== null) {
      return { bindings: this.bindings, rawModule: this.rawModule };
    }
    let bindings: MoonshineBindingsNamespace;
    if (this.loadBindingsFn !== undefined) {
      bindings = await this.loadBindingsFn();
    } else {
      const entryPath = resolveMoonshineEntryPath(this.extensionPath);
      const dynamicImport = new Function("specifier", "return import(specifier);") as (
        specifier: string
      ) => Promise<MoonshineBindingsNamespace>;
      bindings = await dynamicImport(pathToFileURL(entryPath).href);
    }
    throwIfAborted(signal);
    const rawModule = await bindings.loadMoonshineModule();
    throwIfAborted(signal);
    this.bindings = bindings;
    this.rawModule = rawModule;
    return { bindings, rawModule };
  }

  private async ensureTtsLoaded(
    voiceId: string,
    onProgress?: (progress: ModelDownloadProgress) => void,
    signal?: AbortSignal
  ): Promise<void> {
    if (this.activeTts !== null && this.activeTtsVoice === voiceId) {
      return;
    }
    if (this.ttsLoadPromise !== null) {
      await this.ttsLoadPromise;
      if (this.activeTts !== null && this.activeTtsVoice === voiceId) {
        return;
      }
    }

    const loadTask = (async () => {
      throwIfAborted(signal);
      const { bindings, rawModule } = await this.ensureWasmModule(signal);
      const manifestJson = rawModule.ttsDependencies("en_us", voiceId, "");
      const assets = await this.downloadAndCacheManifest(
        manifestJson,
        "tts-kokoro",
        onProgress,
        signal
      );
      throwIfAborted(signal);

      this.activeTts?.close();
      this.activeTts = null;
      this.activeTtsVoice = null;

      const tts = await new bindings.TextToSpeech()
        .useModule(rawModule)
        .language("en_us")
        .voice(voiceId)
        .assets(assets)
        .load();
      if (signal?.aborted) {
        tts.close();
        throw new Error("Cancelled loading Kokoro voice synthesis model.");
      }
      this.activeTts = tts;
      this.activeTtsVoice = voiceId;
      this.logger.info("Moonshine Kokoro TTS model loaded", { voiceId, fileCount: assets.size });
    })();

    this.ttsLoadPromise = loadTask;
    try {
      await loadTask;
    } finally {
      if (this.ttsLoadPromise === loadTask) {
        this.ttsLoadPromise = null;
      }
    }
  }

  private async downloadAndCacheManifest(
    manifestJson: string,
    cacheSubdir: string,
    onProgress?: (progress: ModelDownloadProgress) => void,
    signal?: AbortSignal
  ): Promise<Map<string, Uint8Array>> {
    let parsed: MoonshineManifest;
    try {
      parsed = JSON.parse(manifestJson) as MoonshineManifest;
    } catch (error) {
      throw new Error(
        `Invalid Moonshine model manifest JSON: ${error instanceof Error ? error.message : String(error)}`
      );
    }

    const entries: Array<{ readonly name: string; readonly url: string; readonly size: number | null }> =
      [];
    for (const group of parsed.groups ?? []) {
      for (const file of group.files ?? []) {
        const safeName = sanitizeRelativeAssetName(file.name);
        const url =
          file.url ??
          `${group.base_url.replace(/\/+$/, "")}/${safeName.replace(/^\/+/, "")}`;
        entries.push({
          name: safeName,
          url,
          size: typeof file.size === "number" && file.size > 0 ? file.size : null,
        });
      }
    }

    if (entries.length === 0) {
      throw new Error("Moonshine model manifest returned zero files.");
    }

    const knownTotal = entries.every((e) => e.size !== null)
      ? entries.reduce((acc, e) => acc + (e.size ?? 0), 0)
      : undefined;

    const rootDir = path.join(this.cacheDir, cacheSubdir);
    mkdirSync(rootDir, { recursive: true });

    const out = new Map<string, Uint8Array>();
    let completedBytes = 0;

    for (let i = 0; i < entries.length; i++) {
      throwIfAborted(signal);
      const entry = entries[i]!;
      const localPath = path.join(rootDir, entry.name);
      mkdirSync(path.dirname(localPath), { recursive: true });

      if (existsSync(localPath)) {
        const cached = new Uint8Array(readFileSync(localPath));
        const sizeMatches = entry.size === null || cached.byteLength === entry.size;
        if (cached.byteLength > 0 && cached.byteLength <= MAX_MODEL_FILE_BYTES && sizeMatches) {
          out.set(entry.name, cached);
          completedBytes += cached.byteLength;
          onProgress?.({
            fraction:
              knownTotal !== undefined && knownTotal > 0
                ? Math.min(1, completedBytes / knownTotal)
                : (i + 1) / entries.length,
            file: entry.name,
            loadedBytes: completedBytes,
            totalBytes: knownTotal,
          });
          continue;
        }
      }

      const response = await this.fetchFn(entry.url, signal !== undefined ? { signal } : undefined);
      if (!response.ok) {
        throw new Error(
          `Failed to download local voice asset "${entry.name}" (${response.status} ${response.statusText}).`
        );
      }

      const arrayBuf = await response.arrayBuffer();
      const bytes = new Uint8Array(arrayBuf);
      if (bytes.byteLength === 0 || bytes.byteLength > MAX_MODEL_FILE_BYTES) {
        throw new Error(`Downloaded voice asset "${entry.name}" had invalid byte length ${bytes.byteLength}.`);
      }
      if (entry.size !== null && bytes.byteLength !== entry.size) {
        throw new Error(
          `Downloaded voice asset "${entry.name}" size mismatch: expected ${entry.size} bytes, got ${bytes.byteLength}.`
        );
      }

      writeFileSync(localPath, bytes);
      out.set(entry.name, bytes);
      completedBytes += bytes.byteLength;
      onProgress?.({
        fraction:
          knownTotal !== undefined && knownTotal > 0
            ? Math.min(1, completedBytes / knownTotal)
            : (i + 1) / entries.length,
        file: entry.name,
        loadedBytes: completedBytes,
        totalBytes: knownTotal,
      });
    }

    return out;
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new Error("Operation cancelled.");
  }
}
