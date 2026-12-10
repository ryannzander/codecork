/**
 * The chat thread as data: what the shell draws and what the host stores.
 * Both sides apply the same events with `applyEvent`, so they cannot drift.
 */

export type ToolKind = "read" | "search" | "edit" | "create" | "open" | "diff" | "setup";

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
}

export type Block = TextBlock | ToolBlock;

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
}

export type ChatEvent =
  | { type: "user"; chat: string; item: UserItem }
  | { type: "start"; chat: string; turn: string }
  | { type: "delta"; chat: string; turn: string; text: string }
  | { type: "text"; chat: string; turn: string; text: string }
  | { type: "tool"; chat: string; turn: string; block: ToolBlock }
  | { type: "end"; chat: string; turn: string; state: TurnState; detail?: string; ms?: number; undoable?: boolean }
  | { type: "undone"; chat: string; turn: string }
  | { type: "title"; chat: string; title: string };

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
  if (e.type === "start") {
    if (!turn(chat, e.turn)) chat.items.push({ kind: "agent", id: e.turn, blocks: [], state: "running" });
    return;
  }
  const item = turn(chat, e.turn);
  if (!item) return;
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
      item.blocks.push(e.block);
      break;
    case "end":
      for (const b of item.blocks) if (b.type === "text") delete b.streaming;
      item.state = e.state;
      item.detail = e.detail;
      item.ms = e.ms;
      item.undoable = e.undoable;
      break;
    case "undone":
      item.undone = true;
      item.undoable = false;
      break;
  }
}

/** A chat's name in the list: the first thing the user asked, cut to a few words. */
export function titleFrom(text: string): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= 42) return clean || "New chat";
  const cut = clean.slice(0, 42);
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
  return all.length > cap ? `…${all.slice(-cap)}` : all;
}
