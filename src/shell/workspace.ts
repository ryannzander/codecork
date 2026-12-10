/**
 * The one dock in the window, and the rules for where things open: chats
 * replace each other in the chat column, files gather in a code group, the
 * terminal sits under the preview. Everything can be dragged somewhere else
 * afterwards, and each project remembers its own arrangement.
 */
import { register } from "./commands";
import { debounce, Emitter } from "./dom";
import { Dock } from "./layout/dock";
import * as tree from "./layout/tree";
import type { Layout, Side } from "./layout/tree";
import { toast } from "./menu";
import { kindOf, split } from "./panes";
import { app, on, service } from "./rpc";
import { projectChanged, projectKey, putChat, save, saved, state } from "./store";

export const dock = new Dock();

/** Asks an open file pane to scroll to a line. File panes also read `pendingReveal` when they are created. */
export const fileReveal = new Emitter<{ file: string; line: number; flash?: [number, number] }>();
export const pendingReveal = new Map<string, number>();
/** The text a diff pane compares against, keyed by file, set just before the pane opens. */
export const diffBase = new Map<string, string>();
/** One line about what the agent is doing right now, or null. */
export const status = new Emitter<string | null>();

const kindIs = (...kinds: string[]) => (pane: string): boolean => kinds.includes(split(pane).kind);
const isCode = kindIs("file", "diff");
const isBottom = kindIs("term", "logs");

function groupWith(l: Layout, test: (pane: string) => boolean): tree.Group | undefined {
  const focus = tree.focused(l);
  if (focus?.tabs.some(test)) return focus;
  return tree.groups(l).find((g) => g.tabs.some(test));
}

// ---- layouts ----------------------------------------------------------------------

export function defaultLayout(chat?: string): Layout {
  let l = tree.empty();
  if (chat) l = tree.open(l, `chat:${chat}`);
  l = tree.open(l, "preview", chat ? { zone: "right", share: 0.6 } : {});
  const first = tree.groups(l)[0];
  return first ? tree.focusGroup(l, first.id) : l;
}

// `save` batches its own writes and flushes them when the window closes.
const persist = (l: Layout): void => save(projectKey("layout"), l);

/** Restores this project's layout, or builds the default one around the active chat. */
export async function loadLayout(): Promise<void> {
  if (!state.project) {
    dock.set(tree.empty());
    return;
  }
  const chats = new Set(state.chats.map((c) => c.id));
  const stored = saved<unknown>(projectKey("layout"), null);
  let l = stored ? tree.sanitize(stored, (pane) => !!kindOf(pane) && (split(pane).kind !== "chat" || chats.has(split(pane).arg)) && split(pane).kind !== "diff") : tree.empty();
  if (!tree.panes(l).some(kindIs("chat"))) {
    // Always a chat to type into: the active one, or a fresh one.
    let id = state.active && chats.has(state.active) ? state.active : undefined;
    if (!id) {
      const made = await app.newChat();
      if (made) {
        putChat(made);
        id = made.id;
      }
    }
    if (id) l = l.root ? tree.openAtEdge(l, `chat:${id}`, "left", 0.4) : defaultLayout(id);
  }
  if (!l.root) l = defaultLayout();
  dock.set(l);
  dock.focusActive();
}

dock.changed.on((l) => {
  if (state.project) persist(l);
});
projectChanged.on(() => {
  void loadLayout();
});

// ---- opening things ---------------------------------------------------------------

export interface OpenChatOptions {
  /** Keep what is open and add this beside it. */
  side?: boolean;
  /** Add as another tab in the chat column. */
  tab?: boolean;
}

export function openChat(id: string, opts: OpenChatOptions = {}): void {
  const pane = `chat:${id}`;
  const l = dock.layout;
  if (tree.has(l, pane)) {
    dock.focus(pane);
    return;
  }
  const home = groupWith(l, kindIs("chat"));
  if (!home) {
    dock.update((x) => (x.root ? tree.openAtEdge(x, pane, "left", 0.4) : tree.open(x, pane)), { focus: true });
    return;
  }
  if (opts.side) dock.open(pane, { group: home.id, zone: "right" });
  else if (opts.tab) dock.open(pane, { group: home.id });
  else {
    // The usual case: the chat column shows one conversation, and picking another swaps it.
    const showing = kindIs("chat")(home.active) ? home.active : home.tabs.find(kindIs("chat"))!;
    dock.update((x) => tree.activate(tree.replace(x, showing, pane), pane), { animate: false, focus: true });
  }
}

