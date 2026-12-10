/**
 * The two ways CodeCork asks the Claude Code CLI about cloud sessions without a terminal:
 *
 *   the list     `claude agents --json --all`. The CLI prints its sessions as a JSON array; the entries that
 *                are cloud sessions (kind "cloud", or an id that starts with session_ / cse_) are read here.
 *   the stream   `claude -p --cloud <id> --input-format stream-json --output-format stream-json --verbose
 *                --include-partial-messages --replay-user-messages`. The CLI replays the conversation and then
 *                stays attached: messages come out as they happen, and messages, answers and a stop go in.
 *
 * Neither is something every CLI can do. Claude Code 2.1.341 lists only the sessions on this computer and
 * answers the second with "--cloud <session_id> does not support --output-format stream-json". Both cases
 * are recognised and reported as "this CLI cannot", so the app can say so and offer what does work.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import type { StreamMessage } from "./cloud-mirror";

export type RemoteStatus = "working" | "waiting" | "done" | "failed" | "archived" | "unknown";

/** A cloud session as the CLI lists it. */
export interface RemoteSession {
  id: string;
  title: string;
  status: RemoteStatus;
  createdAt?: number;
  /** When it last did something. */
  updatedAt?: number;
  url?: string;
  /** "owner/name". */
  repo?: string;
  /** The branch it works on (and pushes). */
  branch?: string;
  /** The branch it started from. */
  base?: string;
  pr?: string;
}

export type ListProblem = "cli-missing" | "signin" | "offline" | "failed";
export type ListResult = { ok: true; sessions: RemoteSession[]; /** At least one entry was a cloud session. */ cloud: boolean } | { ok: false; reason: ListProblem; message: string };

export interface FeedContext {
  command(): string;
  env(): NodeJS.ProcessEnv;
  cwd(): string;
  log(line: string): void;
  /** Every child started here is put in this set while it runs, so the app can stop them all when it quits. */
  running: Set<{ kill(): void }>;
}

const ID = /^(?:session|cse)_[A-Za-z0-9_-]{4,120}$/;
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const time = (v: unknown): number | undefined => {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : undefined;
};

/** What the CLI's error text means for the person, without repeating anything that could hold a secret. */
export function classify(text: string): { reason: "unsupported" | "signin" | "offline" | "gone" | "archived" | "failed"; message: string } {
  if (/does not support --output-format stream-json|unknown option|unknown command|not enabled for your account/i.test(text)) return { reason: "unsupported", message: "This version of Claude Code cannot show a cloud session's progress to other apps." };
  if (/Session expired|Please run \/login|Not logged in|claude\.ai sign-in|claude\.ai login|organization UUID|auth login/i.test(text)) return { reason: "signin", message: "Claude Code is not signed in with a claude.ai account." };
  if (/is archived|can no longer be attached/i.test(text)) return { reason: "archived", message: "This cloud session is archived." };
  if (/Session not found|No cloud session with that id/i.test(text)) return { reason: "gone", message: "Claude Code cannot find this cloud session on the account it is signed in to." };
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|network|Couldn't reach|could not be fetched|Lost the connection|offline|fetch failed|socket hang up/i.test(text)) return { reason: "offline", message: "The cloud could not be reached." };
  return { reason: "failed", message: "Claude Code could not open the cloud session." };
}

function statusOf(v: unknown): RemoteStatus {
  const s = str(v).toLowerCase();
  if (/^(busy|running|working|active|in_progress)$/.test(s)) return "working";
  if (/^(waiting|blocked|requires_action|needs_input|needs_action|awaiting_input)$/.test(s)) return "waiting";
  if (/^(idle|done|completed|complete|review_ready|finished|succeeded)$/.test(s)) return "done";
  if (/^(failed|error|errored|crashed)$/.test(s)) return "failed";
  if (/^(archived|stopped)$/.test(s)) return "archived";
  return "unknown";
}

