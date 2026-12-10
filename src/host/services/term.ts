/**
 * The integrated terminal: real shells on pseudo-terminals, one per terminal
 * tab. A terminal belongs to the project it was opened in and outlives the
 * window showing it, so a reload or a re-opened tab finds the same shell with
 * its recent output.
 *
 * Output is numbered by its position in the stream. The window says how far
 * it has got (`ack`), and the host never sends more than a window's worth
 * ahead of that: a flood of output cannot pile up in the socket, it only
 * rolls through the bounded scrollback kept here.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { IPty } from "@lydell/node-pty";
import type { App, Service } from "../app";

/** Terminals one project may have, counting those whose tab is hidden. */
const MAX_TERMINALS = 12;
/** Recent output kept per terminal, in characters. */
const SCROLLBACK = 256 * 1024;
/** How far the scrollback may overshoot before it is cut back, so cutting is not done on every chunk. */
const SLACK = 64 * 1024;
const PUSH_MAX = 64 * 1024;
/** Output arriving within this many ms goes out as one message. */
const COALESCE_MS = 5;
/** How much may be on its way to the window before sending stops until it catches up. */
const WINDOW = 384 * 1024;
/** While the window is behind, the shell is read in bursts with short rests in between. */
const BURST = 128 * 1024;
/** Kept well under node-pty's 200 ms grace after a shell exits, or the last of its output would be lost. */
const REST_MS = 60;
const MAX_WRITE = 1024 * 1024;
const TITLE_MS = 200;
/** How long a closed terminal's programs get to leave on their own before they are killed. */
const KILL_MS = 300;

const ESC = "\x1b";
/** Screen modes a program may have switched on before the part of the output that was cut away. */
const MODES = new Set([1, 25, 47, 1000, 1002, 1003, 1004, 1005, 1006, 1015, 1047, 1049, 2004]);
const MODE_SET = new RegExp(`${ESC}(?:c|\\[\\?([\\d;]+)([hl]))`, "g");
const ALT_SCREEN = [47, 1047, 1049];
/** Puts the screen back to normal whatever the last program left behind. 1047, not 1049: the latter would also move the cursor. */
const SANE = `${ESC}[?1047l${ESC}[?1;1000;1002;1003;1004;1006;2004l${ESC}[?25h${ESC}[0m`;
/** Variables that describe this app or the terminal it was itself started from, not the user's environment. */
const DROP_ENV = /^(ELECTRON_RUN_AS_NODE|ELECTRON_NO_ATTACH_CONSOLE|ELECTRON_NO_ASAR|ELECTRON_ENABLE_LOGGING|ELECTRON_ENABLE_STACK_DUMPING|ORIGINAL_XDG_CURRENT_DESKTOP|CHROME_DESKTOP|CODECORK_\w+|TMUX|TMUX_PANE|STY|WINDOW|WINDOWID|TERMCAP|COLUMNS|LINES|OLDPWD)$/;
const LOGIN_SHELLS = new Set(["bash", "zsh", "fish", "sh", "ksh", "dash", "tcsh", "csh"]);
const WINDOWS = process.platform === "win32";

export interface TermOpenRequest {
  /** The terminal's name within the project: the part after "term:" in its tab's id. */
  id: string;
  cols: number;
  rows: number;
  /** The session the window was attached to and how much of its output it has, so only what is new comes back. */
  sid?: string;
  have?: number;
}

export interface TermInfo {
  /** Names this shell session in every later call and push. */
  sid: string;
  id: string;
  /** The running program or the folder the shell is in; empty at the prompt in the project folder. */
  title: string;
  /** Something other than the shell itself is in the foreground. */
  busy: boolean;
  /** False once the shell has exited. */
  running: boolean;
}

export interface TermAttach extends TermInfo {
  /** Output to write: everything kept when `reset`, otherwise what came after `have`. */
  replay: string;
  /** Position in the output stream after `replay`. */
  offset: number;
  /** The window must clear its screen before writing `replay`. */
  reset: boolean;
  /** A new shell was started by this call. */
  created: boolean;
}

