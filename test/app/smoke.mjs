/**
 * Launches the real desktop app and checks what only a launch can show: the
 * window loads the UI from the host, the page is locked down, the `native`
 * service answers, a second launch hands its folder to the first, and quitting
 * (from the app, and by SIGTERM) leaves no process behind.
 *
 *   npm run build && npm run test:app                                   the development build
 *   xvfb-run -a node test/app/smoke.mjs --app release/linux-unpacked/codecork     a packaged build
 *
 * Needs a display (hence xvfb-run on Linux). Claude is the fake CLI from
 * test/fixtures and the update feed is a local server, so nothing leaves the machine.
 */
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { _electron } = require("playwright");

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const version = JSON.parse(fs.readFileSync(path.join(repo, "package.json"), "utf8")).version;
const appFlag = process.argv.indexOf("--app");
/** A packaged executable, or undefined to run `electron <repo>`. */
const packaged = appFlag >= 0 ? path.resolve(process.argv[appFlag + 1]) : undefined;
const posix = process.platform !== "win32";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
function check(name, ok, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}
async function until(what, fn, ms = 30_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(150);
  }
}

// ---- processes ------------------------------------------------------------------

/** Every process as [pid, ppid, state, command]. Zombies are dead: only their parent has not noticed. */
function processes() {
  const out = execFileSync("ps", ["-A", "-o", "pid=,ppid=,stat=,args="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  return out
    .split("\n")
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line))
    .filter(Boolean)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), dead: m[3].startsWith("Z"), command: m[4] }));
}
function descendants(root) {
  const all = processes();
  const found = [];
  for (let frontier = [root]; frontier.length; ) {
    const next = all.filter((p) => frontier.includes(p.ppid) && !p.dead);
    found.push(...next);
    frontier = next.map((p) => p.pid);
  }
  return found;
}
const alive = (pids) => processes().filter((p) => pids.includes(p.pid) && !p.dead);

// ---- fixtures -------------------------------------------------------------------

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codecork-smoke-")));
const userData = path.join(tmp, "data");
const project = path.join(tmp, "project");
fs.mkdirSync(userData);
// An empty node_modules keeps the host from running an install first.
fs.mkdirSync(path.join(project, "node_modules"), { recursive: true });
fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({ name: "smoke", private: true, scripts: { dev: "node server.js" } }));
fs.writeFileSync(
  path.join(project, "server.js"),
  `require("node:http").createServer((_q, s) => s.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><html><head></head><body><h1>smoke</h1></body></html>")).listen(process.env.PORT, "127.0.0.1");\n`,
);
fs.writeFileSync(path.join(userData, "settings.json"), JSON.stringify({ claudePath: path.join(repo, "test/fixtures", posix ? "fake-claude" : "fake-claude.cmd"), autoUpdate: false }));

/** Plays GitHub's "latest release" answer, and a page to put in a frame. */
const feed = http.createServer((req, res) => {
  if (req.url === "/frame") res.writeHead(200, { "content-type": "text/html" }).end("<p id=framed>framed</p>");
  else res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ tag_name: "v999.0.0", html_url: "https://github.com/ryannzander/codecork/releases/tag/v999.0.0" }));
});
await new Promise((r) => feed.listen(0, "127.0.0.1", r));
const feedOrigin = `http://127.0.0.1:${feed.address().port}`;

const args = [...(packaged ? [] : [repo]), "--no-sandbox", `--user-data-dir=${userData}`];
const env = { ...process.env, CODECORK_UPDATE_FEED: `${feedOrigin}/latest` };
delete env.NODE_OPTIONS;
const launch = () => _electron.launch({ executablePath: packaged, args, env, cwd: tmp, timeout: 60_000 });
const mainLog = () => fs.readFileSync(path.join(userData, "logs", "main.log"), "utf8");

/** Calls a host service from the page, over the same websocket the UI uses. */
async function connect(page) {
  await page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`ws://${location.host}/ws`);
        const waiting = new Map();
        let id = 0;
        ws.onmessage = (e) => {
          const msg = JSON.parse(e.data);
          if (msg.type !== "result" || !waiting.has(msg.id)) return;
          const { done, fail } = waiting.get(msg.id);
          waiting.delete(msg.id);
          if (msg.ok) done(msg.value);
          else fail(new Error(msg.error));
        };
        ws.onopen = () => resolve();
        ws.onerror = () => reject(new Error("websocket refused"));
        window.__call = (service, method, ...a) =>
          new Promise((done, fail) => {
            waiting.set(++id, { done, fail });
            ws.send(JSON.stringify({ type: "rpc", id, service, method, args: a }));
          });
      }),
  );
  return (service, method, ...a) => page.evaluate(([s, m, rest]) => window.__call(s, m, ...rest), [service, method, a]);
}

