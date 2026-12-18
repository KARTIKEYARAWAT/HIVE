import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { VoiceAudioDevice } from "../contracts/messages.js";
import type { Logger } from "../logging/logger.js";
import { int16PcmToFloat32 } from "./audioProcessing.js";

export interface HostCaptureHandle {
  stop(): Promise<void>;
  kill(): void;
}

export interface HostPlaybackHandle {
  readonly done: Promise<void>;
  stop(): Promise<void>;
  kill(): void;
}

export interface HostCaptureStartOptions {
  readonly deviceId: string;
  readonly onPcm16k: (samples: Float32Array) => void;
  readonly onError: (error: Error) => void;
  readonly onEnded?: () => void;
  readonly signal?: AbortSignal;
}

export interface HostPlaybackStartOptions {
  readonly deviceId: string;
  readonly wavBytes: Uint8Array;
  readonly signal?: AbortSignal;
}

export interface HostAudioCaptureAdapter {
  listInputDevices(): Promise<readonly VoiceAudioDevice[]>;
  listOutputDevices?(): Promise<readonly VoiceAudioDevice[]>;
  startCapture(options: HostCaptureStartOptions): Promise<HostCaptureHandle>;
  startMonitor?(options: HostCaptureStartOptions): Promise<HostCaptureHandle>;
  supportsDirectOutput?(): boolean;
  playWav?(options: HostPlaybackStartOptions): Promise<HostPlaybackHandle>;
}

/**
 * OS-level fallback audio capture & output routing service used when VS Code Webview enforces
 * `Permissions-Policy: microphone=()` or hides audio device labels/routing.
 */
export class HostAudioCaptureService implements HostAudioCaptureAdapter {
  private readonly logger: Logger;
  private readonly platform: NodeJS.Platform;
  private activeHandle: HostCaptureHandle | null = null;
  private activePlaybackHandle: HostPlaybackHandle | null = null;

  constructor(options: { readonly logger: Logger; readonly platform?: NodeJS.Platform }) {
    this.logger = options.logger.child("voice:hostCapture");
    this.platform = options.platform ?? process.platform;
  }

