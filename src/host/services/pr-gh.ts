/**
 * The line to GitHub for the pull request service: the `gh` command the user
 * is already signed in to, and nothing else.
 *
 * Only `gh api` is used, because it works wherever `gh` is signed in (GitHub
 * Enterprise included) and its answers are GitHub's own JSON. Every call is a
 * program with a list of arguments, never a shell line; what goes into a
 * request travels as JSON on standard input, so no value from the window ever
 * becomes an argument `gh` could read as a flag or a file name.
 *
 * Each answer is asked for with its status line and headers (`-i`), so a
 * failure can be told apart: not signed in, no network, rate limited, or
 * GitHub saying no in its own words.
 */
import { spawn } from "node:child_process";

export interface Remote {
  /** "github.com", or a GitHub Enterprise host. */
  host: string;
  owner: string;
  repo: string;
}

/** What a repository's owner and name may look like; anything else never reaches a request path. */
const NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/;
const HOST = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;

/** Hosts that are known not to speak GitHub's API, so the message can say so instead of suggesting a sign-in. */
const OTHER_FORGES = /(^|\.)(gitlab\.com|bitbucket\.org|dev\.azure\.com|visualstudio\.com|codeberg\.org|sr\.ht|gitea\.com|sourceforge\.net|gitee\.com)$/;

/** The host, owner and repository of a remote address, in any of the forms git accepts. Undefined for a local path. */
export function parseRemote(url: string): Remote | undefined {
  const text = url.trim();
  let m = /^(?:https?|ssh|git|git\+ssh):\/\/(?:[^@/\s]+@)?([^/:\s]+)(?::\d+)?\/(.+)$/i.exec(text);
  // "git@host:owner/repo.git". A single letter before the colon is a Windows drive, not a host.
  if (!m && !/^[a-z]+:\/\//i.test(text)) m = /^(?:[^@/\s:]+@)?([^/:\s]{2,}):(?!\/)(.+)$/.exec(text);
  if (!m) return undefined;
  let host = m[1]!.toLowerCase();
  // GitHub's SSH-over-443 address is the same site.
  if (host === "ssh.github.com") host = "github.com";
  const parts = m[2]!.replace(/\/+$/, "").replace(/\.git$/i, "").split("/");
  if (parts.length !== 2 || !HOST.test(host) || !NAME.test(parts[0]!) || !NAME.test(parts[1]!) || parts[1] === "." || parts[1] === "..") return undefined;
  return { host, owner: parts[0]!, repo: parts[1]! };
}

export const isOtherForge = (host: string): boolean => OTHER_FORGES.test(host);
export const validName = (name: unknown): name is string => typeof name === "string" && NAME.test(name) && name !== "." && name !== "..";

export type GhProblem = "gh-missing" | "not-logged-in" | "offline" | "rate-limited" | "no-access" | "timeout" | "http";

/** A request that did not work, with a sentence fit to show and what kind of trouble it was. */
export class GhError extends Error {
  constructor(
    readonly kind: GhProblem,
    message: string,
    /** The HTTP status, or 0 when GitHub was never reached. */
    readonly status = 0,
    /** When a rate limit lifts, ms since the epoch. */
    readonly resetAt = 0,
  ) {
    super(message);
  }
}

export interface GhResult {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export interface GhTarget {
  /** The program and any leading arguments: ["gh"], or the test stand-in. */
  program: string[];
  cwd: string;
  host: string;
}

export interface GhRequest {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Sent as JSON on standard input. */
  body?: unknown;
  /** An Accept header other than GitHub's JSON (raw file content, say). */
  accept?: string;
  timeout?: number;
  /** Most bytes of answer to keep; the rest is dropped and `truncated` set. */
  max?: number;
}

const TIMEOUT = 30_000;
const MAX_OUTPUT = 24 * 1024 * 1024;

function ghEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    // Never wait for an answer nobody can type, never open a pager or a browser, never colour the output.
    GH_PROMPT_DISABLED: "1",
    GH_NO_UPDATE_NOTIFIER: "1",
    GH_PAGER: "cat",
    PAGER: "cat",
    NO_COLOR: "1",
    CLICOLOR: "0",
    GH_BROWSER: "false",
    BROWSER: "false",
  };
}

