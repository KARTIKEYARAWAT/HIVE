import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import * as esbuild from "esbuild";

const isProduction = process.argv.includes("--production");
const isWatch = process.argv.includes("--watch");
const targetArg = process.argv.find((arg) => arg.startsWith("--target="));
const explicitTarget = targetArg?.slice("--target=".length).trim() || process.env.HIVE_TARGET_PLATFORM?.trim() || null;
const targetPlatform = explicitTarget ?? `${process.platform}-${process.arch}`;

mkdirSync(path.resolve("dist"), { recursive: true });

function copyExecutable(src, dest, isWindowsBinary) {
  copyFileSync(src, dest);
  if (!isWindowsBinary) {
    try {
      chmodSync(dest, 0o755);
    } catch {
      // Windows hosts do not apply POSIX +x bits when cross-staging POSIX binaries.
    }
  }
}

function copyRipgrepAssets() {
  const vscodeModulesDir = path.resolve("node_modules", "@vscode");
  const targetIsWin = targetPlatform.startsWith("win32-");
  const targetBinary = targetIsWin ? "rg.exe" : "rg";
  const targetSrc = path.join(vscodeModulesDir, `ripgrep-${targetPlatform}`, "bin", targetBinary);

  if (!existsSync(targetSrc)) {
    const reason =
      explicitTarget !== null
        ? `Requested Ripgrep target "@vscode/ripgrep-${targetPlatform}" was not found at ${targetSrc}.`
        : `Required host Ripgrep binary "@vscode/ripgrep-${targetPlatform}" was not found at ${targetSrc}.`;
    throw new Error(`${reason} Reinstall dependencies with optionalDependencies enabled for "${targetPlatform}".`);
  }

  const binOutDir = path.resolve("dist", "bin");
  mkdirSync(binOutDir, { recursive: true });

  const bundledTargets = [];
  if (existsSync(vscodeModulesDir)) {
    const entries = readdirSync(vscodeModulesDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith("ripgrep-")) {
        continue;
      }
      const platformArch = entry.name.slice("ripgrep-".length);
      const isWin = platformArch.startsWith("win32-");
      const binaryName = isWin ? "rg.exe" : "rg";
      const src = path.join(vscodeModulesDir, entry.name, "bin", binaryName);
      if (!existsSync(src)) {
        continue;
      }
      const platformOutDir = path.join(binOutDir, platformArch);
      mkdirSync(platformOutDir, { recursive: true });
      copyExecutable(src, path.join(platformOutDir, binaryName), isWin);
      bundledTargets.push(platformArch);
    }
  }

  copyExecutable(targetSrc, path.join(binOutDir, targetBinary), targetIsWin);
  writeFileSync(path.join(binOutDir, ".target"), `${targetPlatform}\n`, "utf8");
  console.log(`[esbuild] Bundled Ripgrep binaries for targets: ${bundledTargets.join(", ")} (primary=${targetPlatform})`);
}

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

  copyMoonshineAssets();
  copyRipgrepAssets();
}

function copyMoonshineAssets() {
  const srcDir = path.resolve("node_modules", "@moonshine-ai", "moonshine-wasm", "dist");
  const outDir = path.resolve("dist", "voice", "moonshine-wasm");
  if (!existsSync(srcDir)) {
    throw new Error(`Missing @moonshine-ai/moonshine-wasm dist directory at ${srcDir}`);
  }
  mkdirSync(outDir, { recursive: true });
  const entries = readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }
    if (
      entry.name.endsWith(".js") ||
      entry.name.endsWith(".mjs") ||
      entry.name.endsWith(".wasm")
    ) {
      copyFileSync(path.join(srcDir, entry.name), path.join(outDir, entry.name));
    }
  }
  copyFileSync(
    path.resolve("node_modules", "@moonshine-ai", "moonshine-wasm", "package.json"),
    path.resolve("dist", "voice", "moonshine-wasm-package.json")
  );
  // Ensure Node treats dist/voice/moonshine-wasm/ explicitly as ESM when imported dynamically from CJS dist/extension.js.
  writeFileSync(
    path.join(outDir, "package.json"),
    `${JSON.stringify({ name: "@moonshine-ai/moonshine-wasm-runtime", type: "module" }, null, 2)}\n`,
    "utf8"
  );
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

/** @type {esbuild.BuildOptions} */
const sidecarConfig = {
  entryPoints: ["src/agent/adkSidecarEntry.ts"],
  bundle: true,
  format: "esm",
  minify: isProduction,
  sourcemap: !isProduction,
  sourcesContent: false,
  platform: "node",
  target: "node20",
  outfile: "dist/adk-sidecar.mjs",
  banner: {
    // Allow CJS sub-dependencies inside the isolated ESM ADK sidecar without modifying dist/extension.js.
    js: "import { createRequire as __hiveSidecarCreateRequire } from 'node:module'; const require = __hiveSidecarCreateRequire(import.meta.url);",
  },
  logLevel: "info",
};

async function run() {
  buildCss();
  copyWasmAssets();

  if (isWatch) {
    const [extCtx, webCtx, sidecarCtx] = await Promise.all([
      esbuild.context(extensionConfig),
      esbuild.context(webviewConfig),
      esbuild.context(sidecarConfig),
    ]);
    await Promise.all([extCtx.watch(), webCtx.watch(), sidecarCtx.watch()]);
    console.log("[esbuild] Watching extension, webview, and ADK sidecar...");
    return;
  }

  await Promise.all([
    esbuild.build(extensionConfig),
    esbuild.build(webviewConfig),
    esbuild.build(sidecarConfig),
  ]);
}

run().catch((error) => {
  console.error("[esbuild] Build failed:", error);
  process.exit(1);
});
