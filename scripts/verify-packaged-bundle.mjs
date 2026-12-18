import fs from "node:fs";
import Module from "node:module";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { clearTimeout, setTimeout } from "node:timers";

const require = createRequire(import.meta.url);

const platformKey = `${process.platform}-${process.arch}`;
const rgFile = process.platform === "win32" ? "rg.exe" : "rg";
const rgBin = `dist/bin/${rgFile}`;
const rgPlatformBin = `dist/bin/${platformKey}/${rgFile}`;

const requiredDistFiles = [
  "dist/extension.js",
  "dist/adk-sidecar.mjs",
  "dist/webview.js",
  "dist/webview.css",
  "dist/node-sqlite3-wasm.wasm",
  "dist/bin/.target",
  rgBin,
  rgPlatformBin,
  "dist/wasm/tree-sitter.wasm",
  "dist/wasm/tree-sitter-javascript.wasm",
  "dist/wasm/tree-sitter-typescript.wasm",
  "dist/wasm/tree-sitter-tsx.wasm",
  "dist/wasm/tree-sitter-java.wasm",
  "dist/wasm/tree-sitter-python.wasm",
  "dist/voice/moonshine-wasm/index.js",
  "dist/voice/moonshine-wasm/moonshine.mjs",
  "dist/voice/moonshine-wasm/moonshine.wasm",
];

for (const rel of requiredDistFiles) {
  const full = path.resolve(rel);
  if (!fs.existsSync(full)) {
    throw new Error(`Missing packaged build artifact: ${rel}`);
  }
}

if (process.platform !== "win32") {
  fs.accessSync(path.resolve(rgBin), fs.constants.X_OK);
  fs.accessSync(path.resolve(rgPlatformBin), fs.constants.X_OK);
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
let viewProvider;
let receiveMessageHandler;
const postedMessages = [];
const postListeners = [];

function waitForPostedMessage(predicate, timeoutMs = 4000) {
  const existing = postedMessages.find(predicate);
  if (existing !== undefined) {
    return Promise.resolve(existing);
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new Error(
          `Timed out after ${timeoutMs}ms waiting for expected webview postMessage. Seen: ${JSON.stringify(postedMessages)}`
        )
      );
    }, timeoutMs);
    const handler = (msg) => {
      if (predicate(msg)) {
        clearTimeout(timer);
        resolve(msg);
      }
    };
    postListeners.push(handler);
  });
}

