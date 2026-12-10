/**
 * What every interface test stands on: a real CodeCork server per worker (its
 * own data folder, its own copy of a small project, the fake Claude CLI and a
 * fake npm), a page that fails the test on any script or console error, and
 * helpers that read the window layout back out of the DOM.
 *
 * Nothing here reaches the network or the real home folder, and every process
 * a server starts is checked to be gone when the server stops.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test as base, expect, type Frame, type Locator, type Page } from "@playwright/test";
import WebSocket from "ws";

export const REPO = path.resolve(__dirname, "../..");
/** The build under test. CODECORK_DIST points the suite at a copy, e.g. while someone else is rebuilding. */
export const DIST = process.env.CODECORK_DIST ? path.resolve(process.env.CODECORK_DIST) : path.join(REPO, "dist");
export const FAKE = path.join(REPO, "test/fixtures/fake-claude");
export const BIN = path.join(REPO, "test/fixtures/bin");
export const TOKEN = "tok";

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Polls until `fn` returns something truthy, and returns it. */
export async function until<T>(fn: () => T | undefined | null | false | Promise<T | undefined | null | false>, what: string, timeout = 8000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

/** A prompt the fake CLI runs step by step (see the top of test/fixtures/fake-claude). */
export function script(steps: unknown[], note = ""): string {
  return `${note}${note ? " " : ""}FAKE:script ${JSON.stringify(steps)}`;
}

// ---- temp folders and the demo project ------------------------------------------------

const made: string[] = [];
export function tmp(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  made.push(dir);
  return dir;
}

function removeAll(dirs: string[]): void {
  for (const dir of dirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      /* a child still writing its last line; the folder is in the system temp folder either way */
    }
  }
}

export const DEMO_FILES: Record<string, string> = {
  "package.json": `{\n  "name": "demo",\n  "private": true,\n  "scripts": {\n    "dev": "serve-the-demo"\n  }\n}\n`,
  "app/page.tsx": `import { Card } from "../components/card";\n\nexport default function Home() {\n  return (\n    <main>\n      <h1 className="text-4xl font-bold">Edit what you see</h1>\n      <p>One</p>\n      <p>Two</p>\n      <p className="mt-4">Three</p>\n      <Card title="Demo" />\n    </main>\n  );\n}\n`,
  "app/layout.tsx": `export default function Layout({ children }: { children: React.ReactNode }) {\n  return (\n    <html lang="en">\n      <body>{children}</body>\n    </html>\n  );\n}\n`,
  "components/card.tsx": `export function Card({ title }: { title: string }) {\n  return <section className="card">{title}</section>;\n}\n`,
  "components/button.tsx": `export function Button({ label }: { label: string }) {\n  return <button type="button">{label}</button>;\n}\n`,
  "lib/format.ts": `/** A needle for the content search: zebracrossing. */\nexport const cents = (amount: number): string => (amount / 100).toFixed(2);\n`,
  "README.md": `# Demo\n\nA small project the interface tests open.\n`,
  ".gitignore": `node_modules\n.npm-log\n.dev-pid\n.dev-mode\n.npm-fail\n`,
};

