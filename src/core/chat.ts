/**
 * The chat thread as data: what the shell draws and what the host stores.
 * Both sides apply the same events with `applyEvent`, so they cannot drift.
 */

import type { Effort, Permission } from "./models";

export type ToolKind = "read" | "search" | "edit" | "create" | "open" | "diff" | "setup" | "run" | "web" | "agent";

export interface TextBlock {
  type: "text";
  text: string;
  /** Still arriving; the next delta appends to it. */
  streaming?: boolean;
}

export interface ToolBlock {
  type: "tool";
  kind: ToolKind;
  label: string;
  /** Project-relative file the line refers to; clicking opens it. */
  file?: string;
  line?: number;
  added?: number;
  removed?: number;
  error?: boolean;
  /** The CLI's tool-use id, so the result can be attached to this row later. */
  id?: string;
  /** Still running (a command, a fetch). */
  running?: boolean;
  /** What a command printed, capped. */
  output?: string;
}

export type TodoStatus = "pending" | "active" | "done";

/** The agent's own checklist for the turn. Each update replaces the last. */
export interface TodoBlock {
  type: "todo";
  items: { text: string; status: TodoStatus }[];
}

export type AskState = "pending" | "allowed" | "denied";

/** The agent wants to do something that needs a yes. */
export interface AskBlock {
  type: "ask";
  id: string;
  /** "Run a command", "Fetch a page"… */
  title: string;
  /** The command or URL itself. */
  detail: string;
  state: AskState;
  /** Offered as "Always allow …" for this project, e.g. `npm install`. */
  rule?: string;
}

export type Block = TextBlock | ToolBlock | TodoBlock | AskBlock;

/** Where the chat's context window stands after the latest reply. */
export interface Usage {
  /** Tokens in the window now. */
  context: number;
  /** Size of the window. */
  window: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** List-price cost of the chat so far, in dollars, as the CLI reports it. */
  cost: number;
  turns: number;
}

/** What was circled in the preview, when the message came from the lasso. */
export interface CircleRef {
  label: string;
  file?: string;
  line?: number;
}

export interface UserItem {
  kind: "user";
  id: string;
  text: string;
  images?: number;
  circle?: CircleRef;
}

export type TurnState = "running" | "done" | "failed" | "stopped";

export interface AgentItem {
  kind: "agent";
  /** The turn id; also the id of the task that made the edits. */
  id: string;
  blocks: Block[];
  state: TurnState;
  detail?: string;
  ms?: number;
  /** The turn changed files and can be reverted. */
  undoable?: boolean;
  undone?: boolean;
}

export type Item = UserItem | AgentItem;

export interface Chat {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  items: Item[];
  /** Per-chat choices; unset means the app default. */
  model?: string;
  effort?: Effort;
  permission?: Permission;
  /** The CLI's session id, for picking the conversation back up after a restart. */
  session?: string;
  usage?: Usage;
  /** Set when the chat runs as a cloud session. */
  cloud?: { url: string };
}

export type ChatEvent =
  | { type: "user"; chat: string; item: UserItem }
  | { type: "start"; chat: string; turn: string }
  | { type: "delta"; chat: string; turn: string; text: string }
  | { type: "text"; chat: string; turn: string; text: string }
  | { type: "tool"; chat: string; turn: string; block: ToolBlock }
  | { type: "end"; chat: string; turn: string; state: TurnState; detail?: string; ms?: number; undoable?: boolean }
  | { type: "undone"; chat: string; turn: string }
  | { type: "title"; chat: string; title: string }
  /** Updates the tool row with this id: its output arrived, or it finished. */
  | { type: "patch"; chat: string; turn: string; id: string; patch: Partial<Pick<ToolBlock, "running" | "output" | "error" | "label">> }
  | { type: "todo"; chat: string; turn: string; items: TodoBlock["items"] }
  | { type: "ask"; chat: string; turn: string; block: AskBlock }
  | { type: "answer"; chat: string; turn: string; id: string; state: AskState }
  | { type: "usage"; chat: string; usage: Usage }
  | { type: "config"; chat: string; model?: string; effort?: Effort; permission?: Permission; session?: string; cloud?: { url: string } };

export function newChat(id: string, now = Date.now()): Chat {
  return { id, title: "New chat", createdAt: now, updatedAt: now, items: [] };
}

function turn(chat: Chat, id: string): AgentItem | undefined {
  for (let i = chat.items.length - 1; i >= 0; i--) {
    const item = chat.items[i]!;
    if (item.kind === "agent" && item.id === id) return item;
  }
  return undefined;
}