const mockVscode = {
  ProgressLocation: { Window: 10 },
  TextEditorRevealType: { Default: 0, InCenter: 2 },
  Position: class {
    constructor(line, character) {
      this.line = line;
      this.character = character;
    }
  },
  Range: class {
    constructor(start, end) {
      this.start = start;
      this.end = end;
    }
  },
  Selection: class {
    constructor(anchor, active) {
      this.start = anchor;
      this.end = active;
    }
  },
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
    registerWebviewViewProvider: (_viewId, provider) => {
      viewProvider = provider;
      return { dispose: () => {} };
    },
    showTextDocument: async (doc, opts) => ({
      document: doc,
      selection: opts?.selection,
      revealRange: () => {},
    }),
    showQuickPick: async () => undefined,
    showWarningMessage: async () => undefined,
    showErrorMessage: async () => undefined,
    showInformationMessage: async () => undefined,
    showInputBox: async () => "helloPkg",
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
    openTextDocument: async (uri) => {
      const text = fs.readFileSync(uri.fsPath, "utf8");
      const lines = text.split(/\r?\n/);
      return {
        uri,
        lineCount: lines.length,
        lineAt: (idx) => ({ text: lines[idx] ?? "" }),
      };
    },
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

function createFakeWebviewView() {
  return {
    visible: true,
    onDidDispose: () => ({ dispose: () => {} }),
    onDidChangeVisibility: () => ({ dispose: () => {} }),
    show: () => {},
    webview: {
      options: {},
      html: "",
      cspSource: "https://test-csp.vscode-cdn.net",
      asWebviewUri: (uri) => ({ toString: () => `https://file+.vscode-resource.vscode-cdn.net${uri.fsPath}` }),
      onDidReceiveMessage: (handler) => {
        receiveMessageHandler = handler;
        return { dispose: () => {} };
      },
      postMessage: async (msg) => {
        postedMessages.push(msg);
        for (const listener of [...postListeners]) {
          listener(msg);
        }
        return true;
      },
    },
  };
}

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
    const expectedCommands = [
      "hive.openView",
      "hive.refreshStatus",
      "hive.showLogs",
      "hive.openSettings",
      "hive.scanWorkspace",
      "hive.cancelScan",
      "hive.searchCode",
      "hive.navigateToSymbol",
      "hive.investigate",
      "hive.newConversation",
      "hive.switchPersonality",
      "hive.toggleVoiceCapture",
      "hive.stopVoice",
      "hive.resumeInvestigation",
      "hive.clearMemoryHistory",
      "hive.traceFeature",
      "hive.analyzeImpact",
    ];
    for (const cmd of expectedCommands) {
      if (!registeredCommands.has(cmd)) {
        throw new Error(`Expected VS Code command "${cmd}" was not registered.`);
      }
    }

    const fakeView = createFakeWebviewView();
    viewProvider.resolveWebviewView(fakeView);
    if (
      !fakeView.webview.html.includes("default-src 'none'") ||
      !fakeView.webview.html.includes("media-src blob:") ||
      !fakeView.webview.html.includes("webview.js") ||
      !fakeView.webview.html.includes("webview.css")
    ) {
      throw new Error("Packaged Webview HTML missing expected CSP or bundled script/style references.");
    }

    // Verify invalid/malformed bridge messages are rejected gracefully via error:protocol
    const invalidMsgPromise = waitForPostedMessage((m) => m.type === "error:protocol");
    receiveMessageHandler({ protocolVersion: 999, type: "retrieval:search" });
    const invalidReply = await invalidMsgPromise;
    if (invalidReply.payload.code !== "INVALID_MESSAGE") {
      throw new Error(`Expected INVALID_MESSAGE for malformed payload, got ${invalidReply.payload.code}`);
    }

    await registeredCommands.get("hive.scanWorkspace")();

    const search1Promise = waitForPostedMessage(
      (m) => m.type === "retrieval:result" && m.payload.query === "helloPkg"
    );
    receiveMessageHandler({
      protocolVersion: 1,
      type: "retrieval:search",
      payload: { query: "helloPkg" },
    });
    const search1 = await search1Promise;

    const search2Promise = waitForPostedMessage(
      (m) => m.type === "retrieval:result" && m.payload.query === "CompletelyMissingSymbol999"
    );
    receiveMessageHandler({
      protocolVersion: 1,
      type: "retrieval:search",
      payload: { query: "CompletelyMissingSymbol999" },
    });
    const search2 = await search2Promise;

    await registeredCommands.get("hive.searchCode")();

    if (!search1.payload.evidence.some((e) => e.relativePath === "src/a.ts")) {
      throw new Error("Packaged retrieval:search did not return src/a.ts for helloPkg.");
    }
    if (!search2.payload.insufficientEvidence) {
      throw new Error("Packaged negative search did not mark insufficientEvidence=true.");
    }
    if (!logs.some((line) => line.includes("HIVE Retrieval Context") && line.includes("src/a.ts"))) {
      throw new Error("hive.searchCode command did not append formatted retrieval context to OutputChannel.");
    }

    const navPromise = waitForPostedMessage((m) => m.type === "navigation:result");
    const firstEv = search1.payload.evidence[0];
    receiveMessageHandler({
      protocolVersion: 1,
      type: "navigation:open",
      payload: {
        ...(firstEv.rootId !== undefined ? { rootId: firstEv.rootId } : {}),
        rootName: firstEv.rootName,
        relativePath: firstEv.relativePath,
        startLine: firstEv.startLine,
        endLine: firstEv.endLine,
        symbolName: firstEv.symbolName,
      },
    });
    const navRes = await navPromise;
    if (!navRes.payload.ok || navRes.payload.relativePath !== "src/a.ts") {
      throw new Error(`Packaged navigation:open failed: ${JSON.stringify(navRes.payload)}`);
    }

    await ext.deactivate();

    // Simulate extension restart against same storageUri and verify retrieval still succeeds immediately
    postedMessages.length = 0;
    postListeners.length = 0;
    ext.activate(context);
    viewProvider.resolveWebviewView(createFakeWebviewView());
    const restartPromise = waitForPostedMessage(
      (m) => m.type === "retrieval:result" && m.payload.query === "helloPkg"
    );
    receiveMessageHandler({
      protocolVersion: 1,
      type: "retrieval:search",
      payload: { query: "helloPkg" },
    });
    const afterRestartResult = await restartPromise;
    if (!afterRestartResult.payload.evidence.some((e) => e.relativePath === "src/a.ts")) {
      throw new Error("Packaged retrieval failed after simulated restart from persisted SQLite DB.");
    }

    const agentPromise = waitForPostedMessage(
      (m) => m.type === "agent:state" && m.payload.status === "completed" && m.payload.query === "helloPkg"
    );
    receiveMessageHandler({
      protocolVersion: 1,
      type: "agent:investigate",
      payload: { query: "helloPkg", mode: "search" },
    });
    const agentOut = await agentPromise;
    if (!agentOut.payload.evidence.some((e) => e.relativePath === "src/a.ts")) {
      throw new Error("Packaged agent:investigate deterministic search did not return src/a.ts.");
    }

    const convNewPromise = waitForPostedMessage(
      (m) => m.type === "conversation:state" && m.payload.session.title === "Pkg Session"
    );
    receiveMessageHandler({
      protocolVersion: 1,
      type: "conversation:newSession",
      payload: { title: "Pkg Session" },
    });
    const convNew = await convNewPromise;
    const convSendPromise = waitForPostedMessage(
      (m) =>
        m.type === "conversation:state" &&
        m.payload.session.sessionId === convNew.payload.session.sessionId &&
        !m.payload.session.isRunning &&
        m.payload.session.messages.some(
          (msg) => msg.role === "assistant" && msg.status === "completed"
        )
    );
    receiveMessageHandler({
      protocolVersion: 1,
      type: "conversation:send",
      payload: {
        query: "helloPkg",
        mode: "search",
        sessionId: convNew.payload.session.sessionId,
      },
    });
    const convSent = await convSendPromise;
    if (!convSent.payload.session.pinnedFiles.some((f) => f.relativePath === "src/a.ts")) {
      throw new Error("Packaged conversation:send search turn did not pin src/a.ts.");
    }

    const voiceStatePromise = waitForPostedMessage((m) => m.type === "voice:state");
    receiveMessageHandler({ protocolVersion: 1, type: "voice:getState" });
    const voiceState = await voiceStatePromise;
    if (voiceState.payload.status !== "idle") {
      throw new Error(`Unexpected packaged initial voice state: ${voiceState.payload.status}`);
    }

    const memPromise = waitForPostedMessage(
      (m) => m.type === "memory:state" && m.payload.notes.some((n) => n.title === "Packaged Rule")
    );
    receiveMessageHandler({
      protocolVersion: 1,
      type: "memory:addNote",
      payload: { title: "Packaged Rule", content: "Keep SQLite v5 verified." },
    });
    await memPromise;

    const invRecordPromise = waitForPostedMessage(
      (m) => m.type === "memory:state" && m.payload.investigations.length > 0
    );
    const savedMem = await invRecordPromise;
    const invId = savedMem.payload.investigations[0]?.id;
    if (!invId) {
      throw new Error("Packaged investigation memory record was not stored.");
    }
    const resumePromise = waitForPostedMessage(
      (m) => m.type === "memory:resumed" && m.payload.ok === true && m.payload.workspaceMatched === true
    );
    receiveMessageHandler({
      protocolVersion: 1,
      type: "memory:resumeInvestigation",
      payload: { investigationId: invId },
    });
    const resumedMem = await resumePromise;
    if (resumedMem.payload.validSources.length === 0) {
      throw new Error("Packaged investigation resume did not validate stored local source.");
    }

    const impactPromise = waitForPostedMessage(
      (m) => m.type === "analysis:changeImpactResult" && m.payload.targetSymbol === "helloPkg"
    );
    receiveMessageHandler({
      protocolVersion: 1,
      type: "analysis:changeImpact",
      payload: { symbolName: "helloPkg" },
    });
    const impactRes = await impactPromise;
    if (!impactRes.payload.targetFiles.some((p) => p.includes("src/a.ts"))) {
      throw new Error("Packaged analysis:changeImpact did not resolve src/a.ts for helloPkg.");
    }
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
      const memInvCount = Number(db.all("SELECT COUNT(*) AS cnt FROM investigations")[0]?.cnt ?? 0);
      const memNoteCount = Number(db.all("SELECT COUNT(*) AS cnt FROM memory_notes")[0]?.cnt ?? 0);

      if (fileCount !== 2 || symCount !== 2 || confirmedXref !== 1 || memInvCount < 1 || memNoteCount !== 1) {
        throw new Error(
          `Unexpected packaged verification counts: files=${fileCount}, symbols=${symCount}, confirmedXref=${confirmedXref}, memInv=${memInvCount}, memNotes=${memNoteCount}`
        );
      }
      const errors = logs.filter((line) => line.includes("[ERROR]"));
      if (errors.length > 0) {
        throw new Error(`Packaged extension logged errors:\n${errors.join("\n")}`);
      }

      const targetMarker = fs.readFileSync(path.resolve("dist/bin/.target"), "utf8").trim();
      console.log(
        `[verify-packaged-bundle] OK: platform=${platformKey}, target=${targetMarker}, rg=${rgPlatformBin}, commands=${expectedCommands.length}, files=${fileCount}, symbols=${symCount}, confirmedXref=${confirmedXref}, bridgeSearches=3, navVerified=true, restartPersisted=true`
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