function git(dir: string, ...args: string[]): string {
  const r = spawnSync("git", ["-c", "user.email=test@codecork.test", "-c", "user.name=Test", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...args], { cwd: dir, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed in ${dir}: ${r.stderr}`);
  return r.stdout;
}

/** Writes a small project into a new temp folder and commits it. `name` becomes the folder's (and so the project's) name. */
export function makeProject(name = "demo", files: Record<string, string> = DEMO_FILES): string {
  const dir = path.join(tmp("codecork-ui-proj-"), name);
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  git(dir, "init", "-q");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "Start");
  return dir;
}

// ---- processes ------------------------------------------------------------------------

/** True while the process is still running (one that has exited but not been collected yet counts as gone). */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
  } catch {
    return true;
  }
}

/** Every process below `pid`, found through /proc; empty where there is no /proc. */
function descendants(pid: number): number[] {
  const parents = new Map<number, number>();
  try {
    for (const name of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = fs.readFileSync(`/proc/${name}/stat`, "utf8");
        parents.set(Number(name), Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]));
      } catch {
        /* it exited while we were looking */
      }
    }
  } catch {
    return [];
  }
  const out: number[] = [];
  const walk = (p: number): void => {
    for (const [child, parent] of parents) {
      if (parent === p) {
        out.push(child);
        walk(child);
      }
    }
  };
  walk(pid);
  return out;
}

export interface FakeRecord {
  pid: number;
  event: "start" | "user" | "exit";
  args?: string[];
  cwd?: string;
  session?: string;
  model?: string;
  turn?: number;
  text?: string;
  images?: number;
  code?: number;
}

export interface StartOptions {
  /** The project to open at start. `false` starts on the home screen. Default: a fresh copy of the demo project. */
  project?: string | false;
  /** Reuse a data folder (to restart "the same app"). */
  data?: string;
  home?: string;
  port?: number;
  fakeLog?: string;
  env?: Record<string, string>;
  /** Show a project's detected command before its first run, as the real app does. Off here so projects just start. */
  askRun?: boolean;
}

interface Rpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

/** What the host tells a window when it loads. Only the parts the tests read are typed. */
export interface Boot {
  state: {
    project: { name: string; path: string } | null;
    projects: { name: string; path: string; current?: boolean }[];
    chats: { id: string; title: string; running?: boolean; waiting?: boolean }[];
    active?: string;
    settings: Record<string, unknown>;
    rules: string[];
    queues: Record<string, { id: string; text: string }[]>;
    preview: { origin: string; state: string; detail?: string };
    problem?: string;
  };
  ui: Record<string, unknown>;
}

/** One running `node dist/server.js`, with everything a test needs to steer and inspect it. */
export class AppServer {
  proc!: ChildProcess;
  url = "";
  origin = "";
  port = 0;
  output = "";
  readonly data: string;
  readonly home: string;
  readonly fakeLog: string;
  /** The project opened at start, or "" on the home screen. */
  readonly project: string;
  private socket: WebSocket | null = null;
  private readonly waiting = new Map<number, Rpc>();
  private nextId = 1;
  /** Every process seen under any run of this server, so a leak is caught even after a hard kill. */
  private readonly seen = new Set<number>();
  private exited: Promise<void> = Promise.resolve();

  private constructor(private readonly opts: StartOptions) {
    this.data = opts.data ?? tmp("codecork-ui-data-");
    this.home = opts.home ?? tmp("codecork-ui-home-");
    this.fakeLog = opts.fakeLog ?? path.join(tmp("codecork-ui-log-"), "fake.jsonl");
    this.project = opts.project === false ? "" : (opts.project ?? makeProject());
  }

  static async start(opts: StartOptions = {}): Promise<AppServer> {
    const server = new AppServer(opts);
    await server.boot(opts.port ?? 0);
    return server;
  }

  private async boot(port: number): Promise<void> {
    if (!fs.existsSync(path.join(DIST, "server.js"))) throw new Error(`No build at ${DIST}. Run: node esbuild.mjs --only=shell && node esbuild.mjs --only=server`);
    const args = [path.join(DIST, "server.js"), "--port", String(port), "--data", this.data, "--token", TOKEN, "--claude", FAKE, "--quiet"];
    if (this.project) args.push("--open", this.project);
    else args.push("--fresh");
    if (!this.opts.askRun) args.push("--trust-run");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${BIN}${path.delimiter}${process.env.PATH ?? ""}`,
      HOME: this.home,
      USERPROFILE: this.home,
      FAKE_CLAUDE_LOG: this.fakeLog,
      // A copy of the build still finds the native modules of this checkout.
      NODE_PATH: path.join(REPO, "node_modules"),
      ...this.opts.env,
    };
    delete env.CODECORK_DEV;
    delete env.CODECORK_DATA;
    this.output = "";
    const proc = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    this.proc = proc;
    this.exited = new Promise((resolve) => proc.once("exit", () => resolve()));
    const ready = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`the server did not start:\n${this.output.slice(-2000)}`)), 20_000);
      const onData = (d: Buffer): void => {
        this.output += d.toString();
        const m = /CODECORK_READY (\S+)/.exec(this.output);
        if (m) {
          clearTimeout(timer);
          resolve(m[1]!);
        }
      };
      proc.stdout!.on("data", onData);
      proc.stderr!.on("data", onData);
      proc.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`the server exited with ${code} before it was ready:\n${this.output.slice(-2000)}`));
      });
    });
    this.url = await ready;
    this.origin = new URL(this.url).origin;
    this.port = Number(new URL(this.url).port);
    if (this.project) await until(async () => (await this.boot_()).state.project?.path === this.project, "the project to open", 15_000);
  }

  get running(): boolean {
    return this.proc.exitCode === null && this.proc.signalCode === null;
  }

  private note(): void {
    if (this.proc.pid && this.running) for (const pid of descendants(this.proc.pid)) this.seen.add(pid);
    for (const r of this.fake()) this.seen.add(r.pid);
  }

  private closeSocket(): void {
    this.socket?.terminate();
    this.socket = null;
    for (const w of this.waiting.values()) w.reject(new Error("the test's connection to the server closed"));
    this.waiting.clear();
  }

  private async waitGone(what: string, timeout: number): Promise<void> {
    const left = (): number[] => [...this.seen].filter(alive);
    const started = Date.now();
    while (left().length && Date.now() - started < timeout) await sleep(25);
    const stuck = left();
    if (stuck.length === 0) return;
    const names = stuck.map((pid) => {
      let cmd = "?";
      try {
        cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ").trim().slice(0, 160);
      } catch {
        /* gone just now */
      }
      return `${pid} (${cmd})`;
    });
    // They were started by this server and nothing else will stop them.
    for (const pid of stuck) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* gone just now */
      }
    }
    throw new Error(`${what} left processes running: ${names.join(", ")}`);
  }

  /** Stops the server the polite way and checks that nothing it started is still running. */
  async stop(): Promise<void> {
    this.note();
    this.closeSocket();
    if (this.running) {
      this.proc.kill("SIGTERM");
      const done = await Promise.race([this.exited.then(() => true), sleep(8000).then(() => false)]);
      if (!done) {
        this.proc.kill("SIGKILL");
        await this.exited;
        throw new Error(`the server did not stop within 8 s of being asked to:\n${this.output.slice(-1500)}`);
      }
    }
    await this.waitGone("stopping the server", 6000);
  }

  /** Kills the server without warning, as a crash would. What it had started is cleaned up, since a crashed host cannot. */
  async crash(): Promise<void> {
    this.note();
    this.closeSocket();
    if (this.running) {
      this.proc.kill("SIGKILL");
      await this.exited;
    }
    // The fake CLI exits by itself when its stdin closes; the dev server would run on.
    await sleep(50);
    for (const pid of this.seen) {
      if (!alive(pid)) continue;
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        /* gone just now */
      }
    }
    await this.waitGone("the crashed server", 6000);
  }

  /** Starts the server again on the same port with the same data, as reopening the app would. */
  async restart(): Promise<void> {
    if (this.running) throw new Error("stop or crash the server before restarting it");
    await this.boot(this.port);
  }

  // ---- talking to it without a window ---------------------------------------------------

  /** The state and saved window bits a page would be born with right now. */
  async boot_(): Promise<Boot> {
    const res = await fetch(`${this.origin}/`, { headers: { cookie: `codecork=${TOKEN}` } });
    const html = await res.text();
    const m = /<script>window\.__BOOT__=(.*)<\/script>/.exec(html);
    if (!m) throw new Error(`no boot data in the page (HTTP ${res.status})`);
    return JSON.parse(m[1]!) as Boot;
  }

  private connect(): Promise<WebSocket> {
    if (this.socket?.readyState === WebSocket.OPEN) return Promise.resolve(this.socket);
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${this.port}/ws`, { headers: { cookie: `codecork=${TOKEN}`, origin: this.origin } });
      ws.once("open", () => {
        this.socket = ws;
        resolve(ws);
      });
      ws.once("error", reject);
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as { type: string; id?: number; ok?: boolean; value?: unknown; error?: string };
        if (msg.type !== "result" || msg.id === undefined) return;
        const w = this.waiting.get(msg.id);
        if (!w) return;
        this.waiting.delete(msg.id);
        if (msg.ok) w.resolve(msg.value);
        else w.reject(new Error(msg.error));
      });
      ws.on("close", () => {
        if (this.socket === ws) this.socket = null;
      });
    });
  }

  /** Calls a service method on the host, exactly as a window would. */
  async rpc<T = unknown>(service: string, method: string, ...args: unknown[]): Promise<T> {
    const ws = await this.connect();
    return new Promise<T>((resolve, reject) => {
      const id = this.nextId++;
      this.waiting.set(id, { resolve: resolve as (v: unknown) => void, reject });
      ws.send(JSON.stringify({ type: "rpc", id, service, method, args }));
    });
  }

  state(): Promise<Boot["state"]> {
    return this.rpc<Boot["state"]>("app", "state");
  }

  /** What the fake CLI processes of this server have logged. */
  fake(): FakeRecord[] {
    let text = "";
    try {
      text = fs.readFileSync(this.fakeLog, "utf8");
    } catch {
      return [];
    }
    return text.split("\n").filter(Boolean).map((l) => JSON.parse(l) as FakeRecord);
  }

  /** The start record (with its command line) of the CLI process that received a message containing `needle`. */
  fakeFor(needle: string): FakeRecord | undefined {
    const all = this.fake();
    const user = all.filter((r) => r.event === "user" && r.text?.includes(needle)).pop();
    return user && all.find((r) => r.event === "start" && r.pid === user.pid);
  }

  /** The value after a flag on a fake CLI command line, e.g. `flag(record, "--model")`. */
  static flag(record: FakeRecord | undefined, name: string): string | undefined {
    const args = record?.args ?? [];
    const at = args.indexOf(name);
    return at >= 0 ? args[at + 1] : undefined;
  }

  /**
   * Puts the app back to how a test expects to find it: the demo project open and unchanged, no chats, no
   * running turns, default settings, no saved layout or drafts. Tests in one worker share a server; this is
   * what keeps them from seeing each other.
   */
  async reset(): Promise<void> {
    if (!this.project) throw new Error("reset() is for servers that were started with a project");
    let state = await this.state();
    if (state.project?.path !== this.project) {
      await this.rpc("app", "openProject", this.project, true);
      state = await this.state();
    }
    for (const c of state.chats) if (c.running) await this.rpc("app", "stop", c.id);
    await until(async () => !(await this.state()).chats.some((c) => c.running), "running turns to stop");
    state = await this.state();
    for (const c of state.chats) await this.rpc("app", "deleteChat", c.id);
    for (const rule of state.rules) await this.rpc("app", "removeRule", rule);
    await this.rpc("app", "settings", BASE_SETTINGS);
    // A page that was just closed may still be flushing its last saves.
    for (let pass = 0; pass < 5; pass++) {
      const keys = Object.keys((await this.boot_()).ui);
      if (keys.length === 0) break;
      for (const key of keys) await this.rpc("app", "saveUi", key, null);
      await sleep(20);
    }
    // Terminals outlive the window that opened them; a test must not find another test's shells.
    const terms = await this.rpc<{ sid: string }[]>("term", "list").catch(() => []);
    for (const t of terms) await this.rpc("term", "close", t.sid).catch(() => undefined);
    for (const other of state.projects) if (other.path !== this.project) await this.rpc("app", "forgetProject", other.path);
    if (git(this.project, "status", "--porcelain").trim()) {
      git(this.project, "checkout", "-q", "--", ".");
      git(this.project, "clean", "-fdq");
    }
    for (const f of [".dev-mode", ".npm-fail"]) fs.rmSync(path.join(this.project, f), { force: true });
    // The dev server may still be on its way up (the worker has just started) or a test may have left it down.
    const settledPreview = await until(async () => {
      const p = (await this.state()).preview;
      return p.state === "installing" || p.state === "starting" ? null : p;
    }, "the dev server to finish starting", 20_000);
    if (settledPreview.state !== "ready") {
      await this.rpc("app", "restartPreview");
      await until(async () => (await this.state()).preview.state === "ready", "the preview to come back", 15_000);
    }
  }
}

/** The settings every shared-server test starts from. The CLI path and projects folder are left as the server set them. */
export const BASE_SETTINGS = {
  model: "claude-sonnet-5-5",
  effort: "medium",
  permission: "ask",
  quickModel: "haiku",
  fullModel: "sonnet",
  modifier: "alt",
  quickCrop: false,
  stamping: true,
  theme: "dark",
  fontSize: 13,
  notify: false,
  sound: false,
  autoUpdate: true,
  autosave: true,
  voiceModel: "base",
  shell: "",
  reduceMotion: "system",
};

// ---- the window layout, read back from the DOM ------------------------------------------

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface TabSnap {
  pane: string;
  title: string;
  active: boolean;
  selected: string | null;
  rect: Box;
}

export interface GroupSnap {
  id: string;
  rect: Box;
  focused: boolean;
  gone: boolean;
  tabs: TabSnap[];
  /** The pane showing in this group. */
  active: string;
}

export interface PaneSnap {
  pane: string;
  kind: string;
  active: boolean;
  focused: boolean;
  display: string;
  rect: Box;
}

export interface LayoutSnap {
  dock: Box;
  maxed: boolean;
  animating: boolean;
  dragging: boolean;
  groups: GroupSnap[];
  panes: PaneSnap[];
  sashes: { dir: "row" | "col"; rect: Box }[];
  hint: Box | null;
  ghosts: number;
  /** Where the keyboard is. */
  focus: { tag: string; pane: string | null; cls: string; label: string | null; inDock: boolean };
}

/** Runs in the page. */
function snapshotInPage(): LayoutSnap {
  const dock = document.querySelector<HTMLElement>(".dock")!;
  const box = (el: Element): Box => {
    const b = el.getBoundingClientRect();
    return { x: b.x, y: b.y, w: b.width, h: b.height };
  };
  // What is on its way out (a closed pane sliding away, the picture of a closed tab) is no longer part of the layout.
  const groups = [...dock.querySelectorAll<HTMLElement>(":scope > .dock-frames > .group:not([data-leaving])")].map((g) => {
    const tabs = [...g.querySelectorAll<HTMLElement>(".tabs > .tab:not(.ghost)")].map((t) => ({
      pane: t.dataset.pane ?? "",
      title: t.querySelector(".tab-title")?.textContent ?? "",
      active: t.classList.contains("active"),
      selected: t.getAttribute("aria-selected"),
      rect: box(t),
    }));
    return { id: g.dataset.group ?? "", rect: box(g), focused: g.classList.contains("focused"), gone: g.classList.contains("gone"), tabs, active: tabs.find((t) => t.active)?.pane ?? "" };
  });
  const panes = [...dock.querySelectorAll<HTMLElement>(":scope > .dock-panes > .pane:not([data-leaving])")].map((p) => ({
    pane: p.dataset.pane ?? "",
    kind: p.dataset.kind ?? "",
    active: p.classList.contains("active"),
    focused: p.classList.contains("focused"),
    display: getComputedStyle(p).display,
    rect: box(p),
  }));
  const sashes = [...dock.querySelectorAll<HTMLElement>(".dock-sashes > .sash")].map((s) => ({ dir: s.classList.contains("row") ? ("row" as const) : ("col" as const), rect: box(s) }));
  const hint = dock.querySelector<HTMLElement>(":scope > .drop-hint");
  const a = document.activeElement as HTMLElement | null;
  return {
    dock: box(dock),
    maxed: dock.classList.contains("maxed"),
    animating: dock.classList.contains("animate"),
    dragging: dock.classList.contains("dragging") || document.body.classList.contains("dragging-tab"),
    groups,
    panes,
    sashes,
    hint: hint && !hint.hidden ? box(hint) : null,
    ghosts: document.querySelectorAll(".tab-ghost:not([data-leaving])").length,
    focus: {
      tag: a?.tagName ?? "",
      pane: a?.closest<HTMLElement>(".pane")?.dataset.pane ?? null,
      cls: typeof a?.className === "string" ? a.className : "",
      label: a?.getAttribute("aria-label") ?? null,
      inDock: !!a && dock.contains(a),
    },
  };
}

const overlap = (a: Box, b: Box): number => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
const close = (a: number, b: number, eps = 1.01): boolean => Math.abs(a - b) <= eps;
const sameBox = (a: Box, b: Box, eps = 1.01): boolean => close(a.x, b.x, eps) && close(a.y, b.y, eps) && close(a.w, b.w, eps) && close(a.h, b.h, eps);

/** The smallest a group may be drawn (the dock keeps every group at least this large while there is room). */
export const MIN_GROUP = { w: 150, h: 110 };

/**
 * Everything that must be true of the dock whatever was done to it. Returns the problems found, in words;
 * an empty list means the layout is sound.
 */
export function layoutProblems(s: LayoutSnap, opts: { midDrag?: boolean; minSize?: boolean } = {}): string[] {
  const out: string[] = [];
  const tabs = s.groups.flatMap((g) => g.tabs.map((t) => t.pane));
  if (new Set(tabs).size !== tabs.length) out.push(`a tab appears twice: ${tabs.join(", ")}`);
  const ids = s.groups.map((g) => g.id);
  if (new Set(ids).size !== ids.length) out.push(`a group is drawn twice: ${ids.join(", ")}`);
  if (s.groups.length === 0) out.push("the dock is empty");
  const focused = s.groups.filter((g) => g.focused);
  if (s.groups.length && focused.length !== 1) out.push(`${focused.length} groups look focused`);
  if (focused[0]?.gone) out.push("the focused group is hidden");
  const visible = s.groups.filter((g) => !g.gone);
  if (s.maxed !== visible.length < s.groups.length) out.push(`maxed=${s.maxed} but ${visible.length} of ${s.groups.length} groups are visible`);
  if (s.maxed && visible.length !== 1) out.push(`${visible.length} groups are visible while one is maximised`);

  for (const g of s.groups) {
    if (g.tabs.length === 0) out.push(`group ${g.id} has no tabs`);
    const active = g.tabs.filter((t) => t.active);
    if (active.length !== 1) out.push(`group ${g.id} has ${active.length} active tabs`);
    for (const t of g.tabs) if ((t.selected === "true") !== t.active) out.push(`tab ${t.pane} looks ${t.active ? "active" : "inactive"} but says aria-selected=${t.selected}`);
  }

  let area = 0;
  for (const g of visible) {
    const r = g.rect;
    area += r.w * r.h;
    if (r.w < 2 || r.h < 2) out.push(`group ${g.id} has no size (${r.w.toFixed(1)}×${r.h.toFixed(1)})`);
    else if (opts.minSize !== false && (r.w < MIN_GROUP.w - 1.5 || r.h < MIN_GROUP.h - 1.5)) out.push(`group ${g.id} is too small to use (${r.w.toFixed(0)}×${r.h.toFixed(0)})`);
    if (r.x < s.dock.x - 1 || r.y < s.dock.y - 1 || r.x + r.w > s.dock.x + s.dock.w + 1 || r.y + r.h > s.dock.y + s.dock.h + 1) out.push(`group ${g.id} sticks out of the dock`);
  }
  for (let i = 0; i < visible.length; i++) {
    for (let j = i + 1; j < visible.length; j++) {
      const shared = overlap(visible[i]!.rect, visible[j]!.rect);
      // Rounding can make neighbours share a sliver of a pixel along their common edge.
      if (shared > Math.max(visible[i]!.rect.w, visible[i]!.rect.h, visible[j]!.rect.w, visible[j]!.rect.h) * 1.5) out.push(`groups ${visible[i]!.id} and ${visible[j]!.id} overlap by ${shared.toFixed(0)} px²`);
    }
  }
  const dockArea = s.dock.w * s.dock.h;
  if (visible.length && Math.abs(area - dockArea) > dockArea * 0.004 + 4) out.push(`the groups cover ${area.toFixed(0)} px² of a ${dockArea.toFixed(0)} px² dock`);

  // Panes sit in one flat layer; each showing pane must be exactly over its group, and every other one hidden.
  const mounted = s.panes.map((p) => p.pane);
  if (new Set(mounted).size !== mounted.length) out.push(`a pane is mounted twice: ${mounted.join(", ")}`);
  for (const p of s.panes) if (!tabs.includes(p.pane)) out.push(`pane ${p.pane} is still in the page but has no tab`);
  for (const g of s.groups) {
    for (const t of g.tabs) {
      const p = s.panes.find((x) => x.pane === t.pane);
      const showing = t.active && !g.gone;
      if (showing) {
        if (!p) out.push(`the showing tab ${t.pane} has no pane`);
        else {
          if (!p.active || p.display === "none") out.push(`pane ${t.pane} should be showing (active=${p.active}, display=${p.display})`);
          else if (!sameBox(p.rect, g.rect)) out.push(`pane ${t.pane} is at ${JSON.stringify(p.rect)} but its group is at ${JSON.stringify(g.rect)}`);
          if (p.focused !== g.focused) out.push(`pane ${t.pane} focused=${p.focused} but its group focused=${g.focused}`);
        }
      } else if (p && (p.active || p.display !== "none")) out.push(`pane ${t.pane} should be hidden (active=${p.active}, display=${p.display})`);
    }
  }

  if (s.maxed && s.sashes.length) out.push("sashes are showing while a group is maximised");
  for (const sash of s.sashes) {
    const r = sash.rect;
    if (r.x + r.w < s.dock.x - 1 || r.y + r.h < s.dock.y - 1 || r.x > s.dock.x + s.dock.w + 1 || r.y > s.dock.y + s.dock.h + 1) out.push("a sash is outside the dock");
  }
  if (!s.maxed && visible.length > 1 && s.sashes.length !== visible.length - 1) out.push(`${visible.length} groups but ${s.sashes.length} sashes`);
  if (!opts.midDrag) {
    if (s.hint) out.push("the drop hint is showing with no drag in progress");
    if (s.ghosts) out.push("a dragged tab's ghost was left behind");
    if (s.dragging) out.push("the dock still thinks a tab is being dragged");
  }
  return out;
}

// ---- the page ---------------------------------------------------------------------------

const KEY_NAMES: Record<string, string> = {
  mod: "Control",
  ctrl: "Control",
  alt: "Alt",
  shift: "Shift",
  meta: "Meta",
  left: "ArrowLeft",
  right: "ArrowRight",
  up: "ArrowUp",
  down: "ArrowDown",
  enter: "Enter",
  tab: "Tab",
  escape: "Escape",
  esc: "Escape",
  pageup: "PageUp",
  pagedown: "PageDown",
  space: "Space",
  backspace: "Backspace",
  "\\": "Backslash",
  "[": "BracketLeft",
  "]": "BracketRight",
  ",": "Comma",
  ".": "Period",
  "`": "Backquote",
  "/": "Slash",
};

