/**
 * Pure TypeScript digital audio helpers, PCM encoders, rolling pre-speech
 * buffers, and Voice Activity Detection (VAD). Zero VS Code or DOM imports.
 */

export interface VadFrameResult {
  readonly rms: number;
  readonly normalizedLevel: number;
  readonly isSpeech: boolean;
  readonly speechStarted: boolean;
  readonly speechEnded: boolean;
  readonly silenceDurationMs: number;
}

export interface VadConfig {
  readonly sensitivity: number;
  readonly silenceMs: number;
  readonly minSpeechMs?: number;
}

/**
 * Computes root-mean-square amplitude in [0, 1] for mono Float32 PCM.
 */
export function computeRms(samples: Float32Array): number {
  if (samples.length === 0) {
    return 0;
  }
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i] ?? 0;
    sumSq += s * s;
  }
  return Math.min(1, Math.sqrt(sumSq / samples.length));
}

/**
 * Converts mono 16-bit signed little-endian PCM bytes into normalized [-1, 1] Float32 samples.
 */
export function int16PcmToFloat32(pcmBytes: Uint8Array): Float32Array {
  const sampleCount = Math.floor(pcmBytes.byteLength / 2);
  const out = new Float32Array(sampleCount);
  const view = new DataView(pcmBytes.buffer, pcmBytes.byteOffset, sampleCount * 2);
  for (let i = 0; i < sampleCount; i++) {
    out[i] = view.getInt16(i * 2, true) / 32768;
  }
  return out;
}

/**
 * Converts Float32 PCM in [-1, 1] to 16-bit signed little-endian PCM bytes.
 */
export function float32ToInt16Pcm(samples: Float32Array): Uint8Array {
  const out = new Uint8Array(samples.length * 2);
  const view = new DataView(out.buffer);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    const intVal = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    view.setInt16(i * 2, intVal, true);
  }
  return out;
}

/**
 * Linearly resamples mono Float32 PCM to `targetRate` (e.g. 16000 Hz for Moonshine STT).
 */
export function resamplePcmMono(
  samples: Float32Array,
  fromRate: number,
  targetRate: number
): Float32Array {
  if (samples.length === 0 || fromRate <= 0 || targetRate <= 0 || fromRate === targetRate) {
    return samples;
  }
  const ratio = fromRate / targetRate;
  const targetLen = Math.max(1, Math.floor(samples.length / ratio));
  const out = new Float32Array(targetLen);
  for (let i = 0; i < targetLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const s0 = samples[idx] ?? 0;
    const s1 = samples[idx + 1] ?? s0;
    out[i] = s0 + (s1 - s0) * frac;
  }
  return out;
}

/**
 * Encodes mono Float32 PCM into a standard RIFF/WAVE 16-bit PCM byte buffer.
 */
export function encodeWavMono16(samples: Float32Array, sampleRate: number): Uint8Array {
  const safeRate = Math.max(8000, Math.min(96000, Math.round(sampleRate)));
  const dataBytes = float32ToInt16Pcm(samples);
  const buffer = new ArrayBuffer(44 + dataBytes.byteLength);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i++) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  };

  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes.byteLength, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true); // PCM fmt chunk size
  view.setUint16(20, 1, true); // PCM uncompressed
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, safeRate, true);
  view.setUint32(28, safeRate * 2, true); // ByteRate = sampleRate * 1 * 2
  view.setUint16(32, 2, true); // BlockAlign
  view.setUint16(34, 16, true); // BitsPerSample
  writeAscii(36, "data");
  view.setUint32(40, dataBytes.byteLength, true);

  new Uint8Array(buffer, 44).set(dataBytes);
  return new Uint8Array(buffer);
}

/**
 * Generates a short, gentle two-tone chime WAV locally for speaker tests.
 */
