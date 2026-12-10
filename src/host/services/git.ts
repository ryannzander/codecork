/**
 * Source control for the open project, through the `git` binary.
 *
 * Every command is run without a shell, with its arguments as a list and `--`
 * before any path, from the project folder, with prompts switched off and a
 * time limit. Paths from the shell are checked to be inside the project before
 * git sees them.
 *
 * The status is worked out again (one run at a time, a moment after the last
 * trigger) when the agent or the code pane changes a file, when a turn ends,
 * when the project changes, after every call that changes something, and when
 * git's own files move (HEAD, the index, the refs). It is pushed to the window
 * only when it differs from what was pushed last.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { ClaudeProcess, type AssistantBlock, type ClaudeMessage } from "../../core/claude/process";
import type { App, Service } from "../app";

export type GitFileStatus = "modified" | "added" | "deleted" | "renamed" | "untracked" | "conflicted";

export interface GitFile {
  /** Project-relative, forward slashes. A folder of untracked files that was not listed one by one ends in "/". */
  path: string;
  /** Where a renamed (or copied) file came from. */
  from?: string;
  status: GitFileStatus;
  /** A file with staged and unstaged changes appears twice: once with each. */
  staged: boolean;
  added: number;
  removed: number;
  /** No line counts: git treats the content as binary. */
  binary?: boolean;
}

export interface GitStatus {
  /** False when git is missing or the project is not in a repository; `problem` says which. */
  repo: boolean;
  problem?: "no-git" | "not-a-repo" | "error";
  /** One line for the window when `problem` is "error". */
  detail?: string;
  /** The branch name, also before its first commit. Null when HEAD is detached. */
  branch: string | null;
  detached: boolean;
  /** Short hash of the current commit, null before the first one. */
  head: string | null;
  /** e.g. "origin/main"; null when the branch is not linked to a remote branch (or that branch is gone). */
  upstream: string | null;
  ahead: number;
  behind: number;
  /** The remote this branch talks to: the upstream's, else "origin", else the only one. */
  remote: string | null;
  github?: { owner: string; repo: string };
  /** The remote's main branch ("main"), for pull requests. */
  defaultBranch: string | null;
  merging: boolean;
  rebasing: boolean;
  /** The branch a rebase in progress will end on; git itself reports no branch until it is done. */
  rebaseBranch?: string;
  files: GitFile[];
  /** More files changed than are listed. */
  truncated?: boolean;
}

export interface GitCommit {
  hash: string;
  short: string;
  subject: string;
  author: string;
  /** Milliseconds since the epoch. */
  date: number;
  /** "HEAD -> main", "origin/main", "tag: v1"… */
  refs: string[];
}

export interface GitBranch {
  /** "main", or "origin/main" for a remote branch. */
  name: string;
  remote: boolean;
  current: boolean;
  upstream?: string;
  ahead?: number;
  behind?: number;
  /** The upstream it was linked to no longer exists. */
  gone?: boolean;
  hash: string;
  /** When its last commit was made, ms. */
  date: number;
}

export interface GitApi {
  /** The last known status (worked out now if there is none yet). */
  status(): Promise<GitStatus>;
  /** Works the status out again; the window calls this when it regains focus. */
  refresh(): Promise<GitStatus>;
  /** The file's content at HEAD; null when untracked, not a repository, binary or very large. */
  original(file: string): Promise<string | null>;
  /** A unified diff of one file: working tree against the index, or the index against HEAD when `staged`. */
  diff(file: string, opts?: { staged?: boolean }): Promise<string>;
  stage(paths: string[]): Promise<void>;
  unstage(paths: string[]): Promise<void>;
  stageAll(): Promise<void>;
  unstageAll(): Promise<void>;
  /** Throws away unstaged changes: tracked files go back to what is staged (HEAD when nothing is), untracked ones are deleted. */
  discard(paths: string[]): Promise<void>;
  /** Commits what is staged; with `all`, everything that changed. */
  commit(message: string, opts?: { amend?: boolean; all?: boolean }): Promise<GitCommit>;
  log(limit?: number): Promise<GitCommit[]>;
  branches(): Promise<GitBranch[]>;
  checkout(name: string): Promise<void>;
  createBranch(name: string, opts?: { checkout?: boolean }): Promise<void>;
  /** The first push of a branch links it to the remote branch of the same name. */
  push(opts?: { setUpstream?: boolean }): Promise<{ remote: string; branch: string; published: boolean }>;
  /** Fast-forward only unless `rebase`. */
  pull(opts?: { rebase?: boolean }): Promise<void>;
  fetch(): Promise<void>;
  /** Makes the project a repository, with a .gitignore when it has none. */
  init(opts?: { commit?: boolean }): Promise<void>;
  /** False when there was nothing to put away. */
  stash(): Promise<boolean>;
  stashPop(): Promise<void>;
  /** Gives up on the merge or rebase in progress. */
  abort(): Promise<void>;
  /** Carries on with the merge or rebase once its conflicts are resolved and staged. */
  resume(): Promise<void>;
  /** A commit message for what is staged (or for everything, when nothing is), written by the quick model. */
  suggestMessage(): Promise<string>;
  /** Pushes the branch if needed and returns the GitHub page that opens a pull request for it. */
  pullRequest(): Promise<{ url: string }>;
}

// ---- running git -----------------------------------------------------------------

export const LOCAL_TIMEOUT = 20_000;
export const NETWORK_TIMEOUT = 120_000;
export const COMMIT_TIMEOUT = 120_000;
const MAX_OUTPUT = 16 * 1024 * 1024;
const MAX_ORIGINAL = 2 * 1024 * 1024;
const MAX_DIFF = 1024 * 1024;
const MAX_FILES = 2000;
/** Arguments are passed in batches so a long list of paths never exceeds what the system allows on one command line. */
const MAX_ARG_BYTES = 24_000;
const SUGGEST_DIFF = 40_000;
const SUGGEST_TIMEOUT = 60_000;
const DEBOUNCE = 150;
const UNIT = "\x1f";
const RECORD = "\x1e";

export interface RunOptions {
  cwd: string;
  input?: string;
  timeout?: number;
  max?: number;
  /** Keep what fits instead of failing when the output is larger than `max`. */
  truncate?: boolean;
  /** Exit codes that are answers, not failures (`git diff --no-index` exits 1 when the files differ). */
  ok?: number[];
}

export interface RunResult {
  code: number;
  stdout: Buffer;
  stderr: string;
  truncated: boolean;
}

