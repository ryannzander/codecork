/** What survives a window reload: this project's chats, the list of projects, and a message waiting for a new project to open. */
import * as path from "node:path";
import type * as vscode from "vscode";
import { applyEvent, newChat, type Chat, type ChatEvent } from "../core/chat";

const CHATS = "codecork.chats";
const ACTIVE = "codecork.activeChat";
const PROJECTS = "codecork.projects";
const PENDING = "codecork.pending";
const MAX_CHATS = 30;
const MAX_ITEMS = 400;

export interface Recent {
  path: string;
  openedAt: number;
}

/** A first message typed on the home screen, carried across the reload that opens the new project. */
export interface Pending {
  path: string;
  text: string;
  images: string[];
  at: number;
}

export class Store {
  private chats: Chat[];
  private active: string | undefined;
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.chats = context.workspaceState.get<Chat[]>(CHATS, []);
    this.active = context.workspaceState.get<string>(ACTIVE);
    // Nothing is running after a reload, whatever the saved thread says.
    for (const chat of this.chats) {
      for (const item of chat.items) {
        if (item.kind !== "agent") continue;
        if (item.state === "running") item.state = "stopped";
        // The undo stack lives in memory and did not survive.
        item.undoable = false;
        for (const b of item.blocks) if (b.type === "text") delete b.streaming;
      }
    }
  }

  // ---- chats ----------------------------------------------------------------

  list(): Chat[] {
    return [...this.chats].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get(id: string | undefined): Chat | undefined {
    return this.chats.find((c) => c.id === id);
  }

  get current(): Chat | undefined {
    return this.get(this.active);
  }

  open(id: string | undefined): void {
    this.active = id;
    void this.context.workspaceState.update(ACTIVE, id);
  }

  /** The active chat, or a new one when there is none or it is not empty and `fresh` is asked for. */
  ensure(fresh = false): Chat {
    const cur = this.current;
    if (cur && (!fresh || cur.items.length === 0)) return cur;
    const empty = this.chats.find((c) => c.items.length === 0);
    const chat = empty ?? newChat(id());
    if (!empty) this.chats.push(chat);
    this.open(chat.id);
    this.save();
    return chat;
  }

  remove(chatId: string): void {
    this.chats = this.chats.filter((c) => c.id !== chatId);
    if (this.active === chatId) this.open(this.list()[0]?.id);
    this.save();
  }

  apply(e: ChatEvent): void {
    const chat = this.get(e.chat);
    if (!chat) return;
    applyEvent(chat, e);
    if (chat.items.length > MAX_ITEMS) chat.items.splice(0, chat.items.length - MAX_ITEMS);
    this.save();
  }

  private save(): void {
    // Streaming text arrives many times a second; one write a second is plenty.
    this.timer ??= setTimeout(() => this.flush(), 1000);
  }

  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    const keep = this.list().slice(0, MAX_CHATS);
    this.chats = keep;
    void this.context.workspaceState.update(CHATS, keep);
  }

  // ---- projects -------------------------------------------------------------

  recents(): Recent[] {
    return this.context.globalState.get<Recent[]>(PROJECTS, []);
  }

  touch(dir: string): void {
    const rest = this.recents().filter((r) => !samePath(r.path, dir));
    void this.context.globalState.update(PROJECTS, [{ path: dir, openedAt: Date.now() }, ...rest].slice(0, 20));
  }

  forget(dir: string): void {
    void this.context.globalState.update(PROJECTS, this.recents().filter((r) => !samePath(r.path, dir)));
  }

  setPending(p: Pending): Thenable<void> {
    return this.context.globalState.update(PENDING, p);
  }

  /** The waiting first message for `dir`, removed as it is read. Stale ones are dropped. */
  takePending(dir: string): Pending | undefined {
    const p = this.context.globalState.get<Pending>(PENDING);
    if (!p) return undefined;
    if (!samePath(p.path, dir)) {
      if (Date.now() - p.at > 10 * 60_000) void this.context.globalState.update(PENDING, undefined);
      return undefined;
    }
    void this.context.globalState.update(PENDING, undefined);
    return Date.now() - p.at < 10 * 60_000 ? p : undefined;
  }
}

export function id(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => {
    const r = path.resolve(p);
    return process.platform === "win32" || process.platform === "darwin" ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
}