export interface TermApi {
  /** Starts the terminal, or attaches to it when it already runs. */
  open(req: TermOpenRequest): TermAttach;
  write(sid: string, data: string): void;
  resize(sid: string, cols: number, rows: number): void;
  /** The window has drawn everything up to `offset`. */
  ack(sid: string, offset: number): void;
  /** Starts a fresh shell in a terminal whose shell has exited. */
  restart(sid: string, cols: number, rows: number): void;
  /** Forgets the kept output, so a cleared screen stays clear after a reload. */
  clear(sid: string): void;
  /** Ends the shell and everything started from it. */
  close(sid: string): void;
  /** The open project's terminals, including those without a tab. */
  list(): TermInfo[];
}

/** What the `term` service pushes. */
export type TermPush =
  | { name: "data"; data: { sid: string; at: number; data: string } }
  /** The window fell too far behind: clear the screen and draw this instead. */
  | { name: "sync"; data: { sid: string; replay: string; offset: number } }
  | { name: "title"; data: { sid: string; title: string; busy: boolean } }
  | { name: "exit"; data: { sid: string } }
  /** The terminal is gone (its project was closed). */
  | { name: "closed"; data: { sid: string } };

interface Term {
  sid: string;
  id: string;
  dir: string;
  /** Null once the shell has exited. */
  pty: IPty | null;
  /** The shell's own name, to tell "at the prompt" from "running something". */
  shell: string;
  cols: number;
  rows: number;
  /** The scrollback. `base` is the stream position of its first character. */
  buf: string;
  base: number;
  /** Screen modes in effect at `base`. */
  modes: Map<number, boolean>;
  /** Stream positions: sent to the window, and drawn by it. */
  sent: number;
  acked: number;
  burst: number;
  flushTimer?: NodeJS.Timeout;
  restTimer?: NodeJS.Timeout;
  titleTimer?: NodeJS.Timeout;
  lastPush: number;
  title: string;
  busy: boolean;
  subs: { dispose(): void }[];
}

type PtyLib = typeof import("@lydell/node-pty");

let lib: PtyLib | undefined;
function loadPty(): PtyLib {
  if (lib) return lib;
  try {
    // Native, and not part of every build: looked for only when a terminal is first opened.
    lib = require("@lydell/node-pty") as PtyLib;
  } catch {
    throw new Error("The terminal is not available in this build");
  }
  return lib;
}

// ---- which program to run -------------------------------------------------------

function isFile(file: string): boolean {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (!WINDOWS) fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** The full path of a program, searching PATH for a bare name. */
function which(program: string): string | null {
  const exts = WINDOWS && !path.extname(program) ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";") : [""];
  const dirs = /[\\/]/.test(program) ? [""] : (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      const full = dir ? path.join(dir, program + ext) : program + ext;
      if (isFile(full)) return full;
    }
  }
  return null;
}

/** "pwsh -NoLogo" -> ["pwsh", "-NoLogo"]. A path with spaces in it is kept whole when it exists. */
function words(command: string): string[] {
  const text = command.trim();
  if (!text) return [];
  if (isFile(text)) return [text];
  const out: string[] = [];
  for (const m of text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) out.push(m[1] ?? m[2] ?? m[3] ?? "");
  return out;
}

function programName(file: string): string {
  return path
    .basename(file.replace(/\\/g, "/"))
    .replace(/^-/, "")
    .replace(/\.exe$/i, "");
}

interface Shell {
  file: string;
  args: string[];
  name: string;
  /** Shown in the terminal when the shell from Settings could not be used. */
  note?: string;
}

function pickShell(setting: string): Shell {
  let fromUser = "";
  try {
    fromUser = os.userInfo().shell ?? "";
  } catch {
    /* no passwd entry */
  }
  const fallbacks = WINDOWS ? ["powershell.exe", process.env.COMSPEC ?? "", "cmd.exe"] : [process.env.SHELL ?? "", fromUser, "/bin/bash", "/bin/zsh", "/bin/sh"];
  const wanted = words(setting);
  for (const candidate of [wanted, ...fallbacks.map((f) => (f ? [f] : []))]) {
    const file = candidate[0] ? which(candidate[0]) : null;
    if (!file) continue;
    const name = programName(file);
    let args = candidate.slice(1);
    // A Mac app started from the Dock has almost no PATH; a login shell reads the user's profile and gets the real one.
    if (!args.length && process.platform === "darwin" && LOGIN_SHELLS.has(name)) args = ["-l"];
    const note = wanted.length && candidate !== wanted ? `"${setting.trim()}" was not found, so this is ${file}. Change the shell in Settings.` : undefined;
    return { file, args, name, note };
  }
  throw new Error("No shell was found to run in the terminal. Set one in Settings.");
}

