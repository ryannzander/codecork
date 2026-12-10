/**
 * The project's preview server, run as a child process so the user never has to look at a terminal: whatever
 * the project's Run setting says (a package script, `manage.py runserver`, `cargo run`, anything), or the
 * built-in server for a folder of plain HTML.
 *
 * It installs dependencies when they are missing, offers the command a free port, and then works out where
 * the server actually answers: the offered port, an address it printed, or as a last resort whichever port
 * the process tree turns out to be listening on.
 */
import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseCommand, start as startCommand } from "./command";
import { freePort, listening } from "./net";
import { exitedUncollected, httpStatus, listeningPorts, processTree } from "./ports";
import { folderProbe } from "./probe";
import { detect } from "./stacks";
import { StaticServer } from "./static";

export type DevState = "stopped" | "installing" | "starting" | "ready" | "failed";

/** What to run, as the project's Run setting has it. */
export interface RunSpec {
  /** "static": serve `cwd` with the built-in server; nothing is started. */
  kind: "command" | "static";
  /** The command line. `$PORT` stands for the port picked for it. */
  command: string;
  /** The folder to run in. */
  cwd: string;
  /** How dependencies are installed, or "" when there is nothing to install. */
  install?: string;
  /** The install is skipped while any of these exists (relative to `cwd`). */
  installIf?: string[];
  /** For an install with nothing to check: it has already run to the end once. */
  installed?: boolean;
  /** Where the server answers, when the user says so. Unset: found out. */
  url?: string;
  /** The port this kind of server usually takes: where to look first. */
  port?: number;
  env?: Record<string, string>;
}

export interface DevOptions {
  root: string;
  /** Absolute path of dist/stamp/preload.cjs, or undefined to run unstamped. */
  preload?: string;
  log: (line: string) => void;
  /** How long to wait for the server to accept connections. */
  bootTimeout?: number;
  /** What to run. Unset: what detection proposes for the folder. */
  run?: RunSpec;
}

interface Events {
  state: [state: DevState, detail: string | undefined];
  /** Raw output from the install and the dev script, as it arrives. */
  log: [text: string];
  /** The install command ran to the end. */
  installed: [command: string];
}

/** True when the folder has a package.json with a `dev` script to run. */
export function hasDevScript(root: string): boolean {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { scripts?: Record<string, string> };
    return typeof pkg.scripts?.dev === "string";
  } catch {
    return false;
  }
}

const ANSI = /\u001b\[[0-9;]*m/g;
const URL_SAID = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{2,5})/g;
/** "Listening on port 3000", "Tomcat started on port 8080", "Running Endpoint at 127.0.0.1:4000". */
const PORT_SAID = /\b(?:listening|running|started|serving|server)\b[^\n]{0,60}?\b(?:on|at)\b[^\n]{0,40}?(?:\bport(?:\(s\))?:?\s+|:)(\d{2,5})\b/gi;

/** Every local address a server's output names, in the order it named them, written the same way. */
export function announcedUrls(output: string): string[] {
  const clean = output.replace(ANSI, "");
  const out: string[] = [];
  const add = (port: string): void => {
    const url = `http://localhost:${port}`;
    if (Number(port) <= 65535 && !out.includes(url)) out.push(url);
  };
  for (const m of clean.matchAll(URL_SAID)) add(m[1]!);
  // An address spelled out is worth more than a port mentioned in passing.
  for (const m of clean.matchAll(PORT_SAID)) add(m[1]!);
  return out;
}

/** The first local URL a dev server printed, e.g. Vite's "Local: http://localhost:5173/". */
export function announcedUrl(output: string): string | null {
  const clean = output.replace(ANSI, "");
  const m = /https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):(\d{2,5})/.exec(clean);
  return m ? `http://localhost:${m[1]}` : null;
}

/** How long a silent server gets before the ports it opened are looked at instead of what it said. */
const QUIET = 2500;
/** Ports that answer HTTP but are a debugger, not the app. */
const NOT_THE_APP = new Set([9229, 9230, 9231, 9232, 9233]);

export class DevServer extends EventEmitter<Events> {
  state: DevState = "stopped";
  detail: string | undefined;
  url = "";
  private child: ChildProcess | undefined;
  private files: StaticServer | undefined;
  private tail = "";
  private run = 0;
  private starting: Promise<void> | undefined;
  private spec: RunSpec | undefined;

  constructor(private readonly opts: DevOptions) {
    super();
  }