export function generateTestToneWav(durationMs = 360, sampleRate = 22050): Uint8Array {
  const safeDuration = Math.max(100, Math.min(2000, Math.round(durationMs)));
  const safeRate = Math.max(8000, Math.min(48000, Math.round(sampleRate)));
  const totalSamples = Math.floor((safeRate * safeDuration) / 1000);
  const samples = new Float32Array(totalSamples);
  const half = Math.floor(totalSamples / 2);
  const fadeSamples = Math.max(1, Math.floor(safeRate * 0.02));

  for (let i = 0; i < totalSamples; i++) {
    const freq = i < half ? 440 : 659.25;
    let env = 0.25;
    if (i < fadeSamples) {
      env *= i / fadeSamples;
    } else if (totalSamples - i < fadeSamples) {
      env *= (totalSamples - i) / fadeSamples;
    }
    samples[i] = env * Math.sin((2 * Math.PI * freq * i) / safeRate);
  }

  return encodeWavMono16(samples, safeRate);
}

/**
 * Fixed-capacity circular ring buffer for preserving pre-speech PCM frames.
 */
export class PcmRollingBuffer {
  private readonly storage: Float32Array;
  private writeIndex = 0;
  private count = 0;

  constructor(maxSamples: number) {
    this.storage = new Float32Array(Math.max(1, maxSamples));
  }

  get capacity(): number {
    return this.storage.length;
  }

  get length(): number {
    return this.count;
  }

  push(chunk: Float32Array): void {
    const cap = this.storage.length;
    if (chunk.length >= cap) {
      const tail = chunk.subarray(chunk.length - cap);
      this.storage.set(tail, 0);
      this.writeIndex = 0;
      this.count = cap;
      return;
    }

    const firstPart = Math.min(chunk.length, cap - this.writeIndex);
    this.storage.set(chunk.subarray(0, firstPart), this.writeIndex);
    const remaining = chunk.length - firstPart;
    if (remaining > 0) {
      this.storage.set(chunk.subarray(firstPart), 0);
    }
    this.writeIndex = (this.writeIndex + chunk.length) % cap;
    this.count = Math.min(cap, this.count + chunk.length);
  }

  drain(): Float32Array {
    if (this.count === 0) {
      return new Float32Array(0);
    }
    const cap = this.storage.length;
    const out = new Float32Array(this.count);
    const start = (this.writeIndex - this.count + cap) % cap;
    const firstPart = Math.min(this.count, cap - start);
    out.set(this.storage.subarray(start, start + firstPart), 0);
    const remaining = this.count - firstPart;
    if (remaining > 0) {
      out.set(this.storage.subarray(0, remaining), firstPart);
    }
    this.clear();
    return out;
  }

  clear(): void {
    this.writeIndex = 0;
    this.count = 0;
    this.storage.fill(0);
  }
}

/**
 * Deterministic RMS energy VAD with adaptive noise-floor tracking and silence hangover.
 */
export class VoiceActivityDetector {
  private noiseFloor = 0.008;
  private activeSpeechMs = 0;
  private silenceDurationMs = 0;
  private speaking = false;
  private hasTriggeredSpeech = false;
  private sensitivity: number;
  private silenceMs: number;
  private readonly minSpeechMs: number;

  constructor(config: VadConfig) {
    this.sensitivity = clamp01(config.sensitivity, 0.45);
    this.silenceMs = Math.max(300, Math.round(config.silenceMs));
    this.minSpeechMs = Math.max(80, Math.round(config.minSpeechMs ?? 180));
  }

  updateConfig(config: VadConfig): void {
    this.sensitivity = clamp01(config.sensitivity, 0.45);
    this.silenceMs = Math.max(300, Math.round(config.silenceMs));
  }

  reset(): void {
    this.noiseFloor = 0.008;
    this.activeSpeechMs = 0;
    this.silenceDurationMs = 0;
    this.speaking = false;
    this.hasTriggeredSpeech = false;
  }