/** Mutates `chat` in place. Events for another chat or an unknown turn are ignored. */
export function applyEvent(chat: Chat, e: ChatEvent, now = Date.now()): void {
  if (e.chat !== chat.id) return;
  chat.updatedAt = now;
  if (e.type === "user") {
    chat.items.push(e.item);
    return;
  }
  if (e.type === "title") {
    chat.title = e.title;
    return;
  }
  if (e.type === "usage") {
    chat.usage = e.usage;
    return;
  }
  if (e.type === "config") {
    if (e.model !== undefined) chat.model = e.model;
    if (e.effort !== undefined) chat.effort = e.effort;
    if (e.permission !== undefined) chat.permission = e.permission;
    if (e.session !== undefined) chat.session = e.session;
    if (e.cloud !== undefined) chat.cloud = e.cloud;
    return;
  }
  if (e.type === "start") {
    if (!turn(chat, e.turn)) chat.items.push({ kind: "agent", id: e.turn, blocks: [], state: "running" });
    return;
  }
  const item = turn(chat, e.turn);
  if (!item) return;
  if (e.type === "undone") {
    item.undone = true;
    item.undoable = false;
    return;
  }
  // A turn that is over stays as it ended: a straggler must not set it running, streaming or asking again.
  if (item.state !== "running") return;
  const last = item.blocks[item.blocks.length - 1];
  switch (e.type) {
    case "delta":
      if (last?.type === "text" && last.streaming) last.text += e.text;
      else item.blocks.push({ type: "text", text: e.text, streaming: true });
      break;
    case "text":
      // The finished block replaces whatever was streamed for it.
      if (last?.type === "text" && last.streaming) {
        last.text = e.text;
        delete last.streaming;
      } else if (!(last?.type === "text" && last.text === e.text)) {
        item.blocks.push({ type: "text", text: e.text });
      }
      break;
    case "tool":
      if (last?.type === "text") delete last.streaming;
      // A copy: the row is patched later, and the event may be held by whoever sent it.
      item.blocks.push({ ...e.block });
      break;
    case "patch": {
      const row = item.blocks.find((b) => b.type === "tool" && b.id === e.id);
      if (row) Object.assign(row, e.patch);
      break;
    }
    case "todo": {
      // One checklist per turn, updated in place where it first appeared.
      const at = item.blocks.findIndex((b) => b.type === "todo");
      if (last?.type === "text") delete last.streaming;
      if (at >= 0) item.blocks[at] = { type: "todo", items: e.items };
      else item.blocks.push({ type: "todo", items: e.items });
      break;
    }
    case "ask":
      if (last?.type === "text") delete last.streaming;
      item.blocks.push({ ...e.block });
      break;
    case "answer": {
      const ask = item.blocks.find((b) => b.type === "ask" && b.id === e.id);
      if (ask?.type === "ask") ask.state = e.state;
      break;
    }
    case "end":
      for (const b of item.blocks) {
        if (b.type === "text") delete b.streaming;
        // Nothing is still running or waiting once the turn is over.
        if (b.type === "tool") delete b.running;
        if (b.type === "ask" && b.state === "pending") b.state = "denied";
      }
      item.state = e.state;
      item.detail = e.detail;
      item.ms = e.ms;
      item.undoable = item.undone ? false : e.undoable;
      break;
  }
}

/** A chat's name in the list: the first thing the user asked, cut to a few words. */
export function titleFrom(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= 42) return clean || "New chat";
  const cut = clean.slice(0, endsInHalfPair(clean, 42) ? 41 : 42);
  const space = cut.lastIndexOf(" ");
  return `${cut.slice(0, space > 20 ? space : 42)}…`;
}

/**
 * Earlier turns as plain text, for a fresh Claude process that has to pick a
 * conversation back up (after a window reload, or after Stop).
 */
export function transcript(chat: Chat, cap = 6000): string {
  const lines: string[] = [];
  for (const item of chat.items) {
    if (item.kind === "user") {
      lines.push(`User${item.circle ? ` (circled ${item.circle.label})` : ""}: ${item.text}`);
    } else {
      const text = item.blocks.map((b) => (b.type === "text" ? b.text : "")).filter(Boolean).join("\n");
      const files = [...new Set(item.blocks.flatMap((b) => (b.type === "tool" && (b.kind === "edit" || b.kind === "create") && b.file ? [b.file] : [])))];
      const note = item.undone ? " (the user undid these changes)" : "";
      if (text || files.length) lines.push(`You: ${text}${files.length ? `\n[changed: ${files.join(", ")}]${note}` : ""}`);
    }
  }
  const all = lines.join("\n\n");
  if (all.length <= cap) return all;
  // Never start in the middle of a character: half an emoji makes the request invalid.
  const from = all.length - cap;
  return `…${all.slice(isLowSurrogate(all.charCodeAt(from)) ? from + 1 : from)}`;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** True when cutting `text` to `length` would keep the first half of a surrogate pair and drop the second. */
function endsInHalfPair(text: string, length: number): boolean {
  const code = text.charCodeAt(length - 1);
  return code >= 0xd800 && code <= 0xdbff && isLowSurrogate(text.charCodeAt(length));
}
