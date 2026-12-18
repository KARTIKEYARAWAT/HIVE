import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { VoiceTtsEngine } from "../contracts/messages.js";
import type { Logger } from "../logging/logger.js";
import type { KokoroTtsEngine, ModelDownloadProgress } from "./moonshineEngine.js";

export interface SynthesizedSpeechResult {
  readonly wavBytes: Uint8Array;
  readonly engine: VoiceTtsEngine;
  readonly latencyMs: number;
}

export interface LocalTtsSynthesizerOptions {
  readonly logger: Logger;
  readonly kokoroEngine?: KokoroTtsEngine;
  readonly platform?: NodeJS.Platform;
  readonly synthesizeOsWav?: (
    text: string,
    rate: number,
    signal?: AbortSignal
  ) => Promise<Uint8Array>;
}

/**
 * Strips noisy Markdown syntax and fenced code blocks so spoken answers remain clear.
 */
export function sanitizeTextForSpeech(rawText: string): string {
  const withoutCodeBlocks = rawText.replace(/```[\s\S]*?```/g, " Code snippet omitted. ");
  const withoutInlineCode = withoutCodeBlocks.replace(/`([^`]+)`/g, "$1");
  const withoutLinks = withoutInlineCode.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
  const withoutMarkdown = withoutLinks.replace(/[#*_~>|]/g, " ");
  return withoutMarkdown.replace(/\s+/g, " ").trim();
}

/**
 * Splits spoken text into bounded sentence chunks for low first-audio latency.
 */
export function splitSpeechChunks(text: string, maxChunkChars = 220): readonly string[] {
  const cleaned = sanitizeTextForSpeech(text);
  if (cleaned === "") {
    return [];
  }
  const sentences = cleaned
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  const chunks: string[] = [];
  let buffer = "";
  for (const sentence of sentences) {
    if (buffer.length === 0 && sentence.length <= maxChunkChars) {
      buffer = sentence;
      continue;
    }
    if (buffer.length > 0 && buffer.length + 1 + sentence.length <= maxChunkChars) {
      buffer = `${buffer} ${sentence}`;
      continue;
    }
    if (buffer.length > 0) {
      chunks.push(buffer);
      buffer = "";
    }
    if (sentence.length <= maxChunkChars) {
      buffer = sentence;
    } else {
      for (let offset = 0; offset < sentence.length; offset += maxChunkChars) {
        chunks.push(sentence.slice(offset, offset + maxChunkChars).trim());
      }
    }
  }
  if (buffer.length > 0) {
    chunks.push(buffer);
  }
  return chunks;
}

/**
 * Local offline speech synthesizer supporting OS-native fast WAV synthesis and Moonshine Kokoro WASM.
 */
export class LocalTtsSynthesizer {
  private readonly logger: Logger;
  private readonly kokoroEngine: KokoroTtsEngine | undefined;
  private readonly platform: NodeJS.Platform;
  private readonly customOsSynthesizer:
    | ((text: string, rate: number, signal?: AbortSignal) => Promise<Uint8Array>)
    | undefined;

  constructor(options: LocalTtsSynthesizerOptions) {
    this.logger = options.logger.child("voice:tts");
    this.kokoroEngine = options.kokoroEngine;
    this.platform = options.platform ?? process.platform;
    this.customOsSynthesizer = options.synthesizeOsWav;
  }

  async synthesize(options: {
    readonly text: string;
    readonly engine: VoiceTtsEngine;
    readonly voiceId: string;
    readonly rate: number;
    readonly onProgress?: (progress: ModelDownloadProgress) => void;
    readonly signal?: AbortSignal;
  }): Promise<SynthesizedSpeechResult> {
    if (options.signal?.aborted) {
      throw new Error("Speech synthesis cancelled.");
    }
    if (options.engine === "off") {
      throw new Error("Speech output is disabled (hive.voice.ttsEngine = off).");
    }

    const spokenText = sanitizeTextForSpeech(options.text);
    if (spokenText === "") {
      throw new Error("No speakable text after formatting.");
    }

    const startedAt = performance.now();
    if (options.engine === "moonshine_kokoro") {
      if (this.kokoroEngine === undefined) {
        throw new Error("Moonshine Kokoro TTS engine is not configured.");
      }
      const { wavBytes } = await this.kokoroEngine.synthesizeWav(
        spokenText,
        options.voiceId,
        options.onProgress,
        options.signal
      );
      return {
        wavBytes,
        engine: "moonshine_kokoro",
        latencyMs: Math.round(performance.now() - startedAt),
      };
    }

    const wavBytes =
      this.customOsSynthesizer !== undefined
        ? await this.customOsSynthesizer(spokenText, options.rate, options.signal)
        : await this.synthesizeOsNativeWav(spokenText, options.rate, options.signal);

    const latencyMs = Math.round(performance.now() - startedAt);
    this.logger.debug("Synthesized local OS WAV", {
      platform: this.platform,
      bytes: wavBytes.byteLength,
      latencyMs,
    });
    return {
      wavBytes,
      engine: "os",
      latencyMs,
    };
  }

  private async synthesizeOsNativeWav(
    text: string,
    rate: number,
    signal?: AbortSignal
  ): Promise<Uint8Array> {
    switch (this.platform) {
      case "win32":
        return synthesizeWindowsSapiWav(text, rate, signal);
      case "darwin":
        return synthesizeMacSayWav(text, rate, signal);
      default:
        return synthesizeLinuxCliWav(text, rate, signal);
    }
  }
}

async function synthesizeWindowsSapiWav(
  text: string,
  rate: number,
  signal?: AbortSignal
): Promise<Uint8Array> {
  // Map multiplier [0.5 .. 2.0] to System.Speech SAPI rate [-6 .. 6].
  const sapiRate = Math.max(-6, Math.min(6, Math.round((rate - 1) * 6)));
  const encodedText = Buffer.from(text, "utf8").toString("base64");
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Speech",
    "$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer",
    `$synth.Rate = ${sapiRate}`,
    "$ms = New-Object System.IO.MemoryStream",
    "try {",
    "  $synth.SetOutputToWaveStream($ms)",
    `  $text = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${encodedText}'))`,
    "  $synth.Speak($text)",
    "  $bytes = $ms.ToArray()",
    "  [Console]::Write([System.Convert]::ToBase64String($bytes))",
    "} finally {",
    "  $ms.Dispose()",
    "  $synth.Dispose()",
    "}",
  ].join("\n");

  const stdout = await runCommandCaptureStdout(
    "powershell",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
    signal
  );
  const wavBytes = new Uint8Array(Buffer.from(stdout.trim(), "base64"));
  if (wavBytes.byteLength < 44) {
    throw new Error("Windows local speech synthesizer produced empty WAV output.");
  }
  return wavBytes;
}