interface Ran {
  code: number | null;
  stdout: Buffer;
  stderr: string;
  missing: boolean;
  timedOut: boolean;
  truncated: boolean;
}

function exec(program: string[], args: string[], cwd: string, input: string | undefined, timeout: number, max: number, env: NodeJS.ProcessEnv): Promise<Ran> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(program[0]!, [...program.slice(1), ...args], { cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    } catch (err) {
      resolve({ code: null, stdout: Buffer.alloc(0), stderr: String((err as Error).message), missing: (err as NodeJS.ErrnoException).code === "ENOENT", timedOut: false, truncated: false });
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = "";
    let missing = false;
    let timedOut = false;
    let truncated = false;
    let settled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeout);
    child.stdout.on("data", (chunk: Buffer) => {
      if (truncated) return;
      if (size + chunk.length > max) {
        chunks.push(chunk.subarray(0, max - size));
        size = max;
        truncated = true;
        child.kill();
        return;
      }
      chunks.push(chunk);
      size += chunk.length;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-8000);
    });
    child.stdin.on("error", () => undefined);
    const finish = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(chunks), stderr, missing, timedOut, truncated });
    };
    child.on("error", (err: NodeJS.ErrnoException) => {
      missing = err.code === "ENOENT";
      stderr ||= String(err.message);
      finish(null);
    });
    child.on("close", (code) => finish(code));
    child.stdin.end(input ?? "");
  });
}

/** Splits what `gh api -i` printed into the status, the headers and the body. Null when there is no status line. */
export function parseResponse(raw: string): GhResult | null {
  let rest = raw.replace(/^﻿/, "");
  let result: GhResult | null = null;
  // A redirect that was followed can leave more than one head; the last one belongs to the body.
  for (let i = 0; i < 5; i++) {
    const m = /^HTTP\/[\d.]+ (\d{3})[^\n]*\r?\n/.exec(rest);
    if (!m) break;
    const end = /\r?\n\r?\n/.exec(rest);
    const head = end ? rest.slice(m[0].length, end.index) : rest.slice(m[0].length);
    const headers: Record<string, string> = {};
    for (const line of head.split(/\r?\n/)) {
      const at = line.indexOf(":");
      if (at > 0) headers[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
    }
    rest = end ? rest.slice(end.index + end[0].length) : "";
    result = { status: Number(m[1]), headers, body: rest };
    if (result.status < 300 || result.status >= 400) break;
  }
  return result;
}

const clock = (at: number): string => new Date(at).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });

/** The sign-in command for a host, for messages. */
export const loginCommand = (host: string): string => (host === "github.com" ? "gh auth login" : `gh auth login --hostname ${host}`);

/** GitHub's own words for a refusal: its message, and the reasons it lists under it. */
export function githubMessage(body: string): string {
  try {
    const data = JSON.parse(body) as { message?: unknown; errors?: unknown };
    const message = typeof data.message === "string" ? data.message.trim() : "";
    const reasons = (Array.isArray(data.errors) ? data.errors : [])
      .map((e) => (typeof e === "string" ? e : e && typeof e === "object" && typeof (e as { message?: unknown }).message === "string" ? (e as { message: string }).message : ""))
      .filter(Boolean);
    // "Validation Failed" says nothing; the reasons under it do.
    const text = reasons.length ? (message && !/^validation failed/i.test(message) ? `${message}: ${reasons.join("; ")}` : reasons.join("; ")) : message;
    return text.replace(/\s+/g, " ").slice(0, 600);
  } catch {
    return "";
  }
}

