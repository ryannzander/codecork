/** The worktree dialogs: starting one, merging one back, and removing one. Loaded the first time one opens. */
import type { CreateOptions, MergePreview, RemovalCheck, WorktreeInfo } from "../host/services/worktrees";
import { run } from "./commands";
import { debounce, h } from "./dom";
import { icons } from "./icons";
import { keepTabInside, toast } from "./menu";
import { service } from "./rpc";
import { state } from "./store";
import { label, showWorktree, worktrees } from "./worktrees";

const git = service<{ init(opts?: { commit?: boolean }): void }>("git");

const only = (...nodes: (Node | null)[]): Node[] => nodes.filter((n): n is Node => n !== null);
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const short = (dir: string): string => dir.replace(/^\/(Users|home)\/[^/]+/, "~");
const said = (err: unknown): string => (err as Error)?.message || "That did not work";

interface Modal {
  box: HTMLElement;
  close(): void;
  /** While true the dialog cannot be dismissed: something is being changed on disk. */
  busy: boolean;
}

/** One dialog at a time, in the middle of the window. Escape and a click outside close it unless it is busy. */
function modal(title: string, cls = ""): Modal {
  const restore = document.activeElement as HTMLElement | null;
  const box = h("div", { class: `dialog wt-dialog ${cls}`.trim(), role: "dialog", "aria-modal": "true", "aria-label": title, tabindex: "-1" }, h("div", { class: "dialog-title" }, title));
  const m: Modal = {
    box,
    busy: false,
    close: () => {
      if (!backdrop.isConnected) return;
      backdrop.remove();
      if (restore?.isConnected) restore.focus?.();
    },
  };
  const backdrop = h("div", { class: "backdrop", onpointerdown: (e: PointerEvent) => e.target === backdrop && !m.busy && m.close() }, box);
  box.addEventListener("keydown", (e) => {
    // Nothing typed here is a shortcut for the window behind.
    e.stopPropagation();
    if (e.key === "Escape") {
      e.preventDefault();
      if (!m.busy) m.close();
    }
    keepTabInside(box, e);
  });
  document.body.append(backdrop);
  box.focus({ preventScroll: true });
  return m;
}

const button = (text: string, onclick: () => void, cls = ""): HTMLButtonElement => h("button", { type: "button", class: `btn ${cls}`.trim(), onclick }, text);
const note = (tone: "info" | "warn" | "bad", ...children: (Node | string | null)[]): HTMLElement => h("div", { class: `wt-note-box ${tone}`, role: tone === "bad" ? "alert" : undefined }, ...children);

// ---- a new chat in a worktree ----------------------------------------------------------

/** Explains why there can be no worktree here, and offers the way out where there is one. */
function needsRepo(opts: CreateOptions): void {
  const m = modal("Worktrees need a git repository");
  const error = h("div", { class: "error", role: "alert" });
  if (opts.problem === "no-git") {
    m.box.append(h("div", { class: "dialog-text" }, "Git is not installed on this computer, or CodeCork cannot find it. Install git, then try again."), h("div", { class: "dialog-foot" }, button("Close", m.close, "primary")));
  } else if (opts.problem === "no-commits") {
    m.box.append(
      h("div", { class: "dialog-text" }, "A worktree starts from a commit, and this repository has none yet. Make the first commit in Changes, then try again."),
      h("div", { class: "dialog-foot" }, button("Cancel", m.close), button("Open Changes", () => { m.close(); run("view.changes"); }, "primary")),
    );
  } else {
    const go = button("Set up git here", () => {
      m.busy = true;
      go.disabled = true;
      go.textContent = "Setting up…";
      error.textContent = "";
      void Promise.resolve(git.init({ commit: true })).then(
        () => {
          m.busy = false;
          m.close();
          toast("This folder is a git repository now");
          void newWorktreeDialog();
        },
        (err: unknown) => {
          m.busy = false;
          go.disabled = false;
          go.textContent = "Set up git here";
          error.textContent = said(err);
        },
      );
    }, "primary");
    m.box.append(
      h("div", { class: "dialog-text" }, "A worktree is a second copy of a repository on a branch of its own, and this folder is not a repository yet.\n\nSetting git up here changes none of your files. It saves them as they are now as the first commit."),
      error,
      h("div", { class: "dialog-foot" }, button("Cancel", m.close), go),
    );
  }
  m.box.querySelector<HTMLElement>(".btn.primary")?.focus();
}

