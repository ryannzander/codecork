/**
 * Launches the real desktop app and checks how it behaves around scheduled tasks: with a task
 * switched on, closing the window hides it and the app stays; a second launch, or the page asking,
 * brings the window back; with no task switched on, closing the window ends the app as it always
 * did; "open at login" writes and removes the entry; a start at login comes up without a window.
 *
 *   npm run build && xvfb-run -a node test/app/background.mjs
 *
 * Linux has nowhere for a windowless app to stay, so the app really does quit there. To try the
 * code the other systems use, this run tells the app to behave as if it had a tray
 * (CODECORK_SHELTER=tray). That exercises the hiding, the coming back and the quitting; it cannot
 * show that an icon is visible in a real notification area.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { _electron } = require("playwright");

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
function check(name, ok, detail = "") {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}
async function until(what, fn, ms = 20_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(100);
  }
}

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codecork-background-")));
const userData = path.join(tmp, "data");
const config = path.join(tmp, "config");
const project = path.join(tmp, "project");
fs.mkdirSync(userData);
fs.mkdirSync(project);
fs.writeFileSync(path.join(userData, "settings.json"), JSON.stringify({ claudePath: path.join(repo, "test/fixtures/fake-claude"), autoUpdate: false }));
// One task, switched on, that will not come due while this runs: midnight on the first of January.
const task = { id: "t1", name: "Yearly", project, prompt: "FAKE:script []", schedule: { kind: "cron", expr: "0 0 1 1 *" }, permission: "plan", enabled: true, catchUp: false, limitMinutes: 5, createdAt: 1, updatedAt: 1, cursor: Date.now() - 1000 };
fs.writeFileSync(path.join(userData, "schedule.json"), JSON.stringify({ version: 1, tasks: [task], runs: {}, seenAt: 0 }));

const args = (extra = []) => [repo, "--no-sandbox", `--user-data-dir=${userData}`, ...extra];
const env = { ...process.env, CODECORK_SHELTER: "tray", CODECORK_LOGIN_ITEM: "1", XDG_CONFIG_HOME: config, CODECORK_UPDATE_FEED: "http://127.0.0.1:9/none" };
delete env.NODE_OPTIONS;
const launch = (extra) => _electron.launch({ args: args(extra), env, cwd: tmp, timeout: 60_000 });
const mainLog = () => fs.readFileSync(path.join(userData, "logs", "main.log"), "utf8");
const exitOf = (child) => new Promise((resolve) => (child.exitCode !== null ? resolve(child.exitCode) : child.once("exit", (code, signal) => resolve(code ?? signal))));
const within = (promise, ms) => Promise.race([promise, sleep(ms).then(() => "timeout")]);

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

const windowState = (app) =>
  app.evaluate(({ BrowserWindow }) => {
    const w = BrowserWindow.getAllWindows()[0];
    return w && !w.isDestroyed() ? { visible: w.isVisible() } : null;
  });
const closeWindow = (app) => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());

let app;
try {
  // ---- a task is switched on: closing the window hides it ---------------------------------
  app = await launch();
  const main = app.process();
  const page = await app.firstWindow();
  await page.waitForLoadState("load");
  await until("the window to show", async () => (await windowState(app))?.visible);
  const call = await connect(page);
  const list = await call("schedule", "list");
  check("the stored task was loaded, switched on", list.tasks.length === 1 && list.tasks[0].enabled === true && list.tasks[0].next > Date.now(), JSON.stringify(list.tasks.map((t) => [t.name, t.enabled])));
  check("the sidebar has the Scheduled button", (await page.locator(".sched-foot").count()) === 1);

  await closeWindow(app);
  await until("the window to hide", async () => (await windowState(app))?.visible === false, 5000).catch(() => null);
  await sleep(1500);
  check("closing the window hides it and the app stays", main.exitCode === null && (await windowState(app))?.visible === false, JSON.stringify(await windowState(app)));
  check("the log says why it stayed, and the tray icon was made", /window closed; still running for 1 scheduled task\(s\)/.test(mainLog()) && !/tray: /.test(mainLog()));
  check("the page is still alive behind the hidden window", (await call("app", "state")).desktop === true);

  // ---- ways back ----------------------------------------------------------------------------
  const second = spawn(require("electron"), args(), { env, cwd: tmp, stdio: "ignore" });
  check("a second launch exits at once", (await within(exitOf(second), 15_000)) === 0);
  await until("the window to come back", async () => (await windowState(app))?.visible === true, 8000).catch(() => null);
  check("and brings the window back", (await windowState(app))?.visible === true);

  await closeWindow(app);
  await until("the window to hide again", async () => (await windowState(app))?.visible === false, 5000).catch(() => null);
  await call("native", "show");
  await until("the window to come back", async () => (await windowState(app))?.visible === true, 8000).catch(() => null);
  check("the page can ask for the window back (a clicked notification)", (await windowState(app))?.visible === true);

  // ---- open at login ---------------------------------------------------------------------------
  const entry = path.join(config, "autostart", "codecork.desktop");
  await call("app", "settings", { launchAtLogin: true });
  await until("the login entry", () => fs.existsSync(entry), 5000).catch(() => null);
  const text = fs.existsSync(entry) ? fs.readFileSync(entry, "utf8") : "";
  check("switching on 'open at login' writes the entry, starting hidden", /^Exec=".+" "--hidden"$/m.test(text) && text.startsWith("[Desktop Entry]"), text.split("\n").find((l) => l.startsWith("Exec=")) ?? "no file");
  await call("app", "settings", { launchAtLogin: false });
  await until("the login entry to go", () => !fs.existsSync(entry), 5000).catch(() => null);
  check("switching it off removes the entry", !fs.existsSync(entry));

  // ---- the setting off: closing ends the app --------------------------------------------------
  await call("app", "settings", { keepRunning: false });
  const exited = exitOf(main);
  await closeWindow(app);
  check("with 'keep running' off, closing the window ends the app", (await within(exited, 15_000)) === 0);
  await app.close().catch(() => undefined);

  // ---- no task switched on: closing ends the app ------------------------------------------------
  fs.writeFileSync(path.join(userData, "settings.json"), JSON.stringify({ claudePath: path.join(repo, "test/fixtures/fake-claude"), autoUpdate: false, keepRunning: true }));
  app = await launch();
  const main2 = app.process();
  const page2 = await app.firstWindow();
  await page2.waitForLoadState("load");
  const call2 = await connect(page2);
  await call2("schedule", "setEnabled", "t1", false);
  const exited2 = exitOf(main2);
  await closeWindow(app);
  check("with no task switched on, closing the window ends the app", (await within(exited2, 15_000)) === 0);
  await app.close().catch(() => undefined);

  // ---- a start at login ---------------------------------------------------------------------------
  app = await launch(["--hidden"]);
  const main3 = app.process();
  const page3 = await app.firstWindow();
  await page3.waitForLoadState("load");
  // Longer than the window waits before it shows itself come what may.
  await sleep(6000);
  check("started at login, the window stays out of sight", main3.exitCode === null && (await windowState(app))?.visible === false, JSON.stringify(await windowState(app)));
  const call3 = await connect(page3);
  await call3("native", "show");
  await until("the window to show", async () => (await windowState(app))?.visible === true, 8000).catch(() => null);
  check("and comes when asked for", (await windowState(app))?.visible === true);
  const exited3 = exitOf(main3);
  await call3("native", "quit").catch(() => undefined);
  check("quitting ends it", (await within(exited3, 15_000)) === 0);
  await app.close().catch(() => undefined);
  check("nothing went wrong in the main process", !/uncaught|unhandled rejection|startup failed/.test(mainLog()));
} catch (err) {
  failed++;
  console.log(`FAIL  ${err.stack ?? err}`);
  try {
    console.log(mainLog().split("\n").slice(-30).join("\n"));
  } catch {
    /* no log yet */
  }
} finally {
  await app?.close().catch(() => undefined);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
}
console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