async function synthesizeMacSayWav(
  text: string,
  rate: number,
  signal?: AbortSignal
): Promise<Uint8Array> {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "hive-tts-"));
  const outPath = path.join(tempDir, "speech.wav");
  const wpm = Math.max(100, Math.min(340, Math.round(185 * rate)));
  try {
    await runCommandCaptureStdout(
      "/usr/bin/say",
      ["-r", String(wpm), "--data-format=LEI16@22050", "-o", outPath, text],
      signal
    );
    return new Uint8Array(readFileSync(outPath));
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

async function synthesizeLinuxCliWav(
  text: string,
  rate: number,
  signal?: AbortSignal
): Promise<Uint8Array> {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), "hive-tts-"));
  const outPath = path.join(tempDir, "speech.wav");
  const wpm = Math.max(90, Math.min(320, Math.round(170 * rate)));

  const candidates: Array<{ readonly cmd: string; readonly args: string[] }> = [
    { cmd: "pico2wave", args: ["-w", outPath, text] },
    { cmd: "espeak-ng", args: ["-s", String(wpm), "-w", outPath, text] },
    { cmd: "espeak", args: ["-s", String(wpm), "-w", outPath, text] },
  ];

  let lastError: unknown;
  try {
    for (const candidate of candidates) {
      if (signal?.aborted) {
        throw new Error("Speech synthesis cancelled.");
      }
      try {
        await runCommandCaptureStdout(candidate.cmd, candidate.args, signal);
        return new Uint8Array(readFileSync(outPath));
      } catch (error) {
        lastError = error;
      }
    }
    throw new Error(
      `No local Linux speech binary (pico2wave/espeak-ng/espeak) found, or configure 'hive.voice.ttsEngine' = 'moonshine_kokoro'. (${
        lastError instanceof Error ? lastError.message : String(lastError)
      })`
    );
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function runCommandCaptureStdout(
  command: string,
  args: readonly string[],
  signal?: AbortSignal
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Speech synthesis cancelled."));
      return;
    }

    const child = spawn(command, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const cleanup = (): void => {
      signal?.removeEventListener("abort", onAbort);
    };

    const onAbort = (): void => {
      if (!settled) {
        settled = true;
        cleanup();
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
        reject(new Error("Speech synthesis cancelled."));
      }
    };

    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });

    child.once("error", (error) => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(error);
      }
    });

    child.once("close", (code) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (code === 0) {
        resolve(Buffer.concat(stdoutChunks).toString("utf8"));
      } else {
        const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
        reject(new Error(`TTS command '${command}' exited with code ${code ?? -1}: ${stderrText}`));
      }
    });
  });
}
