/**
 * Git worktrees, so several chats can work on one repository at the same time
 * without touching each other's files.
 *
 * How it fits the rest of the app: a worktree is not a new kind of thing. It is
 * a project folder like any other (its own session: chats, agent processes,
 * dev server on its own port, preview proxy, terminals), with one extra fact
 * stored next to it: the project it belongs to. Putting a worktree chat in
 * front is opening that folder, so the file tree, the editor, the terminal,
 * the git views and the preview all follow without any of them knowing about
 * worktrees. This service adds what is specific: making and removing them,
 * finishing (merge, pull request, discard), and the list the sidebar shows.
 *
 * Where the folders live: outside the repository, in
 * `<worktrees folder>/<project>-<hash>/<branch>`. The worktrees folder is a
 * setting; left empty it is `worktrees` inside the app's own data folder.
 * Outside the repository because a folder inside it shows up as untracked
 * (or needs an ignore rule the repository does not have), and every tool that
 * walks the project (search, linters, the TypeScript server, file watchers)
 * would see a second copy of the code. Not next to the repository either: the
 * folder above a project is often another repository, a synced folder or
 * simply somewhere the user did not ask us to write. The path is worked out
 * from the branch name alone, so a branch whose worktree was removed gets the
 * same folder when it is opened again, and with it its chats (which are kept
 * per folder, as the CLI's own sessions are).
 *
 * Trust: the "Open this folder?" question is skipped only for folders this
 * service created itself, a moment ago, with a path it worked out itself. A
 * worktree made in a terminal is listed, and opening it asks like any folder
 * that has never been opened here.
 *
 * Every git command runs without a shell, with its arguments as a list. Branch
 * names from the window are checked here and by git itself before use, and a
 * path from the window is only ever used to pick an entry out of the list git
 * gave us.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Chat } from "../../core/chat";
import { findNextRoot } from "../../core/project";
import type { ChatSummary } from "../../shell/protocol";
import type { App, Service } from "../app";
import { projectKey, samePath, type WorktreeLink } from "../store";
import { COMMIT_TIMEOUT, compareUrl, explain, GitFailure, NETWORK_TIMEOUT, parseGithub, parseStatus, run, type RunOptions } from "./git";
import { caseClash, foldName, places, topInSpellingOf, whenLetGo, type CaseClash } from "./worktree-paths";

export interface WorktreeInfo {
  /** The folder a chat there works in: what opening it takes. */
  path: string;
  /** The top of the working tree (differs from `path` when the project sits in a subfolder of its repository). */
  top: string;
  /** Null on a detached HEAD, or when it is not known yet. */
  branch: string | null;
  /** Short hash of its commit. */
  head: string | null;
  /** The branch it was started from: where "Merge" goes unless told otherwise. */
  base?: string;
  /** The project's own folder, not a worktree of it. */
  main: boolean;
  /** The folder in front. */
  current: boolean;
  /** Opens without the "Open this folder?" question: CodeCork made it, or it has been opened here before. */
  known: boolean;
  /** Its folder is gone from the disk. */
  missing?: boolean;
  /** Files with uncommitted changes. */
  changes: number;
  /** Commits its base branch does not have. */
  ahead: number;
  /** "done": a turn finished there since it was last in front. */
  state?: "running" | "waiting" | "done";
  chats: ChatSummary[];
}

export interface WorktreesState {
  /** The project these belong to. */
  root: string;
  name: string;
  /** False when worktrees cannot be made here; `problem` says why. */
  repo: boolean;
  problem?: "no-git" | "not-a-repo" | "no-commits";
  /** The project's own folder first, then its worktrees, oldest first. */
  items: WorktreeInfo[];
}

export interface CreateOptions {
  repo: boolean;
  problem?: WorktreesState["problem"];
  /** The branch in front; null on a detached HEAD. */
  current: string | null;
  head: string | null;
  branches: { name: string; remote: boolean }[];
  /** Uncommitted files in the folder in front. They stay there: a worktree starts from the last commit. */
  dirty: number;
  /** Untracked settings files (.env and the like) that a new worktree will not have unless they are copied. */
  envFiles: string[];
  /** Where worktrees of this project are made. */
  folder: string;
}

export interface CreateRequest {
  branch: string;
  /** A branch to start from. Empty: whatever is in front (its branch, or its commit when HEAD is detached). */
  base?: string;
  /** The first message for the chat in the new worktree. */
  message?: string;
  /** data: URLs, as for any message. */
  images?: string[];
  plan?: boolean;
  /** The branch exists already and the worktree should use it as it is. */
  useExisting?: boolean;
  /** Untracked settings files to copy over, from `CreateOptions.envFiles`. Nothing is copied unless named here. */
  copy?: string[];
}

export interface NameCheck {
  ok: boolean;
  /** Why the name cannot be used. */
  problem?: string;
  /** A branch with this name exists; the worktree can use it. */
  exists?: boolean;
  /** Where the folder will be. */
  folder?: string;
}

export interface MergePreview {
  branch: string;
  into: string;
  /** Local branches it could go into instead. */
  targets: string[];
  commits: { short: string; subject: string }[];
  /** How many commits in all (the list is cut at 50). */
  count: number;
  /** Commits `into` has that the branch does not: the result is a merge commit, not a fast-forward. */
  behind: number;
  files: { path: string; added: number; removed: number; binary?: boolean }[];
  /** Uncommitted files in the worktree: they are not part of the merge unless committed first. */
  uncommitted: number;
  /** Files both sides changed in ways git cannot combine. Null when this git cannot tell before trying. */
  conflicts: string[] | null;
  /** The folder that has `into` checked out (the merge happens there), or null when none does. */
  target: string | null;
  /** Uncommitted files in that folder. */
  targetDirty: number;
}

export type MergeResult =
  | {
      merged: true;
      into: string;
      branch: string;
      commits: number;
      fastForward: boolean;
      removed?: boolean;
      /** The worktree is removed, but this folder of it could not be deleted: something outside the app has it open. */
      left?: string;
    }
  | { merged: false; conflicts: string[] };

export interface RemovalCheck {
  branch: string | null;
  /** Uncommitted files that removing the folder would delete. */
  uncommitted: number;
  /** The first few of them. */
  files: string[];
  /** Commits that exist on this branch only, not on any other branch and not pushed: deleting the branch loses them. */
  commits: number;
  /** A chat is working there right now. */
  busy: boolean;
  chats: number;
  missing: boolean;
}

export interface WorktreesApi {
  /** Looks at git and the folders again. The window calls it when it regains focus. */
  refresh(): Promise<WorktreesState | null>;
  options(): Promise<CreateOptions>;
  /** A free branch name made from a message. */
  suggest(text: string): Promise<string>;
  check(name: string): Promise<NameCheck>;
  /** Makes the worktree, opens it, and sends the first message if there is one. */
  create(req: CreateRequest): Promise<{ path: string; chat?: string; warnings: string[] }>;
  mergePreview(dir: string, into?: string): Promise<MergePreview>;
  /** Merges the worktree's branch into `into`. With `commit`, uncommitted changes are committed first under that message. */
  merge(dir: string, opts?: { into?: string; commit?: string; remove?: boolean }): Promise<MergeResult>;
  /**
   * Brings `into` into the worktree's branch, there, so conflicts are fixed where the work was done and the
   * project's own folder is never left half-merged. With `agent`, the worktree's chat is asked to fix them.
   */
  resolve(dir: string, opts?: { into?: string; agent?: boolean }): Promise<{ conflicts: string[]; chat?: string }>;
  /** Pushes the branch and returns where a pull request for it is opened (null when the remote is not GitHub). */
  pullRequest(dir: string): Promise<{ url: string | null; remote: string; branch: string; base: string }>;
  removal(dir: string): Promise<RemovalCheck>;
  /**
   * Removes the worktree's folder; with `keepBranch` false its branch too. Comes back `blocked` when work would be
   * lost and `force` was not given. `left` names the folder when the worktree is removed as far as git and the app
   * go but the folder itself could not be deleted, because something outside the app has it open.
   */
  remove(dir: string, opts: { keepBranch: boolean; force?: boolean }): Promise<{ ok: true; left?: string } | { blocked: RemovalCheck }>;
  /**
   * Puts back the folder of a worktree whose folder was deleted, from its branch. Anything that was written
   * where the folder used to be in the meantime is moved next to it, and `moved` says where.
   */
  restore(dir: string): Promise<{ moved?: string }>;
  /** Drops a worktree whose folder is gone from git's list and from ours. Its branch stays. */
  forget(dir: string): Promise<void>;
}