  async listInputDevices(): Promise<readonly VoiceAudioDevice[]> {
    try {
      switch (this.platform) {
        case "win32":
          return await listWindowsInputDevices();
        case "darwin":
          return await listMacInputDevices();
        default:
          return await listLinuxInputDevices();
      }
    } catch (error) {
      this.logger.warn("Unable to enumerate OS audio input devices", {
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  async listOutputDevices(): Promise<readonly VoiceAudioDevice[]> {
    try {
      switch (this.platform) {
        case "win32":
          return await listWindowsOutputDevices();
        case "darwin":
          return await listMacOutputDevices();
        default:
          return await listLinuxOutputDevices();
      }
    } catch (error) {
      this.logger.warn("Unable to enumerate OS audio output devices", {
        error: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  async startCapture(options: HostCaptureStartOptions): Promise<HostCaptureHandle> {
    if (options.signal?.aborted) {
      throw new Error("Microphone capture cancelled before starting.");
    }
    this.stopActiveImmediately();

    const devices = await this.listInputDevices();
    if (devices.length === 0) {
      throw new Error(
        "No microphone input devices were detected on this machine. Connect a microphone and refresh devices."
      );
    }

    const handle = await this.spawnPlatformCapture(options);
    this.activeHandle = handle;
    return {
      stop: async () => {
        if (this.activeHandle === handle) {
          this.activeHandle = null;
        }
        await handle.stop();
      },
      kill: () => {
        if (this.activeHandle === handle) {
          this.activeHandle = null;
        }
        handle.kill();
      },
    };
  }

  startMonitor(options: HostCaptureStartOptions): Promise<HostCaptureHandle> {
    return this.startCapture(options);
  }

  supportsDirectOutput(): boolean {
    return this.platform === "win32" || this.platform === "linux";
  }

  async playWav(options: HostPlaybackStartOptions): Promise<HostPlaybackHandle> {
    if (options.signal?.aborted) {
      throw new Error("Audio playback cancelled before starting.");
    }
    this.stopActivePlaybackImmediately();

    const handle = await this.spawnPlatformPlayback(options);
    this.activePlaybackHandle = handle;
    void handle.done
      .catch(() => undefined)
      .finally(() => {
        if (this.activePlaybackHandle === handle) {
          this.activePlaybackHandle = null;
        }
      });
    return {
      done: handle.done,
      stop: async () => {
        if (this.activePlaybackHandle === handle) {
          this.activePlaybackHandle = null;
        }
        await handle.stop();
      },
      kill: () => {
        if (this.activePlaybackHandle === handle) {
          this.activePlaybackHandle = null;
        }
        handle.kill();
      },
    };
  }

  dispose(): void {
    this.stopActiveImmediately();
    this.stopActivePlaybackImmediately();
  }

  private stopActivePlaybackImmediately(): void {
    if (this.activePlaybackHandle !== null) {
      try {
        this.activePlaybackHandle.kill();
      } catch {
        // ignore teardown errors
      }
      this.activePlaybackHandle = null;
    }
  }

  private async spawnPlatformPlayback(options: HostPlaybackStartOptions): Promise<HostPlaybackHandle> {
    const onDiagnostic = (message: string): void => {
      this.logger.warn("Host audio playback diagnostic", { message });
    };
    switch (this.platform) {
      case "win32":
        return spawnWindowsWinMmPlayback(options, onDiagnostic);
      case "linux":
        return spawnLinuxPaplayPlayback(options, onDiagnostic);
      default:
        throw new Error(
          `Direct OS output device routing is not supported on ${this.platform} when Webview setSinkId is unavailable.`
        );
    }
  }

  private stopActiveImmediately(): void {
    if (this.activeHandle !== null) {
      try {
        this.activeHandle.kill();
      } catch {
        // ignore teardown errors
      }
      this.activeHandle = null;
    }
  }

  private async spawnPlatformCapture(options: HostCaptureStartOptions): Promise<HostCaptureHandle> {
    switch (this.platform) {
      case "win32":
        return spawnWindowsWinMmCapture(options);
      case "darwin":
        return spawnPosixBinaryCapture(
          [
            {
              cmd: "rec",
              args: ["-q", "-t", "raw", "-b", "16", "-e", "signed-integer", "-c", "1", "-r", "16000", "-"],
            },
            {
              cmd: "ffmpeg",
              args: [
                "-nostdin",
                "-loglevel",
                "error",
                "-f",
                "avfoundation",
                "-i",
                `:${parseNumericDeviceIndex(options.deviceId) ?? 0}`,
                "-ac",
                "1",
                "-ar",
                "16000",
                "-f",
                "s16le",
                "pipe:1",
              ],
            },
          ],
          "macOS host capture requires 'sox' (rec) or 'ffmpeg' on PATH when Webview microphone permission is blocked.",
          options
        );
      default:
        return spawnPosixBinaryCapture(
          [
            {
              cmd: "parec",
              args: [
                "--format=s16le",
                "--rate=16000",
                "--channels=1",
                ...(isNamedPosixDevice(options.deviceId) ? [`--device=${options.deviceId}`] : []),
              ],
            },
            {
              cmd: "pw-record",
              args: ["--format=s16", "--rate=16000", "--channels=1", "-"],
            },
            {
              cmd: "arecord",
              args: ["-q", "-f", "S16_LE", "-r", "16000", "-c", "1", "-t", "raw", "-"],
            },
            {
              cmd: "rec",
              args: ["-q", "-t", "raw", "-b", "16", "-e", "signed-integer", "-c", "1", "-r", "16000", "-"],
            },
          ],
          "Linux host capture requires 'parec', 'pw-record', 'arecord', or 'sox' when Webview microphone permission is blocked.",
          options
        );
    }
  }
}

function parseNumericDeviceIndex(deviceId: string): number | undefined {
  const match = /^(?:host(?:-out)?:)?(\d+)$/.exec(deviceId.trim());
  if (!match || match[1] === undefined) {
    return undefined;
  }
  const n = Number(match[1]);
  return Number.isInteger(n) && n >= 0 ? n : undefined;
}

function isNamedPosixDevice(deviceId: string): boolean {
  return (
    deviceId.trim() !== "" &&
    deviceId !== "default" &&
    !deviceId.startsWith("host:") &&
    !/^\d+$/.test(deviceId)
  );
}

async function listWindowsInputDevices(): Promise<readonly VoiceAudioDevice[]> {
  const ps = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -TypeDefinition @\"",
    "using System;",
    "using System.Runtime.InteropServices;",
    "public static class HiveWinMmEnum {",
    "  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]",
    "  public struct WAVEINCAPS {",
    "    public ushort wMid; public ushort wPid; public uint vDriverVersion;",
    "    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string szPname;",
    "    public uint dwFormats; public ushort wChannels; public ushort wReserved1;",
    "  }",
    "  [DllImport(\"winmm.dll\")] public static extern uint waveInGetNumDevs();",
    "  [DllImport(\"winmm.dll\", CharSet = CharSet.Unicode)] public static extern uint waveInGetDevCaps(IntPtr uDeviceID, ref WAVEINCAPS pwic, uint cbwic);",
    "  public static string[] ListInputs() {",
    "    uint count = waveInGetNumDevs();",
    "    var outArr = new string[count];",
    "    for (uint i = 0; i < count; i++) {",
    "      var caps = new WAVEINCAPS();",
    "      if (waveInGetDevCaps((IntPtr)i, ref caps, (uint)Marshal.SizeOf(typeof(WAVEINCAPS))) == 0) {",
    "        outArr[i] = i + \"|\" + caps.szPname;",
    "      }",
    "    }",
    "    return outArr;",
    "  }",
    "}",
    "\"@",
    "[HiveWinMmEnum]::ListInputs() | ForEach-Object { if ($_) { Write-Output $_ } }",
  ].join("\n");

  const output = await runOneShotStdout(
    "powershell",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(ps, "utf16le").toString("base64")]
  );
  const lines = output
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && l.includes("|"));

  return lines.map((line, index) => {
    const sep = line.indexOf("|");
    const rawId = line.slice(0, sep).trim();
    const label = line.slice(sep + 1).trim();
    return {
      id: `host:${rawId}`,
      label: label !== "" ? label : `Windows Microphone ${index + 1}`,
      kind: "audioinput" as const,
      backend: "host" as const,
      isDefault: index === 0,
    };
  });
}

async function listWindowsOutputDevices(): Promise<readonly VoiceAudioDevice[]> {
  const ps = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -TypeDefinition @\"",
    "using System;",
    "using System.Runtime.InteropServices;",
    "public static class HiveWinMmOutEnum {",
    "  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]",
    "  public struct WAVEOUTCAPS {",
    "    public ushort wMid; public ushort wPid; public uint vDriverVersion;",
    "    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string szPname;",
    "    public uint dwFormats; public ushort wChannels; public ushort wReserved1; public uint dwSupport;",
    "  }",
    "  [DllImport(\"winmm.dll\")] public static extern uint waveOutGetNumDevs();",
    "  [DllImport(\"winmm.dll\", CharSet = CharSet.Unicode)] public static extern uint waveOutGetDevCaps(IntPtr uDeviceID, ref WAVEOUTCAPS pwoc, uint cbwoc);",
    "  public static string[] ListOutputs() {",
    "    uint count = waveOutGetNumDevs();",
    "    var outArr = new string[count];",
    "    for (uint i = 0; i < count; i++) {",
    "      var caps = new WAVEOUTCAPS();",
    "      if (waveOutGetDevCaps((IntPtr)i, ref caps, (uint)Marshal.SizeOf(typeof(WAVEOUTCAPS))) == 0) {",
    "        outArr[i] = i + \"|\" + caps.szPname;",
    "      }",
    "    }",
    "    return outArr;",
    "  }",
    "}",
    "\"@",
    "[HiveWinMmOutEnum]::ListOutputs() | ForEach-Object { if ($_) { Write-Output $_ } }",
  ].join("\n");

  const output = await runOneShotStdout(
    "powershell",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(ps, "utf16le").toString("base64")]
  );
  const lines = output
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && l.includes("|"));

  return lines.map((line, index) => {
    const sep = line.indexOf("|");
    const rawId = line.slice(0, sep).trim();
    const label = line.slice(sep + 1).trim();
    return {
      id: `host-out:${rawId}`,
      label: label !== "" ? label : `Windows Output ${index + 1}`,
      kind: "audiooutput" as const,
      backend: "host" as const,
      isDefault: index === 0,
    };
  });
}

async function listMacInputDevices(): Promise<readonly VoiceAudioDevice[]> {
  const jsonText = await runOneShotStdout("system_profiler", ["SPAudioDataType", "-json"]);
  const parsed = JSON.parse(jsonText) as {
    readonly SPAudioDataType?: readonly {
      readonly _items?: readonly {
        readonly _name?: string;
        readonly coreaudio_device_input?: number;
        readonly coreaudio_default_audio_input_device?: string;
      }[];
    }[];
  };
  const items = parsed.SPAudioDataType?.[0]?._items ?? [];
  const devices: VoiceAudioDevice[] = [];
  let idx = 0;
  for (const item of items) {
    if (typeof item.coreaudio_device_input === "number" && item.coreaudio_device_input > 0) {
      devices.push({
        id: `host:${idx}`,
        label: item._name ?? `macOS Microphone ${idx + 1}`,
        kind: "audioinput",
        backend: "host",
        isDefault: item.coreaudio_default_audio_input_device === "spaudio_yes" || idx === 0,
      });
      idx += 1;
    }
  }
  return devices;
}

async function listMacOutputDevices(): Promise<readonly VoiceAudioDevice[]> {
  const jsonText = await runOneShotStdout("system_profiler", ["SPAudioDataType", "-json"]);
  const parsed = JSON.parse(jsonText) as {
    readonly SPAudioDataType?: readonly {
      readonly _items?: readonly {
        readonly _name?: string;
        readonly coreaudio_device_output?: number;
        readonly coreaudio_default_audio_output_device?: string;
      }[];
    }[];
  };
  const items = parsed.SPAudioDataType?.[0]?._items ?? [];
  const devices: VoiceAudioDevice[] = [];
  let idx = 0;
  for (const item of items) {
    if (typeof item.coreaudio_device_output === "number" && item.coreaudio_device_output > 0) {
      devices.push({
        id: `host-out:${idx}`,
        label: item._name ?? `macOS Speaker ${idx + 1}`,
        kind: "audiooutput",
        backend: "host",
        isDefault: item.coreaudio_default_audio_output_device === "spaudio_yes" || idx === 0,
      });
      idx += 1;
    }
  }
  return devices;
}

async function listLinuxInputDevices(): Promise<readonly VoiceAudioDevice[]> {
  try {
    const out = await runOneShotStdout("pactl", ["list", "short", "sources"]);
    const lines = out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.includes(".monitor"));
    if (lines.length > 0) {
      return lines.map((line, idx) => {
        const parts = line.split(/\s+/);
        const name = parts[1] ?? `source-${idx}`;
        return {
          id: name,
          label: name,
          kind: "audioinput" as const,
          backend: "host" as const,
          isDefault: idx === 0,
        };
      });
    }
  } catch {
    // Fallback to arecord -l below.
  }

  const out = await runOneShotStdout("arecord", ["-l"]);
  const devices: VoiceAudioDevice[] = [];
  for (const line of out.split(/\r?\n/)) {
    const m = /^card\s+(\d+):\s+([^[]+)\[([^\]]+)\],\s+device\s+(\d+):\s+([^[]+)\[([^\]]+)\]/.exec(
      line.trim()
    );
    if (m) {
      devices.push({
        id: `plughw:${m[1]},${m[4]}`,
        label: `${m[3]} (${m[6]})`,
        kind: "audioinput",
        backend: "host",
        isDefault: devices.length === 0,
      });
    }
  }
  return devices;
}

async function listLinuxOutputDevices(): Promise<readonly VoiceAudioDevice[]> {
  try {
    const out = await runOneShotStdout("pactl", ["list", "short", "sinks"]);
    const lines = out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    if (lines.length > 0) {
      return lines.map((line, idx) => {
        const parts = line.split(/\s+/);
        const name = parts[1] ?? `sink-${idx}`;
        return {
          id: name,
          label: name,
          kind: "audiooutput" as const,
          backend: "host" as const,
          isDefault: idx === 0,
        };
      });
    }
  } catch {
    // No PulseAudio/PipeWire sinks available.
  }
  return [];
}

function spawnWindowsWinMmCapture(options: HostCaptureStartOptions): Promise<HostCaptureHandle> {
  const devIndex = parseNumericDeviceIndex(options.deviceId) ?? 0;
  // Streams signed 16-bit 16kHz mono PCM directly to stdout and exits immediately when stdin receives a line.
  const ps = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -TypeDefinition @\"",
    "using System;",
    "using System.IO;",
    "using System.Runtime.InteropServices;",
    "using System.Threading;",
    "public static class HiveWinMmCapture {",
    "  [StructLayout(LayoutKind.Sequential)]",
    "  public struct WAVEFORMATEX {",
    "    public ushort wFormatTag; public ushort nChannels; public uint nSamplesPerSec;",
    "    public uint nAvgBytesPerSec; public ushort nBlockAlign; public ushort wBitsPerSample; public ushort cbSize;",
    "  }",
    "  [StructLayout(LayoutKind.Sequential)]",
    "  public struct WAVEHDR {",
    "    public IntPtr lpData; public uint dwBufferLength; public uint dwBytesRecorded;",
    "    public IntPtr dwUser; public uint dwFlags; public uint dwLoops; public IntPtr lpNext; public IntPtr reserved;",
    "  }",
    "  public delegate void WaveInProc(IntPtr hwi, uint uMsg, IntPtr dwInstance, IntPtr dwParam1, IntPtr dwParam2);",
    "  [DllImport(\"winmm.dll\")] public static extern uint waveInOpen(out IntPtr phwi, uint uDeviceID, ref WAVEFORMATEX pwfx, WaveInProc dwCallback, IntPtr dwInstance, uint fdwOpen);",
    "  [DllImport(\"winmm.dll\")] public static extern uint waveInPrepareHeader(IntPtr hwi, IntPtr pwh, uint cbwh);",
    "  [DllImport(\"winmm.dll\")] public static extern uint waveInUnprepareHeader(IntPtr hwi, IntPtr pwh, uint cbwh);",
    "  [DllImport(\"winmm.dll\")] public static extern uint waveInAddBuffer(IntPtr hwi, IntPtr pwh, uint cbwh);",
    "  [DllImport(\"winmm.dll\")] public static extern uint waveInStart(IntPtr hwi);",
    "  [DllImport(\"winmm.dll\")] public static extern uint waveInReset(IntPtr hwi);",
    "  [DllImport(\"winmm.dll\")] public static extern uint waveInClose(IntPtr hwi);",
    "  public static void Run(uint deviceIndex) {",
    "    const uint CALLBACK_FUNCTION = 0x30000;",
    "    const uint WIM_DATA = 0x3C0;",
    "    var fmt = new WAVEFORMATEX { wFormatTag = 1, nChannels = 1, nSamplesPerSec = 16000, nAvgBytesPerSec = 32000, nBlockAlign = 2, wBitsPerSample = 16, cbSize = 0 };",
    "    IntPtr hwi = IntPtr.Zero;",
    "    var stdout = Console.OpenStandardOutput();",
    "    bool stopping = false;",
    "    int hdrSize = Marshal.SizeOf(typeof(WAVEHDR));",
    "    int bufBytes = 3200;", // 100ms @ 16kHz 16-bit mono
    "    WaveInProc cb = (handle, msg, inst, p1, p2) => {",
    "      if (msg != WIM_DATA || stopping) return;",
    "      var hdr = Marshal.PtrToStructure<WAVEHDR>(p1);",
    "      if (hdr.dwBytesRecorded > 0) {",
    "        byte[] data = new byte[hdr.dwBytesRecorded];",
    "        Marshal.Copy(hdr.lpData, data, 0, (int)hdr.dwBytesRecorded);",
    "        lock (stdout) { stdout.Write(data, 0, data.Length); stdout.Flush(); }",
    "      }",
    "      if (!stopping) { waveInAddBuffer(handle, p1, (uint)hdrSize); }",
    "    };",
    "    uint rc = waveInOpen(out hwi, deviceIndex, ref fmt, cb, IntPtr.Zero, CALLBACK_FUNCTION);",
    "    if (rc != 0) throw new InvalidOperationException(\"waveInOpen failed with code \" + rc);",
    "    IntPtr[] hdrs = new IntPtr[4];",
    "    IntPtr[] bufs = new IntPtr[4];",
    "    try {",
    "      for (int i = 0; i < 4; i++) {",
    "        bufs[i] = Marshal.AllocHGlobal(bufBytes);",
    "        var hdr = new WAVEHDR { lpData = bufs[i], dwBufferLength = (uint)bufBytes };",
    "        hdrs[i] = Marshal.AllocHGlobal(hdrSize);",
    "        Marshal.StructureToPtr(hdr, hdrs[i], false);",
    "        waveInPrepareHeader(hwi, hdrs[i], (uint)hdrSize);",
    "        waveInAddBuffer(hwi, hdrs[i], (uint)hdrSize);",
    "      }",
    "      waveInStart(hwi);",
    "      Console.In.ReadLine();",
    "    } finally {",
    "      stopping = true;",
    "      waveInReset(hwi);",
    "      for (int i = 0; i < 4; i++) {",
    "        if (hdrs[i] != IntPtr.Zero) { waveInUnprepareHeader(hwi, hdrs[i], (uint)hdrSize); Marshal.FreeHGlobal(hdrs[i]); }",
    "        if (bufs[i] != IntPtr.Zero) { Marshal.FreeHGlobal(bufs[i]); }",
    "      }",
    "      waveInClose(hwi);",
    "      GC.KeepAlive(cb);",
    "    }",
    "  }",
    "}",
    "\"@",
    `[HiveWinMmCapture]::Run(${devIndex})`,
  ].join("\n");

