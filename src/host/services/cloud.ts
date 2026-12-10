/**
 * Cloud sessions: hand a task to Claude Code running in Anthropic's cloud (claude.ai/code), keep a list of
 * the sessions started from this project, and pull one back into a local chat.
 *
 * All of it goes through the installed `claude` CLI, on whatever account it is signed in to:
 *
 *   start     `claude --cloud "<task>"`. The CLI only creates a cloud session from an interactive terminal
 *             (it refuses a pipe and refuses --print), so it runs in a hidden pseudo-terminal and the
 *             session id and link are read from what it prints.
 *   send      `claude -p --cloud <id> --output-format json`, the message on stdin: queues a follow-up.
 *   teleport  `claude --teleport <id> --output-format json -p "<recap request>"`: the CLI copies the conversation to this
 *             machine and checks out its branch; the local session id it reports becomes a normal chat.
 *
 * What the sessions are doing, their conversations as live chats, and bringing their branches back are in
 * cloud-live.ts; this file is starting, sending, moving a session here, and the list this project keeps.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentItem, Chat, UserItem } from "../../core/chat";
import type { App, Service } from "../app";
import { JsonFile } from "../disk";
import { id as newId, projectKey } from "../store";
import type { StreamState } from "./cloud-feed";
import { liveCloud, type CloudPhase, type LiveApi, type LiveTimings } from "./cloud-live";
import type { MirrorState } from "./cloud-mirror";
import { validBranch } from "./cloud-work";

export type { CloudOverview, CloudPhase, Did, WatchInfo } from "./cloud-live";
export type { StreamState } from "./cloud-feed";
export type { WorkChanges, WorkFile } from "./cloud-work";

// ---- what the shell sees --------------------------------------------------------------

export type CloudCheckId = "cli" | "account" | "repo" | "remote" | "branch" | "changes";

export interface CloudCheck {
  id: CloudCheckId;
  /** "block": a cloud session cannot start. "warn": it can, but will not see everything. */
  level: "ok" | "warn" | "block";
  title: string;
  /** One line saying what to do about it. */
  fix?: string;
}

export interface CloudStatus {
  /** Nothing blocks starting a session. */
  ready: boolean;
  checks: CloudCheck[];
  /** The CLI's version, when it answered. */
  version?: string;
  branch?: string;
  /** "owner/name" of the GitHub repository, when there is one. */
  repo?: string;
}

/**
 * "starting": the CLI is creating it.  "cloud": it runs (or ran) in the cloud.  "local": it was continued in a chat here.
 * "archived" and "missing" are what the CLI answered to the last follow-up.
 */
export type CloudState = "starting" | "cloud" | "local" | "archived" | "missing";

export interface CloudSession {
  id: string;
  url: string;
  title: string;
  /** The task it was started with. Absent for sessions added by link. */
  prompt?: string;
  createdAt: number;
  branch?: string;
  state: CloudState;
  /** Something the CLI said when it started, e.g. that the branch is not on GitHub. */
  note?: string;
  /** The local chat it continues in, once teleported. */
  chat?: string;
  /** What it is doing, when the CLI or its stream has said. */
  phase?: CloudPhase;
  /** When it last did something. */
  updatedAt?: number;
  /** "owner/name" of the repository it works on. */
  repo?: string;
  /** What it produced: the branch it pushed and the pull request it opened. */
  work?: { branch?: string; pr?: string };
  /** It finished, or asked something, and nobody has looked since. */
  unread?: boolean;
  /** Only in the CLI's list: not one of this project's own (another repository, or taken off the list). */
  listed?: boolean;
  /** How its live connection stands, while its tab is open. */
  stream?: StreamState;
  streamDetail?: string;
  /** The question it is waiting on, when it asked one in words. */
  question?: { text: string; options: string[] };
  /** Kept for the host only: where its conversation was left, and the branches that were on the remote before it started. */
  mirror?: Partial<MirrorState>;
  heads?: string[];
}

export type CloudErrorCode =
  | "invalid"
  | "busy"
  | "cli-missing"
  | "cli-old"
  | "terminal"
  | "signin"
  | "provider"
  | "policy"
  | "trust"
  | "setup"
  | "repo"
  | "upload"
  | "timeout"
  | "garbage"
  | "archived"
  | "missing"
  | "dirty"
  | "offline"
  | "failed";

export interface CloudProblem {
  code: CloudErrorCode;
  message: string;
  fix?: string;
}

export interface StartRequest {
  prompt: string;
  /** A model alias or name for the cloud session; the CLI's default when left out. */
  model?: string;
  /** The user agreed to answer Claude Code's "do you trust this folder?" question with yes. */
  trust?: boolean;
}

export type StartResult = { id: string; url: string; session: CloudSession } | { error: CloudProblem };
export type TeleportResult = { chat: string; existing?: boolean; branch?: string } | { error: CloudProblem };
export type SendResult = { ok: true; url: string } | { error: CloudProblem };

export interface CloudApi extends LiveApi {
  /** Whether a cloud session can start from the open project, and what it would miss. `fresh` skips the short cache. */
  status(fresh?: boolean): Promise<CloudStatus>;
  list(): Promise<CloudSession[]>;
  start(req: StartRequest): Promise<StartResult>;
  /** Puts a session started elsewhere (the web, a phone, a terminal) on the list, by link or id. */
  add(ref: string, title?: string): Promise<CloudSession>;
  /** Queues a message into a running cloud session. */
  send(id: string, message: string): Promise<SendResult>;
  /** Opens the session in the browser. `opened` is false when the host cannot: the shell opens `url` itself. */
  open(id: string): Promise<{ url: string; opened: boolean }>;
  /** Brings the session to this machine and returns the chat that continues it. */
  teleport(id: string): Promise<TeleportResult>;
  /** Takes it off the list. The session itself stays on claude.ai. */
  forget(id: string): Promise<void>;
}

/** Timings, shortened by tests. */
export interface CloudOptions {
  /** How long the CLI gets to create a session (it may upload the repository first). */
  startTimeout?: number;
  sendTimeout?: number;
  teleportTimeout?: number;
  probeTimeout?: number;
  /** How long after output arrives the terminal's screen is read. */
  quiet?: number;
  /** How long the CLI gets to leave on its own once the session exists. */
  linger?: number;
  /** How often the list is asked for, how long a watch lasts, and how fast a dropped stream is retried. */
  live?: Partial<LiveTimings>;
  /**
   * Starting a session asks the remote which `claude/` branches exist, to tell the session's own apart later.
   * False keeps git off the network (tests whose remote is only an address).
   */
  noteBranches?: boolean;
}

// ---- limits and patterns -----------------------------------------------------------------

const MAX_PROMPT = 20_000;
/** Windows caps a whole command line at 32k characters. */
const MAX_PROMPT_WINDOWS = 8_000;
const MAX_MESSAGE = 50_000;
const MAX_SESSIONS = 100;
const PULL_REQUEST = /^https:\/\/github\.[a-z0-9.-]+\/[\w.-]+\/[\w.-]+\/pull\/\d+$/i;
const MAX_RUNNING = 4;
/** How long an id at the very end of the output must stay unchanged before it is taken as complete. */
const STABLE = 1500;
const EXPECTED_VERSION = "2.1.341";

const ID = /(?:session|cse)_[A-Za-z0-9_-]{4,120}/;
const ID_ONLY = new RegExp(`^${ID.source}$`);
const SESSION_URL = new RegExp(`https://([a-z0-9.-]+)/code/(${ID.source})`, "i");
const SIGN_IN_FIX = "Run `claude` in a terminal, type /login and sign in with your claude.ai account.";