export async function newWorktreeDialog(): Promise<void> {
  // One that is fading away after being closed does not count.
  if (document.querySelector(".backdrop:not([data-leaving]) > .wt-dialog")) return;
  let opts: CreateOptions;
  try {
    opts = await worktrees.options();
  } catch (err) {
    toast(said(err), { bad: true });
    return;
  }
  if (!opts.repo) {
    needsRepo(opts);
    return;
  }

  const m = modal("New chat in a worktree", "wt-new");
  const message = h("textarea", { rows: "3", placeholder: "What should the agent do? (optional)", "aria-label": "First message", spellcheck: "true" });
  const branch = h("input", { type: "text", spellcheck: "false", autocomplete: "off", "aria-label": "Branch name", "aria-describedby": "wt-branch-hint" });
  const hintLine = h("div", { class: "wt-hint", id: "wt-branch-hint", "aria-live": "polite" });
  const here = opts.current ?? (opts.head ? `this commit (${opts.head})` : "here");
  const base = h(
    "select",
    { "aria-label": "Start from" },
    h("option", { value: "" }, opts.current ? `${opts.current} (where you are)` : here),
    ...opts.branches.filter((b) => b.name !== opts.current).map((b) => h("option", { value: b.name }, b.name)),
  );
  const baseNote = h("div", { class: "wt-hint" });
  const error = h("div", { class: "error", role: "alert" });
  const create = button("Create worktree", () => void submit(), "primary");
  const cancel = button("Cancel", () => m.close());
  const boxes = opts.envFiles.map((file) => h("input", { type: "checkbox", value: file }));

  /** The name was typed by hand: suggestions stop replacing it. */
  let edited = false;
  let useExisting = false;
  let nameOk = false;
  let round = 0;

  const drawBase = (): void => {
    base.disabled = useExisting;
    baseNote.textContent = useExisting
      ? "The branch exists, so the worktree starts where the branch is."
      : !base.value && opts.dirty
        ? `${plural(opts.dirty, "uncommitted change")} ${opts.dirty === 1 ? "stays" : "stay"} where ${opts.dirty === 1 ? "it is" : "they are"}. The worktree starts from the last commit.`
        : "";
  };

  const check = async (): Promise<void> => {
    const mine = ++round;
    const name = branch.value.trim();
    nameOk = false;
    useExisting = false;
    create.disabled = true;
    if (!name) {
      hintLine.className = "wt-hint";
      hintLine.textContent = "Name the branch the agent will work on.";
      drawBase();
      return;
    }
    let result;
    try {
      result = await worktrees.check(name);
    } catch (err) {
      result = { ok: false, problem: said(err) };
    }
    if (mine !== round) return;
    nameOk = result.ok;
    useExisting = result.ok && !!result.exists;
    create.disabled = !result.ok;
    hintLine.className = `wt-hint${result.ok ? "" : " bad"}`;
    hintLine.textContent = result.ok ? `${useExisting ? "This branch exists already and will be used as it is. " : ""}Folder: ${short(result.folder ?? opts.folder)}` : (result.problem ?? "That name cannot be used");
    drawBase();
  };
  const checkSoon = debounce(() => void check(), 180);

  const suggest = async (): Promise<void> => {
    if (edited) return;
    const mine = ++round;
    let name: string;
    try {
      name = await worktrees.suggest(message.value);
    } catch {
      return;
    }
    // A suggestion that arrives late never lands in a field someone is typing in.
    if (mine !== round || edited || document.activeElement === branch) return;
    branch.value = name;
    void check();
  };
  const suggestSoon = debounce(() => void suggest(), 250);

  async function submit(): Promise<void> {
    if (m.busy) return;
    suggestSoon.flush();
    checkSoon.flush();
    // A name still being looked at: wait for the verdict rather than send a guess.
    if (!nameOk) await check();
    if (!nameOk) {
      branch.focus();
      return;
    }
    m.busy = true;
    error.textContent = "";
    for (const el of [message, branch, base, create, cancel, ...boxes]) el.disabled = true;
    create.textContent = "Creating…";
    try {
      const made = await worktrees.create({
        branch: branch.value.trim(),
        base: useExisting ? undefined : base.value || undefined,
        message: message.value.trim() || undefined,
        useExisting: useExisting || undefined,
        copy: boxes.filter((b) => b.checked).map((b) => b.value),
      });
      m.busy = false;
      m.close();
      for (const warning of made.warnings) toast(warning, { bad: true, ms: 8000 });
    } catch (err) {
      m.busy = false;
      for (const el of [message, branch, base, create, cancel, ...boxes]) el.disabled = false;
      create.textContent = "Create worktree";
      error.textContent = said(err);
      drawBase();
      // The name may have been taken in the meantime: say so next to it.
      void check();
    }
  }

  message.addEventListener("input", suggestSoon);
  message.addEventListener("keydown", (e) => {
    // As in the composer: Enter sends, Shift+Enter starts a new line.
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      void submit();
    }
  });
  branch.addEventListener("input", () => {
    edited = branch.value.trim() !== "";
    create.disabled = true;
    checkSoon();
  });
  // Left without a name typed: the suggestion that was held back while the field had the caret may come now.
  branch.addEventListener("blur", () => {
    if (!edited && !m.busy && branch.isConnected) void suggest();
  });
  branch.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void submit();
    }
  });
  base.addEventListener("change", drawBase);

  m.box.append(
    ...only(
    h("div", { class: "dialog-text" }, "The agent works in a copy of the project on a branch of its own, so several chats can change the same files at once."),
    message,
    h("label", { class: "wt-field" }, h("span", {}, "Branch"), branch),
    hintLine,
    h("label", { class: "wt-field" }, h("span", {}, "Start from"), base),
    baseNote,
    opts.envFiles.length
      ? h(
          "fieldset",
          { class: "wt-env" },
          h("legend", {}, "Settings files that are not in git"),
          h("div", { class: "wt-hint" }, "The worktree will not have these. Tick the ones to copy into it; nothing is copied otherwise."),
          ...opts.envFiles.map((file, i) => h("label", { class: "wt-check" }, boxes[i]!, h("code", {}, file))),
        )
      : null,
    error,
    h("div", { class: "dialog-foot" }, cancel, create),
    ),
  );
  create.disabled = true;
  drawBase();
  message.focus();
  void suggest();
}