  const child = spawn(
    "powershell",
    ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(ps, "utf16le").toString("base64")],
    { stdio: ["pipe", "pipe", "pipe"], windowsHide: true }
  );

  return wrapPcmStdoutChild(child, options, true);
}

async function spawnPosixBinaryCapture(
  candidates: readonly { readonly cmd: string; readonly args: readonly string[] }[],
  missingToolMessage: string,
  options: HostCaptureStartOptions
): Promise<HostCaptureHandle> {
  for (const candidate of candidates) {
    try {
      await new Promise<void>((resolve, reject) => {
        const probe = spawn("which", [candidate.cmd], { stdio: "ignore" });
        probe.once("error", reject);
        probe.once("close", (code) => (code === 0 ? resolve() : reject(new Error("not found"))));
      });
      const child = spawn(candidate.cmd, candidate.args, {
        stdio: ["ignore", "pipe", "pipe"],
      });
      return await wrapPcmStdoutChild(child, options, false);
    } catch {
      // try next candidate
    }
  }
  throw new Error(missingToolMessage);
}

function wrapPcmStdoutChild(
  child: ChildProcess,
  options: HostCaptureStartOptions,
  supportsStdinStop: boolean
): Promise<HostCaptureHandle> {
  return new Promise((resolve, reject) => {
    let settledStart = false;
    let remainder: Uint8Array = Buffer.alloc(0);
    let closed = false;
    const stderrChunks: Buffer[] = [];

    const finishStop = (): void => {
      options.signal?.removeEventListener("abort", onAbort);
    };

    const kill = (): void => {
      finishStop();
      if (!closed) {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    };

    const stop = (): Promise<void> => {
      finishStop();
      if (closed) {
        return Promise.resolve();
      }
      return new Promise((resolveStop) => {
        const timer = setTimeout(() => {
          kill();
          resolveStop();
        }, 700);
        child.once("close", () => {
          clearTimeout(timer);
          resolveStop();
        });
        if (supportsStdinStop && child.stdin && !child.stdin.destroyed) {
          try {
            child.stdin.write("STOP\n");
            child.stdin.end();
            return;
          } catch {
            // fallback to signal
          }
        }
        try {
          child.kill("SIGTERM");
        } catch {
          kill();
        }
      });
    };

    const onAbort = (): void => {
      kill();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const handleObj: HostCaptureHandle = { stop, kill };

    child.stdout?.on("data", (chunk: Buffer) => {
      if (!settledStart) {
        settledStart = true;
        resolve(handleObj);
      }
      const combined = remainder.length > 0 ? Buffer.concat([remainder, chunk]) : chunk;
      const alignedLength = combined.length - (combined.length % 2);
      if (alignedLength > 0) {
        const floats = int16PcmToFloat32(combined.subarray(0, alignedLength));
        options.onPcm16k(floats);
      }
      remainder = combined.subarray(alignedLength);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });

    child.once("error", (error) => {
      closed = true;
      finishStop();
      if (!settledStart) {
        settledStart = true;
        reject(error);
      } else {
        options.onError(error);
      }
    });

    child.once("close", (code) => {
      closed = true;
      finishStop();
      const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
      if (!settledStart) {
        settledStart = true;
        if (code !== 0 && code !== null) {
          reject(new Error(stderrText || `Host microphone capture failed (exit code ${code}).`));
        } else {
          resolve(handleObj);
        }
        return;
      }
      if (code !== 0 && code !== null && stderrText !== "") {
        options.onError(new Error(stderrText));
      }
      options.onEnded?.();
    });

    // If process launches cleanly without early exit within 150ms, resolve handle even before first PCM block.
    setTimeout(() => {
      if (!settledStart && !closed) {
        settledStart = true;
        resolve(handleObj);
      }
    }, 150);
  });
}

function runOneShotStdout(command: string, args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => stdout.push(c));
    child.stderr.on("data", (c: Buffer) => stderr.push(c));
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) {
        resolve(Buffer.concat(stdout).toString("utf8"));
      } else {
        reject(new Error(Buffer.concat(stderr).toString("utf8").trim() || `${command} failed (${code})`));
      }
    });
  });
}