export async function newChat(opts: OpenChatOptions = {}): Promise<void> {
  if (!state.project) return;
  const chat = await app.newChat();
  if (!chat) return;
  putChat(chat);
  openChat(chat.id, opts);
}

/** Shows a project file in the code group, creating the group beside the preview if there is none. */
export function openFile(file: string, line?: number, opts: { keepFocus?: boolean } = {}): void {
  if (!state.project || !file) return;
  const pane = `file:${file}`;
  if (line) pendingReveal.set(file, line);
  const l = dock.layout;
  if (tree.has(l, pane)) {
    dock.update((x) => tree.activate(x, pane), { focus: !opts.keepFocus });
    if (line) fileReveal.emit({ file, line });
    return;
  }
  place(pane, isCode, () => {
    const preview = tree.groupOf(l, "preview");
    // Three columns need room; on a narrow window code shares the preview's space as a tab.
    const wide = dock.el.clientWidth >= 1180;
    if (preview) return wide ? { group: preview.id, zone: "right" as const, share: 0.5 } : { group: preview.id };
    return { zone: "right" as const, share: 0.55 };
  }, !opts.keepFocus);
}

export function openDiff(file: string, before: string): void {
  diffBase.set(file, before);
  const pane = `diff:${file}`;
  if (dock.has(pane)) {
    dock.focus(pane);
    return;
  }
  place(pane, isCode, () => {
    const preview = tree.groupOf(dock.layout, "preview");
    return preview ? { group: preview.id } : { zone: "right" as const };
  });
}

function place(pane: string, family: (pane: string) => boolean, fallback: () => tree.Where, focus = true): void {
  const home = groupWith(dock.layout, family);
  const where = home ? { group: home.id } : fallback();
  dock.update((x) => tree.open(x, pane, where), { focus });
}

export function openTerminal(fresh = false): void {
  const l = dock.layout;
  const existing = tree.panes(l).filter(kindIs("term"));
  if (existing.length && !fresh) {
    dock.focus(existing[existing.length - 1]!);
    return;
  }
  const next = (taken: number[]): void => openBottom(`term:${Math.max(0, ...taken) + 1}`);
  const shown = existing.map((p) => Number(split(p).arg) || 0);
  if (!fresh) return next(shown);
  // Shells whose tabs are hidden keep their numbers; a new terminal must not land on one of them.
  void service<{ list(): Array<{ id: string }> }>("term")
    .list()
    .then((live) => live.map((t) => Number(t.id) || 0), () => [] as number[])
    .then((live) => next([...shown, ...live]));
}

export function openBottom(pane: string): void {
  if (dock.has(pane)) {
    dock.focus(pane);
    return;
  }
  place(pane, isBottom, () => {
    const l = dock.layout;
    const above = tree.groupOf(l, "preview") ?? groupWith(l, isCode) ?? tree.focused(l);
    return above ? { group: above.id, zone: "down" as const, share: 0.34 } : {};
  });
}

export function openPreview(): void {
  if (dock.has("preview")) {
    dock.focus("preview");
    return;
  }
  const l = dock.layout;
  const code = groupWith(l, isCode);
  if (code) dock.open("preview", { group: code.id, index: 0 });
  else dock.update((x) => (x.root ? tree.openAtEdge(x, "preview", "right", 0.58) : tree.open(x, "preview")), { focus: true });
}

/** Opens the pane if it is closed, focuses it if it is in the background, closes it if it is already in front. */
export function toggle(pane: string, open: () => void): void {
  const l = dock.layout;
  if (!tree.has(l, pane)) open();
  else if (tree.visible(l, pane) && tree.focused(l)?.id === tree.groupOf(l, pane)?.id) void dock.close(pane);
  else dock.focus(pane);
}

export function toggleTerminal(): void {
  const l = dock.layout;
  const terms = tree.panes(l).filter(kindIs("term"));
  const focusedPane = tree.activePane(l);
  if (focusedPane && kindIs("term")(focusedPane)) {
    // Hide the whole terminal group; the shells keep running until their tabs are closed.
    const g = tree.groupOf(l, focusedPane)!;
    const back = groupWith(l, kindIs("chat"));
    dock.update((x) => tree.closeWhere(x, (p) => g.tabs.includes(p) && isBottom(p)), { focus: false });
    if (back) dock.focus(back.active);
  } else if (terms.length) dock.focus(terms[terms.length - 1]!);
  else openTerminal();
}

