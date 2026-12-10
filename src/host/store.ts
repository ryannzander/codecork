/** What survives a restart: the list of projects, and each project's chats. */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { applyEvent, newChat, settleBlocks, type Chat, type ChatEvent, type Item } from "../core/chat";
import { JsonFile } from "./disk";
import { cleanStoredRun, type StoredRun } from "./run";

const MAX_CHATS = 60;
const MAX_ITEMS = 600;
const MAX_PROJECTS = 40;
/** Worktrees are listed under their project, so they get a limit of their own and never push a project off the list. */
const MAX_WORKTREES = 120;

/** What makes a project entry a worktree of another project. */
export interface WorktreeLink {
  /** The project folder it belongs to (the one shown in the list). */
  parent: string;
  /** The top of the working tree; the entry's own folder can be a subfolder of it in a monorepo. */
  top: string;
  /** The branch it is on, as last seen. */
  branch?: string;
  /** The branch it was started from: where "Merge" goes by default. */
  base?: string;
  /** CodeCork created the folder (as opposed to finding a worktree someone made in a terminal). */
  made?: boolean;
  createdAt: number;
}

export interface ProjectEntry {
  path: string;
  openedAt: number;
  /** Command prefixes the user allowed for good here, e.g. "npm install". */
  rules?: string[];
  /** The user's own dev server, when they do not want CodeCork to run one. */
  devServerUrl?: string;
  /** How the preview is started here, once the user has approved or written it. */
  run?: StoredRun;
  /** Set when this folder is a git worktree of another project. */
  worktree?: WorktreeLink;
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
    settleBlocks(item);
  }
  return chat;
}

function validChat(c: unknown): c is Chat {
  if (!c || typeof c !== "object") return false;
  const chat = c as Partial<Chat>;
  return typeof chat.id === "string" && typeof chat.title === "string" && Array.isArray(chat.items) && typeof chat.updatedAt === "number";
}

function validBlock(b: unknown): boolean {
  if (!b || typeof b !== "object") return false;
  const block = b as Record<string, unknown>;
  switch (block.type) {
    case "text":
      return typeof block.text === "string";
    case "tool":
      return typeof block.label === "string";
    case "todo":
      return Array.isArray(block.items) && block.items.every((t) => !!t && typeof t === "object" && typeof (t as { text?: unknown }).text === "string");
    case "ask":
      return typeof block.id === "string" && typeof block.title === "string" && typeof block.detail === "string";
    case "agent": {
      // A helper holds steps of its own; a bad one among them is dropped the same way.
      if (typeof block.id !== "string" || typeof block.name !== "string" || typeof block.label !== "string" || !Array.isArray(block.blocks)) return false;
      block.blocks = block.blocks.filter((n) => validBlock(n) && ((n as { type: unknown }).type === "text" || (n as { type: unknown }).type === "tool"));
      if (block.state !== "done" && block.state !== "failed" && block.state !== "running") block.state = "stopped";
      if (block.report !== undefined && typeof block.report !== "string") delete block.report;
      if (block.background !== undefined && block.background !== true) delete block.background;
      return true;
    }
    case "mark":
      return typeof block.id === "string" && (block.mark === "cleared" || block.mark === "compacting" || block.mark === "compacted" || block.mark === "failed");
    default:
      return false;
  }
}

/** Drops what a damaged or hand-edited file put where a message should be: one bad entry must not cost the project its chats. */
function validItem(i: unknown): i is Item {
  if (!i || typeof i !== "object") return false;
  const item = i as { kind?: unknown; id?: unknown; text?: unknown; blocks?: unknown; state?: unknown };
  if (typeof item.id !== "string") return false;
  if (item.kind === "user") return typeof item.text === "string";
  if (item.kind !== "agent" || !Array.isArray(item.blocks)) return false;
  item.blocks = item.blocks.filter(validBlock);
  if (item.state !== "done" && item.state !== "failed" && item.state !== "running") item.state = "stopped";
  return true;
}

const LOOPBACK = /^(localhost|[\w-]+(\.[\w-]+)*\.localhost|127(\.\d{1,3}){3}|0\.0\.0\.0|\[::1\])$/i;

/** A dev server address the preview can be pointed at, or null. */
export function devServerAddress(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 500) return null;
  const text = value.trim();
  try {
    const url = new URL(text);
    // This machine only: what the preview shows can ask the agent for changes, which is not a power to hand to a site elsewhere.
    return (url.protocol === "http:" || url.protocol === "https:") && LOOPBACK.test(url.hostname) ? text : null;
  } catch {
    return null;
  }
}

/** One project's chats. */
export class ChatStore {
  private readonly file: JsonFile<ChatsFile>;

  constructor(file: string) {
    this.file = new JsonFile<ChatsFile>(file, { chats: [] }, 800);
    const v = this.file.value;
    v.chats = (Array.isArray(v.chats) ? v.chats : []).filter(validChat).map((chat) => {
      chat.items = chat.items.filter(validItem);
      return settle(chat);
    });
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
    for (const p of v.projects) {
      // Rules decide what runs without asking, and the address is handed to the proxy: neither is taken on trust from the file.
      if (p.rules !== undefined) p.rules = Array.isArray(p.rules) ? p.rules.filter((r) => typeof r === "string" && r.length > 0 && r.length <= 200) : [];
      const url = devServerAddress(p.devServerUrl);
      if (url) p.devServerUrl = url;
      else delete p.devServerUrl;
      // The Run setting is a command line that is started without asking again: only a well-formed one is kept.
      const run = cleanStoredRun(p.run);
      if (run) p.run = run;
      else delete p.run;
      const w = p.worktree as Partial<WorktreeLink> | undefined;
      // A link that is not whole is dropped: the folder is then just a project again.
      if (w !== undefined && !(w && typeof w === "object" && typeof w.parent === "string" && typeof w.top === "string" && typeof w.createdAt === "number" && (w.branch === undefined || typeof w.branch === "string") && (w.base === undefined || typeof w.base === "string"))) delete p.worktree;
    }
    if (typeof v.last !== "string") delete v.last;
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
    let projects = 0;
    let worktrees = 0;
    v.projects = [entry, ...v.projects.filter((p) => !samePath(p.path, dir))].filter((p) => (p.worktree ? ++worktrees <= MAX_WORKTREES : ++projects <= MAX_PROJECTS));
    this.projects.save();
    return entry;
  }

  forget(dir: string): void {
    const v = this.projects.value;
    v.projects = v.projects.filter((p) => !samePath(p.path, dir));
    if (v.last && samePath(v.last, dir)) delete v.last;
    this.projects.save();
  }

  patch(dir: string, change: Partial<Pick<ProjectEntry, "rules" | "devServerUrl" | "run" | "worktree">>): void {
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

  /** Deletes a folder's chats for good. Only for a worktree that has been thrown away: nothing can run there again. */
  dropChats(dir: string): void {
    const key = projectKey(dir);
    // Written out first, so a save that was waiting cannot bring the file back after it is deleted.
    this.chats.get(key)?.flush();
    this.chats.delete(key);
    fs.rmSync(path.join(this.dataDir, "chats", `${key}.json`), { force: true });
  }

  flush(): void {
    this.projects.flush();
    for (const c of this.chats.values()) c.flush();
  }
}
