import * as fs from "node:fs";
import path from "node:path";
import * as esbuild from "esbuild";

let builtOnce = false;

/**
 * Ensures `dist/adk-sidecar.mjs` is present when running tests on a clean checkout prior to `npm run build`.
 */
export async function ensureAdkSidecarBuilt(): Promise<void> {
  const outPath = path.resolve("dist", "adk-sidecar.mjs");
  if (builtOnce || fs.existsSync(outPath)) {
    builtOnce = true;
    return;
  }
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const tmpPath = path.resolve("dist", `.adk-sidecar.${process.pid}.${Date.now()}.tmp.mjs`);
  await esbuild.build({
    entryPoints: [path.resolve("src/agent/adkSidecarEntry.ts")],
    bundle: true,
    format: "esm",
    minify: false,
    platform: "node",
    target: "node20",
    outfile: tmpPath,
    banner: {
      js: "import { createRequire as __hiveSidecarCreateRequire } from 'node:module'; const require = __hiveSidecarCreateRequire(import.meta.url);",
    },
    logLevel: "silent",
  });
  if (!fs.existsSync(outPath)) {
    try {
      fs.renameSync(tmpPath, outPath);
    } catch {
      // Another worker won the race; clean up our temp build artifact.
    }
  }
  if (fs.existsSync(tmpPath)) {
    fs.rmSync(tmpPath, { force: true });
  }
  builtOnce = true;
}