  /** Installs dependencies if they are missing, then starts the dev script. Safe to call again. */
  start(): Promise<void> {
    if (this.state === "ready") return Promise.resolve();
    if (!this.starting) {
      const boot = this.boot().finally(() => {
        if (this.starting === boot) this.starting = undefined;
      });
      this.starting = boot;
    }
    return this.starting;
  }

  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  async stop(): Promise<void> {
    this.run++;
    // A start that is under way is abandoned: the next one must begin again, not wait on this one.
    this.starting = undefined;
    const child = this.child;
    const files = this.files;
    this.child = undefined;
    this.files = undefined;
    await Promise.all([child ? killTree(child) : undefined, files?.stop()]);
    this.set("stopped");
  }

  /** Runs the install command now, whether or not it looks needed, then starts again. */
  async reinstall(): Promise<void> {
    await this.stop();
    this.forceInstall = true;
    await this.start();
  }
  private forceInstall = false;

  private set(state: DevState, detail?: string): void {
    if (this.state === state && this.detail === detail) return;
    this.state = state;
    this.detail = detail;
    this.emit("state", state, detail);
  }

  /** What the Run setting says, or what detection proposes when nobody has said. */
  private resolveSpec(): RunSpec | null {
    if (this.opts.run) return this.opts.run;
    const plan = detect(folderProbe(this.opts.root)).best;
    if (!plan) return null;
    return { kind: plan.kind === "static" ? "static" : "command", command: plan.command, cwd: path.resolve(this.opts.root, plan.cwd), install: plan.install, installIf: plan.installIf, port: plan.port, env: plan.env };
  }

  private async boot(): Promise<void> {
    const run = ++this.run;
    const { log } = this.opts;
    const stale = (): boolean => run !== this.run;
    const spec = this.resolveSpec();
    this.spec = spec ?? undefined;
    if (!spec) {
      this.set("failed", "There is nothing to run here. Set a run command to see a preview.");
      return;
    }
    const cwd = path.resolve(this.opts.root, spec.cwd);
    if (!fs.existsSync(cwd)) {
      this.set("failed", `The folder to run in is not there: ${spec.cwd}`);
      return;
    }

    if (spec.kind === "static") {
      this.set("starting", "Starting the preview");
      const files = new StaticServer({ root: cwd, log });
      try {
        await files.start();
      } catch (err) {
        this.set("failed", `The preview could not start: ${(err as Error).message}`);
        return;
      }
      if (stale()) {
        await files.stop();
        return;
      }
      this.files = files;
      this.url = files.url;
      log(`dev: serving ${cwd} on ${this.url}`);
      this.set("ready");
      return;
    }

    const install = (spec.install ?? "").trim();
    const marks = spec.installIf ?? [];
    const needed = install && (this.forceInstall || (marks.length ? !marks.some((m) => fs.existsSync(path.resolve(cwd, m))) : !spec.installed));
    this.forceInstall = false;
    if (needed) {
      this.set("installing", "Installing dependencies");
      log(`dev: ${install} in ${cwd}`);
      const code = await this.exec(install, cwd, {});
      if (stale()) return;
      if (code !== 0) {
        this.set("failed", `${install} failed: ${this.lastLine()}`);
        return;
      }
      this.emit("installed", install);
    }

    let fixed: URL | undefined;
    try {
      if (spec.url) fixed = new URL(spec.url);
    } catch {
      /* not an address: found out instead */
    }
    const port = fixed?.port ? Number(fixed.port) : await freePort();
    if (stale()) return;
    this.url = fixed ? fixed.origin : `http://localhost:${port}`;
    this.set("starting", "Starting the preview");
    const env: Record<string, string> = { PORT: String(port), BROWSER: "none", NEXT_TELEMETRY_DISABLED: "1" };
    for (const [key, value] of Object.entries(spec.env ?? {})) env[key] = value.replace(/\$\{PORT\}|\$PORT\b/g, String(port));
    if (this.opts.preload) {
      // Forward slashes: NODE_OPTIONS treats a backslash inside quotes as an escape.
      const hook = `--require "${this.opts.preload.replace(/\\/g, "/")}"`;
      env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ""} ${hook}`.trim();
    }
    log(`dev: ${spec.command} in ${cwd}, offered ${this.url}`);
    let exited: number | null | undefined;
    // What an earlier run (or the install) printed says nothing about where this one listens.
    this.tail = "";
    const child = this.spawn(spec.command, cwd, env);
    if (!child) return;
    this.child = child;
    const startedAt = Date.now();
    // A program that could not be started never exits; the wait below must still end. (`spawn` says why.)
    child.once("error", () => (exited = 1));
    child.once("exit", (code) => {
      exited = code;
      // Whatever it left behind goes with it: a script that ends while its server runs on would never be stopped.
      sweep(child);
      if (this.child !== child) return;
      this.child = undefined;
      log(`dev: exited with code ${code}`);
      // Why it stopped is usually in the last lines it printed, and those can arrive after the news that it ended.
      void drained(child).then(() => {
        if (stale() || this.child) return;
        if (code) this.set("failed", `The preview stopped: ${this.lastLine()}`);
        else if (code === 0 && this.state === "starting") this.set("failed", `"${spec.command}" finished without starting a server. A preview needs a command that keeps running.`);
        else this.set("stopped");
      });
    });

    const deadline = startedAt + (this.opts.bootTimeout ?? 120_000);
    let lastScan = 0;
    // It ended before a server was found: the exit handler above says why, once its last words are in.
    const ended = async (): Promise<boolean> => {
      if (exited === undefined) return false;
      await drained(child);
      return true;
    };
    while (Date.now() < deadline) {
      if (stale() || (await ended())) return;
      const found = await this.locate(child, fixed, port, startedAt, lastScan);
      if (stale() || (await ended())) return;
      if (found.scanned) lastScan = Date.now();
      if (found.url) {
        this.url = found.url;
        if (found.url !== (fixed?.origin ?? `http://localhost:${port}`)) log(`dev: answering on ${found.url}`);
        this.set("ready");
        return;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    if (!stale()) {
      const ms = this.opts.bootTimeout ?? 120_000;
      const waited = ms >= 90_000 ? `${Math.round(ms / 60_000)} minutes` : ms >= 1500 ? `${Math.round(ms / 1000)} seconds` : "a second";
      this.set("failed", fixed ? `Nothing answered at ${fixed.origin} within ${waited}. Check the address in Run settings, and the log for what the command printed.` : `No server was found within ${waited}. If "${spec.command}" does start one, set its address in Run settings; the log shows what it printed.`);
    }
  }

