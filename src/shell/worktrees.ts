/**
 * Worktrees in the sidebar. A project with worktrees shows its chats in groups, one per folder: the project's
 * own folder first, then each worktree with its branch, what its agent is doing and how much has changed.
 * Picking a group brings that folder to the front (files, terminal, changes and preview follow, because a
 * worktree is opened like any project) and the others go on working. A project without worktrees looks
 * exactly as it always did.
 *
 * The dialogs (new worktree, merge, remove) load the first time one is opened.
 */
import "./style/worktrees.css";
import type { WorktreeInfo, WorktreesApi } from "../host/services/worktrees";
import { hint, register } from "./commands";
import { ago, h, iconBtn } from "./dom";
import { icons } from "./icons";
import { menu, toast, type MenuItem } from "./menu";
import { createPullRequest as openPrDialog, prs } from "./pr";
import { app, on, service } from "./rpc";
import { changed, state } from "./store";
import { dock, openChat } from "./workspace";
import * as tree from "./layout/tree";

export const worktrees = service<WorktreesApi>("worktrees");

const mergeIcon = `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="4.75" cy="4" r="1.5"/><circle cx="4.75" cy="12" r="1.5"/><circle cx="11.25" cy="8.5" r="1.5"/><path d="M4.75 5.5v5M4.75 5.5c0 2 1.75 3 5 3"/></svg>`;

/** Chats shown under a folder that is not in front; the rest are one click away. */
const PEEK = 3;

const dialogs = (): Promise<typeof import("./worktrees-dialogs")> => import("./worktrees-dialogs");

let chatList: HTMLElement;
let host: HTMLElement;
/** The sidebar's own way of opening a folder: it asks first when the folder has never been opened here. */
let openFolder: (path: string) => Promise<boolean> = async () => false;

interface Group {
  el: HTMLElement;
  head: HTMLButtonElement;
  body: HTMLElement;
}
const groups = new Map<string, Group>();

const items = (): WorktreeInfo[] => state.worktrees?.items ?? [];
/** The folder in front, as the worktree list knows it. */
export const currentWorktree = (): WorktreeInfo | undefined => items().find((i) => i.current);
const mainItem = (): WorktreeInfo | undefined => items().find((i) => i.main);

/** What to call a folder in a sentence or a menu. */
export function label(item: WorktreeInfo): string {
  // The project's own folder is known before git has been asked what it is on.
  return item.branch ?? (item.head ? `detached at ${item.head}` : item.main ? (state.worktrees?.name ?? "project") : "no branch");
}

const only = (...nodes: (Node | null)[]): Node[] => nodes.filter((n): n is Node => n !== null);
const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

function tell(err: unknown): void {
  toast((err as Error)?.message || "That did not work", { bad: true, ms: 6000 });
}

/** Brings a folder of this project to the front and, when asked, one of its chats. */
export async function showWorktree(item: Pick<WorktreeInfo, "path" | "current">, chat?: string): Promise<void> {
  if (state.project?.path !== item.path) {
    if (!(await openFolder(item.path))) return;
    if (!chat) return;
    // The layout of the folder arrives with its state; the chat is opened into it, not into the one that is leaving.
    await settled(item.path);
  }
  if (chat && state.project?.path === item.path && state.chats.some((c) => c.id === chat)) openChat(chat);
}

/** Resolves once `path` is the project in front and its layout holds a chat (or after a moment, whichever is first). */
function settled(path: string): Promise<void> {
  const ready = (): boolean => state.project?.path === path && tree.panes(dock.layout).some((p) => p.startsWith("chat:"));
  if (ready()) return Promise.resolve();
  return new Promise((resolve) => {
    const done = (): void => {
      offDock();
      offState();
      clearTimeout(timer);
      resolve();
    };
    const check = (): void => {
      if (ready()) done();
    };
    const offDock = dock.changed.on(check);
    const offState = changed.on(check);
    const timer = window.setTimeout(done, 1500);
  });
}

// ---- actions ------------------------------------------------------------------------

export function newWorktreeChat(): void {
  if (!state.project) return;
  void dialogs().then((d) => d.newWorktreeDialog(), tell);
}

export function mergeWorktree(item: WorktreeInfo): void {
  void dialogs().then((d) => d.mergeDialog(item), tell);
}

export function removeWorktree(item: WorktreeInfo, keepBranch: boolean): void {
  void dialogs().then((d) => d.removeFlow(item, keepBranch), tell);
}

/**
 * Pushes the worktree's branch and opens the page where a pull request for it is created. This is the whole
 * of "Create pull request" here: a fuller pull-request flow can take this function's place.
 */