/** The worktree is gone as far as git and the app go, but another program still has its folder open (Windows will not delete it then). */
const stillThere = (folder: string): void => toast(`Its folder could not be deleted because another program is using it. Close what is open there and delete it yourself: ${folder}`, { bad: true, ms: 12000 });

// ---- merging ---------------------------------------------------------------------------

export async function mergeDialog(item: WorktreeInfo): Promise<void> {
  // One that is fading away after being closed does not count.
  if (document.querySelector(".backdrop:not([data-leaving]) > .wt-dialog")) return;
  let p: MergePreview;
  try {
    p = await worktrees.mergePreview(item.path);
  } catch (err) {
    toast(said(err), { bad: true, ms: 6000 });
    return;
  }
  const m = modal(`Merge ${p.branch}`, "wt-merge");
  const body = h("div", { class: "wt-merge-body" });
  const error = h("div", { class: "error", role: "alert" });
  const foot = h("div", { class: "dialog-foot" });
  m.box.append(body, error, foot);

  const commitMsg = h("input", { type: "text", spellcheck: "true", "aria-label": "Commit message", placeholder: "Commit message" });
  // The chat's title is usually a fair name for what was done; it can be changed before merging.
  commitMsg.value = item.chats[0]?.title.slice(0, 72) || `Work on ${p.branch}`;
  const commitFirst = h("input", { type: "checkbox" });
  commitFirst.checked = true;
  const remove = h("input", { type: "checkbox" });

  const working = (on: boolean, text?: string): void => {
    m.busy = on;
    for (const el of m.box.querySelectorAll<HTMLButtonElement | HTMLInputElement | HTMLSelectElement>("button, input, select")) el.disabled = on;
    if (on && text) (foot.querySelector(".btn.primary") as HTMLElement | null)?.replaceChildren(text);
  };

  const load = async (into: string): Promise<void> => {
    working(true);
    try {
      p = await worktrees.mergePreview(item.path, into);
      error.textContent = "";
    } catch (err) {
      error.textContent = said(err);
    }
    working(false);
    draw();
  };

  const merge = async (): Promise<void> => {
    if (p.uncommitted > 0 && commitFirst.checked && !commitMsg.value.trim()) {
      error.textContent = "Write a commit message first";
      commitMsg.focus();
      return;
    }
    error.textContent = "";
    working(true, "Merging…");
    try {
      const r = await worktrees.merge(item.path, { into: p.into, ...(p.uncommitted > 0 && commitFirst.checked ? { commit: commitMsg.value.trim() } : {}), ...(remove.checked ? { remove: true } : {}) });
      working(false);
      if (!r.merged) {
        p = { ...p, conflicts: r.conflicts };
        draw();
        return;
      }
      m.close();
      const main = state.worktrees?.items.find((i) => i.main);
      const what = `Merged ${plural(r.commits, "commit")} from ${r.branch} into ${r.into}`;
      if (r.left) stillThere(r.left);
      if (r.removed) toast(`${what} and removed the worktree`);
      else if (remove.checked) toast(`${what}. The worktree was kept: it has uncommitted changes.`, { ms: 7000 });
      else if (main && !main.current && main.branch === r.into) toast(what, { action: `Show ${r.into}`, run: () => void showWorktree(main) });
      else toast(what);
    } catch (err) {
      working(false);
      error.textContent = said(err);
      draw();
    }
  };

  const resolve = async (agent: boolean): Promise<void> => {
    error.textContent = "";
    working(true);
    try {
      const r = await worktrees.resolve(item.path, { into: p.into, agent });
      working(false);
      m.close();
      if (!r.conflicts.length) toast(`${p.branch} now includes ${p.into}. Merge again to finish.`, { ms: 7000 });
      else if (r.chat) {
        // The chat that was asked is the one to watch.
        void showWorktree({ path: item.path, current: true }, r.chat);
        toast(`The agent is resolving ${plural(r.conflicts.length, "conflict")} in ${p.branch}. Merge again when it is done.`, { ms: 8000 });
      } else toast(`${plural(r.conflicts.length, "file")} to fix in ${p.branch}. Resolve them in Changes, then merge again.`, { ms: 8000, action: "Open Changes", run: () => run("view.changes") });
    } catch (err) {
      working(false);
      error.textContent = said(err);
      draw();
    }
  };

  function draw(): void {
    const into = h("select", { "aria-label": "Merge into", onchange: () => void load(into.value) }, ...p.targets.map((t) => h("option", { value: t }, t)));
    into.value = p.into;
    const conflicts = p.conflicts ?? [];
    const nothing = p.count === 0 && p.uncommitted === 0;
    const parts: (HTMLElement | null)[] = [h("label", { class: "wt-field" }, h("span", {}, "Into"), into)];

    if (p.count > 0) {
      parts.push(
        h("div", { class: "wt-sum" }, `${plural(p.count, "commit")} · ${plural(p.files.length, "file")}${p.behind ? ` · ${p.into} has ${plural(p.behind, "commit")} of its own, so this makes a merge commit` : ""}`),
        h(
          "div",
          { class: "wt-list", tabindex: "0", role: "list", "aria-label": "What will be merged" },
          ...p.commits.map((c) => h("div", { class: "wt-line", role: "listitem" }, h("i", { class: "ic", html: icons.commit }), h("span", { class: "name" }, c.subject), h("code", {}, c.short))),
          p.count > p.commits.length ? h("div", { class: "wt-line dim" }, `and ${p.count - p.commits.length} more`) : null,
          ...p.files.map((f) => h("div", { class: "wt-line", role: "listitem" }, h("i", { class: "ic", html: icons.file }), h("span", { class: "name" }, f.path), f.binary ? h("span", { class: "dim" }, "binary") : h("span", { class: "wt-stat" }, h("span", { class: "add" }, `+${f.added}`), " ", h("span", { class: "del" }, `−${f.removed}`)))),
        ),
      );
    } else if (p.uncommitted > 0) parts.push(h("div", { class: "wt-sum" }, `Nothing is committed on ${p.branch} yet.`));
    else parts.push(note("info", `Nothing to merge: ${p.into} already has everything on ${p.branch}.`));

    if (p.uncommitted > 0) {
      commitMsg.hidden = !commitFirst.checked;
      commitFirst.onchange = () => {
        commitMsg.hidden = !commitFirst.checked;
        drawFoot();
      };
      parts.push(note("warn", h("label", { class: "wt-check" }, commitFirst, h("span", {}, `Commit ${plural(p.uncommitted, "uncommitted file")} first, so ${p.uncommitted === 1 ? "it is" : "they are"} part of the merge`)), commitMsg));
    }
    if (conflicts.length) {
      parts.push(
        note(
          "bad",
          h("div", {}, `Git cannot combine ${conflicts.length === 1 ? "this file" : "these files"} by itself: both branches changed ${conflicts.length === 1 ? "it" : "them"}.`),
          h("div", { class: "wt-files" }, ...conflicts.slice(0, 12).map((f) => h("code", {}, f)), conflicts.length > 12 ? h("span", { class: "dim" }, `and ${conflicts.length - 12} more`) : null),
          h("div", {}, `Nothing has been changed. The conflicts are resolved in the worktree, where the work was done; ${p.into} is merged once they are.`),
        ),
      );
    } else if (p.count > 0 || p.uncommitted > 0) {
      if (p.conflicts === null) parts.push(note("info", "This version of git cannot tell in advance whether the branches combine cleanly. If they do not, the merge stops and nothing is changed."));
      if (p.target && p.targetDirty > 0) parts.push(note("info", `${p.into} has ${plural(p.targetDirty, "uncommitted change")} of its own. They are left alone; if one is in the way, the merge stops and nothing is changed.`));
      if (!p.target) parts.push(note("info", `${p.into} is not open in any folder, so only the branch moves.`));
      if (!item.main) parts.push(h("label", { class: "wt-check" }, remove, h("span", {}, "Remove the worktree and its branch afterwards")));
    }
    body.replaceChildren(...parts.filter((x): x is HTMLElement => !!x));
    drawFoot();

    function drawFoot(): void {
      const willCommit = p.uncommitted > 0 && commitFirst.checked;
      if (conflicts.length) {
        foot.replaceChildren(button("Cancel", m.close), button("Resolve myself", () => void resolve(false)), button("Ask the agent to resolve", () => void resolve(true), "primary"));
      } else {
        const go = button(willCommit ? "Commit and merge" : "Merge", () => void merge(), "primary");
        go.disabled = nothing || (p.count === 0 && !willCommit);
        foot.replaceChildren(button(nothing ? "Close" : "Cancel", m.close), go);
      }
    }
    (foot.querySelector<HTMLElement>(".btn.primary:not(:disabled)") ?? foot.querySelector<HTMLElement>(".btn"))?.focus();
  }
  draw();
}

