/** The sidebar: this project's chats, the projects, and whatever views other parts add (files, changes). */
import { hint } from "./commands";
import { ago, h, iconBtn, swapKeeping } from "./dom";
import { icons } from "./icons";
import { ask, confirm, menu, toast } from "./menu";
import { morph, smoothList } from "./motion";
import { split } from "./panes";
import { app, on } from "./rpc";
import { openSettings } from "./settings";
import { changed, dropChat, save, saved, state } from "./store";
import { pickProject, startScratch } from "./home";
import * as tree from "./layout/tree";
import { dock, newChat, openChat } from "./workspace";
import { worktreeButton, worktreeGroups } from "./worktrees";
import { modelInfo } from "../core/models";

export interface RailView {
  id: string;
  title: string;
  icon: string;
  /** Built the first time the view is shown. */
  create(): { el: HTMLElement; shown?(): void };
  /** A small number on the view's button (changed files), or 0. */
  count?: () => number;
}

const views: RailView[] = [];
const ORDER = ["chats", "files", "changes", "prs", "cloud"];
const built = new Map<string, { el: HTMLElement; shown?(): void }>();
let current = saved("rail.view", "chats");

const el = h("aside", { class: "rail", "aria-label": "Sidebar" });
const switcher = h("div", { class: "rail-switch", role: "tablist" });
const body = h("div", { class: "rail-body" });
const led = h("i", { class: "led" });
const footText = h("span", { class: "foot-text" });
const chatList = h("div", { class: "list chats" });
const projectList = h("div", { class: "list projects" });

export function registerRailView(view: RailView): void {
  if (views.some((v) => v.id === view.id)) return;
  views.push(view);
  // Views register from wherever they live; the sidebar shows them in one fixed order.
  const rank = (v: RailView): number => (ORDER.indexOf(v.id) + 1 || ORDER.length + 1);
  views.sort((a, b) => rank(a) - rank(b));
  renderSwitch();
}

/** Redraws the counts on the view buttons. */
export function refreshRail(): void {
  renderSwitch();
}

export function showRailView(id: string): void {
  if (!views.some((v) => v.id === id)) return;
  current = id;
  save("rail.view", id);
  setRail(true);
  renderSwitch();
  renderBody();
}

export function railOpen(): boolean {
  return saved("rail.open", true);
}

export function setRail(open: boolean): void {
  save("rail.open", open);
  // The sidebar slides and the panes follow it; their real sizes change once, at the start.
  const root = document.documentElement;
  if (root.classList.contains("no-rail") === open) morph([el, ...document.querySelectorAll<HTMLElement>(".main")], () => root.classList.toggle("no-rail", !open));
  // Panes measure themselves; let the width settle first.
  setTimeout(() => dock.resized(), 200);
}

function renderSwitch(): void {
  switcher.hidden = views.length < 2 || !state.project;
  switcher.replaceChildren(
    ...views.map((v) => {
      const n = v.count?.() ?? 0;
      return h(
        "button",
        { type: "button", role: "tab", class: v.id === current ? "on" : "", "aria-selected": String(v.id === current), title: v.title, onclick: () => showRailView(v.id) },
        h("i", { html: v.icon }),
        h("span", {}, v.title),
        n ? h("b", {}, String(n > 99 ? "99+" : n)) : null,
      );
    }),
  );
}

function renderBody(): void {
  const id = state.project && views.some((v) => v.id === current) ? current : "chats";
  const view = views.find((v) => v.id === id)!;
  let made = built.get(id);
  if (!made) {
    made = view.create();
    built.set(id, made);
  }
  if (body.firstElementChild !== made.el) body.replaceChildren(made.el);
  made.shown?.();
}

// ---- chats and projects -------------------------------------------------------------

function chatMenu(id: string, title: string, at: HTMLElement | { x: number; y: number }): void {
  menu(at, [
    { label: "Open beside the current chat", icon: icons.splitRight, run: () => openChat(id, { side: true }) },
    { label: "Open in a new tab", icon: icons.plus, run: () => openChat(id, { tab: true }) },
    { sep: true },
    {
      label: "Rename…",
      icon: icons.pencil,
      run: () => void ask({ title: "Rename chat", value: title, ok: "Rename" }).then((t) => { if (t) void app.renameChat(id, t); }),
    },
    { label: "Copy as Markdown", icon: icons.copy, run: () => void app.exportChat(id).then((md) => navigator.clipboard.writeText(md)).then(() => toast("Chat copied")) },
    { label: "Branch into a new chat", icon: icons.fork, run: () => void app.forkChat(id).then((c) => c && openChat(c.id)) },
    { sep: true },
    { label: "Delete", icon: icons.trash, danger: true, run: () => void deleteChat(id, title) },
  ]);
}