const RECAP =
  "This conversation was just moved from the cloud to my computer. In a few short bullet points, say what has been done so far and what is left to do. Do not use tools and do not change anything.";

class CloudError extends Error {
  constructor(
    readonly code: CloudErrorCode,
    message: string,
    readonly fix?: string,
  ) {
    super(message);
  }
  problem(): CloudProblem {
    return { code: this.code, message: this.message, fix: this.fix };
  }
}

const problemOf = (err: unknown): CloudProblem =>
  err instanceof CloudError ? err.problem() : { code: "failed", message: err instanceof Error ? err.message : String(err) };

// ---- running programs ----------------------------------------------------------------------

interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** The program is not installed (or not where the settings say). */
  missing: boolean;
}

/** The file to start for a call whose arguments carry free text: on Windows that must be a real program. */
function program(command: string): string {
  if (process.platform !== "win32") return command;
  // A `.cmd` shim hands its arguments to cmd.exe to read again, which would let text in them run as commands.
  const resolved = resolveWindows(command);
  if (!resolved || !/\.(exe|com)$/i.test(resolved))
    throw new CloudError("terminal", "On Windows, cloud sessions need the native Claude Code program (claude.exe), not the npm one.", "Run `claude install` in a terminal, then try again.");
  return resolved;
}

/** The environment the CLI runs in: the subscription login, never an API key (same as the chat engine). */
function cliEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env = { ...process.env, ...extra };
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  return env;
}

/**
 * Runs a program with an argument list and optional stdin. Never through a shell, except for a Windows
 * `.cmd` shim, and then only with arguments made of fixed words (`safeForShell`).
 */
function run(command: string, args: string[], opts: { cwd?: string; timeout: number; input?: string; env?: NodeJS.ProcessEnv; safeForShell?: boolean }, children?: Set<{ kill(): void }>): Promise<Ran> {
  return new Promise((resolve) => {
    const out: Ran = { code: null, stdout: "", stderr: "", timedOut: false, missing: false };
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(command, args, {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        shell: process.platform === "win32" && !!opts.safeForShell,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch {
      out.missing = true;
      resolve(out);
      return;
    }
    const handle = { kill: () => child.kill() };
    children?.add(handle);
    const timer = setTimeout(() => {
      out.timedOut = true;
      child.kill();
      // A program that ignores the polite signal does not get to hold the call open.
      setTimeout(() => child.kill("SIGKILL"), 1500).unref();
    }, opts.timeout);
    const cap = (s: string, chunk: string): string => (s.length > 2_000_000 ? s : s + chunk);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c: string) => (out.stdout = cap(out.stdout, c)));
    child.stderr.on("data", (c: string) => (out.stderr = cap(out.stderr, c)));
    child.stdin.on("error", () => undefined);
    child.stdin.end(opts.input ?? "");
    let done = false;
    const finish = (code: number | null): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      children?.delete(handle);
      out.code = code;
      resolve(out);
    };
    child.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT" || err.code === "EACCES") out.missing = true;
      finish(null);
    });
    child.on("close", (code) => finish(code));
  });
}

/** On Windows, the file a command name stands for, so a `.cmd` shim can be told from a real program. */
function resolveWindows(command: string): string | undefined {
  const exts = (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  const dirs = /[\\/]/.test(command) ? [""] : (process.env.PATH ?? "").split(path.delimiter);
  for (const dir of dirs) {
    for (const ext of ["", ...exts]) {
      const file = path.join(dir, command + ext);
      try {
        if (fs.statSync(file).isFile()) return file;
      } catch {
        /* not here */
      }
    }
  }
  return undefined;
}

// ---- reading a terminal ----------------------------------------------------------------------

/** Terminal output as plain lines: colours dropped, cursor jumps turned into spaces and line breaks. */
export function plainText(raw: string): string {
  return raw
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    // Full-screen programs write "word, move right one, word" or "word, go to column 9, word" instead of spaces.
    .replace(/\x1b\[(\d*)C/g, (_m, n: string) => " ".repeat(Math.min(200, Number(n) || 1)))
    .replace(/\x1b\[\d*G/g, " ")
    .replace(/\x1b\[[0-9;?<>=!]*[A-Za-z@`~]/g, (m) => (/[ABEFHJdf]$/.test(m) ? "\n" : ""))
    .replace(/\x1b[()][A-Za-z0-9]|\x1b[=>78DEMc]/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((l) => l.replace(/\s+$/, ""))
    .filter((l) => l.trim())
    .join("\n");
}

/**
 * Just enough of a terminal to know what is on screen right now: where each character landed and
 * which line the selection arrow is on. Used to answer the one question the CLI may ask before it starts.
 */
export class Screen {
  private rows: string[][];
  private r = 0;
  private c = 0;
  /** An escape sequence cut in half by a chunk boundary waits here for its other half. */
  private pending = "";

  constructor(
    private readonly cols = 200,
    private readonly height = 50,
  ) {
    this.rows = Array.from({ length: height }, () => this.blank());
  }

  private blank(): string[] {
    return new Array<string>(this.cols).fill(" ");
  }

  private down(): void {
    this.r++;
    if (this.r >= this.height) {
      this.rows.shift();
      this.rows.push(this.blank());
      this.r = this.height - 1;
    }
  }

  write(chunk: string): void {
    const s = this.pending + chunk;
    this.pending = "";
    for (let i = 0; i < s.length; i++) {
      const ch = s[i]!;
      if (ch === "\x1b") {
        const next = s[i + 1];
        if (next === undefined) {
          this.pending = s.slice(i);
          return;
        }
        if (next === "[") {
          let j = i + 2;
          while (j < s.length && !/[A-Za-z@`~]/.test(s[j]!)) j++;
          if (j >= s.length) {
            this.pending = s.slice(i);
            return;
          }
          this.csi(s.slice(i + 2, j), s[j]!);
          i = j;
        } else if (next === "]") {
          let j = i + 2;
          while (j < s.length && s[j] !== "\x07" && !(s[j] === "\x1b" && s[j + 1] === "\\")) j++;
          if (j >= s.length) {
            this.pending = s.slice(i);
            return;
          }
          i = s[j] === "\x07" ? j : j + 1;
        } else if (next === "(" || next === ")") i += 2;
        else i += 1;
      } else if (ch === "\n") this.down();
      else if (ch === "\r") this.c = 0;
      else if (ch === "\b") this.c = Math.max(0, this.c - 1);
      else if (ch >= " ") {
        if (this.c >= this.cols) {
          this.c = 0;
          this.down();
        }
        this.rows[this.r]![this.c++] = ch;
      }
    }
  }

  private csi(params: string, final: string): void {
    const nums = params.split(";").map((p) => parseInt(p, 10));
    const n = nums[0] || 1;
    if (final === "A") this.r -= n;
    else if (final === "B") this.r += n;
    else if (final === "C") this.c += n;
    else if (final === "D") this.c -= n;
    else if (final === "E") [this.r, this.c] = [this.r + n, 0];
    else if (final === "F") [this.r, this.c] = [this.r - n, 0];
    else if (final === "G") this.c = n - 1;
    else if (final === "d") this.r = n - 1;
    else if (final === "H" || final === "f") [this.r, this.c] = [n - 1, (nums[1] || 1) - 1];
    else if (final === "J") {
      const mode = nums[0] || 0;
      if (mode >= 2) this.rows = this.rows.map(() => this.blank());
      else if (mode === 0) {
        this.rows[this.r]?.fill(" ", this.c);
        for (let k = this.r + 1; k < this.height; k++) this.rows[k] = this.blank();
      }
    } else if (final === "K") {
      const mode = nums[0] || 0;
      if (mode === 2) this.rows[this.r] = this.blank();
      else if (mode === 0) this.rows[this.r]?.fill(" ", this.c);
    }
    this.r = Math.min(this.height - 1, Math.max(0, this.r));
    this.c = Math.min(this.cols - 1, Math.max(0, this.c));
  }

  lines(): string[] {
    return this.rows.map((row) => row.join("").replace(/\s+$/, ""));
  }
}

