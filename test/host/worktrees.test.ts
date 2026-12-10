/**
 * Worktrees against real repositories in temp folders: the real `git` binary,
 * the real App with its sessions, and the fake Claude CLI as the agent.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Chat } from "../../src/core/chat";
import { gitService } from "../../src/host/services/git";
import { worktreesService, type CreateOptions, type MergePreview, type MergeResult, type NameCheck, type RemovalCheck, type WorktreeInfo, type WorktreesState } from "../../src/host/services/worktrees";
import { places } from "../../src/host/services/worktree-paths";
import { projectKey } from "../../src/host/store";
import { alive, FakeLog, script, sleep, tmp, waitFor } from "../fixtures/harness";
import { TestHost, type TestHostOptions } from "../fixtures/host";
import { fc } from "../fixtures/prop";

// No identity, signing or filters from the machine running the tests: each repository says what git is configured with.
const blank = path.join(tmp("codecork-gitconfig-"), "config");
fs.writeFileSync(blank, "");
process.env.GIT_CONFIG_GLOBAL = blank;
process.env.GIT_CONFIG_NOSYSTEM = "1";
for (const key of Object.keys(process.env)) if (/^GIT_(AUTHOR|COMMITTER)_|^GIT_CONFIG_(COUNT|KEY_|VALUE_)/.test(key)) delete process.env[key];

const log = new FakeLog();

/**
 * The time allowed for the two tests that start git hundreds or thousands of times. Starting a process takes a
 * few milliseconds on Linux and ten times that on Windows and on the Macs the tests run on, where such a test
 * does not fit the usual 20 seconds however fast each call is.
 */
const MANY_PROCESSES = 240_000;

/** Runs git the way a person would in a terminal. */
function g(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "protocol.file.allow=always", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function write(root: string, file: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
  fs.writeFileSync(path.join(root, file), text);
}
const read = (root: string, file: string): string => fs.readFileSync(path.join(root, file), "utf8");
const has = (root: string, file: string): boolean => fs.existsSync(path.join(root, file));

const IGNORE = "node_modules\n.npm-log\n.dev-pid\n.dev-mode\n.npm-fail\n.env*\n!.env.example\n";

/** A repository on `main` with one commit and an identity of its own. */
function repo(files: Record<string, string> = {}, name = "codecork-wt-repo-"): string {
  const root = tmp(name);
  g(root, "init", "-q", "-b", "main");
  g(root, "config", "user.name", "Test Person");
  g(root, "config", "user.email", "test@example.com");
  for (const [file, text] of Object.entries({ "a.txt": "one\ntwo\nthree\n", "app/page.tsx": "export default function Home() {\n  return <main>One</main>;\n}\n", "package.json": "{}\n", ".gitignore": IGNORE, ...files })) write(root, file, text);
  g(root, "add", "-A");
  g(root, "commit", "-q", "-m", "First commit");
  return root;
}

interface Rig {
  host: TestHost;
  root: string;
  /** Where this app makes worktrees. */
  folder: string;
  wt<T = unknown>(method: string, ...args: unknown[]): Promise<T>;
  git<T = unknown>(method: string, ...args: unknown[]): Promise<T>;
  list(): WorktreesState;
  item(branch: string): WorktreeInfo;
  create(branch: string, extra?: Record<string, unknown>): Promise<{ path: string; chat?: string; warnings: string[] }>;
}

const rigs: Rig[] = [];

async function rig(opts: { files?: Record<string, string>; root?: string; open?: boolean; host?: TestHostOptions } = {}): Promise<Rig> {
  const root = opts.root ?? repo(opts.files);
  const folder = (opts.host?.settings?.worktreesFolder as string | undefined) ?? tmp("codecork-wt-folder-");
  const host = await TestHost.start({ ...opts.host, settings: { worktreesFolder: folder, ...opts.host?.settings } });
  host.app.register("git", gitService(host.app));
  host.app.register("worktrees", worktreesService(host.app));
  const made: Rig = {
    host,
    root,
    folder,
    wt: <T>(method: string, ...args: unknown[]) => host.raw("worktrees", method, args) as Promise<T>,
    git: <T>(method: string, ...args: unknown[]) => host.raw("git", method, args) as Promise<T>,
    list: () => host.state().worktrees!,
    item: (branch) => {
      const found = host.state().worktrees?.items.find((i) => i.branch === branch);
      if (!found) throw new Error(`no worktree on ${branch}: ${JSON.stringify(host.state().worktrees?.items.map((i) => i.branch))}`);
      return found;
    },
    create: (branch, extra = {}) => made.wt("create", { branch, ...extra }),
  };
  rigs.push(made);
  if (opts.open !== false) {
    await host.open(root);
    await made.wt("refresh");
  }
  return made;
}

afterEach(async () => {
  for (const r of rigs.splice(0)) await r.host.stop();
});
afterAll(() => log.gone());

const chatAt = (r: Rig, dir: string, id: string): Chat => {
  const chat = r.host.app.store.chatsFor(dir).get(id);
  if (!chat) throw new Error(`no chat ${id} in ${dir}`);
  return chat;
};
const lastAgent = (chat: Chat): Extract<Chat["items"][number], { kind: "agent" }> | undefined => [...chat.items].reverse().find((i): i is Extract<Chat["items"][number], { kind: "agent" }> => i.kind === "agent");
/** Waits for a chat anywhere (in front or in the background) to finish its turn. */
const idleAt = (r: Rig, dir: string, id: string): Promise<unknown> =>
  waitFor(() => {
    const last = lastAgent(chatAt(r, dir, id));
    return !!last && last.state !== "running" && !r.host.app.sessionAt(dir)?.tasks.chatBusy(id);
  }, `chat ${id} in ${dir} to go idle`);
/** A step that holds an agent in the middle of its turn until the test lets it go: it asks to run a command and waits for the answer. */
const gate = { bash: "echo gate" };
/** Lets a held agent carry on, whichever folder it is in (in front or not), the way an "Allow" would. */
async function release(r: Rig, dir: string, id: string): Promise<void> {
  const pending = await waitFor(() => {
    const block = lastAgent(chatAt(r, dir, id))?.blocks.find((b) => b.type === "ask" && b.state === "pending");
    return block?.type === "ask" ? block : undefined;
  }, `the agent in ${dir} to reach the gate`);
  r.host.app.sessionAt(dir)!.tasks.answer(id, pending.id, true);
}
const branches = (root: string): string[] => g(root, "for-each-ref", "--format=%(refname:short)", "refs/heads").split("\n").filter(Boolean).sort();
const listed = (root: string): string[] => g(root, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9));

/**
 * A new folder outside the app, under the name the system itself gives it. A worktree made there by hand is
 * known to the app only through git, which prints that name: on Windows the temp folder the tests are handed
 * goes by a short alias of it (`RUNNER~1`), and nothing can turn git's answer back into the alias.
 */
const outsideFolder = (name: string): string => path.join(fs.realpathSync.native(tmp()), name);

/** What git lists, as folders rather than as git's spelling of them. */
const listedFolders = (root: string): string[] => listed(root).map((p) => places.canon(p));

/** True where capitals do not tell this repository's branches apart: git wrote that down when it made the repository. */
const foldsNames = (root: string): boolean => {
  try {
    return g(root, "config", "--type=bool", "--get", "core.ignorecase").trim() === "true";
  } catch {
    return false;
  }
};

/** Set by the tests that delete folders behind the app's back: see `vanish`. */
let emptyStays = false;

/**
 * Deletes a worktree's folder behind the app's back, the way `rm -rf` in a terminal or the Delete key in a
 * file manager does: what is in it first, then the folder.
 *
 * Where nothing runs in the folder it simply goes. On Windows a folder that a running program works in cannot
 * be deleted by anyone, and the worktrees these tests delete are open in the app, whose agents are waiting
 * there for the next message: everything in the folder goes and the empty folder stays behind until they have
 * gone. That is what a person deleting it there is left with, so it is what the app has to cope with. Either
 * way nothing of the checkout is left afterwards, which is checked here.
 *
 * Not `fs.rmSync(dir, { recursive: true })`: that tries the folder itself first, and where Windows refuses it
 * gives up at once with everything still in place, which is not what deleting a folder there does.
 *
 * With `emptyStays` the empty folder is left behind on every system, so that what the app does with one is
 * tested everywhere and not only where Windows happens to refuse.
 */
