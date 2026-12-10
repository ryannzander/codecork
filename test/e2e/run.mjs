/**
 * End-to-end check of the real loop, with the real Claude Code CLI:
 * next dev (stamped) -> proxy + overlay -> box select in Chromium -> Claude -> edit on disk -> Fast Refresh.
 *
 *   npm run build && npm run test:e2e            (Turbopack)
 *   npm run test:e2e -- --webpack
 *
 * Needs a logged-in `claude` and uses a little of its quota. Source files in
 * examples/next-app are restored afterwards.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const app = path.join(repo, "examples/next-app");
const webpack = process.argv.includes("--webpack");
const NEXT_PORT = 3207;
const sources = ["app/page.tsx", "components/ui/button.tsx", "components/navbar.tsx", "components/counter.tsx", "app/layout.tsx"];
const originals = new Map(sources.map((f) => [f, fs.readFileSync(path.join(app, f), "utf8")]));
const children = [];
const results = [];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const record = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
};

function start(cmd, args, opts, ready) {
  const child = spawn(cmd, args, { ...opts, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let out = "";
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${cmd} did not become ready:\n${out.slice(-800)}`)), 60000);
    const onData = (d) => {
      out += d;
      if (process.env.E2E_VERBOSE) process.stdout.write(d);
      const m = ready.exec(out);
      if (m) {
        clearTimeout(timer);
        resolve({ child, match: m, output: () => out });
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("exit", (code) => reject(new Error(`${cmd} exited ${code}:\n${out.slice(-800)}`)));
  });
}

/** Drags a selection box around `box`, corner to corner, with the modifier held. */
async function lasso(page, box, pad = 6) {
  const x1 = box.x - pad;
  const y1 = box.y - pad;
  const x2 = box.x + box.width + pad;
  const y2 = box.y + box.height + pad;
  await page.keyboard.down("Alt");
  await page.mouse.move(x1, y1);
  await page.mouse.down();
  for (let i = 1; i <= 12; i++) await page.mouse.move(x1 + ((x2 - x1) * i) / 12, y1 + ((y2 - y1) * i) / 12);
  await page.mouse.up();
  await page.keyboard.up("Alt");
}

async function main() {
  fs.rmSync(path.join(app, ".next"), { recursive: true, force: true });
  await start(
    "npx",
    ["next", "dev", "-p", String(NEXT_PORT), ...(webpack ? ["--webpack"] : [])],
    { cwd: app, env: { ...process.env, NODE_OPTIONS: `--require ${path.join(repo, "dist/stamp/preload.cjs")}` } },
    /Ready in|ready started/i,
  );
  const host = await start(
    "node",
    [path.join(repo, "dist/headless.js"), "--root", app, "--target", `http://localhost:${NEXT_PORT}`],
    { cwd: repo },
    /CODECORK_READY (\S+)/,
  );
  const url = host.match[1];

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  const consoleErrors = [];
  page.on("console", (m) => m.type() === "error" && consoleErrors.push(m.text().slice(0, 200)));
  await page.goto(url, { waitUntil: "networkidle" });
  // First compile and overlay connect; also lets the spare Claude processes boot.
  await page.waitForFunction(() => !!document.querySelector("codecork-overlay"));
  await sleep(2500);

  record("stamps reach the DOM", (await page.locator("h1[data-src^='app/page.tsx:']").count()) === 1, webpack ? "webpack" : "turbopack");
  record(
    "component usages are stamped",
    (await page.locator("button[data-src^='components/ui/button.tsx:'][data-src-use^='app/page.tsx:']").count()) === 2,
  );

  // 1. Quick tweak on a host element.
  let t0;
  {
    await lasso(page, await page.locator("h1").boundingBox());
    const popupAt = Date.now();
    await page.keyboard.type("make it red");
    await page.keyboard.press("Enter");
    t0 = Date.now();
    const ok = await page
      .waitForFunction(() => /\b(text-red-\d+|text-brand|text-\[#?\w+\])/.test(document.querySelector("h1").className), null, { timeout: 30000 })
      .then(() => true, () => false);
    const ms = Date.now() - t0;
    const cls = await page.locator("h1").getAttribute("class");
    record("quick tweak shows in the preview", ok, `${ms} ms, class="${cls}"`);
    record("quick tweak is on disk", /text-red-\d+/.test(fs.readFileSync(path.join(app, "app/page.tsx"), "utf8")));
    results.quickMs = ms;
    void popupAt;
  }

  // 2. Undo from the preview.
  {
    await sleep(1200);
    await page.locator("body").click({ position: { x: 5, y: 400 } });
    await page.keyboard.press("Control+z");
    const ok = await page
      .waitForFunction(() => !/text-red/.test(document.querySelector("h1").className), null, { timeout: 8000 })
      .then(() => true, () => false);
    record("undo in the preview reverts the change", ok && fs.readFileSync(path.join(app, "app/page.tsx"), "utf8") === originals.get("app/page.tsx"));
  }

  // 3. Quick tweak that must land on the usage site, not the shared component.
  {
    await lasso(page, await page.getByRole("button", { name: "Get started" }).boundingBox());
    await page.keyboard.type("change the text to Start now");
    await page.keyboard.press("Enter");
    t0 = Date.now();
    const ok = await page.getByRole("button", { name: "Start now" }).waitFor({ timeout: 30000 }).then(() => true, () => false);
    record("text change resolves to the usage site", ok && fs.readFileSync(path.join(app, "components/ui/button.tsx"), "utf8") === originals.get("components/ui/button.tsx"), `${Date.now() - t0} ms`);
  }

  // 4. Two quick tasks in flight at once.
  {
    await lasso(page, await page.locator("li").nth(0).locator("h2").boundingBox());
    await page.keyboard.type("make this text uppercase");
    await page.keyboard.press("Enter");
    await lasso(page, await page.locator("p").first().boundingBox());
    await page.keyboard.type("make it italic");
    await page.keyboard.press("Enter");
    t0 = Date.now();
    const ok = await page
      .waitForFunction(() => /uppercase/.test(document.querySelector("li h2").className) && /italic/.test(document.querySelector("main > p").className), null, { timeout: 40000 })
      .then(() => true, () => false);
    record("two circles in flight both land", ok, `${Date.now() - t0} ms`);
  }

  // 5. Full task through the MCP editor tools.
  {
    await lasso(page, await page.locator("main > div").first().boundingBox());
    await page.keyboard.type("add a third button after these that says Pricing, ghost variant");
    await page.keyboard.press("Control+Enter");
    t0 = Date.now();
    const ok = await page.getByRole("button", { name: "Pricing" }).waitFor({ timeout: 120000 }).then(() => true, () => false);
    record("full task adds an element via editor tools", ok, `${Date.now() - t0} ms`);
    await sleep(3000);
  }

  record("no console errors in the page", consoleErrors.length === 0, consoleErrors.join(" | "));
  await page.screenshot({ path: path.join(repo, "test/e2e/last-run.png") });
  await browser.close();

  console.log("\n--- host log ---");
  console.log(host.output().split("\n").filter((l) => /task |claude #|undo/.test(l)).join("\n"));
}

let failed = false;
try {
  await main();
} catch (err) {
  failed = true;
  console.error(err);
} finally {
  for (const child of children) child.kill();
  for (const [f, text] of originals) fs.writeFileSync(path.join(app, f), text);
}
const bad = results.filter((r) => !r.ok);
console.log(`\n${results.length - bad.length}/${results.length} passed`);
process.exit(failed || bad.length ? 1 : 0);