function shellEnv(app: App): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !DROP_ENV.test(key)) env[key] = value;
  }
  // Electron hides the desktop's real name behind its own; programs started here want the real one.
  const desktop = process.env.ORIGINAL_XDG_CURRENT_DESKTOP;
  if (desktop && desktop !== "undefined") env.XDG_CURRENT_DESKTOP = desktop;
  // Hooks this app loads into the processes it runs itself are not for the user's own commands.
  if (env.NODE_OPTIONS && (env.NODE_OPTIONS.includes(app.opts.dist) || (app.opts.stampDir && env.NODE_OPTIONS.includes(app.opts.stampDir)))) delete env.NODE_OPTIONS;
  if (!WINDOWS && !env.LANG && !env.LC_ALL && !env.LC_CTYPE) env.LANG = process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8";
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  env.TERM_PROGRAM = "CodeCork";
  env.TERM_PROGRAM_VERSION = app.opts.version;
  return env;
}

// ---- finding and ending what a terminal started ---------------------------------

/** Every process in the given sessions: the shells that lead them, their jobs, and what those started. */
function sessionPids(sessions: Set<number>, ptys: IPty[]): number[] {
  const out = new Set<number>();
  try {
    if (process.platform === "linux") {
      for (const name of fs.readdirSync("/proc")) {
        if (/^\d+$/.test(name) && sessions.has(sessionOf(Number(name)))) out.add(Number(name));
      }
    } else if (ptys.length) {
      // No /proc: go by the terminal device each process is attached to.
      const ttys = new Set(ptys.map((p) => String((p as unknown as { ptsName?: string }).ptsName ?? "").replace(/^\/dev\//, "")).filter(Boolean));
      const table = execFileSync("ps", ["-A", "-o", "pid=,tty="], { encoding: "utf8", timeout: 2000 });
      for (const line of table.split("\n")) {
        const [pid, tty] = line.trim().split(/\s+/);
        if (pid && tty && ttys.has(tty)) out.add(Number(pid));
      }
    }
  } catch {
    /* the shells themselves are still signalled */
  }
  for (const p of ptys) out.add(p.pid);
  return [...out];
}

/** The session a process belongs to (Linux), or -1 when it is gone. */
function sessionOf(pid: number): number {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "latin1");
    // The command name sits in brackets and may itself hold spaces or brackets; the numbers follow the last one.
    return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[3]);
  } catch {
    return -1;
  }
}

function signal(pid: number, sig: NodeJS.Signals | 0): boolean {
  try {
    process.kill(pid, sig);
    return true;
  } catch {
    return false;
  }
}

/**
 * Ends the shells and everything in their sessions: a hangup first, as when a
 * terminal window is closed, then a kill for whatever ignored it. `wait` does
 * the second half before returning, for when the app is about to exit.
 */
function endProcesses(ptys: IPty[], wait: boolean): void {
  if (!ptys.length) return;
  const sessions = new Set(ptys.map((p) => p.pid));
  const first = WINDOWS ? [] : sessionPids(sessions, ptys);
  for (const pid of first) signal(pid, "SIGHUP");
  if (!WINDOWS && process.platform !== "linux") {
    // Without /proc, a process is found by its terminal device, and that name means nothing once the device is closed
    // below. So look once more while it still does: a shell caught in the middle of starting a program has finished by now.
    for (const pid of sessionPids(sessions, ptys)) {
      if (first.includes(pid)) continue;
      signal(pid, "SIGHUP");
      first.push(pid);
    }
  }
  for (const pty of ptys) {
    try {
      // Closing our end of the terminal is what tells the system the terminal is gone.
      const closer = pty as unknown as { destroy?: () => void };
      if (typeof closer.destroy === "function") closer.destroy();
      else pty.kill();
    } catch {
      /* already gone */
    }
  }
  if (WINDOWS) return;
  // Looked up again where that is possible: the shell may have started something between the first look and its hangup.
  const left = (): number[] => (process.platform === "linux" ? sessionPids(sessions, []) : first).filter((pid) => signal(pid, 0));
  if (!wait) {
    setTimeout(() => left().forEach((pid) => signal(pid, "SIGKILL")), KILL_MS).unref();
    return;
  }
  const nap = new Int32Array(new SharedArrayBuffer(4));
  for (let i = 0; i < 20 && left().length; i++) Atomics.wait(nap, 0, 0, 10);
  left().forEach((pid) => signal(pid, "SIGKILL"));
}