// ---- removing --------------------------------------------------------------------------

/** "Keep branch, remove worktree" and "Discard": says what would be lost before anything goes. */
export async function removeFlow(item: WorktreeInfo, keepBranch: boolean): Promise<void> {
  // One that is fading away after being closed does not count.
  if (document.querySelector(".backdrop:not([data-leaving]) > .wt-dialog")) return;
  let check: RemovalCheck;
  try {
    check = await worktrees.removal(item.path);
  } catch (err) {
    toast(said(err), { bad: true, ms: 6000 });
    return;
  }
  if (check.busy) {
    toast("A chat is still working in this worktree. Stop it first.", { bad: true });
    return;
  }
  const name = label(item);
  const lost: string[] = [];
  if (check.uncommitted) lost.push(`${plural(check.uncommitted, "uncommitted file")}: ${check.files.join(", ")}${check.uncommitted > check.files.length ? ` and ${check.uncommitted - check.files.length} more` : ""}`);
  if (!keepBranch && check.commits) lost.push(`${plural(check.commits, "commit")} that ${check.commits === 1 ? "is" : "are"} on ${name} only: not merged anywhere and not pushed`);

  const m = modal(keepBranch ? `Remove the worktree of ${name}?` : `Discard ${name}?`, "small wt-remove");
  m.box.setAttribute("role", "alertdialog");
  const error = h("div", { class: "error", role: "alert" });
  const go = button(lost.length ? (keepBranch ? "Remove anyway" : "Discard anyway") : keepBranch ? "Remove" : "Discard", () => void remove(), lost.length || !keepBranch ? "danger" : "primary");
  const cancel = button("Cancel", m.close);

  async function remove(): Promise<void> {
    m.busy = true;
    go.disabled = cancel.disabled = true;
    go.textContent = "Removing…";
    try {
      const r = await worktrees.remove(item.path, { keepBranch, force: lost.length > 0 });
      m.busy = false;
      m.close();
      if ("blocked" in r) {
        // Something was written there between the question and the answer: ask again with what is true now.
        toast("The worktree changed while you were deciding. Look again.", { bad: true });
        void removeFlow(item, keepBranch);
        return;
      }
      toast(keepBranch ? (check.branch ? `Worktree removed. The branch ${check.branch} is kept.` : "Worktree removed") : `Discarded ${name}`);
      if (r.left) stillThere(r.left);
    } catch (err) {
      m.busy = false;
      go.disabled = cancel.disabled = false;
      go.textContent = keepBranch ? "Remove" : "Discard";
      error.textContent = said(err);
    }
  }

  m.box.append(
    ...only(
    h(
      "div",
      { class: "dialog-text" },
      keepBranch
        ? `Its folder goes. ${check.branch ? `The branch ${check.branch} and its commits stay, and so do this worktree's chats: make a worktree for the branch again to pick them up.` : "Its commits stay in the repository."}`
        : `Its folder${check.branch ? `, the branch ${check.branch}` : ""}${check.chats ? ` and ${plural(check.chats, "chat")}` : ""} go.`,
    ),
    lost.length
      ? note("bad", h("div", {}, "This will be lost for good:"), h("ul", {}, ...lost.map((l) => h("li", {}, l))))
      : keepBranch
        ? null
        : note("info", "Nothing is lost: everything on it is also on another branch or pushed."),
    error,
    h("div", { class: "dialog-foot" }, cancel, go),
    ),
  );
  // Where work would be lost, Enter must not be the thing that loses it.
  (lost.length ? cancel : go).focus();
}