export async function createPullRequest(item: Pick<WorktreeInfo, "path" | "branch" | "current">): Promise<void> {
  // The worktree in front on a GitHub repository gets the full dialog (title, description, base, draft).
  // Anything else (another worktree, another host, no gh) is pushed and handed to the browser.
  if (item.current) {
    const context = await prs.context().catch(() => undefined);
    if (context?.ok) {
      openPrDialog();
      return;
    }
  }
  toast(`Pushing ${item.branch ?? "the branch"}…`);
  try {
    const r = await worktrees.pullRequest(item.path);
    if (!r.url) {
      toast(`${r.branch} is pushed to ${r.remote}. Open a pull request into ${r.base} where the repository is hosted.`, { ms: 7000 });
      return;
    }
    const url = r.url;
    // A browser tab has no host to open links for it.
    if (state.desktop) void app.openExternal(url);
    else window.open(url, "_blank", "noopener,noreferrer");
    toast("Opening the pull request page on GitHub", { action: "Copy link", run: () => void navigator.clipboard.writeText(url).then(() => toast("Link copied")) });
  } catch (err) {
    tell(err);
  }
}

async function restore(item: WorktreeInfo): Promise<void> {
  try {
    const r = await worktrees.restore(item.path);
    if (r.moved) toast(`${label(item)} is back, as of its last commit. What had been written there since was moved to ${r.moved}`, { ms: 9000 });
    else toast(`${label(item)} is back, as of its last commit`);
  } catch (err) {
    tell(err);
  }
}

async function forget(item: WorktreeInfo): Promise<void> {
  try {
    await worktrees.forget(item.path);
    toast(item.branch ? `Removed from the list. The branch ${item.branch} is kept.` : "Removed from the list");
  } catch (err) {
    tell(err);
  }
}

function actions(item: WorktreeInfo): MenuItem[] {
  const open: MenuItem[] = item.current ? [] : [{ label: "Open", icon: item.main ? icons.folder : icons.branch, run: () => void showWorktree(item) }];
  if (item.main) return [...open, { label: "New chat in a worktree…", icon: icons.branch, hint: hint("chat.newWorktree"), run: newWorktreeChat }];
  if (item.missing) {
    return [
      { cap: "Its folder is gone" },
      { label: "Put the folder back", detail: item.branch ? `From the last commit on ${item.branch}` : undefined, icon: icons.undo, disabled: !item.branch, run: () => void restore(item) },
      { label: "Remove from the list", detail: item.branch ? "The branch and its commits stay" : undefined, icon: icons.x, run: () => void forget(item) },
    ];
  }
  const base = item.base ?? mainItem()?.branch ?? null;
  return [
    ...open,
    ...(open.length ? [{ sep: true }] : []),
    { label: base ? `Merge into ${base}…` : "Merge…", icon: mergeIcon, disabled: !item.branch, run: () => mergeWorktree(item) },
    { label: "Create pull request", icon: icons.pullRequest, disabled: !item.branch, run: () => void createPullRequest(item) },
    { sep: true },
    { label: "Copy folder path", icon: icons.copy, run: () => void navigator.clipboard.writeText(item.top).then(() => toast("Path copied")) },
    { sep: true },
    { label: "Keep branch, remove worktree…", icon: icons.x, run: () => removeWorktree(item, true) },
    { label: "Discard…", detail: item.branch ? "Removes the worktree and its branch" : undefined, icon: icons.trash, danger: true, run: () => removeWorktree(item, false) },
  ];
}

// ---- the groups ---------------------------------------------------------------------

function describe(item: WorktreeInfo): string {
  const parts = [item.main ? `${label(item)}, the project folder` : `${label(item)}, worktree`];
  if (item.missing) parts.push("folder missing");
  if (item.state === "waiting") parts.push("needs you");
  else if (item.state === "running") parts.push("working");
  else if (item.state === "done") parts.push("finished");
  if (item.changes) parts.push(plural(item.changes, "changed file"));
  if (item.current) parts.push("in front");
  return parts.join(", ");
}

function drawHead(g: Group, item: WorktreeInfo): void {
  g.el.className = `wt${item.current ? " current" : ""}${item.missing ? " missing" : ""}`;
  g.head.title = item.missing ? `${item.top}\nThis folder is gone` : item.top;
  g.head.setAttribute("aria-label", describe(item));
  if (item.current) g.head.setAttribute("aria-current", "true");
  else g.head.removeAttribute("aria-current");
  const dot =
    item.state === "waiting"
      ? h("i", { class: "dot wait", title: "Needs you" })
      : item.state === "running"
        ? h("i", { class: "dot", title: "Working" })
        : item.state === "done"
          ? h("i", { class: "dot done", title: "Finished" })
          : null;
  g.head.replaceChildren(
    ...only(
    h("i", { class: "ic", html: item.missing ? icons.warn : item.main ? icons.folder : icons.branch }),
    h("span", { class: "name" }, label(item)),
    item.missing ? h("span", { class: "wt-note" }, "missing") : null,
    dot,
    item.changes && !item.missing ? h("b", { class: "wt-count", title: plural(item.changes, "changed file") }, item.changes > 99 ? "99+" : String(item.changes)) : null,
    h("i", {
      class: "act",
      title: "More",
      html: icons.more,
      onclick: (e: MouseEvent) => {
        e.stopPropagation();
        menu(e.currentTarget as HTMLElement, actions(item));
      },
    }),
    ),
  );
  g.head.onclick = () => (item.missing ? menu(g.head, actions(item)) : void showWorktree(item));
  g.head.oncontextmenu = (e) => {
    e.preventDefault();
    // From the keyboard there is no pointer position: hang the menu on the row.
    menu(e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : g.head, actions(item));
  };
  g.head.onkeydown = (e) => {
    if (e.key !== "F10" || !e.shiftKey) return;
    e.preventDefault();
    menu(g.head, actions(item));
  };
}

