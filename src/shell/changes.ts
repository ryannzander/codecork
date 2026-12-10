/**
 * The Changes view in the sidebar: what git sees in the open project, and the
 * things most people do with it (stage, commit, switch branch, push, pull,
 * open a pull request). Nothing here runs git: it all goes through the host's
 * "git" service, which also pushes a fresh status whenever it changes.
 *
 * Registering is cheap (a rail button, the commands, one status request for
 * the badge); the view itself is built the first time it is shown.
 */
import type { GitApi, GitBranch, GitCommit, GitFile, GitStatus } from "../host/services/git";
import { register } from "./commands";
import { ago, baseName, dirName, Emitter, fuzzy, h, iconBtn } from "./dom";
import { icons } from "./icons";
import { ask, confirm, menu, popover, toast, type MenuItem } from "./menu";
import { refreshRail, registerRailView, showRailView } from "./rail";
import { app, connection, on, online, reconnected, service } from "./rpc";
import { mod, projectChanged, projectKey, save, saved, state } from "./store";
import { openDiff, openFile, openTerminal } from "./workspace";

const git = service<GitApi>("git");

const LETTER: Record<GitFile["status"], string> = { modified: "M", added: "A", deleted: "D", renamed: "R", untracked: "U", conflicted: "!" };
const WORD: Record<GitFile["status"], string> = { modified: "Modified", added: "Added", deleted: "Deleted", renamed: "Renamed", untracked: "New, not tracked yet", conflicted: "Has conflicts" };
/** Past this many, a list says how many more there are instead of drawing them. */
const MAX_ROWS = 400;
const POLL = 4000;

/** Null until the host has answered for the open project. */
let status: GitStatus | null = null;
let commits: GitCommit[] = [];
let logKey = "";
let logProblem = "";
let message = "";
let count = 0;
let loadSeq = 0;
let lastRefresh = 0;
let refreshTimer: number | undefined;
/** What is running: "sync" (anything that talks to the remote), "commit", "draft", "branch", "init". */
const busy = new Map<string, string>();
/** Rows with a stage, unstage or discard on its way. */
const pending = new Set<string>();
const updated = new Emitter<void>();
let view: View | null = null;