export async function deleteChat(id: string, title: string): Promise<void> {
  if (!(await confirm("Delete this chat?", `"${title}" and its history will be gone. Files it changed stay as they are.`))) return;
  const pane = `chat:${id}`;
  let gone = false;
  if (dock.has(pane)) {
    // Keep a chat on screen: put a fresh one where this one was.
    const others = tree.panes(dock.layout).filter((p) => split(p).kind === "chat" && p !== pane);
    if (others.length === 0) {
      let fresh = await app.newChat();
      if (fresh?.id === id) {
        // An empty chat is handed back as the "new" one, so it has to go before a fresh one can be made.
        await app.deleteChat(id);
        gone = true;
        fresh = await app.newChat();
      }
      if (fresh) {
        const next = `chat:${fresh.id}`;
        // The keyboard goes to the fresh chat, not back to a list row that has just disappeared.
        dock.update((l) => tree.activate(tree.replace(l, pane, next), next), { animate: false, focus: true });
      }
    } else await dock.close(pane);
  }
  if (!gone) await app.deleteChat(id);
  dropChat(id);
}

function renderChats(): void {
  const open = new Set(tree.panes(dock.layout).filter((p) => split(p).kind === "chat").map((p) => split(p).arg));
  const focused = tree.activePane(dock.layout);
  swapKeeping(
    chatList,
    ...(state.chats.length
      ? state.chats.map((c) => {
          const row = h(
            "button",
            {
              type: "button",
              "data-key": c.id,
              class: `row${focused === `chat:${c.id}` ? " active" : open.has(c.id) ? " open" : ""}`,
              "data-id": c.id,
              title: c.title,
              onclick: (e: MouseEvent) => openChat(c.id, { side: e.altKey, tab: e.metaKey || e.ctrlKey }),
              onauxclick: (e: MouseEvent) => e.button === 1 && openChat(c.id, { tab: true }),
              oncontextmenu: (e: MouseEvent) => {
                e.preventDefault();
                // From the keyboard there is no pointer position: hang the menu on the row.
                chatMenu(c.id, c.title, e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : (e.currentTarget as HTMLElement));
              },
              // Everything under "More", without a mouse: the menu itself, rename and delete.
              onkeydown: (e: KeyboardEvent) => {
                if (e.target !== e.currentTarget || e.metaKey || e.ctrlKey || e.altKey) return;
                if (e.key === "F10" && e.shiftKey) chatMenu(c.id, c.title, e.currentTarget as HTMLElement);
                else if (e.key === "F2") void ask({ title: "Rename chat", value: c.title, ok: "Rename" }).then((t) => { if (t) void app.renameChat(c.id, t); });
                else if (e.key === "Delete" || e.key === "Backspace") void deleteChat(c.id, c.title);
                else return;
                e.preventDefault();
              },
            },
            c.cloud ? h("i", { class: "ic", html: icons.cloud }) : null,
            h("span", { class: "name" }, c.title),
            c.waiting ? h("i", { class: "dot wait", title: "Waiting for your answer" }) : c.running ? h("i", { class: "dot", title: "Working" }) : h("span", { class: "when" }, ago(c.updatedAt)),
            h("i", {
              class: "act",
              title: "More",
              html: icons.more,
              onclick: (e: MouseEvent) => {
                e.stopPropagation();
                chatMenu(c.id, c.title, e.currentTarget as HTMLElement);
              },
            }),
          );
          return row;
        })
      : [h("div", { class: "empty" }, state.project ? "No chats yet" : "Chats live in a project")]),
  );
}

function projectMenu(path: string, name: string, at: { x: number; y: number }): void {
  menu(at, [
    { label: "Open", icon: icons.folder, run: () => void openProject(path) },
    { sep: true },
    { label: "Remove from this list", detail: "The folder itself is not touched", icon: icons.x, run: () => void confirm(`Remove ${name}?`, "It leaves this list. The folder and its files stay on disk.", "Remove").then((ok) => { if (ok) void app.forgetProject(path); }) },
  ]);
}

