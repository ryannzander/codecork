/**
 * The chat thread as data: what the shell draws and what the host stores.
 * Both sides apply the same events with `applyEvent`, so they cannot drift.
 */

import type { Effort, Permission } from "./models";

export type ToolKind = "read" | "search" | "edit" | "create" | "open" | "diff" | "setup" | "run" | "web" | "agent" | "skill" | "tool";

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
  /** The helper that is asking, when it is not the main agent. */
  from?: string;
}

export type SubagentState = "running" | "done" | "failed" | "stopped";

/** Most steps one helper keeps; older ones are counted in `earlier`. */
export const MAX_SUBAGENT_BLOCKS = 200;

/** A helper the agent started for part of the work, with its own steps inside. */
export interface SubagentBlock {
  type: "agent";
  /** The tool-use id that started it; its steps name this id as their parent. */
  id: string;
  /** Which kind of helper, e.g. "Explore" or one of the user's own agents. */
  name: string;
  /** What it was asked to do, in a few words. */
  label: string;
  state: SubagentState;
  blocks: (TextBlock | ToolBlock)[];
  /** What it is doing right now, as the CLI describes it. */
  doing?: string;
  ms?: number;
  tokens?: number;
  /** How many tools it has used. */
  tools?: number;
  /** Steps dropped from the start of `blocks` to keep it small. */
  earlier?: number;
  /** What it handed back when it ended, cut short. */
  report?: string;
  /** Sent off to work by itself: it may still be going when the turn that started it has ended. */
  background?: boolean;
}

export type MarkKind = "cleared" | "compacting" | "compacted" | "failed";

/** A line across the thread: the conversation was cleared or summarised here ("failed": a summary that did not work). */
export interface MarkBlock {
  type: "mark";
  id: string;
  mark: MarkKind;
  /** e.g. "184k → 9k tokens". */
  detail?: string;
  /** The CLI summarised by itself because the window was filling up; nobody asked. */
  auto?: boolean;
}

export type Block = TextBlock | ToolBlock | TodoBlock | AskBlock | SubagentBlock | MarkBlock;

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
  /** The CLI's session id, for picking the conversation back up after a restart. Empty once the chat was cleared. */
  session?: string;
  usage?: Usage;
  /** Set when the chat runs as a cloud session. */
  cloud?: { url: string };
}

export type ToolPatch = Partial<Pick<ToolBlock, "running" | "output" | "error" | "label" | "kind" | "file" | "line" | "added" | "removed">>;
export type SubagentPatch = Partial<Pick<SubagentBlock, "state" | "doing" | "ms" | "tokens" | "tools" | "name" | "label" | "report" | "background">>;

export type ChatEvent =
  | { type: "user"; chat: string; item: UserItem }
  | { type: "start"; chat: string; turn: string }
  | { type: "delta"; chat: string; turn: string; text: string }
  /** `parent` names the helper that said or did it; without one it is the main agent. */
  | { type: "text"; chat: string; turn: string; text: string; parent?: string }
  | { type: "tool"; chat: string; turn: string; block: ToolBlock; parent?: string }
  | { type: "end"; chat: string; turn: string; state: TurnState; detail?: string; ms?: number; undoable?: boolean }
  | { type: "undone"; chat: string; turn: string }
  | { type: "title"; chat: string; title: string }
  /** Updates the tool row with this id, wherever it is: its output arrived, or it finished. */
  | { type: "patch"; chat: string; turn: string; id: string; patch: ToolPatch }
  | { type: "todo"; chat: string; turn: string; items: TodoBlock["items"] }
  | { type: "ask"; chat: string; turn: string; block: AskBlock }
  | { type: "answer"; chat: string; turn: string; id: string; state: AskState }
  | { type: "usage"; chat: string; usage: Usage }
  | { type: "config"; chat: string; model?: string; effort?: Effort; permission?: Permission; session?: string; cloud?: { url: string } }
  /** A helper started. */
  | { type: "agent"; chat: string; turn: string; block: SubagentBlock }
  /** News about the helper with this id: progress, or how it ended. */
  | { type: "agent-patch"; chat: string; turn: string; id: string; patch: SubagentPatch }
  /** A line across the thread; one with the same id replaces the earlier one. */
  | { type: "mark"; chat: string; turn: string; block: MarkBlock };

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

function helper(item: AgentItem, id: string): SubagentBlock | undefined {
  for (const b of item.blocks) if (b.type === "agent" && b.id === id) return b;
  return undefined;
}

/** The tool row with this id, in the turn itself or inside one of its helpers. */
function row(item: AgentItem, id: string): ToolBlock | undefined {
  for (const b of item.blocks) {
    if (b.type === "tool" && b.id === id) return b;
    if (b.type === "agent") {
      const inner = b.blocks.find((n) => n.type === "tool" && n.id === id);
      if (inner?.type === "tool") return inner;
    }
  }
  return undefined;
}

function nest(into: SubagentBlock, block: TextBlock | ToolBlock): void {
  into.blocks.push(block);
  // A helper can take hundreds of steps; the thread is stored and drawn whole, so only the latest are kept.
  const over = into.blocks.length - MAX_SUBAGENT_BLOCKS;
  if (over > 0) {
    into.blocks.splice(0, over);
    into.earlier = (into.earlier ?? 0) + over;
  }
}