interface View {
  el: HTMLElement;
  chip: HTMLButtonElement;
  focusMessage(): void;
  setMessage(text: string): void;
  shown(): void;
}

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? "" : "s"}`;
const rowKey = (f: GitFile): string => `${f.staged ? "s" : "w"}:${f.path}`;
const inRepo = (): boolean => !!state.project && !!status?.repo;

// ---- telling the user ---------------------------------------------------------------

/** One line goes in a toast. Anything with commands to run gets a dialog they can be copied from. */
function explain(text: string): void {
  const [first = "", ...rest] = text.split("\n");
  if (rest.length === 0) {
    toast(first, { bad: true, ms: 6000 });
    return;
  }
  const commands = rest.join("\n");
  const close = (): void => backdrop.remove();
  const ok = h("button", { type: "button", class: "btn primary", onclick: close }, "OK");
  const box = h(
    "div",
    { class: "dialog small", role: "alertdialog", "aria-modal": "true", "aria-label": "Git needs something first" },
    h("div", { class: "dialog-title" }, "Git needs something first"),
    h("div", { class: "dialog-text" }, first),
    h("pre", { class: "ch-cmd" }, commands),
    h(
      "div",
      { class: "dialog-foot" },
      h("button", { type: "button", class: "btn", onclick: () => void copy(commands, "Commands copied") }, "Copy"),
      h(
        "button",
        {
          type: "button",
          class: "btn",
          onclick: () => {
            close();
            openTerminal();
          },
        },
        "Open a terminal",
      ),
      ok,
    ),
  );
  const backdrop = h("div", { class: "backdrop", onpointerdown: (e: PointerEvent) => e.target === backdrop && close() }, box);
  box.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Escape") close();
  });
  document.body.append(backdrop);
  ok.focus();
}

async function copy(text: string, done: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast(done);
  } catch {
    toast("Could not reach the clipboard", { bad: true });
  }
}

/** Runs one thing of a kind at a time, with its spinner; failures are explained. Null means it did not happen. */
async function attempt<T>(key: string, label: string, fn: () => Promise<T>): Promise<{ value: T } | null> {
  if (busy.has(key)) return null;
  busy.set(key, label);
  updated.emit();
  try {
    return { value: await fn() };
  } catch (err) {
    const text = (err as Error).message;
    // The one failure with an obvious next step.
    if (text.startsWith("Cannot fast-forward")) toast(text, { bad: true, ms: 12000, action: "Rebase", run: () => void pull(true) });
    else explain(text);
    return null;
  } finally {
    busy.delete(key);
    updated.emit();
  }
}

// ---- status ---------------------------------------------------------------------------

function setStatus(next: GitStatus | null): void {
  status = next;
  const n = next ? new Set(next.files.map((f) => f.path)).size : 0;
  if (n !== count) {
    count = n;
    refreshRail();
  }
  if (view) void loadLog();
  updated.emit();
}

async function load(force = false): Promise<void> {
  const project = state.project?.path;
  const seq = ++loadSeq;
  if (!project) {
    setStatus(null);
    return;
  }
  lastRefresh = Date.now();
  const mine = (): boolean => seq === loadSeq && state.project?.path === project;
  try {
    const next = await (force ? git.refresh() : git.status());
    if (mine()) setStatus(next);
  } catch (err) {
    if (!mine()) return;
    setStatus({ repo: false, problem: "error", detail: (err as Error).message, branch: null, detached: false, head: null, upstream: null, ahead: 0, behind: 0, remote: null, defaultBranch: null, merging: false, rebasing: false, files: [] });
  }
}

/** The last commits, fetched again only when the branch or its tip moved. */
async function loadLog(): Promise<void> {
  const s = status;
  const key = s?.repo && s.head ? `${state.project?.path}|${s.head}|${s.branch}|${s.upstream}|${s.ahead}` : "";
  if (key === logKey) return;
  logKey = key;
  if (!key) {
    commits = [];
    logProblem = "";
    updated.emit();
    return;
  }
  try {
    const list = await git.log(20);
    if (logKey !== key) return;
    commits = list;
    logProblem = "";
  } catch (err) {
    if (logKey !== key) return;
    commits = [];
    logProblem = (err as Error).message;
  }
  updated.emit();
}

/** Asks the host to look again, at most once a second however many things ask. */
function refreshSoon(): void {
  if (!state.project || refreshTimer !== undefined) return;
  refreshTimer = window.setTimeout(
    () => {
      refreshTimer = undefined;
      if (!state.project) return;
      lastRefresh = Date.now();
      void git.refresh().catch(() => undefined);
    },
    Math.max(0, 1000 - (Date.now() - lastRefresh)),
  );
}

// ---- actions ----------------------------------------------------------------------------

async function push(): Promise<void> {
  const before = status;
  const r = await attempt("sync", "Pushing…", () => git.push());
  if (!r) return;
  const { published, branch, remote } = r.value;
  toast(published ? `Published ${branch} to ${remote}` : before?.ahead ? `Pushed ${plural(before.ahead, "commit")} to ${before.upstream ?? remote}` : `${before?.upstream ?? remote} is already up to date`);
}

async function pull(rebase = false): Promise<void> {
  const before = status?.head;
  const r = await attempt("sync", "Pulling…", async () => {
    await git.pull({ rebase });
    return git.status();
  });
  if (r) toast(r.value.head === before ? "Already up to date" : `Pulled from ${r.value.upstream ?? "the remote"}`);
}

async function sync(): Promise<void> {
  if (!status?.repo) return;
  if (!status.upstream) {
    await push();
    return;
  }
  const r = await attempt("sync", "Syncing…", async () => {
    await git.pull();
    const now = await git.status();
    if (now.ahead > 0) await git.push();
    return now;
  });
  if (r) toast(`In sync with ${r.value.upstream ?? "the remote"}`);
}

async function fetchRemote(): Promise<void> {
  const r = await attempt("sync", "Fetching…", async () => {
    await git.fetch();
    return git.status();
  });
  if (!r) return;
  const s = r.value;
  toast(s.behind ? `${plural(s.behind, "new commit")} on ${s.upstream}` : s.upstream ? `Nothing new on ${s.upstream}` : `Fetched from ${s.remote}`);
}

const canPr = (): boolean => !!status?.repo && !!status.github && !!status.branch && !!status.head && !!status.remote && status.branch !== (status.defaultBranch ?? "main");

/**
 * Where the pull request part of the app plugs in: a row of its own under the commit box (the branch's pull
 * request), what "Create pull request" does, and whether the branch already has one.
 */
export const changesSlots: { row?: () => HTMLElement; createPr?: () => void; hasPr?: () => boolean } = {};

/** Draws the view again after something outside it changed (what the slots above answer). */
export function redrawChanges(): void {
  updated.emit();
}

async function pullRequest(): Promise<void> {
  if (changesSlots.createPr) {
    changesSlots.createPr();
    return;
  }
  const r = await attempt("sync", "Preparing…", () => git.pullRequest());
  if (!r) return;
  const { url } = r.value;
  // A browser tab has no host to open links for it.
  if (state.desktop) void app.openExternal(url);
  else window.open(url, "_blank", "noopener,noreferrer");
  toast("Opening the pull request page on GitHub", { action: "Copy link", run: () => void copy(url, "Link copied") });
}

async function commit(opts: { amend?: boolean; push?: boolean } = {}): Promise<void> {
  const s = status;
  if (!s?.repo) return;
  const text = message.trim();
  const conflicts = s.files.filter((f) => f.status === "conflicted").length;
  if (s.rebasing) {
    toast("A rebase is in progress. Continue or abort it first.", { bad: true });
    return;
  }
  if (conflicts) {
    toast(`${plural(conflicts, "file")} still ${conflicts === 1 ? "has" : "have"} conflicts. Fix and stage ${conflicts === 1 ? "it" : "them"} first.`, { bad: true, ms: 6000 });
    return;
  }
  if (!opts.amend && s.files.length === 0) {
    toast("Nothing to commit: the working tree is clean");
    return;
  }
  if (!opts.amend && !text) {
    showRailView("changes");
    view?.focusMessage();
    toast("Write a commit message first");
    return;
  }
  if (opts.amend) {
    if (!s.head) {
      toast("There is no commit to amend yet");
      return;
    }
    // Rewriting a commit that others may already have needs a second thought.
    if (s.upstream && s.ahead === 0 && !(await confirm("Amend a commit that is already pushed?", "The last commit is on the remote. Amending rewrites it, and the next push will be refused until you force it from a terminal.", "Amend anyway"))) return;
  }
  // Like most git tools: with nothing staged, a commit takes every change.
  const all = !s.files.some((f) => f.staged) && s.files.length > 0;
  const r = await attempt("commit", "Committing…", () => git.commit(text, { amend: opts.amend, all }));
  if (!r) return;
  setMessage("");
  toast(`${opts.amend ? "Amended" : "Committed"} ${r.value.short} · ${r.value.subject}`);
  if (opts.push) await push();
}

function setMessage(text: string): void {
  message = text;
  save(projectKey("changes.msg"), text || null);
  view?.setMessage(text);
}

async function draft(): Promise<void> {
  if (busy.has("draft") || !status?.repo) return;
  if (status.files.length === 0) {
    toast("There are no changes to describe yet");
    return;
  }
  const replace = (): Promise<boolean> => confirm("Replace your message?", "The draft will take the place of what you have written.", "Replace");
  const before = message;
  if (before.trim() && !(await replace())) return;
  const r = await attempt("draft", "Drafting…", () => git.suggestMessage());
  if (!r) return;
  // Typed while waiting: that text is theirs, ask before taking it away.
  if (message !== before && message.trim() && !(await replace())) return;
  setMessage(r.value);
  view?.focusMessage();
}

async function init(): Promise<void> {
  const r = await attempt("init", "Creating…", () => git.init());
  if (r) toast("Repository created. Look over the files, then make your first commit.");
}

/** Marks rows as on their way while a stage, unstage or discard runs. */
async function fileOp(files: GitFile[], fn: () => Promise<unknown>): Promise<boolean> {
  const keys = files.map(rowKey);
  for (const k of keys) pending.add(k);
  updated.emit();
  try {
    await fn();
    return true;
  } catch (err) {
    explain((err as Error).message);
    return false;
  } finally {
    for (const k of keys) pending.delete(k);
    updated.emit();
  }
}

/** A staged rename is two paths as far as the index goes: the new one and the one it left. */
const pathsOf = (files: GitFile[]): string[] => files.flatMap((f) => (f.staged && f.from && !f.from.startsWith("../") ? [f.path, f.from] : [f.path]));

const stage = (files: GitFile[]): Promise<boolean> => fileOp(files, () => git.stage(pathsOf(files)));
const unstage = (files: GitFile[]): Promise<boolean> => fileOp(files, () => git.unstage(pathsOf(files)));

async function discard(files: GitFile[]): Promise<void> {
  if (files.length === 0) return;
  const fresh = files.filter((f) => f.status === "untracked").length;
  const one = files.length === 1 ? files[0]! : null;
  const title = one ? (fresh ? `Delete ${baseName(one.path.replace(/\/$/, ""))}?` : `Discard changes to ${baseName(one.path)}?`) : `Discard ${plural(files.length, "change")}?`;
  const detail = one
    ? fresh
      ? "Git has never seen this file, so there is no copy to bring it back from."
      : "The file goes back to how it was. This cannot be undone."
    : `${fresh ? `${plural(fresh, "new file")} will be deleted${fresh < files.length ? ", the rest go" : ""}` : "Every file goes"}${fresh === files.length ? "" : " back to how it was"}. This cannot be undone.`;
  if (!(await confirm(title, detail, fresh === files.length ? "Delete" : "Discard"))) return;
  await fileOp(files, () => git.discard(files.map((f) => f.path)));
}

/** Opens the comparison with the last commit. New files compare against nothing; deleted ones show what was there. */
async function openChange(f: GitFile): Promise<void> {
  if (f.path.endsWith("/")) {
    toast("That is a folder of new files. Open them from the Files view.");
    return;
  }
  const twins = status?.files.filter((x) => x.path === f.path) ?? [f];
  const isNew = twins.some((x) => x.status === "untracked" || x.status === "added");
  const from = twins.find((x) => x.from && !x.from.startsWith("../"))?.from;
  let before: string | null = "";
  if (!isNew) {
    try {
      before = await git.original(from ?? f.path);
    } catch (err) {
      explain((err as Error).message);
      return;
    }
    if (before === null) {
      if (f.status === "deleted") toast("That file is binary or too large to show");
      else {
        toast("That file is binary or too large to compare, so here it is as it stands");
        openFile(f.path);
      }
      return;
    }
  }
  openDiff(f.path, before);
}

// ---- branches -----------------------------------------------------------------------------

const tidyBranch = (text: string): string => text.trim().replace(/\s+/g, "-");

function branchProblem(text: string): string | null {
  const name = tidyBranch(text);
  if (/^[-/.]|[~^:?*[\\\x00-\x1f\x7f]|\.\.|@\{|\/\/|[/.]$|\.lock$|^@$/.test(name)) return "Use letters, numbers, dashes and slashes, like feature/login";
  if (name.length > 200) return "That name is too long";
  return null;
}

async function createBranch(name: string): Promise<void> {
  const r = await attempt("branch", "Creating…", () => git.createBranch(name, { checkout: true }));
  if (r) toast(`On a new branch: ${name}${status?.files.length ? ". Your changes came along." : ""}`);
}

async function newBranch(suggested = ""): Promise<void> {
  const name = await ask({ title: "New branch", value: suggested, placeholder: "feature/my-change", ok: "Create branch", check: branchProblem });
  if (name) await createBranch(tidyBranch(name));
}

async function switchTo(name: string): Promise<void> {
  const r = await attempt("branch", "Switching…", () => git.checkout(name));
  if (r) toast(`Switched to ${status?.branch ?? name}`);
}

/** The branch chooser: type to filter, Enter to switch, or create a branch from what was typed. */
async function openBranchMenu(anchor: HTMLElement): Promise<void> {
  if (!status?.repo) return;
  let branches: GitBranch[];
  try {
    branches = await git.branches();
  } catch (err) {
    explain((err as Error).message);
    return;
  }
  const locals = branches.filter((b) => !b.remote);
  const localNames = new Set(locals.map((b) => b.name));
  // A remote branch that has a local one of the same name would only be listed twice.
  const remotes = branches.filter((b) => b.remote && !localNames.has(b.name.slice(b.name.indexOf("/") + 1)));
  const input = h("input", { type: "text", class: "ch-filter", placeholder: "Find or create a branch", spellcheck: "false", "aria-label": "Find or create a branch" });
  const list = h("div", { class: "menu ch-branches", role: "listbox", "aria-label": "Branches" });
  let entries: { el: HTMLButtonElement; run: () => void }[] = [];
  let pick = 0;
  let close = (): void => undefined;

  const mark = (): void => {
    entries.forEach((e, i) => {
      e.el.classList.toggle("on", i === pick);
      e.el.setAttribute("aria-selected", String(i === pick));
    });
    entries[pick]?.el.scrollIntoView({ block: "nearest" });
  };

  const draw = (): void => {
    const q = input.value.trim();
    const rank = (items: GitBranch[]): GitBranch[] =>
      q
        ? items
            .map((b) => ({ b, score: fuzzy(q, b.name) }))
            .filter((x) => x.score >= 0)
            .sort((a, b) => b.score - a.score)
            .map((x) => x.b)
        : [...items].sort((a, b) => Number(b.current) - Number(a.current));
    entries = [];
    const nodes: HTMLElement[] = [];
    const add = (icon: string, label: string, detail: string, current: boolean, run: () => void): void => {
      const el = h(
        "button",
        { type: "button", class: "item", role: "option", title: label, onclick: () => {
          close();
          run();
        } },
        h("i", { class: "ic", html: icon }),
        h("span", { class: "text" }, h("span", { class: "label" }, label)),
        detail ? h("kbd", {}, detail) : null,
        current ? h("i", { class: "tick", html: icons.check }) : null,
      );
      entries.push({ el, run });
      nodes.push(el);
    };
    const track = (b: GitBranch): string => (b.gone ? "remote gone" : [b.behind ? `↓${b.behind}` : "", b.ahead ? `↑${b.ahead}` : ""].filter(Boolean).join(" ") || ago(b.date));
    if (!q) add(icons.plus, "New branch…", "", false, () => void newBranch());
    for (const b of rank(locals)) add(icons.branch, b.name, track(b), b.current, () => (b.current ? undefined : void switchTo(b.name)));
    const far = rank(remotes);
    if (far.length) nodes.push(h("div", { class: "cap" }, "On the remote"));
    for (const b of far) add(icons.cloud, b.name, ago(b.date), false, () => void switchTo(b.name));
    const wanted = tidyBranch(q);
    if (q && !branches.some((b) => b.name === wanted)) {
      if (branchProblem(q)) nodes.push(h("div", { class: "empty" }, "That cannot be a branch name"));
      else add(icons.plus, `Create branch “${wanted}”`, "", false, () => void createBranch(wanted));
    }
    if (nodes.length === 0) nodes.push(h("div", { class: "empty" }, "No branches yet"));
    pick = Math.min(pick, Math.max(0, entries.length - 1));
    list.replaceChildren(...nodes);
    mark();
  };

  input.addEventListener("input", () => {
    pick = 0;
    draw();
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (entries.length) pick = (pick + (e.key === "ArrowDown" ? 1 : entries.length - 1)) % entries.length;
      mark();
    } else if (e.key === "Enter") {
      e.preventDefault();
      const chosen = entries[pick];
      if (chosen) {
        close();
        chosen.run();
      }
    }
  });
  list.addEventListener("pointermove", (e) => {
    const at = entries.findIndex((x) => x.el.contains(e.target as Node));
    if (at >= 0 && at !== pick) {
      pick = at;
      mark();
    }
  });
  draw();
  // The current branch starts selected, so Enter on an untouched list changes nothing.
  pick = Math.max(0, entries.findIndex((e) => e.el.querySelector(".tick")));
  close = popover(anchor, h("div", { class: "ch-branch-pop" }, input, list));
  mark();
  input.focus();
}

// ---- the view ---------------------------------------------------------------------------------

function spinner(): HTMLElement {
  return h("i", { class: "spin" });
}

function create(): View {
  const chip = h("button", { type: "button", class: "ch-branch", onclick: () => void openBranchMenu(chip) });
  const syncBtn = h("button", { type: "button", class: "ch-sync" });
  const moreBtn = iconBtn(icons.more, "More git actions", () => openMore());
  const head = h("div", { class: "ch-head" }, chip, syncBtn, moreBtn);
  const banner = h("div", { class: "ch-banner", hidden: true });

  const textarea = h("textarea", { class: "ch-msg", rows: "1", "aria-label": "Commit message", spellcheck: "true" });
  const draftBtn = h("button", { type: "button", class: "icon-btn ch-draft", onclick: () => void draft() });
  const commitBtn = h("button", { type: "button", class: "ch-commit", onclick: () => void commit() });
  const commitMore = h("button", { type: "button", class: "ch-commit-more", title: "More ways to commit", "aria-label": "More ways to commit", "aria-haspopup": "menu", html: icons.chevron });
  const box = h("div", { class: "ch-box" }, textarea, h("div", { class: "ch-box-row" }, draftBtn, h("span", { class: "ch-grow" }), h("div", { class: "ch-split" }, commitBtn, commitMore)));
  const prBtn = h("button", { type: "button", class: "ch-pr", onclick: () => void pullRequest() });
  const scroll = h("div", { class: "ch-scroll" });
  const el = h("div", { class: "changes" }, head, banner, box, prBtn, scroll);
  const prRow = changesSlots.row?.();
  if (prRow) prBtn.after(prRow);

  let logOpen = saved("changes.log", true);
  let drawn = "";

  const grow = (): void => {
    textarea.style.height = "auto";
    textarea.style.height = `${Math.min(200, Math.max(22, textarea.scrollHeight))}px`;
  };

  message = saved(projectKey("changes.msg"), "");
  textarea.value = message;
  textarea.addEventListener("input", () => {
    message = textarea.value;
    save(projectKey("changes.msg"), message || null);
    grow();
  });
  textarea.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      e.stopPropagation();
      void commit({ push: e.shiftKey });
    }
  });

  commitMore.addEventListener("click", () => {
    const s = status;
    if (!s?.repo) return;
    const pushable = !!s.remote && !!s.branch;
    menu(
      commitMore,
      [
        { label: "Commit", icon: icons.check, hint: `${mod()}↵`, disabled: s.files.length === 0, run: () => void commit() },
        { label: "Commit and push", icon: icons.up, disabled: s.files.length === 0 || !pushable, run: () => void commit({ push: true }) },
        { sep: true },
        { label: "Amend the last commit", detail: message.trim() ? "Adds these changes and replaces its message" : "Adds these changes, keeps its message", icon: icons.pencil, disabled: !s.head, run: () => void commit({ amend: true }) },
      ],
      { align: "right" },
    );
  });

  function openMore(): void {
    const s = status;
    if (!s?.repo) return;
    const items: MenuItem[] = [
      { label: "Fetch", icon: icons.download, disabled: !s.remote, run: () => void fetchRemote() },
      { label: "Pull", icon: icons.down, hint: s.behind ? `↓${s.behind}` : undefined, disabled: !s.upstream, run: () => void pull() },
      { label: s.upstream || !s.remote ? "Push" : "Publish branch", icon: icons.up, hint: s.ahead ? `↑${s.ahead}` : undefined, disabled: !s.remote || !s.head || !s.branch, run: () => void push() },
      { label: "Sync", detail: "Pull, then push", icon: icons.sync, disabled: !s.upstream, run: () => void sync() },
      { sep: true },
      { label: "Stash changes", detail: "Put them away for later", icon: icons.box, disabled: s.files.length === 0, run: () => void stash() },
      { label: "Bring back stashed changes", icon: icons.undo, disabled: !s.head, run: () => void stashPop() },
      { sep: true },
    ];
    if (canPr()) items.push({ label: "Create pull request", icon: icons.pullRequest, run: () => void pullRequest() });
    items.push({ label: "Refresh", icon: icons.reload, run: () => void load(true) });
    menu(moreBtn, items, { align: "right" });
  }

  async function stash(): Promise<void> {
    const r = await attempt("commit", "Stashing…", () => git.stash());
    if (r) toast(r.value ? "Changes put away. Bring them back from the same menu." : "There was nothing to put away");
  }

  async function stashPop(): Promise<void> {
    const r = await attempt("commit", "Restoring…", () => git.stashPop());
    if (r) toast("Stashed changes are back");
  }

  // ---- header ----

  function renderHead(s: GitStatus): void {
    const switching = busy.get("branch");
    const name = s.branch ?? (s.rebaseBranch ? `${s.rebaseBranch} (rebasing)` : s.head ? `detached at ${s.head}` : "no branch");
    chip.replaceChildren(switching ? spinner() : h("i", { html: s.detached ? icons.commit : icons.branch }), h("span", {}, switching ?? name), h("i", { class: "ch-caret", html: icons.chevron }));
    chip.title = s.rebasing ? "A rebase is in progress. Continue or abort it below." : s.detached ? "Not on a branch. Click to switch to one or create one here." : `On ${name}${s.upstream ? `, following ${s.upstream}` : ""}. Click to switch or create a branch.`;
    chip.setAttribute("aria-label", chip.title);

    const working = busy.get("sync");
    const plan = syncPlan(s);
    syncBtn.hidden = !plan && !working;
    syncBtn.disabled = !!working;
    if (working) {
      syncBtn.replaceChildren(spinner(), h("span", {}, working));
      syncBtn.title = working;
    } else if (plan) {
      syncBtn.replaceChildren(h("i", { html: plan.icon }));
      if (plan.label) syncBtn.append(h("span", {}, plan.label));
      syncBtn.title = plan.title;
      syncBtn.onclick = plan.run;
    }
    syncBtn.setAttribute("aria-label", syncBtn.title);
    syncBtn.classList.toggle("bare", !working && !plan?.label);
    syncBtn.classList.toggle("attn", !working && !!plan?.attn);
  }

  function syncPlan(s: GitStatus): { icon: string; label: string; title: string; attn?: boolean; run: () => void } | null {
    if (!s.remote || !s.branch || !s.head) return null;
    if (!s.upstream) return { icon: icons.up, label: "Publish", title: `Push ${s.branch} to ${s.remote} for the first time`, run: () => void push() };
    if (s.ahead && s.behind) return { icon: icons.sync, label: `${s.behind}↓ ${s.ahead}↑`, title: `Sync: pull ${plural(s.behind, "commit")}, then push ${s.ahead}`, attn: true, run: () => void sync() };
    if (s.behind) return { icon: icons.down, label: `Pull ${s.behind}`, title: `Pull ${plural(s.behind, "commit")} from ${s.upstream}`, attn: true, run: () => void pull() };
    if (s.ahead) return { icon: icons.up, label: `Push ${s.ahead}`, title: `Push ${plural(s.ahead, "commit")} to ${s.upstream}`, attn: true, run: () => void push() };
    return { icon: icons.sync, label: "", title: `Up to date with ${s.upstream}. Click to fetch.`, run: () => void fetchRemote() };
  }

  function renderBanner(s: GitStatus): void {
    banner.hidden = !s.merging && !s.rebasing;
    if (banner.hidden) return;
    const what = s.rebasing ? "Rebase" : "Merge";
    const conflicts = s.files.filter((f) => f.status === "conflicted").length;
    const working = busy.has("commit");
    banner.replaceChildren(
      h("i", { html: icons.warn }),
      h("span", {}, conflicts ? `${what} in progress. ${plural(conflicts, "file")} ${conflicts === 1 ? "has" : "have"} conflicts: fix ${conflicts === 1 ? "it" : "them"}, then stage.` : `${what} in progress. Everything is resolved.`),
      h("button", { type: "button", class: "btn", disabled: working || conflicts > 0, title: conflicts ? "Resolve the conflicts first" : `Finish the ${what.toLowerCase()}`, onclick: () => void attempt("commit", "Continuing…", () => git.resume()).then((r) => r && toast(`${what} finished`)) }, "Continue"),
      h(
        "button",
        {
          type: "button",
          class: "btn",
          disabled: working,
          title: `Go back to how things were before the ${what.toLowerCase()}`,
          onclick: () =>
            void confirm(`Abort the ${what.toLowerCase()}?`, "Everything goes back to how it was before it started. Conflict fixes you made are lost.", "Abort").then((yes) => {
              if (yes) void attempt("commit", "Aborting…", () => git.abort()).then((r) => r && toast(`${what} aborted`));
            }),
        },
        "Abort",
      ),
    );
  }

  // ---- commit box ----

  function renderBox(s: GitStatus): void {
    const paths = new Set(s.files.map((f) => f.path)).size;
    const staged = new Set(s.files.filter((f) => f.staged).map((f) => f.path)).size;
    const working = busy.get("commit");
    const keys = `${mod()}↵`;
    textarea.placeholder = s.merging ? "Message for the merge (optional)" : `Message (${keys} to commit)`;
    // A rebase makes its own commits: the banner's Continue is the way forward.
    commitBtn.disabled = !!working || paths === 0 || s.rebasing;
    commitMore.disabled = !!working || s.rebasing;
    if (working) commitBtn.replaceChildren(spinner(), h("span", {}, working));
    else if (staged) commitBtn.replaceChildren(h("span", {}, `Commit ${staged} staged ${staged === 1 ? "file" : "files"}`));
    else if (paths) commitBtn.replaceChildren(h("span", {}, `Commit all (${paths}${s.truncated ? "+" : ""} ${paths === 1 ? "file" : "files"})`));
    else commitBtn.replaceChildren(h("span", {}, "Commit"));
    commitBtn.title = s.rebasing
      ? "A rebase is in progress: continue or abort it first"
      : staged
        ? `Commit the ${plural(staged, "staged file")}${paths > staged ? "; the other changes stay as they are" : ""}  ${keys}`
        : paths
          ? `Nothing is staged, so this commits every change (${plural(paths, "file")})  ${keys}`
          : "There are no changes to commit";
    commitBtn.setAttribute("aria-label", commitBtn.title);

    const drafting = busy.has("draft");
    draftBtn.disabled = drafting;
    draftBtn.classList.toggle("busy", drafting);
    draftBtn.innerHTML = drafting ? "" : icons.sparkle;
    if (drafting) draftBtn.append(spinner());
    draftBtn.title = drafting ? "Drafting a message…" : "Draft a message from the changes";
    draftBtn.setAttribute("aria-label", draftBtn.title);

    const preparing = busy.get("sync");
    prBtn.hidden = !canPr() || !!changesSlots.hasPr?.();
    prBtn.disabled = !!preparing;
    prBtn.replaceChildren(h("i", { html: icons.pullRequest }), h("span", {}, "Create pull request"));
    if (!changesSlots.createPr) prBtn.append(h("i", { class: "ch-out", html: icons.external }));
    prBtn.title = `Open a pull request for ${s.branch} into ${s.defaultBranch ?? "main"} on GitHub${!s.upstream || s.ahead ? " (pushes the branch first)" : ""}`;
  }

  // ---- the lists ----

  function fileMenu(f: GitFile, at: HTMLElement | { x: number; y: number }): void {
    const gone = f.status === "deleted";
    menu(at, [
      { label: "Open changes", icon: icons.diff, run: () => void openChange(f) },
      { label: "Open file", icon: icons.file, disabled: gone || f.path.endsWith("/"), run: () => openFile(f.path) },
      { sep: true },
      f.staged ? { label: "Unstage", icon: icons.minus, run: () => void unstage([f]) } : { label: "Stage", icon: icons.plus, run: () => void stage([f]) },
      ...(f.staged ? [] : [{ label: f.status === "untracked" ? "Delete…" : "Discard changes…", icon: icons.undo, danger: true, run: () => void discard([f]) }]),
      { sep: true },
      { label: "Copy path", icon: icons.copy, run: () => void copy(f.path, "Path copied") },
    ]);
  }

  function fileRow(f: GitFile): HTMLElement {
    const key = rowKey(f);
    const clean = f.path.replace(/\/$/, "");
    const folder = f.path.endsWith("/");
    const gone = f.status === "deleted";
    const main = h(
      "button",
      {
        type: "button",
        class: "ch-file",
        "data-key": key,
        title: `${f.path}\n${WORD[f.status]}${f.from ? ` (was ${f.from})` : ""}${f.staged ? ", staged" : ""}`,
        onclick: () => void openChange(f),
        onkeydown: (e: KeyboardEvent) => {
          if (e.metaKey || e.ctrlKey || e.altKey) return;
          if (e.key === "s") void (f.staged ? unstage([f]) : stage([f]));
          else if ((e.key === "Delete" || e.key === "Backspace") && !f.staged) void discard([f]);
          else if (e.key === "o" && !gone && !folder) openFile(f.path);
          else if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) fileMenu(f, main);
          else return;
          e.preventDefault();
        },
      },
      h("span", { class: "ch-chip", "aria-hidden": "true" }, LETTER[f.status]),
      h("span", { class: "ch-name" }, baseName(clean) + (folder ? "/" : "")),
      h("span", { class: "ch-dir" }, dirName(clean)),
      f.binary ? h("span", { class: "ch-count" }, "binary") : f.added || f.removed ? h("span", { class: "ch-count" }, f.added ? h("b", { class: "add" }, `+${f.added}`) : null, f.removed ? h("b", { class: "del" }, `−${f.removed}`) : null) : null,
    );
    const act = (icon: string, title: string, name: string, run: () => void): HTMLButtonElement => {
      const b = iconBtn(icon, title, (e) => {
        e.stopPropagation();
        run();
      });
      b.dataset.key = `${key}:${name}`;
      return b;
    };
    const acts = h(
      "span",
      { class: "ch-acts" },
      gone || folder ? null : act(icons.file, "Open file  (O)", "open", () => openFile(f.path)),
      f.staged ? null : act(icons.undo, f.status === "untracked" ? "Delete  (Del)" : "Discard changes  (Del)", "discard", () => void discard([f])),
      f.staged ? act(icons.minus, "Unstage  (S)", "unstage", () => void unstage([f])) : act(icons.plus, "Stage  (S)", "stage", () => void stage([f])),
    );
    return h(
      "div",
      {
        class: `ch-row ${f.status}${pending.has(key) ? " pending" : ""}`,
        role: "listitem",
        oncontextmenu: (e: MouseEvent) => {
          e.preventDefault();
          fileMenu(f, { x: e.clientX, y: e.clientY });
        },
      },
      main,
      acts,
    );
  }

  function section(label: string, n: string, ...actions: HTMLElement[]): HTMLElement {
    return h("div", { class: "ch-section" }, h("span", {}, label), h("b", {}, n), h("span", { class: "ch-grow" }), ...actions);
  }

  function rows(files: GitFile[]): HTMLElement[] {
    const out = files.slice(0, MAX_ROWS).map(fileRow);
    if (files.length > MAX_ROWS) out.push(h("div", { class: "ch-note" }, `and ${files.length - MAX_ROWS} more`));
    return [h("div", { class: "ch-list", role: "list" }, ...out)];
  }

  function emptyState(title: string, text: string, ...actions: HTMLElement[]): HTMLElement {
    return h("div", { class: "ch-empty" }, h("div", { class: "ch-empty-title" }, title), h("div", { class: "ch-empty-text" }, text), actions.length ? h("div", { class: "ch-empty-acts" }, ...actions) : null);
  }

  /**
   * How many of the newest commits exist only on this computer. A branch that
   * was never published has no count from git, so everything above the newest
   * commit a remote branch points at is taken to be local.
   */
  function localCount(s: GitStatus): number {
    if (s.upstream) return s.ahead;
    if (!s.remote) return 0;
    const known = commits.findIndex((c) => c.refs.some((r) => r.startsWith(`${s.remote}/`)));
    return Math.max(known, 0);
  }

  function commitRow(c: GitCommit, unpushed: boolean): HTMLElement {
    return h(
      "button",
      {
        type: "button",
        class: "ch-log-row",
        "data-key": `c:${c.hash}`,
        title: `${c.subject}\n${c.author}, ${new Date(c.date).toLocaleString()}${c.refs.length ? `\n${c.refs.join(", ")}` : ""}${unpushed ? "\nNot pushed yet" : ""}\nClick to copy ${c.short}`,
        onclick: () => void copy(c.hash, `Copied ${c.short}`),
      },
      h("i", { class: `ch-dot${unpushed ? " local" : ""}`, "aria-hidden": "true" }),
      h("span", { class: "ch-subject" }, c.subject || "(no message)"),
      h("code", {}, c.short),
      h("span", { class: "ch-when" }, ago(c.date)),
    );
  }

  function renderBody(s: GitStatus | null): void {
    const sig = JSON.stringify([s, [...pending], commits, logProblem, logOpen, busy.has("init"), Math.floor(Date.now() / 60_000)]);
    if (sig === drawn) return;
    drawn = sig;
    const nodes: HTMLElement[] = [];
    if (!s) nodes.push(h("div", { class: "ch-note" }, "Reading the repository…"));
    else if (s.problem === "no-git")
      nodes.push(emptyState("Git is not installed", "CodeCork uses git to show what changed and to undo mistakes. Install it from git-scm.com, then try again.", h("button", { type: "button", class: "btn", onclick: () => void load(true) }, "Try again")));
    else if (s.problem === "not-a-repo") {
      const working = busy.has("init");
      nodes.push(
        emptyState(
          "Not a git repository yet",
          "Git keeps a history of this project, so you can see what changed, go back, and share your work.",
          h("button", { type: "button", class: "btn primary", disabled: working, onclick: () => void init() }, working ? spinner() : null, working ? "Creating…" : "Initialize repository"),
        ),
      );
    } else if (!s.repo) nodes.push(emptyState("Git could not read this folder", s.detail ?? "Something went wrong.", h("button", { type: "button", class: "btn", onclick: () => void load(true) }, "Try again")));
    else {
      const staged = s.files.filter((f) => f.staged);
      const unstaged = s.files.filter((f) => !f.staged);
      if (staged.length) {
        nodes.push(section("Staged", String(staged.length), iconBtn(icons.minus, "Unstage all", () => void fileOp(staged, () => git.unstageAll()))), ...rows(staged));
      }
      if (unstaged.length) {
        nodes.push(
          section(
            "Changes",
            `${unstaged.length}${s.truncated ? "+" : ""}`,
            iconBtn(icons.undo, "Discard all changes", () => void discard(unstaged)),
            iconBtn(icons.plus, "Stage all", () => void fileOp(unstaged, () => git.stageAll())),
          ),
          ...rows(unstaged),
        );
      }
      if (s.truncated) nodes.push(h("div", { class: "ch-note" }, "There are more changed files than fit here. Is a .gitignore missing?"));
      if (s.files.length === 0) {
        const lastCommit = commits[0];
        nodes.push(
          emptyState(
            "No changes",
            "The working tree is clean.",
            lastCommit
              ? h(
                  "button",
                  { type: "button", class: "ch-last", title: `${lastCommit.subject}\nClick to copy ${lastCommit.short}`, onclick: () => void copy(lastCommit.hash, `Copied ${lastCommit.short}`) },
                  h("span", {}, `Last commit: ${lastCommit.subject}`),
                  h("span", { class: "ch-last-meta" }, h("code", {}, lastCommit.short), ` · ${ago(lastCommit.date)}`),
                )
              : h("span", { class: "ch-empty-text" }, s.head ? "" : "No commits yet."),
          ),
        );
      }
      if (s.head) {
        const toggle = h(
          "button",
          {
            type: "button",
            class: `ch-section ch-toggle${logOpen ? " open" : ""}`,
            "aria-expanded": String(logOpen),
            "data-key": "log",
            onclick: () => {
              logOpen = !logOpen;
              save("changes.log", logOpen);
              render();
            },
          },
          h("i", { html: icons.chevron }),
          h("span", {}, "Recent commits"),
        );
        nodes.push(toggle);
        if (logOpen) {
          const local = localCount(s);
          if (logProblem) nodes.push(h("div", { class: "ch-note bad" }, `Could not read the history: ${logProblem}`));
          else nodes.push(h("div", { class: "ch-list", role: "list" }, ...commits.map((c, i) => commitRow(c, i < local))));
        }
      }
    }
    // Keep the keyboard where it was: on the same row if it is still there, else on the one that took its place.
    const active = document.activeElement as HTMLElement | null;
    const had = active && scroll.contains(active) ? (active.closest("[data-key]") as HTMLElement | null) : null;
    const key = had?.dataset.key;
    const index = had ? [...scroll.querySelectorAll(".ch-file")].indexOf(had.closest(".ch-row")?.querySelector(".ch-file") ?? had) : -1;
    scroll.replaceChildren(...nodes);
    if (key) {
      const again = [...scroll.querySelectorAll<HTMLElement>("[data-key]")].find((n) => n.dataset.key === key);
      const files = scroll.querySelectorAll<HTMLElement>(".ch-file");
      (again ?? files[Math.min(Math.max(index, 0), files.length - 1)] ?? scroll.querySelector<HTMLElement>("[data-key]"))?.focus({ preventScroll: true });
    }
  }

  function render(): void {
    const s = status;
    const live = !!s?.repo;
    head.hidden = !live;
    box.hidden = !live;
    if (!live) {
      banner.hidden = true;
      prBtn.hidden = true;
    } else {
      renderHead(s);
      renderBanner(s);
      renderBox(s);
    }
    renderBody(s);
  }

  // Arrow keys walk the files and the commits as one list.
  scroll.addEventListener("keydown", (e) => {
    const target = e.target as HTMLElement;
    if (!target.matches(".ch-file, .ch-log-row, .ch-toggle")) return;
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
    const all = [...scroll.querySelectorAll<HTMLElement>(".ch-file, .ch-log-row, .ch-toggle")];
    const at = all.indexOf(target);
    const next = e.key === "Home" ? 0 : e.key === "End" ? all.length - 1 : at + (e.key === "ArrowDown" ? 1 : -1);
    if (next < 0 || next >= all.length) return;
    e.preventDefault();
    all[next]!.focus();
  });

  updated.on(render);
  // "5m" becomes "6m" in the commit list without anything else happening.
  setInterval(() => {
    if (el.isConnected && !document.hidden) render();
  }, 60_000);

  // Files changed outside the app (another editor, a terminal) reach nobody's ears: while this view is on
  // screen, ask now and then. The pause grows with how long git takes, so a huge repository is not hammered.
  const poll = (): void => {
    const wait = (cost: number): void => void window.setTimeout(poll, Math.max(POLL, cost * 20));
    if (!el.isConnected || el.offsetParent === null || document.hidden || !document.hasFocus() || !state.project || !online) {
      wait(0);
      return;
    }
    const started = performance.now();
    lastRefresh = Date.now();
    git.refresh().then(
      () => wait(performance.now() - started),
      () => wait(0),
    );
  };
  window.setTimeout(poll, POLL);

  render();
  void loadLog();
  return {
    el,
    chip,
    focusMessage: () => textarea.focus(),
    setMessage: (text) => {
      textarea.value = text;
      grow();
    },
    shown: () => {
      grow();
      refreshSoon();
    },
  };
}

// ---- registration ---------------------------------------------------------------------------------

export function registerChangesView(): void {
  registerRailView({
    id: "changes",
    title: "Changes",
    icon: icons.branch,
    count: () => count,
    create: () => {
      view ??= create();
      return { el: view.el, shown: view.shown };
    },
  });

  const project = (): boolean => !!state.project;
  register(
    { id: "view.changes", title: "Show changes", group: "View", keys: ["mod+shift+g"], when: project, run: () => showRailView("changes") },
    {
      id: "git.commit",
      title: "Git: Commit",
      group: "Git",
      when: inRepo,
      run: () => {
        showRailView("changes");
        if (message.trim()) void commit();
        else view?.focusMessage();
      },
    },
    { id: "git.push", title: "Git: Push", group: "Git", when: inRepo, run: () => void push() },
    { id: "git.pull", title: "Git: Pull", group: "Git", when: inRepo, run: () => void pull() },
    { id: "git.sync", title: "Git: Sync (pull, then push)", group: "Git", when: inRepo, run: () => void sync() },
    { id: "git.fetch", title: "Git: Fetch from the remote", group: "Git", when: inRepo, run: () => void fetchRemote() },
    {
      id: "git.branch",
      title: "Git: Switch or create a branch",
      group: "Git",
      when: inRepo,
      run: () => {
        showRailView("changes");
        if (view) void openBranchMenu(view.chip);
      },
    },
    { id: "git.pr", title: "Git: Create a pull request", group: "Git", when: canPr, run: () => void pullRequest() },
    { id: "git.refresh", title: "Git: Refresh changes", group: "Git", when: project, run: () => void load(true) },
    { id: "git.init", title: "Git: Initialize a repository", group: "Git", when: () => project() && status?.problem === "not-a-repo", run: () => void init() },
  );

  on<GitStatus>("git", "status", (next) => {
    if (state.project) setStatus(next);
  });
  projectChanged.on(() => {
    status = null;
    commits = [];
    logKey = "";
    logProblem = "";
    busy.clear();
    pending.clear();
    message = saved(projectKey("changes.msg"), "");
    view?.setMessage(message);
    setStatus(null);
    void load();
  });
  // Whatever was pushed while the socket was down is gone: ask again.
  connection.on((up) => {
    if (up && reconnected()) void load(true);
  });
  // The files view watches the folders it shows; what it notices on disk is likely a change for git too.
  on("files", "changed", refreshSoon);
  // Coming back to the window usually means something was done elsewhere: a terminal, another editor.
  window.addEventListener("focus", refreshSoon);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) refreshSoon();
  });
  if (state.project) void load();
}