/** "mod+shift+]" as Playwright wants it: "Control+Shift+BracketRight". */
export function keys(combo: string): string {
  return combo
    .split("+")
    .map((p) => {
      const k = p.trim().toLowerCase();
      if (KEY_NAMES[k]) return KEY_NAMES[k];
      if (/^f\d{1,2}$/.test(k)) return k.toUpperCase();
      if (/^[a-z]$/.test(k)) return `Key${k.toUpperCase()}`;
      if (/^\d$/.test(k)) return `Digit${k}`;
      return p;
    })
    .join("+");
}

export interface Allowed {
  pattern: RegExp;
  why: string;
}

/** A window on the app, with the helpers the tests share. */
export class AppPage {
  /** Script errors and console errors seen so far. */
  readonly errors: string[] = [];
  /** Set when the page was asked for reduced motion: the dock is then in place at once, with nothing to wait out. */
  still = false;
  private readonly allowed: Allowed[] = [];

  constructor(
    readonly page: Page,
    readonly server: AppServer,
  ) {
    page.on("pageerror", (e) => this.errors.push(`pageerror: ${e.stack ?? e.message}`));
    page.on("console", (m) => {
      if (m.type() === "error") this.errors.push(`console: ${m.text()} (${m.location().url})`);
    });
    // The app is local: a request to anywhere else is a surprise (and fails anyway without a network).
    page.on("request", (r) => {
      const url = r.url();
      if (/^(data|blob|about):/.test(url)) return;
      let host = "";
      try {
        host = new URL(url).hostname;
      } catch {
        return;
      }
      if (host !== "127.0.0.1" && host !== "localhost") this.errors.push(`request to the outside: ${url}`);
    });
  }

