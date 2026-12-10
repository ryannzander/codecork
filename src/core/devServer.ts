/**
 * The project's `next dev`, run as a child process so the user never has to
 * look at a terminal. It gets its own free port and the stamping hook.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { freePort, listening } from "./net";
import { packageManager } from "./project";

export type DevState = "stopped" | "installing" | "starting" | "ready" | "failed";

export interface DevOptions {
  root: string;
  /** Absolute path of dist/stamp/preload.cjs, or undefined to run unstamped. */
  preload?: string;
  log: (line: string) => void;
  /** How long to wait for the server to accept connections. */
  bootTimeout?: number;
}

interface Events {
  state: [state: DevState, detail: string | undefined];
  /** Raw output from the install and the dev script, as it arrives. */
  log: [text: string];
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

/** The first local URL a dev server printed, e.g. Vite's "Local: http://localhost:5173/". */
export function announcedUrl(output: string): string | null {
  const clean = output.replace(/\u001b\[[0-9;]*m/g, "");
  const m = /https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):(\d{2,5})/.exec(clean);
  return m ? `http://localhost:${m[1]}` : null;
}

export class DevServer extends EventEmitter<Events> {
  state: DevState = "stopped";
  detail: string | undefined;
  url = "";
  private child: ChildProcess | undefined;
  private tail = "";
  private run = 0;
  private starting: Promise<void> | undefined;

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
    this.child = undefined;
    if (child) await killTree(child);
    this.set("stopped");
  }

  private set(state: DevState, detail?: string): void {
    if (this.state === state && this.detail === detail) return;
    this.state = state;
    this.detail = detail;
    this.emit("state", state, detail);
  }

  private async boot(): Promise<void> {
    const run = ++this.run;
    const { root, log } = this.opts;
    const pm = packageManager(root);
    const stale = (): boolean => run !== this.run;

    if (!fs.existsSync(path.join(root, "node_modules")) || (usesNext(root) && !fs.existsSync(path.join(root, "node_modules", "next")))) {
      this.set("installing", "Installing dependencies");
      log(`dev: ${pm} install in ${root}`);
      const code = await this.exec(`${pm} install`, {});
      if (stale()) return;
      if (code !== 0) {
        this.set("failed", `${pm} install failed: ${this.lastLine()}`);
        return;
      }
    }

    const port = await freePort();
    if (stale()) return;
    this.url = `http://localhost:${port}`;
    this.set("starting", "Starting the preview");
    const env: NodeJS.ProcessEnv = { PORT: String(port), BROWSER: "none", NEXT_TELEMETRY_DISABLED: "1" };
    if (this.opts.preload) {
      // Forward slashes: NODE_OPTIONS treats a backslash inside quotes as an escape.
      const hook = `--require "${this.opts.preload.replace(/\\/g, "/")}"`;
      env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ""} ${hook}`.trim();
    }
    log(`dev: ${pm} run dev on ${this.url}`);
    let exited: number | null | undefined;
    // What an earlier run (or the install) printed says nothing about where this one listens.
    this.tail = "";
    const child = this.spawn(pm === "npm" ? "npm run dev" : `${pm} dev`, env);
    this.child = child;
    // A folder that was deleted while this was starting cannot be started in: that is a failed start, not a crash of the app.
    child.once("error", (err) => {
      exited = 1;
      if (this.child !== child) return;
      this.child = undefined;
      log(`dev: could not start: ${err.message}`);
      this.set("failed", "The dev server could not be started. Its folder may be gone.");
    });
    child.once("exit", (code) => {
      exited = code;
      if (this.child !== child) return;
      this.child = undefined;
      log(`dev: exited with code ${code}`);
      this.set(code === 0 || code === null ? "stopped" : "failed", code ? `The dev server stopped: ${this.lastLine()}` : undefined);
    });

    const deadline = Date.now() + (this.opts.bootTimeout ?? 120_000);
    while (Date.now() < deadline) {
      if (stale() || exited !== undefined) return;
      if (await listening(this.url, 300)) {
        if (!stale()) this.set("ready");
        return;
      }
      // Not every dev server honours PORT: use the address it says it is on.
      const said = announcedUrl(this.tail);
      if (said && said !== this.url && (await listening(said, 300))) {
        if (stale()) return;
        this.url = said;
        this.set("ready");
        return;
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    if (!stale()) this.set("failed", "The dev server did not start in time");
  }

  private spawn(command: string, env: NodeJS.ProcessEnv): ChildProcess {
    const child = spawn(command, {
      cwd: this.opts.root,
      env: { ...process.env, ...env },
      shell: true,
      windowsHide: true,
      // Its own process group, so the whole tree can be stopped.
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const onData = (chunk: Buffer): void => {
      const text = chunk.toString("utf8");
      this.tail = (this.tail + text).slice(-4000);
      this.emit("log", text);
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    return child;
  }

  private exec(command: string, env: NodeJS.ProcessEnv): Promise<number | null> {
    return new Promise((resolve) => {
      const child = this.spawn(command, env);
      this.child = child;
      child.once("error", () => resolve(1));
      child.once("exit", (code) => {
        if (this.child === child) this.child = undefined;
        resolve(code);
      });
    });
  }

  private lastLine(): string {
    const lines = this.tail.split(/\r?\n/).map((l) => l.replace(/\u001b\[[0-9;]*m/g, "").trim()).filter(Boolean);
    return (lines.reverse().find((l) => /error|ERR|failed|cannot|not found/i.test(l)) ?? lines[0] ?? "no output").slice(0, 200);
  }
}

function usesNext(root: string): boolean {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    return !!(pkg.dependencies?.next ?? pkg.devDependencies?.next);
  } catch {
    return false;
  }
}

function killTree(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.pid === undefined) {
      resolve();
      return;
    }
    // A dev server that ignores the polite request is not allowed to outlive the app.
    const pid = child.pid;
    const timer = setTimeout(() => {
      try {
        if (process.platform !== "win32") process.kill(-pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      resolve();
    }, 3000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
      else process.kill(-child.pid, "SIGTERM");
    } catch {
      child.kill();
    }
  });
}