function vanish(dir: string): void {
  for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  if (!emptyStays) {
    try {
      fs.rmdirSync(dir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? "";
      if (process.platform !== "win32" || !["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"].includes(code)) throw err;
    }
    if (process.platform !== "win32") expect(fs.existsSync(dir), dir).toBe(false);
  }
  expect(fs.existsSync(dir) ? fs.readdirSync(dir) : [], dir).toEqual([]);
}

const commitIn = (dir: string, file: string, text: string, message: string): void => {
  write(dir, file, text);
  g(dir, "add", "-A");
  g(dir, "commit", "-q", "-m", message);
};

describe("a new chat in a worktree", () => {
  it("makes a branch and a folder outside the repository, opens it without asking, and runs the chat there", async () => {
    const r = await rig({ host: { confirmNewFolders: true }, open: false });
    // The project itself is new to this app, so it asks, as for any folder.
    expect(await r.host.call("openProject", r.root)).toEqual({ confirm: r.root });
    expect(await r.host.call("openProject", r.root, true)).toEqual({ ok: true });

    const made = await r.create("fix-login", { message: script([{ tool: "edit", args: { path: "a.txt", old_text: "two", new_text: "TWO" } }, { say: "done" }]) });
    expect(made.warnings).toEqual([]);
    expect(made.path).toBe(path.join(r.folder, projectKey(r.root), "fix-login"));
    expect(path.relative(r.root, made.path).startsWith("..")).toBe(true);
    expect(g(made.path, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("fix-login");
    expect(g(r.root, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("main");
    expect(g(r.root, "status", "--porcelain").trim()).toBe("");

    // It is in front, and reads as the project and its branch.
    const state = r.host.state();
    expect(state.project).toMatchObject({ path: made.path, name: `${path.basename(r.root)} · fix-login`, worktree: { parent: r.root, branch: "fix-login" } });
    // One project in the list, marked as the one in front; the worktree is not a project of its own.
    expect(state.projects.map((p) => [p.path, p.current])).toEqual([[r.root, true]]);
    expect(state.active).toBe(made.chat);

    await r.host.idle(made.chat!);
    expect(read(made.path, "a.txt")).toBe("one\nTWO\nthree\n");
    expect(read(r.root, "a.txt")).toBe("one\ntwo\nthree\n");
    expect(log.procOf("old_text")?.cwd).toBe(made.path);
    expect(r.host.chat(made.chat!).title).not.toBe("");

    await r.wt("refresh");
    expect(r.list()).toMatchObject({ root: r.root, repo: true });
    expect(r.list().items.map((i) => [i.branch, i.main, i.current, i.known, i.changes, i.chats.length])).toEqual([
      ["main", true, false, true, 0, 0],
      ["fix-login", false, true, true, 1, 1],
    ]);
    expect(r.item("fix-login")).toMatchObject({ base: "main", path: made.path, top: made.path });
  });

  it("does not let anything else past the question", async () => {
    const r = await rig({ host: { confirmNewFolders: true }, open: false });
    await r.host.call("openProject", r.root, true);
    const made = await r.create("one");

    // A folder next to the worktree, and the worktrees folder itself: never opened, so they ask.
    const stranger = path.join(path.dirname(made.path), "stranger");
    fs.mkdirSync(stranger);
    expect(await r.host.call("openProject", stranger)).toEqual({ confirm: stranger });
    expect(await r.host.call("openProject", path.dirname(made.path))).toEqual({ confirm: path.dirname(made.path) });
    // A worktree someone made in a terminal asks too, even though it belongs to a project that is open.
    const outside = outsideFolder("by-hand");
    g(r.root, "worktree", "add", "-q", "-b", "by-hand", outside);
    await r.host.call("openProject", r.root);
    await r.wt("refresh");
    expect(r.item("by-hand")).toMatchObject({ path: outside, known: false, main: false, chats: [] });
    expect(await r.host.call("openProject", outside)).toEqual({ confirm: outside });
    expect(r.host.state().project?.path).toBe(r.root);
    // Asking the service to create over a path of the caller's choosing is not a thing: the folder comes from the branch name alone.
    await expect(r.create("../../escape")).rejects.toThrow(/valid branch name/);
    await expect(r.wt("create", { branch: "x", path: stranger, top: stranger, dir: stranger })).resolves.toMatchObject({ path: path.join(r.folder, projectKey(r.root), "x") });

    // Once the user has said yes, it opens, and is filed under its project from then on.
    expect(await r.host.call("openProject", outside, true)).toEqual({ ok: true });
    await waitFor(() => r.host.state().project?.worktree?.parent === r.root, "the worktree to be filed under its project");
    expect(r.host.state().projects.map((p) => p.path)).toEqual([r.root]);
    expect(await r.host.call("openProject", made.path)).toEqual({ ok: true });
    expect(await r.host.call("openProject", outside)).toEqual({ ok: true });
  });

  it("starts from the branch that is asked for, or from what is in front", async () => {
    const r = await rig();
    g(r.root, "checkout", "-q", "-b", "develop");
    write(r.root, "dev.txt", "dev\n");
    g(r.root, "add", "-A");
    g(r.root, "commit", "-q", "-m", "On develop");

    const opts = await r.wt<CreateOptions>("options");
    expect(opts).toMatchObject({ repo: true, current: "develop", dirty: 0, envFiles: [], folder: path.join(r.folder, projectKey(r.root)) });
    expect(opts.branches).toEqual([{ name: "develop", remote: false }, { name: "main", remote: false }]);

    // From what is in front.
    const a = await r.create("from-develop");
    expect(has(a.path, "dev.txt")).toBe(true);
    expect(r.item("from-develop").base).toBe("develop");
    // From a named branch, while a worktree is in front.
    const b = await r.create("from-main", { base: "main" });
    expect(has(b.path, "dev.txt")).toBe(false);
    expect(r.item("from-main")).toMatchObject({ base: "main", current: true });
    expect(r.list().root).toBe(r.root);
    // From the worktree in front: its branch is the base.
    const c = await r.create("from-from-main");
    expect(r.item("from-from-main").base).toBe("from-main");
    expect(g(c.path, "rev-parse", "HEAD")).toBe(g(b.path, "rev-parse", "HEAD"));

    await expect(r.create("nope", { base: "no-such-branch" })).rejects.toThrow("There is no branch called no-such-branch");
    await expect(r.create("nope", { base: "--orphan" })).rejects.toThrow(/valid branch name/);
    expect(branches(r.root)).toEqual(["develop", "from-develop", "from-from-main", "from-main", "main"]);
  });

  it("leaves uncommitted work on the base where it is", async () => {
    const r = await rig();
    write(r.root, "a.txt", "one\ntwo\nthree\nuncommitted\n");
    write(r.root, "scratch.txt", "new\n");
    expect((await r.wt<CreateOptions>("options")).dirty).toBe(2);
    const made = await r.create("clean-start");
    expect(read(made.path, "a.txt")).toBe("one\ntwo\nthree\n");
    expect(has(made.path, "scratch.txt")).toBe(false);
    expect(read(r.root, "a.txt")).toBe("one\ntwo\nthree\nuncommitted\n");
    expect(r.list().items.map((i) => [i.branch, i.changes])).toEqual([["main", 2], ["clean-start", 0]]);
  });

  it("works from a detached HEAD, with no base branch to merge back into by default", async () => {
    const r = await rig();
    write(r.root, "b.txt", "b\n");
    g(r.root, "add", "-A");
    g(r.root, "commit", "-q", "-m", "Second");
    g(r.root, "checkout", "-q", "--detach", "HEAD~1");
    expect(await r.wt<CreateOptions>("options")).toMatchObject({ current: null, head: g(r.root, "rev-parse", "--short=7", "HEAD").trim() });
    const made = await r.create("from-a-commit");
    expect(has(made.path, "b.txt")).toBe(false);
    expect(r.item("from-a-commit").base).toBeUndefined();
    expect(r.list().items[0]).toMatchObject({ main: true, branch: null });
    // Merging still works: it goes into a branch that exists.
    expect((await r.wt<MergePreview>("mergePreview", made.path)).into).toBe("main");
  });

  it("uses an existing branch only when told to, and never one that is open elsewhere", async () => {
    const r = await rig();
    g(r.root, "branch", "old-idea");
    expect(await r.wt<NameCheck>("check", "old-idea")).toEqual({ ok: true, exists: true, folder: path.join(r.folder, projectKey(r.root), "old-idea") });
    expect(await r.wt<NameCheck>("check", "brand-new")).toEqual({ ok: true, folder: path.join(r.folder, projectKey(r.root), "brand-new") });
    expect(await r.wt<NameCheck>("check", "main")).toEqual({ ok: false, exists: true, problem: "main is the branch the project itself is on" });
    expect(await r.wt<NameCheck>("check", "a b")).toMatchObject({ ok: false, problem: expect.stringMatching(/valid branch name/) });

    await expect(r.create("old-idea")).rejects.toThrow("A branch called old-idea already exists");
    expect(listed(r.root)).toHaveLength(1);
    const made = await r.create("old-idea", { useExisting: true });
    expect(g(made.path, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("old-idea");
    expect(await r.wt<NameCheck>("check", "old-idea")).toEqual({ ok: false, exists: true, problem: "old-idea is already open in another worktree" });
    await expect(r.create("old-idea", { useExisting: true })).rejects.toThrow("old-idea is already open in another worktree");
    await expect(r.create("main", { useExisting: true })).rejects.toThrow("main is already open in another worktree");
    expect(listed(r.root)).toHaveLength(2);
  });

  it("suggests a free name from the message", async () => {
    const r = await rig();
    expect(await r.wt("suggest", "Fix the login button")).toBe("fix-login-button");
    await r.create("fix-login-button");
    expect(await r.wt("suggest", "Fix the login button")).toBe("fix-login-button-2");
    g(r.root, "branch", "fix-login-button-2");
    expect(await r.wt("suggest", "Fix the login button")).toBe("fix-login-button-3");
    expect(await r.wt("suggest", "")).toBe("work");
    expect(await r.wt("suggest", 42)).toBe("work");
  });

  // A dozen worktrees made and removed, and every look in between asks git about each of them.
  it("takes long names and unusual characters, each to a folder of its own", { timeout: MANY_PROCESSES }, async () => {
    const r = await rig();
    const names = ["feature/dark-mode", "fonctionnalité/été", "日本語", "user/bug#42-(urgent)!", "x".repeat(100), `${"x".repeat(100)}y`, "a'b$c`d;e&f"];
    // Git keeps a branch as a file named after it, so what Windows cannot name a file, it cannot have as a branch:
    // there those are refused in words before git is asked; everywhere else they are branches like any other.
    const notOnWindows = ["x".repeat(180), `${"x".repeat(180)}y`, "a'b\"c$d`e;f&g|h", "notes/aux", "trailing./dot"];
    if (process.platform === "win32") {
      for (const name of notOnWindows) {
        await expect(r.create(name), name).rejects.toThrow(/^Windows cannot keep a branch under that name/);
        expect(await r.wt<NameCheck>("check", name), name).toMatchObject({ ok: false, problem: expect.stringMatching(/^Windows cannot keep a branch under that name/) });
      }
    } else names.push(...notOnWindows);
    // Two names that differ only in capitals are two branches only where the disk tells capitals apart.
    const twin = "Feature/Dark-Mode";
    if (foldsNames(r.root)) {
      await r.create("feature/dark-mode");
      await r.host.open(r.root);
      const words = "There is a branch called feature/dark-mode already, and on this computer capitals do not tell branch names apart. Use that name, or pick another.";
      expect(await r.wt<NameCheck>("check", twin)).toEqual({ ok: false, exists: true, problem: words });
      await expect(r.create(twin)).rejects.toThrow(words);
      await expect(r.create(twin, { useExisting: true })).rejects.toThrow(words);
      // A folder of branches goes by the spelling it already has on the disk.
      expect(await r.wt<NameCheck>("check", "Feature/other")).toEqual({ ok: false, problem: "On this computer capitals do not tell branch names apart, and feature/dark-mode exists already. Write this one as feature/other." });
      expect(branches(r.root)).toEqual(["feature/dark-mode", "main"]);
      expect(await r.wt("remove", r.item("feature/dark-mode").path, { keepBranch: false })).toEqual({ ok: true });
    } else names.splice(1, 0, twin);
    const folders = new Set<string>();
    for (const name of names) {
      const made = await r.create(name);
      expect(g(made.path, "rev-parse", "--abbrev-ref", "HEAD").trim(), name).toBe(name);
      expect(path.dirname(made.path)).toBe(path.join(r.folder, projectKey(r.root)));
      expect(path.basename(made.path)).toMatch(/^[A-Za-z0-9._-]{1,60}$/);
      folders.add(made.path.toLowerCase());
    }
    expect(folders.size).toBe(names.length);
    expect(r.list().items.map((i) => i.branch)).toEqual(["main", ...names]);
    // Each can be finished like any other.
    for (const name of names) expect(await r.wt("remove", r.item(name).path, { keepBranch: false })).toEqual({ ok: true });
    expect(branches(r.root)).toEqual(["main"]);
    expect(fs.existsSync(path.join(r.folder, projectKey(r.root)))).toBe(false);
  });

  it("where capitals do not tell names apart, a name that differs only in capitals is the same branch", async () => {
    const r = await rig();
    // Git notes this about the disk when it makes a repository. Set by hand here, so the rule is checked on every system.
    g(r.root, "config", "core.ignorecase", "true");
    g(r.root, "branch", "Fix-Login");
    g(r.root, "branch", "Team/one");
    const same = "There is a branch called Fix-Login already, and on this computer capitals do not tell branch names apart. Use that name, or pick another.";
    expect(await r.wt<NameCheck>("check", "fix-login")).toEqual({ ok: false, exists: true, problem: same });
    await expect(r.create("fix-login")).rejects.toThrow(same);
    await expect(r.create("FIX-LOGIN", { useExisting: true })).rejects.toThrow(same);
    // A suggestion never lands on a name that is taken under other capitals.
    expect(await r.wt("suggest", "Fix login")).toBe("fix-login-2");
    // A folder of branches keeps the spelling it has.
    expect(await r.wt<NameCheck>("check", "team/two")).toEqual({ ok: false, problem: "On this computer capitals do not tell branch names apart, and Team/one exists already. Write this one as Team/two." });
    await expect(r.create("team/two")).rejects.toThrow(/Write this one as Team\/two\.$/);
    expect(branches(r.root)).toEqual(["Fix-Login", "Team/one", "main"]);
    expect(listed(r.root)).toHaveLength(1);

    // Written the way they are, the names work like any other.
    expect(await r.wt<NameCheck>("check", "Fix-Login")).toMatchObject({ ok: true, exists: true });
    expect(await r.wt<NameCheck>("check", "Team/two")).toMatchObject({ ok: true });
    const made = await r.create("Team/two");
    expect(g(made.path, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("Team/two");
    const old = await r.create("Fix-Login", { useExisting: true });
    expect(g(old.path, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("Fix-Login");
  });

  it("refuses names git would misread, and leaves nothing behind", async () => {
    const r = await rig();
    for (const name of ["", " ", "-b", "--force", "a b", "a..b", "a~", "HEAD", "refs/heads/x", "x.lock", "a\nb", "a\0b", "@{-1}", ".x", null, 7, {}, ["x"]]) {
      await expect(r.create(name as string), JSON.stringify(name)).rejects.toThrow(/branch name/i);
    }
    await expect(r.wt("create")).rejects.toThrow("Nothing to create");
    await expect(r.wt("create", "fix")).rejects.toThrow("Nothing to create");
    expect(branches(r.root)).toEqual(["main"]);
    expect(listed(r.root)).toHaveLength(1);
    expect(fs.readdirSync(r.folder)).toEqual([]);
  });

  it("will not put worktrees inside the repository", async () => {
    const root = repo();
    const r = await rig({ root, host: { settings: { worktreesFolder: path.join(root, "trees") } } });
    await expect(r.create("inside")).rejects.toThrow(/inside this repository/);
    expect(await r.wt<NameCheck>("check", "inside").catch((e: Error) => e.message)).toMatch(/inside this repository/);
    expect(branches(root)).toEqual(["main"]);
  });

  it("lives in the app's own data folder unless a folder is set, and follows the setting", async () => {
    const r = await rig({ host: { settings: { worktreesFolder: "" } } });
    const a = await r.create("in-data");
    expect(a.path).toBe(path.join(r.host.dataDir, "worktrees", projectKey(r.root), "in-data"));
    const elsewhere = tmp("codecork-wt-elsewhere-");
    await r.host.call("settings", { worktreesFolder: elsewhere });
    const b = await r.create("elsewhere");
    expect(b.path).toBe(path.join(elsewhere, projectKey(r.root), "elsewhere"));
    // The one made earlier stays where it is and still belongs.
    expect(r.list().items.map((i) => i.path)).toEqual([r.root, a.path, b.path]);
  });
});

describe("settings files", () => {
  it("are listed, and copied only when named", async () => {
    const r = await rig({ files: { ".env.example": "KEY=\n", "apps/web/package.json": "{}\n" } });
    write(r.root, ".env", "KEY=secret\n");
    write(r.root, ".env.local", "LOCAL=1\n");
    write(r.root, "apps/web/.env", "WEB=1\n");
    write(r.root, "secrets.txt", "not an env file\n");
    const opts = await r.wt<CreateOptions>("options");
    // The tracked example is in the worktree anyway.
    expect(opts.envFiles).toEqual([".env", ".env.local", "apps/web/.env"]);

    const none = await r.create("no-copy");
    expect([".env", ".env.local", "apps/web/.env", "secrets.txt"].filter((f) => has(none.path, f))).toEqual([]);
    expect(has(none.path, ".env.example")).toBe(true);

    await r.host.open(r.root);
    const some = await r.create("some-copy", { copy: [".env", "apps/web/.env", "secrets.txt", "../outside", "/etc/passwd", ".env.example", 7] });
    expect(some.warnings).toEqual([]);
    expect(read(some.path, ".env")).toBe("KEY=secret\n");
    expect(read(some.path, "apps/web/.env")).toBe("WEB=1\n");
    expect([".env.local", "secrets.txt"].filter((f) => has(some.path, f))).toEqual([]);
    // Ignored there as here, so nothing shows up as a change.
    expect(r.item("some-copy").changes).toBe(0);
  });

  it("never replace a file the branch brought with it", async () => {
    const r = await rig();
    g(r.root, "checkout", "-q", "-b", "has-env");
    fs.writeFileSync(path.join(r.root, ".gitignore"), "node_modules\n");
    write(r.root, ".env", "FROM_BRANCH=1\n");
    g(r.root, "add", "-A");
    g(r.root, "commit", "-q", "-m", "Track .env");
    g(r.root, "checkout", "-q", "main");
    write(r.root, ".env", "LOCAL_SECRET=1\n");
    const made = await r.create("on-has-env", { base: "has-env", copy: [".env"] });
    expect(read(made.path, ".env")).toBe("FROM_BRANCH=1\n");
    expect(made.warnings).toEqual([expect.stringMatching(/^\.env was not copied/)]);
  });
});

describe("the workspace follows the chat", () => {
  it("files, git and the preview belong to whichever worktree is in front, each with its own dev server", async () => {
    const r = await rig({ files: { "package.json": JSON.stringify({ scripts: { dev: "next dev" }, dependencies: { next: "15" } }) } });
    await waitFor(() => r.host.state().preview.state === "ready", "the project's preview");
    const mainOrigin = r.host.state().preview.origin;
    const mainPort = fs.readFileSync(path.join(r.root, ".npm-log"), "utf8");

    const a = await r.create("alpha");
    // No node_modules came with the worktree: the install runs there the first time its dev server is needed.
    await waitFor(() => r.host.state().preview.state === "ready", "alpha's preview");
    expect(has(a.path, "node_modules/next")).toBe(true);
    expect(read(a.path, ".npm-log")).toMatch(/^install /);
    const alphaOrigin = r.host.state().preview.origin;
    expect(alphaOrigin).not.toBe(mainOrigin);
    expect(read(a.path, ".npm-log").split("\n")[1]).not.toBe(mainPort.split("\n").filter((l) => l.startsWith("run dev"))[0]);

    write(a.path, "only-in-alpha.txt", "alpha\n");
    expect(await r.host.files<string[]>("all")).toContain("only-in-alpha.txt");
    expect((await r.git<{ branch: string; files: { path: string }[] }>("refresh")).branch).toBe("alpha");
    expect((await r.git<{ files: { path: string }[] }>("status")).files.map((f) => f.path)).toEqual(["only-in-alpha.txt"]);

    const b = await r.create("beta");
    await waitFor(() => r.host.state().preview.state === "ready", "beta's preview");
    expect(await r.host.files<string[]>("all")).not.toContain("only-in-alpha.txt");
    expect((await r.git<{ branch: string; files: unknown[] }>("refresh")).branch).toBe("beta");
    expect(new Set([mainOrigin, alphaOrigin, r.host.state().preview.origin]).size).toBe(3);

    // Going back to one that was just in front finds its dev server still up: nothing was stopped.
    expect(r.host.app.sessionAt(a.path)?.dev?.state).toBe("ready");
    expect(r.host.app.sessionAt(r.root)?.dev?.state).toBe("ready");
    await r.host.open(a.path);
    expect(r.host.state().preview).toMatchObject({ state: "ready", origin: alphaOrigin });
    expect(r.host.app.sessionAt(b.path)?.dev?.state).toBe("ready");
    expect((await fetch(alphaOrigin)).ok).toBe(true);
  });

  it("keeps only the most recent few idle worktrees warm, and none once the project is left", async () => {
    const r = await rig();
    const dirs: string[] = [];
    for (const name of ["w1", "w2", "w3", "w4"]) dirs.push((await r.create(name)).path);
    // w4 is in front; w3 and w2 were in front most recently.
    await waitFor(() => !r.host.app.sessionAt(dirs[0]!) && !r.host.app.sessionAt(r.root), "the older sessions to close");
    expect(dirs.map((d) => !!r.host.app.sessionAt(d))).toEqual([false, true, true, true]);
    const other = repo();
    await r.host.open(other);
    await waitFor(() => dirs.every((d) => !r.host.app.sessionAt(d)), "the worktree sessions to close");
    expect(r.host.state().worktrees?.items.map((i) => i.path)).toEqual([other]);
  });

  it("a worktree shares the commands its project always allows", async () => {
    const r = await rig();
    const made = await r.create("rules", { message: script([{ bash: "npm test", id: "b1" }, { say: "{log}" }]) });
    const ask = await r.host.ask(made.chat!);
    await r.host.call("answer", made.chat!, ask.id, true, true);
    await r.host.idle(made.chat!);
    expect(r.host.state().rules).toEqual(["npm test"]);
    await r.host.open(r.root);
    expect(r.host.state().rules).toEqual(["npm test"]);
    // And the other way round: nothing is asked in a second worktree.
    const second = await r.create("rules-2", { message: script([{ bash: "npm test", id: "b2" }, { say: "{log}" }]) });
    await r.host.idle(second.chat!);
    expect(r.host.last(second.chat!)?.blocks.some((b) => b.type === "ask")).toBe(false);
    await r.host.call("removeRule", "npm test");
    await r.host.open(r.root);
    expect(r.host.state().rules).toEqual([]);
  });
});

describe("several chats at once", () => {
  it("each agent works in its own folder, and the sidebar says how each is doing", async () => {
    const r = await rig();
    const edit = (text: string): unknown => ({ tool: "edit", args: { path: "a.txt", old_text: "two", new_text: text } });
    // One that never finishes, one held at a question in the background, one held at a question in front.
    const a = await r.create("alpha", { message: script([{ say: "starting" }, edit("ALPHA"), { hang: true }]) });
    const b = await r.create("beta", { message: script([edit("BETA"), gate, { say: "finished" }]) });
    const c = await r.create("gamma", { message: script([{ bash: "npm test", id: "g1" }, { say: "{log}" }]) });
    await r.host.ask(c.chat!);
    await waitFor(() => lastAgent(chatAt(r, b.path, b.chat!))?.blocks.some((x) => x.type === "ask" && x.state === "pending"), "beta to reach its question");
    await waitFor(() => read(a.path, "a.txt").includes("ALPHA"), "alpha's edit");

    // All three at once, none stopped by the others starting.
    const states = (): (string | undefined)[] => r.list().items.map((i) => i.state);
    expect(states()).toEqual([undefined, "running", "waiting", "waiting"]);
    expect(r.host.state().projects).toEqual([{ name: path.basename(r.root), path: r.root, current: true, running: true }]);
    expect(r.list().items.map((i) => i.chats.map((x) => [x.running, x.waiting]))).toEqual([[], [[true, undefined]], [[true, true]], [[true, true]]]);

    // Beta is answered and finishes while something else is in front.
    await release(r, b.path, b.chat!);
    await idleAt(r, b.path, b.chat!);
    await waitFor(() => r.item("beta").state === "done", "beta to be marked as finished");
    expect(states()).toEqual([undefined, "running", "done", "waiting"]);
    expect(read(a.path, "a.txt")).toBe("one\nALPHA\nthree\n");
    expect(read(b.path, "a.txt")).toBe("one\nBETA\nthree\n");
    expect(read(c.path, "a.txt")).toBe("one\ntwo\nthree\n");
    expect(read(r.root, "a.txt")).toBe("one\ntwo\nthree\n");
    // Each message went to a process in its own folder, and to no other (found by `procOf`, not by process
    // number alone: Windows hands a finished process's number to the next one, so an earlier test's had it too).
    expect(log.users().filter((u) => u.text?.includes("ALPHA") || u.text?.includes("BETA"))).toHaveLength(2);
    expect([log.procOf("ALPHA")?.cwd, log.procOf("BETA")?.cwd]).toEqual([a.path, b.path]);

    await waitFor(() => r.item("alpha").changes === 1 && r.item("beta").changes === 1, "the change counts");
    expect(r.list().items.map((i) => i.changes)).toEqual([0, 1, 1, 0]);

    // Looking at one clears its "done"; the others go on as they were.
    await r.host.open(b.path);
    expect(states()).toEqual([undefined, "running", undefined, "waiting"]);
    expect(r.host.app.sessionAt(c.path)?.tasks.chatBusy(c.chat!)).toBe(true);
    await r.host.open(c.path);
    const ask = await r.host.ask(c.chat!);
    await r.host.call("answer", c.chat!, ask.id, true);
    await r.host.idle(c.chat!);
    expect(states()).toEqual([undefined, "running", undefined, undefined]);
  });

  it("two chats can share one worktree", async () => {
    const r = await rig();
    const made = await r.create("shared", { message: script([{ tool: "create_file", args: { path: "first.txt", text: "1\n" } }, { sleep: 200 }, { say: "one" }]) });
    const second = (await r.host.call("newChat"))!;
    const sent = await r.host.send([{ tool: "create_file", args: { path: "second.txt", text: "2\n" } }, { say: "two" }], { chat: second.id });
    expect(sent).toBe(second.id);
    await r.host.idle(made.chat!);
    await r.host.idle(second.id);
    expect([has(made.path, "first.txt"), has(made.path, "second.txt"), has(r.root, "first.txt")]).toEqual([true, true, false]);
    await r.wt("refresh");
    expect(r.item("shared")).toMatchObject({ changes: 2, chats: expect.arrayContaining([expect.objectContaining({ id: second.id }), expect.objectContaining({ id: made.chat })]) });
    expect(r.item("shared").chats).toHaveLength(2);
    for (const needle of ["first.txt", "second.txt"]) expect(log.procOf(needle)?.cwd).toBe(made.path);
  });

  it("deleting a chat leaves its worktree and the changes in it alone", async () => {
    const r = await rig();
    const made = await r.create("keeps", { message: script([{ tool: "edit", args: { path: "a.txt", old_text: "two", new_text: "kept" } }, { say: "ok" }]) });
    await r.host.idle(made.chat!);
    await r.host.call("deleteChat", made.chat!);
    await r.wt("refresh");
    expect(r.item("keeps")).toMatchObject({ changes: 1, chats: [], current: true });
    expect(read(made.path, "a.txt")).toBe("one\nkept\nthree\n");
    // It is still there to go back to, and to finish.
    await r.host.open(r.root);
    expect(r.item("keeps")).toMatchObject({ changes: 1, known: true });
    expect(await r.wt("remove", made.path, { keepBranch: false })).toEqual({ blocked: expect.objectContaining({ uncommitted: 1, files: ["a.txt"] }) });
  });
});

describe("after a restart", () => {
  it("every worktree is back under its project, and nothing starts by itself", async () => {
    const r = await rig({ files: { "package.json": JSON.stringify({ scripts: { dev: "next dev" }, dependencies: { next: "15" } }) } });
    const made: { path: string; chat?: string }[] = [];
    for (const name of ["one", "two", "three"]) {
      const m = await r.create(name, { message: script([{ say: `hello from ${name}` }]) });
      await r.host.idle(m.chat!);
      made.push(m);
    }
    await r.host.open(r.root);
    const dataDir = r.host.dataDir;
    await r.host.stop();
    log.clear();

    const again = await rig({ root: r.root, open: false, host: { dataDir, keepSettings: true } });
    await again.host.app.restore();
    expect(again.host.state().project?.path).toBe(r.root);
    await again.wt("refresh");
    expect(again.list().items.map((i) => [i.branch, i.known, i.chats.map((c) => c.id), i.state])).toEqual([
      ["main", true, [], undefined],
      ["one", true, [made[0]!.chat], undefined],
      ["two", true, [made[1]!.chat], undefined],
      ["three", true, [made[2]!.chat], undefined],
    ]);
    // Only the folder that was in front has a session: no agent, dev server or install was started for the others.
    expect(made.map((m) => !!again.host.app.sessionAt(m.path))).toEqual([false, false, false]);
    expect(made.map((m) => has(m.path, ".npm-log"))).toEqual([true, true, true]);
    const before = made.map((m) => read(m.path, ".npm-log"));
    await sleep(300);
    expect(made.map((m) => read(m.path, ".npm-log"))).toEqual(before);
    expect(log.users()).toEqual([]);
    expect(log.starts().every((s) => s.cwd === r.root)).toBe(true);

    // A worktree that was in front when the app closed comes back in front, without a question.
    await again.host.open(made[1]!.path);
    const dir = again.host.dataDir;
    await again.host.stop();
    const third = await rig({ root: r.root, open: false, host: { dataDir: dir, keepSettings: true, confirmNewFolders: true } });
    await third.host.app.restore();
    expect(third.host.state().project).toMatchObject({ path: made[1]!.path, worktree: { parent: r.root, branch: "two" } });
    // Its chat carries on in the folder it started in.
    const chat = await third.host.send([{ say: "resumed={resumed}" }], { chat: made[1]!.chat });
    await third.host.idle(chat);
    expect(log.procOf("resumed=")?.cwd).toBe(made[1]!.path);
  });
});

describe("merging", () => {
  it("shows what would merge, then fast-forwards the base branch where it is checked out", async () => {
    const r = await rig();
    const made = await r.create("feature");
    commitIn(made.path, "feature.txt", "f\n", "Add the feature");
    commitIn(made.path, "a.txt", "one\ntwo\nthree\nfour\n", "Count to four");
    write(made.path, "wip.txt", "not committed\n");

    const p = await r.wt<MergePreview>("mergePreview", made.path);
    expect(p).toMatchObject({ branch: "feature", into: "main", targets: ["main"], count: 2, behind: 0, uncommitted: 1, conflicts: [], target: r.root, targetDirty: 0 });
    expect(p.commits.map((c) => c.subject)).toEqual(["Count to four", "Add the feature"]);
    expect(p.files).toEqual([{ path: "a.txt", added: 1, removed: 0 }, { path: "feature.txt", added: 1, removed: 0 }]);
    expect(r.item("feature").ahead).toBe(2);

    const result = await r.wt<MergeResult>("merge", made.path);
    expect(result).toEqual({ merged: true, into: "main", branch: "feature", commits: 2, fastForward: true });
    expect(read(r.root, "feature.txt")).toBe("f\n");
    expect(g(r.root, "rev-parse", "main")).toBe(g(r.root, "rev-parse", "feature"));
    expect(g(r.root, "status", "--porcelain").trim()).toBe("");
    // What was not committed is still in the worktree, and was not part of the merge.
    expect(has(made.path, "wip.txt")).toBe(true);
    expect(has(r.root, "wip.txt")).toBe(false);
    expect(r.item("feature")).toMatchObject({ ahead: 0, changes: 1 });
    await expect(r.wt("merge", made.path)).rejects.toThrow("Nothing to merge: main already has everything on feature");
  });

  it("commits what is uncommitted first when asked to, and can remove the worktree afterwards", async () => {
    const r = await rig();
    const made = await r.create("quick", { message: script([{ tool: "edit", args: { path: "a.txt", old_text: "two", new_text: "2" } }, { say: "ok" }]) });
    await r.host.idle(made.chat!);
    write(made.path, "new.txt", "n\n");
    await expect(r.wt("merge", made.path)).rejects.toThrow(/Nothing to merge/);
    await expect(r.wt("merge", made.path, { commit: "  " })).rejects.toThrow("Write a commit message first");
    const result = await r.wt<MergeResult>("merge", made.path, { commit: "Use a digit\n\nAnd add a file.", remove: true });
    expect(result).toEqual({ merged: true, into: "main", branch: "quick", commits: 1, fastForward: true, removed: true });
    expect(g(r.root, "log", "-1", "--format=%B").trim()).toBe("Use a digit\n\nAnd add a file.");
    expect(read(r.root, "a.txt")).toBe("one\n2\nthree\n");
    expect(read(r.root, "new.txt")).toBe("n\n");
    expect(fs.existsSync(made.path)).toBe(false);
    expect(branches(r.root)).toEqual(["main"]);
    expect(r.host.state().project?.path).toBe(r.root);
    expect(r.list().items.map((i) => i.branch)).toEqual(["main"]);
    // Its chats went with it.
    expect(r.host.app.store.chatsFor(made.path).list()).toEqual([]);
  });

  it("makes a merge commit when the base has moved on, with the base's own uncommitted work left alone", async () => {
    const r = await rig();
    const made = await r.create("side");
    commitIn(made.path, "side.txt", "s\n", "Side work");
    commitIn(r.root, "main.txt", "m\n", "Main moved");
    write(r.root, "untouched.txt", "the user's own, not committed\n");
    const p = await r.wt<MergePreview>("mergePreview", made.path);
    expect(p).toMatchObject({ count: 1, behind: 1, conflicts: [], targetDirty: 1 });
    expect(await r.wt<MergeResult>("merge", made.path)).toMatchObject({ merged: true, fastForward: false });
    expect(g(r.root, "log", "-1", "--format=%s").trim()).toBe("Merge branch 'side' into main");
    expect(g(r.root, "log", "-1", "--format=%P").trim().split(" ")).toHaveLength(2);
    expect([has(r.root, "side.txt"), has(r.root, "main.txt"), read(r.root, "untouched.txt")]).toEqual([true, true, "the user's own, not committed\n"]);
  });

  it("refuses, in words, when the base's uncommitted work is in the way, and leaves it exactly as it was", async () => {
    const r = await rig();
    const made = await r.create("touches-a");
    commitIn(made.path, "a.txt", "one\ntwo\nthree\nfrom the branch\n", "Branch edits a.txt");
    write(r.root, "a.txt", "ONE (uncommitted on main)\ntwo\nthree\n");
    await expect(r.wt("merge", made.path)).rejects.toThrow(/Your uncommitted changes are in the way: a\.txt\. Commit or stash them first\./);
    expect(read(r.root, "a.txt")).toBe("ONE (uncommitted on main)\ntwo\nthree\n");
    expect(g(r.root, "log", "--oneline").trim().split("\n")).toHaveLength(1);
    expect(has(r.root, ".git/MERGE_HEAD")).toBe(false);
  });

  it("reports conflicts before touching anything, and hands them to the worktree's agent on request", async () => {
    const r = await rig();
    const made = await r.create("clash", { message: script([{ say: "hi" }]) });
    await r.host.idle(made.chat!);
    commitIn(made.path, "a.txt", "one\nBRANCH\nthree\n", "Branch version");
    commitIn(made.path, "b.txt", "branch\n", "Branch adds b");
    commitIn(r.root, "a.txt", "one\nMAIN\nthree\n", "Main version");
    commitIn(r.root, "b.txt", "main\n", "Main adds b");
    const mainHead = g(r.root, "rev-parse", "HEAD");

    expect((await r.wt<MergePreview>("mergePreview", made.path)).conflicts).toEqual(["a.txt", "b.txt"]);
    expect(await r.wt<MergeResult>("merge", made.path)).toEqual({ merged: false, conflicts: ["a.txt", "b.txt"] });
    // Nothing moved, in either folder.
    expect(g(r.root, "rev-parse", "HEAD")).toBe(mainHead);
    expect(g(r.root, "status", "--porcelain").trim()).toBe("");
    expect(g(made.path, "status", "--porcelain").trim()).toBe("");

    // The conflicts are put in the worktree, where the work was done, and its chat is asked to fix them.
    await r.host.open(r.root);
    const handed = await r.wt<{ conflicts: string[]; chat?: string }>(
      "resolve",
      made.path,
      // The fake agent only does what a script says, so the request carries nothing to run: the test fixes the files.
      { agent: true },
    );
    expect(handed).toEqual({ conflicts: ["a.txt", "b.txt"], chat: made.chat });
    expect(r.host.state().project?.path).toBe(made.path);
    await r.host.idle(made.chat!);
    const asked = log.users().find((u) => u.text?.includes("git stopped on conflicts"))!;
    expect(asked.text).toContain("I started merging `main` into this branch (`clash`)");
    expect(asked.text).toContain("- a.txt\n- b.txt");
    expect(log.procOf("git stopped on conflicts")?.cwd).toBe(made.path);
    expect(read(made.path, "a.txt")).toContain("<<<<<<<");
    expect(g(r.root, "rev-parse", "HEAD")).toBe(mainHead);
    expect((await r.git<{ merging: boolean; files: { path: string; status: string }[] }>("refresh"))).toMatchObject({ merging: true });
    // While that merge is open, merging back is refused rather than half-done.
    await expect(r.wt("merge", made.path)).rejects.toThrow("This worktree is in the middle of a merge");

    // What the agent would do: fix the files, stage them, commit the merge.
    write(made.path, "a.txt", "one\nBRANCH and MAIN\nthree\n");
    write(made.path, "b.txt", "both\n");
    g(made.path, "add", "-A");
    g(made.path, "commit", "-q", "--no-edit");
    expect(await r.wt<MergePreview>("mergePreview", made.path)).toMatchObject({ conflicts: [], behind: 0 });
    expect(await r.wt<MergeResult>("merge", made.path)).toMatchObject({ merged: true, fastForward: true });
    expect(read(r.root, "a.txt")).toBe("one\nBRANCH and MAIN\nthree\n");
  });

  it("starts the merge in the worktree without the agent when asked to resolve by hand", async () => {
    const r = await rig();
    const made = await r.create("by-hand");
    commitIn(made.path, "a.txt", "one\nBRANCH\nthree\n", "Branch version");
    commitIn(r.root, "a.txt", "one\nMAIN\nthree\n", "Main version");
    write(made.path, "wip.txt", "x\n");
    await expect(r.wt("resolve", made.path)).rejects.toThrow("This worktree has uncommitted changes. Commit them first");
    fs.rmSync(path.join(made.path, "wip.txt"));
    const before = log.users().length;
    expect(await r.wt("resolve", made.path)).toEqual({ conflicts: ["a.txt"] });
    expect(r.host.state().project?.path).toBe(made.path);
    // Nobody was asked: no chat was made and nothing was sent to an agent.
    expect(r.host.state().chats).toEqual([]);
    expect(log.users().length).toBe(before);
    // The changes view's own "abort" puts the worktree back.
    await r.git("abort");
    expect(g(made.path, "status", "--porcelain").trim()).toBe("");
  });

  it("merges into a branch that is not checked out anywhere by moving the branch alone", async () => {
    const r = await rig();
    g(r.root, "branch", "release");
    const ff = await r.create("for-release", { base: "release" });
    commitIn(ff.path, "r.txt", "r\n", "Release work");
    expect(await r.wt<MergePreview>("mergePreview", ff.path)).toMatchObject({ into: "release", target: null, targets: expect.arrayContaining(["release", "main"]) });
    expect(await r.wt<MergeResult>("merge", ff.path)).toMatchObject({ merged: true, into: "release", fastForward: true });
    expect(g(r.root, "rev-parse", "release")).toBe(g(r.root, "rev-parse", "for-release"));

    // Not a fast-forward: a real merge commit, made without any working folder.
    commitIn(ff.path, "r2.txt", "r2\n", "More release work");
    commitIn(r.root, "m.txt", "m\n", "Main work");
    const before = g(r.root, "rev-parse", "main").trim();
    expect(await r.wt<MergeResult>("merge", ff.path, { into: "release" })).toMatchObject({ merged: true, fastForward: true });
    g(r.root, "checkout", "-q", "release");
    commitIn(r.root, "rel-only.txt", "x\n", "Release moved");
    g(r.root, "checkout", "-q", "main");
    commitIn(ff.path, "r3.txt", "r3\n", "Even more");
    expect(await r.wt<MergeResult>("merge", ff.path, { into: "release" })).toMatchObject({ merged: true, fastForward: false });
    expect(g(r.root, "log", "-1", "--format=%s|%an", "release").trim()).toBe("Merge branch 'for-release' into release|Test Person");
    expect(g(r.root, "ls-tree", "-r", "--name-only", "release").split("\n")).toEqual(expect.arrayContaining(["r3.txt", "rel-only.txt"]));
    expect(g(r.root, "rev-parse", "main").trim()).toBe(before);
    expect(g(r.root, "status", "--porcelain").trim()).toBe("");

    await expect(r.wt("mergePreview", ff.path, "for-release")).rejects.toThrow("A branch cannot be merged into itself");
    await expect(r.wt("mergePreview", ff.path, "nope")).rejects.toThrow("There is no branch called nope");
    await expect(r.wt("mergePreview", ff.path, "--all")).rejects.toThrow(/valid branch name/);
    await expect(r.wt("mergePreview", r.root)).rejects.toThrow("That is the project's own folder, not a worktree");
  });

  it("waits for a chat that is working on either side", async () => {
    const r = await rig();
    const made = await r.create("busy", { message: script([{ say: "working" }, gate, { say: "done" }]) });
    commitIn(made.path, "x.txt", "x\n", "X");
    await expect(r.wt("merge", made.path)).rejects.toThrow("A chat is still working in this worktree");
    await release(r, made.path, made.chat!);
    await r.host.idle(made.chat!);
    await r.host.open(r.root);
    const main = await r.host.send([{ say: "main working" }, gate, { say: "done" }]);
    await expect(r.wt("merge", made.path)).rejects.toThrow("A chat is working on main right now");
    await release(r, r.root, main);
    await r.host.idle(main);
    expect(await r.wt<MergeResult>("merge", made.path)).toMatchObject({ merged: true });
  });
});

describe("creating a pull request", () => {
  it("pushes the worktree's branch and returns the page that opens one against its base", async () => {
    const r = await rig();
    const bare = tmp("codecork-wt-remote-");
    g(bare, "init", "-q", "--bare", "-b", "main");
    g(r.root, "remote", "add", "origin", bare);
    g(r.root, "push", "-q", "-u", "origin", "main");
    const made = await r.create("feature/pr#1");
    write(made.path, "pr.txt", "pr\n");
    g(made.path, "add", "-A");
    g(made.path, "commit", "-q", "-m", "For the pull request");

    // Not GitHub: the branch is pushed, and there is no page to offer.
    expect(await r.wt("pullRequest", made.path)).toEqual({ url: null, remote: "origin", branch: "feature/pr#1", base: "main" });
    expect(g(bare, "rev-parse", "refs/heads/feature/pr#1")).toBe(g(made.path, "rev-parse", "HEAD"));
    expect(g(made.path, "rev-parse", "--abbrev-ref", "@{upstream}").trim()).toBe("origin/feature/pr#1");

    // GitHub: the address is rewritten to the bare repository so the push stays on this machine.
    g(r.root, "remote", "set-url", "origin", "https://github.com/acme/widgets.git");
    g(r.root, "config", `url.${bare}.insteadOf`, "https://github.com/acme/widgets.git");
    write(made.path, "pr.txt", "pr 2\n");
    g(made.path, "commit", "-q", "-am", "More");
    expect(await r.wt("pullRequest", made.path)).toEqual({ url: "https://github.com/acme/widgets/compare/main...feature/pr%231?expand=1", remote: "origin", branch: "feature/pr#1", base: "main" });
    expect(g(bare, "rev-parse", "refs/heads/feature/pr#1")).toBe(g(made.path, "rev-parse", "HEAD"));
    // Pushed work is not "only here" any more: discarding the worktree loses nothing.
    expect(await r.wt<RemovalCheck>("removal", made.path)).toMatchObject({ commits: 0, uncommitted: 0 });
  });

  it("says what is missing when there is nowhere to push", async () => {
    const r = await rig();
    const made = await r.create("no-remote");
    await expect(r.wt("pullRequest", made.path)).rejects.toThrow("This repository has no remote yet");
    g(r.root, "remote", "add", "origin", path.join(tmp(), "missing.git"));
    await expect(r.wt("pullRequest", made.path)).rejects.toThrow(/Could not reach the remote|does not appear to be a git repository|not a git repository/i);
    await expect(r.wt("pullRequest", "/somewhere/else")).rejects.toThrow("That worktree is not part of this project");
  });
});

describe("removing a worktree", () => {
  it("keeps the branch when asked to, and a worktree made for it later finds its chats again", async () => {
    const r = await rig();
    const made = await r.create("parked", { message: script([{ say: "parked chat" }]) });
    await r.host.idle(made.chat!);
    write(made.path, "c.txt", "c\n");
    g(made.path, "add", "-A");
    g(made.path, "commit", "-q", "-m", "Parked work");
    expect(await r.wt<RemovalCheck>("removal", made.path)).toEqual({ branch: "parked", uncommitted: 0, files: [], commits: 1, busy: false, chats: 1, missing: false });

    // It is in front: removing it goes back to the project first.
    expect(await r.wt("remove", made.path, { keepBranch: true })).toEqual({ ok: true });
    expect(r.host.state().project?.path).toBe(r.root);
    expect(fs.existsSync(made.path)).toBe(false);
    expect(branches(r.root)).toEqual(["main", "parked"]);
    expect(listed(r.root)).toHaveLength(1);
    expect(r.list().items.map((i) => i.branch)).toEqual(["main"]);
    expect(r.host.app.sessionAt(made.path)).toBeUndefined();

    const back = await r.create("parked", { useExisting: true });
    expect(back.path).toBe(made.path);
    expect(read(back.path, "c.txt")).toBe("c\n");
    expect(r.item("parked").chats.map((c) => c.id)).toEqual([made.chat]);
  });

  it("will not throw work away without being told to: uncommitted files, and commits that exist nowhere else", async () => {
    const r = await rig();
    const made = await r.create("precious");
    write(made.path, "c.txt", "c\n");
    g(made.path, "add", "-A");
    g(made.path, "commit", "-q", "-m", "Only here");
    write(made.path, "wip.txt", "w\n");
    write(made.path, "a.txt", "changed\n");
    const blocked = { blocked: { branch: "precious", uncommitted: 2, files: ["a.txt", "wip.txt"], commits: 1, busy: false, chats: 0, missing: false } };

    expect(await r.wt("remove", made.path, { keepBranch: false })).toEqual(blocked);
    // Keeping the branch saves the commit, but not the files.
    expect(await r.wt("remove", made.path, { keepBranch: true })).toEqual(blocked);
    for (const opts of [undefined, null, {}, { force: "yes" }, { force: 1 }, { keepBranch: false, force: "true" }]) expect(await r.wt("remove", made.path, opts), JSON.stringify(opts)).toEqual(blocked);
    expect(read(made.path, "wip.txt")).toBe("w\n");
    expect(branches(r.root)).toEqual(["main", "precious"]);

    // Committed, the files are safe with the branch; the commits still stop a discard.
    fs.rmSync(path.join(made.path, "wip.txt"));
    g(made.path, "checkout", "-q", "--", "a.txt");
    expect(await r.wt("remove", made.path, { keepBranch: false })).toEqual({ blocked: expect.objectContaining({ uncommitted: 0, commits: 1 }) });
    expect(fs.existsSync(made.path)).toBe(true);

    write(made.path, "wip.txt", "w\n");
    expect(await r.wt("remove", made.path, { keepBranch: false, force: true })).toEqual({ ok: true });
    expect(fs.existsSync(made.path)).toBe(false);
    expect(branches(r.root)).toEqual(["main"]);
  });

  it("discards freely when nothing would be lost", async () => {
    const r = await rig();
    const empty = await r.create("empty", { message: script([{ say: "nothing done" }]) });
    await r.host.idle(empty.chat!);
    // Ignored files (an install, a dev server's leftovers) are not work.
    write(empty.path, "node_modules/x/index.js", "x\n");
    write(empty.path, ".env.local", "X=1\n");
    expect(await r.wt("remove", empty.path, { keepBranch: false })).toEqual({ ok: true });
    expect(fs.existsSync(empty.path)).toBe(false);
    expect(branches(r.root)).toEqual(["main"]);
    expect(r.host.app.store.chatsFor(empty.path).list()).toEqual([]);
    expect(fs.existsSync(path.join(r.host.dataDir, "chats", `${projectKey(empty.path)}.json`))).toBe(false);

    // Merged work is on another branch, so the branch can go.
    const merged = await r.create("merged");
    write(merged.path, "m.txt", "m\n");
    g(merged.path, "add", "-A");
    g(merged.path, "commit", "-q", "-m", "Merged work");
    g(r.root, "merge", "-q", "merged");
    expect(await r.wt("remove", merged.path, { keepBranch: false })).toEqual({ ok: true });
    expect(branches(r.root)).toEqual(["main"]);
  });

  it("stops what is running there first, and refuses while a chat is working", async () => {
    const r = await rig({ files: { "package.json": JSON.stringify({ scripts: { dev: "next dev" }, dependencies: { next: "15" } }) } });
    const made = await r.create("running", { message: script([{ say: "busy" }, gate, { say: "done" }]) });
    await expect(r.wt("remove", made.path, { keepBranch: false, force: true })).rejects.toThrow("A chat is still working in this worktree. Stop it first.");
    await release(r, made.path, made.chat!);
    await r.host.idle(made.chat!);
    await waitFor(() => r.host.state().preview.state === "ready", "the worktree's preview");
    const pid = Number(read(made.path, ".dev-pid"));
    expect(await r.wt("remove", made.path, { keepBranch: false })).toEqual({ ok: true });
    expect(fs.existsSync(made.path)).toBe(false);
    await waitFor(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    }, "the worktree's dev server to stop");
  });

  it("has waited for the agents there to be gone, not merely told them to go", async () => {
    // Where a folder cannot be moved or deleted while a program works in it (Windows), removing, restoring and
    // dropping a worktree all depend on this: they end its session and then touch the folder.
    const r = await rig();
    const made = await r.create("leaving", { message: script([{ say: "leaving-marker" }, { hang: true }]) });
    await waitFor(() => log.procOf("leaving-marker"), "the chat's agent");
    await r.host.open(r.root);
    // The chat's own agent, in the middle of its turn, and the ones kept ready for the next message.
    const agents = log.starts().filter((s) => s.cwd === made.path).map((s) => s.pid);
    expect(agents.filter(alive).length).toBeGreaterThan(0);
    await r.host.app.endSession(made.path);
    expect(agents.filter(alive)).toEqual([]);

    // The same for a session the app closed by itself a moment ago, which it does without waiting.
    const again = await r.create("leaving-too");
    await waitFor(() => log.starts().some((s) => s.cwd === again.path), "its agents");
    await r.host.call("closeProject");
    expect(r.host.app.sessionAt(again.path)).toBeUndefined();
    const more = log.starts().filter((s) => s.cwd === again.path).map((s) => s.pid);
    await r.host.app.endSession(again.path);
    expect(more.filter(alive)).toEqual([]);
  });

  it("never removes the project itself, or a folder that is not one of its worktrees", async () => {
    const r = await rig();
    const other = repo();
    const made = await r.create("mine");
    for (const dir of [r.root, other, "/", "", path.dirname(made.path), `${made.path}/`, `${made.path}/..`, null, 7, {}, [made.path]]) {
      await expect(r.wt("remove", dir, { keepBranch: false, force: true }), JSON.stringify(dir)).rejects.toThrow(/not a worktree|not part of this project|No worktree given/);
    }
    expect(fs.existsSync(r.root) && fs.existsSync(other) && fs.existsSync(made.path)).toBe(true);
    expect(branches(r.root)).toEqual(["main", "mine"]);
  });
});

// Run twice: with a deleted folder really gone, and with only what was in it gone and the empty folder left
// behind, which is all Windows lets anyone do to a folder a program is working in (see `vanish`).
describe.each([
  ["", false],
  [", where deleting a folder in use leaves it behind empty", true],
  // Each of these makes several worktrees and starts agents in them: a slow machine (the Windows runner) takes
  // most of the default twenty seconds for one, and now and then more.
] as const)("worktrees made or lost outside the app%s", { timeout: 90_000 }, (_how, stays) => {
  beforeEach(() => {
    emptyStays = stays;
  });
  afterEach(() => {
    emptyStays = false;
  });

  it("lists the ones git knows, with their branch and changes", async () => {
    const r = await rig();
    const outside = outsideFolder("hand made");
    const detached = outsideFolder("detached");
    g(r.root, "worktree", "add", "-q", "-b", "by-hand", outside);
    g(r.root, "worktree", "add", "-q", "--detach", detached);
    write(outside, "x.txt", "x\n");
    await r.wt("refresh");
    expect(r.list().items.map((i) => [i.path, i.branch, i.known, i.changes, i.main])).toEqual([
      [r.root, "main", true, 0, true],
      [outside, "by-hand", false, 1, false],
      [detached, null, false, 0, false],
    ]);
    expect(r.list().items[2]!.head).toBe(g(r.root, "rev-parse", "--short=7", "HEAD").trim());
    // Nothing brings a folder the app did not make to the front without it having been opened by hand.
    await expect(r.wt("resolve", outside, { agent: true })).rejects.toThrow("Open this worktree first, then merge.");
    expect(r.host.state().project?.path).toBe(r.root);
    // Opened (after the usual question, which this host does not ask), it is filed under the project.
    await r.host.open(outside);
    await waitFor(() => r.host.state().project?.worktree?.parent === r.root, "the link");
    expect(r.host.state().project?.name).toBe(`${path.basename(r.root)} · by-hand`);
    expect(r.item("by-hand")).toMatchObject({ known: true, current: true });
    // It finishes like one of ours.
    expect(await r.wt("remove", outside, { keepBranch: true })).toEqual({ blocked: expect.objectContaining({ uncommitted: 1 }) });
  });

  it("a worktree whose folder was deleted is marked, and can be restored from its branch or dropped", async () => {
    const r = await rig();
    const a = await r.create("lost", { message: script([{ say: "chat in lost" }]) });
    await r.host.idle(a.chat!);
    write(a.path, "kept.txt", "k\n");
    g(a.path, "add", "-A");
    g(a.path, "commit", "-q", "-m", "Committed before the folder went");
    const b = await r.create("also-lost");
    const outside = outsideFolder("stale");
    g(r.root, "worktree", "add", "-q", "-b", "stale", outside);
    await r.host.open(r.root);

    for (const dir of [a.path, b.path, outside]) vanish(dir);
    await r.wt("refresh");
    expect(r.list().items.map((i) => [i.branch, i.missing])).toEqual([["main", undefined], ["lost", true], ["also-lost", true], ["stale", true]]);
    await expect(r.wt("mergePreview", a.path)).rejects.toThrow("The folder of this worktree is gone. Restore it first.");

    await r.wt("restore", a.path);
    expect(read(a.path, "kept.txt")).toBe("k\n");
    expect(r.item("lost").missing).toBeUndefined();
    expect(r.item("lost").chats).toEqual([expect.objectContaining({ id: a.chat })]);
    await expect(r.wt("restore", a.path)).rejects.toThrow("That folder is still there");
    await expect(r.wt("forget", a.path)).rejects.toThrow("That folder is still there. Remove the worktree instead.");

    // Dropping the others only tidies git's list and ours: the branches, and so the commits, stay.
    await r.wt("forget", b.path);
    await r.wt("forget", outside);
    expect(r.list().items.map((i) => i.branch)).toEqual(["main", "lost"]);
    expect(listed(r.root)).toHaveLength(2);
    expect(branches(r.root)).toEqual(["also-lost", "lost", "main", "stale"]);
    expect(g(r.root, "worktree", "prune", "--dry-run", "-v").trim()).toBe("");
  });

  it("goes back to the project when the worktree in front disappears", async () => {
    const r = await rig();
    const made = await r.create("vanishing");
    expect(r.host.state().project?.path).toBe(made.path);
    vanish(made.path);
    await r.wt("refresh");
    expect(r.host.state().project?.path).toBe(r.root);
    expect(r.host.pushes("worktrees", "gone")).toEqual([{ branch: "vanishing" }]);
    expect(r.item("vanishing").missing).toBe(true);
    await waitFor(() => !r.host.app.sessionAt(made.path), "the vanished worktree's session to close");
    // A new worktree for the same branch takes the same place.
    const again = await r.create("vanishing", { useExisting: true });
    expect(again.path).toBe(made.path);
    expect(r.list().items.map((i) => [i.branch, i.missing])).toEqual([["main", undefined], ["vanishing", undefined]]);
  });

  it("a folder with only leftovers in it (a dev server was still writing) counts as gone, and the leftovers are never deleted", async () => {
    const r = await rig();
    const a = await r.create("left-a");
    const b = await r.create("left-b");
    commitIn(a.path, "kept.txt", "k\n", "Keep");
    // What a dev server that outlived its folder leaves behind: new files, and nothing of the checkout.
    for (const dir of [a.path, b.path]) {
      vanish(dir);
      write(dir, ".next/cache/junk.bin", "written after the folder was deleted\n");
    }
    await r.wt("refresh");
    // The one in front had nothing left to show.
    expect(r.host.state().project?.path).toBe(r.root);
    expect(r.host.pushes("worktrees", "gone")).toEqual([{ branch: "left-b" }]);
    expect(r.list().items.map((i) => [i.branch, i.missing])).toEqual([["main", undefined], ["left-a", true], ["left-b", true]]);
    expect(r.host.app.sessionAt(b.path)).toBeUndefined();

    // Putting it back moves what was written there aside, and says where.
    const restored = await r.wt<{ moved?: string }>("restore", a.path);
    expect(restored).toEqual({ moved: `${a.path}.leftover` });
    expect(read(`${a.path}.leftover`, ".next/cache/junk.bin")).toBe("written after the folder was deleted\n");
    expect(read(a.path, "kept.txt")).toBe("k\n");
    expect(has(a.path, ".next")).toBe(false);
    expect(r.item("left-a").missing).toBeUndefined();

    // Dropping the other from the list leaves its leftovers exactly where they are.
    await r.wt("forget", b.path);
    expect(r.list().items.map((i) => i.branch)).toEqual(["main", "left-a"]);
    expect(read(b.path, ".next/cache/junk.bin")).toBe("written after the folder was deleted\n");
    expect(fs.readdirSync(path.dirname(b.path)).sort()).toEqual(["left-a", "left-a.leftover", "left-b"]);
    expect(listed(r.root)).toHaveLength(2);
    expect(branches(r.root)).toEqual(["left-a", "left-b", "main"]);

    // And discarding one in that state does not need git's help to remove a folder that is not a checkout.
    vanish(a.path);
    write(a.path, "stray.txt", "stray\n");
    await r.wt("refresh");
    expect(await r.wt("remove", a.path, { keepBranch: true })).toEqual({ ok: true });
    expect(read(a.path, "stray.txt")).toBe("stray\n");
    expect(r.list().items.map((i) => i.branch)).toEqual(["main"]);
    expect(listed(r.root)).toHaveLength(1);
  });

  it("a locked worktree whose drive is away is not dropped by restoring another", async () => {
    const r = await rig();
    const away = outsideFolder("on-a-drive");
    g(r.root, "worktree", "add", "-q", "-b", "portable", away);
    g(r.root, "worktree", "lock", away);
    vanish(away);
    const made = await r.create("normal");
    vanish(made.path);
    await r.host.open(r.root);
    await r.wt("restore", made.path);
    expect(listedFolders(r.root)).toContain(away);
    // Asked for by name, git itself refuses to drop a locked one.
    await r.wt("refresh");
    expect(r.item("portable")).toMatchObject({ path: away, missing: true });
    await expect(r.wt("forget", away)).rejects.toThrow(/locked/);
    expect(listedFolders(r.root)).toContain(away);
  });
});

describe("a project and a worktrees folder reached under another name", () => {
  it("are matched to what git calls them as folders, not as text", async () => {
    // On a person's machine the app's path for a folder and git's can differ in capitals or, on Windows, by an
    // old-style short name. A link gives the same situation on any system: two names, one folder.
    const real = repo();
    const realFolder = tmp("codecork-wt-folder-");
    const names = tmp("codecork-wt-alias-");
    const alias = path.join(names, "project");
    const folder = path.join(names, "trees");
    fs.symlinkSync(real, alias, "junction");
    fs.symlinkSync(realFolder, folder, "junction");
    const r = await rig({ root: alias, host: { settings: { worktreesFolder: folder } } });
    expect(r.host.state().project?.path).toBe(alias);
    expect(places.same(g(alias, "rev-parse", "--show-toplevel").trim(), alias)).toBe(true);
    expect(path.resolve(g(alias, "rev-parse", "--show-toplevel").trim())).not.toBe(alias);

    // Made under the names the app was given, by the project's own name.
    const made = await r.create("through-a-link", { message: script([{ say: "hello" }]) });
    expect(made.path).toBe(path.join(folder, projectKey(alias), "through-a-link"));
    await r.host.idle(made.chat!);
    write(made.path, "new.txt", "n\n");
    const outside = outsideFolder("by-hand");
    g(real, "worktree", "add", "-q", "-b", "by-hand", outside);
    await r.wt("refresh");

    // Each folder is listed once, under the path the app holds for it, with what git knows about it.
    expect(r.list().items.map((i) => [i.path, i.top, i.branch, i.main, i.known, i.changes, i.chats.length])).toEqual([
      [alias, alias, "main", true, true, 0, 0],
      [made.path, made.path, "through-a-link", false, true, 1, 1],
      [outside, outside, "by-hand", false, false, 0, 0],
    ]);
    expect(await r.wt<MergePreview>("mergePreview", made.path)).toMatchObject({ into: "main", target: alias, uncommitted: 1 });
    expect(await r.wt<NameCheck>("check", "main")).toEqual({ ok: false, exists: true, problem: "main is the branch the project itself is on" });

    // A worktrees folder inside the repository is inside it under either name.
    await r.host.call("settings", { worktreesFolder: path.join(real, "trees") });
    await expect(r.create("inside")).rejects.toThrow(/inside this repository/);
    await r.host.call("settings", { worktreesFolder: path.join(alias, "trees") });
    await expect(r.create("inside")).rejects.toThrow(/inside this repository/);
    await r.host.call("settings", { worktreesFolder: folder });

    // After a restart they are still the same two, and removing one finds git's record of it.
    await r.host.open(alias);
    await r.wt("refresh");
    expect(r.list().items.map((i) => i.branch)).toEqual(["main", "through-a-link", "by-hand"]);
    expect(await r.wt("remove", made.path, { keepBranch: false, force: true })).toEqual({ ok: true });
    expect(fs.existsSync(made.path)).toBe(false);
    expect(listed(real)).toHaveLength(2);
    expect(branches(real)).toEqual(["by-hand", "main"]);
    expect(r.host.app.sessionAt(made.path)).toBeUndefined();
  });
});

describe("where there is no repository", () => {
  it("says so, and works once there is one with a commit", async () => {
    const plain = tmp("codecork-wt-plain-");
    write(plain, "index.html", "<h1>hi</h1>\n");
    const r = await rig({ root: plain });
    expect(r.list()).toMatchObject({ repo: false, problem: "not-a-repo", items: [expect.objectContaining({ path: plain, main: true, branch: null })] });
    expect(await r.wt<CreateOptions>("options")).toMatchObject({ repo: false, problem: "not-a-repo", branches: [], envFiles: [] });
    await expect(r.create("x")).rejects.toThrow("Worktrees need a git repository, and this folder is not one yet.");
    await expect(r.wt("suggest", "x")).rejects.toThrow(/need a git repository/);

    // A repository without a commit has nothing to start a worktree from.
    g(plain, "init", "-q", "-b", "main");
    g(plain, "config", "user.name", "Test Person");
    g(plain, "config", "user.email", "test@example.com");
    await r.wt("refresh");
    expect(r.list()).toMatchObject({ repo: false, problem: "no-commits" });
    await expect(r.create("x")).rejects.toThrow(/this repository has none yet/);

    g(plain, "add", "-A");
    g(plain, "commit", "-q", "-m", "First");
    await r.wt("refresh");
    expect(r.list()).toMatchObject({ repo: true });
    expect(r.list().problem).toBeUndefined();
    const made = await r.create("x");
    expect(read(made.path, "index.html")).toBe("<h1>hi</h1>\n");
  });

  it("the git view's own 'initialize' is all it takes", async () => {
    const plain = tmp("codecork-wt-init-");
    write(plain, "index.html", "<h1>hi</h1>\n");
    // An identity for the first commit, as a person's machine has.
    fs.writeFileSync(blank, "[user]\n\tname = Test Person\n\temail = test@example.com\n");
    try {
      const r = await rig({ root: plain });
      await r.git("init", { commit: true });
      await r.wt("refresh");
      expect(r.list()).toMatchObject({ repo: true, items: [expect.objectContaining({ branch: "main" })] });
      expect((await r.create("after-init")).warnings).toEqual([]);
    } finally {
      fs.writeFileSync(blank, "");
    }
  });

  it("on the home screen every call is refused quietly", async () => {
    const r = await rig({ open: false });
    expect(r.host.state().worktrees).toBeUndefined();
    expect(await r.wt("refresh")).toBeNull();
    for (const [method, args] of [["options", []], ["suggest", ["x"]], ["check", ["x"]], ["create", [{ branch: "x" }]], ["mergePreview", ["/x"]], ["merge", ["/x"]], ["resolve", ["/x"]], ["pullRequest", ["/x"]], ["removal", ["/x"]], ["remove", ["/x", { keepBranch: true }]], ["restore", ["/x"]], ["forget", ["/x"]]] as const) {
      await expect(r.wt(method, ...args), method).rejects.toThrow("No project is open");
    }
  });
});

describe("a project in a subfolder of its repository", () => {
  it("opens the same subfolder of the worktree", async () => {
    const root = repo({ "apps/web/next.config.js": "module.exports = {};\n", "apps/web/package.json": "{}\n", "apps/web/app/page.tsx": "export default () => null;\n", "docs/readme.md": "# Docs\n" });
    const r = await rig({ root });
    const project = path.join(root, "apps", "web");
    expect(r.host.state().project?.path).toBe(project);
    const made = await r.create("mono");
    const top = path.join(r.folder, projectKey(root), "mono");
    expect(made.path).toBe(path.join(top, "apps", "web"));
    expect(r.item("mono")).toMatchObject({ path: made.path, top, base: "main" });
    expect(r.host.state().project).toMatchObject({ path: made.path, name: "web · mono" });
    expect(await r.host.files<string[]>("all")).toEqual(expect.arrayContaining(["next.config.js", "app/page.tsx"]));
    // Only what is under the project counts as its changes, as in the changes view.
    write(top, "docs/readme.md", "# Changed\n");
    write(made.path, "app/page.tsx", "export default () => 1;\n");
    await r.wt("refresh");
    expect(r.item("mono").changes).toBe(1);
    // Removing it takes the whole working tree, and so asks about everything in it.
    expect(await r.wt("remove", made.path, { keepBranch: false })).toEqual({ blocked: expect.objectContaining({ uncommitted: 2, files: ["apps/web/app/page.tsx", "docs/readme.md"] }) });
    expect(await r.wt("remove", made.path, { keepBranch: false, force: true })).toEqual({ ok: true });
    expect(fs.existsSync(top)).toBe(false);
    expect(r.host.state().project?.path).toBe(project);
  });
});

describe("submodules", () => {
  it("are fetched into a new worktree, and do not stop it from being removed", async () => {
    const lib = repo({ "lib.txt": "lib\n" }, "codecork-wt-lib-");
    const root = repo();
    g(root, "submodule", "add", "-q", lib, "vendor/lib");
    g(root, "commit", "-q", "-m", "Add a submodule");
    // Cloning from a folder is off by default in git; a real submodule comes over the network.
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = "protocol.file.allow";
    process.env.GIT_CONFIG_VALUE_0 = "always";
    try {
      const r = await rig({ root });
      const made = await r.create("with-sub");
      expect(made.warnings).toEqual([]);
      expect(read(made.path, "vendor/lib/lib.txt")).toBe("lib\n");
      expect(r.item("with-sub").changes).toBe(0);
      // Plain `git worktree remove` refuses any working tree with submodules.
      expect(() => g(root, "worktree", "remove", made.path)).toThrow(/submodules/);
      write(made.path, "wip.txt", "w\n");
      expect(await r.wt("remove", made.path, { keepBranch: false })).toEqual({ blocked: expect.objectContaining({ uncommitted: 1 }) });
      fs.rmSync(path.join(made.path, "wip.txt"));
      expect(await r.wt("remove", made.path, { keepBranch: false })).toEqual({ ok: true });
      expect(fs.existsSync(made.path)).toBe(false);
      expect(read(root, "vendor/lib/lib.txt")).toBe("lib\n");
    } finally {
      delete process.env.GIT_CONFIG_COUNT;
      delete process.env.GIT_CONFIG_KEY_0;
      delete process.env.GIT_CONFIG_VALUE_0;
    }
  });

  it("a submodule that cannot be fetched is a warning, not a failure", async () => {
    const lib = repo({ "lib.txt": "lib\n" }, "codecork-wt-lib-");
    const root = repo();
    g(root, "submodule", "add", "-q", lib, "vendor/lib");
    g(root, "commit", "-q", "-m", "Add a submodule");
    const r = await rig({ root });
    const made = await r.create("sub-offline", { message: script([{ say: "still works" }]) });
    expect(made.warnings).toEqual([expect.stringMatching(/^The submodules could not be fetched \(.+\)\. Run "git submodule update --init" in the worktree's terminal\.$/)]);
    await r.host.idle(made.chat!);
    expect(r.host.state().project?.path).toBe(made.path);
  });
});

describe("calls from a window that cannot be trusted", () => {
  // 325 calls, and each looks at the repository afresh before answering: some fifteen hundred git processes.
  // A call that never answers is still caught, by name, after 30 seconds of its own: long enough that a slow
  // machine starting a handful of git processes (the Windows runner has taken over 8 seconds for one call) is not
  // mistaken for one that hangs.
  it("every method answers or refuses whatever it is handed, and nothing outside the worktrees folder is touched", { timeout: MANY_PROCESSES }, async () => {
    const r = await rig();
    const made = await r.create("target");
    write(made.path, "wip.txt", "w\n");
    const victim = repo({}, "codecork-wt-victim-");
    const before = fs.readdirSync(victim).sort();
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown): void => void unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);

    const any = fc.jsonValue();
    const dir = fc.oneof(fc.constantFrom(victim, r.root, "/", "", "..", `${made.path}/../..`, "-rf", "--force"), any);
    const name = fc.oneof(fc.constantFrom("--force", "-D", "main", "target", "a b", "x\0y", "../x", "refs/heads/main", "HEAD"), fc.string({ maxLength: 30 }), any);
    const calls: Record<string, fc.Arbitrary<unknown[]>> = {
      refresh: fc.tuple(any),
      options: fc.tuple(any),
      suggest: fc.tuple(any),
      check: fc.tuple(name),
      // A valid name here would really make a worktree, which the other tests cover: these are the ones that must be refused.
      create: fc.tuple(fc.oneof(any, fc.record({ branch: fc.constantFrom("--force", "-b", "a b", "HEAD", "main", "target", "", "refs/x"), base: name, copy: any, message: any, images: any, useExisting: fc.constant(false) }))),
      mergePreview: fc.tuple(dir, name),
      merge: fc.tuple(dir, fc.oneof(any, fc.record({ into: name, commit: any, remove: any }))),
      resolve: fc.tuple(dir, fc.oneof(any, fc.record({ into: name, agent: any }))),
      pullRequest: fc.tuple(dir),
      removal: fc.tuple(dir),
      remove: fc.tuple(dir, fc.oneof(any, fc.record({ keepBranch: any, force: any }))),
      restore: fc.tuple(fc.oneof(dir, fc.constant(made.path))),
      forget: fc.tuple(fc.oneof(dir, fc.constant(made.path))),
    };
    const methods = Object.keys((r.host.app as unknown as { services: Map<string, Record<string, unknown>> }).services.get("worktrees")!);
    expect(methods.sort()).toEqual(Object.keys(calls).sort());
    for (const method of methods) {
      for (const args of fc.sample(calls[method]!, { numRuns: 25 })) {
        const outcome = await Promise.race([r.wt(method, ...args).then(() => "ok", (err: unknown) => (err instanceof Error && err.message ? "refused" : `threw ${String(err)}`)), sleep(30_000).then(() => "hung")]);
        expect(["ok", "refused"], `${method}(${JSON.stringify(args)}) ${outcome}`).toContain(outcome);
      }
    }
    await sleep(20);
    process.off("unhandledRejection", onUnhandled);
    expect(unhandled).toEqual([]);

    // The one real worktree, its uncommitted file, the project and the bystander are all as they were.
    expect(read(made.path, "wip.txt")).toBe("w\n");
    expect(fs.readdirSync(victim).sort()).toEqual(before);
    expect(branches(victim)).toEqual(["main"]);
    expect(branches(r.root)).toEqual(["main", "target"]);
    expect(listed(r.root)).toHaveLength(2);
    expect(g(r.root, "status", "--porcelain").trim()).toBe("");
    expect(fs.readdirSync(path.join(r.folder, projectKey(r.root)))).toEqual(["target"]);
    // And it still works.
    expect(await r.wt("remove", made.path, { keepBranch: false, force: true })).toEqual({ ok: true });
  });
});