  /** Lets a known, explained console error pass. Every use says why. */
  allow(pattern: RegExp, why: string): void {
    this.allowed.push({ pattern, why });
  }

  /** The errors nobody allowed. A test with any of these fails. */
  unexpected(): string[] {
    return this.errors.filter((e) => !this.allowed.some((a) => a.pattern.test(e)));
  }

  async open(): Promise<void> {
    await this.page.goto(this.server.url);
    await this.ready();
  }

  /** The first frame is drawn and, with a project open, the dock has its panes. */
  async ready(): Promise<void> {
    await this.page.waitForFunction(() => document.documentElement.classList.contains("ready") && typeof (window as unknown as { __READY_MS__?: number }).__READY_MS__ === "number");
    await this.page.waitForFunction(() => !!document.querySelector(".home:not([hidden])") || !!document.querySelector(".dock .pane.active"));
  }

  async reload(): Promise<void> {
    await this.page.reload();
    await this.ready();
  }

  readyMs(): Promise<number> {
    return this.page.evaluate(() => (window as unknown as { __READY_MS__: number }).__READY_MS__);
  }

  // ---- keyboard ---------------------------------------------------------------------------

  /** Presses a shortcut written the way the app writes them: "mod+shift+p". */
  async press(combo: string): Promise<void> {
    await this.page.keyboard.press(keys(combo));
  }

