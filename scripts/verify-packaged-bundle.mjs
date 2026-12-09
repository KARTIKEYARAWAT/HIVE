import fs from "node:fs";
import Module from "node:module";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

const rgBin = process.platform === "win32" ? "dist/bin/rg.exe" : "dist/bin/rg";

const requiredDistFiles = [
  "dist/extension.js",
  "dist/webview.js",
  "dist/webview.css",
  "dist/node-sqlite3-wasm.wasm",
  rgBin,
  "dist/wasm/tree-sitter.wasm",
  "dist/wasm/tree-sitter-javascript.wasm",
  "dist/wasm/tree-sitter-typescript.wasm",
  "dist/wasm/tree-sitter-tsx.wasm",
  "dist/wasm/tree-sitter-java.wasm",
  "dist/wasm/tree-sitter-python.wasm",
];

for (const rel of requiredDistFiles) {
  if (!fs.existsSync(path.resolve(rel))) {
    throw new Error(`Missing packaged build artifact: ${rel}`);
  }
}

const base = fs.mkdtempSync(path.join(os.tmpdir(), "HIVE Packaged Check (v3) #1 "));
const wsDir = path.join(base, "workspace with spaces");
const storageDir = path.join(base, "vscode-storage");
fs.mkdirSync(path.join(wsDir, "src"), { recursive: true });
fs.writeFileSync(path.join(wsDir, "src", "a.ts"), 'export function helloPkg(): string { return "ok"; }\n');
fs.writeFileSync(
  path.join(wsDir, "src", "b.ts"),
  'import { helloPkg } from "./a";\nexport const run = () => helloPkg();\n'
);

const registeredCommands = new Map();
const logs = [];
const mockVscode = {
  ProgressLocation: { Window: 10 },
  Uri: {
    file: (p) => ({ scheme: "file", fsPath: p, toString: () => p }),
    joinPath: (u, ...segs) => {
      const p = path.join(u.fsPath, ...segs);
      return { scheme: "file", fsPath: p, toString: () => p };
    },
  },
  window: {
    createOutputChannel: () => ({
      appendLine: (line) => logs.push(line),
      show: () => {},
      dispose: () => {},
    }),
    registerWebviewViewProvider: () => ({ dispose: () => {} }),
    showErrorMessage: async () => undefined,
    withProgress: async (_opts, task) =>
      task(
        { report: () => {} },
        {
          isCancellationRequested: false,
          onCancellationRequested: () => ({ dispose: () => {} }),
        }
      ),
  },
  commands: {
    registerCommand: (id, fn) => {
      registeredCommands.set(id, fn);
      return { dispose: () => {} };
    },
    executeCommand: async (id) => registeredCommands.get(id)?.(),
  },
  workspace: {
    name: "PackagedSmokeWorkspace",
    workspaceFolders: [{ name: "SmokeRepo", uri: { scheme: "file", fsPath: wsDir } }],
    getConfiguration: () => ({ get: () => undefined }),
    createFileSystemWatcher: () => ({
      onDidCreate: () => ({ dispose: () => {} }),
      onDidChange: () => ({ dispose: () => {} }),
      onDidDelete: () => ({ dispose: () => {} }),
      dispose: () => {},
    }),
    onDidRenameFiles: () => ({ dispose: () => {} }),
    onDidChangeConfiguration: () => ({ dispose: () => {} }),
    onDidChangeWorkspaceFolders: () => ({ dispose: () => {} }),
  },
};

const origLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === "vscode") {
    return mockVscode;
  }
  return origLoad.call(this, request, parent, isMain);
};

async function main() {
  try {
    const ext = require(path.resolve("dist/extension.js"));
    const context = {
      subscriptions: [],
      extensionUri: { fsPath: process.cwd() },
      storageUri: { fsPath: storageDir },
      extension: { packageJSON: { version: "0.1.0" } },
    };

    ext.activate(context);
    await registeredCommands.get("hive.scanWorkspace")();
    await new Promise((resolve) => setTimeout(resolve, 400));
    await ext.deactivate();

    const dbFile = path.join(storageDir, "hive-index.sqlite");
    if (!fs.existsSync(dbFile)) {
      throw new Error("Packaged extension did not persist hive-index.sqlite.");
    }

    const { Database } = require("node-sqlite3-wasm");
    const db = new Database(dbFile, { fileMustExist: true, readOnly: true });
    try {
      const fileCount = Number(db.all("SELECT COUNT(*) AS cnt FROM files")[0]?.cnt ?? 0);
      const symCount = Number(db.all("SELECT COUNT(*) AS cnt FROM symbols")[0]?.cnt ?? 0);
      const confirmedXref = Number(
        db.all(
          "SELECT COUNT(*) AS cnt FROM relationships WHERE relationship_type = 'calls' AND resolution_status = 'confirmed'"
        )[0]?.cnt ?? 0
      );

      if (fileCount !== 2 || symCount !== 2 || confirmedXref !== 1) {
        throw new Error(
          `Unexpected packaged verification counts: files=${fileCount}, symbols=${symCount}, confirmedXref=${confirmedXref}`
        );
      }
      const errors = logs.filter((line) => line.includes("[ERROR]"));
      if (errors.length > 0) {
        throw new Error(`Packaged extension logged errors:\n${errors.join("\n")}`);
      }

      console.log(
        `[verify-packaged-bundle] OK: files=${fileCount}, symbols=${symCount}, confirmedXref=${confirmedXref}`
      );
    } finally {
      db.close();
    }
  } finally {
    Module._load = origLoad;
    fs.rmSync(base, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error("[verify-packaged-bundle] FAILED:", error);
  process.exit(1);
});