/** The cloud sessions in what `claude agents --json` printed. Entries of any other kind are skipped. */
export function parseList(stdout: string): { sessions: RemoteSession[]; cloud: boolean } | undefined {
  const from = stdout.indexOf("[");
  const to = stdout.lastIndexOf("]");
  if (from < 0 || to < from) return undefined;
  let rows: unknown;
  try {
    rows = JSON.parse(stdout.slice(from, to + 1));
  } catch {
    return undefined;
  }
  if (!Array.isArray(rows)) return undefined;
  const sessions: RemoteSession[] = [];
  const seen = new Set<string>();
  for (const raw of rows) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    const id = str(r.sessionId) || str(r.session_id) || str(r.id);
    const kind = str(r.kind).toLowerCase();
    if (!ID.test(id) || (kind && !/^(cloud|remote)$/.test(kind)) || seen.has(id)) continue;
    seen.add(id);
    const pr = r.pr && typeof r.pr === "object" ? str((r.pr as Record<string, unknown>).url) : str(r.pr) || str(r.prUrl);
    const url = str(r.url);
    sessions.push({
      id,
      title: (str(r.name) || str(r.title) || "Cloud session").replace(/\s+/g, " ").trim().slice(0, 120),
      status: statusOf(r.status),
      createdAt: time(r.startedAt) ?? time(r.createdAt) ?? time(r.created_at),
      updatedAt: time(r.updatedAt) ?? time(r.updated_at) ?? time(r.lastActivityAt),
      url: /^https:\/\/(?:[a-z0-9-]+\.)*claude\.ai\/code\//i.test(url) ? url : undefined,
      repo: /^[\w.-]+\/[\w.-]+$/.test(str(r.repo) || str(r.repository)) ? str(r.repo) || str(r.repository) : undefined,
      branch: /^(?!-)[\w./-]{1,200}$/.test(str(r.branch)) ? str(r.branch) : undefined,
      base: /^(?!-)[\w./-]{1,200}$/.test(str(r.baseBranch) || str(r.base)) ? str(r.baseBranch) || str(r.base) : undefined,
      pr: /^https:\/\/github\.[a-z0-9.-]+\/[\w.-]+\/[\w.-]+\/pull\/\d+$/i.test(pr) ? pr : undefined,
    });
    if (sessions.length >= 200) break;
  }
  return { sessions, cloud: sessions.length > 0 };
}

/** Asks the CLI for the account's cloud sessions. Never throws. */
export function listSessions(ctx: FeedContext, timeout: number): Promise<ListResult> {
  return new Promise((resolve) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(ctx.command(), ["agents", "--json", "--all"], { cwd: ctx.cwd(), env: ctx.env(), windowsHide: true, shell: process.platform === "win32", stdio: ["pipe", "pipe", "pipe"] });
    } catch {
      resolve({ ok: false, reason: "cli-missing", message: "Claude Code was not found." });
      return;
    }
    const handle = { kill: () => child.kill() };
    ctx.running.add(handle);
    let stdout = "";
    let stderr = "";
    let done = false;
    const finish = (r: ListResult): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      ctx.running.delete(handle);
      resolve(r);
    };
    const timer = setTimeout(() => {
      child.kill();
      setTimeout(() => child.kill("SIGKILL"), 1500).unref();
      finish({ ok: false, reason: "offline", message: "Claude Code did not answer in time." });
    }, timeout);
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (c: string) => (stdout = stdout.length > 4_000_000 ? stdout : stdout + c));
    child.stderr.on("data", (c: string) => (stderr = (stderr + c).slice(-8000)));
    child.stdin.on("error", () => undefined);
    child.stdin.end();
    child.on("error", () => finish({ ok: false, reason: "cli-missing", message: "Claude Code was not found." }));
    child.on("close", (code) => {
      const parsed = code === 0 ? parseList(stdout) : undefined;
      if (parsed) return finish({ ok: true, ...parsed });
      const why = classify(stderr || stdout);
      // A CLI too old to have the command is not an error to show: there is simply no list to be had from it.
      if (why.reason === "unsupported") return finish({ ok: true, sessions: [], cloud: false });
      finish({ ok: false, reason: why.reason === "signin" ? "signin" : why.reason === "offline" ? "offline" : "failed", message: why.message });
    });
  });
}

/**
 * "connecting": the CLI is starting.  "live": messages are coming.  "retrying": the connection dropped and is
 * being made again.  "unsupported": this CLI cannot stream a cloud session.  "signin", "gone", "archived":
 * the CLI said why it will not open this one.  "closed": stopped from here.
 */
export type StreamState = "connecting" | "live" | "retrying" | "unsupported" | "signin" | "gone" | "archived" | "closed";

export interface AttachOptions {
  /** First wait before connecting again; doubles up to `maxRetry`. */
  retry?: number;
  maxRetry?: number;
}

/**
 * One live connection to one cloud session, kept up for as long as it is wanted: when the CLI exits because
 * the network dropped, it is started again after a pause that grows. Emits "message" (a StreamMessage) and
 * "state" (a StreamState and a line saying why).
 */
