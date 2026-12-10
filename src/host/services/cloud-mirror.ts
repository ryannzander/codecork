/**
 * A cloud session's conversation, turned into the same chat events a local chat is made of, so the chat
 * pane draws it without knowing where the agent runs.
 *
 * What comes in is the CLI's stream-json: `user` and `assistant` messages, `stream_event` text deltas,
 * `result` at the end of each turn, and `control_request` when the agent needs a yes or an answer. A stream
 * that is opened again replays the conversation from its start, so every message is remembered by its id
 * and only what is new gets through. Nothing here touches a process or a file.
 */
import { createHash } from "node:crypto";
import type { AskBlock, ChatEvent, TodoStatus, ToolBlock, ToolKind, TurnState } from "../../core/chat";

/** One line of the CLI's stream-json output, as far as it is read here. */
export interface StreamMessage {
  type?: unknown;
  subtype?: unknown;
  uuid?: unknown;
  /** Set on messages repeated from before this stream was opened. */
  isReplay?: unknown;
  message?: { role?: unknown; content?: unknown };
  event?: { type?: unknown; delta?: { type?: unknown; text?: unknown } };
  request_id?: unknown;
  request?: { subtype?: unknown; tool_name?: unknown; input?: unknown; tool_use_id?: unknown };
  is_error?: unknown;
  result?: unknown;
  state?: unknown;
  [key: string]: unknown;
}

/** What the session is doing, as far as its stream has said. */
export type Phase = "working" | "waiting" | "done" | "failed" | "stopped";

/** A question the agent put to the person (not a permission): answered with words, not yes or no. */
export interface Question {
  request: string;
  /** The questions still open, first one next. */
  questions: { question: string; options: string[] }[];
}

export interface MirrorState {
  /** Short ids of the messages already in the chat. */
  seen: string[];
  /** The turn that was running when this was saved. */
  turn?: string;
  /** Messages put in the chat from here whose own copy has not come back on the stream yet. */
  echoes: string[];
}

interface PendingAsk {
  request: string;
  tool?: string;
  /** The tool call the question is about, to notice when it was settled somewhere else. */
  toolUse?: string;
  input: Record<string, unknown>;
  /** The questions of an AskUserQuestion and the answers collected so far. */
  questions?: { question: string; options: string[] }[];
  answers?: Record<string, string>;
}

const MAX_SEEN = 6000;
const MAX_OUTPUT = 4000;
const PR_URL = /https:\/\/github\.[a-z0-9.-]+\/[\w.-]+\/[\w.-]+\/pull\/\d+/i;
const BRANCH = /^(?!-)[\w./-]{1,200}$/;

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object").map((x) => x as Record<string, unknown>) : []);
const clip = (text: string, cap = MAX_OUTPUT): string => (text.length > cap ? `${text.slice(0, cap)}\n…` : text);
/** Ids are kept short: a long conversation has thousands, and they are saved with the session. */
const short = (uuid: string): string => createHash("sha1").update(uuid).digest("hex").slice(0, 12);

/** The text a tool returned, whichever of the two shapes it came in. */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  return list(content).map((c) => str(c.text)).filter(Boolean).join("\n");
}

/** A file path as it reads best in one line: inside the repository when it can be told, else its last parts. */
export function shortPath(file: string, repo?: string): string {
  const clean = file.replace(/\\/g, "/");
  if (repo) {
    const at = clean.lastIndexOf(`/${repo}/`);
    if (at >= 0) return clean.slice(at + repo.length + 2);
  }
  const parts = clean.split("/").filter(Boolean);
  return parts.length <= 3 ? parts.join("/") : `…/${parts.slice(-3).join("/")}`;
}

