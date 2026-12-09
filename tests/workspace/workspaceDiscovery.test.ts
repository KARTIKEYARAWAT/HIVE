import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SCANNER_SETTINGS } from "../../src/config/settings.js";
import { createLogger } from "../../src/logging/logger.js";
import { ScanCancellationTokenSource } from "../../src/workspace/cancellation.js";
import {
  nodeFileSystemAdapter,
  type FileSystemAdapter,
} from "../../src/workspace/fileMetadata.js";
import { discoverWorkspaceFiles } from "../../src/workspace/workspaceDiscovery.js";

const tempDirs: string[] = [];

async function createTempWorkspace(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeTempFile(root: string, relPath: string, content: string | Buffer): Promise<string> {
  const fullPath = path.join(root, relPath);
  await fs.mkdir(path.dirname(fullPath), { recursive: true });
  await fs.writeFile(fullPath, content);
  return fullPath;
}

function createSilentLogger() {
  return createLogger("test-discovery", { write: () => undefined }, "debug");
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0, tempDirs.length).map((dir) =>
      fs.rm(dir, { recursive: true, force: true })
    )
  );
});

describe("discoverWorkspaceFiles", () => {
  it("handles an empty workspace cleanly", async () => {
    const emptyDir = await createTempWorkspace("hive-empty-");
    const result = await discoverWorkspaceFiles({
      roots: [{ id: "r1", name: "Empty", rootPath: emptyDir }],
      settings: DEFAULT_SCANNER_SETTINGS,
      logger: createSilentLogger(),
    });

    expect(result.cancelled).toBe(false);
    expect(result.state).toBe("ready");
    expect(result.files).toEqual([]);
    expect(result.metrics.filesDiscovered).toBe(0);
    expect(result.metrics.filesProcessed).toBe(0);
    expect(result.metrics.errors).toEqual([]);
  });

  it("handles no roots configured", async () => {
    const result = await discoverWorkspaceFiles({
      roots: [],
      settings: DEFAULT_SCANNER_SETTINGS,
      logger: createSilentLogger(),
    });

    expect(result.files).toEqual([]);
    expect(result.summary.filesProcessed).toBe(0);
  });

  it("discovers single-root nested files and excludes generated, unsupported, binary, sensitive, and oversized files", async () => {
    const root = await createTempWorkspace("hive-single-");

    await writeTempFile(root, "src/index.ts", "export const x = 1;\n");
    await writeTempFile(root, "src/ui/App.tsx", "export const App = () => null;\n");
    await writeTempFile(root, "src/legacy/helper.js", "module.exports = {};\n");
    await writeTempFile(root, "src/legacy/Card.jsx", "export function Card() { return null; }\n");
    await writeTempFile(root, "scripts/analyze.py", "def run():\n  return 1\n");
    await writeTempFile(root, "backend/Service.java", "class Service {}\n");

    // Excluded directories
    await writeTempFile(root, "node_modules/pkg/index.js", "export default 1;\n");
    await writeTempFile(root, "dist/bundle.js", "console.log(1);\n");
    await writeTempFile(root, "build/out.ts", "export {};\n");
    await writeTempFile(root, "target/Main.java", "class Main {}\n");
    await writeTempFile(root, ".git/hooks/pre-commit.py", "print(1)\n");
    await writeTempFile(root, "vendor/lib.js", "var a = 1;\n");
    await writeTempFile(root, "coverage/report.js", "var b = 2;\n");
    await writeTempFile(root, ".venv/lib/site.py", "x = 1\n");

    // Unsupported and binary files
    await writeTempFile(root, "README.md", "# Docs\n");
    await writeTempFile(root, "assets/icon.png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]));
    await writeTempFile(root, "src/compiled.js", Buffer.from([0x00, 0x01, 0x02, 0x03]));

    // Sensitive files (must never be read)
    const envPath = await writeTempFile(root, ".env", "API_KEY=secret\n");
    const envLocalPath = await writeTempFile(root, ".env.local", "SECRET=123\n");
    const pemPath = await writeTempFile(root, "certs/private.pem", "PRIVATE KEY\n");
    const credPath = await writeTempFile(root, "config/credentials.json", '{"token":"abc"}\n');
    const secretCodePath = await writeTempFile(root, "secrets/tokens.ts", "export const k = 'x';\n");

    // Oversized file (> 1 KB limit in test)
    const largePath = await writeTempFile(root, "src/huge.ts", "a".repeat(2048));

    const readHeaderSpy = vi.spyOn(nodeFileSystemAdapter, "readHeader");

    const result = await discoverWorkspaceFiles({
      roots: [{ id: "main", name: "MainRepo", rootPath: root }],
      settings: { ...DEFAULT_SCANNER_SETTINGS, maxFileSizeKb: 1 },
      logger: createSilentLogger(),
    });

    expect(result.cancelled).toBe(false);
    expect(result.files.map((f) => f.relativePath)).toEqual([
      "backend/Service.java",
      "scripts/analyze.py",
      "src/index.ts",
      "src/legacy/Card.jsx",
      "src/legacy/helper.js",
      "src/ui/App.tsx",
    ]);

    expect(result.summary.languageCounts).toEqual({
      typescript: 1,
      tsx: 1,
      javascript: 1,
      jsx: 1,
      python: 1,
      java: 1,
    });
    expect(result.metrics.sensitiveExcluded).toBe(5);
    expect(result.metrics.oversizedExcluded).toBe(1);
    expect(result.metrics.binaryExcluded).toBe(2); // icon.png + compiled.js (NUL bytes)
    expect(result.metrics.unsupportedExcluded).toBe(1); // README.md

    const readPaths = readHeaderSpy.mock.calls.map((call) => call[0]);
    for (const forbidden of [envPath, envLocalPath, pemPath, credPath, secretCodePath, largePath]) {
      expect(readPaths).not.toContain(forbidden);
    }

    // Re-running with previousFiles skips unchanged file header reads
    readHeaderSpy.mockClear();
    const prevMap = new Map(result.files.map((f) => [f.absolutePath, f]));
    const secondRun = await discoverWorkspaceFiles({
      roots: [{ id: "main", name: "MainRepo", rootPath: root }],
      settings: { ...DEFAULT_SCANNER_SETTINGS, maxFileSizeKb: 1 },
      previousFiles: prevMap,
      logger: createSilentLogger(),
    });

    expect(secondRun.metrics.skippedUnchanged).toBe(6);
    const secondRunReadPaths = readHeaderSpy.mock.calls.map((call) => call[0]);
    for (const cached of result.files) {
      expect(secondRunReadPaths).not.toContain(cached.absolutePath);
    }
  });

  it("discovers files across multi-root workspaces", async () => {
    const rootA = await createTempWorkspace("hive-multi-a-");
    const rootB = await createTempWorkspace("hive-multi-b-");

    await writeTempFile(rootA, "src/server.ts", "export const port = 3000;\n");
    await writeTempFile(rootB, "ml/train.py", "print('train')\n");

    const result = await discoverWorkspaceFiles({
      roots: [
        { id: "a", name: "Backend", rootPath: rootA },
        { id: "b", name: "ML", rootPath: rootB },
      ],
      settings: DEFAULT_SCANNER_SETTINGS,
      logger: createSilentLogger(),
    });

    expect(result.files).toHaveLength(2);
    expect(result.files.map((f) => `${f.rootName}:${f.relativePath}`)).toEqual([
      "Backend:src/server.ts",
      "ML:ml/train.py",
    ]);
  });

  it("supports cancellation mid-scan", async () => {
    const root = await createTempWorkspace("hive-cancel-");
    for (let i = 0; i < 10; i += 1) {
      await writeTempFile(root, `src/file${i}.ts`, `export const v${i} = ${i};\n`);
    }

    const tokenSource = new ScanCancellationTokenSource();
    const result = await discoverWorkspaceFiles({
      roots: [{ id: "c", name: "CancelRepo", rootPath: root }],
      settings: { ...DEFAULT_SCANNER_SETTINGS, concurrency: 1 },
      cancellationToken: tokenSource.token,
      onProgress: (progress) => {
        if (progress.filesProcessed >= 1) {
          tokenSource.cancel();
        }
      },
      logger: createSilentLogger(),
    });

    expect(result.cancelled).toBe(true);
    expect(result.state).toBe("cancelled");
  });

  it("recovers from permission errors on directories and files without aborting the scan", async () => {
    const root = await createTempWorkspace("hive-perm-");
    const okFile = await writeTempFile(root, "src/ok.ts", "export const ok = true;\n");
    const lockedFile = await writeTempFile(root, "src/locked.ts", "export const locked = true;\n");
    const lockedDir = path.join(root, "restricted");
    await fs.mkdir(lockedDir, { recursive: true });

    const failingFs: FileSystemAdapter = {
      async readdir(dirPath) {
        if (path.resolve(dirPath) === path.resolve(lockedDir)) {
          const err = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
          throw err;
        }
        return nodeFileSystemAdapter.readdir(dirPath);
      },
      async lstat(targetPath) {
        if (path.resolve(targetPath) === path.resolve(lockedFile)) {
          const err = Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
          throw err;
        }
        return nodeFileSystemAdapter.lstat(targetPath);
      },
      readHeader: nodeFileSystemAdapter.readHeader,
    };

    const result = await discoverWorkspaceFiles({
      roots: [{ id: "p", name: "PermRepo", rootPath: root }],
      settings: DEFAULT_SCANNER_SETTINGS,
      logger: createSilentLogger(),
      fsAdapter: failingFs,
    });

    expect(result.cancelled).toBe(false);
    expect(result.files.map((f) => f.absolutePath)).toEqual([path.resolve(okFile)]);
    expect(result.metrics.errors).toHaveLength(2);
    expect(result.metrics.errors.map((e) => e.code).sort()).toEqual(["EACCES", "EPERM"]);
  });
});