function peek(item: WorktreeInfo): HTMLElement[] {
  const rows = item.chats.slice(0, PEEK).map((c) =>
    h(
      "button",
      { type: "button", class: "row", title: c.title, onclick: () => void showWorktree(item, c.id) },
      h("span", { class: "name" }, c.title),
      c.waiting ? h("i", { class: "dot wait", title: "Waiting for your answer" }) : c.running ? h("i", { class: "dot", title: "Working" }) : h("span", { class: "when" }, ago(c.updatedAt)),
    ),
  );
  const more = item.chats.length - rows.length;
  if (more > 0) rows.push(h("button", { type: "button", class: "row more", onclick: () => void showWorktree(item) }, h("span", { class: "name" }, `${more} more`)));
  return rows;
}

function render(): void {
  const list = items();
  // One folder is the usual case: no headings, the chat list as it is.
  const grouped = !!state.project && list.length > 1;
  host.classList.toggle("grouped", grouped);
  if (!grouped) {
    if (host.firstElementChild !== chatList || host.childElementCount !== 1) host.replaceChildren(chatList);
    groups.clear();
    return;
  }
  const next: HTMLElement[] = [];
  for (const item of list) {
    let g = groups.get(item.path);
    if (!g) {
      const head = h("button", { type: "button", class: "row wt-row" });
      const body = h("div", { class: "wt-body" });
      g = { el: h("div", { class: "wt" }, head, body), head, body };
      groups.set(item.path, g);
    }
    drawHead(g, item);
    // The folder in front shows the chat list itself, with everything it can do; the others show a few names.
    if (item.current) {
      if (chatList.parentElement !== g.body || g.body.childElementCount !== 1) g.body.replaceChildren(chatList);
    } else g.body.replaceChildren(h("div", { class: "list" }, ...peek(item)));
    next.push(g.el);
  }
  for (const key of [...groups.keys()]) if (!list.some((i) => i.path === key)) groups.delete(key);
  if (next.length !== host.childElementCount || next.some((el, i) => host.children[i] !== el)) host.replaceChildren(...next);
}

/** Wraps the sidebar's chat list so it can sit under its folder's heading when the project has worktrees. */
export function worktreeGroups(list: HTMLElement, open: (path: string) => Promise<boolean>): HTMLElement {
  chatList = list;
  openFolder = open;
  host = h("div", { class: "chat-groups" }, list);
  changed.on(render);
  render();
  return host;
}

/** The button beside the "Chats" heading. Only a project has worktrees, so it is not there on the home screen. */
export function worktreeButton(): HTMLElement {
  const btn = iconBtn(icons.branch, `New chat in a worktree  ${hint("chat.newWorktree")}`, newWorktreeChat, "wt-new-btn");
  btn.setAttribute("aria-label", "New chat in a worktree");
  const draw = (): void => {
    btn.hidden = !state.project;
  };
  changed.on(draw);
  draw();
  return btn;
}

// ---- commands, and keeping up with what happens outside ---------------------------------

export function registerWorktrees(): void {
  const here = (): WorktreeInfo | undefined => {
    const item = currentWorktree();
    return item && !item.main && !item.missing ? item : undefined;
  };
  register(
    { id: "chat.newWorktree", title: "New chat in a worktree", group: "Chat", keys: ["mod+alt+n"], when: () => !!state.project, run: newWorktreeChat },
    { id: "worktree.merge", title: "Worktree: Merge this branch…", group: "Worktree", when: () => !!here()?.branch, run: () => { const item = here(); if (item) mergeWorktree(item); } },
    { id: "worktree.pr", title: "Worktree: Create a pull request", group: "Worktree", when: () => !!here()?.branch, run: () => { const item = here(); if (item) void createPullRequest(item); } },
    { id: "worktree.remove", title: "Worktree: Keep the branch, remove this worktree…", group: "Worktree", when: () => !!here(), run: () => { const item = here(); if (item) removeWorktree(item, true); } },
    { id: "worktree.discard", title: "Worktree: Discard this worktree…", group: "Worktree", when: () => !!here(), run: () => { const item = here(); if (item) removeWorktree(item, false); } },
    { id: "worktree.project", title: "Worktree: Go back to the project folder", group: "Worktree", when: () => !!here(), run: () => { const main = mainItem(); if (main) void showWorktree(main); } },
  );
  // Branches change in terminals and folders are deleted in file managers: look again when the window comes back.
  window.addEventListener("focus", () => {
    if (state.project) void worktrees.refresh().catch(() => undefined);
  });
  on<{ branch: string }>("worktrees", "gone", ({ branch }) => toast(`The folder of ${branch} is gone, so you are back in the project`, { ms: 6000 }));
}