export class Attach extends EventEmitter {
  state: StreamState = "connecting";
  private child: ChildProcessWithoutNullStreams | undefined;
  private handle: { kill(): void } | undefined;
  private timer: NodeJS.Timeout | undefined;
  private wait: number;
  private wanted = true;
  private buffer = "";
  /** Something came out of the current process: it did connect. */
  private heard = false;

  constructor(
    readonly id: string,
    private readonly ctx: FeedContext,
    private readonly opts: AttachOptions = {},
  ) {
    super();
    this.wait = opts.retry ?? 1000;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  private set(state: StreamState, detail = ""): void {
    if (this.state === state) return;
    this.state = state;
    this.emit("state", state, detail);
  }

  start(): void {
    if (!this.wanted || this.child) return;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(
        this.ctx.command(),
        ["-p", "--cloud", this.id, "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--replay-user-messages"],
        { cwd: this.ctx.cwd(), env: this.ctx.env(), windowsHide: true, shell: process.platform === "win32", stdio: ["pipe", "pipe", "pipe"] },
      );
    } catch {
      this.set("unsupported", "Claude Code was not found.");
      return;
    }
    this.child = child;
    this.heard = false;
    this.buffer = "";
    const handle = { kill: () => child.kill() };
    this.handle = handle;
    this.ctx.running.add(handle);
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdin.on("error", () => undefined);
    child.stdout.on("data", (chunk: string) => {
      if (this.child !== child) return;
      this.buffer += chunk;
      let nl: number;
      while ((nl = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, nl).trim();
        this.buffer = this.buffer.slice(nl + 1);
        if (!line.startsWith("{")) continue;
        let msg: StreamMessage;
        try {
          msg = JSON.parse(line) as StreamMessage;
        } catch {
          continue;
        }
        if (!msg || typeof msg !== "object") continue;
        if (!this.heard) {
          this.heard = true;
          this.wait = this.opts.retry ?? 1000;
          this.set("live");
        }
        this.emit("message", msg);
      }
      // One line that never ends is not a message: let it go rather than keep it all.
      if (this.buffer.length > 8_000_000) this.buffer = "";
    });
    child.stderr.on("data", (c: string) => (stderr = (stderr + c).slice(-8000)));
    const over = (): void => {
      if (this.child !== child) return;
      this.child = undefined;
      this.ctx.running.delete(handle);
      if (!this.wanted) return;
      const why = classify(stderr);
      if (!this.heard && (why.reason === "unsupported" || why.reason === "signin" || why.reason === "gone" || why.reason === "archived")) {
        this.wanted = false;
        this.set(why.reason, why.message);
        return;
      }
      // Anything else is taken for a dropped connection: try again, a little later each time.
      this.set("retrying", why.reason === "offline" ? why.message : "The connection to the cloud session dropped.");
      const wait = this.wait;
      this.wait = Math.min(this.opts.maxRetry ?? 30_000, this.wait * 2);
      this.timer = setTimeout(() => {
        this.timer = undefined;
        this.start();
      }, wait);
    };
    child.on("error", over);
    child.on("close", over);
  }

  /** Writes one line to the CLI. False when there is no live process to take it. */
  send(msg: Record<string, unknown>): boolean {
    const child = this.child;
    if (!child || this.state !== "live" || !child.stdin.writable) return false;
    try {
      child.stdin.write(`${JSON.stringify(msg)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  /** Connects again now instead of waiting out the pause (the network is back, or the person asked). */
  retry(): void {
    if (!this.wanted) {
      // A stream that gave up for good (signed out, say) gets one more chance when asked.
      this.wanted = true;
      this.state = "connecting";
    }
    clearTimeout(this.timer);
    this.timer = undefined;
    this.wait = this.opts.retry ?? 1000;
    this.start();
  }

  stop(): void {
    this.wanted = false;
    clearTimeout(this.timer);
    this.timer = undefined;
    const child = this.child;
    this.child = undefined;
    if (child) {
      if (this.handle) this.ctx.running.delete(this.handle);
      child.stdin.end();
      child.kill();
      // A CLI that ignores the polite signal must not outlive the pane that was watching it.
      const hard = setTimeout(() => child.kill("SIGKILL"), 1500);
      hard.unref();
      child.once("close", () => clearTimeout(hard));
    }
    this.set("closed");
    this.removeAllListeners();
  }
}