  analyzeFrame(samples: Float32Array, frameDurationMs: number): VadFrameResult {
    const rms = computeRms(samples);
    const duration = Math.max(1, frameDurationMs);
    // Higher sensitivity lowers the required RMS multiplier above the background noise floor.
    const thresholdMultiplier = 4.2 - this.sensitivity * 2.8; // range ~[1.4 .. 4.06]
    const minThreshold = 0.01 + (1 - this.sensitivity) * 0.025;
    const threshold = Math.max(minThreshold, this.noiseFloor * thresholdMultiplier);

    const isSpeech = rms >= threshold;
    if (!isSpeech) {
      // Exponential moving average update for ambient noise floor while not speaking cleanly.
      this.noiseFloor = Math.max(0.003, Math.min(0.08, this.noiseFloor * 0.92 + rms * 0.08));
    }

    let speechStarted = false;
    let speechEnded = false;

    if (isSpeech) {
      this.silenceDurationMs = 0;
      this.activeSpeechMs += duration;
      if (!this.speaking && this.activeSpeechMs >= this.minSpeechMs) {
        this.speaking = true;
        this.hasTriggeredSpeech = true;
        speechStarted = true;
      }
    } else if (this.speaking) {
      this.silenceDurationMs += duration;
      if (this.silenceDurationMs >= this.silenceMs) {
        this.speaking = false;
        this.activeSpeechMs = 0;
        speechEnded = this.hasTriggeredSpeech;
      }
    } else {
      this.activeSpeechMs = Math.max(0, this.activeSpeechMs - duration * 0.5);
    }

    return {
      rms,
      normalizedLevel: Math.min(1, rms * 6),
      isSpeech,
      speechStarted,
      speechEnded,
      silenceDurationMs: this.silenceDurationMs,
    };
  }
}

function clamp01(value: number, fallback: number): number {
  if (!Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(1, Math.max(0.05, value));
}

/**
 * Lightweight pure-TypeScript DSP conditioner providing DC/hum high-pass filtering,
 * stationary noise-floor suppression, and bounded RMS automatic gain control (AGC)
 * for raw OS host microphone capture streams (e.g. WinMM/ALSA).
 */
export class AudioInputConditioner {
  private prevX = 0;
  private prevY = 0;
  private noiseFloor = 0.005;
  private currentGain = 1.0;

  reset(): void {
    this.prevX = 0;
    this.prevY = 0;
    this.noiseFloor = 0.005;
    this.currentGain = 1.0;
  }

  process(samples: Float32Array): Float32Array {
    if (samples.length === 0) {
      return samples;
    }
    const filtered = new Float32Array(samples.length);
    let prevX = this.prevX;
    let prevY = this.prevY;
    for (let i = 0; i < samples.length; i++) {
      const x = samples[i] ?? 0;
      const y = x - prevX + 0.969 * prevY;
      prevX = x;
      prevY = y;
      filtered[i] = y;
    }
    this.prevX = prevX;
    this.prevY = prevY;

    const frameRms = computeRms(filtered);
    if (frameRms < this.noiseFloor * 1.8 || frameRms < 0.015) {
      this.noiseFloor = Math.max(0.002, Math.min(0.025, this.noiseFloor * 0.9 + frameRms * 0.1));
    }

    // Softly attenuate stationary low-level hiss below 1.25x noise floor without hard-chopping words.
    const suppressionScale = frameRms < this.noiseFloor * 1.25 ? 0.35 : 1.0;

    // Gentle AGC toward 0.14 RMS target, capped at [1.0x .. 3.0x] to avoid amplifying silence noise.
    const desiredGain =
      frameRms > Math.max(0.018, this.noiseFloor * 2.2)
        ? Math.min(3.0, Math.max(1.0, 0.14 / Math.max(0.02, frameRms)))
        : 1.0;
    this.currentGain = this.currentGain * 0.8 + desiredGain * 0.2;

    const totalScale = suppressionScale * this.currentGain;
    for (let i = 0; i < filtered.length; i++) {
      const scaled = (filtered[i] ?? 0) * totalScale;
      filtered[i] = Math.abs(scaled) > 0.92 ? Math.tanh(scaled) : scaled;
    }
    return filtered;
  }
}

/**
 * Detects sustained presenter speech above calibrated noise floor and loudspeaker
 * bleed thresholds using 20ms sub-frame continuity so transient clicks, steady
 * background noise, and loudspeaker bleed do not falsely interrupt HIVE.
 */
export class BargeInDetector {
  private sustainedSpeechMs = 0;
  private noiseFloor = 0.006;
  private readonly minSustainedMs: number;
  private readonly baseThreshold: number;
  private readonly sampleRate: number;

  constructor(options?: {
    readonly minSustainedMs?: number;
    readonly baseThreshold?: number;
    readonly sampleRate?: number;
  }) {
    this.minSustainedMs = Math.max(120, Math.round(options?.minSustainedMs ?? 240));
    this.baseThreshold = Math.max(0.02, options?.baseThreshold ?? 0.032);
    this.sampleRate = Math.max(8000, Math.round(options?.sampleRate ?? 16000));
  }

  reset(): void {
    this.sustainedSpeechMs = 0;
    this.noiseFloor = 0.006;
  }

  getNoiseFloor(): number {
    return this.noiseFloor;
  }

  analyzeFrame(
    samples: Float32Array,
    frameDurationMs: number,
    speakerPlaybackRmsHint = 0.0
  ): { readonly shouldInterrupt: boolean; readonly rms: number; readonly threshold: number } {
    const rms = computeRms(samples);
    const duration = Math.max(1, frameDurationMs);
    const safePlaybackHint = Number.isFinite(speakerPlaybackRmsHint)
      ? Math.max(0, speakerPlaybackRmsHint)
      : 0;

    const adaptiveThreshold = Math.max(
      this.baseThreshold,
      this.noiseFloor * 2.1,
      safePlaybackHint * 1.45
    );

    // Check 20ms sub-frame continuity so transient keyboard clicks / pops cannot simulate speech.
    const subFrameSamples = Math.max(80, Math.round(this.sampleRate * 0.02));
    const subCount = Math.max(1, Math.floor(samples.length / subFrameSamples));
    let activeSubFrames = 0;
    if (samples.length < subFrameSamples) {
      if (rms >= adaptiveThreshold) {
        activeSubFrames = 1;
      }
    } else {
      for (let i = 0; i < subCount; i++) {
        const start = i * subFrameSamples;
        const end = i === subCount - 1 ? samples.length : start + subFrameSamples;
        const subRms = computeRms(samples.subarray(start, end));
        if (subRms >= adaptiveThreshold) {
          activeSubFrames += 1;
        }
      }
    }

    const activeRatio = activeSubFrames / subCount;
    const isSpeechFrame = rms >= adaptiveThreshold && activeRatio >= 0.6;

    if (!isSpeechFrame) {
      // Only raise ambient noise floor during genuinely non-speech idle/pause periods
      // (`safePlaybackHint <= 0.015`) with calm frame variance, never learning speaker bleed
      // or transient clicks into the ambient noise floor.
      if (rms < this.noiseFloor) {
        this.noiseFloor = Math.max(0.003, Math.min(0.075, this.noiseFloor * 0.85 + rms * 0.15));
      } else if (safePlaybackHint <= 0.015 && rms < adaptiveThreshold && rms < 0.08) {
        this.noiseFloor = Math.max(0.003, Math.min(0.075, this.noiseFloor * 0.85 + rms * 0.15));
      }
      this.sustainedSpeechMs = Math.max(0, this.sustainedSpeechMs - duration);
    } else {
      this.sustainedSpeechMs += duration;
    }

    return {
      shouldInterrupt: this.sustainedSpeechMs >= this.minSustainedMs,
      rms,
      threshold: adaptiveThreshold,
    };
  }
}

function tokenizeNormalizedWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .map((w) => w.trim())
    .filter((w) => w.length > 0);
}