/** A line in the thread for a tool the cloud agent used. Files there are not files here, so nothing links. */
export function toolRow(name: string, input: Record<string, unknown>, id: string | undefined, repo?: string): ToolBlock | null {
  const row = (kind: ToolKind, label: string, running = false): ToolBlock => ({ type: "tool", kind, label: label.replace(/\s+/g, " ").trim().slice(0, 400) || name, id, ...(running ? { running: true } : {}) });
  const file = str(input.file_path) || str(input.notebook_path) || str(input.path);
  switch (name) {
    case "Bash":
      return row("run", str(input.command), true);
    case "Read":
      return row("read", shortPath(file, repo));
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit":
      return row("edit", shortPath(file, repo));
    case "Write":
      return row("create", shortPath(file, repo));
    case "Grep":
    case "Glob":
      return row("search", str(input.pattern));
    case "WebFetch":
      return row("web", str(input.url).replace(/^https?:\/\//, ""), true);
    case "WebSearch":
      return row("web", str(input.query), true);
    case "Task":
    case "Agent":
      return row("agent", str(input.description) || "a helper", true);
    case "TodoWrite":
    case "AskUserQuestion":
      return null;
    default:
      // Anything else (a connector's tool, a newer built-in): named plainly, with no verb in front.
      return row("setup", name.replace(/^mcp__/, "").replace(/__/g, ": ").replace(/_/g, " "));
  }
}

function todoItems(input: Record<string, unknown>): { text: string; status: TodoStatus }[] {
  return list(input.todos)
    .map((t) => ({ text: str(t.content) || str(t.text), status: (t.status === "completed" ? "done" : t.status === "in_progress" ? "active" : "pending") as TodoStatus }))
    .filter((t) => t.text)
    .slice(0, 50);
}

function questionsOf(input: Record<string, unknown>): { question: string; options: string[] }[] {
  return list(input.questions)
    .map((q) => ({ question: str(q.question), options: list(q.options).map((o) => str(o.label)).filter(Boolean).slice(0, 8) }))
    .filter((q) => q.question)
    .slice(0, 4);
}

/** How a question reads in the thread. */
function questionText(q: { question: string; options: string[] }): string {
  return [`**${q.question}**`, ...q.options.map((o, i) => `${i + 1}. ${o}`)].join("\n");
}

/** What the permission card says for a tool the agent wants to use. */
function askBlock(request: string, tool: string, input: Record<string, unknown>): AskBlock {
  const title: Record<string, string> = { Bash: "Run a command", WebFetch: "Fetch a page", WebSearch: "Search the web", Edit: "Edit a file", Write: "Create a file", MultiEdit: "Edit a file", ExitPlanMode: "Go ahead with this plan" };
  const detail = str(input.command) || str(input.url) || str(input.query) || str(input.file_path) || str(input.plan) || JSON.stringify(input).slice(0, 600);
  return { type: "ask", id: request, title: title[tool] ?? `Use ${tool}`, detail: detail.slice(0, 2000), state: "pending" };
}

export class Mirror {
  /** Undefined until the stream has said anything about it. */
  phase: Phase | undefined;
  /** The branch the session pushed and the pull request it opened, once either was seen go by. */
  work: { branch?: string; pr?: string } = {};
  /** When the newest message that was not a replay came in. */
  activity = 0;
  private readonly seen: Set<string>;
  private readonly order: string[];
  private turn: string | undefined;
  private echoes: string[];
  private readonly asks = new Map<string, PendingAsk>();
  /** Which rows take a result: tool-use id to whether its output is worth showing. */
  private readonly rows = new Map<string, boolean>();
  /** A stop was asked for: the turn that ends next was stopped, not finished. */
  private stopping = false;
  private seq = 0;

  constructor(
    private readonly chat: string,
    saved: Partial<MirrorState> = {},
    /** The repository's name, to shorten the paths the agent reports. */
    private readonly repo?: string,
  ) {
    this.order = (Array.isArray(saved.seen) ? saved.seen : []).filter((s) => typeof s === "string").slice(-MAX_SEEN);
    this.seen = new Set(this.order);
    this.turn = typeof saved.turn === "string" ? saved.turn : undefined;
    this.echoes = (Array.isArray(saved.echoes) ? saved.echoes : []).filter((s) => typeof s === "string").slice(-20);
    if (this.turn) this.phase = "working";
  }

  /** What has to be saved for the next start of the app to carry on where this left off. */
  state(): MirrorState {
    return { seen: [...this.order], turn: this.turn, echoes: [...this.echoes] };
  }

  /** The question waiting for words, if there is one. */
  question(): Question | undefined {
    for (const ask of this.asks.values()) {
      if (!ask.questions) continue;
      const open = ask.questions.filter((q) => !(q.question in (ask.answers ?? {})));
      if (open.length) return { request: ask.request, questions: open };
    }
    return undefined;
  }

  /** True while a permission card of this chat still waits for its answer. */
  asking(id: string): boolean {
    const ask = this.asks.get(id);
    return !!ask && !ask.questions;
  }

  get running(): boolean {
    return this.turn !== undefined;
  }

  private remember(uuid: string): boolean {
    if (!uuid) return true;
    const key = short(uuid);
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    this.order.push(key);
    if (this.order.length > MAX_SEEN) this.seen.delete(this.order.shift()!);
    return true;
  }

  private open(out: ChatEvent[], hint: string): string {
    if (!this.turn) {
      this.turn = `ct-${hint ? short(hint) : `${Date.now().toString(36)}${this.seq++}`}`;
      out.push({ type: "start", chat: this.chat, turn: this.turn });
    }
    this.phase = this.asks.size ? "waiting" : "working";
    return this.turn;
  }

  private close(out: ChatEvent[], state: TurnState, detail?: string): void {
    if (!this.turn) return;
    out.push({ type: "end", chat: this.chat, turn: this.turn, state, detail });
    this.turn = undefined;
    this.asks.clear();
    this.rows.clear();
  }

  private note(text: string): void {
    const pr = PR_URL.exec(text)?.[0];
    if (pr) this.work.pr = pr;
    const pushed = /\[new branch\]\s+(\S+)\s+->\s+(\S+)/.exec(text)?.[2] ?? /branch '([^']+)' set up to track/i.exec(text)?.[1];
    if (pushed && BRANCH.test(pushed)) this.work.branch = pushed;
  }

  private noteCommand(command: string): void {
    // `git push -u origin name` or `git push origin HEAD:name`: the last word names the branch.
    const push = /\bgit\s+push\b([^\n;&|]*)/.exec(command)?.[1];
    if (!push) return;
    const words = push.trim().split(/\s+/).filter((w) => w && !w.startsWith("-"));
    const target = words[1]?.split(":").pop();
    if (target && target !== "HEAD" && BRANCH.test(target)) this.work.branch = target;
  }

  /**
   * A message typed here, shown at once. Its copy comes back on the stream later and is recognised by its
   * text, so it is not shown twice.
   */
  local(text: string): ChatEvent[] {
    const out: ChatEvent[] = [];
    // What the agent writes next answers this, so it belongs under it.
    this.close(out, "done");
    this.echoes.push(text.trim());
    if (this.echoes.length > 20) this.echoes.shift();
    out.push({ type: "user", chat: this.chat, item: { kind: "user", id: `cu-${Date.now().toString(36)}${this.seq++}`, text } });
    return out;
  }

  /** The agent is known to be working on what was just sent (the stream is live): show it thinking. */
  expect(): ChatEvent[] {
    const out: ChatEvent[] = [];
    this.open(out, "");
    return out;
  }

  /** A stop is on its way to the session. */
  stop(): void {
    this.stopping = true;
  }

  /** The reply to a permission card, in the CLI's control protocol, and the event that settles the card. */
  answer(id: string, allow: boolean): { reply: Record<string, unknown>; events: ChatEvent[] } | undefined {
    const ask = this.asks.get(id);
    if (!ask || ask.questions || !this.turn) return undefined;
    this.asks.delete(id);
    this.phase = this.asks.size ? "waiting" : "working";
    const response = allow ? { behavior: "allow", updatedInput: ask.input } : { behavior: "deny", message: "The user said no to this." };
    return {
      reply: { type: "control_response", response: { subtype: "success", request_id: ask.request, response } },
      events: [{ type: "answer", chat: this.chat, turn: this.turn, id, state: allow ? "allowed" : "denied" }],
    };
  }

  /**
   * Words for the question that is waiting. A number picks that option. Returns the reply to send once every
   * question of the request has its answer, and the events that show what was said.
   */
  reply(text: string): { reply?: Record<string, unknown>; events: ChatEvent[] } | undefined {
    const open = this.question();
    const ask = open && this.asks.get(open.request);
    const first = open?.questions[0];
    if (!ask || !first) return undefined;
    const n = /^\s*(\d)\s*$/.exec(text)?.[1];
    const picked = n && first.options[Number(n) - 1] ? first.options[Number(n) - 1]! : text.trim();
    ask.answers = { ...ask.answers, [first.question]: picked };
    const events: ChatEvent[] = [{ type: "user", chat: this.chat, item: { kind: "user", id: `cu-${Date.now().toString(36)}${this.seq++}`, text: picked } }];
    if (open.questions.length > 1) return { events };
    this.asks.delete(ask.request);
    this.phase = this.asks.size ? "waiting" : "working";
    return {
      reply: { type: "control_response", response: { subtype: "success", request_id: ask.request, response: { behavior: "allow", updatedInput: { ...ask.input, answers: ask.answers } } } },
      events,
    };
  }

  /** Applies one line of the stream. Returns the chat events it stands for, in order (often none). */
  feed(m: StreamMessage): ChatEvent[] {
    const out: ChatEvent[] = [];
    const type = str(m.type);
    const uuid = str(m.uuid);
    const replay = m.isReplay === true;

    if (type === "stream_event") {
      // Text as it is typed. Only ever live, and only inside a turn that is already open.
      const text = m.event?.type === "content_block_delta" && m.event.delta?.type === "text_delta" ? str(m.event.delta.text) : "";
      if (text && this.turn && !replay) out.push({ type: "delta", chat: this.chat, turn: this.turn, text });
      return out;
    }

    if (type === "user") {
      const content = m.message?.content;
      const results = list(content).filter((b) => b.type === "tool_result");
      if (results.length) {
        const fresh = this.remember(uuid);
        for (const r of results) {
          const id = str(r.tool_use_id);
          const text = resultText(r.content);
          this.note(text);
          // The tool ran, so its question was answered: here a moment ago, or elsewhere (the web, a phone).
          // Either way nothing waits on it any more; a card that still shows as open is settled.
          for (const [key, ask] of this.asks) {
            if (!id || ask.toolUse !== id) continue;
            this.asks.delete(key);
            if (fresh && this.turn && !ask.questions) out.push({ type: "answer", chat: this.chat, turn: this.turn, id: key, state: r.is_error === true ? "denied" : "allowed" });
          }
          if (!fresh || !id || !this.turn || !this.rows.has(id)) continue;
          const shows = this.rows.get(id)!;
          const failed = r.is_error === true;
          if (shows || failed) out.push({ type: "patch", chat: this.chat, turn: this.turn, id, patch: { running: false, error: failed || undefined, output: clip(text) || undefined } });
        }
        if (this.turn && !this.asks.size) this.phase = "working";
        return out;
      }
      const text = (typeof content === "string" ? content : list(content).filter((b) => b.type === "text").map((b) => str(b.text)).join("\n")).trim();
      if (!text) return out;
      const fresh = this.remember(uuid);
      // A long task is kept cut short here, so its copy from the cloud only starts the same.
      // (Line breaks may not survive the trip either, so only the words are compared.)
      const flat = text.replace(/\s+/g, " ");
      const echo = this.echoes.findIndex((e) => {
        const mine = e.replace(/\s+/g, " ").trim();
        return mine === flat || (mine.length >= 3000 && flat.startsWith(mine));
      });
      if (echo >= 0) {
        // Our own message, back from the cloud: it is in the thread already.
        this.echoes.splice(echo, 1);
        if (!this.turn && !replay) this.open(out, uuid);
        return out;
      }
      if (!fresh) {
        // An old message going by again: whatever was asked before it is long settled.
        this.asks.clear();
        return out;
      }
      this.close(out, "done");
      out.push({ type: "user", chat: this.chat, item: { kind: "user", id: `cu-${short(uuid || `${text}${this.seq++}`)}`, text } });
      this.open(out, uuid);
      if (!replay) this.activity = Date.now();
      return out;
    }

    if (type === "assistant") {
      if (!this.remember(uuid)) {
        // Already in the thread. After a restart the rows of the turn that is still open are not known here
        // any more: note them again, so the results that are yet to come find their row.
        if (this.turn) {
          for (const block of list(m.message?.content)) {
            const id = block.type === "tool_use" ? str(block.id) : "";
            const row = id ? toolRow(str(block.name), obj(block.input), id, this.repo) : null;
            if (row) this.rows.set(id, row.kind === "run" || row.kind === "web" || row.kind === "agent");
          }
        }
        return out;
      }
      const turn = this.open(out, uuid);
      for (const block of list(m.message?.content)) {
        if (block.type === "text") {
          const text = str(block.text);
          if (!text.trim()) continue;
          this.note(text);
          out.push({ type: "text", chat: this.chat, turn, text });
        } else if (block.type === "tool_use") {
          const name = str(block.name);
          const input = obj(block.input);
          const id = str(block.id) || undefined;
          if (name === "TodoWrite") {
            const items = todoItems(input);
            if (items.length) out.push({ type: "todo", chat: this.chat, turn, items });
            continue;
          }
          if (name === "Bash") this.noteCommand(str(input.command));
          const row = toolRow(name, input, id, this.repo);
          if (!row) continue;
          if (id) this.rows.set(id, row.kind === "run" || row.kind === "web" || row.kind === "agent");
          out.push({ type: "tool", chat: this.chat, turn, block: row });
        }
      }
      if (!replay) this.activity = Date.now();
      return out;
    }

    if (type === "result") {
      if (!this.remember(uuid)) {
        // The end of an older turn going by again: nothing from before it is still open.
        this.asks.clear();
        this.rows.clear();
        if (this.turn) this.phase = "working";
        return out;
      }
      const failed = m.is_error === true;
      const stopped = this.stopping || /interrupt|cancel/i.test(str(m.subtype));
      this.stopping = false;
      const state: TurnState = stopped ? "stopped" : failed ? "failed" : "done";
      // A result with no turn open still says how the session stands (a replay cut short, a failed start).
      if (!this.turn && failed && !stopped) this.open(out, uuid);
      this.close(out, state, failed && !stopped ? str(m.result).slice(0, 600) || "The cloud session stopped with a problem." : undefined);
      this.phase = state === "done" ? "done" : state;
      if (!replay) this.activity = Date.now();
      return out;
    }

    if (type === "control_request" && m.request?.subtype === "can_use_tool") {
      const request = str(m.request_id);
      if (!request || this.asks.has(request)) return out;
      // One that is in the thread already, seen again after a restart: it may still be waiting. It is taken
      // back without a second card, and dropped again when its tool's result goes by.
      const fresh = this.remember(`ask:${request}`);
      if (!fresh && !this.turn) return out;
      const tool = str(m.request.tool_name);
      const input = obj(m.request.input);
      const toolUse = str(m.request.tool_use_id) || undefined;
      const turn = fresh ? this.open(out, request) : this.turn!;
      if (tool === "AskUserQuestion") {
        const questions = questionsOf(input);
        if (!questions.length) return out;
        this.asks.set(request, { request, tool, toolUse, input, questions, answers: {} });
        if (fresh) out.push({ type: "text", chat: this.chat, turn, text: questions.map(questionText).join("\n\n") });
      } else {
        this.asks.set(request, { request, tool, toolUse, input });
        if (fresh) out.push({ type: "ask", chat: this.chat, turn, block: askBlock(request, tool, input) });
      }
      this.phase = "waiting";
      if (fresh && !replay) this.activity = Date.now();
      return out;
    }

    if (type === "control_cancel_request") {
      // The question was answered or withdrawn somewhere else.
      const request = str(m.request_id);
      const ask = this.asks.get(request);
      if (ask && this.turn) {
        this.asks.delete(request);
        if (!ask.questions) out.push({ type: "answer", chat: this.chat, turn: this.turn, id: request, state: "denied" });
        this.phase = this.asks.size ? "waiting" : "working";
      }
      return out;
    }

    if (type === "system" && m.subtype === "session_state_changed") {
      const state = str(m.state);
      if (state === "running" && !this.asks.size) this.phase = "working";
      else if (state === "requires_action") this.phase = "waiting";
      else if (state === "idle" && this.turn && !replay) {
        // The session went quiet without a result line: the turn is over all the same.
        this.close(out, this.stopping ? "stopped" : "done");
        this.stopping = false;
        this.phase = "done";
      }
    }
    return out;
  }
}
