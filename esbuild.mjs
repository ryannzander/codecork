import { build, context } from "esbuild";

const watch = process.argv.includes("--watch");
const production = process.argv.includes("--production");
const common = { bundle: true, minify: production, sourcemap: !production, logLevel: "info" };

const targets = [
  // Extension host.
  { entryPoints: ["src/extension.ts"], outfile: "dist/extension.js", platform: "node", format: "cjs", target: "node20", external: ["vscode"] },
  // Injected into the previewed page.
  { entryPoints: ["src/overlay/index.ts"], outfile: "dist/overlay.js", platform: "browser", format: "iife", target: "es2020" },
  // The shell webview: chat, preview and everything around them.
  { entryPoints: ["src/shell/index.ts"], outfile: "dist/shell.js", platform: "browser", format: "iife", target: "es2022", loader: { ".css": "text" } },
  // Loaded by the app's bundler and by `next dev` itself.
  { entryPoints: ["src/stamp/loader.ts"], outfile: "dist/stamp/loader.cjs", platform: "node", format: "cjs", target: "node18", footer: { js: "module.exports = module.exports.default;" } },
  { entryPoints: ["src/stamp/preload.ts"], outfile: "dist/stamp/preload.cjs", platform: "node", format: "cjs", target: "node18" },
  // Headless host for end-to-end tests and for running without VS Code.
  { entryPoints: ["src/headless.ts"], outfile: "dist/headless.js", platform: "node", format: "cjs", target: "node20" },
];

const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7);
const selected = only ? targets.filter((t) => t.outfile.includes(only)) : targets;

if (watch) {
  for (const t of selected) await (await context({ ...common, ...t })).watch();
} else {
  await Promise.all(selected.map((t) => build({ ...common, ...t })));
}
