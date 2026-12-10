/**
 * Bringing a cloud session's work back: the branch it pushed is fetched into this repository, compared
 * with the branch it started from, and checked out when asked. All of it is plain git on the project's own
 * remote, with the credentials git already has; nothing here talks to the cloud.
 */
import { spawn } from "node:child_process";

export interface WorkFile {
  file: string;
  added: number;
  removed: number;
  /** Git could not count lines (an image, say). */
  binary?: boolean;
}

export interface WorkChanges {
  branch: string;
  /** What it is compared with, e.g. "origin/main". */
  base: string;
  commits: number;
  files: WorkFile[];
}

export type WorkError = { error: { code: "invalid" | "dirty" | "missing" | "offline" | "failed"; message: string; fix?: string } };

interface Ran {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

const MAX_DIFF = 400_000;

/** A branch name git will take and that cannot be read as an option or a path trick. */
export const validBranch = (name: unknown): name is string => typeof name === "string" && /^[A-Za-z0-9][\w./-]{0,199}$/.test(name) && !name.includes("..") && !name.endsWith("/") && !name.endsWith(".lock");

const fail = (code: WorkError["error"]["code"], message: string, fix?: string): WorkError => ({ error: { code, message, fix } });

export class Work {
  constructor(
    private readonly running: Set<{ kill(): void }>,
    private readonly timeout = 60_000,
  ) {}

  /** git with an argument list, no prompts, and nothing left running when the app quits. */
  private git(root: string, args: string[], timeout = this.timeout): Promise<Ran> {
    return new Promise((resolve) => {
      const out: Ran = { code: null, stdout: "", stderr: "", timedOut: false };
      const child = spawn("git", args, { cwd: root, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" }, stdio: ["ignore", "pipe", "pipe"] });
      const handle = { kill: () => child.kill() };
      this.running.add(handle);
      const timer = setTimeout(() => {
        out.timedOut = true;
        child.kill();
        setTimeout(() => child.kill("SIGKILL"), 1500).unref();
      }, timeout);
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (c: string) => (out.stdout = out.stdout.length > 4_000_000 ? out.stdout : out.stdout + c));
      child.stderr.on("data", (c: string) => (out.stderr = (out.stderr + c).slice(-4000)));
      let done = false;
      const finish = (code: number | null): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.running.delete(handle);
        out.code = code;
        resolve(out);
      };
      child.on("error", () => finish(null));
      child.on("close", (code) => finish(code));
    });
  }

  /** The remote the session's branch lives on: "origin", or the only one there is. */
  async remote(root: string): Promise<string | undefined> {
    const names = (await this.git(root, ["remote"], 8000)).stdout.split("\n").map((l) => l.trim()).filter(Boolean);
    return names.includes("origin") ? "origin" : names[0];
  }

  /** Branches on the remote under `claude/`, where cloud sessions put their work. */
  async claudeBranches(root: string): Promise<string[] | WorkError> {
    const remote = await this.remote(root);
    if (!remote) return fail("missing", "This repository has no remote to look on.");
    const r = await this.git(root, ["ls-remote", "--heads", remote, "refs/heads/claude/*"], 30_000);
    if (r.code !== 0) return this.problem(r, "look for the session's branch");
    return r.stdout
      .split("\n")
      .map((l) => /\trefs\/heads\/(.+)$/.exec(l)?.[1] ?? "")
      .filter(validBranch)
      .slice(0, 200);
  }

  private problem(r: Ran, doing: string): WorkError {
    const said = r.stderr.trim().split("\n").filter(Boolean).pop() ?? "";
    if (r.timedOut || /Could not resolve host|unable to access|Connection (timed out|refused)|Network is unreachable|Could not read from remote/i.test(r.stderr)) return fail("offline", `Could not reach the remote to ${doing}.`, "Check your connection, then try again.");
    if (/couldn't find remote ref|not found|does not appear to be a git repository/i.test(r.stderr)) return fail("missing", "That branch is not on the remote (yet).", "The session may not have pushed. Ask it to push its work, then try again.");
    // git's own last line, with any address it names left out: a remote's address can carry a token.
    return fail("failed", `Could not ${doing}${said ? `: ${said.replace(/\S+:\/\/\S+/g, "the remote").slice(0, 200)}` : "."}`);
  }

  /** Brings the branch's commits here without touching the files in the folder. */
  private async fetch(root: string, branch: string): Promise<{ remote: string; ref: string } | WorkError> {
    if (!validBranch(branch)) return fail("invalid", "That is not a branch name.");
    const remote = await this.remote(root);
    if (!remote) return fail("missing", "This repository has no remote to fetch from.");
    const r = await this.git(root, ["fetch", "--no-tags", remote, `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`]);
    if (r.code !== 0) return this.problem(r, "fetch the session's branch");
    return { remote, ref: `refs/remotes/${remote}/${branch}` };
  }

  private async exists(root: string, ref: string): Promise<boolean> {
    return (await this.git(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], 8000)).code === 0;
  }

