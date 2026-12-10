/**
 * The Claude Code session behind the chats, as the window sees it: what it offers (commands, skills, helpers,
 * plugins, MCP servers), and the two views about it (memory, and the list of what is offered). Small on purpose:
 * it is loaded with the window, the views themselves only when one is opened.
 */
import type { Capabilities } from "../core/claude/session";
import type { ClaudeApi } from "../host/services/claude";
import type { MemoryApi } from "../host/services/memory";
import { register } from "./commands";
import { Emitter } from "./dom";
import * as tree from "./layout/tree";
import { toast } from "./menu";
import { lazyPane, registerPane, split } from "./panes";
import { app, on, service } from "./rpc";
import { projectChanged, state } from "./store";
import { dock } from "./workspace";

export type { Capabilities };

export const claude = service<ClaudeApi>("claude");
export const memory = service<MemoryApi>("memory");

/** Line icons in the style of ./icons (16px grid, 1.3 stroke), for the things only this feature draws. */
const svg = (body: string): string =>
  `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
export const sessionIcons = {
  memory: svg(`<path d="M3.25 3.5h3.5A1.25 1.25 0 0 1 8 4.75v8a1.25 1.25 0 0 0-1.25-1.25h-3.5v-8Z"/><path d="M12.75 3.5h-3.5A1.25 1.25 0 0 0 8 4.75v8a1.25 1.25 0 0 1 1.25-1.25h3.5v-8Z"/>`),
  plug: svg(`<path d="M6 2.5v3M10 2.5v3M4.5 5.5h7v2a3.5 3.5 0 0 1-7 0v-2ZM8 11v2.5"/>`),
  helper: svg(`<circle cx="8" cy="5.25" r="2.25"/><path d="M3.5 13c.4-2.3 2.2-3.75 4.5-3.75s4.1 1.45 4.5 3.75"/>`),
  skill: svg(`<path d="M8.75 2.25 4 9h3.5l-.25 4.75L12 7H8.5l.25-4.75Z"/>`),
  slash: svg(`<path d="m9.75 3-3.5 10"/>`),
};

// ---- what the session offers --------------------------------------------------

const EMPTY: Capabilities = { commands: [], agents: [], plugins: [], servers: [], terminalOnly: [], known: false };
let caps: Capabilities = EMPTY;
let asked = false;
export const capabilitiesChanged = new Emitter<Capabilities>();

function take(next: Capabilities): void {
  caps = next;
  capabilitiesChanged.emit(next);
}

/** What chat sessions in this project offer, as last heard. The first call asks the host; changes arrive by themselves. */
export function capabilities(): Capabilities {
  if (!asked && state.project) {
    asked = true;
    void claude.capabilities().then(take, () => (asked = false));
  }
  return caps;
}

/** Asks the CLI again how its MCP servers are doing. */
export async function refreshCapabilities(): Promise<Capabilities> {
  const next = await claude.capabilities(true);
  take(next);
  return next;
}

on<Capabilities>("claude", "capabilities", take);
projectChanged.on(() => {
  asked = false;
  take(EMPTY);
});

// ---- the views -----------------------------------------------------------------

/** Memory and the capabilities list open where files do: beside the chat, as tabs. */
function openSide(pane: string): void {
  if (!state.project) return;
  if (dock.has(pane)) {
    dock.focus(pane);
    return;
  }
  const l = dock.layout;
  const family = (p: string): boolean => ["file", "diff", "memory", "session"].includes(split(p).kind);
  const home = tree.groups(l).find((g) => g.tabs.some(family)) ?? tree.groupOf(l, "preview");
  dock.update((x) => tree.open(x, pane, home ? { group: home.id } : { zone: "right", share: 0.55 }), { focus: true });
}

export const openMemory = (): void => openSide("memory");
export const openCapabilities = (): void => openSide("session");

// ---- things a chat can be told to do ---------------------------------------------

/** Starts the chat over with an empty context. The messages stay, with a line where it was cleared. */
export async function clearChat(chat: string): Promise<void> {
  try {
    const r = await claude.clear(chat);
    if ("error" in r) toast(r.error, { bad: true });
  } catch (err) {
    toast((err as Error).message, { bad: true });
  }
}

/** Asks the CLI to summarise the conversation so far, which frees most of the context window. */
export function compactChat(chat: string, keep = ""): void {
  void app.send({ chat, text: `/compact${keep ? ` ${keep}` : ""}`, images: [] }).then((r) => {
    if ("error" in r) toast(r.error, { bad: true });
  }, (err: Error) => toast(err.message, { bad: true }));
}

/** Adds one line to the project's memory file. */
export async function remember(note: string): Promise<void> {
  try {
    const { where } = await memory.remember(note);
    toast(`Added to ${where}. New chats will know it.`, { action: "Open memory", run: openMemory });
  } catch (err) {
    toast((err as Error).message, { bad: true });
  }
}

/** The chat the keyboard is in, or the one showing. */
function currentChat(): string | undefined {
  const l = dock.layout;
  const active = tree.activePane(l);
  const pane = active && split(active).kind === "chat" ? active : tree.groups(l).map((g) => g.active).find((p) => split(p).kind === "chat");
  return pane ? split(pane).arg : undefined;
}

/** Registers the two views and their commands. Cheap: nothing is fetched or built until one is used. */
export function registerSession(): void {
  registerPane(lazyPane({ kind: "memory", title: () => "Memory", icon: sessionIcons.memory, canClose: async () => (await import("./panes/memory")).closing() }, () => import("./panes/memory")));
  registerPane(lazyPane({ kind: "session", title: () => "Skills and tools", icon: sessionIcons.plug }, () => import("./panes/capabilities")));
  const project = (): boolean => !!state.project;
  register(
    { id: "memory.open", title: "Open memory", group: "Claude", when: project, run: openMemory },
    { id: "claude.capabilities", title: "Show skills, plugins and MCP servers", group: "Claude", when: project, run: openCapabilities },
    {
      id: "chat.clear",
      title: "Clear this chat's context",
      group: "Chat",
      when: () => !!currentChat(),
      run: () => {
        const chat = currentChat();
        if (chat) void clearChat(chat);
      },
    },
    {
      id: "chat.compact",
      title: "Summarise this chat to free up context",
      group: "Chat",
      when: () => !!currentChat(),
      run: () => {
        const chat = currentChat();
        if (chat) compactChat(chat);
      },
    },
  );
}