const exitOf = (child) => new Promise((resolve) => (child.exitCode !== null ? resolve(child.exitCode) : child.once("exit", (code, signal) => resolve(code ?? signal))));
const within = (promise, ms) => Promise.race([promise, sleep(ms).then(() => "timeout")]);

let app;
const tracked = new Set();
try {
  // ---- first launch: the window ---------------------------------------------------
  app = await launch();
  const main = app.process();
  let page = await app.firstWindow();
  await page.waitForLoadState("load");
  const url = new URL(page.url());
  check("window is on the host's loopback address", url.hostname === "127.0.0.1" && url.pathname === "/" && !url.search, page.url());
  check("page answers 200", (await page.evaluate(() => fetch("/").then((r) => r.status))) === 200);
  check("#app exists", (await page.locator("#app").count()) === 1);
  check("page has no Node access", await page.evaluate(() => typeof require === "undefined" && typeof process === "undefined"));

  const win = await app.evaluate(({ app, BrowserWindow, Menu }) => {
    const w = BrowserWindow.getAllWindows()[0];
    const prefs = w.webContents.getLastWebPreferences();
    return {
      count: BrowserWindow.getAllWindows().length,
      min: w.getMinimumSize(),
      background: w.getBackgroundColor(),
      isolated: prefs.contextIsolation === true && prefs.sandbox === true && prefs.nodeIntegration === false,
      menu: Menu.getApplicationMenu() !== null,
      userData: app.getPath("userData"),
      packaged: app.isPackaged,
      resources: process.resourcesPath,
    };
  });
  check("one window, at least 720x480", win.count === 1 && win.min[0] === 720 && win.min[1] === 480, JSON.stringify(win));
  // The window's own background follows the page, so a resize never flashes another colour.
  const pageColour = () =>
    page.evaluate(() => {
      const m = /^rgba?\((\d+), (\d+), (\d+)/.exec(getComputedStyle(document.body).backgroundColor);
      return m ? `#${[m[1], m[2], m[3]].map((v) => Number(v).toString(16).padStart(2, "0")).join("")}` : null;
    });
  const windowColour = async () => (await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].getBackgroundColor())).toLowerCase();
  const matched = () => until("the window background", async () => ((await windowColour()) === (await pageColour()) ? windowColour() : null), 5000).catch(() => null);
  const dark = await matched();
  check("window background matches the page", dark !== null, `page ${await pageColour()}, window ${await windowColour()}`);
  check("renderer is isolated and sandboxed", win.isolated);
  check("--user-data-dir is where the data goes", fs.realpathSync(win.userData) === userData && fs.existsSync(path.join(userData, "logs", "main.log")), win.userData);
  check("menu only on macOS", win.menu === (process.platform === "darwin"));
  check("packaged build under test", win.packaged === !!packaged);

  // ---- the native service ---------------------------------------------------------
  const call = await connect(page);
  const state = await call("app", "state");
  check("host reports the desktop app", state.desktop === true && state.version === version, `${state.version} desktop=${state.desktop}`);
  await call("app", "settings", { theme: "light" });
  const light = await until("the light theme", async () => ((await pageColour()) !== dark ? matched() : null), 5000).catch(() => null);
  check("window background follows a theme change", light !== null && light !== dark, `dark ${dark}, light ${light}`);
  await call("app", "settings", { theme: "dark" });
  const zoomed = await call("native", "zoom", 0.5);
  const level = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getZoomLevel());
  check("native.zoom changes the zoom", zoomed === 0.5 && Math.abs(level - 0.5) < 0.01, `returned ${zoomed}, window at ${level}`);
  const update = await call("native", "checkForUpdates");
  check("update check falls back to a link to the release", update.state === "available" && update.version === "999.0.0" && update.url === "https://github.com/ryannzander/codecork/releases/tag/v999.0.0", JSON.stringify(update));
  check("update state reaches the window", (await call("app", "state")).update?.state === "available");

  // ---- what the page may do -------------------------------------------------------
  // Record instead of really opening a browser.
  await app.evaluate(({ shell }) => {
    globalThis.__opened = [];
    shell.openExternal = async (target) => void globalThis.__opened.push(target);
  });
  const opened = () => app.evaluate(() => globalThis.__opened);
  const popup = await page.evaluate(() => [window.open("https://example.com/popup") === null, window.open("file:///etc/passwd") === null]);
  await page.evaluate(() => void (location.href = "https://example.com/away"));
  await until("the blocked navigation to be reported", async () => (await opened()).includes("https://example.com/away"), 5000);
  const windows = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
  check("window.open never opens a window", popup.every(Boolean) && windows === 1);
  check("web links go to the browser, nothing else does", JSON.stringify(await opened()) === JSON.stringify(["https://example.com/popup", "https://example.com/away"]), JSON.stringify(await opened()));
  check("the window cannot be navigated away", new URL(page.url()).origin === url.origin, page.url());
  await page.evaluate((src) => {
    const frame = document.createElement("iframe");
    frame.src = src;
    document.body.append(frame);
  }, `${feedOrigin}/frame`);
  const framed = await until("the preview frame", () => page.frames().find((f) => f.url() === `${feedOrigin}/frame`), 10_000);
  check("a local dev server still loads in a frame", (await framed.locator("#framed").count()) === 1);
  const permissions = await page.evaluate(async () => {
    const ask = async (name) => (await navigator.permissions.query({ name })).state;
    return { microphone: await ask("microphone"), clipboard: await ask("clipboard-read"), camera: await ask("camera"), geolocation: await ask("geolocation") };
  });
  check("only the microphone and clipboard are granted", permissions.microphone === "granted" && permissions.clipboard === "granted" && permissions.camera === "denied" && permissions.geolocation === "denied", JSON.stringify(permissions));

  // ---- the terminal's native module -----------------------------------------------
  const pty = await app.evaluate(
    ({ app }) =>
      new Promise((resolve) => {
        try {
          // Resolved the way the app's own code resolves it: from the app folder (the archive, when packaged).
          const { createRequire } = process.mainModule.require("node:module");
          const load = createRequire(process.mainModule.require("node:path").join(app.getAppPath(), "package.json"));
          const term = load("@lydell/node-pty").spawn("/bin/sh", ["-c", "echo ok"], { cols: 80, rows: 24 });
          let out = "";
          term.onData((d) => (out += d));
          term.onExit(({ exitCode }) => resolve({ out, exitCode }));
        } catch (err) {
          resolve({ error: String(err) });
        }
      }),
  );
  if (posix) check("node-pty runs a command in the main process", pty.exitCode === 0 && /\bok\b/.test(pty.out ?? ""), JSON.stringify(pty));
  if (packaged) {
    const hook = path.join(win.resources, "app.asar.unpacked", "dist", "stamp", "preload.cjs");
    let loads = false;
    try {
      execFileSync("node", ["--require", hook, "-e", "0"], { env });
      loads = true;
    } catch {
      // Reported below.
    }
    check("stamping hook is on disk outside the archive and plain Node loads it", fs.existsSync(hook) && loads, hook);
    check("the host is pointed at it", mainLog().includes(`stamping hook in ${path.dirname(hook)}`) && !mainLog().includes("no stamping hook"));
  }

  // ---- a second launch hands over its folder ----------------------------------------
  const second = spawn(packaged ?? require("electron"), [...args, project], { env, cwd: tmp, stdio: "ignore" });
  check("second launch exits at once", (await within(exitOf(second), 15_000)) === 0);
  // A folder never opened here is not started behind the user's back: the window asks first.
  // (Looked up in the page itself: the navigation refused earlier leaves Playwright's own locators waiting.)
  const dialog = () => page.evaluate(() => document.querySelector('[role="alertdialog"][aria-label="Open this folder?"]')?.textContent ?? null);
  const asked = await until("the window to ask about the new folder", dialog, 15_000);
  check("a new folder waits for a yes, and the question names it", (await call("app", "state")).project?.path !== project && asked.includes(path.basename(project)), asked.slice(0, 120));
  await page.evaluate(() => [...document.querySelectorAll('[role="alertdialog"] button')].find((b) => b.textContent === "Open")?.click());
  // The folder is open, and what its files say to run is shown first: nothing of it has started.
  const look = await until(
    "the first look at what the folder would run",
    async () => {
      const s = await call("app", "state");
      const card = await page.evaluate(() => document.querySelector('[role="group"][aria-label="Start the preview"]')?.textContent ?? null);
      return s.project?.path === project && s.preview.run?.status === "ask" && card ? { s, card } : null;
    },
    15_000,
  );
  check("a command found in the folder is shown before it runs", look.s.preview.state === "off" && look.s.preview.run.config?.command === "npm run dev" && look.card.includes("npm run dev"), look.card.slice(0, 160));
  await page.evaluate(() => [...document.querySelectorAll('[role="group"][aria-label="Start the preview"] button')].find((b) => b.textContent === "Run")?.click());
  const opened2 = await until("the project to open with its preview running", async () => {
    const s = await call("app", "state");
    return s.project?.path === project && s.preview.state === "ready" ? s : s.preview.state === "failed" ? Promise.reject(new Error(`preview failed: ${s.preview.detail}`)) : null;
  });
  check("the first window opened the folder and started its dev server", opened2.project.path === project);
  // The preview goes through the host's proxy, which adds the overlay script it reads from dist (inside the archive, when packaged).
  const preview = await (await fetch(`${opened2.preview.origin}/`, { headers: { accept: "text/html" } })).text();
  const overlaySrc = /<script[^>]+src="([^"]+)"/.exec(preview)?.[1];
  const overlay = overlaySrc ? await fetch(new URL(overlaySrc, opened2.preview.origin)) : undefined;
  check("the preview is served with the overlay injected", preview.includes("smoke") && overlay?.status === 200 && (await overlay.text()).length > 1000, overlaySrc ?? "no script tag");

  if (posix) {
    // Give the warm Claude processes a moment to start, then remember everything that is running.
    await until("child processes", () => descendants(main.pid).some((p) => p.command.includes("fake-claude")), 10_000);
    for (const p of descendants(main.pid)) tracked.add(p.pid);
    const commands = descendants(main.pid).map((p) => p.command);
    check("dev server and Claude are children of the app", commands.some((c) => c.includes("server.js")) && commands.some((c) => c.includes("fake-claude")), `${commands.length} descendants`);
  }

  // ---- quitting from the app ----------------------------------------------------------
  const exited = exitOf(main);
  await call("native", "quit").catch(() => undefined);
  check("native.quit ends the app", (await within(exited, 15_000)) === 0);
  await app.close().catch(() => undefined);
  if (posix) {
    const left = await until("children to go", () => (alive([...tracked]).length === 0 ? [] : null), 8000).catch(() => alive([...tracked]));
    check("no process is left behind", left.length === 0, left.map((p) => `${p.pid} ${p.command.slice(0, 80)}`).join("; "));
  }
  check("host was stopped before exit", /\bstopped\b/.test(mainLog()) && !/uncaught|unhandled rejection|startup failed/.test(mainLog()));
  const saved = JSON.parse(fs.readFileSync(path.join(userData, "window.json"), "utf8"));
  check("window position and zoom were saved", saved.width >= 720 && saved.height >= 480 && saved.zoom === 0.5, JSON.stringify(saved));

  // ---- second launch: restores, then SIGTERM -------------------------------------------
  app = await launch();
  const main2 = app.process();
  page = await app.firstWindow();
  await page.waitForLoadState("load");
  const restored = await app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0];
    return { zoom: w.webContents.getZoomLevel(), size: w.getSize() };
  });
  check("zoom and size come back", Math.abs(restored.zoom - 0.5) < 0.01 && restored.size[0] === saved.width && restored.size[1] === saved.height, JSON.stringify(restored));
  const call2 = await connect(page);
  await until("the last project to come back", async () => (await call2("app", "state")).preview.state === "ready");
  if (posix) {
    tracked.clear();
    for (const p of descendants(main2.pid)) tracked.add(p.pid);
    const exited2 = exitOf(main2);
    main2.kill("SIGTERM");
    check("SIGTERM ends the app cleanly", (await within(exited2, 15_000)) === 0);
    const left = await until("children to go", () => (alive([...tracked]).length === 0 ? [] : null), 8000).catch(() => alive([...tracked]));
    check("no process is left behind after SIGTERM", tracked.size > 0 && left.length === 0, left.map((p) => `${p.pid} ${p.command.slice(0, 80)}`).join("; "));
  }
  await app.close().catch(() => undefined);
} catch (err) {
  failed++;
  console.log(`FAIL  ${err?.stack ?? err}`);
  try {
    console.log(`--- main.log ---\n${mainLog()}`);
  } catch {
    // The app never got far enough to write one.
  }
} finally {
  await within(app?.close().catch(() => undefined), 10_000);
  // Whatever the checks said, leave nothing running.
  if (posix) for (const p of alive([...tracked])) process.kill(p.pid, "SIGKILL");
  feed.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} check(s) failed` : "\nAll checks passed");
process.exit(failed ? 1 : 0);