function computeTokenLcsLength(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 || b.length === 0) {
    return 0;
  }
  const prev = new Array<number>(b.length + 1).fill(0);
  const curr = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      if (a[i - 1] === b[j - 1]) {
        curr[j] = (prev[j - 1] ?? 0) + 1;
      } else {
        curr[j] = Math.max(prev[j] ?? 0, curr[j - 1] ?? 0);
      }
    }
    for (let j = 0; j <= b.length; j++) {
      prev[j] = curr[j] ?? 0;
      curr[j] = 0;
    }
  }
  return prev[b.length] ?? 0;
}

/**
 * Returns true when an STT transcript strongly matches a spoken HIVE response emitted
 * within the active echo guard window using ordered subsequence + multiset checks,
 * avoiding false positives on short common phrases, reordered user queries, or repeated words.
 */
export function isLikelySelfEchoTranscript(
  transcript: string,
  recentUtterances: readonly { readonly text: string; readonly recordedAtMs: number }[],
  nowMs = Date.now(),
  maxAgeMs = 20_000
): boolean {
  const transcriptTokens = tokenizeNormalizedWords(transcript);
  if (transcriptTokens.length === 0) {
    return false;
  }
  const transcriptJoined = transcriptTokens.join(" ");

  for (const utt of recentUtterances) {
    const ageMs = nowMs - utt.recordedAtMs;
    if (ageMs < 0 || ageMs > maxAgeMs) {
      continue;
    }
    const uttTokens = tokenizeNormalizedWords(utt.text);
    if (uttTokens.length === 0) {
      continue;
    }
    const uttJoined = uttTokens.join(" ");
    if (transcriptJoined === uttJoined) {
      return true;
    }

    // Require at least 4 words to classify a partial snippet of a longer HIVE answer as echo
    // so short 2-3 word user commands ("the database", "explain this") are not dropped.
    if (transcriptTokens.length < 4) {
      continue;
    }

    if (uttJoined.includes(transcriptJoined)) {
      return true;
    }

    // Ordered sequence overlap prevents shuffled user queries or repeated 1-word stutters
    // from falsely exceeding bag-of-words containment.
    const lcsLen = computeTokenLcsLength(transcriptTokens, uttTokens);
    const orderedContainment = lcsLen / transcriptTokens.length;
    if (orderedContainment >= 0.78) {
      return true;
    }
  }
  return false;
}