const ARROW = /^\s*[❯>›▶]\s/;
const TRUST_YES = /Yes, I trust this folder/;

interface NodePty {
  spawn(file: string, args: string[], options: { name?: string; cols?: number; rows?: number; cwd?: string; env?: NodeJS.ProcessEnv }): {
    onData(fn: (data: string) => void): void;
    onExit(fn: (e: { exitCode: number; signal?: number }) => void): void;
    write(data: string): void;
    kill(signal?: string): void;
  };
}

/** Loaded on first use: it is a native module, and most launches of the app never start a cloud session. */
function loadPty(): NodePty {
  try {
    return require("@lydell/node-pty") as NodePty;
  } catch {
    throw new CloudError("terminal", "This build of CodeCork cannot open the hidden terminal Claude Code needs to start a cloud session.", "Start it yourself: run the command below in a terminal, then add the session here by its link.");
  }
}

/** What the CLI's output says went wrong, if it says so. Wording is the CLI's own (seen first-hand or in its docs). */
function diagnose(text: string, version: string): CloudError | undefined {
  const line = (re: RegExp): string | undefined => re.exec(text)?.[0]?.trim();
  if (/unknown option '?--(?:cloud|remote|teleport)/i.test(text)) return oldCli(version);
  if (TRUST_YES.test(text) || /this folder isn't trusted/i.test(text))
    return new CloudError("trust", "Claude Code wants to know that you trust this folder before it starts a cloud session from it.", "Trust it here, or run `claude` once in this folder and choose “Yes, I trust this folder”.");
  if (/Choose the text style that looks best|Select login method/i.test(text))
    return new CloudError("setup", "Claude Code has not finished its first-run setup on this computer.", "Run `claude` in a terminal once and go through its setup, then try again.");
  if (/aren't available with (?!this Console)[^.\n]+\./i.test(text))
    return new CloudError("provider", line(/Cloud sessions aren't available with [^\n]+/i) ?? "Cloud sessions are not available with this provider.", "Cloud sessions run on Anthropic's infrastructure: sign in with a claude.ai account (`claude auth login`).");
  if (/disabled by your organization's policy|Couldn't verify your organization's policy/i.test(text))
    return new CloudError("policy", line(/(?:Cloud sessions are disabled|Couldn't verify)[^\n]+/i) ?? "Your organization has cloud sessions turned off.", "An owner can turn them on at claude.ai/admin-settings/claude-code.");
  if (/Unable to get organization UUID|need a claude\.ai sign-in|require a claude\.ai login|with this Console sign-in|Please run \/login|Not logged in|Session expired/i.test(text))
    return new CloudError("signin", "Claude Code is not signed in with a claude.ai account, which cloud sessions need.", SIGN_IN_FIX);
  if (/requires an interactive terminal/i.test(text)) return new CloudError("terminal", "Claude Code only starts cloud sessions from a terminal, and the hidden one did not count as one.", "Run the command below in a terminal, then add the session here by its link.");
  const upload = /Not uploading this working tree:[^\n]*/i.exec(text);
  if (upload) return new CloudError("upload", upload[0].trim().slice(0, 300), "Push the branch to GitHub and install the Claude GitHub App on the repository, so the session can clone it instead.");
  if (/Unable to create cloud session|Session creation failed|No cloud session was created/i.test(text))
    return new CloudError("failed", line(/[^\n]*(?:Unable to create cloud session|Session creation failed|No cloud session was created)[^\n]*/i)?.slice(0, 300) ?? "Claude Code could not create the cloud session.", "Try again in a minute; status.claude.com shows outages.");
  return undefined;
}

function oldCli(version: string): CloudError {
  return new CloudError("cli-old", `Claude Code ${version || "on this computer"} is too old for cloud sessions.`, `Run \`claude update\` (CodeCork expects ${EXPECTED_VERSION} or later).`);
}

/** The last thing the CLI printed that reads like a sentence, for errors it did not word in a way known here. */
function lastWords(text: string): string {
  const lines = text.split("\n").map((l) => l.trim()).filter((l) => /[A-Za-z]{3}/.test(l) && !/^[\s─-╿▀-▟*.]+$/.test(l));
  const error = [...lines].reverse().find((l) => /^error\b/i.test(l));
  return (error ?? lines[lines.length - 1] ?? "").replace(/^error:\s*/i, "").slice(0, 300);
}

/** The session's page. Whatever host a link named, only Anthropic's own are kept: this address gets opened in the browser. */
function sessionUrl(host: string | undefined, id: string): string {
  const h = (host ?? "").toLowerCase();
  return `https://${/(^|\.)claude\.ai$/.test(h) ? h : "claude.ai"}/code/${id}`;
}

interface Created {
  id: string;
  url: string;
  title?: string;
  note?: string;
  /** The id is the last thing printed so far, so the rest of it may still be on its way. */
  open?: boolean;
}

/** The new session's id and link, from the lines the CLI prints once it exists. */
export function parseCreated(text: string): Created | undefined {
  const link = SESSION_URL.exec(text);
  const match = link ?? new RegExp(`claude --teleport\\s+(${ID.source})`).exec(text) ?? new RegExp(`Session ID:\\s*(${ID.source})`).exec(text);
  const id = link?.[2] ?? match?.[1];
  if (!match || !id) return undefined;
  const open = match.index + match[0].length >= text.trimEnd().length || undefined;
  const title = /Created (?:cloud|remote) session:[ \t]*([^\n]+)/.exec(text)?.[1]?.trim().slice(0, 80);
  const note = [/^Branch [^\n]+ is not on GitHub[^\n]*/m, /^Left on this machine:[^\n]*/m]
    .map((re) => re.exec(text)?.[0]?.trim())
    .filter(Boolean)
    .join(" ")
    .slice(0, 400);
  return { id, url: sessionUrl(link?.[1], id), title: title || undefined, note: note || undefined, open };
}

interface LaunchOptions {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeout: number;
  quiet: number;
  linger: number;
  trust: boolean;
  version: string;
  running: Set<{ kill(): void }>;
}

/** Runs the CLI in a hidden terminal until it names the session it created, asks something, fails or goes silent. */
function launch(o: LaunchOptions): Promise<Created> {
  const pty = loadPty();
  return new Promise<Created>((resolve, reject) => {
    let term: ReturnType<NodePty["spawn"]>;
    try {
      term = pty.spawn(o.command, o.args, { name: "xterm-256color", cols: 200, rows: 50, cwd: o.cwd, env: o.env });
    } catch {
      reject(new CloudError("cli-missing", `Claude Code could not be started (\`${o.command}\`).`, "Install it, or set its path in Settings."));
      return;
    }
    let raw = "";
    let screen = new Screen();
    let exit: number | undefined;
    let settled = false;
    let trusted = false;
    let answering = false;
    /** An id that ended where the output ended, and since when: it counts once more text follows, the CLI leaves, or nothing has changed for a while. */
    let seen: { id: string; at: number } | undefined;
    let quietTimer: NodeJS.Timeout | undefined;
    const handle = { kill: () => kill() };
    o.running.add(handle);

    const kill = (): void => {
      try {
        term.kill();
      } catch {
        /* already gone */
      }
    };
    const settle = (fn: () => void, leaveRunning = false): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearTimeout(quietTimer);
      if (leaveRunning && exit === undefined) {
        // The session exists. Give the CLI a moment to finish on its own, then close the terminal: the work is in the cloud.
        setTimeout(() => {
          kill();
          o.running.delete(handle);
        }, o.linger).unref();
      } else {
        kill();
        o.running.delete(handle);
      }
      fn();
    };
    const fail = (err: CloudError): void => settle(() => reject(err));

    const deadline = setTimeout(() => {
      const said = lastWords(plainText(raw));
      fail(new CloudError("timeout", `Claude Code did not answer within ${Math.round(o.timeout / 1000)} seconds${said ? ` (it last said: “${said}”)` : ""}.`, "Check claude.ai/code before trying again: the session may have been created anyway."));
    }, o.timeout);

    /** Moves the selection to "Yes, I trust this folder" and confirms, looking at the screen after every key. */
    const answerTrust = async (): Promise<void> => {
      answering = true;
      const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
      for (let step = 0; step < 12 && !settled && exit === undefined; step++) {
        const lines = screen.lines();
        const yes = lines.findIndex((l) => TRUST_YES.test(l));
        const arrow = lines.findIndex((l) => ARROW.test(l));
        if (yes < 0 || arrow < 0) {
          // Still being painted, or already repainted after a key: look again in a moment.
          await wait(Math.max(120, o.quiet));
          continue;
        }
        if (yes === arrow) {
          trusted = true;
          // What is on screen now belongs to the question; what comes next is the answer to the launch.
          raw = "";
          screen = new Screen();
          term.write("\r");
          answering = false;
          return;
        }
        term.write(arrow < yes ? "\x1b[B" : "\x1b[A");
        await wait(Math.max(120, o.quiet));
      }
      answering = false;
      if (!settled) fail(new CloudError("trust", "Claude Code asked whether you trust this folder, and CodeCork could not answer it.", "Run `claude` once in this folder, choose “Yes, I trust this folder”, then try again."));
    };

    const read = (): void => {
      if (settled || answering) return;
      const stream = plainText(raw);
      const made = parseCreated(stream);
      if (made) {
        // A link cut off by the end of the output so far may be half a link.
        if (seen?.id !== made.id) seen = { id: made.id, at: Date.now() };
        if (!made.open || exit !== undefined || Date.now() - seen.at >= STABLE) settle(() => resolve({ ...made, open: undefined }), true);
        else
          quietTimer ??= setTimeout(() => {
            quietTimer = undefined;
            read();
          }, o.quiet);
        return;
      }
      // Both readings: the stream in order (survives a cleared screen) and the screen as it stands (exact wording).
      const text = `${stream}\n${screen.lines().filter((l) => l.trim()).join("\n")}`;
      const problem = diagnose(text, o.version);
      if (problem?.code === "trust" && o.trust && !trusted && exit === undefined) {
        void answerTrust();
        return;
      }
      if (problem) {
        fail(problem);
        return;
      }
      if (exit === undefined) return;
      const said = lastWords(text);
      if (exit !== 0) fail(new CloudError("failed", said ? `Claude Code could not start the cloud session: ${said}` : `Claude Code stopped (exit code ${exit}) without starting a cloud session.`));
      else fail(new CloudError("garbage", "Claude Code finished without saying which cloud session it created.", "Look for it at claude.ai/code; you can add it here by its link."));
    };

    term.onData((data) => {
      if (settled) return;
      raw = (raw + data).slice(-400_000);
      screen.write(data);
      // Read a beat after output arrives, not on every byte: a screen caught mid-paint has half of every line.
      // Not "once it goes silent" either: a spinner never does.
      quietTimer ??= setTimeout(() => {
        quietTimer = undefined;
        read();
      }, o.quiet);
    });
    term.onExit((e) => {
      exit = e.exitCode ?? 1;
      if (settled) {
        o.running.delete(handle);
        return;
      }
      clearTimeout(quietTimer);
      // The last bytes can still be on their way out of the terminal.
      quietTimer = setTimeout(() => {
        quietTimer = undefined;
        read();
      }, Math.min(o.quiet, 60));
    });
  });
}

// ---- the project's git state --------------------------------------------------------------

interface GitState {
  repo: boolean;
  commits: boolean;
  branch?: string;
  /** The branch it tracks, when that branch still exists on the remote. */
  upstream?: string;
  ahead: number;
  /** Changed tracked files. */
  dirty: number;
  untracked: number;
  remoteHost?: string;
  /** "owner/name". */
  remoteRepo?: string;
  hasRemote: boolean;
  /** git itself is missing. */
  noGit: boolean;
}

/** Host and "owner/name" of a remote address; any user name or token in it is dropped. */
export function parseRemote(url: string): { host: string; repo: string } | undefined {
  const clean = url.trim();
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(clean);
  let host: string | undefined;
  let rest: string | undefined;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(clean)) {
    try {
      const u = new URL(clean);
      host = u.hostname;
      rest = u.pathname;
    } catch {
      return undefined;
    }
  } else if (scp) {
    host = scp[1];
    rest = scp[2];
  }
  if (!host || !rest) return undefined;
  const repo = rest.replace(/^\/+/, "").replace(/\.git\/?$/, "").replace(/\/+$/, "");
  return repo ? { host: host.toLowerCase(), repo } : undefined;
}

/** github.com, or a GitHub Enterprise Server by its usual name (github.example.com). */
const isGitHub = (host: string | undefined): boolean => !!host && /(^|\.)github\.[a-z0-9.-]+$/.test(host);

// ---- the service ---------------------------------------------------------------------------

interface CloudFile {
  sessions: CloudSession[];
  /** Sessions taken off this project's list by hand, so the account's list does not put them back. */
  hidden?: string[];
}

function validSession(s: unknown): s is CloudSession {
  if (!s || typeof s !== "object") return false;
  const v = s as Partial<CloudSession>;
  return typeof v.id === "string" && ID_ONLY.test(v.id) && v.url === sessionUrl(/^https:\/\/([^/]+)\//.exec(String(v.url))?.[1], v.id) && typeof v.title === "string" && typeof v.createdAt === "number";
}

/**
 * A session as read back from its file: whatever is not the shape it should be is dropped, so a damaged or
 * hand-edited file cannot put a strange branch name in front of git or a strange link in the window.
 */
function tidy(s: CloudSession): CloudSession {
  const text = (v: unknown, max: number): string | undefined => (typeof v === "string" && v.length <= max ? v : undefined);
  const work = s.work && typeof s.work === "object" ? { branch: validBranch(s.work.branch) ? s.work.branch : undefined, pr: typeof s.work.pr === "string" && PULL_REQUEST.test(s.work.pr) ? s.work.pr : undefined } : undefined;
  return {
    id: s.id,
    url: s.url,
    title: s.title.slice(0, 200),
    prompt: text(s.prompt, 4000),
    createdAt: s.createdAt,
    branch: typeof s.branch === "string" && s.branch.length <= 250 && !s.branch.startsWith("-") ? s.branch : undefined,
    state: (["cloud", "local", "archived", "missing"] as CloudState[]).includes(s.state) ? s.state : "cloud",
    note: text(s.note, 2000),
    chat: text(s.chat, 200),
    phase: (["working", "waiting", "done", "failed", "stopped"] as CloudPhase[]).includes(s.phase as CloudPhase) ? s.phase : undefined,
    updatedAt: typeof s.updatedAt === "number" && Number.isFinite(s.updatedAt) ? s.updatedAt : undefined,
    repo: typeof s.repo === "string" && /^[\w.-]{1,100}\/[\w.-]{1,100}$/.test(s.repo) ? s.repo : undefined,
    work: work && (work.branch || work.pr) ? work : undefined,
    unread: s.unread === true ? true : undefined,
    mirror: s.mirror && typeof s.mirror === "object" ? s.mirror : undefined,
    heads: Array.isArray(s.heads) ? s.heads.filter(validBranch).slice(0, 200) : undefined,
  };
}

function titleFrom(text: string): string {
  const line = text.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
  const clean = line.replace(/\s+/g, " ");
  return clean.length > 64 ? `${clean.slice(0, 63).trimEnd()}…` : clean || "Cloud session";
}

export function cloudService(app: App, options: CloudOptions = {}): Service {
  const t = {
    start: options.startTimeout ?? 180_000,
    send: options.sendTimeout ?? 60_000,
    teleport: options.teleportTimeout ?? 300_000,
    probe: options.probeTimeout ?? 15_000,
    quiet: options.quiet ?? 150,
    linger: options.linger ?? 1500,
  };
  const files = new Map<string, JsonFile<CloudFile>>();
  /** Sessions being created, per project folder: shown in the list while the CLI works. */
  const starting = new Map<string, Map<string, { session: CloudSession; promise: Promise<StartResult> }>>();
  const teleporting = new Set<string>();
  const running = new Set<{ kill(): void }>();
  let cliCache: { command: string; at: number; value: Promise<CliInfo> } | undefined;
  let authCache: { command: string; at: number; value: Promise<CloudCheck> } | undefined;
  let disposed = false;

  const command = (): string => app.settings.get().claudePath || "claude";

  const store = (root: string): JsonFile<CloudFile> => {
    const key = projectKey(root);
    let file = files.get(key);
    if (!file) {
      file = new JsonFile<CloudFile>(path.join(app.opts.dataDir, "cloud", `${key}.json`), { sessions: [] }, 200);
      const v = file.value;
      v.sessions = (Array.isArray(v.sessions) ? v.sessions : []).filter(validSession).map(tidy);
      v.hidden = (Array.isArray(v.hidden) ? v.hidden : []).filter((h) => typeof h === "string" && ID_ONLY.test(h)).slice(-300);
      files.set(key, file);
    }
    return file;
  };

  /** Saves at once (a started session must not be lost to a crash) and tells every window. */
  const changed = (root: string): void => {
    files.get(projectKey(root))?.write();
    app.push("cloud", "changed", { root });
  };

  const find = (root: string, sessionId: unknown): CloudSession => {
    if (typeof sessionId !== "string" || !ID_ONLY.test(sessionId)) throw new Error("That is not a cloud session id");
    const session = store(root).value.sessions.find((s) => s.id === sessionId);
    if (!session) throw new Error("That cloud session is not on this project's list any more");
    return session;
  };

  const git = async (root: string, args: string[]): Promise<Ran> =>
    run("git", args, { cwd: root, timeout: Math.min(t.probe, 8000), env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" } }, running);

  async function gitState(root: string): Promise<GitState> {
    const state: GitState = { repo: false, commits: false, ahead: 0, dirty: 0, untracked: 0, hasRemote: false, noGit: false };
    const inside = await git(root, ["rev-parse", "--is-inside-work-tree"]);
    if (inside.missing) return { ...state, noGit: true };
    if (inside.code !== 0 || inside.stdout.trim() !== "true") return state;
    state.repo = true;
    const [status, remotes] = await Promise.all([git(root, ["status", "--porcelain=v2", "--branch", "--untracked-files=normal"]), git(root, ["remote"])]);
    let counted = false;
    for (const line of status.stdout.split("\n")) {
      if (line.startsWith("# branch.oid ")) state.commits = !line.includes("(initial)");
      else if (line.startsWith("# branch.head ")) state.branch = line.slice(14).trim() === "(detached)" ? undefined : line.slice(14).trim();
      else if (line.startsWith("# branch.upstream ")) state.upstream = line.slice(18).trim();
      else if (line.startsWith("# branch.ab ")) {
        counted = true;
        state.ahead = Number(/\+(\d+)/.exec(line)?.[1] ?? 0);
      }
      else if (line.startsWith("? ")) state.untracked++;
      else if (/^[12u] /.test(line)) state.dirty++;
    }
    // git names an upstream even after it was deleted on the remote; it only counts commits against one that exists.
    const tracked = state.upstream?.split("/")[0];
    if (!counted) state.upstream = undefined;
    const names = remotes.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
    state.hasRemote = names.length > 0;
    // The branch's own remote if it has one, else "origin", else whichever there is.
    const name = (tracked && names.includes(tracked) ? tracked : undefined) ?? (names.includes("origin") ? "origin" : names[0]);
    if (name) {
      const url = await git(root, ["remote", "get-url", name]);
      const parsed = parseRemote(url.stdout);
      state.remoteHost = parsed?.host;
      state.remoteRepo = parsed?.repo;
    }
    return state;
  }

  interface CliInfo {
    missing: boolean;
    /** It is there but did not answer in time. */
    slow: boolean;
    version: string;
    /** The flag that creates a session: `--cloud`, or its older spelling `--remote`. */
    flag?: "--cloud" | "--remote";
    teleport: boolean;
  }

  /** Version and flags of the installed CLI. Asked again after a minute, so an update is noticed without a restart. */
  function cli(fresh = false): Promise<CliInfo> {
    const cmd = command();
    if (!fresh && cliCache && cliCache.command === cmd && Date.now() - cliCache.at < 60_000) return cliCache.value;
    const value = (async (): Promise<CliInfo> => {
      const [version, help] = await Promise.all([
        run(cmd, ["--version"], { timeout: t.probe, env: cliEnv(), safeForShell: true }, running),
        run(cmd, ["--help"], { timeout: t.probe, env: cliEnv(), safeForShell: true }, running),
      ]);
      const text = help.stdout + help.stderr;
      return {
        missing: version.missing || (!version.timedOut && version.code !== 0 && !/\d+\.\d+/.test(version.stdout)),
        slow: version.timedOut,
        version: /\d+\.\d+\.\d+[\w.-]*/.exec(version.stdout)?.[0] ?? "",
        flag: /(^|\s)--cloud\b/m.test(text) ? "--cloud" : /(^|\s)--remote(?![\w-])/m.test(text) ? "--remote" : undefined,
        teleport: /(^|\s)--teleport\b/m.test(text),
      };
    })();
    cliCache = { command: cmd, at: Date.now(), value };
    return value;
  }

  /** Who the CLI is signed in as, as far as cloud sessions care. */
  function account(fresh = false): Promise<CloudCheck> {
    const cmd = command();
    if (!fresh && authCache && authCache.command === cmd && Date.now() - authCache.at < 20_000) return authCache.value;
    const value = (async (): Promise<CloudCheck> => {
      const r = await run(cmd, ["auth", "status", "--json"], { timeout: t.probe, env: cliEnv(), safeForShell: true }, running);
      let info: { loggedIn?: unknown; authMethod?: unknown; apiProvider?: unknown; subscriptionType?: unknown } | undefined;
      try {
        info = JSON.parse(r.stdout.slice(r.stdout.indexOf("{"))) as typeof info;
      } catch {
        info = undefined;
      }
      if (!info || typeof info !== "object") return { id: "account", level: "warn", title: "Could not check whether Claude Code is signed in", fix: "If starting fails, run `claude auth login` in a terminal." };
      const method = typeof info.authMethod === "string" ? info.authMethod : "";
      if (info.loggedIn !== true || method === "none") return { id: "account", level: "block", title: "Claude Code is not signed in", fix: SIGN_IN_FIX };
      if (method === "third_party" || (typeof info.apiProvider === "string" && info.apiProvider !== "firstParty"))
        return { id: "account", level: "block", title: "Claude Code is set up for another provider, and cloud sessions run on Anthropic's own", fix: SIGN_IN_FIX };
      if (method === "claude.ai") {
        const plan = typeof info.subscriptionType === "string" && info.subscriptionType ? ` (${info.subscriptionType})` : "";
        return { id: "account", level: "ok", title: `Signed in with claude.ai${plan}` };
      }
      if (method === "api_key" || method === "api_key_helper" || method === "oauth_token")
        return { id: "account", level: "block", title: `Claude Code is signed in with ${method === "oauth_token" ? "a token" : "an API key"}, and cloud sessions need a claude.ai sign-in`, fix: SIGN_IN_FIX };
      return { id: "account", level: "warn", title: "Could not tell which kind of account Claude Code uses", fix: "Cloud sessions need a claude.ai sign-in (Pro, Max, Team or Enterprise)." };
    })();
    authCache = { command: cmd, at: Date.now(), value };
    return value;
  }

  async function status(fresh?: boolean): Promise<CloudStatus> {
    const root = app.root();
    const force = fresh === true;
    const [info, state] = await Promise.all([cli(force), gitState(root)]);
    const checks: CloudCheck[] = [];

    if (info.missing) checks.push({ id: "cli", level: "block", title: `Claude Code was not found (\`${command()}\`)`, fix: "Install Claude Code, or set its path in Settings." });
    else if (info.slow) checks.push({ id: "cli", level: "block", title: "Claude Code did not answer", fix: "Run `claude --version` in a terminal to see what holds it up." });
    else if (!info.flag) {
      const old = oldCli(info.version);
      checks.push({ id: "cli", level: "block", title: old.message, fix: old.fix });
    } else {
      checks.push({ id: "cli", level: "ok", title: `Claude Code ${info.version}` });
      checks.push(await account(force));
    }

    if (state.noGit) checks.push({ id: "repo", level: "block", title: "git is not installed", fix: "Cloud sessions start from a git repository: install git first." });
    else if (!state.repo) checks.push({ id: "repo", level: "block", title: "This folder is not a git repository", fix: "Run `git init`, then commit your files: a cloud session starts from a repository." });
    else if (!state.commits) checks.push({ id: "repo", level: "block", title: "This repository has no commits yet", fix: "Commit your files first (`git add -A && git commit -m \"Start\"`)." });
    else {
      const github = isGitHub(state.remoteHost);
      if (!state.hasRemote || !state.remoteHost)
        checks.push({ id: "remote", level: "warn", title: "No GitHub remote: a copy of this repository is uploaded instead", fix: "Fine for a one-off. The session cannot push its work back; add a GitHub remote for that." });
      else if (!github)
        checks.push({ id: "remote", level: "warn", title: `The remote is on ${state.remoteHost}, not GitHub: a copy of this repository is uploaded instead`, fix: "The session cannot push its work back to that host." });
      else checks.push({ id: "remote", level: "ok", title: `GitHub: ${state.remoteRepo ?? state.remoteHost}` });

      if (github) {
        // The cloud clones from GitHub: whatever is only on this machine is not there.
        if (!state.branch) checks.push({ id: "branch", level: "warn", title: "No branch is checked out", fix: "The session starts from the repository's default branch. Check out a branch and push it to start from your work." });
        else if (!state.upstream) checks.push({ id: "branch", level: "warn", title: `Branch ${state.branch} is not on GitHub`, fix: `The session would start from older code. Push it first: \`git push -u origin ${state.branch}\`.` });
        else if (state.ahead > 0) checks.push({ id: "branch", level: "warn", title: `${state.ahead} commit${state.ahead === 1 ? " is" : "s are"} not pushed`, fix: "The cloud session will not see them. Run `git push` first." });
        else checks.push({ id: "branch", level: "ok", title: `${state.branch} is pushed` });
        const loose = state.dirty + state.untracked;
        if (loose > 0) checks.push({ id: "changes", level: "warn", title: `${loose} uncommitted change${loose === 1 ? "" : "s"} will stay on this computer`, fix: "Commit and push what the cloud session should see." });
      } else if (state.untracked > 0) {
        // An upload carries changes to tracked files, but nothing git has never been told about.
        checks.push({ id: "changes", level: "warn", title: `${state.untracked} new file${state.untracked === 1 ? " is" : "s are"} not tracked and will not be uploaded`, fix: "Run `git add` on the files the cloud session should see." });
      }
    }
    return { ready: !checks.some((c) => c.level === "block"), checks, version: info.version || undefined, branch: state.branch, repo: isGitHub(state.remoteHost) ? state.remoteRepo : undefined };
  }

  const pendingOf = (root: string): CloudSession[] => [...(starting.get(root)?.values() ?? [])].map((p) => p.session);

  function list(): CloudSession[] {
    const root = app.root();
    return [...pendingOf(root), ...store(root).value.sessions.map((s) => live.visible(s, root))].sort((a, b) => b.createdAt - a.createdAt);
  }

  /** The session can be on this project's list again (it was started, added or opened by hand). */
  const unhide = (root: string, sessionId: string): void => {
    const v = store(root).value;
    v.hidden = (v.hidden ?? []).filter((h) => h !== sessionId);
  };

  const record = (root: string, session: CloudSession): CloudSession => {
    const v = store(root).value;
    v.sessions = [session, ...v.sessions.filter((s) => s.id !== session.id)].slice(0, MAX_SESSIONS);
    return session;
  };

  async function create(root: string, prompt: string, req: StartRequest): Promise<StartResult> {
    try {
      const info = await cli();
      const cmd = command();
      if (info.missing || info.slow) throw new CloudError("cli-missing", info.slow ? "Claude Code did not answer." : `Claude Code was not found (\`${cmd}\`).`, info.slow ? "Run `claude --version` in a terminal to see what holds it up." : "Install Claude Code, or set its path in Settings.");
      if (!info.flag) throw oldCli(info.version);
      const file = program(cmd);
      const state = await gitState(root);
      if (!state.repo || !state.commits) throw new CloudError("repo", state.repo ? "This repository has no commits yet." : "This folder is not a git repository.", "A cloud session starts from a repository with at least one commit.");
      // A task that begins with a dash would be read as another flag unless it is glued to this one.
      const args = prompt.startsWith("-") ? [`${info.flag}=${prompt}`] : [info.flag, prompt];
      if (req.model) args.push("--model", req.model);
      // A remote the cloud cannot clone from: the CLI's own switch for sending the local repository instead.
      const env = cliEnv(state.hasRemote && state.remoteHost && !isGitHub(state.remoteHost) ? { CCR_FORCE_BUNDLE: "1" } : {});
      const made = await launch({ command: file, args, cwd: root, env, timeout: t.start, quiet: t.quiet, linger: t.linger, trust: req.trust === true, version: info.version, running });
      // It was handed a task a moment ago, so it is working: when it stops, that is news.
      const session = record(root, { id: made.id, url: made.url, title: made.title ?? titleFrom(prompt), prompt: prompt.slice(0, 4000), createdAt: Date.now(), updatedAt: Date.now(), phase: "working", branch: state.branch, repo: isGitHub(state.remoteHost) ? state.remoteRepo : undefined, state: "cloud", note: made.note });
      unhide(root, session.id);
      live.adopt(root, session);
      return { id: session.id, url: session.url, session: live.visible(session, root) };
    } catch (err) {
      const problem = problemOf(err);
      // The sign-in may have changed under the cached answer.
      if (problem.code === "signin") authCache = undefined;
      app.log(`cloud start failed (${problem.code}): ${problem.message}`);
      return { error: problem };
    }
  }

  function start(req: StartRequest): Promise<StartResult> {
    const root = app.root();
    const raw = typeof req?.prompt === "string" ? req.prompt.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "") : "";
    const prompt = raw.trim();
    const invalid = (message: string, fix?: string): Promise<StartResult> => Promise.resolve({ error: { code: "invalid", message, fix } });
    if (!prompt) return invalid("Describe the task first.");
    const max = process.platform === "win32" ? MAX_PROMPT_WINDOWS : MAX_PROMPT;
    if (prompt.length > max) return invalid(`That task is too long to hand over (${prompt.length.toLocaleString()} characters; the limit is ${max.toLocaleString()}).`, "Put the details in a file in the repository and point the task at it.");
    // The CLI reads a session id or link after --cloud as "that session", not as a task; and a link in the
    // task would be mistaken for the new session's own when the CLI echoes it.
    if (ID.test(prompt)) return invalid("The task contains a cloud session id or link.", "Take it out of the task. To list a session that already exists, use “Add by link”.");
    if (req.model !== undefined && (typeof req.model !== "string" || !/^[A-Za-z0-9][\w.:\[\]-]{0,80}$/.test(req.model))) return invalid("That model name does not look right.");

    const mine = starting.get(root) ?? new Map<string, { session: CloudSession; promise: Promise<StartResult> }>();
    starting.set(root, mine);
    // A second click on Start with the same task joins the first instead of making a twin.
    const same = mine.get(prompt);
    if (same) return same.promise;
    if ([...starting.values()].reduce((n, m) => n + m.size, 0) >= MAX_RUNNING) return Promise.resolve({ error: { code: "busy", message: "Several cloud sessions are already being started.", fix: "Wait for one of them, then try again." } });

    const key = newId();
    const session: CloudSession = { id: `starting_${key}`, url: "", title: titleFrom(prompt), prompt: prompt.slice(0, 4000), createdAt: Date.now(), state: "starting" };
    const promise = create(root, prompt, { ...req, prompt }).finally(() => {
      mine.delete(prompt);
      if (mine.size === 0 && starting.get(root) === mine) starting.delete(root);
      if (!disposed) changed(root);
    });
    mine.set(prompt, { session, promise });
    app.push("cloud", "changed", { root });
    return promise;
  }

  function add(ref: string, title?: string): CloudSession {
    const root = app.root();
    const text = typeof ref === "string" ? ref.trim() : "";
    const link = SESSION_URL.exec(text);
    const sessionId = link?.[2] ?? (ID_ONLY.test(text) ? text : /^(?:[a-z0-9.-]+\/code\/)((?:session|cse)_[A-Za-z0-9_-]{4,120})/i.exec(text)?.[1]);
    if (!sessionId) throw new Error("Paste the session's link (https://claude.ai/code/session_…) or its id");
    const existing = store(root).value.sessions.find((s) => s.id === sessionId);
    if (existing) return live.visible(existing, root);
    const name = typeof title === "string" ? title.replace(/\s+/g, " ").trim().slice(0, 80) : "";
    const session = record(root, { id: sessionId, url: sessionUrl(link?.[1], sessionId), title: name || `Cloud session ${sessionId.replace(/^(?:session|cse)_/, "").slice(0, 8)}`, createdAt: Date.now(), state: "cloud" });
    unhide(root, sessionId);
    live.adopt(root, session);
    changed(root);
    return session;
  }

  async function send(sessionId: string, message: string): Promise<SendResult> {
    const root = app.root();
    const session = find(root, sessionId);
    const text = typeof message === "string" ? message.trim() : "";
    if (!text) return { error: { code: "invalid", message: "Write a message first." } };
    if (text.length > MAX_MESSAGE) return { error: { code: "invalid", message: "That message is too long." } };
    const info = await cli();
    if (info.missing || !info.flag) return { error: (info.missing ? new CloudError("cli-missing", "Claude Code was not found.", "Install it, or set its path in Settings.") : oldCli(info.version)).problem() };
    // The message travels on stdin, so nothing in it can be read as a flag or by a shell.
    const r = await run(command(), ["-p", info.flag, session.id, "--output-format", "json"], { cwd: root, timeout: t.send, input: text, env: cliEnv(), safeForShell: true }, running);
    if (r.missing) return { error: { code: "cli-missing", message: "Claude Code was not found.", fix: "Install it, or set its path in Settings." } };
    if (r.timedOut) return { error: { code: "timeout", message: "Claude Code did not answer in time.", fix: "The message may still have been delivered: check the session in the browser." } };
    let reply: { ok?: unknown; url?: unknown; error?: unknown } = {};
    for (const line of r.stdout.split("\n").reverse()) {
      try {
        const parsed = JSON.parse(line) as typeof reply;
        if (parsed && typeof parsed === "object" && "ok" in parsed) {
          reply = parsed;
          break;
        }
      } catch {
        /* not the result line */
      }
    }
    if (reply.ok === true && r.code === 0) {
      if (session.state === "archived" || session.state === "missing") {
        session.state = session.chat ? "local" : "cloud";
        changed(root);
      }
      return { ok: true, url: session.url };
    }
    const said = typeof reply.error === "string" ? reply.error : lastWords(plainText(r.stderr || r.stdout));
    const next: CloudState | undefined = /is archived/i.test(said) ? "archived" : /Session not found/i.test(said) ? "missing" : undefined;
    if (next && session.state !== next) {
      session.state = next;
      changed(root);
    }
    if (next === "archived") return { error: { code: "archived", message: "That cloud session is archived and no longer takes messages.", fix: "Start a new one, or unarchive it at claude.ai/code." } };
    if (next === "missing") return { error: { code: "missing", message: "Claude Code cannot find that cloud session on the account it is signed in to.", fix: "It may have been deleted, or belong to another account." } };
    const known = diagnose(`${said}\n${r.stderr}`, info.version);
    if (known) return { error: known.problem() };
    return { error: { code: said ? "failed" : "garbage", message: said ? `The message was not delivered: ${said}` : "Claude Code did not say whether the message was delivered.", fix: said ? undefined : "Check the session in the browser." } };
  }

  function open(sessionId: string): { url: string; opened: boolean } {
    const session = find(app.root(), sessionId);
    const external = app.opts.platform?.openExternal;
    if (!external) return { url: session.url, opened: false };
    external(session.url);
    return { url: session.url, opened: true };
  }

  async function teleport(sessionId: string): Promise<TeleportResult> {
    const root = app.root();
    const session = find(root, sessionId);
    const chats = app.store.chatsFor(root);
    // Already here: the chat that continues it is the thing to show, not a second copy.
    if (session.chat && chats.get(session.chat)) {
      chats.open(session.chat);
      app.pushState();
      return { chat: session.chat, existing: true };
    }
    if (teleporting.has(root)) return { error: { code: "busy", message: "Another cloud session is being brought here right now.", fix: "Wait for it to finish." } };
    if ((app.session()?.tasks.busy ?? 0) > 0) return { error: { code: "busy", message: "Claude is working in this project.", fix: "Bringing a cloud session here switches git branches: wait for the running turn, then try again." } };
    teleporting.add(root);
    try {
      const info = await cli();
      if (info.missing) throw new CloudError("cli-missing", "Claude Code was not found.", "Install it, or set its path in Settings.");
      if (!info.teleport) throw oldCli(info.version);
      const before = await gitState(root);
      if (!before.repo) throw new CloudError("repo", "This folder is not a git repository.", "Open a checkout of the repository the cloud session works on.");
      if (before.dirty > 0) throw new CloudError("dirty", `${before.dirty} file${before.dirty === 1 ? " has" : "s have"} uncommitted changes.`, "Commit or stash them first: bringing the session here checks out its branch.");
      const started = Date.now();
      // One turn that only has to load the conversation and say where it stands. No MCP servers, as in every
      // chat here; nothing in print mode can ask for permission, so anything not already allowed is refused.
      const r = await run(program(command()), ["--teleport", session.id, "--strict-mcp-config", "--output-format", "json", "-p", RECAP], { cwd: root, timeout: t.teleport, env: cliEnv(), safeForShell: false }, running);
      if (r.missing) throw new CloudError("cli-missing", "Claude Code was not found.", "Install it, or set its path in Settings.");
      if (r.timedOut) throw new CloudError("timeout", "Claude Code did not finish bringing the session here in time.", "Check `git status` in this folder, then try again.");
      let result: { type?: unknown; is_error?: unknown; result?: unknown; session_id?: unknown } | undefined;
      for (const line of r.stdout.split("\n").reverse()) {
        try {
          const parsed = JSON.parse(line) as typeof result;
          if (parsed && typeof parsed === "object" && parsed.type === "result") {
            result = parsed;
            break;
          }
        } catch {
          /* a log line */
        }
      }
      const local = typeof result?.session_id === "string" ? result.session_id : "";
      if (r.code !== 0 || !result || result.is_error === true || !local) {
        const said = lastWords(plainText(r.stderr)) || (typeof result?.result === "string" ? result.result.slice(0, 300) : "");
        if (/uncommitted changes/i.test(said)) throw new CloudError("dirty", "This folder has uncommitted changes.", "Commit or stash them first: bringing the session here checks out its branch.");
        if (/Session not found/i.test(said)) {
          session.state = "missing";
          changed(root);
          throw new CloudError("missing", "Claude Code cannot find that cloud session on the account it is signed in to.", "It may have been deleted, or belong to another account.");
        }
        const known = diagnose(`${said}\n${r.stderr}`, info.version);
        if (known) throw known;
        throw new CloudError(said ? "failed" : "garbage", said ? `Claude Code could not bring the session here: ${said}` : "Claude Code did not report a local session to continue.", said ? undefined : "Run `claude --teleport` in a terminal to see what it asks.");
      }
      const now = Date.now();
      const turn = newId();
      const recap = typeof result.result === "string" && result.result.trim() ? result.result.trim() : "The cloud session is here now. Ask for the next step.";
      const user: UserItem = { kind: "user", id: `u${turn}`, text: `Continue the cloud session “${session.title}” on this computer.` };
      const agent: AgentItem = { kind: "agent", id: turn, blocks: [{ type: "text", text: recap }], state: "done", ms: now - started };
      // `session` is what the chat engine resumes from on the next message, exactly as for a chat begun here.
      const chat: Chat = { id: newId(), title: session.title.slice(0, 80), createdAt: now, updatedAt: now, items: [user, agent], session: local, cloud: { url: session.url } };
      chats.add(chat);
      chats.open(chat.id);
      session.chat = chat.id;
      session.state = "local";
      changed(root);
      app.pushState();
      const after = await gitState(root);
      return { chat: chat.id, branch: after.branch && after.branch !== before.branch ? after.branch : undefined };
    } catch (err) {
      const problem = problemOf(err);
      if (problem.code === "signin") authCache = undefined;
      app.log(`cloud teleport failed (${problem.code}): ${problem.message}`);
      return { error: problem };
    } finally {
      teleporting.delete(root);
    }
  }

  function forget(sessionId: string): void {
    const root = app.root();
    const v = store(root).value;
    const before = v.sessions.length;
    v.sessions = v.sessions.filter((s) => s.id !== sessionId);
    if (typeof sessionId === "string" && ID_ONLY.test(sessionId)) {
      v.hidden = [...(v.hidden ?? []).filter((h) => h !== sessionId), sessionId].slice(-300);
      live.forget(root, sessionId);
    }
    if (v.sessions.length !== before) changed(root);
    else files.get(projectKey(root))?.save();
  }

  // ---- the living half: what sessions are doing, their chats, their branches ------------------

  let repoCache: { root: string; at: number; value: Promise<string | undefined> } | undefined;
  const live = liveCloud({
    app,
    timings: { pollActive: 5000, pollIdle: 20_000, pollBackground: 45_000, pollMax: 120_000, lease: 45_000, settle: 250, retry: 1000, maxRetry: 30_000, probe: t.probe, ...options.live },
    feed: { command, env: () => cliEnv(), cwd: () => app.root(), log: (line) => app.log(line), running },
    sessions: (root) => store(root).value.sessions,
    setSessions: (root, sessions) => {
      store(root).value.sessions = sessions;
    },
    hidden: (root) => store(root).value.hidden ?? [],
    unhide,
    save: (root) => files.get(projectKey(root))?.save(),
    changed,
    pending: pendingOf,
    repo: (root) => {
      // Asked on every look at the list; the answer only changes when a remote is added or renamed.
      if (!repoCache || repoCache.root !== root || Date.now() - repoCache.at > 30_000) repoCache = { root, at: Date.now(), value: gitState(root).then((g) => (isGitHub(g.remoteHost) ? g.remoteRepo : undefined)) };
      return repoCache.value;
    },
    sendOnce: (sessionId, message) => send(sessionId, message),
    noteBranches: options.noteBranches !== false,
    sessionUrl: (sessionId) => sessionUrl(undefined, sessionId),
  });
  app.remote = live.remote;

  app.hooks.on("dispose", () => {
    disposed = true;
    live.dispose();
    for (const child of [...running]) child.kill();
    for (const file of files.values()) file.flush();
  });

  const api: CloudApi = {
    status: (fresh) => status(fresh),
    list: async () => list(),
    start: (req) => start(req),
    add: async (ref, title) => add(ref, title),
    send: (sessionId, message) => send(sessionId, message),
    open: async (sessionId) => open(sessionId),
    teleport: (sessionId) => teleport(sessionId),
    forget: async (sessionId) => forget(sessionId),
    ...live.api,
  };
  return api as unknown as Service;
}