/** Opens a folder, asking first when it has never been opened here. True once it is open. */
export async function openProject(path: string, trusted = false): Promise<boolean> {
  let r = await app.openProject(path, trusted);
  if ("confirm" in r) {
    const dir = r.confirm;
    const yes = await confirm(
      "Open this folder?",
      `${dir.replace(/^\/(Users|home)\/[^/]+/, "~")}\n\nThe agent will follow instructions found in this folder, and CodeCork will offer to run the command that starts it. Only open folders you trust.`,
      "Open",
      "primary",
    );
    if (!yes) return false;
    r = await app.openProject(dir, true);
  }
  if ("error" in r) toast(r.error, { bad: true });
  return "ok" in r;
}

function renderProjects(): void {
  swapKeeping(
    projectList,
    ...(state.projects.length
      ? state.projects.map((p) =>
          h(
            "button",
            {
              type: "button",
              "data-key": p.path,
              class: `row${p.current ? " active" : ""}`,
              "data-id": p.path,
              title: p.path,
              onclick: () => void openProject(p.path),
              oncontextmenu: (e: MouseEvent) => {
                e.preventDefault();
                projectMenu(p.path, p.name, { x: e.clientX, y: e.clientY });
              },
            },
            h("i", { class: "ic", html: icons.folder }),
            h("span", { class: "name" }, p.name),
            p.running ? h("i", { class: "dot", title: "Working" }) : null,
          ),
        )
      : [h("div", { class: "empty" }, "Nothing here yet")]),
  );
}

function renderFoot(): void {
  led.className = `led${state.problem ? " bad" : ""}`;
  footText.textContent = state.problem ? "Claude unavailable" : `Claude · ${modelInfo(state.settings.model).name}`;
  footText.title = state.problem ?? `Default model for new chats. v${state.version}`;
}

function render(): void {
  renderSwitch();
  renderBody();
  renderChats();
  renderProjects();
  renderFoot();
}

export function createRail(): HTMLElement {
  registerRailView({
    id: "chats",
    title: "Chats",
    icon: icons.chat,
    create: () => ({
      el: h(
        "div",
        { class: "rail-chats" },
        h("button", { type: "button", class: "row new", onclick: () => (state.project ? void newChat() : startScratch()) }, h("i", { class: "ic", html: icons.compose }), h("span", { class: "name" }, "New chat"), h("kbd", {}, hint("chat.new"))),
        h("div", { class: "section" }, h("span", {}, "Chats"), worktreeButton()),
        // The chat list itself, or the same list under its folder's heading when the project has worktrees.
        worktreeGroups(chatList, openProject),
        h(
          "div",
          { class: "section" },
          h("span", {}, "Projects"),
          iconBtn(icons.folder, "Open a folder", () => void pickProject()),
          iconBtn(icons.plus, "New project", () => startScratch()),
        ),
        projectList,
      ),
    }),
  });
  el.append(
    h("div", { class: "rail-head" }, h("span", { class: "brand" }, "CodeCork")),
    switcher,
    body,
    h("div", { class: "rail-foot" }, led, footText, iconBtn(icons.gear, `Settings  ${hint("app.settings")}`, () => openSettings())),
  );
  // The lists are redrawn whole; these carry each row from one drawing to the next.
  smoothList(chatList, { key: (row) => row.dataset.id, active: ".row.active", exits: true });
  smoothList(projectList, { key: (row) => row.dataset.id, active: ".row.active", exits: true });
  smoothList(switcher, { axis: "x", key: (b) => b.title, active: ".on" });
  changed.on(render);
  dock.changed.on(renderChats);
  // "5m" becomes "6m" without anything else happening.
  setInterval(() => {
    if (!document.hidden) renderChats();
  }, 60_000);
  setRail(railOpen());
  render();
  return el;
}

// A folder handed to the app from outside (dropped on its icon, named on the command line of a running app): the same question.
on<{ path: string }>("app", "confirm-open", ({ path }) => void openProject(path));
void app.waitingFolder().then((path) => void (path && openProject(path)), () => undefined);

/** Puts a button in the row at the foot of the sidebar, just before the settings one. For parts that live in files of their own. */
export function addRailFoot(button: HTMLElement): void {
  el.querySelector(".rail-foot")?.lastElementChild?.before(button);
}