/** Turns an answer that is not a success into the error the window shows. */
export function httpError(res: GhResult, host: string): GhError {
  const said = githubMessage(res.body);
  const h = res.headers;
  if (res.status === 401) return new GhError("not-logged-in", `GitHub did not accept the saved sign-in. Run this in a terminal: ${loginCommand(host)}`, 401);
  if ((res.status === 403 || res.status === 429) && (h["x-ratelimit-remaining"] === "0" || h["retry-after"] || /rate limit/i.test(said))) {
    const reset = Number(h["x-ratelimit-reset"]) * 1000;
    const retry = Number(h["retry-after"]) * 1000;
    const at = h["x-ratelimit-remaining"] === "0" && reset > 0 ? reset : retry > 0 ? Date.now() + retry : Date.now() + 60_000;
    const secondary = /secondary rate limit|abuse/i.test(said) || (h["x-ratelimit-remaining"] !== "0" && retry > 0);
    return new GhError("rate-limited", secondary ? "GitHub asked CodeCork to slow down. Try again in a minute." : `GitHub's request limit for this hour is used up. It resets at ${clock(at)}.`, res.status, at);
  }
  if (res.status === 403 && h["x-github-sso"]) return new GhError("no-access", "Your organisation needs this sign-in approved for single sign-on. Run this in a terminal: gh auth refresh", 403);
  const fallback = res.status === 404 ? "GitHub could not find that" : res.status >= 500 ? "GitHub is having trouble right now. Try again in a moment." : `GitHub refused the request (${res.status})`;
  return new GhError("http", said || fallback, res.status);
}

/** Why `gh` stopped before GitHub answered, from what it printed. */
export function ghFailure(ran: { stderr: string; missing: boolean; timedOut: boolean }, host: string): GhError {
  if (ran.missing) return new GhError("gh-missing", "The GitHub CLI is not installed. Install it from cli.github.com, then run: gh auth login");
  if (ran.timedOut) return new GhError("timeout", "GitHub took too long to answer. Check your connection and try again.");
  const said = ran.stderr;
  if (/gh auth login|not logged in|no oauth token|authentication token|GH_TOKEN|GH_ENTERPRISE_TOKEN|Bad credentials|HTTP 401/i.test(said)) {
    return new GhError("not-logged-in", `The GitHub CLI is not signed in to ${host}. Run this in a terminal: ${loginCommand(host)}`);
  }
  if (/dial tcp|no such host|connection refused|connection reset|network is unreachable|i\/o timeout|timeout awaiting|TLS handshake|error connecting|could not resolve|EOF$|proxyconnect|temporary failure/im.test(said)) {
    return new GhError("offline", `Could not reach ${host}. Check your connection and try again.`);
  }
  const line = said
    .split("\n")
    .map((l) => l.replace(/^gh:\s*/i, "").trim())
    .filter(Boolean)
    .slice(0, 2)
    .join(" ");
  return new GhError("http", (line || "The GitHub CLI stopped without saying why").slice(0, 400));
}

/** At most this many `gh` processes at once, however many rows ask for their checks. */
const MAX_PARALLEL = 6;
let active = 0;
const waiting: (() => void)[] = [];

async function slot<T>(fn: () => Promise<T>): Promise<T> {
  if (active >= MAX_PARALLEL) await new Promise<void>((resolve) => waiting.push(resolve));
  active++;
  try {
    return await fn();
  } finally {
    active--;
    waiting.shift()?.();
  }
}

/**
 * One request to GitHub's REST API (`path` like "repos/acme/widgets/pulls/3") or, with the path "graphql", to its
 * GraphQL API. Resolves with any answer below 400; rejects with a GhError for everything else.
 */