  /** One look for where the server answers. */
  private async locate(child: ChildProcess, fixed: URL | undefined, port: number, startedAt: number, lastScan: number): Promise<{ url?: string; scanned?: boolean }> {
    // The user said where: that is the only place looked at.
    if (fixed) return (await listening(fixed.origin, 300)) ? { url: fixed.origin } : {};
    const offered = `http://localhost:${port}`;
    if (await listening(offered, 300)) return { url: offered };
    // Not every server honours PORT: use the address it says it is on.
    const said: string[] = [];
    for (const url of announcedUrls(this.tail)) if (url !== offered && (await listening(url, 300))) said.push(url);
    if (said.length === 1) return { url: said[0] };
    // Several addresses were printed (its own and, say, the API it forwards to), or none: ask which ports are its own.
    const quiet = Date.now() - startedAt > QUIET;
    if ((said.length === 0 && !quiet) || Date.now() - lastScan < 700 || child.pid === undefined) return said.length && quiet ? { url: said[0] } : {};
    const mine = await listeningPorts(await processTree(child.pid));
    const owned = said.find((url) => mine.includes(Number(new URL(url).port)));
    if (owned) return { url: owned, scanned: true };
    if (said.length) return { url: said[0], scanned: true };
    if (!quiet) return { scanned: true };
    // It said nothing useful. Among the ports it opened, take one that answers like a web server.
    const hint = this.spec?.port;
    const order = [...mine].sort((a, b) => Number(b === hint) - Number(a === hint) || Number(NOT_THE_APP.has(a)) - Number(NOT_THE_APP.has(b)) || a - b);
    let fallback: number | undefined;
    for (const candidate of order.slice(0, 8)) {
      const status = await httpStatus(candidate);
      if (status === null) continue;
      if (status < 400 || status === 404) return { url: `http://localhost:${candidate}`, scanned: true };
      fallback ??= candidate;
    }
    return fallback !== undefined && !NOT_THE_APP.has(fallback) ? { url: `http://localhost:${fallback}`, scanned: true } : { scanned: true };
  }