/**
 * Estimates WAV playback RMS at a given elapsed offset over a short window (default 120 ms)
 * so barge-in detection can adapt to live TTS playback energy.
 */
export function computeWavRmsAtElapsedMs(
  wavBytes: Uint8Array,
  elapsedMs: number,
  windowMs = 120
): number {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0 || !Number.isFinite(windowMs) || windowMs <= 0) {
    return 0;
  }
  const parsed = parseRiffWavPcm(wavBytes);
  if (
    parsed === null ||
    parsed.byteRate <= 0 ||
    parsed.bitsPerSample !== 16 ||
    (parsed.channels !== 1 && parsed.channels !== 2)
  ) {
    return 0;
  }
  const startRaw = Math.floor((parsed.byteRate * elapsedMs) / 1000);
  const startAligned = startRaw - (startRaw % parsed.blockAlign);
  if (!Number.isFinite(startAligned) || startAligned < 0 || startAligned >= parsed.dataSize) {
    return 0;
  }
  const windowBytesRaw = Math.max(parsed.blockAlign, Math.floor((parsed.byteRate * windowMs) / 1000));
  const windowAligned = windowBytesRaw - (windowBytesRaw % parsed.blockAlign);
  const endOffset = Math.min(parsed.dataSize, startAligned + windowAligned);
  const sliceLen = endOffset - startAligned;
  if (sliceLen < parsed.blockAlign) {
    return 0;
  }
  const floats = int16PcmToFloat32(
    wavBytes.subarray(parsed.dataOffset + startAligned, parsed.dataOffset + endOffset)
  );
  return computeRms(floats);
}

/**
 * Estimates WAV playback duration in milliseconds from a RIFF/WAVE PCM header.
 */
export function estimateWavDurationMs(wavBytes: Uint8Array): number {
  const parsed = parseRiffWavPcm(wavBytes);
  if (parsed === null || parsed.byteRate <= 0) {
    return 0;
  }
  return Math.max(0, Math.round((parsed.dataSize / parsed.byteRate) * 1000));
}

/**
 * Slices a RIFF/WAVE PCM byte buffer from an elapsed millisecond offset for seamless
 * mid-speech host output device switching without re-synthesizing speech.
 */
export function sliceWavFromElapsedMs(wavBytes: Uint8Array, elapsedMs: number): Uint8Array | null {
  if (!Number.isFinite(elapsedMs) || elapsedMs < 0) {
    return null;
  }
  const parsed = parseRiffWavPcm(wavBytes);
  if (parsed === null) {
    return null;
  }
  const rawByteOffset = Math.floor((parsed.byteRate * elapsedMs) / 1000);
  const alignedOffset = rawByteOffset - (rawByteOffset % parsed.blockAlign);
  if (!Number.isFinite(alignedOffset) || alignedOffset < 0 || alignedOffset >= parsed.dataSize) {
    return null;
  }
  const remainingSize = parsed.dataSize - alignedOffset;
  if (remainingSize < parsed.blockAlign) {
    return null;
  }
  const out = new Uint8Array(44 + remainingSize);
  const view = new DataView(out.buffer);
  const writeAscii = (offset: number, text: string): void => {
    for (let i = 0; i < text.length; i++) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + remainingSize, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, parsed.channels, true);
  view.setUint32(24, parsed.sampleRate, true);
  view.setUint32(28, parsed.byteRate, true);
  view.setUint16(32, parsed.blockAlign, true);
  view.setUint16(34, parsed.bitsPerSample, true);
  writeAscii(36, "data");
  view.setUint32(40, remainingSize, true);
  out.set(wavBytes.subarray(parsed.dataOffset + alignedOffset, parsed.dataOffset + parsed.dataSize), 44);
  return out;
}