/**
 * Embedded Win32 WinMM playback & strict RIFF/PCM WAV validation C# source.
 * Exported directly so automated Win32 tests can exercise `ParseWav` and
 * `PlayWithApi` against fake `IWinMmOut` failure-path implementations without
 * extra runtime dependencies.
 */
export const WINMM_PLAYBACK_CS_SOURCE = [
  "using System;",
  "using System.IO;",
  "using System.Runtime.InteropServices;",
  "using System.Threading;",
  "using System.Threading.Tasks;",
  "public static class HiveWinMmPlay {",
  "  [StructLayout(LayoutKind.Sequential)]",
  "  public struct WAVEFORMATEX {",
  "    public ushort wFormatTag; public ushort nChannels; public uint nSamplesPerSec;",
  "    public uint nAvgBytesPerSec; public ushort nBlockAlign; public ushort wBitsPerSample; public ushort cbSize;",
  "  }",
  "  [StructLayout(LayoutKind.Sequential)]",
  "  public struct WAVEHDR {",
  "    public IntPtr lpData; public uint dwBufferLength; public uint dwBytesRecorded;",
  "    public IntPtr dwUser; public uint dwFlags; public uint dwLoops; public IntPtr lpNext; public IntPtr reserved;",
  "  }",
  "  public sealed class ParsedWav {",
  "    public ushort Channels; public uint SampleRate; public uint ByteRate; public ushort BlockAlign; public ushort BitsPerSample; public int DataOffset; public int DataLength;",
  "  }",
  "  public interface IWinMmOut {",
  "    uint Open(out IntPtr hwo, uint deviceIndex, ref WAVEFORMATEX fmt);",
  "    uint PrepareHeader(IntPtr hwo, IntPtr hdr, uint hdrSize);",
  "    uint Write(IntPtr hwo, IntPtr hdr, uint hdrSize);",
  "    uint Reset(IntPtr hwo);",
  "    uint UnprepareHeader(IntPtr hwo, IntPtr hdr, uint hdrSize);",
  "    uint Close(IntPtr hwo);",
  "    IntPtr Alloc(int bytes);",
  "    void Free(IntPtr ptr);",
  "    void CopyTo(byte[] src, int offset, IntPtr dst, int length);",
  "    uint ReadFlags(IntPtr hdr);",
  "    void SleepMs(int ms);",
  "  }",
  "  private sealed class NativeWinMmOut : IWinMmOut {",
  "    [DllImport(\"winmm.dll\")] private static extern uint waveOutOpen(out IntPtr phwo, uint uDeviceID, ref WAVEFORMATEX pwfx, IntPtr dwCallback, IntPtr dwInstance, uint fdwOpen);",
  "    [DllImport(\"winmm.dll\")] private static extern uint waveOutPrepareHeader(IntPtr hwo, IntPtr pwh, uint cbwh);",
  "    [DllImport(\"winmm.dll\")] private static extern uint waveOutWrite(IntPtr hwo, IntPtr pwh, uint cbwh);",
  "    [DllImport(\"winmm.dll\")] private static extern uint waveOutUnprepareHeader(IntPtr hwo, IntPtr pwh, uint cbwh);",
  "    [DllImport(\"winmm.dll\")] private static extern uint waveOutReset(IntPtr hwo);",
  "    [DllImport(\"winmm.dll\")] private static extern uint waveOutClose(IntPtr hwo);",
  "    public uint Open(out IntPtr hwo, uint deviceIndex, ref WAVEFORMATEX fmt) { return waveOutOpen(out hwo, deviceIndex, ref fmt, IntPtr.Zero, IntPtr.Zero, 0); }",
  "    public uint PrepareHeader(IntPtr hwo, IntPtr hdr, uint hdrSize) { return waveOutPrepareHeader(hwo, hdr, hdrSize); }",
  "    public uint Write(IntPtr hwo, IntPtr hdr, uint hdrSize) { return waveOutWrite(hwo, hdr, hdrSize); }",
  "    public uint Reset(IntPtr hwo) { return waveOutReset(hwo); }",
  "    public uint UnprepareHeader(IntPtr hwo, IntPtr hdr, uint hdrSize) { return waveOutUnprepareHeader(hwo, hdr, hdrSize); }",
  "    public uint Close(IntPtr hwo) { return waveOutClose(hwo); }",
  "    public IntPtr Alloc(int bytes) { return Marshal.AllocHGlobal(bytes); }",
  "    public void Free(IntPtr ptr) { Marshal.FreeHGlobal(ptr); }",
  "    public void CopyTo(byte[] src, int offset, IntPtr dst, int length) { Marshal.Copy(src, offset, dst, length); }",
  "    public uint ReadFlags(IntPtr hdr) { return Marshal.PtrToStructure<WAVEHDR>(hdr).dwFlags; }",
  "    public void SleepMs(int ms) { Thread.Sleep(ms); }",
  "  }",
  "  public static ParsedWav ParseWav(byte[] raw) {",
  "    if (raw == null || raw.Length < 44) throw new InvalidOperationException(\"WAV payload too short.\");",
  "    if (System.Text.Encoding.ASCII.GetString(raw, 0, 4) != \"RIFF\" || System.Text.Encoding.ASCII.GetString(raw, 8, 4) != \"WAVE\") throw new InvalidOperationException(\"Invalid RIFF WAVE header.\");",
  "    uint riffPayload = BitConverter.ToUInt32(raw, 4);",
  "    long riffEnd = 8L + (long)riffPayload;",
  "    if (riffPayload < 36 || riffEnd > raw.Length) throw new InvalidOperationException(\"RIFF declared size invalid or truncated.\");",
  "    long offset = 12; bool seenFmt = false; ushort audioFmt = 0; ushort channels = 0; uint sampleRate = 0; uint byteRate = 0; ushort blockAlign = 0; ushort bits = 0; int dataOff = -1; int dataLen = 0;",
  "    while (offset < riffEnd) {",
  "      if (offset + 8 > riffEnd) throw new InvalidOperationException(\"Incomplete RIFF chunk header.\");",
  "      int off = (int)offset;",
  "      string cid = System.Text.Encoding.ASCII.GetString(raw, off, 4);",
  "      uint csize = BitConverter.ToUInt32(raw, off + 4);",
  "      long p = offset + 8;",
  "      long chunkEnd = p + (long)csize;",
  "      long paddedEnd = chunkEnd + (csize & 1U);",
  "      if (chunkEnd > riffEnd || paddedEnd > riffEnd) throw new InvalidOperationException(\"Truncated RIFF chunk or missing pad byte.\");",
  "      if (cid == \"fmt \") {",
  "        if (csize < 16 || seenFmt) throw new InvalidOperationException(\"Invalid RIFF fmt chunk.\");",
  "        seenFmt = true;",
  "        int pi = (int)p;",
  "        audioFmt = BitConverter.ToUInt16(raw, pi);",
  "        channels = BitConverter.ToUInt16(raw, pi + 2);",
  "        sampleRate = BitConverter.ToUInt32(raw, pi + 4);",
  "        byteRate = BitConverter.ToUInt32(raw, pi + 8);",
  "        blockAlign = BitConverter.ToUInt16(raw, pi + 12);",
  "        bits = BitConverter.ToUInt16(raw, pi + 14);",
  "      } else if (cid == \"data\") {",
  "        if (dataOff >= 0 || csize > int.MaxValue) throw new InvalidOperationException(\"Invalid or duplicate RIFF data chunk.\");",
  "        dataOff = (int)p; dataLen = (int)csize;",
  "      }",
  "      offset = paddedEnd;",
  "    }",
  "    bool supportedBits = (bits == 8 || bits == 16 || bits == 24 || bits == 32);",
  "    if (!seenFmt || offset != riffEnd || audioFmt != 1 || channels < 1 || channels > 8 || sampleRate < 8000 || sampleRate > 192000 || !supportedBits || blockAlign != (ushort)(channels * (bits / 8)) || byteRate != sampleRate * blockAlign || dataOff < 0 || dataLen < blockAlign || (dataLen % blockAlign) != 0) throw new InvalidOperationException(\"Unsupported or truncated PCM WAV data.\");",
  "    return new ParsedWav { Channels = channels, SampleRate = sampleRate, ByteRate = byteRate, BlockAlign = blockAlign, BitsPerSample = bits, DataOffset = dataOff, DataLength = dataLen };",
  "  }",
  "  public static void Play(uint deviceIndex, string filePath) {",
  "    byte[] raw = File.ReadAllBytes(filePath);",
  "    ParsedWav wav = ParseWav(raw);",
  "    using (var stopEvt = new ManualResetEventSlim(false)) {",
  "      Task.Run(() => { try { Console.In.ReadLine(); } catch {} stopEvt.Set(); });",
  "      PlayWithApi(new NativeWinMmOut(), deviceIndex, wav, raw, () => stopEvt.IsSet, (msg) => Console.Error.WriteLine(msg));",
  "    }",
  "  }",
  "  public static void PlayWithApi(IWinMmOut api, uint deviceIndex, ParsedWav wav, byte[] raw, Func<bool> pollStop, Action<string> onDiag) {",
  "    var fmt = new WAVEFORMATEX { wFormatTag = 1, nChannels = wav.Channels, nSamplesPerSec = wav.SampleRate, nAvgBytesPerSec = wav.ByteRate, nBlockAlign = wav.BlockAlign, wBitsPerSample = wav.BitsPerSample, cbSize = 0 };",
  "    IntPtr hwo = IntPtr.Zero;",
  "    uint rc = api.Open(out hwo, deviceIndex, ref fmt);",
  "    if (rc != 0) throw new InvalidOperationException(\"waveOutOpen failed with code \" + rc);",
  "    bool prepared = false;",
  "    IntPtr pcmBuf = IntPtr.Zero;",
  "    int hdrSize = Marshal.SizeOf(typeof(WAVEHDR));",
  "    IntPtr hdrPtr = IntPtr.Zero;",
  "    try {",
  "      pcmBuf = api.Alloc(wav.DataLength);",
  "      hdrPtr = api.Alloc(hdrSize);",
  "      api.CopyTo(raw, wav.DataOffset, pcmBuf, wav.DataLength);",
  "      var hdr = new WAVEHDR { lpData = pcmBuf, dwBufferLength = (uint)wav.DataLength };",
  "      Marshal.StructureToPtr(hdr, hdrPtr, false);",
  "      uint prc = api.PrepareHeader(hwo, hdrPtr, (uint)hdrSize);",
  "      if (prc != 0) throw new InvalidOperationException(\"waveOutPrepareHeader failed with code \" + prc);",
  "      prepared = true;",
  "      if (pollStop != null && pollStop()) return;",
  "      uint wrc = api.Write(hwo, hdrPtr, (uint)hdrSize);",
  "      if (wrc != 0) throw new InvalidOperationException(\"waveOutWrite failed with code \" + wrc);",
  "      while (true) {",
  "        if (pollStop != null && pollStop()) break;",
  "        if ((api.ReadFlags(hdrPtr) & 1U) != 0U) break;",
  "        api.SleepMs(15);",
  "      }",
  "    } finally {",
  "      if (hwo != IntPtr.Zero) {",
  "        uint rrc = api.Reset(hwo);",
  "        if (rrc != 0) onDiag(\"waveOutReset returned \" + rrc);",
  "        if (prepared && hdrPtr != IntPtr.Zero) {",
  "          uint urc = api.UnprepareHeader(hwo, hdrPtr, (uint)hdrSize);",
  "          for (int retry = 0; urc == 33 && retry < 8; retry++) {",
  "            api.SleepMs(15);",
  "            urc = api.UnprepareHeader(hwo, hdrPtr, (uint)hdrSize);",
  "          }",
  "          if (urc == 0) { prepared = false; } else { onDiag(\"waveOutUnprepareHeader returned \" + urc + \"; retaining DMA buffer ownership.\"); }",
  "        }",
  "        uint crc = api.Close(hwo);",
  "        for (int retry = 0; crc == 33 && retry < 8; retry++) {",
  "          api.SleepMs(15);",
  "          if (prepared && hdrPtr != IntPtr.Zero) {",
  "            uint urc2 = api.UnprepareHeader(hwo, hdrPtr, (uint)hdrSize);",
  "            if (urc2 == 0) prepared = false;",
  "            else if (urc2 != 33) onDiag(\"waveOutUnprepareHeader retry returned \" + urc2);",
  "          }",
  "          crc = api.Close(hwo);",
  "        }",
  "        if (crc == 0) { hwo = IntPtr.Zero; } else { onDiag(\"waveOutClose returned \" + crc); }",
  "      }",
  "      // Never free DMA header/buffer memory if waveOutUnprepareHeader did not cleanly release ownership.",
  "      if (!prepared) {",
  "        if (hdrPtr != IntPtr.Zero) { api.Free(hdrPtr); hdrPtr = IntPtr.Zero; }",
  "        if (pcmBuf != IntPtr.Zero) { api.Free(pcmBuf); pcmBuf = IntPtr.Zero; }",
  "      }",
  "    }",
  "  }",
  "}",
].join("\n");