// ---- names ------------------------------------------------------------------------------

const BAD_NAME = "That is not a valid branch name. Use letters, numbers, dashes and slashes, like fix/login.";

const WINDOWS_NAME = 'Windows cannot keep a branch under that name. Leave out < > " and |, do not end a part of it with a dot, do not call a part con, nul, aux, prn, com1 or lpt1, and keep it under 120 characters.';

/**
 * A branch name that is safe to hand to git as an argument. Throws with a sentence fit to show.
 *
 * Git keeps each branch as a file named after it, so on Windows a name also has to be one Windows can store:
 * git itself only finds out when it fails to write the file, and says so in words nobody should have to read.
 * The length is kept well short of what git allows there, because the branch's file sits deep inside the
 * repository and Windows paths end at 260 characters unless the machine was set up otherwise.
 */
export function validBranch(name: unknown, platform: NodeJS.Platform = process.platform): string {
  const clean = typeof name === "string" ? name.trim() : "";
  if (!clean) throw new Error("No branch name given");
  if (
    clean.startsWith("-") ||
    Buffer.byteLength(clean) > 200 ||
    /[\0-\x20~^:?*[\\\x7f]|\.\.|@\{|\/\/|^\/|\/$|\.$|\.lock(\/|$)|^@$|(^|\/)\./.test(clean) ||
    // Legal to git, but each reads as something else: a ref path, or the current commit.
    /^refs\//.test(clean) ||
    /^(HEAD|FETCH_HEAD|ORIG_HEAD|MERGE_HEAD)$/.test(clean)
  ) {
    throw new Error(BAD_NAME);
  }
  if (platform === "win32" && (/[<>"|]/.test(clean) || /\.(\/|$)/.test(clean) || /(^|\/)(con|prn|aux|nul|com\d|lpt\d)(\.[^/]*)?(\/|$)/i.test(clean) || clean.length > 120)) throw new Error(WINDOWS_NAME);
  return clean;
}

/**
 * The folder name for a branch's worktree. Plain lowercase names are kept as they are; anything else (slashes,
 * capitals, accents, a very long name) is cleaned up and gets a short fingerprint of the full name, so two
 * different branches never share a folder, also where file names ignore case.
 */
export function branchSlug(branch: string): string {
  const safe =
    branch
      .replace(/[^A-Za-z0-9._-]+/g, "-")
      .replace(/^[-.]+/, "")
      .slice(0, 48)
      .replace(/[-.]+$/, "") || "branch";
  const plain = safe === branch && safe === safe.toLowerCase() && !/^(con|prn|aux|nul|com\d|lpt\d)$/.test(safe);
  return plain ? safe : `${safe}-${createHash("sha1").update(branch).digest("hex").slice(0, 8)}`;
}

const FILLER = new Set(["a", "an", "the", "to", "of", "and", "or", "please", "can", "could", "you", "i", "we", "my", "our", "in", "on", "for", "with", "it", "is", "be", "that", "this", "so", "me", "at", "as"]);

/** A branch name from the first words of a message: "Fix the login button" gives "fix-login-button". */
export function suggestBranch(text: string): string {
  const words = (typeof text === "string" ? text : "")
    .slice(0, 400)
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .match(/[a-z0-9]+/g);
  const kept = (words ?? []).filter((w) => !FILLER.has(w)).slice(0, 5);
  const name = kept.join("-").slice(0, 40).replace(/-+$/, "") || "work";
  // A few short words are names Windows keeps for itself, and cannot be a branch there.
  return /^(con|prn|aux|nul|com\d|lpt\d)$/.test(name) ? `${name}-work` : name;
}

// ---- reading what git prints ----------------------------------------------------------------

export interface ListedWorktree {
  top: string;
  /** The same folder as git printed it, where `top` has been put into the spelling the app holds for it. */
  said?: string;
  head: string | null;
  branch: string | null;
  detached: boolean;
  bare: boolean;
  locked: boolean;
  /** Git itself says the folder is gone. */
  prunable: boolean;
}

/** Reads `git worktree list --porcelain`, with `-z` or without. The repository's main working tree comes first. */
export function parseWorktreeList(out: string): ListedWorktree[] {
  const zero = out.includes("\0");
  const records = zero ? out.split("\0\0") : out.split(/\n\n+/);
  const list: ListedWorktree[] = [];
  for (const record of records) {
    let item: ListedWorktree | null = null;
    for (const line of record.split(zero ? "\0" : "\n")) {
      if (!line) continue;
      const space = line.indexOf(" ");
      const key = space < 0 ? line : line.slice(0, space);
      const value = space < 0 ? "" : line.slice(space + 1);
      if (key === "worktree") item = { top: value, head: null, branch: null, detached: false, bare: false, locked: false, prunable: false };
      else if (!item) continue;
      else if (key === "HEAD") item.head = /^[0-9a-f]{7,}$/.test(value) ? value.slice(0, 7) : null;
      else if (key === "branch") item.branch = value.replace(/^refs\/heads\//, "");
      else if (key === "detached") item.detached = true;
      else if (key === "bare") item.bare = true;
      else if (key === "locked") item.locked = true;
      else if (key === "prunable") item.prunable = true;
    }
    if (item) list.push(item);
  }
  return list;
}

const ENV_FILE = /^\.env(\.[\w.-]+)?$/;
const ENV_SKIP = new Set(["node_modules", ".git", "dist", "build", "out", "coverage", "vendor", "target"]);

/** Files named like settings files (.env, .env.local) in the top three levels of a folder, as forward-slash paths. Links are not followed. */
export async function envCandidates(top: string): Promise<string[]> {
  const found: string[] = [];
  let looked = 0;
  const walk = async (dir: string, rel: string, depth: number): Promise<void> => {
    if (found.length >= 40 || ++looked > 400) return;
    let names: fs.Dirent[];
    try {
      names = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of names) {
      if (d.isFile() && ENV_FILE.test(d.name)) found.push(rel + d.name);
      else if (d.isDirectory() && depth < 2 && !d.name.startsWith(".") && !ENV_SKIP.has(d.name)) await walk(path.join(dir, d.name), `${rel}${d.name}/`, depth + 1);
    }
  };
  await walk(top, "", 0);
  return found.sort();
}

// ---- the service ----------------------------------------------------------------------------

interface Facts {
  branch: string | null;
  head: string | null;
  changes: number;
  ahead: number;
}

interface Family {
  root: string;
  repo: boolean;
  problem?: WorktreesState["problem"];
  /** The top of the project's own working tree. */
  top: string;
  /** The project's folder inside its repository: "" at the top, else "apps/web/". */
  prefix: string;
  listed: ListedWorktree[];
  /** Per working tree, by the path git lists it under. */
  facts: Map<string, Facts>;
}

const ADD_TIMEOUT = 180_000;
/** How many idle worktrees of the project in front stay ready (dev server, terminals) besides the one showing. */
const KEEP_WARM = 2;
const POLL = 5000;
const DEBOUNCE = 300;

// Two paths are compared as folders, never as strings: git, the user and this service each spell them their own way.
const sameReal = (a: string, b: string): boolean => places.same(a, b);
const inside = (parent: string, child: string): boolean => places.inside(parent, child);
/**
 * True while the folder at `top` still is a working tree. A worktree deleted under a running dev server can
 * leave a folder with a few freshly written files in it and nothing of the checkout, and on Windows one deleted
 * while a program works in it leaves its empty folder: both count as gone.
 */
const holds = (top: string): boolean => fs.existsSync(path.join(top, ".git"));
/** A listed working tree as git itself wrote it, for handing back to git. */
const said = (w: ListedWorktree): string => w.said ?? w.top;
const home = (p: string): string => p.replace(/^~(?=$|[\\/])/, os.homedir());

const WHY: Record<NonNullable<WorktreesState["problem"]>, string> = {
  "no-git": "Git is not installed, or it is not on your PATH. Install it from git-scm.com and restart CodeCork.",
  "not-a-repo": "Worktrees need a git repository, and this folder is not one yet.",
  "no-commits": "Worktrees start from a commit, and this repository has none yet. Make a first commit, then try again.",
};

export function worktreesService(app: App): Service {
  const families = new Map<string, Family>();
  const flights = new Map<string, Promise<Family>>();
  const queued = new Map<string, Promise<Family>>();
  const timers = new Map<string, NodeJS.Timeout>();
  /** Worktrees where a turn finished while they were not in front. */
  const unseen = new Set<string>();
  /** Folders that were in front, newest first. */
  let visited: string[] = [];
  let lane: Promise<unknown> = Promise.resolve();
  let disposed = false;

  const git = async (cwd: string, args: string[], opts: Partial<RunOptions> = {}): Promise<string> => (await run(args, { cwd, ...opts })).stdout.toString("utf8");
  const quiet = (cwd: string, args: string[], opts: Partial<RunOptions> = {}): Promise<string | null> => git(cwd, args, opts).then((s) => s, () => null);

  const current = (): string | null => {
    try {
      return app.root();
    } catch {
      return null;
    }
  };
  const linkOf = (dir: string): WorktreeLink | undefined => app.store.project(dir)?.worktree;
  const rootOf = (dir: string): string => linkOf(dir)?.parent ?? dir;
  const known = (root: string): { path: string; link: WorktreeLink }[] =>
    app.store
      .recents()
      .flatMap((e) => (e.worktree && samePath(e.worktree.parent, root) ? [{ path: e.path, link: e.worktree }] : []))
      .sort((a, b) => a.link.createdAt - b.link.createdAt);

  // ---- looking ----------------------------------------------------------------------------

  /** The session folder of a working tree git lists that we hold no entry for. */
  const sessionDir = (family: Pick<Family, "prefix">, top: string): string => {
    // Git writes the prefix with a slash on the end; a folder path here never has one.
    const sub = family.prefix ? path.resolve(top, family.prefix) : top;
    return family.prefix && fs.existsSync(sub) ? sub : top;
  };

  const list = async (cwd: string): Promise<ListedWorktree[]> => {
    try {
      return parseWorktreeList(await git(cwd, ["worktree", "list", "--porcelain", "-z"]));
    } catch (err) {
      // A git from before -z: the plain form reads the same, apart from paths with a line break in them.
      if (!(err instanceof GitFailure) || !/unknown option|usage:/i.test(err.said)) throw err;
      return parseWorktreeList(await git(cwd, ["worktree", "list", "--porcelain"]));
    }
  };

  /** `dir` is the folder a chat there works in: in a monorepo only what is under it counts, as in the changes view. */
  const factsOf = async (dir: string, base: string | undefined): Promise<Facts> => {
    const out = await quiet(dir, ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=normal", "--ignore-submodules=all", "--", "."]);
    if (out === null) return { branch: null, head: null, changes: 0, ahead: 0 };
    const parsed = parseStatus(out);
    let ahead = 0;
    if (base && parsed.head) ahead = Number((await quiet(dir, ["rev-list", "--count", `refs/heads/${base}..HEAD`]))?.trim()) || 0;
    return { branch: parsed.branch, head: parsed.head, changes: new Set(parsed.files.map((f) => f.path)).size, ahead };
  };

  const look = async (root: string): Promise<Family> => {
    const none = (problem: Family["problem"]): Family => ({ root, repo: false, problem, top: root, prefix: "", listed: [], facts: new Map() });
    if (!fs.existsSync(root)) return none("not-a-repo");
    // Folders come and go between looks: what was learned about their names is looked up afresh.
    places.forget();
    // The three questions do not depend on each other, and starting a process is slow on some systems.
    const [asked, commit, all] = await Promise.all([
      git(root, ["rev-parse", "--is-inside-work-tree", "--show-toplevel", "--show-prefix"]).then((out) => out.split("\n"), (err: unknown) => err),
      quiet(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]),
      list(root).catch(() => [] as ListedWorktree[]),
    ]);
    if (!Array.isArray(asked)) return none(asked instanceof GitFailure && asked.kind === "missing" ? "no-git" : "not-a-repo");
    const where = asked as string[];
    if (where[0] !== "true" || !where[1]) return none("not-a-repo");
    const prefix = where[2] ?? "";
    const top = topInSpellingOf(places, path, root, prefix, where[1]);
    const family: Family = { root, repo: true, top, prefix, listed: [], facts: new Map() };
    if (commit === null) family.problem = "no-commits";
    const mine = known(root);
    // Each listed folder is held under the spelling the app already has for it (the project's, or the one a
    // worktree was made under), so the rest of the service compares like with like.
    family.listed = all
      .filter((w) => !w.bare)
      .map((w) => ({ ...w, top: sameReal(w.top, top) ? top : (mine.find((k) => sameReal(k.link.top, w.top))?.link.top ?? places.canon(w.top)), said: w.top }));
    await Promise.all(
      family.listed.map(async (w) => {
        // Git can only be asked about one in a folder that still holds its checkout.
        if (w.prunable || !holds(w.top)) return;
        const own = sameReal(w.top, top);
        const mineHere = own ? undefined : mine.find((k) => sameReal(k.link.top, w.top));
        family.facts.set(w.top, await factsOf(own ? root : (mineHere?.path ?? sessionDir(family, w.top)), mineHere?.link.base));
      }),
    );
    // The branch a worktree is on can change behind our back (a checkout in its terminal): the stored one follows.
    for (const k of mine) {
      const listed = family.listed.find((w) => sameReal(w.top, k.link.top));
      const branch = listed && (family.facts.get(listed.top)?.branch ?? listed.branch);
      if (branch && branch !== k.link.branch) app.store.patch(k.path, { worktree: { ...k.link, branch } });
    }
    return family;
  };

  /** What a look found, without the parts that never reach the window. */
  const signature = (family: Family | undefined, root: string): string => JSON.stringify([family?.repo, family?.problem, family?.top, family?.listed, [...(family?.facts ?? [])], known(root)]);

  const lookOnce = async (root: string): Promise<Family> => {
    try {
      const before = signature(families.get(root), root);
      const fresh = await look(root);
      const first = !families.has(root);
      families.set(root, fresh);
      // The window is told only when what it shows has changed.
      if (!disposed && (first || signature(fresh, root) !== before)) app.pushState();
      return fresh;
    } finally {
      flights.delete(root);
    }
  };

  /** One look at a time per project. A call made while one is running gets the result of a fresh one that starts right after it. */
  const refresh = (root: string): Promise<Family> => {
    const waiting = queued.get(root);
    if (waiting) return waiting;
    const flying = flights.get(root);
    if (!flying) {
      const flight = lookOnce(root);
      flights.set(root, flight);
      return flight;
    }
    const next = flying
      .catch(() => undefined)
      .then(() => {
        queued.delete(root);
        const flight = lookOnce(root);
        flights.set(root, flight);
        return flight;
      });
    queued.set(root, next);
    return next;
  };

  const soon = (dir: string): void => {
    if (disposed) return;
    const root = rootOf(dir);
    // Only what the window is showing is worth looking at.
    const cur = current();
    if (!cur || rootOf(cur) !== root) return;
    clearTimeout(timers.get(root));
    const timer = setTimeout(() => {
      timers.delete(root);
      void refresh(root).catch(() => undefined);
    }, DEBOUNCE);
    timer.unref?.();
    timers.set(root, timer);
  };

  // ---- what the window sees -----------------------------------------------------------------

  const running = (c: Chat): boolean => c.items.some((i) => i.kind === "agent" && i.state === "running");
  const waiting = (c: Chat): boolean => c.items.some((i) => i.kind === "agent" && i.state === "running" && i.blocks.some((b) => b.type === "ask" && b.state === "pending"));

  const chatsOf = (dir: string): ChatSummary[] =>
    app.store
      .chatsFor(dir)
      .list()
      .filter((c) => c.items.length > 0)
      .map((c) => ({ id: c.id, title: c.title, updatedAt: c.updatedAt, running: running(c) || undefined, waiting: waiting(c) || undefined, cloud: c.cloud ? true : undefined }));

  /** The branch a repository's own folder is on, read without running git. Null when it cannot be told this way. */
  const branchOnDisk = (root: string): string | null => {
    try {
      const m = /^ref: refs\/heads\/(.+)$/.exec(fs.readFileSync(path.join(root, ".git", "HEAD"), "utf8").slice(0, 400).trim());
      return m ? m[1]! : null;
    } catch {
      return null;
    }
  };

  const summarize = (root: string, cur: string): WorktreesState => {
    const family = families.get(root);
    const mine = known(root);
    const item = (dir: string, top: string, facts: Facts | undefined, extra: Partial<WorktreeInfo>): WorktreeInfo => {
      const isKnown = extra.main === true || !!app.store.project(dir);
      // Chats of a folder that was never opened here cannot exist, and asking would make an empty file for them.
      const chats = isKnown ? chatsOf(dir) : [];
      const state = chats.some((c) => c.waiting) ? "waiting" : chats.some((c) => c.running) ? "running" : unseen.has(dir) ? "done" : undefined;
      return { path: dir, top, branch: facts?.branch ?? null, head: facts?.head ?? null, main: false, current: samePath(dir, cur), known: isKnown, changes: facts?.changes ?? 0, ahead: facts?.ahead ?? 0, ...(state ? { state } : {}), chats, ...extra };
    };
    const factsAt = (top: string): { listed?: ListedWorktree; facts?: Facts } => {
      const listed = family?.listed.find((w) => sameReal(w.top, top));
      const facts = listed && family?.facts.get(listed.top);
      return { listed, facts: facts ?? (listed ? { branch: listed.branch, head: listed.head, changes: 0, ahead: 0 } : undefined) };
    };
    // Before git has been asked (the first frame after a start), the project's branch is read straight from its
    // HEAD file, so the heading does not start out nameless and change a moment later.
    const early = family ? undefined : { branch: branchOnDisk(root), head: null, changes: 0, ahead: 0 };
    const items: WorktreeInfo[] = [item(root, family?.top ?? root, factsAt(family?.top ?? root).facts ?? early, { main: true })];
    for (const k of mine) {
      const { listed, facts } = factsAt(k.link.top);
      const missing = !holds(k.link.top) || listed?.prunable === true;
      items.push(item(k.path, k.link.top, facts ?? { branch: k.link.branch ?? null, head: null, changes: 0, ahead: 0 }, { ...(k.link.base ? { base: k.link.base } : {}), ...(missing ? { missing } : {}) }));
    }
    // Ones made outside the app come last, by branch name: the order they come in follows folder paths, which mean little here.
    const others = [...(family?.listed ?? [])].sort((a, b) => (a.branch === null ? 1 : 0) - (b.branch === null ? 1 : 0) || (a.branch ?? a.top).localeCompare(b.branch ?? b.top));
    for (const w of others) {
      if (sameReal(w.top, family!.top) || mine.some((k) => sameReal(k.link.top, w.top))) continue;
      const missing = w.prunable || !holds(w.top);
      // One that was opened here under another spelling of its path is the same folder, and goes by the path it was opened under.
      const dir = sessionDir(family!, w.top);
      const held = app.store.project(dir) ?? app.store.recents().find((e) => !e.worktree && sameReal(e.path, dir));
      items.push(item(held?.path ?? dir, w.top, family!.facts.get(w.top) ?? { branch: w.branch, head: w.head, changes: 0, ahead: 0 }, missing ? { missing } : {}));
    }
    return { root, name: path.basename(root), repo: family ? family.repo && !family.problem : true, ...(family?.problem ? { problem: family.problem } : {}), items };
  };

  const state = (): WorktreesState | undefined => {
    const cur = current();
    return cur ? summarize(rootOf(cur), cur) : undefined;
  };

  app.worktreeState = state;

  // A worktree the user was just in keeps its dev server and terminals for a while, so going back and forth
  // between a few of them costs nothing. Only within the project in front, and only the most recent few: each
  // live session holds agent processes ready.
  app.keepSession = (dir) => {
    const cur = current();
    // One whose checkout is gone has nothing to keep ready (on Windows its empty folder can outlive it for as long as something runs there).
    const link = linkOf(dir);
    if (!cur || rootOf(dir) !== rootOf(cur) || !fs.existsSync(dir) || (link && !holds(link.top))) return false;
    const family = visited.filter((d) => d !== cur && rootOf(d) === rootOf(cur));
    const at = family.indexOf(dir);
    return at >= 0 && at < KEEP_WARM;
  };

  /** A folder opened for the first time that turns out to be a worktree of a project in the list is filed under it. */
  const adopt = async (dir: string): Promise<void> => {
    const entry = app.store.project(dir);
    if (!entry || entry.worktree) return;
    const out = await quiet(dir, ["rev-parse", "--show-toplevel", "--show-prefix", "--absolute-git-dir", "--git-common-dir"]);
    if (!out) return;
    const [top, prefix, gitDir, common] = out.split("\n");
    if (!top || !gitDir || !common || sameReal(gitDir, path.resolve(dir, common))) return;
    const main = (await list(dir).catch(() => []))[0];
    if (!main || main.bare || sameReal(main.top, top)) return;
    const parentDir = prefix ? path.resolve(main.top, prefix) : main.top;
    const parent = app.store.recents().find((e) => !e.worktree && sameReal(e.path, parentDir));
    if (!parent || current() !== dir) return;
    const branch = (await quiet(dir, ["rev-parse", "--abbrev-ref", "HEAD"]))?.trim();
    app.store.patch(dir, { worktree: { parent: parent.path, top: topInSpellingOf(places, path, dir, prefix ?? "", top), ...(branch && branch !== "HEAD" ? { branch } : {}), createdAt: Date.now() } });
    app.pushState();
  };

  app.hooks.on("project", (dir: string | null) => {
    if (!dir) return;
    unseen.delete(dir);
    visited = [dir, ...visited.filter((d) => d !== dir)].slice(0, 30);
    void adopt(dir)
      .catch(() => undefined)
      .then(() => refresh(rootOf(dir)))
      .catch(() => undefined);
  });
  app.hooks.on("turn-end", (dir: string) => {
    if (dir !== current() && linkOf(dir)) unseen.add(dir);
    soon(dir);
  });
  app.hooks.on("edited", (dir: string) => soon(dir));

  // An agent working in the background changes files without telling anyone: while one is at it, look every few seconds.
  const poll = setInterval(() => {
    const cur = current();
    if (!cur) return;
    const root = rootOf(cur);
    const busy = [root, ...known(root).map((k) => k.path)].some((d) => (app.sessionAt(d)?.tasks.busy ?? 0) > 0);
    if (busy) void refresh(root).catch(() => undefined);
  }, POLL);
  poll.unref?.();
  app.hooks.on("dispose", () => {
    disposed = true;
    clearInterval(poll);
    for (const t of timers.values()) clearTimeout(t);
  });

  // ---- shared by the calls --------------------------------------------------------------------

  /** One change at a time: two worktrees made at once would fight over git's own lock. */
  const change = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = lane.catch(() => undefined).then(fn);
    lane = next;
    return next;
  };

  const family = async (): Promise<{ cur: string; fam: Family }> => {
    const cur = app.root();
    const fam = await refresh(rootOf(cur));
    return { cur, fam };
  };

  const usable = (fam: Family): Family => {
    if (!fam.repo || fam.problem) throw new Error(WHY[fam.problem ?? "not-a-repo"]);
    return fam;
  };

  /** The worktree the window means: one of the entries of the project in front, never a path taken on trust. */
  const find = async (dir: unknown): Promise<{ cur: string; fam: Family; item: WorktreeInfo }> => {
    if (typeof dir !== "string" || !dir) throw new Error("No worktree given");
    const { cur, fam } = await family();
    const item = summarize(fam.root, cur).items.find((i) => i.path === dir);
    if (!item) throw new Error("That worktree is not part of this project");
    return { cur, fam: usable(fam), item };
  };

  const worktree = async (dir: unknown): Promise<{ cur: string; fam: Family; item: WorktreeInfo }> => {
    const found = await find(dir);
    if (found.item.main) throw new Error("That is the project's own folder, not a worktree");
    return found;
  };

  const base = (): string => {
    const set = app.settings.get().worktreesFolder.trim();
    return set ? path.resolve(home(set)) : path.join(app.opts.dataDir, "worktrees");
  };

  const folderFor = (fam: Family, branch: string): string => {
    const dir = path.join(base(), projectKey(fam.top), branchSlug(branch));
    if (inside(fam.top, dir)) throw new Error("The worktrees folder is inside this repository, so every worktree would show up in it as new files. Choose another folder in Settings.");
    return dir;
  };

  const exists = async (cwd: string, ref: string): Promise<boolean> => (await quiet(cwd, ["show-ref", "--verify", "--quiet", ref])) !== null;

  const localBranches = async (cwd: string): Promise<string[]> =>
    (await git(cwd, ["for-each-ref", "--sort=-committerdate", "--format=%(refname)", "refs/heads"]))
      .split("\n")
      .filter(Boolean)
      .map((r) => r.replace(/^refs\/heads\//, ""));

  /** Git's own verdict on a name, on top of ours. */
  const checked = async (cwd: string, name: unknown): Promise<string> => {
    const clean = validBranch(name);
    if ((await quiet(cwd, ["check-ref-format", "--branch", clean])) === null) throw new Error(BAD_NAME);
    return clean;
  };

  /**
   * True where capitals do not tell this repository's branches apart. Git keeps each branch as a file, and it
   * noted whether the disk ignores capitals when the repository was made: that note is the answer, whatever
   * system this is (a Mac's disk can be either kind).
   */
  const foldsNames = async (cwd: string): Promise<boolean> => (await quiet(cwd, ["config", "--type=bool", "--get", "core.ignorecase"]))?.trim() === "true";

  /** What a new branch name would run into there; null on a disk that tells capitals apart, or when the name is free. */
  const clashOf = async (fam: Family, branch: string): Promise<CaseClash | null> => ((await foldsNames(fam.root)) ? caseClash(branch, await localBranches(fam.root)) : null);

  const clashWords = (clash: CaseClash): string =>
    clash.kind === "same"
      ? `There is a branch called ${clash.existing} already, and on this computer capitals do not tell branch names apart. Use that name, or pick another.`
      : `On this computer capitals do not tell branch names apart, and ${clash.existing} exists already. Write this one as ${clash.write}.`;

  const busyAt = (dir: string): boolean => {
    const s = app.sessionAt(dir);
    return !!s && (s.tasks.busy > 0 || [...s.queues.values()].some((q) => q.length > 0));
  };

  /** True while a chat is working anywhere in the working tree at `top`. */
  const busyIn = (fam: Family, top: string): boolean =>
    [...(sameReal(top, fam.top) ? [fam.root] : []), ...known(fam.root).filter((k) => sameReal(k.link.top, top)).map((k) => k.path), sessionDir(fam, top), top].some(busyAt);

  /** True while a merge is open in the working tree at `top`. */
  const merging = async (top: string): Promise<boolean> => (await quiet(top, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"])) !== null;

  /** Files git cannot merge by itself, in the working tree at `top`. */
  const unmerged = async (top: string): Promise<string[]> => ((await quiet(top, ["diff", "--name-only", "--diff-filter=U", "-z"])) ?? "").split("\0").filter(Boolean);

  /** What merging `branch` into `into` would stop on, without touching anything. Null when this git cannot say. */
  const predict = async (cwd: string, into: string, branch: string): Promise<{ conflicts: string[]; tree: string } | null> => {
    try {
      const r = await run(["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", `refs/heads/${into}`, `refs/heads/${branch}`], { cwd, ok: [1] });
      const parts = r.stdout.toString("utf8").split("\0").filter(Boolean);
      return { tree: parts[0] ?? "", conflicts: r.code === 0 ? [] : [...new Set(parts.slice(1))] };
    } catch {
      return null;
    }
  };

  const preview = async (fam: Family, item: WorktreeInfo, wanted: unknown): Promise<MergePreview> => {
    if (item.missing) throw new Error("The folder of this worktree is gone. Restore it first.");
    const branch = item.branch;
    if (!branch) throw new Error("This worktree is not on a branch, so there is nothing to merge. Create a branch there first.");
    const targets = (await localBranches(fam.root)).filter((b) => b !== branch);
    const asked = wanted === undefined || wanted === null || wanted === "" ? undefined : validBranch(wanted);
    const main = fam.facts.get(fam.listed.find((w) => sameReal(w.top, fam.top))?.top ?? "")?.branch;
    const into = asked ?? (item.base && targets.includes(item.base) ? item.base : main && main !== branch ? main : targets[0]);
    if (!into) throw new Error("There is no other branch to merge into");
    if (into === branch) throw new Error("A branch cannot be merged into itself");
    if (!targets.includes(into)) throw new Error(`There is no branch called ${into}`);
    const range = `refs/heads/${into}..refs/heads/${branch}`;
    const [log, count, behind, numstat] = await Promise.all([
      git(fam.root, ["log", "-n", "50", "--no-show-signature", "--format=%h%x1f%s", range]),
      git(fam.root, ["rev-list", "--count", range]),
      git(fam.root, ["rev-list", "--count", `refs/heads/${branch}..refs/heads/${into}`]),
      git(fam.root, ["diff", "--numstat", "-z", "--no-renames", `refs/heads/${into}...refs/heads/${branch}`]),
    ]);
    const files: MergePreview["files"] = [];
    for (const record of numstat.split("\0")) {
      const m = /^(-|\d+)\t(-|\d+)\t([\s\S]+)$/.exec(record);
      if (m) files.push({ path: m[3]!, added: Number(m[1]) || 0, removed: Number(m[2]) || 0, ...(m[1] === "-" ? { binary: true } : {}) });
    }
    const where = fam.listed.find((w) => w.branch === into && !w.prunable && holds(w.top));
    const predicted = Number(count.trim()) > 0 ? await predict(fam.root, into, branch) : { conflicts: [], tree: "" };
    return {
      branch,
      into,
      targets,
      commits: log.split("\n").filter(Boolean).map((l) => ({ short: l.split("\x1f")[0]!, subject: l.split("\x1f")[1] ?? "" })),
      count: Number(count.trim()) || 0,
      behind: Number(behind.trim()) || 0,
      files: files.slice(0, 300),
      uncommitted: (await factsOf(item.top, undefined)).changes,
      conflicts: predicted ? predicted.conflicts : null,
      target: where?.top ?? null,
      targetDirty: where ? (await factsOf(where.top, undefined)).changes : 0,
    };
  };

  const commitAll = async (top: string, message: unknown): Promise<void> => {
    const text = typeof message === "string" ? message.replace(/\r\n/g, "\n").trim().slice(0, 5000) : "";
    if (!text) throw new Error("Write a commit message first");
    await git(top, ["add", "-A", "--", "."]);
    await git(top, ["commit", "--quiet", "-F", "-"], { input: `${text}\n`, timeout: COMMIT_TIMEOUT });
  };

  /**
   * Makes way at a path where a working tree used to be. An empty folder goes: it is all that is left where the
   * system would not let a folder that was still in use be deleted. One with files in it is never deleted here.
   * False when files are in the way.
   */
  const clearEmpty = async (top: string): Promise<boolean> => {
    if (!fs.existsSync(top)) return true;
    if (fs.readdirSync(top).length > 0) return false;
    await whenLetGo(() => fsp.rmdir(top)).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
    });
    return true;
  };

  /**
   * Drops git's record of a worktree whose folder no longer holds one. Git refuses while a folder is in the way,
   * so one with leftovers steps aside for the moment and is put back exactly as it was: nothing in it is touched.
   */
  const dropRecord = async (fam: Family, w: ListedWorktree): Promise<void> => {
    if (await clearEmpty(w.top)) {
      await git(fam.root, ["worktree", "remove", "--", said(w)]);
      return;
    }
    const aside = `${w.top}.aside-${Date.now().toString(36)}`;
    await whenLetGo(() => fsp.rename(w.top, aside));
    try {
      await git(fam.root, ["worktree", "remove", "--", said(w)]);
    } finally {
      await whenLetGo(() => fsp.rename(aside, w.top)).catch(() => undefined);
    }
  };

  /**
   * Removes a working tree: its folder and git's record of it. Comes back with the folder's path when the
   * record is gone but the folder could not be deleted, because something outside the app still has it open.
   *
   * Git checks first (uncommitted work, a lock) and a refusal there leaves everything whole: that is passed on
   * as it is. Once past the check git deletes the files, then its record, and reports a failure if any part of
   * the folder would not go. That happens on Windows, where a process that was told to stop a moment ago (the
   * agents, terminals and dev server that were ended just before this) still holds its working folder until it
   * is really gone. The removal was decided by then, so what is left of the folder is deleted here, waiting a
   * little for it to be let go.
   */
  const removeTree = async (fam: Family, w: ListedWorktree, force: boolean): Promise<string | undefined> => {
    try {
      await git(fam.root, ["worktree", "remove", ...(force ? ["--force"] : []), "--", said(w)], { timeout: ADD_TIMEOUT });
    } catch (err) {
      const recorded = (await list(fam.root).catch(() => null))?.some((x) => x.top === said(w));
      if (recorded !== false) throw err;
    }
    try {
      await whenLetGo(() => fsp.rm(w.top, { recursive: true, force: true }));
    } catch {
      return w.top;
    }
    return undefined;
  };

  const removeNow = async (fam: Family, item: WorktreeInfo, opts: { keepBranch: boolean; force: boolean }): Promise<string | undefined> => {
    // Nothing may be running in a folder that is about to go: leave it, then stop its dev server, agents and terminals.
    if (current() === item.path) {
      const back = await app.openProject(fam.root, true);
      if (!("ok" in back)) throw new Error("error" in back ? back.error : "Could not go back to the project");
    }
    await app.endSession(item.path);
    const listed = fam.listed.find((w) => sameReal(w.top, item.top));
    let left: string | undefined;
    if (listed && !holds(listed.top)) await dropRecord(fam, listed);
    else if (listed) {
      // Git will not remove a working tree with submodules unless forced, however clean it is; ours was checked above.
      const submodules = fs.existsSync(path.join(item.top, ".gitmodules"));
      left = await removeTree(fam, listed, opts.force || submodules);
    }
    if (!opts.keepBranch && item.branch) await git(fam.root, ["branch", "-D", "--", item.branch]);
    app.store.forget(item.path);
    unseen.delete(item.path);
    visited = visited.filter((d) => d !== item.path);
    // With the branch gone nothing can pick these chats up again. With the branch kept, a worktree made for it
    // later lands on the same folder and finds them.
    if (!opts.keepBranch) app.store.dropChats(item.path);
    // The project's folder under the worktrees folder, once its last worktree is gone.
    await fsp.rmdir(path.dirname(item.top)).catch(() => undefined);
    return left;
  };

  const removalOf = async (fam: Family, item: WorktreeInfo): Promise<RemovalCheck> => {
    const missing = !!item.missing || !holds(item.top);
    let files: string[] = [];
    if (!missing) {
      const out = await quiet(item.top, ["status", "--porcelain=v2", "-z", "--untracked-files=normal", "--ignore-submodules=none"]);
      files = out === null ? [] : [...new Set(parseStatus(out).files.map((f) => f.path))];
    }
    let commits = 0;
    if (item.branch && (await exists(fam.root, `refs/heads/${item.branch}`))) {
      // What only this branch has: not on another branch, not on a remote, not under a tag.
      const out = await quiet(fam.root, ["rev-list", "--count", `refs/heads/${item.branch}`, "--not", `--exclude=${item.branch}`, "--branches", "--remotes", "--tags"]);
      commits = Number(out?.trim()) || 0;
    }
    return { branch: item.branch, uncommitted: files.length, files: files.slice(0, 8), commits, busy: busyAt(item.path), chats: item.chats.length, missing };
  };

  // ---- what the window can call ---------------------------------------------------------------

  const api: WorktreesApi = {
    async refresh() {
      const cur = current();
      if (!cur) return null;
      await refresh(rootOf(cur));
      const now = current();
      // A worktree whose folder was deleted while it was in front has nothing left to show: back to the project.
      if (now && linkOf(now) && !holds(linkOf(now)!.top)) {
        const link = linkOf(now)!;
        app.push("worktrees", "gone", { branch: link.branch ?? path.basename(now) });
        await app.openProject(link.parent, true);
        // Its dev server and agents have nothing to work on, and would only write new files where the folder was.
        await app.endSession(now);
        await refresh(link.parent);
      }
      return state() ?? null;
    },

    async options() {
      const { cur, fam } = await family();
      const folder = path.join(base(), projectKey(fam.top));
      if (!fam.repo || fam.problem) return { repo: false, problem: fam.problem ?? "not-a-repo", current: null, head: null, branches: [], dirty: 0, envFiles: [], folder };
      const here = await factsOf(cur, undefined);
      const refs = (await git(fam.root, ["for-each-ref", "--sort=-committerdate", "--format=%(refname)", "refs/heads", "refs/remotes"])).split("\n").filter(Boolean);
      const branches = refs
        .filter((r) => !/^refs\/remotes\/[^/]+\/HEAD$/.test(r))
        .map((r) => ({ name: r.replace(/^refs\/(heads|remotes)\//, ""), remote: r.startsWith("refs/remotes/") }))
        .slice(0, 300);
      const top = (await quiet(cur, ["rev-parse", "--show-toplevel"]))?.trim() || fam.top;
      const candidates = await envCandidates(top);
      const tracked = new Set(candidates.length ? ((await quiet(top, ["ls-files", "-z", "--", ...candidates])) ?? "").split("\0").filter(Boolean) : []);
      return { repo: true, current: here.branch, head: here.head, branches, dirty: here.changes, envFiles: candidates.filter((f) => !tracked.has(f)).slice(0, 20), folder };
    },

    async suggest(text) {
      const { fam } = await family();
      usable(fam);
      // Where capitals do not count, "Fix-Login" being there makes "fix-login" taken too.
      const folds = await foldsNames(fam.root);
      const taken = new Set((await localBranches(fam.root)).map((b) => foldName(b, folds)));
      const stem = suggestBranch(text);
      for (let n = 1; ; n++) {
        const name = n === 1 ? stem : `${stem}-${n}`;
        if (!taken.has(foldName(name, folds)) && !fs.existsSync(folderFor(fam, name))) return name;
      }
    },

    async check(name) {
      const { fam } = await family();
      usable(fam);
      let branch: string;
      try {
        branch = await checked(fam.root, name);
      } catch (err) {
        return { ok: false, problem: (err as Error).message };
      }
      const clash = await clashOf(fam, branch);
      if (clash) return { ok: false, ...(clash.kind === "same" ? { exists: true } : {}), problem: clashWords(clash) };
      const folder = folderFor(fam, branch);
      if (!(await exists(fam.root, `refs/heads/${branch}`))) return { ok: true, folder };
      const open = fam.listed.find((w) => w.branch === branch && !w.prunable && holds(w.top));
      if (open) return { ok: false, exists: true, problem: sameReal(open.top, fam.top) ? `${branch} is the branch the project itself is on` : `${branch} is already open in another worktree` };
      return { ok: true, exists: true, folder };
    },

    create(req) {
      return change(async () => {
        const { cur, fam } = await family();
        usable(fam);
        if (!req || typeof req !== "object") throw new Error("Nothing to create");
        const branch = await checked(fam.root, req.branch);
        const clash = await clashOf(fam, branch);
        if (clash) throw new Error(clashWords(clash));
        const message = typeof req.message === "string" ? req.message : "";
        const images = Array.isArray(req.images) ? req.images.filter((i) => typeof i === "string") : [];

        // Where it starts: a named branch, or whatever is in front.
        let baseName: string | undefined;
        let start: string | null;
        if (req.base === undefined || req.base === null || req.base === "") {
          const head = (await git(cur, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
          baseName = head && head !== "HEAD" ? head : undefined;
          start = (await quiet(cur, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]))?.trim() ?? null;
        } else {
          const wanted = validBranch(req.base);
          start = (await quiet(fam.root, ["rev-parse", "--verify", "--quiet", `refs/heads/${wanted}^{commit}`]))?.trim() ?? null;
          if (start) baseName = wanted;
          else start = (await quiet(fam.root, ["rev-parse", "--verify", "--quiet", `refs/remotes/${wanted}^{commit}`]))?.trim() ?? null;
          if (!start) throw new Error(`There is no branch called ${wanted}`);
        }
        if (!start || !/^[0-9a-f]{40,64}$/.test(start)) throw new Error(WHY["no-commits"]);

        const had = await exists(fam.root, `refs/heads/${branch}`);
        if (had && req.useExisting !== true) throw new Error(`A branch called ${branch} already exists. Pick another name, or use the existing branch.`);

        // What may be copied is worked out again here: the window's list is only a wish.
        const from = (await quiet(cur, ["rev-parse", "--show-toplevel"]))?.trim() || fam.top;
        const asked = Array.isArray(req.copy) ? req.copy.filter((f): f is string => typeof f === "string") : [];
        let copy: string[] = [];
        if (asked.length) {
          const candidates = await envCandidates(from);
          const tracked = new Set(((await quiet(from, ["ls-files", "-z", "--", ...candidates])) ?? "").split("\0").filter(Boolean));
          copy = candidates.filter((f) => !tracked.has(f) && asked.includes(f));
        }

        let top = folderFor(fam, branch);
        // A leftover folder that is not a worktree (a half-finished earlier try): leave it alone and go next to it.
        for (let n = 2; fs.existsSync(top) && fs.readdirSync(top).length > 0; n++) top = `${folderFor(fam, branch)}-${n}`;
        await fsp.mkdir(path.dirname(top), { recursive: true });
        // An entry for a folder that is gone would make git refuse the same path.
        const stale = fam.listed.find((w) => sameReal(w.top, top));
        if (stale && !holds(stale.top)) await dropRecord(fam, stale).catch(() => undefined);
        try {
          await git(fam.root, had ? ["worktree", "add", "--", top, branch] : ["worktree", "add", "-b", branch, "--", top, start], { timeout: ADD_TIMEOUT });
        } catch (err) {
          if (err instanceof GitFailure && /is already (used by worktree|checked out) at/i.test(err.said)) throw new Error(`${branch} is already open in another worktree`);
          throw err;
        }

        const warnings: string[] = [];
        if (fs.existsSync(path.join(top, ".gitmodules"))) {
          await git(top, ["submodule", "update", "--init", "--recursive"], { timeout: NETWORK_TIMEOUT }).catch((err: unknown) => {
            warnings.push(`The submodules could not be fetched (${explain(err).message}). Run "git submodule update --init" in the worktree's terminal.`);
          });
        }
        for (const rel of copy) {
          try {
            const to = path.join(top, rel);
            await fsp.mkdir(path.dirname(to), { recursive: true });
            // Never over a file the branch brought with it.
            await fsp.copyFile(path.join(from, rel), to, fs.constants.COPYFILE_EXCL);
          } catch (err) {
            warnings.push(`${rel} was not copied: ${(err as Error).message}`);
          }
        }

        const sub = sessionDir(fam, top);
        const dir = findNextRoot(sub) ?? sub;
        // This is the one place a folder is trusted without asking: we made it, just now, at a path of our own choosing.
        app.store.touch(dir);
        app.store.patch(dir, { worktree: { parent: fam.root, top, branch, ...(baseName ? { base: baseName } : {}), made: true, createdAt: Date.now() } });
        // The same repository on another branch: what the user approved for the preview there holds here too, so a
        // new worktree does not ask again. Its packages are not installed yet, whatever the project's were.
        const approved = app.store.project(fam.root)?.run;
        if (approved) {
          const { installed: _installed, ...run } = approved;
          app.store.patch(dir, { run });
        }
        app.log(`worktree for ${branch} at ${top}`);
        // The chat for the first message is there before the folder comes to the front, so a window's first look
        // at the worktree already shows it (and does not make an empty chat of its own beside it).
        let first: string | undefined;
        if (message.trim() || images.length) {
          const store = app.store.chatsFor(dir);
          first = store.blank().id;
          store.open(first);
        }
        const opened = await app.openProject(dir, true);
        if (!("ok" in opened)) throw new Error("error" in opened ? opened.error : "Could not open the new worktree");
        let chat: string | undefined;
        if (first && current() === dir) {
          const sent = (await app.call("app", "send", [{ text: message, images, plan: req.plan === true, chat: first }])) as { chat?: string; error?: string };
          if (sent.chat) chat = sent.chat;
          else warnings.push(sent.error ?? "The message could not be sent");
        }
        await refresh(fam.root);
        return { path: dir, chat, warnings };
      });
    },

    async mergePreview(dir, into) {
      const { fam, item } = await worktree(dir);
      return preview(fam, item, into);
    },

    merge(dir, opts = {}) {
      return change(async () => {
        const { fam, item } = await worktree(dir);
        if (busyAt(item.path)) throw new Error("A chat is still working in this worktree. Wait for it to finish, or stop it.");
        if (await merging(item.top)) throw new Error("This worktree is in the middle of a merge. Finish it or abort it in Changes, then merge.");
        if (opts?.commit !== undefined && (await factsOf(item.top, undefined)).changes > 0) await commitAll(item.top, opts.commit);
        const p = await preview(fam, item, opts?.into);
        if (p.count === 0) throw new Error(`Nothing to merge: ${p.into} already has everything on ${p.branch}`);
        if (p.conflicts?.length) return { merged: false, conflicts: p.conflicts };
        const fastForward = p.behind === 0;
        if (p.target) {
          if (busyIn(fam, p.target)) throw new Error(`A chat is working on ${p.into} right now. Wait for it to finish, then merge.`);
          try {
            // The full ref cannot be mistaken for a tag of the same name; the message names the branch the way people know it.
            await git(p.target, ["merge", "--no-edit", "-m", `Merge branch '${p.branch}' into ${p.into}`, `refs/heads/${p.branch}`], { timeout: COMMIT_TIMEOUT });
          } catch (err) {
            const stuck = await unmerged(p.target);
            // The folder that holds the target branch is never left half-merged: conflicts are fixed in the worktree.
            if (await merging(p.target)) await git(p.target, ["merge", "--abort"]).catch(() => undefined);
            if (stuck.length) return { merged: false, conflicts: stuck };
            throw err;
          }
          // The files there changed under whoever has that folder in front.
          app.hooks.emit("edited", sameReal(p.target, fam.top) ? fam.root : sessionDir(fam, p.target), "");
        } else {
          // No folder has the target branch checked out, so there are no files to update: only the branch moves.
          const [was, tip] = await Promise.all([git(fam.root, ["rev-parse", `refs/heads/${p.into}`]), git(fam.root, ["rev-parse", `refs/heads/${p.branch}`])]);
          let to = tip.trim();
          if (!fastForward) {
            const made = await predict(fam.root, p.into, p.branch);
            if (!made?.tree) throw new Error(`${p.into} is not checked out anywhere, and this git cannot merge without that. Check it out in the project, then merge.`);
            if (made.conflicts.length) return { merged: false, conflicts: made.conflicts };
            to = (await git(fam.root, ["commit-tree", made.tree, "-p", was.trim(), "-p", tip.trim(), "-m", `Merge branch '${p.branch}' into ${p.into}`])).trim();
          }
          await git(fam.root, ["update-ref", "-m", `merge ${p.branch}`, `refs/heads/${p.into}`, to, was.trim()]);
        }
        let removed = false;
        let left: string | undefined;
        if (opts?.remove === true) {
          const fresh = await find(item.path);
          // Merged a moment ago, so the branch can go with the folder; anything uncommitted still stops it.
          if ((await removalOf(fresh.fam, fresh.item)).uncommitted === 0) {
            left = await removeNow(fresh.fam, fresh.item, { keepBranch: false, force: false });
            removed = true;
          }
        }
        await refresh(fam.root);
        return { merged: true, into: p.into, branch: p.branch, commits: p.count, fastForward, ...(removed ? { removed } : {}), ...(left ? { left } : {}) };
      });
    },

    resolve(dir, opts = {}) {
      return change(async () => {
        const { fam, item } = await worktree(dir);
        // Resolving brings the folder to the front, and a folder made outside the app is only ever opened by the
        // person saying yes to it. This must not become a way round that question.
        if (!item.known) throw new Error("Open this worktree first, then merge.");
        const p = await preview(fam, item, opts?.into);
        if (busyAt(item.path)) throw new Error("A chat is still working in this worktree. Wait for it to finish, or stop it.");
        if (await merging(item.top)) throw new Error("This worktree is already in the middle of a merge. Finish it or abort it in Changes.");
        if (p.uncommitted > 0) throw new Error("This worktree has uncommitted changes. Commit them first, so they cannot get mixed up with the merge.");
        let conflicts: string[] = [];
        try {
          await git(item.top, ["merge", "--no-edit", "-m", `Merge branch '${p.into}' into ${p.branch}`, `refs/heads/${p.into}`], { timeout: COMMIT_TIMEOUT });
        } catch (err) {
          conflicts = await unmerged(item.top);
          if (!conflicts.length) throw err;
        }
        app.hooks.emit("edited", item.path, "");
        const opened = await app.openProject(item.path, true);
        if (!("ok" in opened)) throw new Error("error" in opened ? opened.error : "Could not open the worktree");
        let chat: string | undefined;
        if (conflicts.length && opts?.agent === true && current() === item.path) {
          const text = [
            `I started merging \`${p.into}\` into this branch (\`${p.branch}\`) and git stopped on conflicts in:`,
            ...conflicts.slice(0, 40).map((f) => `- ${f}`),
            "",
            `Resolve them so that both sides' changes keep working: read each file, fix the conflict markers, and check nothing else broke. Then stage the files and finish the merge with \`git commit --no-edit\`. Do not abort the merge and do not discard either side wholesale.`,
          ].join("\n");
          const target = item.chats[0]?.id;
          const sent = (await app.call("app", "send", [{ text, images: [], ...(target ? { chat: target } : {}) }])) as { chat?: string; error?: string };
          if (!sent.chat) throw new Error(sent.error ?? "The message could not be sent");
          chat = sent.chat;
        }
        await refresh(fam.root);
        return { conflicts, chat };
      });
    },

    async pullRequest(dir) {
      const { fam, item } = await find(dir);
      if (item.missing) throw new Error("The folder of this worktree is gone. Restore it first.");
      const done = await pushForPullRequest(item.top, item.base);
      await refresh(fam.root);
      return done;
    },

    async removal(dir) {
      const { fam, item } = await worktree(dir);
      return removalOf(fam, item);
    },

    remove(dir, opts) {
      return change(async () => {
        const { fam, item } = await worktree(dir);
        const keepBranch = opts?.keepBranch !== false;
        const check = await removalOf(fam, item);
        if (check.busy) throw new Error("A chat is still working in this worktree. Stop it first.");
        // Uncommitted files die with the folder either way; commits only when the branch goes too.
        if ((check.uncommitted > 0 || (!keepBranch && check.commits > 0)) && opts?.force !== true) return { blocked: check };
        const left = await removeNow(fam, item, { keepBranch, force: check.uncommitted > 0 });
        await refresh(fam.root);
        return { ok: true as const, ...(left ? { left } : {}) };
      });
    },

    restore(dir) {
      return change(async () => {
        const { fam, item } = await worktree(dir);
        if (holds(item.top)) throw new Error("That folder is still there");
        if (!item.branch || !(await exists(fam.root, `refs/heads/${item.branch}`))) throw new Error("Its branch is gone too, so there is nothing to restore it from");
        // Nothing may be writing there while the folder is put back.
        await app.endSession(item.path);
        let moved: string | undefined;
        if (!(await clearEmpty(item.top))) {
          // Not ours to delete: whatever was written there since goes next door.
          let to = `${item.top}.leftover`;
          for (let n = 2; fs.existsSync(to); n++) to = `${item.top}.leftover-${n}`;
          await whenLetGo(() => fsp.rename(item.top, to));
          moved = to;
        }
        const listed = fam.listed.find((w) => sameReal(w.top, item.top));
        if (listed) await git(fam.root, ["worktree", "remove", "--", said(listed)]);
        await fsp.mkdir(path.dirname(item.top), { recursive: true });
        await git(fam.root, ["worktree", "add", "--", item.top, item.branch], { timeout: ADD_TIMEOUT });
        await refresh(fam.root);
        return moved ? { moved } : {};
      });
    },

    forget(dir) {
      return change(async () => {
        const { fam, item } = await worktree(dir);
        // Only ever for a folder that is really gone: this must not become a way to lose work.
        if (holds(item.top)) throw new Error("That folder is still there. Remove the worktree instead.");
        await app.endSession(item.path);
        const listed = fam.listed.find((w) => sameReal(w.top, item.top));
        if (listed) await dropRecord(fam, listed);
        app.store.forget(item.path);
        unseen.delete(item.path);
        await refresh(fam.root);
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

/**
 * Pushes the branch checked out at `top` and says where a pull request for it is opened. This is the whole of
 * "Create pull request" for a worktree; a fuller pull-request flow can call it for the push and take over from there.
 */
export async function pushForPullRequest(top: string, base?: string): Promise<{ url: string | null; remote: string; branch: string; base: string }> {
  const text = async (args: string[], opts: Partial<RunOptions> = {}): Promise<string> => (await run(args, { cwd: top, ...opts })).stdout.toString("utf8");
  const quiet = (args: string[]): Promise<string> => text(args).then((s) => s, () => "");
  const status = parseStatus(await text(["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=no"]));
  if (!status.branch) throw new Error("This worktree is not on a branch. Create one for your changes first.");
  if (!status.head) throw new Error("There is nothing to push yet: make a first commit");
  const urls = new Map<string, string>();
  // The address as it was written down, which is what says whether this is GitHub; "remote -v" would show it
  // after any rewriting the owner set up for fetching.
  for (const line of (await quiet(["config", "--get-regexp", "^remote\\..*\\.url$"])).split("\n")) {
    const m = /^remote\.(.+)\.url (.+)$/.exec(line);
    if (m && !urls.has(m[1]!)) urls.set(m[1]!, m[2]!);
  }
  const names = [...urls.keys()];
  const upstreamRemote = status.upstream ? names.filter((n) => status.upstream!.startsWith(`${n}/`)).sort((a, b) => b.length - a.length)[0] : undefined;
  const remote = upstreamRemote ?? (urls.has("origin") ? "origin" : names[0]);
  if (!remote) throw new Error("This repository has no remote yet. Add one in a terminal: git remote add origin <address>");
  let into = base;
  if (!into) {
    const pointed = (await quiet(["symbolic-ref", "--quiet", "--short", `refs/remotes/${remote}/HEAD`])).trim();
    into = pointed.startsWith(`${remote}/`) ? pointed.slice(remote.length + 1) : "main";
  }
  if (into === status.branch) throw new Error(`This worktree is on ${into}, the branch pull requests go into. Create a branch for your changes first.`);
  if (!status.upstream || status.ahead > 0) await text(["push", "--set-upstream", remote, `refs/heads/${status.branch}:refs/heads/${status.branch}`], { timeout: NETWORK_TIMEOUT });
  const github = parseGithub(urls.get(remote) ?? "");
  return { url: github ? compareUrl(github, into, status.branch) : null, remote, branch: status.branch, base: into };
}