export class GitFailure extends Error {
  constructor(
    readonly kind: "missing" | "timeout" | "overflow" | "exit",
    readonly stdout: string,
    readonly stderr: string,
  ) {
    super(stderr.trim() || stdout.trim() || kind);
  }

  /** Everything git said, for matching. */
  get said(): string {
    return `${this.stderr}\n${this.stdout}`;
  }
}

function gitEnv(paths: boolean): NodeJS.ProcessEnv {
  return {
    ...process.env,
    // Never wait for a password or a passphrase nobody can type.
    GIT_TERMINAL_PROMPT: "0",
    // Reading the status must not rewrite the index: that would wake the watcher, and block a commit running next to it.
    GIT_OPTIONAL_LOCKS: "0",
    // A file called "*.ts" or ":(top)x" is that file, not a pattern. Only where paths are passed: commands that
    // build pathspecs of their own (stash with untracked files) go wrong with this set.
    ...(paths ? { GIT_LITERAL_PATHSPECS: "1" } : {}),
    // Messages are matched below, so they have to be in English.
    LC_ALL: "en_US.UTF-8",
    LANG: "en_US.UTF-8",
    GIT_PAGER: "cat",
    PAGER: "cat",
    // Nothing here may open an editor: a rebase carrying on keeps its messages as they are.
    GIT_EDITOR: "true",
    GIT_MERGE_AUTOEDIT: "no",
  };
}

