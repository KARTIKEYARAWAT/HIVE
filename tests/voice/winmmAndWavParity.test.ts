import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { encodeWavMono16, parseRiffWavPcm } from "../../src/voice/audioProcessing.js";
import { WINMM_PLAYBACK_CS_SOURCE } from "../../src/voice/hostAudioCapture.js";

function makeStereoWav(frames = 441): Uint8Array {
  const dataLen = frames * 4;
  const buf = new Uint8Array(44 + dataLen);
  const view = new DataView(buf.buffer);
  buf.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  view.setUint32(4, 36 + dataLen, true);
  buf.set([0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20], 8); // WAVEfmt 
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 2, true);
  view.setUint32(24, 44100, true);
  view.setUint32(28, 44100 * 4, true);
  view.setUint16(32, 4, true);
  view.setUint16(34, 16, true);
  buf.set([0x64, 0x61, 0x74, 0x61], 36); // data
  view.setUint32(40, dataLen, true);
  return buf;
}

function buildParityFixtures(): readonly {
  readonly name: string;
  readonly bytes: Uint8Array;
  readonly expectValid: boolean;
}[] {
  const validMono = encodeWavMono16(new Float32Array(800).fill(0.1), 16000);
  const validStereo = makeStereoWav(441);

  const mutate = (src: Uint8Array, fn: (v: DataView, b: Uint8Array) => void): Uint8Array => {
    const copy = new Uint8Array(src);
    fn(new DataView(copy.buffer), copy);
    return copy;
  };

  // Valid WAV with odd-sized JUNK metadata (3 bytes + 1 RIFF pad byte)
  const validOddMeta = new Uint8Array(validMono.length + 12);
  validOddMeta.set(validMono.subarray(0, 36), 0);
  validOddMeta.set([0x4a, 0x55, 0x4e, 0x4b], 36); // JUNK
  new DataView(validOddMeta.buffer).setUint32(40, 3, true);
  validOddMeta.set([1, 2, 3, 0], 44);
  validOddMeta.set(validMono.subarray(36), 48);
  new DataView(validOddMeta.buffer).setUint32(4, validOddMeta.length - 8, true);

  // Valid WAV with harmless trailing bytes beyond declared riffEnd
  const trailingValid = new Uint8Array(validMono.length + 16);
  trailingValid.set(validMono, 0);
  trailingValid.fill(0xff, validMono.length);

  // Missing odd-chunk padding inside RIFF
  const missingOddPad = new Uint8Array(36 + 8 + 3);
  missingOddPad.set(validMono.subarray(0, 36), 0);
  missingOddPad.set([0x4a, 0x55, 0x4e, 0x4b], 36);
  new DataView(missingOddPad.buffer).setUint32(40, 3, true);
  new DataView(missingOddPad.buffer).setUint32(4, missingOddPad.length - 8, true);

  // Duplicate data chunk
  const dupData = new Uint8Array(validMono.length + 12);
  dupData.set(validMono, 0);
  dupData.set([0x64, 0x61, 0x74, 0x61], validMono.length);
  new DataView(dupData.buffer).setUint32(validMono.length + 4, 4, true);
  new DataView(dupData.buffer).setUint32(4, dupData.length - 8, true);

  // Duplicate fmt chunk where the first fmt had channels = 0
  const dupFmtInvalidFirst = new Uint8Array(validMono.length + 24);
  dupFmtInvalidFirst.set(validMono.subarray(0, 12), 0);
  dupFmtInvalidFirst.set(validMono.subarray(12, 36), 12);
  new DataView(dupFmtInvalidFirst.buffer).setUint16(22, 0, true); // invalid channels=0 on 1st fmt
  dupFmtInvalidFirst.set(validMono.subarray(12), 36);
  new DataView(dupFmtInvalidFirst.buffer).setUint32(4, dupFmtInvalidFirst.length - 8, true);

  // Chunk boundary exceeding RIFF boundary
  const chunkExceedsRiff = new Uint8Array(validMono.length + 12);
  chunkExceedsRiff.set(validMono.subarray(0, 36), 0);
  chunkExceedsRiff.set([0x4a, 0x55, 0x4e, 0x4b], 36);
  new DataView(chunkExceedsRiff.buffer).setUint32(40, 5000, true);
  chunkExceedsRiff.set(validMono.subarray(36), 44);
  new DataView(chunkExceedsRiff.buffer).setUint32(4, chunkExceedsRiff.length - 8, true);

  return [
    { name: "valid_mono", bytes: validMono, expectValid: true },
    { name: "valid_stereo", bytes: validStereo, expectValid: true },
    { name: "valid_odd_metadata_with_padding", bytes: validOddMeta, expectValid: true },
    { name: "valid_with_trailing_bytes_outside_riff", bytes: trailingValid, expectValid: true },
    {
      name: "truncated_data_chunk",
      bytes: validMono.subarray(0, 44 + 200),
      expectValid: false,
    },
    {
      name: "riff_larger_than_buffer",
      bytes: mutate(validMono, (v) => v.setUint32(4, validMono.length + 40, true)),
      expectValid: false,
    },
    {
      name: "riff_smaller_than_required",
      bytes: mutate(validMono, (v) => v.setUint32(4, 30, true)),
      expectValid: false,
    },
    { name: "chunk_exceeds_riff_boundary", bytes: chunkExceedsRiff, expectValid: false },
    { name: "missing_odd_chunk_padding", bytes: missingOddPad, expectValid: false },
    { name: "duplicate_data_chunk", bytes: dupData, expectValid: false },
    { name: "duplicate_fmt_invalid_first", bytes: dupFmtInvalidFirst, expectValid: false },
    {
      name: "invalid_block_align",
      bytes: mutate(validMono, (v) => v.setUint16(32, 3, true)),
      expectValid: false,
    },
    {
      name: "invalid_byte_rate",
      bytes: mutate(validMono, (v) => v.setUint32(28, 1234, true)),
      expectValid: false,
    },
    {
      name: "invalid_pcm_frame_multiple",
      bytes: mutate(validMono, (v) => v.setUint32(40, v.getUint32(40, true) - 1, true)),
      expectValid: false,
    },
  ];
}