export interface ParsedRiffWavPcm {
  readonly channels: number;
  readonly sampleRate: number;
  readonly byteRate: number;
  readonly blockAlign: number;
  readonly bitsPerSample: number;
  readonly dataOffset: number;
  readonly dataSize: number;
}

/**
 * Validates and parses an uncompressed RIFF/WAVE PCM buffer with strict
 * declared-size, padding, chunk-boundary, and format alignment invariants.
 * Trailing bytes beyond declared `riffEnd = 8 + riffPayloadSize` are ignored.
 */
export function parseRiffWavPcm(wavBytes: Uint8Array): ParsedRiffWavPcm | null {
  if (wavBytes.byteLength < 44) {
    return null;
  }
  const ascii = (start: number, len: number): string =>
    String.fromCharCode(...wavBytes.subarray(start, start + len));
  if (ascii(0, 4) !== "RIFF" || ascii(8, 4) !== "WAVE") {
    return null;
  }
  const view = new DataView(wavBytes.buffer, wavBytes.byteOffset, wavBytes.byteLength);
  const riffPayloadSize = view.getUint32(4, true);
  const riffEnd = 8 + riffPayloadSize;
  // RIFF size must cover at least WAVE (4) + fmt chunk (24) + data header (8) = 36 payload bytes,
  // and must not exceed the actual supplied buffer length.
  if (!Number.isFinite(riffEnd) || riffPayloadSize < 36 || riffEnd > wavBytes.byteLength) {
    return null;
  }

  let offset = 12;
  let seenFmt = false;
  let channels = 0;
  let sampleRate = 0;
  let byteRate = 0;
  let blockAlign = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let dataSize = 0;

  while (offset < riffEnd) {
    if (offset + 8 > riffEnd) {
      return null;
    }
    const chunkId = ascii(offset, 4);
    const chunkSize = view.getUint32(offset + 4, true);
    const payloadOffset = offset + 8;
    const padBytes = chunkSize % 2;
    const chunkEnd = payloadOffset + chunkSize;
    const paddedEnd = chunkEnd + padBytes;

    if (!Number.isFinite(paddedEnd) || chunkEnd > riffEnd || paddedEnd > riffEnd) {
      return null;
    }

    if (chunkId === "fmt ") {
      if (chunkSize < 16 || seenFmt) {
        return null;
      }
      seenFmt = true;
      const audioFormat = view.getUint16(payloadOffset, true);
      if (audioFormat !== 1) {
        return null;
      }
      channels = view.getUint16(payloadOffset + 2, true);
      sampleRate = view.getUint32(payloadOffset + 4, true);
      byteRate = view.getUint32(payloadOffset + 8, true);
      blockAlign = view.getUint16(payloadOffset + 12, true);
      bitsPerSample = view.getUint16(payloadOffset + 14, true);
    } else if (chunkId === "data") {
      if (dataOffset >= 0) {
        return null;
      }
      dataOffset = payloadOffset;
      dataSize = chunkSize;
    }
    offset = paddedEnd;
  }

  const supportedBits =
    bitsPerSample === 8 || bitsPerSample === 16 || bitsPerSample === 24 || bitsPerSample === 32;
  if (
    !seenFmt ||
    offset !== riffEnd ||
    channels < 1 ||
    channels > 8 ||
    sampleRate < 8000 ||
    sampleRate > 192000 ||
    !supportedBits ||
    blockAlign !== channels * (bitsPerSample / 8) ||
    byteRate !== sampleRate * blockAlign ||
    dataOffset < 0 ||
    dataSize < blockAlign ||
    dataSize % blockAlign !== 0
  ) {
    return null;
  }
  return { channels, sampleRate, byteRate, blockAlign, bitsPerSample, dataOffset, dataSize };
}