  // ---- layout -------------------------------------------------------------------------------

  snap(): Promise<LayoutSnap> {
    return this.page.evaluate(snapshotInPage);
  }

  /** True while anything in the window is on its way somewhere (the app says so itself: src/shell/motion.ts). */
  moving(): Promise<boolean> {
    return this.page.evaluate(() => (window as unknown as { __motion?: { busy(): boolean } }).__motion?.busy() ?? false);
  }

  /** Waits until nothing is moving: every arrival has landed and everything that was leaving has gone. */
  async rest(timeout = 5000): Promise<void> {
    const started = Date.now();
    while (await this.moving()) {
      if (Date.now() - started > timeout) throw new Error("the window never came to rest");
      await this.page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(null))));
    }
  }

  /** Waits for the dock to stop moving (its animations are done) and returns what it looks like. */
  async settled(): Promise<LayoutSnap> {
    let last = "";
    let same = 0;
    const started = Date.now();
    for (;;) {
      const s = await this.snap();
      const now = JSON.stringify([s.groups, s.panes, s.sashes, s.maxed]);
      // Panes glide to their places, new ones arrive and closed ones leave: it is settled once nothing is on its way.
      const moving = await this.moving();
      same = now === last && !moving && (this.still || !s.animating) ? same + 1 : 0;
      last = now;
      if (same >= 2) return s;
      if (Date.now() - started > 5000) throw new Error("the dock never stopped moving");
      await this.page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(null))));
    }
  }

  /** The settled layout, after checking every invariant. Throws with the list of problems. */
  async layout(opts: { minSize?: boolean } = {}): Promise<LayoutSnap> {
    const s = await this.settled();
    const problems = layoutProblems(s, opts);
    if (problems.length) throw new Error(`the layout is broken:\n  ${problems.join("\n  ")}\n${describeLayout(s)}`);
    return s;
  }

  tab(pane: string): Locator {
    return this.page.locator(`.dock .tab[data-pane="${cssEscape(pane)}"]`);
  }

  pane(pane: string): Locator {
    return this.page.locator(`.dock-panes > .pane[data-pane="${cssEscape(pane)}"]:not([data-leaving])`);
  }

  group(id: string): Locator {
    return this.page.locator(`.dock .group[data-group="${cssEscape(id)}"]:not([data-leaving])`);
  }

  // ---- commands -------------------------------------------------------------------------------

  /** Runs a command by its title through the command palette, the way a person without the shortcut would. */
  async run(title: string): Promise<void> {
    await this.press("mod+shift+p");
    const input = this.page.locator(".palette input");
    await input.fill(`>${title}`);
    const item = this.page.locator(".palette .item", { has: this.page.locator(".label", { hasText: new RegExp(`^${escapeRegExp(title)}$`) }) }).first();
    await item.click();
    await expect(this.page.locator(".palette")).toHaveCount(0);
  }

  // ---- chat -----------------------------------------------------------------------------------

  /** The chat pane showing in the focused group, or the first chat pane showing anywhere. */
  async chatId(): Promise<string> {
    const s = await this.snap();
    const focused = s.groups.find((g) => g.focused && g.active.startsWith("chat:"));
    const any = focused ?? s.groups.find((g) => !g.gone && g.active.startsWith("chat:"));
    if (!any) throw new Error("no chat is showing");
    return any.active.slice("chat:".length);
  }

  chat(id: string): Locator {
    return this.pane(`chat:${id}`);
  }

  composer(id: string): Locator {
    return this.chat(id).locator(".composer textarea");
  }

  /** Types a message into a chat and sends it with Enter. */
  async send(text: string, chat?: string): Promise<string> {
    const id = chat ?? (await this.chatId());
    const box = this.composer(id);
    await box.fill(text);
    await box.press("Enter");
    return id;
  }

  /** Waits until the chat has no running turn and at least `turns` finished ones. */
  async idle(chat: string, turns = 1, timeout = 15_000): Promise<void> {
    const thread = this.chat(chat);
    await expect(thread.locator(".agent.running")).toHaveCount(0, { timeout });
    await expect.poll(() => thread.locator(".agent:not(.running)").count(), { timeout }).toBeGreaterThanOrEqual(turns);
  }

  /** The preview's document, to look inside the previewed page. */
  async previewFrame(): Promise<Frame> {
    const handle = await this.pane("preview").locator("iframe").elementHandle();
    const frame = await handle?.contentFrame();
    if (!frame) throw new Error("the preview has no page");
    await frame.waitForLoadState("load");
    return frame;
  }
}