/** Runs git without a shell. Exported for the services that work in folders other than the open project (worktrees). */
export function run(args: string[], opts: RunOptions): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const max = opts.max ?? MAX_OUTPUT;
    const dashes = args.indexOf("--");
    const child = spawn("git", args, { cwd: opts.cwd, env: gitEnv(dashes >= 0 && dashes < args.length - 1), windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = "";
    let ended: "timeout" | "overflow" | "truncated" | null = null;
    let settled = false;
    const timer = setTimeout(() => {
      ended = "timeout";
      child.kill();
    }, opts.timeout ?? LOCAL_TIMEOUT);
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    child.stdout.on("data", (chunk: Buffer) => {
      if (ended) return;
      if (size + chunk.length > max) {
        chunks.push(chunk.subarray(0, max - size));
        size = max;
        ended = opts.truncate ? "truncated" : "overflow";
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
    child.on("error", (err: NodeJS.ErrnoException) => {
      finish(() => reject(new GitFailure(err.code === "ENOENT" ? "missing" : "exit", "", err.code === "ENOENT" ? "" : String(err.message))));
    });
    child.on("close", (code) => {
      finish(() => {
        const stdout = Buffer.concat(chunks);
        if (ended === "timeout") reject(new GitFailure("timeout", "", stderr));
        else if (ended === "overflow") reject(new GitFailure("overflow", "", stderr));
        else if (ended === "truncated") resolve({ code: 0, stdout, stderr, truncated: true });
        else if (code === 0 || (code !== null && opts.ok?.includes(code))) resolve({ code: code ?? 0, stdout, stderr, truncated: false });
        else reject(new GitFailure("exit", stdout.toString("utf8").slice(-8000), stderr));
      });
    });
    child.stdin.end(opts.input ?? "");
  });
}

/** Splits a list of paths into command lines of a safe length. */
function batches(paths: string[]): string[][] {
  const out: string[][] = [];
  let current: string[] = [];
  let bytes = 0;
  for (const p of paths) {
    const cost = Buffer.byteLength(p) + 1;
    if (current.length && bytes + cost > MAX_ARG_BYTES) {
      out.push(current);
      current = [];
      bytes = 0;
    }
    current.push(p);
    bytes += cost;
  }
  if (current.length) out.push(current);
  return out;
}

// ---- reading what git prints -------------------------------------------------------

const LETTER: Record<string, GitFileStatus> = { M: "modified", T: "modified", A: "added", D: "deleted", R: "renamed", C: "added" };

export interface ParsedStatus {
  branch: string | null;
  detached: boolean;
  head: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  files: GitFile[];
}

/**
 * Reads `git status --porcelain=v2 --branch -z`. Paths come back relative to
 * `prefix` (the project's folder inside the repository, "" or "app/").
 */
export function parseStatus(out: string, prefix = ""): ParsedStatus {
  const result: ParsedStatus = { branch: null, detached: false, head: null, upstream: null, ahead: 0, behind: 0, files: [] };
  let counted = false;
  const local = (p: string): string => (prefix && p.startsWith(prefix) ? p.slice(prefix.length) : prefix ? path.posix.relative(prefix, p) : p);
  const tokens = out.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (!t) continue;
    if (t.startsWith("# ")) {
      const [key, ...rest] = t.slice(2).split(" ");
      const value = rest.join(" ");
      if (key === "branch.oid") result.head = /^[0-9a-f]{7,}$/.test(value) ? value.slice(0, 7) : null;
      else if (key === "branch.head") {
        result.detached = value === "(detached)";
        result.branch = result.detached ? null : value;
      } else if (key === "branch.upstream") result.upstream = value;
      else if (key === "branch.ab") {
        const m = /^\+(\d+) -(\d+)$/.exec(value);
        if (m) {
          result.ahead = Number(m[1]);
          result.behind = Number(m[2]);
          counted = true;
        }
      }
      continue;
    }
    const kind = t[0];
    if (kind === "?") {
      result.files.push({ path: local(t.slice(2)), status: "untracked", staged: false, added: 0, removed: 0 });
      continue;
    }
    if (kind !== "1" && kind !== "2" && kind !== "u") continue;
    const parts = t.split(" ");
    const xy = parts[1] ?? "..";
    const submodule = (parts[2] ?? "N")[0] === "S";
    const file = local(parts.slice(kind === "1" ? 8 : kind === "2" ? 9 : 10).join(" "));
    // A rename carries the old path as the next entry.
    const from = kind === "2" ? local(tokens[++i] ?? "") : undefined;
    if (submodule) continue;
    if (kind === "u") {
      result.files.push({ path: file, status: "conflicted", staged: false, added: 0, removed: 0 });
      continue;
    }
    const x = xy[0]!;
    const y = xy[1]!;
    for (const [letter, staged] of [[x, true], [y, false]] as const) {
      const status = LETTER[letter];
      if (!status) continue;
      const moved = letter === "R" || letter === "C";
      result.files.push({ path: file, ...(moved && from ? { from } : {}), status, staged, added: 0, removed: 0 });
    }
  }
  // An upstream with no counts is one whose branch is gone from the remote: there is nothing to compare against.
  if (result.upstream && !counted) result.upstream = null;
  result.files.sort((a, b) => (a.path === b.path ? Number(b.staged) - Number(a.staged) : a.path < b.path ? -1 : 1));
  return result;
}

/** Reads `git diff --numstat -z`: lines added and removed per path. */
export function parseNumstat(out: string): Map<string, { added: number; removed: number; binary: boolean }> {
  const counts = new Map<string, { added: number; removed: number; binary: boolean }>();
  const tokens = out.split("\0");
  for (let i = 0; i < tokens.length; i++) {
    const m = /^(-|\d+)\t(-|\d+)\t([\s\S]*)$/.exec(tokens[i]!);
    if (!m) continue;
    let file = m[3]!;
    // A rename has an empty path here, followed by the old and the new one.
    if (!file) {
      file = tokens[i + 2] ?? "";
      i += 2;
    }
    const binary = m[1] === "-";
    counts.set(file, { added: binary ? 0 : Number(m[1]), removed: binary ? 0 : Number(m[2]), binary });
  }
  return counts;
}

/** The owner and repository of a github.com remote address, in any of the forms git accepts. */
export function parseGithub(url: string): { owner: string; repo: string } | undefined {
  const m = /^(?:https?:\/\/(?:[^@/\s]+@)?github\.com(?::\d+)?\/|(?:ssh:\/\/)?git@github\.com(?::\d+\/|[:/])|git:\/\/github\.com\/)([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return m ? { owner: m[1]!, repo: m[2]! } : undefined;
}

/** Where a pull request for `branch` into `base` is opened. */
export function compareUrl(github: { owner: string; repo: string }, base: string, branch: string): string {
  const enc = (s: string): string => s.split("/").map(encodeURIComponent).join("/");
  return `https://github.com/${enc(github.owner)}/${enc(github.repo)}/compare/${enc(base)}...${enc(branch)}?expand=1`;
}

const IDENTITY_HELP =
  'Git does not know who you are yet. Run these two commands in a terminal, then commit again:\ngit config --global user.name "Your Name"\ngit config --global user.email "you@example.com"';
const NO_FAST_FORWARD = "Cannot fast-forward";

/** Turns a failed git command into a sentence someone can act on. */
export function explain(err: unknown): Error {
  if (!(err instanceof GitFailure)) return err instanceof Error ? err : new Error(String(err));
  if (err.kind === "missing") return new Error("Git is not installed, or it is not on your PATH. Install it from git-scm.com and restart CodeCork.");
  if (err.kind === "timeout") return new Error("Git took too long and was stopped. Check your connection and try again.");
  if (err.kind === "overflow") return new Error("Git printed more than CodeCork can read at once");
  const said = err.said;
  const files = (): string => {
    const names = said.split("\n").filter((l) => /^\t/.test(l)).map((l) => l.trim());
    return names.length ? `: ${names.slice(0, 4).join(", ")}${names.length > 4 ? ` and ${names.length - 4} more` : ""}` : "";
  };
  if (/not a git repository/i.test(said)) return new Error("This folder is not a git repository");
  if (/detected dubious ownership/i.test(said)) return new Error("Git does not trust this folder because another user owns it. Mark it safe in a terminal: git config --global --add safe.directory <folder>");
  if (/Please tell me who you are|empty ident name|unable to auto-detect email address|no email was given/i.test(said)) return new Error(IDENTITY_HELP);
  if (/index\.lock/.test(said)) return new Error("Another git command is running in this folder. Try again in a moment.");
  if (/nothing to commit|nothing added to commit|no changes added to commit/i.test(said)) return new Error("Nothing to commit: no changes are staged");
  if (/would be overwritten by (checkout|merge|rebase)|Please commit your changes or stash them/i.test(said)) return new Error(`Your uncommitted changes are in the way${files()}. Commit or stash them first.`);
  if (/untracked working tree files would be overwritten/i.test(said)) return new Error(`Untracked files are in the way${files()}. Move or delete them first.`);
  if (/Not possible to fast-forward|can't be fast-forwarded|Need to specify how to reconcile divergent branches/i.test(said))
    return new Error(`${NO_FAST_FORWARD}: this branch and its remote branch have both moved on. Pull with rebase, or merge them in a terminal.`);
  if (/\[rejected\]|non-fast-forward|fetch first|Updates were rejected/i.test(said)) return new Error("The remote has commits you do not have yet. Pull first, then push again.");
  if (/Authentication failed|could not read Username|could not read Password|terminal prompts disabled|Permission denied \(publickey|Invalid username or (password|token)|HTTP 40[13]|returned error: 40[13]/i.test(said))
    return new Error("Git could not sign in to the remote. Check your credentials by running the same command in a terminal.");
  if (/Could not resolve host|unable to access|Connection timed out|Could not read from remote repository|Network is unreachable|Connection refused/i.test(said))
    return new Error("Could not reach the remote. Check your connection and the remote's address.");
  if (/no tracking information|no upstream configured|has no upstream branch/i.test(said)) return new Error("This branch is not linked to a remote branch yet. Push it first.");
  if (/CONFLICT|Merge conflict|could not apply|after resolving the conflicts|Resolve all conflicts/i.test(said)) return new Error("There are conflicts. Fix the files marked !, stage them, then continue (or abort).");
  if (/you need to resolve your current index first|unmerged files|unfinished merge|is not possible because you have unmerged/i.test(said)) return new Error("Finish the merge in progress first: resolve its conflicts and commit, or abort it.");
  if (/already exists/i.test(said) && /branch/i.test(said)) return new Error("A branch with that name already exists");
  if (/pathspec .* did not match|did not match any file/i.test(said)) return new Error("Git does not know that file");
  if (/No stash entries found|No local changes to save/i.test(said)) return new Error("There is nothing stashed");
  // Whatever else git said, without its prefixes and hints.
  const lines = said
    .split("\n")
    .map((l) => l.replace(/^(error|fatal|warning|remote):\s*/i, "").trim())
    .filter((l) => l && !/^hint:/i.test(l));
  return new Error((lines.slice(0, 3).join(" ") || "Git reported a problem").slice(0, 400));
}

const DEFAULT_IGNORE = `# dependencies
node_modules/

# builds
.next/
out/
dist/
build/
coverage/
*.tsbuildinfo
next-env.d.ts

# secrets and local settings
.env
.env.*
!.env.example

# tools
.vercel/
.turbo/

# logs and system files
*.log
.DS_Store
`;

const SUGGEST_SYSTEM = `You write git commit messages. You are given the files that changed and a diff of what is about to be committed.

Reply with the commit message and nothing else: no preamble, no quotes, no markdown, no code fences.

- First line: what the change does, in the imperative mood ("Add", "Fix", "Rename"), at most 72 characters, no full stop.
- Only when the change needs explaining, add a blank line and a short body, wrapped at 72 characters, saying what changed and why.
- When recent commit subjects are shown, match their style (prefixes, capitalisation).
- Describe what the diff shows. Do not invent reasons, issue numbers or anything it does not show.`;

/** What the model sent back, without the wrapping models like to add. */
export function cleanMessage(raw: string): string {
  let text = raw.replace(/\r\n/g, "\n").trim();
  const fence = /^```[\w-]*\n([\s\S]*?)\n```$/.exec(text);
  if (fence) text = fence[1]!.trim();
  text = text.replace(/^(commit message|message|subject)\s*:\s*/i, "");
  if (/^(["'`]).*\1$/s.test(text) && !text.slice(1, -1).includes(text[0]!)) text = text.slice(1, -1).trim();
  return text.slice(0, 2000);
}

interface Repo {
  /** This working tree's git folder (HEAD, index). */
  gitDir: string;
  /** The folder shared by all working trees (refs). Usually the same. */
  commonDir: string;
  /** The project's folder inside the repository: "" at the top, else "packages/app/". */
  prefix: string;
}

// ---- the service ---------------------------------------------------------------------

export function gitService(app: App): Service {
  /** The project the cached status belongs to. */
  let pushedRoot: string | null = null;
  let pushedJson = "";
  let last: GitStatus | undefined;
  let flight: Promise<GitStatus> | undefined;
  let queued: Promise<GitStatus> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let watchers: fs.FSWatcher[] = [];
  let watched = "";
  /** Calls of ours that are changing the repository right now: their own refresh follows, the watcher can stay quiet. */
  let mutating = 0;
  let lane: Promise<unknown> = Promise.resolve();
  let disposed = false;

  const current = (): string | null => {
    try {
      return app.root();
    } catch {
      return null;
    }
  };

  const git = async (args: string[], opts: Partial<RunOptions> = {}): Promise<string> => (await run(args, { cwd: app.root(), ...opts })).stdout.toString("utf8");

  /** A project-relative path with forward slashes, or an error when it points outside the project. */
  const inside = (file: unknown): string => {
    if (typeof file !== "string" || !file || file.includes("\0")) throw new Error("No file given");
    const root = app.root();
    const rel = path.relative(root, path.resolve(root, file));
    if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error("That path is outside the project");
    if (!rel) throw new Error("That is the project itself");
    return rel.split(path.sep).join("/");
  };

  const insideAll = (paths: unknown): string[] => {
    if (!Array.isArray(paths) || paths.length === 0) throw new Error("No files given");
    return [...new Set(paths.map(inside))];
  };

  /** Where the repository keeps its files, or why there is none. */
  const locate = async (dir: string): Promise<Repo | { problem: NonNullable<GitStatus["problem"]>; detail?: string }> => {
    try {
      const out = (await run(["rev-parse", "--is-inside-work-tree", "--absolute-git-dir", "--git-common-dir", "--show-prefix"], { cwd: dir })).stdout.toString("utf8").split("\n");
      if (out[0] !== "true") return { problem: "not-a-repo" };
      return { gitDir: out[1]!, commonDir: path.resolve(dir, out[2]!), prefix: out[3] ?? "" };
    } catch (err) {
      if (err instanceof GitFailure && err.kind === "missing") return { problem: "no-git" };
      if (err instanceof GitFailure && /not a git repository/i.test(err.said)) return { problem: "not-a-repo" };
      return { problem: "error", detail: explain(err).message };
    }
  };

  const repo = async (): Promise<Repo> => {
    const found = await locate(app.root());
    if ("problem" in found) throw new Error(found.problem === "no-git" ? explain(new GitFailure("missing", "", "")).message : (found.detail ?? "This folder is not a git repository"));
    return found;
  };

  // ---- status -----------------------------------------------------------------------

  const empty = (problem: GitStatus["problem"], detail?: string): GitStatus => ({
    repo: false,
    problem,
    ...(detail ? { detail } : {}),
    branch: null,
    detached: false,
    head: null,
    upstream: null,
    ahead: 0,
    behind: 0,
    remote: null,
    defaultBranch: null,
    merging: false,
    rebasing: false,
    files: [],
  });

  /** How many lines an untracked text file has, for the "+12" next to its name. */
  const countLines = async (full: string): Promise<{ added: number; removed: number; binary: boolean } | null> => {
    try {
      const stat = await fsp.stat(full);
      if (!stat.isFile() || stat.size > 512 * 1024) return null;
      const buf = await fsp.readFile(full);
      if (buf.includes(0)) return { added: 0, removed: 0, binary: true };
      let lines = 0;
      for (const byte of buf) if (byte === 10) lines++;
      if (buf.length && buf[buf.length - 1] !== 10) lines++;
      return { added: lines, removed: 0, binary: false };
    } catch {
      return null;
    }
  };

  const compute = async (dir: string): Promise<GitStatus> => {
    const found = await locate(dir);
    if ("problem" in found) {
      unwatch();
      return empty(found.problem, found.detail);
    }
    watch(found);
    const statusArgs = (untracked: string): string[] => ["status", "--porcelain=v2", "--branch", "-z", `--untracked-files=${untracked}`, "--ignore-submodules=all", "--", "."];
    let raw: string;
    try {
      raw = (await run(statusArgs("all"), { cwd: dir })).stdout.toString("utf8");
    } catch (err) {
      // Tens of thousands of untracked files (a node_modules nobody ignored): list their folders instead.
      if (!(err instanceof GitFailure) || (err.kind !== "overflow" && err.kind !== "timeout")) return empty("error", explain(err).message);
      try {
        raw = (await run(statusArgs("normal"), { cwd: dir })).stdout.toString("utf8");
      } catch (again) {
        return empty("error", explain(again).message);
      }
    }
    const parsed = parseStatus(raw, found.prefix);
    const truncated = parsed.files.length > MAX_FILES;
    const files = truncated ? parsed.files.slice(0, MAX_FILES) : parsed.files;

    const quiet = (args: string[]): Promise<string> => run(args, { cwd: dir }).then((r) => r.stdout.toString("utf8"), () => "");
    const tracked = (staged: boolean): boolean => files.some((f) => f.staged === staged && f.status !== "untracked");
    const [remotes, stagedCounts, unstagedCounts] = await Promise.all([
      quiet(["remote", "-v"]),
      tracked(true) ? quiet(["diff", "--cached", "--numstat", "-z", "--relative", "--ignore-submodules=all"]) : "",
      tracked(false) ? quiet(["diff", "--numstat", "-z", "--relative", "--ignore-submodules=all"]) : "",
    ]);

    const staged = parseNumstat(stagedCounts);
    const unstaged = parseNumstat(unstagedCounts);
    let budget = 200;
    for (const f of files) {
      const n = f.status === "untracked" ? (budget-- > 0 ? await countLines(path.join(dir, f.path)) : null) : (f.staged ? staged : unstaged).get(f.path);
      if (!n) continue;
      f.added = n.added;
      f.removed = n.removed;
      if (n.binary) f.binary = true;
    }

    // Which remote this branch talks to, and what is at the other end.
    const urls = new Map<string, string>();
    for (const line of remotes.split("\n")) {
      const m = /^(\S+)\t(.+) \(fetch\)$/.exec(line);
      if (m) urls.set(m[1]!, m[2]!);
    }
    const names = [...urls.keys()];
    const upstreamRemote = parsed.upstream ? names.filter((n) => parsed.upstream!.startsWith(`${n}/`)).sort((a, b) => b.length - a.length)[0] : undefined;
    const remote = upstreamRemote ?? (urls.has("origin") ? "origin" : (names[0] ?? null));
    const github = remote ? parseGithub(urls.get(remote) ?? "") : undefined;

    let defaultBranch: string | null = null;
    if (remote) {
      const refs = await quiet(["for-each-ref", "--format=%(refname) %(symref)", `refs/remotes/${remote}/HEAD`, `refs/remotes/${remote}/main`, `refs/remotes/${remote}/master`, "refs/heads/main", "refs/heads/master"]);
      const seen = new Map<string, string>();
      for (const line of refs.split("\n")) {
        const [ref, target] = line.split(" ");
        if (ref) seen.set(ref, target ?? "");
      }
      const base = `refs/remotes/${remote}/`;
      const pointed = seen.get(`${base}HEAD`);
      if (pointed?.startsWith(base)) defaultBranch = pointed.slice(base.length);
      else defaultBranch = ["main", "master"].find((b) => seen.has(base + b)) ?? ["main", "master"].find((b) => seen.has(`refs/heads/${b}`)) ?? null;
    }

    const has = (name: string): boolean => fs.existsSync(path.join(found.gitDir, name));
    const rebasing = has("rebase-merge") || has("rebase-apply");
    let rebaseBranch = "";
    if (rebasing) {
      for (const dir of ["rebase-merge", "rebase-apply"]) {
        try {
          rebaseBranch ||= fs.readFileSync(path.join(found.gitDir, dir, "head-name"), "utf8").trim().replace(/^refs\/heads\//, "");
        } catch {
          // Only one of the two folders exists, depending on how the rebase runs.
        }
      }
    }
    return {
      repo: true,
      branch: parsed.branch,
      detached: parsed.detached,
      head: parsed.head,
      upstream: parsed.upstream,
      ahead: parsed.ahead,
      behind: parsed.behind,
      remote,
      ...(github ? { github } : {}),
      defaultBranch,
      merging: has("MERGE_HEAD"),
      rebasing,
      ...(rebaseBranch && rebaseBranch !== "detached HEAD" ? { rebaseBranch } : {}),
      files,
      ...(truncated ? { truncated } : {}),
    };
  };

  const publish = (dir: string, status: GitStatus): void => {
    const json = JSON.stringify(status);
    if (dir === pushedRoot && json === pushedJson) return;
    pushedRoot = dir;
    pushedJson = json;
    last = status;
    app.push("git", "status", status);
  };

  const runOnce = async (): Promise<GitStatus> => {
    try {
      const dir = app.root();
      const status = await compute(dir);
      // The project may have been switched while git was working: that answer is for a folder nobody is looking at.
      if (!disposed && current() === dir) publish(dir, status);
      return status;
    } finally {
      flight = undefined;
    }
  };

  /** One run at a time. A call made while one is running gets the result of a fresh run that starts right after it. */
  const refresh = (): Promise<GitStatus> => {
    if (queued) return queued;
    if (!flight) return (flight = runOnce());
    queued = flight
      .catch(() => undefined)
      .then(() => {
        queued = undefined;
        return (flight = runOnce());
      });
    return queued;
  };

  const schedule = (): void => {
    if (disposed) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      if (current()) void refresh().catch(() => undefined);
    }, DEBOUNCE);
    timer.unref?.();
  };

  // ---- watching git's own files --------------------------------------------------------

  function unwatch(): void {
    for (const w of watchers) w.close();
    watchers = [];
    watched = "";
  }

  /** HEAD, the index and the refs: what a commit, a checkout, a fetch or a `git add` in a terminal changes. */
  function watch(found: Repo): void {
    if (watched === found.gitDir || disposed) return;
    unwatch();
    watched = found.gitDir;
    // index.lock comes and goes around every write; the index itself changing is the news.
    const interesting = /^(HEAD|index|packed-refs|ORIG_HEAD|FETCH_HEAD|MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|rebase-merge|rebase-apply|config)$/;
    const add = (target: string, options: fs.WatchOptions, filter: boolean): boolean => {
      try {
        const w = fs.watch(target, { persistent: false, ...options }, (_event, name) => {
          if (mutating > 0) return;
          if (!filter || !name || interesting.test(String(name))) schedule();
        });
        // A watcher that breaks (folder deleted, too many watches) is dropped; the other triggers still work.
        w.on("error", () => {
          w.close();
          watchers = watchers.filter((x) => x !== w);
        });
        watchers.push(w);
        return true;
      } catch {
        return false;
      }
    };
    add(found.gitDir, {}, true);
    if (found.commonDir !== found.gitDir) add(found.commonDir, {}, true);
    const refs = path.join(found.commonDir, "refs");
    if (!add(refs, { recursive: true }, false)) {
      add(path.join(refs, "heads"), {}, false);
      add(path.join(refs, "remotes"), {}, false);
    }
  }

  app.hooks.on("edited", (dir: string) => {
    if (dir === current()) schedule();
  });
  app.hooks.on("turn-end", (dir: string) => {
    if (dir === current()) schedule();
  });
  app.hooks.on("project", () => {
    unwatch();
    last = undefined;
    pushedRoot = null;
    pushedJson = "";
    schedule();
  });
  app.hooks.on("dispose", () => {
    disposed = true;
    clearTimeout(timer);
    unwatch();
  });

  // ---- changing things -----------------------------------------------------------------

  /** Runs one change at a time (two `git add`s at once fight over the index), then refreshes the status. */
  const change = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = lane
      .catch(() => undefined)
      .then(async () => {
        mutating++;
        try {
          return await fn();
        } finally {
          mutating--;
          await refresh().catch(() => undefined);
        }
      });
    lane = next;
    return next;
  };

  /** Pushes and fetches do not touch the index, so they do not hold up staging while the network is slow. */
  const network = async <T>(fn: () => Promise<T>): Promise<T> => {
    mutating++;
    try {
      return await fn();
    } finally {
      mutating--;
      await refresh().catch(() => undefined);
    }
  };

  const eachBatch = async (head: string[], paths: string[]): Promise<void> => {
    for (const batch of batches(paths)) await git([...head, "--", ...batch]);
  };

  const requireIdentity = async (): Promise<void> => {
    const env = process.env;
    if (env.GIT_AUTHOR_NAME && env.GIT_AUTHOR_EMAIL && env.GIT_COMMITTER_NAME && env.GIT_COMMITTER_EMAIL) return;
    // Exit 1 just means neither is set.
    const out = await git(["config", "--get-regexp", "^user\\.(name|email)$"], { ok: [1] });
    const keys = new Set(out.split("\n").filter((l) => l.trim().split(/\s+/).length > 1).map((l) => l.split(/\s+/)[0]!.toLowerCase()));
    if (!keys.has("user.name") || !keys.has("user.email")) throw new Error(IDENTITY_HELP);
  };

  const branchName = (name: unknown): string => {
    const clean = typeof name === "string" ? name.trim() : "";
    if (!clean) throw new Error("No branch name given");
    if (clean.startsWith("-") || clean.length > 200 || /[\0-\x20~^:?*[\\\x7f]|\.\.|@\{|\/\/|^\/|\/$|\.$|\.lock(\/|$)|^@$/.test(clean)) {
      throw new Error("That is not a valid branch name. Use letters, numbers, dashes and slashes, like feature/login.");
    }
    return clean;
  };

  const readLog = async (limit: number): Promise<GitCommit[]> => {
    let out: string;
    try {
      out = await git(["log", "-n", String(limit), "--no-show-signature", `--format=%H%x1f%h%x1f%s%x1f%an%x1f%at%x1f%D%x1e`]);
    } catch (err) {
      // A repository with no commits has no log, which is not a failure.
      if (err instanceof GitFailure && /does not have any commits yet|bad default revision|unknown revision/i.test(err.said)) return [];
      throw err;
    }
    const commits: GitCommit[] = [];
    for (const record of out.split(RECORD)) {
      const f = record.replace(/^\n/, "").split(UNIT);
      if (f.length < 6 || !f[0]) continue;
      commits.push({ hash: f[0], short: f[1]!, subject: f[2]!, author: f[3]!, date: Number(f[4]) * 1000, refs: f[5]!.split(", ").map((r) => r.trim()).filter(Boolean) });
    }
    return commits;
  };

  const readBranches = async (): Promise<GitBranch[]> => {
    const format = ["%(refname)", "%(objectname:short)", "%(upstream:short)", "%(upstream:track,nobracket)", "%(committerdate:unix)", "%(HEAD)"].join("%1f");
    const out = await git(["for-each-ref", "--sort=-committerdate", `--format=${format}`, "refs/heads", "refs/remotes"]);
    const list: GitBranch[] = [];
    for (const line of out.split("\n")) {
      const [ref, hash, upstream, track, date, head] = line.split(UNIT);
      if (!ref || !hash) continue;
      const remote = ref.startsWith("refs/remotes/");
      const name = ref.replace(/^refs\/(heads|remotes)\//, "");
      // "origin/HEAD" is a pointer to the default branch, not a branch.
      if (remote && name.endsWith("/HEAD")) continue;
      const ahead = /ahead (\d+)/.exec(track ?? "");
      const behind = /behind (\d+)/.exec(track ?? "");
      list.push({
        name,
        remote,
        current: head === "*",
        ...(upstream ? { upstream, ahead: ahead ? Number(ahead[1]) : 0, behind: behind ? Number(behind[1]) : 0 } : {}),
        ...(track === "gone" ? { gone: true } : {}),
        hash,
        date: Number(date) * 1000,
      });
    }
    return list;
  };

  const fresh = async (): Promise<GitStatus> => {
    const status = await compute(app.root());
    if (!status.repo) throw new Error(status.problem === "no-git" ? explain(new GitFailure("missing", "", "")).message : (status.detail ?? "This folder is not a git repository"));
    return status;
  };

  const doPush = async (setUpstream?: boolean): Promise<{ remote: string; branch: string; published: boolean }> => {
    const s = await fresh();
    if (!s.branch) throw new Error("You are not on a branch. Create or switch to one before pushing.");
    if (!s.head) throw new Error("There is nothing to push yet: make a first commit");
    const publishing = !s.upstream || !!setUpstream;
    if (!s.remote) throw new Error("This repository has no remote yet. Add one in a terminal: git remote add origin <address>");
    if (publishing) await git(["push", "--set-upstream", s.remote, `refs/heads/${s.branch}:refs/heads/${s.branch}`], { timeout: NETWORK_TIMEOUT });
    else await git(["push"], { timeout: NETWORK_TIMEOUT });
    return { remote: s.remote, branch: s.branch, published: !s.upstream };
  };

  /** Everything that is about to be committed, as text for the model: what is staged, or all changes when nothing is. */
  const describeChanges = async (): Promise<string> => {
    const s = await fresh();
    if (s.files.length === 0) throw new Error("There are no changes to describe yet");
    const staged = s.files.some((f) => f.staged);
    const scope = s.files.filter((f) => (staged ? f.staged : true));
    const summary = scope.slice(0, 200).map((f) => `${f.status}: ${f.from ? `${f.from} -> ` : ""}${f.path}${f.binary ? " (binary)" : ` (+${f.added} -${f.removed})`}`);
    const base = ["diff", "--no-color", "--no-ext-diff", "--relative", "--unified=2"];
    let diff = "";
    const take = async (args: string[], ok?: number[]): Promise<void> => {
      if (diff.length >= SUGGEST_DIFF) return;
      const r = await run(args, { cwd: app.root(), max: SUGGEST_DIFF - diff.length, truncate: true, ok }).catch(() => null);
      if (r) diff += r.stdout.toString("utf8");
    };
    if (staged) await take([...base, "--cached"]);
    else {
      // Against HEAD when there is one; a repository without commits only has the index to compare with.
      await take(s.head ? [...base, "HEAD"] : [...base, "--cached"]);
      if (!s.head) await take(base);
      for (const f of scope.filter((x) => x.status === "untracked" && !x.binary && !x.path.endsWith("/")).slice(0, 20)) {
        await take(["diff", "--no-color", "--no-ext-diff", "--unified=2", "--no-index", "--", "/dev/null", f.path], [1]);
      }
    }
    const recent = (await readLog(8).catch(() => [])).map((c) => `- ${c.subject}`);
    const parts = [recent.length ? `Recent commit subjects, for style:\n${recent.join("\n")}` : "", `Files:\n${summary.join("\n")}`, `Diff${diff.length >= SUGGEST_DIFF ? " (cut short)" : ""}:\n${diff}`];
    return parts.filter(Boolean).join("\n\n");
  };

  /** One question to the quick model, the way the engine asks its one-off questions: a fresh CLI process, no tools. */
  const askClaude = (prompt: string): Promise<string> => {
    const settings = app.settings.get();
    return new Promise<string>((resolve, reject) => {
      let proc: ClaudeProcess;
      try {
        proc = new ClaudeProcess({
          command: settings.claudePath || "claude",
          cwd: app.root(),
          model: settings.quickModel,
          scratch: path.join(app.opts.dataDir, "scratch"),
          systemPrompt: SUGGEST_SYSTEM,
          tools: "",
          settingSources: "",
          effort: "low",
          subscriptionOnly: true,
        });
      } catch (err) {
        reject(new Error(`Could not start Claude: ${(err as Error).message}`));
        return;
      }
      let settled = false;
      const done = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(limit);
        proc.kill();
        fn();
      };
      const limit = setTimeout(() => done(() => reject(new Error("Claude did not answer in time. Try again, or write the message yourself."))), SUGGEST_TIMEOUT);
      proc.on("message", (m: ClaudeMessage) => {
        if (m.type === "assistant") {
          const text = ((m.message?.content ?? []) as AssistantBlock[]).map((b) => (b.type === "text" ? b.text : "")).join("");
          if (text.trim()) done(() => resolve(text));
        } else if (m.type === "result") {
          done(() => (m.is_error ? reject(new Error(claudeProblem(String(m.result ?? m.subtype ?? "")))) : resolve(String(m.result ?? ""))));
        }
      });
      proc.on("exit", (_code, stderr) => done(() => reject(new Error(claudeProblem(stderr)))));
      try {
        proc.send([{ type: "text", text: prompt }]);
      } catch (err) {
        done(() => reject(new Error(claudeProblem(String((err as Error).message)))));
      }
    });
  };

  const api: GitApi = {
    async status() {
      const dir = app.root();
      return last && pushedRoot === dir ? last : refresh();
    },

    refresh() {
      app.root();
      return refresh();
    },

    async original(file) {
      const rel = inside(file);
      const found = await locate(app.root());
      if ("problem" in found) return null;
      const spec = `HEAD:${found.prefix}${rel}`;
      let buf: Buffer;
      try {
        // With the same line endings and filters the working copy has, so the comparison shows real changes only.
        buf = (await run(["cat-file", "--filters", spec], { cwd: app.root(), max: MAX_ORIGINAL })).stdout;
      } catch (err) {
        if (!(err instanceof GitFailure) || err.kind !== "exit" || !/unknown option|usage:/i.test(err.said)) return null;
        try {
          buf = (await run(["cat-file", "blob", spec], { cwd: app.root(), max: MAX_ORIGINAL })).stdout;
        } catch {
          return null;
        }
      }
      return buf.includes(0) ? null : buf.toString("utf8");
    },

    async diff(file, opts = {}) {
      const rel = inside(file);
      await repo();
      const cut = "\n… the rest of this diff is too long to show\n";
      const r = await run(["diff", "--no-color", "--no-ext-diff", ...(opts?.staged ? ["--cached"] : []), "--", rel], { cwd: app.root(), max: MAX_DIFF, truncate: true });
      let text = r.stdout.toString("utf8") + (r.truncated ? cut : "");
      if (!text && !opts?.staged) {
        // Nothing to compare with the index: a file git has never seen is all additions.
        const known = await git(["ls-files", "--", rel]);
        if (!known && fs.existsSync(path.join(app.root(), rel))) {
          const u = await run(["diff", "--no-color", "--no-ext-diff", "--no-index", "--", "/dev/null", rel], { cwd: app.root(), max: MAX_DIFF, truncate: true, ok: [1] });
          text = u.stdout.toString("utf8") + (u.truncated ? cut : "");
        }
      }
      return text;
    },

    stage(paths) {
      const list = insideAll(paths);
      return change(() => eachBatch(["add", "-A"], list));
    },

    unstage(paths) {
      const list = insideAll(paths);
      return change(() => eachBatch(["reset", "-q"], list));
    },

    stageAll() {
      return change(async () => void (await git(["add", "-A", "--", "."])));
    },

    unstageAll() {
      return change(async () => void (await git(["reset", "-q", "--", "."])));
    },

    discard(paths) {
      const list = insideAll(paths);
      return change(async () => {
        const root = app.root();
        const realRoot = await fsp.realpath(root);
        const status = await fresh();
        const untracked: string[] = [];
        const conflicted: string[] = [];
        const tracked: string[] = [];
        for (const p of list) {
          const entries = status.files.filter((f) => f.path === p || f.path === `${p}/`);
          if (entries.some((f) => f.status === "untracked")) untracked.push(p);
          else if (entries.some((f) => f.status === "conflicted")) conflicted.push(p);
          else if (entries.some((f) => !f.staged)) tracked.push(p);
        }
        if (untracked.length + conflicted.length + tracked.length === 0) throw new Error("There are no changes to discard there");
        // What is staged stays staged: only the edits made since are thrown away.
        if (tracked.length) await eachBatch(["checkout", "-q"], tracked);
        // A conflict has no staged side to go back to: take the file as it was before the merge.
        if (conflicted.length) await eachBatch(["checkout", "-q", "HEAD"], conflicted);
        for (const p of untracked) {
          const full = path.join(root, p);
          // A folder that is really a link out of the project must not have files deleted through it.
          const parent = await fsp.realpath(path.dirname(full));
          const rel = path.relative(realRoot, parent);
          if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error("That path is outside the project");
          await fsp.rm(full, { recursive: true, force: true });
        }
      });
    },

    commit(message, opts = {}) {
      const text = typeof message === "string" ? message.replace(/\r\n/g, "\n").trim() : "";
      const amend = !!opts?.amend;
      if (!text && !amend) throw new Error("Write a commit message first");
      return change(async () => {
        await repo();
        await requireIdentity();
        if (opts?.all) await git(["add", "-A", "--", "."]);
        const args = ["commit", "--quiet", ...(amend ? ["--amend"] : []), ...(text ? ["-F", "-"] : ["--no-edit"])];
        await git(args, { input: text ? `${text}\n` : undefined, timeout: COMMIT_TIMEOUT });
        const [made] = await readLog(1);
        if (!made) throw new Error("The commit was not created");
        return made;
      });
    },

    async log(limit = 20) {
      await repo();
      return readLog(Math.min(200, Math.max(1, Math.floor(Number(limit)) || 20)));
    },

    async branches() {
      await repo();
      return readBranches();
    },

    checkout(name) {
      const wanted = branchName(name);
      return change(async () => {
        const all = await readBranches();
        const localBranch = all.find((b) => !b.remote && b.name === wanted);
        if (localBranch) {
          await git(["checkout", "-q", wanted, "--"]);
          return;
        }
        const remoteBranch = all.find((b) => b.remote && b.name === wanted);
        if (!remoteBranch) throw new Error(`There is no branch called ${wanted}`);
        // A remote branch is checked out as a local one that follows it, never as a detached commit.
        const short = wanted.slice(wanted.indexOf("/") + 1);
        if (all.some((b) => !b.remote && b.name === short)) await git(["checkout", "-q", short, "--"]);
        else await git(["checkout", "-q", "-b", short, "--track", `refs/remotes/${wanted}`, "--"]);
      });
    },

    createBranch(name, opts = {}) {
      const wanted = branchName(name);
      return change(async () => {
        await repo();
        if (opts?.checkout === false) await git(["branch", "--", wanted]);
        else await git(["checkout", "-q", "-b", wanted, "--"]);
      });
    },

    push(opts = {}) {
      return network(() => doPush(opts?.setUpstream));
    },

    pull(opts = {}) {
      return change(async () => {
        const s = await fresh();
        if (!s.branch) throw new Error("You are not on a branch, so there is nothing to pull into");
        if (!s.upstream) throw new Error("This branch is not linked to a remote branch yet. Push it first.");
        await git(["pull", opts?.rebase ? "--rebase" : "--ff-only"], { timeout: NETWORK_TIMEOUT });
      });
    },

    fetch() {
      return network(async () => {
        const s = await fresh();
        if (!s.remote) throw new Error("This repository has no remote to fetch from");
        await git(["fetch", "--prune", "--", s.remote], { timeout: NETWORK_TIMEOUT });
      });
    },

    init(opts = {}) {
      return change(async () => {
        const root = app.root();
        const found = await locate(root);
        if (!("problem" in found)) throw new Error("This folder is already in a git repository");
        if (found.problem === "no-git") throw explain(new GitFailure("missing", "", ""));
        // The user's own choice of first branch wins; without one, "main".
        const configured = (await git(["config", "--get", "init.defaultBranch"], { ok: [1] })).trim();
        try {
          await git(["init", "-q", ...(configured ? [] : ["-b", "main"])]);
        } catch (err) {
          // A git too old to know -b.
          if (!(err instanceof GitFailure) || !/unknown switch|usage:/i.test(err.said)) throw err;
          await git(["init", "-q"]);
          await git(["symbolic-ref", "HEAD", "refs/heads/main"]);
        }
        const ignore = path.join(root, ".gitignore");
        if (!fs.existsSync(ignore)) await fsp.writeFile(ignore, DEFAULT_IGNORE);
        if (opts?.commit) {
          await requireIdentity();
          await git(["add", "-A", "--", "."]);
          await git(["commit", "--quiet", "-F", "-"], { input: "Initial commit\n", timeout: COMMIT_TIMEOUT });
        }
      });
    },

    stash() {
      return change(async () => {
        await repo();
        const out = await git(["stash", "push", "--include-untracked", "-m", "Put away from CodeCork"]);
        return !/No local changes to save/i.test(out);
      });
    },

    stashPop() {
      return change(async () => {
        await repo();
        await git(["stash", "pop", "--quiet"]);
      });
    },

    abort() {
      return change(async () => {
        const s = await fresh();
        if (s.rebasing) await git(["rebase", "--abort"]);
        else if (s.merging) await git(["merge", "--abort"]);
        else throw new Error("There is no merge or rebase in progress");
      });
    },

    resume() {
      return change(async () => {
        const s = await fresh();
        if (!s.rebasing && !s.merging) throw new Error("There is no merge or rebase in progress");
        if (s.files.some((f) => f.status === "conflicted")) throw new Error("Some files still have conflicts. Fix them and stage them first.");
        await requireIdentity();
        if (s.rebasing) await git(["rebase", "--continue"], { timeout: COMMIT_TIMEOUT });
        else await git(["commit", "--quiet", "--no-edit"], { timeout: COMMIT_TIMEOUT });
      });
    },

    async suggestMessage() {
      const message = cleanMessage(await askClaude(await describeChanges()));
      if (!message) throw new Error("Claude came back with nothing. Try again, or write the message yourself.");
      return message;
    },

    pullRequest() {
      return network(async () => {
        const s = await fresh();
        if (!s.github) throw new Error("Pull requests need a GitHub remote, and this project does not have one");
        if (!s.branch) throw new Error("You are not on a branch. Create one for your changes first.");
        const base = s.defaultBranch ?? "main";
        if (s.branch === base) throw new Error(`You are on ${base}, the branch pull requests go into. Create a branch for your changes first.`);
        if (!s.upstream || s.ahead > 0) await doPush();
        return { url: compareUrl(s.github, base, s.branch) };
      });
    },
  };

  // Whatever goes wrong inside reaches the window as one plain sentence.
  const service: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
  for (const [name, fn] of Object.entries(api) as [string, (...args: unknown[]) => unknown][]) {
    service[name] = async (...args: unknown[]) => {
      try {
        return await fn(...args);
      } catch (err) {
        throw explain(err);
      }
    };
  }
  return service as unknown as Service;
}

function claudeProblem(raw: string): string {
  const text = raw.trim();
  if (/\bspawn\b.*\bENOENT\b|(^|: )(command )?not found\s*$|is not recognized as|cannot find the path specified/im.test(text)) return "Claude Code CLI not found. Install it and run `claude` once to log in.";
  if (/\b(log|logged) ?in\b|authenticat|unauthorized|\b401\b|OAuth/i.test(text)) return "Claude Code is not logged in. Run `claude` in a terminal and use /login.";
  if (/rate.?limit|usage limit|\b429\b/i.test(text)) return "Claude usage limit reached. Try again later, or write the message yourself.";
  return `Claude could not draft a message${text ? `: ${text.split("\n").pop()!.slice(0, 200)}` : ""}`;
}
