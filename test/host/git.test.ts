/**
 * The git service against real repositories in temp folders: everything goes
 * through the actual `git` binary, remotes are bare repositories on disk, and
 * the commit-message draft talks to the fake Claude CLI.
 */
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { FAKE, FakeLog, sleep, tmp, waitFor } from "../fixtures/harness";
import type { App } from "../../src/host/app";
import { cleanMessage, compareUrl, gitService, parseGithub, parseNumstat, parseStatus, type GitApi, type GitFile, type GitStatus } from "../../src/host/services/git";

// No identity, signing or filters from the machine running the tests: each test says what git is configured with.
const blank = path.join(tmp("codecork-gitconfig-"), "config");
fs.writeFileSync(blank, "");
process.env.GIT_CONFIG_GLOBAL = blank;
process.env.GIT_CONFIG_NOSYSTEM = "1";
for (const key of Object.keys(process.env)) if (/^GIT_(AUTHOR|COMMITTER)_|^GIT_CONFIG_(COUNT|KEY_|VALUE_)/.test(key)) delete process.env[key];

const WHO = ["-c", "user.name=Test Person", "-c", "user.email=test@example.com"];

/** Runs git the way a person would in a terminal. */
function g(cwd: string, ...args: string[]): string {
  return execFileSync("git", [...WHO, "-c", "protocol.file.allow=always", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function write(root: string, file: string, text: string | Buffer): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
}

const read = (root: string, file: string): string => fs.readFileSync(path.join(root, file), "utf8");
const exists = (root: string, file: string): boolean => fs.existsSync(path.join(root, file));

interface Push {
  service: string;
  name: string;
  data: GitStatus;
}

interface Rig {
  git: GitApi;
  hooks: EventEmitter;
  pushes: Push[];
  /** Switches the open project, as the app does. */
  open(dir: string | null): void;
}

const rigs: Rig[] = [];

/** The service wired to the few things it needs from the app. */
function rig(root: string | null): Rig {
  const hooks = new EventEmitter();
  const pushes: Push[] = [];
  let current = root;
  const stub = {
    root: () => {
      if (!current) throw new Error("No project is open");
      return current;
    },
    hooks,
    push: (service: string, name: string, data: GitStatus) => pushes.push({ service, name, data }),
    settings: { get: () => ({ claudePath: FAKE, quickModel: "haiku" }) },
    opts: { dataDir: tmp("codecork-data-") },
  };
  const made: Rig = {
    git: gitService(stub as unknown as App) as unknown as GitApi,
    hooks,
    pushes,
    open(dir) {
      current = dir;
      hooks.emit("project", dir);
    },
  };
  rigs.push(made);
  return made;
}

/** A repository with one commit: a.txt, src/app.ts and README.md. */
function repo(files: Record<string, string> = {}): string {
  const root = tmp("codecork-git-");
  g(root, "init", "-q", "-b", "main");
  for (const [file, text] of Object.entries({ "a.txt": "one\ntwo\nthree\n", "src/app.ts": "export const app = 1;\n", "README.md": "# Demo\n", ...files })) write(root, file, text);
  g(root, "add", "-A");
  g(root, "commit", "-q", "-m", "First commit");
  return root;
}

/** Gives the repository an identity of its own, as `git config user.name` would. */
function identify(root: string): void {
  g(root, "config", "user.name", "Test Person");
  g(root, "config", "user.email", "test@example.com");
}

/** A bare repository on disk and `root` linked to it as origin, with main pushed. */
function withRemote(root: string): string {
  const bare = tmp("codecork-bare-");
  g(bare, "init", "-q", "--bare", "-b", "main");
  g(root, "remote", "add", "origin", bare);
  g(root, "push", "-q", "-u", "origin", "main");
  return bare;
}

/** Someone else pushing a commit to the remote. */
function elsewhere(bare: string, file: string, text: string, message: string): string {
  const other = tmp("codecork-other-");
  g(other, "clone", "-q", bare, ".");
  write(other, file, text);
  g(other, "add", "-A");
  g(other, "commit", "-q", "-m", message);
  g(other, "push", "-q");
  return other;
}

const find = (s: GitStatus, file: string, staged?: boolean): GitFile | undefined => s.files.find((f) => f.path === file && (staged === undefined || f.staged === staged));

afterEach(() => {
  for (const r of rigs.splice(0)) r.hooks.emit("dispose");
});

beforeAll(() => {
  // The fake CLI must be runnable for the commit-message tests.
  fs.accessSync(FAKE, fs.constants.X_OK);
});

describe("reading git's output", () => {
  it("parses porcelain v2 with renames, spaces and both sides of a file", () => {
    const out = [
      "# branch.oid 0123456789abcdef0123456789abcdef01234567",
      "# branch.head feature/x",
      "# branch.upstream origin/feature/x",
      "# branch.ab +2 -1",
      "1 MM N... 100644 100644 100644 aaaa bbbb with space.txt",
      "2 R. N... 100644 100644 100644 aaaa bbbb R100 new name.txt",
      "old name.txt",
      "1 .D N... 100644 100644 000000 aaaa aaaa gone.txt",
      "1 .M S.M. 160000 160000 160000 aaaa aaaa vendor/lib",
      "u UU N... 100644 100644 100644 100644 aaaa bbbb cccc both.txt",
      "? new/file.txt",
      "",
    ].join("\0");
    const s = parseStatus(out);
    expect(s).toMatchObject({ branch: "feature/x", detached: false, head: "0123456", upstream: "origin/feature/x", ahead: 2, behind: 1 });
    expect(s.files.map((f) => `${f.staged ? "S" : "W"} ${f.status} ${f.path}${f.from ? ` <- ${f.from}` : ""}`)).toEqual([
      "W conflicted both.txt",
      "W deleted gone.txt",
      "S renamed new name.txt <- old name.txt",
      "W untracked new/file.txt",
      "S modified with space.txt",
      "W modified with space.txt",
    ]);
  });

  it("makes paths relative to the project when it is a folder inside the repository", () => {
    const s = parseStatus(["# branch.oid (initial)", "# branch.head main", "? web/app/page.tsx", "2 R. N... 100644 100644 100644 a b R100 web/b.txt", "lib/a.txt", ""].join("\0"), "web/");
    expect(s.head).toBeNull();
    expect(s.files).toMatchObject([{ path: "app/page.tsx" }, { path: "b.txt", from: "../lib/a.txt" }]);
  });

  it("treats an upstream that is gone as none", () => {
    expect(parseStatus(["# branch.oid 0123456789abcdef", "# branch.head x", "# branch.upstream origin/x", ""].join("\0")).upstream).toBeNull();
  });

  it("parses numstat, including renames and binary files", () => {
    const counts = parseNumstat(["3\t1\ta b.txt", "-\t-\timg.png", "0\t0\t", "old.txt", "new.txt", ""].join("\0"));
    expect(counts.get("a b.txt")).toEqual({ added: 3, removed: 1, binary: false });
    expect(counts.get("img.png")).toEqual({ added: 0, removed: 0, binary: true });
    expect(counts.get("new.txt")).toEqual({ added: 0, removed: 0, binary: false });
  });

  it("recognises GitHub remotes in every form", () => {
    const want = { owner: "acme", repo: "widgets" };
    for (const url of [
      "https://github.com/acme/widgets.git",
      "https://github.com/acme/widgets",
      "https://user:secret@github.com/acme/widgets.git",
      "git@github.com:acme/widgets.git",
      "ssh://git@github.com/acme/widgets.git",
      "ssh://git@github.com:22/acme/widgets",
      "git://github.com/acme/widgets.git",
      "https://github.com/acme/widgets/",
    ]) {
      expect(parseGithub(url), url).toEqual(want);
    }
    expect(parseGithub("https://github.com/acme/widgets.js.git")).toEqual({ owner: "acme", repo: "widgets.js" });
    for (const url of ["https://gitlab.com/acme/widgets.git", "/tmp/bare", "https://github.com.evil.example/acme/widgets", "https://github.com/acme", ""]) expect(parseGithub(url), url).toBeUndefined();
  });

  it("builds the compare page address", () => {
    expect(compareUrl({ owner: "acme", repo: "widgets" }, "main", "feature/add login#2")).toBe("https://github.com/acme/widgets/compare/main...feature/add%20login%232?expand=1");
  });

  it("strips what models wrap a commit message in", () => {
    expect(cleanMessage("```\nAdd login\n\nBody here\n```")).toBe("Add login\n\nBody here");
    expect(cleanMessage('"Fix the header"')).toBe("Fix the header");
    expect(cleanMessage("Commit message: Rename a file\n")).toBe("Rename a file");
    expect(cleanMessage('Say "hi" on the home page')).toBe('Say "hi" on the home page');
  });
});

describe("where there is nothing to show", () => {
  it("refuses calls when no project is open", async () => {
    const { git } = rig(null);
    await expect(git.status()).rejects.toThrow("No project is open");
    await expect(git.stage(["a.txt"])).rejects.toThrow("No project is open");
  });

  it("says a plain folder is not a repository, without failing", async () => {
    const root = tmp("codecork-plain-");
    write(root, "a.txt", "x\n");
    const { git } = rig(root);
    const s = await git.status();
    expect(s).toMatchObject({ repo: false, problem: "not-a-repo", files: [], branch: null });
    expect(await git.original("a.txt")).toBeNull();
    await expect(git.log()).rejects.toThrow("not a git repository");
    await expect(git.commit("x")).rejects.toThrow("not a git repository");
    await expect(git.push()).rejects.toThrow("not a git repository");
  });

  it("says so when git is not installed", async () => {
    const root = repo();
    const { git } = rig(root);
    const saved = process.env.PATH;
    process.env.PATH = tmp("codecork-nopath-");
    try {
      expect(await git.refresh()).toMatchObject({ repo: false, problem: "no-git" });
      expect(await git.original("a.txt")).toBeNull();
      await expect(git.branches()).rejects.toThrow(/Git is not installed/);
    } finally {
      process.env.PATH = saved;
    }
    expect((await git.refresh()).repo).toBe(true);
  });

  it("works in a repository with no commits yet", async () => {
    const root = tmp("codecork-unborn-");
    g(root, "init", "-q", "-b", "trunk");
    write(root, "a.txt", "one\ntwo\n");
    const { git } = rig(root);
    let s = await git.status();
    expect(s).toMatchObject({ repo: true, branch: "trunk", detached: false, head: null, upstream: null, remote: null });
    expect(s.files).toEqual([{ path: "a.txt", status: "untracked", staged: false, added: 2, removed: 0 }]);
    expect(await git.log()).toEqual([]);
    expect(await git.branches()).toEqual([]);
    expect(await git.original("a.txt")).toBeNull();

    await git.stage(["a.txt"]);
    s = await git.status();
    expect(s.files).toEqual([{ path: "a.txt", status: "added", staged: true, added: 2, removed: 0 }]);
    await git.unstage(["a.txt"]);
    expect((await git.status()).files).toMatchObject([{ path: "a.txt", status: "untracked", staged: false }]);

    identify(root);
    const made = await git.commit("Start", { all: true });
    expect(made.subject).toBe("Start");
    expect((await git.status()).head).toBe(made.short);
  });
});

describe("status", () => {
  it("lists every kind of change with its counts", async () => {
    const root = repo({ "docs/old name.txt": "kept\nas is\n", "gone.txt": "bye\n", "logo.bin": "v1" });
    const { git } = rig(root);
    expect((await git.status()).files).toEqual([]);

    write(root, "a.txt", "one\n2\nthree\nfour\n");
    g(root, "mv", "docs/old name.txt", "docs/new name.txt");
    fs.rmSync(path.join(root, "gone.txt"));
    write(root, "src/app.ts", "export const app = 2;\n");
    g(root, "add", "src/app.ts");
    write(root, "src/app.ts", "export const app = 3;\nexport const more = true;\n");
    write(root, "héllo wörld/naïve ✓.txt", "x\ny\nz");
    write(root, "new dir/deep/one.txt", "1\n");
    write(root, "new dir/two.txt", "2\n");
    write(root, "logo.bin", Buffer.from([0, 1, 2, 3, 0, 255]));
    write(root, "added.txt", "fresh\n");
    g(root, "add", "added.txt");

    const s = await git.refresh();
    expect(s).toMatchObject({ repo: true, branch: "main", detached: false, upstream: null, ahead: 0, behind: 0, merging: false, rebasing: false });
    expect(s.head).toMatch(/^[0-9a-f]{7}$/);
    expect(find(s, "a.txt")).toEqual({ path: "a.txt", status: "modified", staged: false, added: 2, removed: 1 });
    expect(find(s, "docs/new name.txt")).toEqual({ path: "docs/new name.txt", from: "docs/old name.txt", status: "renamed", staged: true, added: 0, removed: 0 });
    expect(find(s, "gone.txt")).toEqual({ path: "gone.txt", status: "deleted", staged: false, added: 0, removed: 1 });
    // Staged and then edited again: one entry for each side.
    expect(find(s, "src/app.ts", true)).toEqual({ path: "src/app.ts", status: "modified", staged: true, added: 1, removed: 1 });
    expect(find(s, "src/app.ts", false)).toEqual({ path: "src/app.ts", status: "modified", staged: false, added: 2, removed: 1 });
    expect(find(s, "héllo wörld/naïve ✓.txt")).toEqual({ path: "héllo wörld/naïve ✓.txt", status: "untracked", staged: false, added: 3, removed: 0 });
    // An untracked folder is listed file by file.
    expect(find(s, "new dir/deep/one.txt")?.status).toBe("untracked");
    expect(find(s, "new dir/two.txt")?.status).toBe("untracked");
    expect(find(s, "logo.bin")).toEqual({ path: "logo.bin", status: "modified", staged: false, added: 0, removed: 0, binary: true });
    expect(find(s, "added.txt")).toEqual({ path: "added.txt", status: "added", staged: true, added: 1, removed: 0 });
    expect(s.files.every((f) => !f.path.startsWith("/") && !f.path.includes("\\"))).toBe(true);
  });

  it("reports conflicts and the merge in progress, and can abort it", async () => {
    const root = repo();
    identify(root);
    g(root, "checkout", "-q", "-b", "side");
    write(root, "a.txt", "side\n");
    g(root, "commit", "-qam", "Side");
    g(root, "checkout", "-q", "main");
    write(root, "a.txt", "main\n");
    g(root, "commit", "-qam", "Main");
    expect(() => g(root, "merge", "side")).toThrow();

    const { git } = rig(root);
    let s = await git.status();
    expect(s.merging).toBe(true);
    expect(find(s, "a.txt")).toMatchObject({ status: "conflicted", staged: false });
    await expect(git.resume()).rejects.toThrow(/still have conflicts/);
    await expect(git.commit("x")).rejects.toThrow(/Finish the merge|conflict/i);

    await git.abort();
    s = await git.status();
    expect(s).toMatchObject({ merging: false, files: [] });
    expect(read(root, "a.txt")).toBe("main\n");
    await expect(git.abort()).rejects.toThrow("There is no merge or rebase in progress");
  });

  it("finishes a merge once its conflicts are resolved", async () => {
    const root = repo();
    identify(root);
    g(root, "checkout", "-q", "-b", "side");
    write(root, "a.txt", "side\n");
    g(root, "commit", "-qam", "Side");
    g(root, "checkout", "-q", "main");
    write(root, "a.txt", "main\n");
    g(root, "commit", "-qam", "Main");
    expect(() => g(root, "merge", "side")).toThrow();
    const { git } = rig(root);
    write(root, "a.txt", "both\n");
    await git.stage(["a.txt"]);
    await git.resume();
    const s = await git.status();
    expect(s).toMatchObject({ merging: false, files: [] });
    expect((await git.log(1))[0]!.subject).toMatch(/^Merge branch 'side'/);
  });

  it("knows a detached HEAD", async () => {
    const root = repo();
    g(root, "checkout", "-q", "--detach");
    const { git } = rig(root);
    const s = await git.status();
    expect(s).toMatchObject({ repo: true, branch: null, detached: true });
    expect(s.head).toMatch(/^[0-9a-f]{7}$/);
    await expect(git.push()).rejects.toThrow(/not on a branch/);
  });

  it("leaves submodules out", async () => {
    const lib = repo({ "lib.txt": "v1\n" });
    const root = repo();
    g(root, "submodule", "--quiet", "add", lib, "vendor/lib");
    g(root, "commit", "-qm", "Add the library");
    write(root, "vendor/lib/lib.txt", "changed inside the submodule\n");
    write(root, "a.txt", "changed\n");
    const { git } = rig(root);
    expect((await git.status()).files.map((f) => f.path)).toEqual(["a.txt"]);
  });

  it("uses project-relative paths when the project is a folder inside the repository", async () => {
    const top = repo({ "web/app/page.tsx": "old\n", "web/keep.txt": "k\n" });
    const root = path.join(top, "web");
    write(top, "web/app/page.tsx", "new\n");
    write(top, "outside.txt", "not this project's business\n");
    write(top, "web/fresh.txt", "f\n");
    const { git } = rig(root);
    const s = await git.status();
    expect(s.files.map((f) => `${f.status} ${f.path}`)).toEqual(["modified app/page.tsx", "untracked fresh.txt"]);
    expect(await git.original("app/page.tsx")).toBe("old\n");
    expect(await git.diff("app/page.tsx")).toContain("+new");
    await git.stageAll();
    expect(g(top, "diff", "--cached", "--name-only").trim().split("\n")).toEqual(["web/app/page.tsx", "web/fresh.txt"]);
    await git.discard(["keep.txt"]).catch(() => undefined);
    expect(exists(top, "outside.txt")).toBe(true);
  });

  it("lists at most 2000 files and says there are more", async () => {
    const root = repo();
    for (let i = 0; i < 2100; i++) write(root, `many/f${i}.txt`, "");
    const { git } = rig(root);
    const s = await git.status();
    expect(s.truncated).toBe(true);
    expect(s.files.length).toBe(2000);
    // Writing two thousand files takes most of a minute on a Windows build machine.
  }, 120_000);
});

describe("original and diff", () => {
  it("returns the committed text, whatever the working copy says", async () => {
    const root = repo({ "pic.bin": "x" });
    g(root, "rm", "-q", "--cached", "pic.bin");
    write(root, "pic.bin", Buffer.from([1, 0, 2]));
    g(root, "add", "pic.bin");
    g(root, "commit", "-qm", "Binary");
    write(root, "a.txt", "changed\n");
    g(root, "add", "a.txt");
    write(root, "a.txt", "changed again\n");
    write(root, "untracked.txt", "u\n");
    fs.rmSync(path.join(root, "README.md"));
    const { git } = rig(root);
    expect(await git.original("a.txt")).toBe("one\ntwo\nthree\n");
    expect(await git.original("./src/../a.txt")).toBe("one\ntwo\nthree\n");
    expect(await git.original("README.md")).toBe("# Demo\n");
    expect(await git.original("untracked.txt")).toBeNull();
    expect(await git.original("no/such/file.txt")).toBeNull();
    expect(await git.original("pic.bin")).toBeNull();
  });

  it("returns null for a file too large to compare", async () => {
    const root = repo({ "big.txt": "x".repeat(2 * 1024 * 1024 + 10) });
    const { git } = rig(root);
    expect(await git.original("big.txt")).toBeNull();
  });

  it("diffs the working copy, what is staged, and files git has never seen", async () => {
    const root = repo();
    write(root, "a.txt", "one\nTWO\nthree\n");
    g(root, "add", "a.txt");
    write(root, "a.txt", "one\nTWO\nthree\nfour\n");
    write(root, "new file.txt", "hello\n");
    const { git } = rig(root);
    const unstaged = await git.diff("a.txt");
    expect(unstaged).toContain("+four");
    expect(unstaged).not.toContain("+TWO");
    const staged = await git.diff("a.txt", { staged: true });
    expect(staged).toContain("-two");
    expect(staged).toContain("+TWO");
    expect(await git.diff("new file.txt")).toContain("+hello");
    expect(await git.diff("src/app.ts")).toBe("");
  });
});

describe("stage, unstage, discard", () => {
  it("stages and unstages files, one or all", async () => {
    const root = repo();
    write(root, "a.txt", "changed\n");
    write(root, "b.txt", "new\n");
    fs.rmSync(path.join(root, "README.md"));
    const { git } = rig(root);

    await git.stage(["a.txt", "README.md"]);
    let s = await git.status();
    expect(find(s, "a.txt")).toMatchObject({ staged: true, status: "modified" });
    expect(find(s, "README.md")).toMatchObject({ staged: true, status: "deleted" });
    expect(find(s, "b.txt")).toMatchObject({ staged: false, status: "untracked" });

    await git.unstage(["a.txt"]);
    s = await git.status();
    expect(find(s, "a.txt")).toMatchObject({ staged: false });
    expect(find(s, "README.md")).toMatchObject({ staged: true });

    await git.stageAll();
    expect((await git.status()).files.every((f) => f.staged)).toBe(true);
    await git.unstageAll();
    expect((await git.status()).files.every((f) => !f.staged)).toBe(true);
    await expect(git.stage([])).rejects.toThrow("No files given");
  });

  it("takes several changes at once without them tripping over each other", async () => {
    const root = repo();
    const names = Array.from({ length: 40 }, (_, i) => `f${i}.txt`);
    for (const n of names) write(root, n, "x\n");
    const { git } = rig(root);
    await Promise.all(names.map((n) => git.stage([n])));
    const s = await git.status();
    expect(s.files.filter((f) => f.staged).length).toBe(40);
  });

  it("stages hundreds of long paths in batches", async () => {
    const root = repo();
    const dir = `${"deep-folder-name/".repeat(8)}`;
    const names = Array.from({ length: 400 }, (_, i) => `${dir}file-number-${i}.txt`);
    for (const n of names) write(root, n, "x\n");
    const { git } = rig(root);
    await git.stage(names);
    expect((await git.status()).files.filter((f) => f.staged).length).toBe(400);
  });

  it("discards edits, restores deleted files and deletes untracked ones", async () => {
    const root = repo();
    write(root, "a.txt", "changed\n");
    fs.rmSync(path.join(root, "README.md"));
    write(root, "scratch/notes.txt", "n\n");
    write(root, "scratch/more/deep.txt", "d\n");
    write(root, "loose.txt", "l\n");
    const { git } = rig(root);

    await git.discard(["a.txt", "README.md", "loose.txt"]);
    expect(read(root, "a.txt")).toBe("one\ntwo\nthree\n");
    expect(read(root, "README.md")).toBe("# Demo\n");
    expect(exists(root, "loose.txt")).toBe(false);
    expect(exists(root, "scratch/notes.txt")).toBe(true);

    await git.discard(["scratch/notes.txt", "scratch/more/deep.txt"]);
    expect(exists(root, "scratch/notes.txt")).toBe(false);
    expect((await git.status()).files).toEqual([]);
    await expect(git.discard(["src/app.ts"])).rejects.toThrow("There are no changes to discard there");
  });

  it("keeps what is staged when discarding later edits to the same file", async () => {
    const root = repo();
    write(root, "a.txt", "staged version\n");
    g(root, "add", "a.txt");
    write(root, "a.txt", "later edit\n");
    const { git } = rig(root);
    await git.discard(["a.txt"]);
    expect(read(root, "a.txt")).toBe("staged version\n");
    expect((await git.status()).files).toMatchObject([{ path: "a.txt", staged: true, status: "modified" }]);
  });
});

describe("commit", () => {
  it("explains how to set an identity when there is none", async () => {
    const root = repo();
    write(root, "a.txt", "changed\n");
    const { git } = rig(root);
    await git.stageAll();
    const err = await git.commit("Change a").then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toContain('git config --global user.name "Your Name"');
    expect(err?.message).toContain('git config --global user.email "you@example.com"');
    // Nothing was committed.
    expect(g(root, "log", "--oneline").trim().split("\n").length).toBe(1);
    expect(find(await git.status(), "a.txt")).toMatchObject({ staged: true });
  });

  it("commits what is staged under the user's identity", async () => {
    const root = repo();
    identify(root);
    write(root, "a.txt", "changed\n");
    write(root, "b.txt", "left out\n");
    const { git } = rig(root);
    await git.stage(["a.txt"]);
    const made = await git.commit("  Change a\n\nWith a body, and a line that starts with a dash:\n- like this\n");
    expect(made).toMatchObject({ subject: "Change a", author: "Test Person" });
    expect(made.hash).toMatch(/^[0-9a-f]{40}$/);
    expect(made.hash.startsWith(made.short)).toBe(true);
    expect(made.refs).toContain("HEAD -> main");
    expect(Math.abs(made.date - Date.now())).toBeLessThan(60_000);
    expect(g(root, "log", "-1", "--format=%B")).toContain("- like this");
    expect(g(root, "log", "-1", "--format=%ae").trim()).toBe("test@example.com");
    expect((await git.status()).files).toMatchObject([{ path: "b.txt", status: "untracked" }]);

    const log = await git.log();
    expect(log.map((c) => c.subject)).toEqual(["Change a", "First commit"]);
    expect((await git.log(1)).length).toBe(1);
  });

  it("commits everything when asked to", async () => {
    const root = repo();
    identify(root);
    write(root, "a.txt", "changed\n");
    write(root, "b.txt", "new\n");
    fs.rmSync(path.join(root, "README.md"));
    const { git } = rig(root);
    await git.commit("All of it", { all: true });
    expect((await git.status()).files).toEqual([]);
    expect(g(root, "show", "--name-status", "--format=").trim().split("\n").sort()).toEqual(["A\tb.txt", "D\tREADME.md", "M\ta.txt"]);
  });

  it("amends the last commit, with or without a new message", async () => {
    const root = repo();
    identify(root);
    write(root, "a.txt", "changed\n");
    const { git } = rig(root);
    await git.stageAll();
    const amended = await git.commit("", { amend: true });
    expect(amended.subject).toBe("First commit");
    expect(g(root, "log", "--oneline").trim().split("\n").length).toBe(1);
    expect(g(root, "show", "HEAD:a.txt")).toBe("changed\n");
    expect((await git.commit("Better words", { amend: true })).subject).toBe("Better words");
    expect(g(root, "log", "--oneline").trim().split("\n").length).toBe(1);
  });

  it("says when there is nothing to commit or no message", async () => {
    const root = repo();
    identify(root);
    const { git } = rig(root);
    await expect(git.commit("Nothing")).rejects.toThrow("Nothing to commit");
    await expect(git.commit("   ")).rejects.toThrow("Write a commit message first");
    write(root, "a.txt", "changed\n");
    // Changed but not staged: still nothing to commit without `all`.
    await expect(git.commit("Not staged")).rejects.toThrow("Nothing to commit");
  });

  it("reports a failing commit hook in plain words", async () => {
    const root = repo();
    identify(root);
    write(root, ".git/hooks/pre-commit", "#!/bin/sh\necho 'lint: 2 problems found' >&2\nexit 1\n");
    fs.chmodSync(path.join(root, ".git/hooks/pre-commit"), 0o755);
    write(root, "a.txt", "changed\n");
    const { git } = rig(root);
    await expect(git.commit("Try", { all: true })).rejects.toThrow("lint: 2 problems found");
  });
});

describe("branches", () => {
  it("creates, lists and switches branches", async () => {
    const root = repo();
    const { git } = rig(root);
    await git.createBranch("feature/login");
    expect((await git.status()).branch).toBe("feature/login");
    await git.createBranch("parked", { checkout: false });
    expect((await git.status()).branch).toBe("feature/login");

    const list = await git.branches();
    expect(list.map((b) => b.name).sort()).toEqual(["feature/login", "main", "parked"]);
    expect(list.filter((b) => b.current).map((b) => b.name)).toEqual(["feature/login"]);
    expect(list.every((b) => !b.remote && /^[0-9a-f]{7,}$/.test(b.hash) && b.date > 0)).toBe(true);

    await git.checkout("main");
    expect((await git.status()).branch).toBe("main");
    await expect(git.createBranch("parked")).rejects.toThrow("already exists");
    await expect(git.checkout("nope")).rejects.toThrow("There is no branch called nope");
  });

  it("carries uncommitted work to a new branch and refuses a switch that would lose it", async () => {
    const root = repo();
    identify(root);
    g(root, "checkout", "-q", "-b", "other");
    write(root, "a.txt", "other\n");
    g(root, "commit", "-qam", "Other");
    g(root, "checkout", "-q", "main");
    write(root, "a.txt", "mine\n");
    const { git } = rig(root);
    await expect(git.checkout("other")).rejects.toThrow(/uncommitted changes are in the way: a\.txt/);
    expect((await git.status()).branch).toBe("main");
    await git.createBranch("keep-my-work");
    expect(read(root, "a.txt")).toBe("mine\n");
  });

  it("rejects names that are not branch names", async () => {
    const root = repo();
    const { git } = rig(root);
    for (const bad of ["-D", "--force", "has space", "a..b", "bad~1", "x:y", "trailing/", "/leading", "wild*card", "ends.lock", "", "@", "a\\b"]) {
      await expect(git.createBranch(bad), bad).rejects.toThrow(/not a valid branch name|No branch name given/);
      await expect(git.checkout(bad), bad).rejects.toThrow(/not a valid branch name|No branch name given/);
    }
    expect((await git.branches()).map((b) => b.name)).toEqual(["main"]);
  });

  it("checks a remote branch out as a local branch that follows it", async () => {
    const root = repo();
    const bare = withRemote(root);
    const other = elsewhere(bare, "t.txt", "t\n", "On main");
    g(other, "checkout", "-q", "-b", "topic/remote-only");
    write(other, "topic.txt", "topic\n");
    g(other, "add", "-A");
    g(other, "commit", "-qm", "Topic");
    g(other, "push", "-q", "-u", "origin", "topic/remote-only");

    const { git } = rig(root);
    await git.fetch();
    const list = await git.branches();
    expect(list.filter((b) => b.remote).map((b) => b.name).sort()).toEqual(["origin/main", "origin/topic/remote-only"]);
    expect(list.find((b) => b.name === "main")).toMatchObject({ upstream: "origin/main", ahead: 0, behind: 1 });

    await git.checkout("origin/topic/remote-only");
    const s = await git.status();
    expect(s).toMatchObject({ branch: "topic/remote-only", detached: false, upstream: "origin/topic/remote-only", ahead: 0, behind: 0 });
    expect(exists(root, "topic.txt")).toBe(true);
    // Asking again for the remote name lands on the same local branch.
    await git.checkout("main");
    await git.checkout("origin/topic/remote-only");
    expect((await git.status()).branch).toBe("topic/remote-only");
  });
});

describe("remotes", () => {
  it("counts commits ahead and behind", async () => {
    const root = repo();
    identify(root);
    const bare = withRemote(root);
    const { git } = rig(root);
    expect(await git.status()).toMatchObject({ upstream: "origin/main", remote: "origin", ahead: 0, behind: 0, defaultBranch: "main" });

    write(root, "a.txt", "mine\n");
    await git.commit("Mine", { all: true });
    expect(await git.status()).toMatchObject({ ahead: 1, behind: 0 });

    elsewhere(bare, "theirs.txt", "t\n", "Theirs");
    await git.fetch();
    expect(await git.status()).toMatchObject({ ahead: 1, behind: 1 });
  });

  it("links a branch to the remote on its first push, then just pushes", async () => {
    const root = repo();
    identify(root);
    const bare = withRemote(root);
    const { git } = rig(root);
    await git.createBranch("feature/first");
    write(root, "a.txt", "feature\n");
    await git.commit("Feature", { all: true });
    expect(await git.status()).toMatchObject({ upstream: null, remote: "origin" });

    expect(await git.push()).toEqual({ remote: "origin", branch: "feature/first", published: true });
    expect(await git.status()).toMatchObject({ upstream: "origin/feature/first", ahead: 0, behind: 0 });
    expect(g(bare, "log", "-1", "--format=%s", "feature/first").trim()).toBe("Feature");

    write(root, "a.txt", "feature 2\n");
    await git.commit("More", { all: true });
    expect((await git.status()).ahead).toBe(1);
    expect(await git.push()).toEqual({ remote: "origin", branch: "feature/first", published: false });
    expect((await git.status()).ahead).toBe(0);
    expect(g(bare, "log", "-1", "--format=%s", "feature/first").trim()).toBe("More");
  });

  it("pulls by fast-forward", async () => {
    const root = repo();
    const bare = withRemote(root);
    elsewhere(bare, "theirs.txt", "t\n", "Theirs");
    const { git } = rig(root);
    await git.fetch();
    expect((await git.status()).behind).toBe(1);
    await git.pull();
    expect(await git.status()).toMatchObject({ ahead: 0, behind: 0 });
    expect(read(root, "theirs.txt")).toBe("t\n");
  });

  it("explains a pull that cannot fast-forward and a push that is behind, and can rebase instead", async () => {
    const root = repo();
    identify(root);
    const bare = withRemote(root);
    elsewhere(bare, "theirs.txt", "t\n", "Theirs");
    write(root, "mine.txt", "m\n");
    const { git } = rig(root);
    await git.commit("Mine", { all: true });

    await expect(git.push()).rejects.toThrow("The remote has commits you do not have yet. Pull first, then push again.");
    await expect(git.pull()).rejects.toThrow(/^Cannot fast-forward: this branch and its remote branch have both moved on/);
    // Nothing was merged or left half done.
    expect(await git.status()).toMatchObject({ ahead: 1, behind: 1, merging: false, rebasing: false, files: [] });

    await git.pull({ rebase: true });
    expect(await git.status()).toMatchObject({ ahead: 1, behind: 0 });
    expect((await git.log(3)).map((c) => c.subject)).toEqual(["Mine", "Theirs", "First commit"]);
    await git.push();
    expect((await git.status()).ahead).toBe(0);
  });

  it("names the branch while a rebase waits on a conflict, and can abort or finish it", async () => {
    const root = repo();
    identify(root);
    const bare = withRemote(root);
    elsewhere(bare, "shared.txt", "theirs\n", "Theirs");
    write(root, "shared.txt", "mine\n");
    const { git } = rig(root);
    await git.commit("Mine", { all: true });

    await expect(git.pull({ rebase: true })).rejects.toThrow(/conflicts/i);
    let s = await git.status();
    expect(s).toMatchObject({ rebasing: true, rebaseBranch: "main", branch: null });
    expect(s.files).toMatchObject([{ path: "shared.txt", status: "conflicted" }]);

    await git.abort();
    s = await git.status();
    expect(s).toMatchObject({ rebasing: false, branch: "main", ahead: 1, behind: 1, files: [] });
    expect(s.rebaseBranch).toBeUndefined();
    expect(read(root, "shared.txt")).toBe("mine\n");

    await expect(git.pull({ rebase: true })).rejects.toThrow(/conflicts/i);
    write(root, "shared.txt", "both\n");
    await git.stage(["shared.txt"]);
    await git.resume();
    expect(await git.status()).toMatchObject({ rebasing: false, branch: "main", ahead: 1, behind: 0, files: [] });
    expect((await git.log(2)).map((c) => c.subject)).toEqual(["Mine", "Theirs"]);
  });

  it("says what is missing when there is no remote or no upstream", async () => {
    const root = repo();
    const { git } = rig(root);
    await expect(git.push()).rejects.toThrow(/no remote yet/);
    await expect(git.pull()).rejects.toThrow(/not linked to a remote branch yet/);
    await expect(git.fetch()).rejects.toThrow(/no remote to fetch from/);
    await expect(git.pullRequest()).rejects.toThrow(/need a GitHub remote/);
  });

  it("says so when the remote cannot be reached", async () => {
    const root = repo();
    g(root, "remote", "add", "origin", path.join(tmp("codecork-nowhere-"), "missing.git"));
    const { git } = rig(root);
    await expect(git.push()).rejects.toThrow(/Could not reach the remote/);
  });

  it("returns the GitHub compare page, pushing the branch first", async () => {
    const root = repo();
    identify(root);
    const bare = withRemote(root);
    // The address says GitHub; pushes go to the folder on disk.
    g(root, "remote", "set-url", "origin", "https://github.com/acme/widgets.git");
    g(root, "remote", "set-url", "--push", "origin", bare);
    const { git } = rig(root);
    expect(await git.status()).toMatchObject({ github: { owner: "acme", repo: "widgets" }, defaultBranch: "main" });
    await expect(git.pullRequest()).rejects.toThrow(/You are on main/);

    await git.createBranch("feature/pr#me");
    write(root, "a.txt", "pr\n");
    await git.commit("For review", { all: true });
    expect(await git.pullRequest()).toEqual({ url: "https://github.com/acme/widgets/compare/main...feature/pr%23me?expand=1" });
    expect(g(bare, "log", "-1", "--format=%s", "feature/pr#me").trim()).toBe("For review");
    expect(await git.status()).toMatchObject({ upstream: "origin/feature/pr#me", ahead: 0 });
  });

  it("finds the default branch from the remote's HEAD, not from a guess", async () => {
    const root = tmp("codecork-git-");
    g(root, "init", "-q", "-b", "develop");
    write(root, "a.txt", "a\n");
    g(root, "add", "-A");
    g(root, "commit", "-qm", "First");
    const bare = tmp("codecork-bare-");
    g(bare, "init", "-q", "--bare", "-b", "develop");
    g(root, "remote", "add", "origin", bare);
    g(root, "push", "-q", "-u", "origin", "develop");
    g(root, "remote", "set-head", "origin", "develop");
    const { git } = rig(root);
    expect((await git.status()).defaultBranch).toBe("develop");
  });

  it("never sends a password in the status", async () => {
    const root = repo();
    g(root, "remote", "add", "origin", "https://someone:hunter2@github.com/acme/widgets.git");
    const { git } = rig(root);
    const s = await git.status();
    expect(s.github).toEqual({ owner: "acme", repo: "widgets" });
    expect(JSON.stringify(s)).not.toContain("hunter2");
  });
});

describe("paths that try to leave the project", () => {
  it("refuses them in every call that takes a path", async () => {
    const top = tmp("codecork-fence-");
    write(top, "outside.txt", "keep me\n");
    const root = path.join(top, "proj");
    fs.mkdirSync(root);
    g(root, "init", "-q", "-b", "main");
    write(root, "a.txt", "a\n");
    g(root, "add", "-A");
    g(root, "commit", "-qm", "First");
    const { git } = rig(root);
    const outside = path.join(top, "outside.txt");
    for (const bad of ["../outside.txt", "sub/../../outside.txt", outside, "/etc/passwd", "..", "a.txt/../../outside.txt"]) {
      await expect(git.original(bad), bad).rejects.toThrow("That path is outside the project");
      await expect(git.diff(bad), bad).rejects.toThrow("That path is outside the project");
      await expect(git.stage([bad]), bad).rejects.toThrow("That path is outside the project");
      await expect(git.unstage(["a.txt", bad]), bad).rejects.toThrow("That path is outside the project");
      await expect(git.discard([bad]), bad).rejects.toThrow("That path is outside the project");
    }
    for (const bad of ["", ".", "bad\0name", 7, null, { path: "a.txt" }]) {
      await expect(git.discard([bad as string])).rejects.toThrow(/No file given|the project itself/);
      await expect(git.original(bad as string)).rejects.toThrow(/No file given|the project itself/);
    }
    await expect(git.stage("a.txt" as unknown as string[])).rejects.toThrow("No files given");
    expect(read(top, "outside.txt")).toBe("keep me\n");
  });

  it("does not delete through a link that points out of the project", async () => {
    const top = tmp("codecork-fence-");
    write(top, "elsewhere/precious.txt", "keep me\n");
    const root = path.join(top, "proj");
    fs.mkdirSync(root);
    g(root, "init", "-q", "-b", "main");
    write(root, "a.txt", "a\n");
    g(root, "add", "-A");
    g(root, "commit", "-qm", "First");
    fs.symlinkSync(path.join(top, "elsewhere"), path.join(root, "link"));
    const { git } = rig(root);
    // The link itself is the untracked thing; the file behind it is not the project's.
    await expect(git.discard(["link/precious.txt"])).rejects.toThrow(/no changes to discard|outside the project/);
    expect(exists(top, "elsewhere/precious.txt")).toBe(true);
    await git.discard(["link"]);
    expect(exists(root, "link")).toBe(false);
    expect(read(top, "elsewhere/precious.txt")).toBe("keep me\n");
  });

  // Windows does not allow * or : in a file name.
  it.skipIf(process.platform === "win32")("treats names that look like flags or patterns as plain file names", async () => {
    const root = repo({ "other.txt": "o\n" });
    identify(root);
    const odd = ["--force", "-n", "-A", "*.txt", ":(top)a.txt", "--", "-rf .git"];
    for (const name of odd) write(root, name, "odd\n");
    write(root, "a.txt", "changed\n");
    write(root, "other.txt", "changed\n");
    const { git } = rig(root);

    await git.stage(odd);
    let s = await git.status();
    expect(s.files.filter((f) => f.staged).map((f) => f.path).sort()).toEqual([...odd].sort());
    // "*.txt" staged the file with that name, not every text file.
    expect(find(s, "a.txt")).toMatchObject({ staged: false });
    expect(find(s, "other.txt")).toMatchObject({ staged: false });

    expect(await git.diff("--force", { staged: true })).toContain("+odd");
    expect(await git.original("-n")).toBeNull();
    await git.unstage(["*.txt", "--force"]);
    s = await git.status();
    expect(find(s, "*.txt")).toMatchObject({ staged: false, status: "untracked" });
    expect(find(s, "--force")).toMatchObject({ staged: false, status: "untracked" });
    expect(find(s, "-n")).toMatchObject({ staged: true });

    await git.discard(["*.txt", "--force"]);
    expect(exists(root, "*.txt")).toBe(false);
    expect(read(root, "a.txt")).toBe("changed\n");
    expect(read(root, "other.txt")).toBe("changed\n");

    await git.commit("Odd names");
    expect(await git.original("-n")).toBe("odd\n");
    expect(await git.original("-rf .git")).toBe("odd\n");
    expect(exists(root, ".git/HEAD")).toBe(true);
  });
});

describe("keeping the window up to date", () => {
  it("pushes the status only when it changed", async () => {
    const root = repo();
    const { git, pushes, hooks } = rig(root);
    const first = await git.status();
    expect(pushes.length).toBe(1);
    expect(pushes[0]).toMatchObject({ service: "git", name: "status" });
    expect(pushes[0]!.data).toEqual(first);

    await git.refresh();
    await git.refresh();
    await git.status();
    expect(pushes.length).toBe(1);

    // The agent edited a file: one refresh a moment later, one push.
    write(root, "a.txt", "changed\n");
    hooks.emit("edited", root, "a.txt");
    hooks.emit("edited", root, "a.txt");
    hooks.emit("turn-end", root, "chat");
    await waitFor(() => pushes.length === 2, "the push after an edit");
    expect(pushes[1]!.data.files).toMatchObject([{ path: "a.txt", status: "modified" }]);

    // The same edit reported again changes nothing, so nothing is sent.
    hooks.emit("edited", root, "a.txt");
    await sleep(400);
    expect(pushes.length).toBe(2);

    // Edits in another project are not this window's business.
    hooks.emit("edited", "/somewhere/else", "x.txt");
    await sleep(300);
    expect(pushes.length).toBe(2);

    await git.stage(["a.txt"]);
    expect(pushes.length).toBe(3);
    expect(pushes[2]!.data.files).toMatchObject([{ path: "a.txt", staged: true }]);
    // A call that fails still leaves the window with the truth, and no extra push when nothing moved.
    await expect(git.commit("No identity here")).rejects.toThrow();
    expect(pushes.length).toBe(3);
  });

  it("runs one status at a time however many ask at once", async () => {
    const root = repo();
    const { git, pushes } = rig(root);
    const results = await Promise.all(Array.from({ length: 25 }, () => git.refresh()));
    expect(new Set(results.map((r) => JSON.stringify(r))).size).toBe(1);
    expect(pushes.length).toBe(1);
  });

  it("notices commits, staging and branch switches made in a terminal", async () => {
    const root = repo();
    const { git, pushes } = rig(root);
    await git.status();
    expect(pushes.length).toBe(1);

    write(root, "a.txt", "changed\n");
    g(root, "add", "a.txt");
    await waitFor(() => pushes.at(-1)!.data.files.some((f) => f.path === "a.txt" && f.staged), "the push after git add");

    g(root, "commit", "-qm", "From the terminal");
    await waitFor(() => pushes.at(-1)!.data.files.length === 0 && pushes.at(-1)!.data.head !== pushes[0]!.data.head, "the push after git commit");

    g(root, "checkout", "-q", "-b", "elsewhere");
    await waitFor(() => pushes.at(-1)!.data.branch === "elsewhere", "the push after git checkout");
  });

  it("starts over when the project changes", async () => {
    const one = repo();
    const two = tmp("codecork-plain-");
    write(one, "a.txt", "changed\n");
    const { git, pushes, open } = rig(one);
    expect((await git.status()).files.length).toBe(1);

    open(two);
    await waitFor(() => pushes.at(-1)!.data.problem === "not-a-repo", "the status of the second project");
    expect((await git.status()).repo).toBe(false);

    open(one);
    await waitFor(() => pushes.at(-1)!.data.repo, "the status of the first project again");
    expect((await git.status()).files).toMatchObject([{ path: "a.txt" }]);

    open(null);
    await sleep(300);
    await expect(git.status()).rejects.toThrow("No project is open");
  });
});

describe("init and stash", () => {
  it("turns a folder into a repository with a .gitignore", async () => {
    const root = tmp("codecork-init-");
    write(root, "index.js", "console.log(1);\n");
    write(root, "node_modules/dep/index.js", "module.exports = 1;\n");
    write(root, ".env", "SECRET=1\n");
    const { git, pushes } = rig(root);
    expect((await git.status()).repo).toBe(false);

    await git.init();
    const s = await git.status();
    expect(s).toMatchObject({ repo: true, branch: "main", head: null });
    expect(pushes.at(-1)!.data.repo).toBe(true);
    expect(s.files.map((f) => f.path)).toEqual([".gitignore", "index.js"]);
    expect(read(root, ".gitignore")).toContain("node_modules/");
    await expect(git.init()).rejects.toThrow("already in a git repository");
  });

  it("keeps an existing .gitignore and can make the first commit", async () => {
    const root = tmp("codecork-init-");
    write(root, "index.js", "console.log(1);\n");
    write(root, ".gitignore", "mine\n");
    const { git } = rig(root);
    await expect(git.init({ commit: true })).rejects.toThrow(/Git does not know who you are/);
    // The repository exists; only the commit was not made.
    expect(await git.status()).toMatchObject({ repo: true, head: null });
    expect(read(root, ".gitignore")).toBe("mine\n");

    const second = tmp("codecork-init-");
    write(second, "index.js", "console.log(1);\n");
    const saved = { ...process.env };
    Object.assign(process.env, { GIT_AUTHOR_NAME: "Env Person", GIT_AUTHOR_EMAIL: "env@example.com", GIT_COMMITTER_NAME: "Env Person", GIT_COMMITTER_EMAIL: "env@example.com" });
    try {
      const other = rig(second);
      await other.git.init({ commit: true });
      expect((await other.git.log()).map((c) => `${c.subject} by ${c.author}`)).toEqual(["Initial commit by Env Person"]);
      expect((await other.git.status()).files).toEqual([]);
    } finally {
      for (const key of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    }
  });

  it("puts changes away and brings them back", async () => {
    const root = repo();
    identify(root);
    const { git } = rig(root);
    expect(await git.stash()).toBe(false);
    await expect(git.stashPop()).rejects.toThrow("There is nothing stashed");
    write(root, "a.txt", "changed\n");
    write(root, "new.txt", "n\n");
    expect(await git.stash()).toBe(true);
    expect((await git.status()).files).toEqual([]);
    expect(exists(root, "new.txt")).toBe(false);
    await git.stashPop();
    expect((await git.status()).files.map((f) => f.path)).toEqual(["a.txt", "new.txt"]);
  });
});

describe("drafting a commit message", () => {
  const log = new FakeLog();

  it("asks the quick model about what is staged", async () => {
    const root = repo();
    // The fake CLI answers with the steps after the last marker in its input; the diff is the last thing it is sent.
    write(root, "notes.txt", 'FAKE:script [{"say":"```\\nAdd the notes file\\n```"}]\n');
    write(root, "a.txt", "this change is not staged\n");
    const { git } = rig(root);
    await git.stage(["notes.txt"]);
    expect(await git.suggestMessage()).toBe("Add the notes file");

    const asked = log.users().find((u) => u.text?.includes("notes.txt"));
    expect(asked?.text).toContain("added: notes.txt (+1 -0)");
    expect(asked?.text).toContain("- First commit");
    expect(asked?.text).not.toContain("this change is not staged");
    const proc = log.starts().find((s) => s.pid === asked?.pid);
    expect(FakeLog.flag(proc, "--model")).toBe("haiku");
    expect(FakeLog.flag(proc, "--tools")).toBe("");
    expect(proc?.cwd).toBe(root);
    await log.gone();
  });

  it("describes every change when nothing is staged, untracked files included", async () => {
    const root = repo();
    write(root, "a.txt", "one\ntwo\nthree\nfour\n");
    write(root, "z-last.txt", 'hello\nFAKE:script [{"say":"Extend a and add z"}]\n');
    const { git } = rig(root);
    expect(await git.suggestMessage()).toBe("Extend a and add z");
    const asked = log.users().find((u) => u.text?.includes("z-last.txt"));
    expect(asked?.text).toContain("+four");
    expect(asked?.text).toContain("+hello");
    await log.gone();
  });

  it("caps a huge diff", async () => {
    const root = repo();
    write(root, "big.txt", `${"a long line of changes\n".repeat(20_000)}`);
    g(root, "add", "big.txt");
    const { git } = rig(root);
    // No marker in this one, so the fake gives its stock answer; what matters is how much it was sent.
    expect(await git.suggestMessage()).toBe("no");
    const asked = log.users().find((u) => u.text?.includes("big.txt"));
    expect(asked!.text!.length).toBeLessThan(42_000);
    expect(asked!.text).toContain("Diff (cut short):");
    await log.gone();
  });

  it("says so when there is nothing to describe or the CLI is missing", async () => {
    const root = repo();
    const { git } = rig(root);
    await expect(git.suggestMessage()).rejects.toThrow("There are no changes to describe yet");

    write(root, "a.txt", "changed\n");
    const hooks = new EventEmitter();
    const missing = gitService({
      root: () => root,
      hooks,
      push: () => undefined,
      settings: { get: () => ({ claudePath: path.join(root, "no-such-claude"), quickModel: "haiku" }) },
      opts: { dataDir: tmp("codecork-data-") },
    } as unknown as App) as unknown as GitApi;
    await expect(missing.suggestMessage()).rejects.toThrow(/Claude Code CLI not found/);
    hooks.emit("dispose");
  });
});
