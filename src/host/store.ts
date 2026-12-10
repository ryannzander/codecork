/** What survives a restart: the list of projects, and each project's chats. */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { applyEvent, newChat, type Chat, type ChatEvent } from "../core/chat";
import { JsonFile } from "./disk";

const MAX_CHATS = 60;
const MAX_ITEMS = 600;
const MAX_PROJECTS = 40;

export interface ProjectEntry {
  path: string;
  openedAt: number;
  /** Command prefixes the user allowed for good here, e.g. "npm install". */
  rules?: string[];
  /** The user's own dev server, when they do not want CodeCork to run one. */
  devServerUrl?: string;
}

interface ProjectsFile {
  projects: ProjectEntry[];
  /** The project that was open when the app last closed. */
  last?: string;
}

interface ChatsFile {
  chats: Chat[];
  active?: string;
}

export function id(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

export function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => {
    const r = path.resolve(p);
    return process.platform === "win32" || process.platform === "darwin" ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
}

/** A stable file name for a project's data: readable, and unique to the path. */
export function projectKey(dir: string): string {
  const resolved = path.resolve(dir);
  const hash = createHash("sha1").update(process.platform === "win32" || process.platform === "darwin" ? resolved.toLowerCase() : resolved).digest("hex").slice(0, 10);
  const name = path.basename(resolved).replace(/[^\w.-]+/g, "-").slice(0, 40) || "project";
  return `${name}-${hash}`;
}

/** Puts a loaded chat back into a state that makes sense with nothing running. */
export function settle(chat: Chat): Chat {
  for (const item of chat.items) {
    if (item.kind !== "agent") continue;
    if (item.state === "running") item.state = "stopped";
    // The undo stack lives in memory and did not survive.
    item.undoable = false;
    for (const b of item.blocks) {
      if (b.type === "text") delete b.streaming;
      if (b.type === "tool") delete b.running;
      if (b.type === "ask" && b.state === "pending") b.state = "denied";
    }
  }
  return chat;
}

function validChat(c: unknown): c is Chat {
  if (!c || typeof c !== "object") return false;
  const chat = c as Partial<Chat>;
  return typeof chat.id === "string" && typeof chat.title === "string" && Array.isArray(chat.items) && typeof chat.updatedAt === "number";
}

/** One project's chats. */
export class ChatStore {
  private readonly file: JsonFile<ChatsFile>;

  constructor(file: string) {
    this.file = new JsonFile<ChatsFile>(file, { chats: [] }, 800);
    const v = this.file.value;
    v.chats = (Array.isArray(v.chats) ? v.chats : []).filter(validChat).map(settle);
    if (typeof v.active !== "string") delete v.active;
  }

  list(): Chat[] {
    return [...this.file.value.chats].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get(chatId: string | undefined): Chat | undefined {
    return chatId === undefined ? undefined : this.file.value.chats.find((c) => c.id === chatId);
  }

  get active(): string | undefined {
    return this.file.value.active;
  }

  get current(): Chat | undefined {
    return this.get(this.file.value.active);
  }

  open(chatId: string | undefined): void {
    this.file.value.active = chatId;
    this.file.save();
  }

  /** A chat with nothing in it yet, reusing an empty one when there is one. */
  blank(): Chat {
    const empty = this.file.value.chats.find((c) => c.items.length === 0);
    if (empty) {
      empty.updatedAt = Date.now();
      return empty;
    }
    const chat = newChat(id());
    this.file.value.chats.push(chat);
    this.file.save();
    return chat;
  }

  /** The active chat, or a new one when there is none (or `fresh` is asked for and the active one has messages). */
  ensure(fresh = false): Chat {
    const cur = this.current;
    if (cur && (!fresh || cur.items.length === 0)) return cur;
    const chat = this.blank();
    this.open(chat.id);
    return chat;
  }

  remove(chatId: string): void {
    const v = this.file.value;
    v.chats = v.chats.filter((c) => c.id !== chatId);
    if (v.active === chatId) v.active = this.list()[0]?.id;
    this.file.save();
  }

  apply(e: ChatEvent): void {
    const chat = this.get(e.chat);
    if (!chat) return;
    applyEvent(chat, e);
    if (chat.items.length > MAX_ITEMS) chat.items.splice(0, chat.items.length - MAX_ITEMS);
    const v = this.file.value;
    if (v.chats.length > MAX_CHATS) {
      const keep = new Set(this.list().slice(0, MAX_CHATS).map((c) => c.id));
      v.chats = v.chats.filter((c) => keep.has(c.id) || c.id === v.active);
    }
    this.file.save();
  }

  /** A change to the chat that is not an event (a rename, a fork). */
  touch(): void {
    this.file.save();
  }

  add(chat: Chat): void {
    this.file.value.chats.push(chat);
    this.file.save();
  }

  flush(): void {
    this.file.flush();
  }
}

export class Store {
  private readonly projects: JsonFile<ProjectsFile>;
  private readonly chats = new Map<string, ChatStore>();

  constructor(private readonly dataDir: string) {
    fs.mkdirSync(dataDir, { recursive: true });
    this.projects = new JsonFile<ProjectsFile>(path.join(dataDir, "projects.json"), { projects: [] }, 200);
    const v = this.projects.value;
    v.projects = (Array.isArray(v.projects) ? v.projects : []).filter((p) => p && typeof p.path === "string" && typeof p.openedAt === "number");
  }

  // ---- projects -------------------------------------------------------------

  recents(): ProjectEntry[] {
    return this.projects.value.projects;
  }

  project(dir: string): ProjectEntry | undefined {
    return this.projects.value.projects.find((p) => samePath(p.path, dir));
  }

  get last(): string | undefined {
    return this.projects.value.last;
  }

  setLast(dir: string | undefined): void {
    this.projects.value.last = dir;
    this.projects.save();
  }

  /** Moves the project to the top of the list, adding it if it is new. */
  touch(dir: string): ProjectEntry {
    const v = this.projects.value;
    const existing = this.project(dir);
    const entry: ProjectEntry = { ...existing, path: existing?.path ?? path.resolve(dir), openedAt: Date.now() };
    v.projects = [entry, ...v.projects.filter((p) => !samePath(p.path, dir))].slice(0, MAX_PROJECTS);
    this.projects.save();
    return entry;
  }

  forget(dir: string): void {
    const v = this.projects.value;
    v.projects = v.projects.filter((p) => !samePath(p.path, dir));
    if (v.last && samePath(v.last, dir)) delete v.last;
    this.projects.save();
  }

  patch(dir: string, change: Partial<Pick<ProjectEntry, "rules" | "devServerUrl">>): void {
    const entry = this.project(dir);
    if (!entry) return;
    Object.assign(entry, change);
    this.projects.save();
  }

  // ---- chats ----------------------------------------------------------------

  chatsFor(dir: string): ChatStore {
    const key = projectKey(dir);
    let store = this.chats.get(key);
    if (!store) {
      store = new ChatStore(path.join(this.dataDir, "chats", `${key}.json`));
      this.chats.set(key, store);
    }
    return store;
  }

  flush(): void {
    this.projects.flush();
    for (const c of this.chats.values()) c.flush();
  }
}
