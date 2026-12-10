import { build, context } from "esbuild";
import * as fs from "node:fs";

const watch = process.argv.includes("--watch");
const production = process.argv.includes("--production");
const version = JSON.parse(fs.readFileSync("package.json", "utf8")).version;
const common = { bundle: true, minify: production, sourcemap: !production, logLevel: "info", define: { __VERSION__: JSON.stringify(version) } };
/** Native or Electron-provided modules: loaded from node_modules at run time, never bundled. */
const native = ["electron", "electron-updater", "@lydell/node-pty"];

const targets = [
  // The desktop app's main process.
  { entryPoints: ["src/app/main.ts"], outfile: "dist/app/main.js", platform: "node", format: "cjs", target: "node20", external: native },
  { entryPoints: ["src/app/preload.ts"], outfile: "dist/app/preload.js", platform: "node", format: "cjs", target: "node20", external: native },
  // The same app served to a browser: tests, and machines reached over SSH.
  { entryPoints: ["src/server.ts"], outfile: "dist/server.js", platform: "node", format: "cjs", target: "node20", external: native },
  // The window's UI. Split so the editor, the terminal and dictation load only when first used.
  {
    entryPoints: { main: "src/shell/main.ts" },
    outdir: "dist/shell",
    platform: "browser",
    format: "esm",
    target: "es2022",
    splitting: true,
    chunkNames: "chunks/[name]-[hash]",
    assetNames: "assets/[name]-[hash]",
    loader: { ".woff2": "file", ".wasm": "file", ".svg": "text" },
  },
  // Dictation's speech worker and audio worklet. They are started by address, and built apart from the
  // window's UI so that they share no code with it: nothing of theirs is loaded at startup.
  {
    entryPoints: { "voice-worker": "src/shell/voice-worker.ts", "voice-worklet": "src/shell/voice/worklet.ts" },
    outdir: "dist/shell",
    platform: "browser",
    format: "esm",
    target: "es2022",
    splitting: true,
    chunkNames: "chunks/[name]-[hash]",
  },
  // Injected into the previewed page.
  { entryPoints: ["src/overlay/index.ts"], outfile: "dist/overlay.js", platform: "browser", format: "iife", target: "es2020" },
  // Loaded by the app's bundler and by `next dev` itself.
  { entryPoints: ["src/stamp/loader.ts"], outfile: "dist/stamp/loader.cjs", platform: "node", format: "cjs", target: "node18", footer: { js: "module.exports = module.exports.default;" } },
  { entryPoints: ["src/stamp/preload.ts"], outfile: "dist/stamp/preload.cjs", platform: "node", format: "cjs", target: "node18" },
  // The preview loop on its own, for the end-to-end tests.
  { entryPoints: ["src/headless.ts"], outfile: "dist/headless.js", platform: "node", format: "cjs", target: "node20" },
];

const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7);
const name = (t) => t.outfile ?? t.outdir;
const selected = (only ? targets.filter((t) => name(t).includes(only)) : targets).filter((t) => Object.values(t.entryPoints).every((f) => fs.existsSync(f)));

if (!only && !watch) fs.rmSync("dist/shell", { recursive: true, force: true });
// The speech model's runtime is served by the app itself, so dictation never depends on a public CDN.
if (selected.some((t) => t.outdir === "dist/shell")) {
  fs.mkdirSync("dist/shell/ort", { recursive: true });
  for (const ext of ["mjs", "wasm"]) {
    const file = `ort-wasm-simd-threaded.asyncify.${ext}`;
    const from = `node_modules/onnxruntime-web/dist/${file}`;
    const to = `dist/shell/ort/${file}`;
    if (!fs.existsSync(to) || fs.statSync(to).size !== fs.statSync(from).size) fs.copyFileSync(from, to);
  }
}
if (watch) {
  for (const t of selected) await (await context({ ...common, ...t })).watch();
} else {
  await Promise.all(selected.map((t) => build({ ...common, ...t })));
}