async function spawnWindowsWinMmPlayback(
  options: HostPlaybackStartOptions,
  onDiagnostic?: (message: string) => void
): Promise<HostPlaybackHandle> {
  const devIndex = parseNumericDeviceIndex(options.deviceId) ?? 0;
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "hive-wav-"));
  const wavPath = path.join(tempDir, "audio.wav");
  try {
    await fs.writeFile(wavPath, options.wavBytes);
    if (options.signal?.aborted) {
      throw new Error("Audio playback cancelled before starting.");
    }
  } catch (err) {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }

  const wavPathB64 = Buffer.from(wavPath, "utf8").toString("base64");
  const ps = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -TypeDefinition @\"",
    WINMM_PLAYBACK_CS_SOURCE,
    "\"@",
    `$wavPath = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${wavPathB64}'))`,
    `[HiveWinMmPlay]::Play(${devIndex}, $wavPath)`,
  ].join("\n");

  const child = spawn(
    "powershell",
    [
      "-NoProfile",
      "-NonInteractive",
      "-EncodedCommand",
      Buffer.from(ps, "utf16le").toString("base64"),
    ],
    { stdio: ["pipe", "ignore", "pipe"], windowsHide: true }
  );

  return wrapPlaybackChild(
    child,
    options.signal,
    () => fs.rm(tempDir, { recursive: true, force: true }),
    true,
    onDiagnostic
  );
}