  /** What to compare the session's branch with: the branch it started from on the remote, else the remote's default. */
  private async baseRef(root: string, remote: string, base: string | undefined): Promise<string> {
    if (base && validBranch(base) && (await this.exists(root, `refs/remotes/${remote}/${base}`))) return `${remote}/${base}`;
    const head = (await this.git(root, ["symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`], 8000)).stdout.trim();
    if (head && (await this.exists(root, `refs/remotes/${head}`))) return head;
    if (base && validBranch(base) && (await this.exists(root, `refs/heads/${base}`))) return base;
    return "HEAD";
  }

  /** The files the session changed, against where it started. */
  async changes(root: string, branch: string, base?: string): Promise<WorkChanges | WorkError> {
    const got = await this.fetch(root, branch);
    if ("error" in got) return got;
    const against = await this.baseRef(root, got.remote, base);
    const [stat, count] = await Promise.all([
      this.git(root, ["diff", "--numstat", "--find-renames", "-z", `${against}...${got.ref}`]),
      this.git(root, ["rev-list", "--count", `${against}..${got.ref}`], 15_000),
    ]);
    if (stat.code !== 0) return this.problem(stat, "compare the session's branch");
    const files: WorkFile[] = [];
    const parts = stat.stdout.split("\0");
    for (let i = 0; i < parts.length; i++) {
      const m = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(parts[i]!);
      if (!m) continue;
      // A rename is written as "added removed" followed by the old and the new name on their own.
      let file = m[3]!;
      if (!file) {
        file = parts[i + 2] ?? "";
        i += 2;
      }
      if (file) files.push({ file, added: Number(m[1]) || 0, removed: Number(m[2]) || 0, ...(m[1] === "-" ? { binary: true } : {}) });
      if (files.length >= 2000) break;
    }
    return { branch, base: against, commits: Number(count.stdout.trim()) || 0, files };
  }

  /** One file's changes as a unified diff. */
  async diff(root: string, branch: string, base: string | undefined, file: string): Promise<string | WorkError> {
    if (typeof file !== "string" || !file || file.length > 1000 || file.includes("\0")) return fail("invalid", "That is not a file of this comparison.");
    if (!validBranch(branch)) return fail("invalid", "That is not a branch name.");
    const remote = await this.remote(root);
    if (!remote) return fail("missing", "This repository has no remote.");
    const ref = `refs/remotes/${remote}/${branch}`;
    if (!(await this.exists(root, ref))) return fail("missing", "The session's branch has not been fetched yet.");
    const against = await this.baseRef(root, remote, base);
    // After "--" the name is only ever a path, whatever it looks like.
    const r = await this.git(root, ["diff", "--find-renames", `${against}...${ref}`, "--", file], 30_000);
    if (r.code !== 0) return this.problem(r, "read the changes");
    return r.stdout.length > MAX_DIFF ? `${r.stdout.slice(0, MAX_DIFF)}\n… (cut: the rest of this file's changes is too long to show)` : r.stdout;
  }

  /** Fetches the session's branch and switches this folder to it. Refuses while tracked files have unsaved work. */
  async checkout(root: string, branch: string): Promise<{ ok: true; branch: string } | WorkError> {
    const got = await this.fetch(root, branch);
    if ("error" in got) return got;
    const status = await this.git(root, ["status", "--porcelain", "--untracked-files=no"], 15_000);
    const dirty = status.stdout.split("\n").filter((l) => l.trim()).length;
    if (dirty > 0) return fail("dirty", `${dirty} file${dirty === 1 ? " has" : "s have"} uncommitted changes.`, "Commit or stash them first: opening the session's work switches branches.");
    const local = await this.exists(root, `refs/heads/${branch}`);
    const r = local ? await this.git(root, ["switch", "--quiet", branch]) : await this.git(root, ["switch", "--quiet", "--create", branch, "--track", `${got.remote}/${branch}`]);
    if (r.code !== 0) return this.problem(r, "switch to the session's branch");
    if (local) {
      // A branch that already exists here only moves forward: local commits on it are never thrown away.
      const ff = await this.git(root, ["merge", "--ff-only", "--quiet", got.ref]);
      if (ff.code !== 0) return fail("failed", `Switched to ${branch}, but it has commits here that the session's copy does not.`, `Merge or rebase onto ${got.remote}/${branch} yourself.`);
    }
    return { ok: true, branch };
  }
}