export function request(target: GhTarget, path: string, req: GhRequest = {}): Promise<GhResult & { truncated: boolean }> {
  const args = ["api", "--hostname", target.host, "-i", "-H", `Accept: ${req.accept ?? "application/vnd.github+json"}`];
  if (path !== "graphql") args.push("-H", "X-GitHub-Api-Version: 2022-11-28");
  args.push("--method", req.method ?? (req.body === undefined ? "GET" : "POST"), path);
  if (req.body !== undefined) args.push("--input", "-");
  return slot(async () => {
    const ran = await exec(target.program, args, target.cwd, req.body === undefined ? undefined : JSON.stringify(req.body), req.timeout ?? TIMEOUT, req.max ?? MAX_OUTPUT, ghEnv());
    const res = ran.missing || ran.timedOut ? null : parseResponse(ran.stdout.toString("utf8"));
    if (!res) throw ghFailure(ran, target.host);
    if (res.status >= 400) throw httpError(res, target.host);
    return { ...res, truncated: ran.truncated };
  });
}

/** The same, with the answer read as JSON. */
export async function json<T>(target: GhTarget, path: string, req: GhRequest = {}): Promise<T> {
  const res = await request(target, path, req);
  if (!res.body.trim()) return undefined as T;
  try {
    return JSON.parse(res.body) as T;
  } catch {
    throw new GhError("http", "GitHub sent an answer CodeCork could not read");
  }
}

/**
 * Every item of a list, asked for a page at a time. `--paginate` is not used: it can stop early without saying so,
 * and here the caller knows whether the limit was reached.
 */
export async function pages<T>(target: GhTarget, path: string, opts: { maxPages?: number; pick?: (data: unknown) => T[] } = {}): Promise<{ items: T[]; more: boolean }> {
  const items: T[] = [];
  const maxPages = opts.maxPages ?? 10;
  const join = path.includes("?") ? "&" : "?";
  for (let page = 1; page <= maxPages; page++) {
    const data = await json<unknown>(target, `${path}${join}per_page=100&page=${page}`);
    const list = opts.pick ? opts.pick(data) : Array.isArray(data) ? (data as T[]) : [];
    items.push(...list);
    if (list.length < 100) return { items, more: false };
  }
  return { items, more: true };
}

// ---- git, for the few things the pull request service needs from the working copy ----------

export class GitError extends Error {}

/** Runs git in the project without a shell or a prompt. Resolves with what it printed. */
export async function git(cwd: string, args: string[], opts: { timeout?: number; ok?: number[]; max?: number } = {}): Promise<string> {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "en_US.UTF-8", LANG: "en_US.UTF-8", GIT_PAGER: "cat", PAGER: "cat", GIT_EDITOR: "true" };
  const ran = await exec(["git"], args, cwd, undefined, opts.timeout ?? 20_000, opts.max ?? 4 * 1024 * 1024, env);
  if (ran.missing) throw new GitError("Git is not installed, or it is not on your PATH.");
  if (ran.timedOut) throw new GitError("Git took too long and was stopped. Check your connection and try again.");
  if (ran.code !== 0 && !ran.truncated && !(ran.code !== null && opts.ok?.includes(ran.code))) {
    const said = ran.stderr;
    if (/would be overwritten by (checkout|merge)|Please commit your changes or stash them/i.test(said)) throw new GitError("Your uncommitted changes are in the way. Commit or stash them first.");
    if (/Authentication failed|could not read Username|terminal prompts disabled|Permission denied \(publickey/i.test(said)) throw new GitError("Git could not sign in to the remote. Check your credentials by running the same command in a terminal.");
    if (/Could not resolve host|unable to access|Could not read from remote repository|Connection timed out|Network is unreachable/i.test(said)) throw new GitError("Could not reach the remote. Check your connection and the remote's address.");
    if (/couldn't find remote ref|no such ref/i.test(said)) throw new GitError("The remote no longer has that branch");
    const lines = said.split("\n").map((l) => l.replace(/^(error|fatal|warning|remote):\s*/i, "").trim()).filter((l) => l && !/^hint:/i.test(l));
    throw new GitError((lines.slice(0, 3).join(" ") || "Git reported a problem").slice(0, 400));
  }
  return ran.stdout.toString("utf8");
}