async function spawnLinuxPaplayPlayback(
  options: HostPlaybackStartOptions,
  onDiagnostic?: (message: string) => void
): Promise<HostPlaybackHandle> {
  const args =
    isNamedPosixDevice(options.deviceId) ? [`--device=${options.deviceId}`, "-"] : ["-"];
  const child = spawn("paplay", args, { stdio: ["pipe", "ignore", "pipe"] });
  child.stdin?.write(options.wavBytes);
  child.stdin?.end();
  return wrapPlaybackChild(child, options.signal, async () => undefined, false, onDiagnostic);
}

function wrapPlaybackChild(
  child: ChildProcess,
  signal: AbortSignal | undefined,
  cleanup: () => Promise<void>,
  supportsStdinStop: boolean,
  onDiagnostic?: (message: string) => void
): HostPlaybackHandle {
  let closed = false;
  const stderrChunks: Buffer[] = [];
  child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

  const kill = (): void => {
    signal?.removeEventListener("abort", onAbort);
    if (!closed) {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  };

  const stop = (): Promise<void> => {
    signal?.removeEventListener("abort", onAbort);
    if (closed) {
      return Promise.resolve();
    }
    return new Promise((resolveStop) => {
      const timer = setTimeout(() => {
        kill();
        resolveStop();
      }, 600);
      child.once("close", () => {
        clearTimeout(timer);
        resolveStop();
      });
      if (supportsStdinStop && child.stdin && !child.stdin.destroyed) {
        try {
          child.stdin.write("STOP\n");
          child.stdin.end();
          return;
        } catch {
          // fallback to signal
        }
      }
      try {
        child.kill("SIGTERM");
      } catch {
        kill();
      }
    });
  };

  const onAbort = (): void => {
    void stop();
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  const done = new Promise<void>((resolve, reject) => {
    child.once("error", (err) => {
      closed = true;
      signal?.removeEventListener("abort", onAbort);
      void cleanup().finally(() => reject(err));
    });
    child.once("close", (code) => {
      closed = true;
      signal?.removeEventListener("abort", onAbort);
      const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
      void cleanup().finally(() => {
        if (signal?.aborted || code === 0 || code === null) {
          if (stderrText !== "") {
            onDiagnostic?.(stderrText);
          }
          resolve();
        } else {
          reject(new Error(stderrText || `Host audio playback failed (exit code ${code}).`));
        }
      });
    });
  });

  return { done, stop, kill };
}