  /** Starts a command line with the output captured. Reports a failure to start as a failed state and returns undefined. */
  private spawn(command: string, cwd: string, env: Record<string, string>): ChildProcess | undefined {
    const merged = { ...process.env, ...env };
    const parsed = parseCommand(command, merged);
    let child: ChildProcess;
    try {
      // Its own process group, so the whole tree can be stopped.
      child = startCommand(parsed, command, { cwd, env: merged, group: true });
    } catch (err) {
      this.set("failed", (err as Error).message);
      return undefined;
    }
    const onData = (chunk: Buffer): void => {
      const text = chunk.toString("utf8");
      this.tail = (this.tail + text).slice(-8000);
      this.emit("log", text);
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.once("error", (err: NodeJS.ErrnoException) => {
      const program = parsed.argv[0] ?? command;
      // "Not found" is also what a missing folder gives: a worktree deleted in a terminal just as its preview starts.
      const gone = err.code === "ENOENT" && !fs.existsSync(cwd);
      const text = gone ? "The dev server could not be started. Its folder may be gone." : err.code === "ENOENT" ? `${program}: command not found. Is it installed and on your PATH?` : `${program}: ${err.message}`;
      this.opts.log(`dev: could not start: ${err.message}`);
      this.tail += `\n${text}\n`;
      this.emit("log", `${text}\n`);
      if (this.child === child) {
        this.child = undefined;
        this.set("failed", text);
      }
    });
    return child;
  }

  private exec(command: string, cwd: string, env: Record<string, string>): Promise<number | null> {
    return new Promise((resolve) => {
      const child = this.spawn(command, cwd, env);
      if (!child) {
        resolve(1);
        return;
      }
      this.child = child;
      child.once("error", () => resolve(1));
      child.once("exit", (code) => {
        if (this.child === child) this.child = undefined;
        // A failed install is reported with what it printed last: wait for that to arrive.
        void drained(child).then(() => resolve(code));
      });
    });
  }

  private lastLine(): string {
    const lines = this.tail.split(/\r?\n/).map((l) => l.replace(ANSI, "").trim()).filter(Boolean);
    return (lines.reverse().find((l) => /error|ERR|failed|cannot|not found|exception|panic|traceback/i.test(l)) ?? lines[0] ?? "no output").slice(0, 200);
  }
}

function gone(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return true;
  }
  try {
    // Linux: a process that has exited but has not been collected yet still has a number. Its state says so (Z).
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) === "Z";
  } catch {
    return false;
  }
}

/**
 * Resolves when everything a finished command printed has been read. Not for long: something it started may
 * still hold its output open, and that must not keep anyone waiting.
 */
function drained(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    const out = [child.stdout, child.stderr].filter((s) => s && !s.destroyed && !s.readableEnded);
    if (out.length === 0) return resolve();
    const timer = setTimeout(resolve, 300);
    child.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** After a command has ended by itself: anything still running in its process group is told to stop too. */
function sweep(child: ChildProcess): void {
  if (process.platform === "win32" || child.pid === undefined) return;
  try {
    process.kill(-child.pid, "SIGTERM");
  } catch {
    /* nothing left in the group */
  }
}

/** Stops a command and everything it started, politely first. Resolves when all of it is gone. */
async function killTree(child: ChildProcess): Promise<void> {
  const pid = child.pid;
  if (child.exitCode !== null || child.signalCode !== null || pid === undefined) return;
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  if (process.platform === "win32") {
    // taskkill walks the tree itself; /F because a console program has no polite way to be asked.
    const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    // Done when the command has ended and taskkill has been through everything it started, whichever comes last.
    // (If taskkill cannot be run at all, the command alone is ended.)
    const through = new Promise<void>((resolve) => {
      killer.once("error", () => {
        child.kill();
        resolve();
      });
      killer.once("exit", () => resolve());
    });
    await Promise.race([Promise.all([exited, through]), new Promise((r) => setTimeout(r, 5000))]);
    return;
  }
  // Noted before anything is signalled: a tool that moved into a process group of its own would otherwise be missed.
  const tree = (await processTree(pid)).filter((p) => p !== pid);
  const signal = (sig: NodeJS.Signals): void => {
    try {
      process.kill(-pid, sig);
    } catch {
      try {
        child.kill(sig);
      } catch {
        /* already gone */
      }
    }
    for (const p of tree) {
      try {
        process.kill(p, sig);
      } catch {
        /* already gone */
      }
    }
  };
  signal("SIGTERM");
  // Exited, though the system still lists them. Linux says so in /proc (see `gone`); macOS and the BSDs have no
  // /proc, so `ps` is asked there: now and then, and only while something still seems to be running.
  const collected = new Set<number>();
  let asked = Date.now();
  const settled = async (ms: number): Promise<boolean> => {
    const until = Date.now() + ms;
    for (;;) {
      const left = tree.filter((p) => !collected.has(p) && !gone(p));
      if ((child.exitCode !== null || child.signalCode !== null) && left.length === 0) return true;
      if (Date.now() >= until) return false;
      if (process.platform !== "linux" && left.length > 0 && Date.now() - asked >= 200) {
        for (const p of await exitedUncollected(left)) collected.add(p);
        asked = Date.now();
      }
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  // A dev server that ignores the polite request is not allowed to outlive the app.
  if (!(await settled(3000))) {
    signal("SIGKILL");
    await settled(1000);
  }
  await Promise.race([exited, new Promise((r) => setTimeout(r, 500))]);
}
