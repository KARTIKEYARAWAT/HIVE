import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import * as esbuild from "esbuild";

const isProduction = process.argv.includes("--production");
const isWatch = process.argv.includes("--watch");

mkdirSync(path.resolve("dist"), { recursive: true });

function copyWasmAssets() {
  const wasmOutDir = path.resolve("dist", "wasm");
  mkdirSync(wasmOutDir, { recursive: true });

  copyFileSync(
    path.resolve("node_modules", "web-tree-sitter", "tree-sitter.wasm"),
    path.join(wasmOutDir, "tree-sitter.wasm")
  );

  const grammarFiles = [
    "tree-sitter-javascript.wasm",
    "tree-sitter-typescript.wasm",
    "tree-sitter-tsx.wasm",
    "tree-sitter-java.wasm",
    "tree-sitter-python.wasm",
  ];

  for (const file of grammarFiles) {
    copyFileSync(
      path.resolve("node_modules", "@vscode", "tree-sitter-wasm", "wasm", file),
      path.join(wasmOutDir, file)
    );
  }

  copyFileSync(
    path.resolve("node_modules", "node-sqlite3-wasm", "dist", "node-sqlite3-wasm.wasm"),
    path.resolve("dist", "node-sqlite3-wasm.wasm")
  );

  const rgBinary = process.platform === "win32" ? "rg.exe" : "rg";
  const rgSrc = path.resolve(
    "node_modules",
    "@vscode",
    `ripgrep-${process.platform}-${process.arch}`,
    "bin",
    rgBinary
  );
  if (existsSync(rgSrc)) {
    const binOutDir = path.resolve("dist", "bin");
    mkdirSync(binOutDir, { recursive: true });
    copyFileSync(rgSrc, path.join(binOutDir, rgBinary));
  }
}

function buildCss() {
  const tailwindCli = path.resolve("node_modules/tailwindcss/lib/cli.js");
  const args = [
    tailwindCli,
    "-i",
    "src/webview/styles/index.css",
    "-o",
    "dist/webview.css",
    ...(isProduction ? ["--minify"] : []),
  ];

  const result = spawnSync(process.execPath, args, { stdio: "inherit" });

  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`Tailwind CSS build failed with exit code ${result.status ?? 1}`);
  }
}

/** @type {esbuild.BuildOptions} */
const extensionConfig = {
  entryPoints: ["src/extension.ts"],
  bundle: true,
  format: "cjs",
  minify: isProduction,
  sourcemap: !isProduction,
  sourcesContent: false,
  platform: "node",
  target: "node20",
  outfile: "dist/extension.js",
  external: ["vscode"],
  alias: {
    // Force CJS entry so esbuild does not bundle ESM `createRequire(import.meta.url)` into CJS.
    "web-tree-sitter": path.resolve("node_modules/web-tree-sitter/tree-sitter.cjs"),
  },
  logLevel: "info",
};

/** @type {esbuild.BuildOptions} */
const webviewConfig = {
  entryPoints: ["src/webview/index.tsx"],
  bundle: true,
  format: "iife",
  minify: isProduction,
  sourcemap: !isProduction,
  sourcesContent: false,
  platform: "browser",
  target: "es2022",
  outfile: "dist/webview.js",
  logLevel: "info",
};

async function run() {
  buildCss();
  copyWasmAssets();

  if (isWatch) {
    const [extCtx, webCtx] = await Promise.all([
      esbuild.context(extensionConfig),
      esbuild.context(webviewConfig),
    ]);
    await Promise.all([extCtx.watch(), webCtx.watch()]);
    console.log("[esbuild] Watching extension and webview...");
    return;
  }

  await Promise.all([
    esbuild.build(extensionConfig),
    esbuild.build(webviewConfig),
  ]);
}

run().catch((error) => {
  console.error("[esbuild] Build failed:", error);
  process.exit(1);
});