// ---- what the agent asks the window to do ------------------------------------------

on<{ file: string; line: number }>("editor", "present", ({ file, line }) => openFile(file, line, { keepFocus: true }));
on<{ file: string; line: number }>("editor", "reveal", ({ file, line }) => {
  if (dock.has(`file:${file}`)) fileReveal.emit({ file, line });
});
on<{ file: string; start: number; end: number }>("editor", "highlight", ({ file, start, end }) => {
  if (dock.has(`file:${file}`)) fileReveal.emit({ file, line: start, flash: [start, end] });
});
on<{ file: string; before: string }>("editor", "diff", ({ file, before }) => openDiff(file, before));
on<{ file: string }>("editor", "removed", ({ file }) => {
  if (dock.has(`file:${file}`)) void dock.close(`file:${file}`);
});
on<{ text: string | null }>("editor", "status", ({ text }) => status.emit(text));

// ---- commands -----------------------------------------------------------------------

const inProject = (): boolean => !!state.project;
const focusedPane = (): string | undefined => tree.activePane(dock.layout);
const sideCommand = (side: Side, label: string, key: string) => [
  {
    id: `window.focus.${side}`,
    title: `Focus the pane ${label}`,
    group: "Window",
    keys: [`mod+alt+${key}`],
    when: inProject,
    run: () => dock.update((l) => tree.focusSide(l, side), { focus: true }),
  },
  {
    id: `window.move.${side}`,
    title: `Move this tab ${label}`,
    group: "Window",
    keys: [`mod+alt+shift+${key}`],
    when: inProject,
    run: () => {
      const pane = focusedPane();
      if (pane) dock.update((l) => tree.movePane(l, pane, side), { focus: true });
    },
  },
];