// ---- the service ------------------------------------------------------------------

function clampInt(value: unknown, lo: number, hi: number, fallback: number): number {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback;
}

/** Records which of the screen modes `text` leaves switched on or off. */
function noteModes(modes: Map<number, boolean>, text: string): void {
  for (const m of text.matchAll(MODE_SET)) {
    if (!m[1]) {
      // A full reset.
      modes.clear();
      continue;
    }
    for (const part of m[1].split(";")) {
      // The three ways of switching to the other screen count as one.
      const mode = ALT_SCREEN.includes(Number(part)) ? 1049 : Number(part);
      if (MODES.has(mode)) modes.set(mode, m[2] === "h");
    }
  }
}

export function termService(app: App): Service {
  const bySid = new Map<string, Term>();
  const bySlot = new Map<string, Term>();
  let serial = 0;

  const slot = (dir: string, id: string): string => `${dir}\n${id}`;
  const end = (t: Term): number => t.base + t.buf.length;
  const info = (t: Term): TermInfo => ({ sid: t.sid, id: t.id, title: t.title, busy: t.busy, running: !!t.pty });
  const push = (name: TermPush["name"], data: TermPush["data"]): void => app.push("term", name, data);

  const find = (sid: unknown): Term => {
    const t = typeof sid === "string" ? bySid.get(sid) : undefined;
    if (!t) throw new Error("That terminal has closed");
    return t;
  };

  // ---- output -------------------------------------------------------------------

  /** Everything kept, behind the modes that were set in the part that was cut away. */
  const replayOf = (t: Term): string => {
    let head = "";
    // The cursor is the one mode that starts switched on.
    for (const [mode, on] of t.modes) if (on !== (mode === 25)) head += `${ESC}[?${mode}${on ? "h" : "l"}`;
    return head + t.buf;
  };

  const trim = (t: Term): void => {
    let cut = t.buf.length - SCROLLBACK;
    // Cut after a line, or failing that before an escape sequence, so the kept part never starts mid-sequence.
    const line = t.buf.indexOf("\n", cut);
    const seq = t.buf.indexOf(ESC, cut);
    if (line >= 0 && line - cut < 8192) cut = line + 1;
    else if (seq >= 0 && seq - cut < 8192) cut = seq;
    else if ((t.buf.charCodeAt(cut) & 0xfc00) === 0xdc00) cut++;
    noteModes(t.modes, t.buf.slice(0, cut));
    t.base += cut;
    t.buf = t.buf.slice(cut);
  };

  /** Sends what the window has not been sent yet, as far as it has room for. */
  const flush = (t: Term): void => {
    clearTimeout(t.flushTimer);
    t.flushTimer = undefined;
    while (t.sent < end(t) && t.sent - t.acked < WINDOW) {
      if (t.sent < t.base) {
        // What came next has already rolled out of the scrollback: skip ahead to what is left.
        t.sent = end(t);
        push("sync", { sid: t.sid, replay: replayOf(t), offset: t.sent });
        break;
      }
      const from = t.sent - t.base;
      let to = Math.min(t.buf.length, from + PUSH_MAX);
      // Never split a character that takes two code units.
      if (to < t.buf.length && (t.buf.charCodeAt(to) & 0xfc00) === 0xdc00) to++;
      push("data", { sid: t.sid, at: t.sent, data: t.buf.slice(from, to) });
      t.sent += to - from;
    }
    t.lastPush = Date.now();
  };

  const append = (t: Term, text: string): void => {
    t.buf += text;
    if (t.buf.length > SCROLLBACK + SLACK) trim(t);
    if (end(t) - t.acked > WINDOW) {
      // The window is not keeping up (or nobody is looking): slow the reading down instead of racing ahead of it.
      t.burst += text.length;
      if (t.burst >= BURST && t.pty && !t.restTimer) {
        t.burst = 0;
        t.pty.pause();
        t.restTimer = setTimeout(() => wake(t), REST_MS);
      }
    } else t.burst = 0;
    if (end(t) - t.sent >= PUSH_MAX) flush(t);
    // A lone keystroke's echo goes out at once; a stream is gathered into fewer, larger messages.
    else if (!t.flushTimer) t.flushTimer = setTimeout(() => flush(t), Date.now() - t.lastPush > 20 ? 0 : COALESCE_MS);
    if (!t.titleTimer && t.pty) t.titleTimer = setTimeout(() => retitle(t), TITLE_MS);
  };

  const wake = (t: Term): void => {
    clearTimeout(t.restTimer);
    t.restTimer = undefined;
    try {
      t.pty?.resume();
    } catch {
      /* it exited meanwhile */
    }
  };

  // ---- the tab's title ------------------------------------------------------------

  const retitle = (t: Term): void => {
    clearTimeout(t.titleTimer);
    t.titleTimer = undefined;
    let title = "";
    let busy = false;
    if (t.pty) {
      let program = "";
      try {
        program = programName(t.pty.process);
      } catch {
        /* the shell is on its way out */
      }
      busy = !!program && program !== t.shell;
      if (busy) title = program;
      else if (process.platform === "linux") {
        try {
          const cwd = fs.readlinkSync(`/proc/${t.pty.pid}/cwd`);
          if (cwd !== t.dir) title = path.basename(cwd) || cwd;
        } catch {
          /* not readable: the plain title will do */
        }
      }
    }
    if (title === t.title && busy === t.busy) return;
    t.title = title;
    t.busy = busy;
    push("title", { sid: t.sid, title, busy });
  };

  // ---- starting and ending ----------------------------------------------------------

  const start = (t: Term, cols: number, rows: number): void => {
    const shell = pickShell(app.settings.get().shell);
    let pty: IPty;
    try {
      pty = loadPty().spawn(shell.file, shell.args, { name: "xterm-256color", cols, rows, cwd: t.dir, env: shellEnv(app) });
    } catch (err) {
      const message = (err as Error).message;
      throw new Error(message.startsWith("The terminal is not available") ? message : `The terminal could not start: ${message}`);
    }
    t.pty = pty;
    t.shell = shell.name;
    t.cols = cols;
    t.rows = rows;
    t.burst = 0;
    if (shell.note) append(t, `${ESC}[2m[${shell.note}]${ESC}[0m\r\n`);
    t.subs = [
      pty.onData((text) => append(t, text)),
      pty.onExit(({ exitCode, signal: sig }) => {
        if (t.pty !== pty) return;
        release(t);
        const how = sig ? `process was stopped by signal ${sig}` : `process exited with code ${exitCode}`;
        append(t, `${SANE}\r\n${ESC}[2m[${how} — press any key to restart, or close the tab]${ESC}[0m\r\n`);
        push("exit", { sid: t.sid });
        retitle(t);
      }),
    ];
  };

  /** Lets go of a terminal's shell without touching its scrollback. */
  const release = (t: Term): IPty | null => {
    const pty = t.pty;
    t.pty = null;
    for (const sub of t.subs) sub.dispose();
    t.subs = [];
    clearTimeout(t.restTimer);
    clearTimeout(t.titleTimer);
    t.restTimer = t.titleTimer = undefined;
    return pty;
  };

  /** Ends terminals for good: their shells, their timers, their place in the tables. */
  const drop = (list: Term[], wait = false): void => {
    const ptys: IPty[] = [];
    for (const t of list) {
      const pty = release(t);
      if (pty) ptys.push(pty);
      clearTimeout(t.flushTimer);
      t.flushTimer = undefined;
      bySid.delete(t.sid);
      bySlot.delete(slot(t.dir, t.id));
    }
    endProcesses(ptys, wait);
  };

  const current = (): string | null => {
    try {
      return app.root();
    } catch {
      return null;
    }
  };

  const closeProject = (dir: string): void => {
    const gone = [...bySid.values()].filter((t) => t.dir === dir);
    drop(gone);
    for (const t of gone) push("closed", { sid: t.sid });
  };

  app.hooks.on("session-closed", (dir: string) => {
    // A session that ends while its project is still the open one is only being restarted (the dev server's address changed).
    if (dir !== current()) closeProject(dir);
  });
  app.hooks.on("project", () => {
    // A project that never got a session (it failed to start) has no "session-closed" to wait for.
    // Checked once the app has finished switching, when only projects with work in progress are still alive.
    queueMicrotask(() => {
      const dirs = new Set([...bySid.values()].map((t) => t.dir));
      dirs.delete(current() ?? "");
      if (!dirs.size) return;
      const working = new Set(app.state().projects.filter((p) => p.running).map((p) => p.path));
      // A session kept alive in the background (a worktree the user was just in) keeps its terminals too.
      for (const dir of dirs) if (!working.has(dir) && !app.sessionAt(dir)) closeProject(dir);
    });
  });
  app.hooks.on("dispose", () => drop([...bySid.values()], true));

  // ---- what the window can call -----------------------------------------------------

  const api: TermApi = {
    open(req) {
      const dir = app.root();
      const id = typeof req?.id === "string" && /^[\w.-]{1,40}$/.test(req.id) ? req.id : null;
      if (!id) throw new Error("That is not a terminal");
      const cols = clampInt(req.cols, 2, 500, 80);
      const rows = clampInt(req.rows, 1, 300, 24);
      let t = bySlot.get(slot(dir, id));
      const created = !t;
      if (!t) {
        if ([...bySid.values()].filter((x) => x.dir === dir).length >= MAX_TERMINALS) throw new Error(`This project already has ${MAX_TERMINALS} terminals. Close one to open another.`);
        if (!fs.existsSync(dir)) throw new Error("The project folder is missing");
        t = { sid: `${++serial}-${Math.random().toString(36).slice(2, 10)}`, id, dir, pty: null, shell: "", cols, rows, buf: "", base: 0, modes: new Map(), sent: 0, acked: 0, burst: 0, lastPush: 0, title: "", busy: false, subs: [] };
        start(t, cols, rows);
        bySid.set(t.sid, t);
        bySlot.set(slot(dir, id), t);
      } else if (t.pty) {
        api.resize(t.sid, cols, rows);
        const modes = new Map(t.modes);
        noteModes(modes, t.buf);
        if (modes.get(1049)) {
          // A full-screen program only redraws when its size changes, and what is kept of its drawing may start mid-frame.
          try {
            t.pty.resize(cols, rows > 1 ? rows - 1 : rows + 1);
            t.pty.resize(cols, rows);
          } catch {
            /* it exited meanwhile */
          }
        }
      }
      const have = Number(req.have);
      const delta = !created && req.sid === t.sid && Number.isFinite(have) && have >= t.base && have <= end(t);
      const replay = delta ? t.buf.slice(have - t.base) : replayOf(t);
      // Whoever attached now has everything; sending carries on from here.
      clearTimeout(t.flushTimer);
      t.flushTimer = undefined;
      t.sent = t.acked = end(t);
      t.burst = 0;
      wake(t);
      return { ...info(t), replay, offset: end(t), reset: !delta, created };
    },

    write(sid, data) {
      const t = find(sid);
      if (typeof data !== "string") throw new Error("Nothing to type");
      if (data.length > MAX_WRITE) throw new Error("That is too much to send to the terminal at once");
      if (data) t.pty?.write(data);
    },

    resize(sid, cols, rows) {
      const t = find(sid);
      const c = clampInt(cols, 2, 500, t.cols);
      const r = clampInt(rows, 1, 300, t.rows);
      if (c === t.cols && r === t.rows) return;
      t.cols = c;
      t.rows = r;
      try {
        t.pty?.resize(c, r);
      } catch {
        /* it exited meanwhile */
      }
    },

    ack(sid, offset) {
      const t = typeof sid === "string" ? bySid.get(sid) : undefined;
      const n = Number(offset);
      if (!t || !Number.isFinite(n)) return;
      t.acked = Math.max(t.acked, Math.min(n, t.sent));
      flush(t);
      if (end(t) - t.acked <= WINDOW && t.restTimer) wake(t);
    },

    restart(sid, cols, rows) {
      const t = find(sid);
      if (t.pty) return;
      if (!fs.existsSync(t.dir)) throw new Error("The project folder is missing");
      start(t, clampInt(cols, 2, 500, t.cols), clampInt(rows, 1, 300, t.rows));
      retitle(t);
    },

    clear(sid) {
      const t = find(sid);
      flush(t);
      // The line being typed on stays: it is the prompt.
      const keep = t.buf.slice(Math.max(t.buf.lastIndexOf("\n") + 1, t.buf.length - 4096));
      noteModes(t.modes, t.buf.slice(0, t.buf.length - keep.length));
      t.base = end(t) - keep.length;
      t.buf = keep;
    },

    close(sid) {
      const t = typeof sid === "string" ? bySid.get(sid) : undefined;
      if (t) drop([t]);
    },

    list() {
      const dir = current();
      return dir ? [...bySid.values()].filter((t) => t.dir === dir).map(info) : [];
    },
  };
  return api as unknown as Service;
}