async function runPowershellScript(
  script: string
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hive-winmm-test-"));
  const psPath = path.join(dir, "run.ps1");
  await fs.writeFile(psPath, script, "utf8");
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(
        "powershell",
        ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", psPath],
        { stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
      );
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      child.stdout.on("data", (d: Buffer) => out.push(d));
      child.stderr.on("data", (d: Buffer) => err.push(d));
      child.once("error", reject);
      child.once("close", (code) => {
        resolve({
          code,
          stdout: Buffer.concat(out).toString("utf8"),
          stderr: Buffer.concat(err).toString("utf8"),
        });
      });
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

describe("TypeScript & Windows C# WAV parser parity and WinMM cleanup matrix", () => {
  it("enforces strict TS parseRiffWavPcm parity invariants across all edge-case fixtures", () => {
    for (const fixture of buildParityFixtures()) {
      const parsed = parseRiffWavPcm(fixture.bytes);
      if (fixture.expectValid) {
        expect(parsed, `Expected valid TS parse for ${fixture.name}`).not.toBeNull();
      } else {
        expect(parsed, `Expected null TS parse for ${fixture.name}`).toBeNull();
      }
    }
  });

  it("verifies Windows C# ParseWav parity and WinMM PlayWithApi failure-path cleanup guarantees on win32", async () => {
    if (process.platform !== "win32") {
      return;
    }

    const fixturesJson = JSON.stringify(
      buildParityFixtures().map((f) => ({
        name: f.name,
        b64: Buffer.from(f.bytes).toString("base64"),
        expectValid: f.expectValid,
      }))
    );
    const fixturesB64 = Buffer.from(fixturesJson, "utf8").toString("base64");

    const harnessPs = [
      "$ErrorActionPreference = 'Stop'",
      "Add-Type -TypeDefinition @\"",
      "using System;",
      "using System.Collections.Generic;",
      "using System.IO;",
      "using System.Runtime.InteropServices;",
      "using System.Threading;",
      "using System.Threading.Tasks;",
      ...WINMM_PLAYBACK_CS_SOURCE.split("\n").filter((l) => !l.startsWith("using ")),
      "public sealed class MockWinMmOut : HiveWinMmPlay.IWinMmOut {",
      "  public Queue<uint> OpenResults = new Queue<uint>();",
      "  public Queue<uint> PrepareResults = new Queue<uint>();",
      "  public Queue<uint> WriteResults = new Queue<uint>();",
      "  public Queue<uint> ResetResults = new Queue<uint>();",
      "  public Queue<uint> UnprepareResults = new Queue<uint>();",
      "  public Queue<uint> CloseResults = new Queue<uint>();",
      "  public int FailAllocAt = 0;",
      "  public int PollDoneAfter = 1;",
      "  public int ResetCalls = 0;",
      "  public int UnprepareCalls = 0;",
      "  public int CloseCalls = 0;",
      "  public int WriteCalls = 0;",
      "  public int AllocCount = 0;",
      "  public int FreeCount = 0;",
      "  public bool ClosedHandle = false;",
      "  public bool UsedAfterClose = false;",
      "  public bool DoubleFreed = false;",
      "  public int UnreturnedAllocs { get { return AllocCount - FreeCount; } }",
      "  private int _polls = 0;",
      "  private readonly HashSet<IntPtr> _live = new HashSet<IntPtr>();",
      "  private readonly HashSet<IntPtr> _freed = new HashSet<IntPtr>();",
      "  private static uint NextOrZero(Queue<uint> q) { return q.Count > 0 ? q.Dequeue() : 0U; }",
      "  public uint Open(out IntPtr hwo, uint deviceIndex, ref HiveWinMmPlay.WAVEFORMATEX fmt) {",
      "    uint r = NextOrZero(OpenResults);",
      "    hwo = (r == 0U) ? new IntPtr(0x1234) : IntPtr.Zero;",
      "    return r;",
      "  }",
      "  public uint PrepareHeader(IntPtr hwo, IntPtr hdr, uint hdrSize) {",
      "    if (ClosedHandle) UsedAfterClose = true;",
      "    return NextOrZero(PrepareResults);",
      "  }",
      "  public uint Write(IntPtr hwo, IntPtr hdr, uint hdrSize) {",
      "    if (ClosedHandle) UsedAfterClose = true;",
      "    WriteCalls++;",
      "    return NextOrZero(WriteResults);",
      "  }",
      "  public uint Reset(IntPtr hwo) {",
      "    if (ClosedHandle) UsedAfterClose = true;",
      "    ResetCalls++;",
      "    return NextOrZero(ResetResults);",
      "  }",
      "  public uint UnprepareHeader(IntPtr hwo, IntPtr hdr, uint hdrSize) {",
      "    if (ClosedHandle) UsedAfterClose = true;",
      "    UnprepareCalls++;",
      "    return NextOrZero(UnprepareResults);",
      "  }",
      "  public uint Close(IntPtr hwo) {",
      "    if (ClosedHandle) UsedAfterClose = true;",
      "    CloseCalls++;",
      "    uint r = NextOrZero(CloseResults);",
      "    if (r == 0U) ClosedHandle = true;",
      "    return r;",
      "  }",
      "  public IntPtr Alloc(int bytes) {",
      "    AllocCount++;",
      "    if (FailAllocAt == AllocCount) { AllocCount--; throw new OutOfMemoryException(\"injected\"); }",
      "    IntPtr p = Marshal.AllocHGlobal(bytes);",
      "    _live.Add(p);",
      "    return p;",
      "  }",
      "  public void Free(IntPtr ptr) {",
      "    if (_freed.Contains(ptr)) DoubleFreed = true;",
      "    if (_live.Remove(ptr)) { _freed.Add(ptr); FreeCount++; }",
      "    Marshal.FreeHGlobal(ptr);",
      "  }",
      "  public void CopyTo(byte[] src, int offset, IntPtr dst, int length) { Marshal.Copy(src, offset, dst, length); }",
      "  public uint ReadFlags(IntPtr hdr) { _polls++; return (_polls >= PollDoneAfter) ? 1U : 0U; }",
      "  public void SleepMs(int ms) { }",
      "}",
      "public static class WinMmTestHarness {",
      "  public static void AssertTrue(bool cond, string msg) { if (!cond) throw new Exception(\"ASSERT_FAILED: \" + msg); }",
      "  public static void RunFailureMatrix() {",
      "    var validWav = HiveWinMmPlay.ParseWav(BuildDummyPcm());",
      "    byte[] raw = BuildDummyPcm();",
      "    // 1. waveOutReset failure is logged and cleanup completes safely",
      "    var m1 = new MockWinMmOut(); m1.ResetResults.Enqueue(5);",
      "    var d1 = new List<string>();",
      "    HiveWinMmPlay.PlayWithApi(m1, 0, validWav, raw, () => false, (s) => d1.Add(s));",
      "    AssertTrue(m1.UnreturnedAllocs == 0 && !m1.DoubleFreed && !m1.UsedAfterClose, \"m1 cleanup\");",
      "    AssertTrue(d1.Exists(x => x.Contains(\"waveOutReset returned 5\")), \"m1 diag\");",
      "    // 2. waveOutUnprepareHeader persistent WAVERR_STILLPLAYING (33): bounded retries & never frees DMA buffers!",
      "    var m2 = new MockWinMmOut(); for (int i = 0; i < 20; i++) m2.UnprepareResults.Enqueue(33);",
      "    var d2 = new List<string>();",
      "    HiveWinMmPlay.PlayWithApi(m2, 0, validWav, raw, () => false, (s) => d2.Add(s));",
      "    AssertTrue(m2.UnprepareCalls == 9, \"m2 bounded 1+8 retries\");",
      "    AssertTrue(m2.FreeCount == 0 && !m2.DoubleFreed, \"m2 retains DMA ownership when prepared\");",
      "    AssertTrue(d2.Exists(x => x.Contains(\"retaining DMA buffer ownership\")), \"m2 diag\");",
      "    // 3. waveOutUnprepareHeader fails with non-33 error (5): no retry storm & retains DMA ownership",
      "    var m3 = new MockWinMmOut(); m3.UnprepareResults.Enqueue(5);",
      "    var d3 = new List<string>();",
      "    HiveWinMmPlay.PlayWithApi(m3, 0, validWav, raw, () => false, (s) => d3.Add(s));",
      "    AssertTrue(m3.UnprepareCalls == 1 && m3.FreeCount == 0, \"m3 non-33\");",
      "    AssertTrue(d3.Exists(x => x.Contains(\"waveOutUnprepareHeader returned 5\")), \"m3 diag\");",
      "    // 4. waveOutClose fails persistently (5) & close succeeds after retry (33, 33, 0)",
      "    var m4a = new MockWinMmOut(); m4a.CloseResults.Enqueue(5);",
      "    var d4a = new List<string>();",
      "    HiveWinMmPlay.PlayWithApi(m4a, 0, validWav, raw, () => false, (s) => d4a.Add(s));",
      "    AssertTrue(m4a.CloseCalls == 1 && m4a.FreeCount == 2, \"m4a close fail still frees unprepared\");",
      "    AssertTrue(d4a.Exists(x => x.Contains(\"waveOutClose returned 5\")), \"m4a diag\");",
      "    var m4b = new MockWinMmOut(); m4b.CloseResults.Enqueue(33); m4b.CloseResults.Enqueue(33); m4b.CloseResults.Enqueue(0);",
      "    var d4b = new List<string>();",
      "    HiveWinMmPlay.PlayWithApi(m4b, 0, validWav, raw, () => false, (s) => d4b.Add(s));",
      "    AssertTrue(m4b.CloseCalls == 3 && d4b.Count == 0 && m4b.FreeCount == 2, \"m4b close retry recovery\");",
      "    // 5. Cancellation during playback & pre-Write stop",
      "    var m5 = new MockWinMmOut(); m5.PollDoneAfter = 100; int pollNum = 0;",
      "    HiveWinMmPlay.PlayWithApi(m5, 0, validWav, raw, () => (++pollNum >= 3), (s) => {});",
      "    AssertTrue(m5.WriteCalls == 1 && m5.ResetCalls == 1 && m5.FreeCount == 2 && m5.ClosedHandle, \"m5 cancel mid-play\");",
      "    var m5b = new MockWinMmOut();",
      "    HiveWinMmPlay.PlayWithApi(m5b, 0, validWav, raw, () => true, (s) => {});",
      "    AssertTrue(m5b.WriteCalls == 0 && m5b.UnprepareCalls == 1 && m5b.FreeCount == 2, \"m5b stop before write\");",
      "    // 6. Failure BEFORE PrepareHeader (2nd alloc throws & PrepareHeader returns error) skips UnprepareHeader",
      "    var m6a = new MockWinMmOut(); m6a.FailAllocAt = 2;",
      "    try { HiveWinMmPlay.PlayWithApi(m6a, 0, validWav, raw, () => false, (s) => {}); throw new Exception(\"missing throw\"); } catch (OutOfMemoryException) {}",
      "    AssertTrue(m6a.AllocCount == 1 && m6a.FreeCount == 1 && m6a.UnprepareCalls == 0 && m6a.ClosedHandle, \"m6a partial alloc cleanup\");",
      "    var m6b = new MockWinMmOut(); m6b.PrepareResults.Enqueue(11);",
      "    try { HiveWinMmPlay.PlayWithApi(m6b, 0, validWav, raw, () => false, (s) => {}); throw new Exception(\"missing throw\"); } catch (InvalidOperationException) {}",
      "    AssertTrue(m6b.UnprepareCalls == 0 && m6b.FreeCount == 2 && m6b.ClosedHandle, \"m6b prepare error cleanup\");",
      "    // 7. Failure AFTER PrepareHeader (Write returns error) unprepares & frees cleanly",
      "    var m7 = new MockWinMmOut(); m7.WriteResults.Enqueue(32);",
      "    try { HiveWinMmPlay.PlayWithApi(m7, 0, validWav, raw, () => false, (s) => {}); throw new Exception(\"missing throw\"); } catch (InvalidOperationException) {}",
      "    AssertTrue(m7.ResetCalls == 1 && m7.UnprepareCalls == 1 && m7.FreeCount == 2 && m7.ClosedHandle, \"m7 write error cleanup\");",
      "  }",
      "  private static byte[] BuildDummyPcm() {",
      "    byte[] b = new byte[48];",
      "    System.Text.Encoding.ASCII.GetBytes(\"RIFF\").CopyTo(b, 0);",
      "    BitConverter.GetBytes(40U).CopyTo(b, 4);",
      "    System.Text.Encoding.ASCII.GetBytes(\"WAVEfmt \").CopyTo(b, 8);",
      "    BitConverter.GetBytes(16U).CopyTo(b, 16);",
      "    BitConverter.GetBytes((ushort)1).CopyTo(b, 20);",
      "    BitConverter.GetBytes((ushort)1).CopyTo(b, 22);",
      "    BitConverter.GetBytes(16000U).CopyTo(b, 24);",
      "    BitConverter.GetBytes(32000U).CopyTo(b, 28);",
      "    BitConverter.GetBytes((ushort)2).CopyTo(b, 32);",
      "    BitConverter.GetBytes((ushort)16).CopyTo(b, 34);",
      "    System.Text.Encoding.ASCII.GetBytes(\"data\").CopyTo(b, 36);",
      "    BitConverter.GetBytes(4U).CopyTo(b, 40);",
      "    return b;",
      "  }",
      "}",
      "\"@",
      "[WinMmTestHarness]::RunFailureMatrix()",
      "Add-Type -AssemblyName System.Web.Extensions",
      `$json = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${fixturesB64}'))`,
      "$items = (New-Object System.Web.Script.Serialization.JavaScriptSerializer).DeserializeObject($json)",
      "foreach ($item in $items) {",
      "  $bytes = [Convert]::FromBase64String($item['b64'])",
      "  $ok = $true",
      "  try { $null = [HiveWinMmPlay]::ParseWav($bytes) } catch { $ok = $false }",
      "  if ($ok -ne [bool]$item['expectValid']) {",
      "    throw (\"CSHARP_PARITY_MISMATCH name=\" + $item['name'] + \" expected=\" + $item['expectValid'] + \" actual=\" + $ok)",
      "  }",
      "}",
      "Write-Output 'WINMM_ALL_OK'",
    ].join("\n");

    const res = await runPowershellScript(harnessPs);
    expect(res.stderr).toBe("");
    expect(res.code).toBe(0);
    expect(res.stdout).toContain("WINMM_ALL_OK");
  });
});