export function registerWindowCommands(): void {
  register(
    {
      id: "window.close",
      title: "Close this tab",
      group: "Window",
      keys: ["mod+w", "alt+w"],
      when: inProject,
      run: () => {
        const pane = focusedPane();
        if (!pane) return;
        // The last chat stays: there is always somewhere to type.
        if (kindIs("chat")(pane) && tree.panes(dock.layout).filter(kindIs("chat")).length === 1) {
          toast("The last chat stays open");
          return;
        }
        void dock.close(pane);
      },
    },
    { id: "window.next", title: "Next tab", group: "Window", keys: ["ctrl+tab", "mod+shift+]", "alt+."], when: inProject, run: () => dock.update((l) => tree.cycle(l, 1), { animate: false, focus: true }) },
    { id: "window.prev", title: "Previous tab", group: "Window", keys: ["ctrl+shift+tab", "mod+shift+[", "alt+,"], when: inProject, run: () => dock.update((l) => tree.cycle(l, -1), { animate: false, focus: true }) },
    {
      id: "window.maximize",
      title: "Maximise or restore this pane",
      group: "Window",
      keys: ["mod+shift+m", "mod+shift+enter"],
      when: inProject,
      run: () => dock.update((l) => tree.toggleMax(l), { focus: true }),
    },
    {
      id: "window.splitRight",
      title: "Split this tab to the right",
      group: "Window",
      keys: ["mod+\\"],
      when: inProject,
      run: () => {
        const pane = focusedPane();
        const g = pane ? tree.groupOf(dock.layout, pane) : undefined;
        if (pane && g) dock.update((l) => tree.move(l, pane, g.id, "right"), { focus: true });
      },
    },
    {
      id: "window.splitDown",
      title: "Split this tab downwards",
      group: "Window",
      keys: ["mod+shift+\\"],
      when: inProject,
      run: () => {
        const pane = focusedPane();
        const g = pane ? tree.groupOf(dock.layout, pane) : undefined;
        if (pane && g) dock.update((l) => tree.move(l, pane, g.id, "down"), { focus: true });
      },
    },
    { id: "window.equalize", title: "Make all panes the same size", group: "Window", when: inProject, run: () => dock.update((l) => tree.equalize(l)) },
    {
      id: "window.tabLeft",
      title: "Move this tab left in its group",
      group: "Window",
      keys: ["mod+shift+pageup"],
      when: inProject,
      run: () => {
        const pane = focusedPane();
        if (pane) dock.update((l) => tree.shiftTab(l, pane, -1), { animate: false });
      },
    },
    {
      id: "window.tabRight",
      title: "Move this tab right in its group",
      group: "Window",
      keys: ["mod+shift+pagedown"],
      when: inProject,
      run: () => {
        const pane = focusedPane();
        if (pane) dock.update((l) => tree.shiftTab(l, pane, 1), { animate: false });
      },
    },
    ...sideCommand("left", "to the left", "left"),
    ...sideCommand("right", "to the right", "right"),
    ...sideCommand("up", "above", "up"),
    ...sideCommand("down", "below", "down"),
    ...Array.from({ length: 9 }, (_v, i) => ({
      id: `window.group.${i + 1}`,
      title: `Focus pane ${i + 1}`,
      group: "Window",
      keys: [`mod+${i + 1}`, `alt+${i + 1}`],
      when: () => inProject() && tree.groups(dock.layout).length > i,
      run: () => {
        const g = tree.groups(dock.layout)[i];
        if (g) dock.update((l) => tree.focusGroup(l, g.id), { focus: true });
      },
    })),
    {
      id: "layout.chat",
      title: "Layout: chat only",
      group: "Layout",
      keys: ["mod+alt+1"],
      when: inProject,
      run: () => dock.update((l) => tree.closeWhere(l, (p) => !kindIs("chat")(p)), { focus: true }),
    },
    {
      id: "layout.preview",
      title: "Layout: chat and preview",
      group: "Layout",
      keys: ["mod+alt+2"],
      when: inProject,
      run: () => {
        const chat = tree.panes(dock.layout).find(kindIs("chat"));
        dock.set(defaultLayout(chat ? split(chat).arg : undefined), true);
        dock.focusActive();
      },
    },
    {
      id: "layout.code",
      title: "Layout: chat, preview and code",
      group: "Layout",
      keys: ["mod+alt+3"],
      when: inProject,
      run: () => {
        if (!dock.has("preview")) openPreview();
        void app.browse().catch(() => undefined);
        openEntry();
      },
    },
    { id: "layout.reset", title: "Reset the layout", group: "Layout", when: inProject, run: () => { save(projectKey("layout"), null); void loadLayout(); } },
    { id: "view.preview", title: "Show or hide the preview", group: "View", keys: ["mod+shift+v"], when: inProject, run: () => toggle("preview", openPreview) },
    { id: "view.terminal", title: "Show or hide the terminal", group: "View", keys: ["mod+j", "ctrl+`"], when: inProject, run: toggleTerminal },
    { id: "terminal.new", title: "New terminal", group: "Terminal", keys: ["mod+shift+j"], when: inProject, run: () => openTerminal(true) },
    { id: "view.logs", title: "Show the dev server log", group: "View", when: inProject, run: () => openBottom("logs") },
    { id: "view.code", title: "Show the code", group: "View", keys: ["mod+e"], when: inProject, run: openEntry },
    { id: "chat.new", title: "New chat", group: "Chat", keys: ["mod+n", "alt+n"], when: inProject, run: () => void newChat() },
    { id: "chat.newSide", title: "New chat beside this one", group: "Chat", keys: ["mod+shift+n"], when: inProject, run: () => void newChat({ side: true }) },
    {
      id: "chat.focus",
      title: "Go to the message box",
      group: "Chat",
      keys: ["mod+l"],
      when: inProject,
      run: () => {
        const g = groupWith(dock.layout, kindIs("chat"));
        const pane = g && (kindIs("chat")(g.active) ? g.active : g.tabs.find(kindIs("chat")));
        if (pane) dock.focus(pane);
      },
    },
  );
}

/** The file most worth looking at first: what the agent touched last, or the page everything starts from. */
function openEntry(): void {
  const open = tree.panes(dock.layout).find(kindIs("file"));
  if (open) {
    dock.focus(open);
    return;
  }
  void (async () => {
    const files = (await import("./rpc")).service<{ all(): string[] }>("files");
    const all = await files.all();
    const pick = ["app/page.tsx", "src/app/page.tsx", "app/page.jsx", "src/app/page.jsx", "app/page.js", "pages/index.tsx", "src/App.tsx", "src/main.tsx", "index.html", "README.md", "package.json"].find((f) => all.includes(f)) ?? all[0];
    if (pick) openFile(pick);
    else toast("This project has no files yet");
  })();
}