export function describeLayout(s: LayoutSnap): string {
  return s.groups
    .map((g) => `  ${g.focused ? "*" : " "}${g.id}${g.gone ? " (hidden)" : ""} ${Math.round(g.rect.x)},${Math.round(g.rect.y)} ${Math.round(g.rect.w)}×${Math.round(g.rect.h)}: ${g.tabs.map((t) => (t.active ? `[${t.pane}]` : t.pane)).join(" ")}`)
    .join("\n");
}

export function cssEscape(value: string): string {
  return value.replace(/["\\]/g, "\\$&");
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ---- fixtures -----------------------------------------------------------------------------

export interface Launched {
  server: AppServer;
  app: AppPage;
}

interface TestFixtures {
  /** A window on the worker's shared server, reset to a clean demo project. */
  app: AppPage;
  /** Starts a server of the test's own (and a window on it), for tests that restart it, close its project or change its files. */
  launch: (opts?: StartOptions & { viewport?: { width: number; height: number } }) => Promise<Launched>;
  /** Another window on a server, in the same browser profile. */
  window: (server: AppServer) => Promise<AppPage>;
}

interface WorkerFixtures {
  server: AppServer;
}

export const test = base.extend<TestFixtures, WorkerFixtures>({
  server: [
    async ({}, use) => {
      const server = await AppServer.start();
      await use(server);
      await server.stop();
    },
    { scope: "worker" },
  ],

  app: async ({ page, server }, use, info) => {
    await server.reset();
    const app = new AppPage(page, server);
    await app.open();
    await use(app);
    // Let the window flush what it was saving, then look at what it logged.
    await page.close();
    const unexpected = app.unexpected();
    if (unexpected.length && info.status === info.expectedStatus) throw new Error(`the page reported errors:\n  ${unexpected.join("\n  ")}`);
    if (unexpected.length) await info.attach("page errors", { body: unexpected.join("\n"), contentType: "text/plain" });
  },

  window: async ({ context }, use, info) => {
    const opened: AppPage[] = [];
    await use(async (server) => {
      const app = new AppPage(await context.newPage(), server);
      opened.push(app);
      await app.open();
      return app;
    });
    for (const app of opened) await app.page.close().catch(() => undefined);
    const unexpected = opened.flatMap((a) => a.unexpected());
    if (unexpected.length && info.status === info.expectedStatus) throw new Error(`a second window reported errors:\n  ${unexpected.join("\n  ")}`);
  },

  launch: async ({ browser, contextOptions }, use, info) => {
    const started: { server: AppServer; app: AppPage; close: () => Promise<void> }[] = [];
    await use(async (opts = {}) => {
      const server = await AppServer.start(opts);
      // The same motion setting as every other window in the run (playwright.config.ts).
      const context = await browser.newContext({ reducedMotion: contextOptions.reducedMotion, viewport: opts.viewport ?? { width: 1440, height: 900 } });
      const app = new AppPage(await context.newPage(), server);
      started.push({ server, app, close: () => context.close() });
      await app.open();
      return { server, app };
    });
    const failures: string[] = [];
    for (const s of started) {
      await s.close().catch(() => undefined);
      try {
        if (s.server.running) await s.server.stop();
        else await s.server.crash();
      } catch (err) {
        failures.push((err as Error).message);
      }
      failures.push(...s.app.unexpected().map((e) => `the page reported: ${e}`));
    }
    if (failures.length && info.status === info.expectedStatus) throw new Error(failures.join("\n"));
  },
});

// Temp folders go when the worker does.
process.on("exit", () => removeAll(made));

export { expect };