/**
 * Puts a turn's blocks at rest: nothing streaming, running or waiting.
 * Used when a turn ends, and when a stored chat is loaded with nothing running.
 *
 * `outlive`: the turn ended well and its process lives on, so a helper that was sent off to work by itself is
 * still at it; the news of how it ended comes later, with a later turn.
 */
export function settleBlocks(item: AgentItem, outlive = false): void {
  // A summary that never finished leaves no line behind. Removed in place: whoever holds the list keeps seeing the turn's blocks.
  for (let i = item.blocks.length - 1; i >= 0; i--) {
    const b = item.blocks[i]!;
    if (b.type === "mark" && b.mark === "compacting") item.blocks.splice(i, 1);
  }
  for (const b of item.blocks) {
    if (b.type === "text") delete b.streaming;
    if (b.type === "tool") delete b.running;
    if (b.type === "ask" && b.state === "pending") b.state = "denied";
    if (b.type === "agent") {
      if (b.state === "running" && !(outlive && b.background)) b.state = "stopped";
      delete b.doing;
      for (const n of b.blocks) {
        if (n.type === "text") delete n.streaming;
        else delete n.running;
      }
    }
  }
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
  // The one exception is news of a helper it had sent off to work by itself, which may outlive it.
  if (item.state !== "running" && e.type !== "agent-patch") return;
  const last = item.blocks[item.blocks.length - 1];
  switch (e.type) {
    case "delta":
      if (last?.type === "text" && last.streaming) last.text += e.text;
      else item.blocks.push({ type: "text", text: e.text, streaming: true });
      break;
    case "text": {
      if (e.parent !== undefined) {
        // A helper's words go inside its block; with no such helper they are dropped rather than shown as the agent's own.
        const into = helper(item, e.parent);
        const tail = into?.blocks[into.blocks.length - 1];
        if (into && !(tail?.type === "text" && tail.text === e.text)) nest(into, { type: "text", text: e.text });
        break;
      }
      // The finished block replaces whatever was streamed for it.
      if (last?.type === "text" && last.streaming) {
        last.text = e.text;
        delete last.streaming;
      } else if (!(last?.type === "text" && last.text === e.text)) {
        item.blocks.push({ type: "text", text: e.text });
      }
      break;
    }
    case "tool": {
      if (e.parent !== undefined) {
        const into = helper(item, e.parent);
        if (into) nest(into, { ...e.block });
        break;
      }
      if (last?.type === "text") delete last.streaming;
      // A copy: the row is patched later, and the event may be held by whoever sent it.
      item.blocks.push({ ...e.block });
      break;
    }
    case "patch": {
      const found = row(item, e.id);
      if (found) Object.assign(found, e.patch);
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
    case "agent":
      if (helper(item, e.block.id)) break;
      if (last?.type === "text") delete last.streaming;
      item.blocks.push({ ...e.block, blocks: e.block.blocks.map((b) => ({ ...b })) });
      break;
    case "agent-patch": {
      const found = helper(item, e.id);
      if (!found) break;
      // A helper that is over stays over: a late progress line must not bring it back. What it handed back may
      // still arrive, since the CLI says "it ended" and "here is its answer" in two messages.
      if (found.state !== "running") {
        if (e.patch.report && !found.report) found.report = e.patch.report;
        break;
      }
      // Only what the news names changes: a field it leaves out keeps what was known.
      for (const [key, value] of Object.entries(e.patch)) if (value !== undefined) (found as unknown as Record<string, unknown>)[key] = value;
      if (found.state !== "running") {
        delete found.doing;
        for (const n of found.blocks) {
          if (n.type === "text") delete n.streaming;
          else delete n.running;
        }
      }
      break;
    }
    case "mark": {
      const at = item.blocks.findIndex((b) => b.type === "mark" && b.id === e.block.id);
      if (last?.type === "text") delete last.streaming;
      if (at >= 0) item.blocks[at] = { ...e.block };
      else item.blocks.push({ ...e.block });
      break;
    }
    case "end":
      settleBlocks(item, e.state === "done");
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

/** Where the conversation the agent still knows begins: just after the last time it was cleared. */
export function clearedAt(chat: Chat): number {
  for (let i = chat.items.length - 1; i >= 0; i--) {
    const item = chat.items[i]!;
    if (item.kind === "agent" && item.blocks.some((b) => b.type === "mark" && b.mark === "cleared")) return i + 1;
  }
  return 0;
}

/** Files a turn changed, its helpers' changes included. */
function changed(item: AgentItem): string[] {
  const files = new Set<string>();
  const take = (b: Block): void => {
    if (b.type === "tool" && (b.kind === "edit" || b.kind === "create") && b.file) files.add(b.file);
  };
  for (const b of item.blocks) {
    take(b);
    if (b.type === "agent") b.blocks.forEach(take);
  }
  return [...files];
}

/**
 * Earlier turns as plain text, for a fresh Claude process that has to pick a
 * conversation back up (after a window reload, or after Stop). Nothing from
 * before the chat was last cleared is included: that was the point of clearing.
 */
export function transcript(chat: Chat, cap = 6000): string {
  const lines: string[] = [];
  for (const item of chat.items.slice(clearedAt(chat))) {
    if (item.kind === "user") {
      lines.push(`User${item.circle ? ` (circled ${item.circle.label})` : ""}: ${item.text}`);
    } else {
      const text = item.blocks.map((b) => (b.type === "text" ? b.text : "")).filter(Boolean).join("\n");
      const files = changed(item);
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
