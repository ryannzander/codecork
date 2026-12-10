/**
 * The thread reducer, the transcript and the title, checked with generated
 * event sequences: whatever arrives, in whatever order, the thread stays
 * well-formed.
 */
import { fc } from "../fixtures/prop";
import { describe, expect, it } from "vitest";
import { MAX_SUBAGENT_BLOCKS, applyEvent, newChat, settleBlocks, titleFrom, transcript, type AgentItem, type AskBlock, type Chat, type ChatEvent, type Item, type MarkBlock, type SubagentBlock, type ToolBlock, type TurnState, type Usage } from "../../src/core/chat";
import { EFFORTS, PERMISSIONS } from "../../src/core/models";
import { wellFormedText } from "../fixtures/harness";

const CHAT = "c";
const TURNS = ["t1", "t2", "t3"];
const IDS = ["a", "b", "c"];
const ENDS: TurnState[] = ["done", "failed", "stopped"];

/** Any UTF-16 at all, lone surrogates included. */
const anyString = (maxLength = 40): fc.Arbitrary<string> => fc.oneof(fc.string({ maxLength }), fc.string({ unit: "binary", maxLength }), fc.array(fc.integer({ min: 0, max: 0xffff }), { maxLength }).map((codes) => String.fromCharCode(...codes)));
const wellFormed = (maxLength = 60): fc.Arbitrary<string> => fc.oneof(fc.string({ maxLength }), fc.string({ unit: "binary", maxLength }), fc.string({ unit: "grapheme", maxLength }));

const turnArb = fc.oneof({ weight: 9, arbitrary: fc.constantFrom(...TURNS) }, { weight: 1, arbitrary: fc.constant("unknown-turn") });
const idArb = fc.oneof({ weight: 9, arbitrary: fc.constantFrom(...IDS) }, { weight: 1, arbitrary: fc.constant("unknown-id") });
const maybe = <T>(arb: fc.Arbitrary<T>): fc.Arbitrary<T | undefined> => fc.option(arb, { nil: undefined });

const toolArb: fc.Arbitrary<ToolBlock> = fc.record(
  {
    type: fc.constant("tool" as const),
    kind: fc.constantFrom("read", "search", "edit", "create", "open", "diff", "setup", "run", "web", "agent", "skill", "tool"),
    label: anyString(20),
    file: maybe(fc.constantFrom("app/page.tsx", "a.ts")),
    id: maybe(idArb),
    running: maybe(fc.boolean()),
    error: maybe(fc.boolean()),
    output: maybe(anyString(20)),
    added: maybe(fc.nat(50)),
    removed: maybe(fc.nat(50)),
  },
  { requiredKeys: ["type", "kind", "label"] },
) as fc.Arbitrary<ToolBlock>;

const askArb: fc.Arbitrary<AskBlock> = fc.record(
  { type: fc.constant("ask" as const), id: idArb, title: anyString(20), detail: anyString(30), state: fc.constantFrom("pending", "allowed", "denied"), rule: maybe(fc.constantFrom("npm install", "ls")) },
  { requiredKeys: ["type", "id", "title", "detail", "state"] },
) as fc.Arbitrary<AskBlock>;

/** A helper as it starts, or as a stored file might hold it: any state, with or without steps already inside. */
const helperArb: fc.Arbitrary<SubagentBlock> = fc.record(
  {
    type: fc.constant("agent" as const),
    id: idArb,
    name: anyString(10),
    label: anyString(20),
    state: fc.constantFrom("running", "running", "done", "failed", "stopped"),
    blocks: fc.array(fc.oneof(toolArb, fc.record({ type: fc.constant("text" as const), text: anyString(10) })), { maxLength: 2 }),
    doing: maybe(anyString(10)),
  },
  { requiredKeys: ["type", "id", "name", "label", "state", "blocks"] },
) as fc.Arbitrary<SubagentBlock>;

const markArb: fc.Arbitrary<MarkBlock> = fc.record(
  { type: fc.constant("mark" as const), id: idArb, mark: fc.constantFrom("cleared", "compacting", "compacted", "failed"), detail: maybe(anyString(12)), auto: maybe(fc.boolean()) },
  { requiredKeys: ["type", "id", "mark"] },
) as fc.Arbitrary<MarkBlock>;

const usageArb: fc.Arbitrary<Usage> = fc.record({ context: fc.nat(), window: fc.nat(), input: fc.nat(), output: fc.nat(), cacheRead: fc.nat(), cacheWrite: fc.nat(), cost: fc.double({ min: 0, max: 100, noNaN: true }), turns: fc.nat(1000) });

function eventArb(chat: fc.Arbitrary<string> = fc.constant(CHAT)): fc.Arbitrary<ChatEvent> {
  const todo = fc.array(fc.record({ text: anyString(20), status: fc.constantFrom("pending" as const, "active" as const, "done" as const) }), { maxLength: 4 });
  return fc.oneof(
    { weight: 2, arbitrary: fc.record({ type: fc.constant("user" as const), chat, item: fc.record({ kind: fc.constant("user" as const), id: fc.string({ maxLength: 6 }), text: anyString(), images: maybe(fc.nat(8)), circle: maybe(fc.record({ label: anyString(10) })) }, { requiredKeys: ["kind", "id", "text"] }) }) },
    { weight: 4, arbitrary: fc.record({ type: fc.constant("start" as const), chat, turn: turnArb }) },
    { weight: 6, arbitrary: fc.record({ type: fc.constant("delta" as const), chat, turn: turnArb, text: anyString(12) }) },
    { weight: 4, arbitrary: fc.record({ type: fc.constant("text" as const), chat, turn: turnArb, text: anyString(24) }) },
    { weight: 4, arbitrary: fc.record({ type: fc.constant("tool" as const), chat, turn: turnArb, block: toolArb }) },
    // The same, said or done by a helper (which may or may not be there).
    { weight: 2, arbitrary: fc.record({ type: fc.constant("text" as const), chat, turn: turnArb, text: anyString(24), parent: idArb }) },
    { weight: 2, arbitrary: fc.record({ type: fc.constant("tool" as const), chat, turn: turnArb, block: toolArb, parent: idArb }) },
    { weight: 3, arbitrary: fc.record({ type: fc.constant("agent" as const), chat, turn: turnArb, block: helperArb }) },
    {
      weight: 3,
      arbitrary: fc.record({
        type: fc.constant("agent-patch" as const),
        chat,
        turn: turnArb,
        id: idArb,
        patch: fc.record({ state: fc.constantFrom("running" as const, "done" as const, "failed" as const, "stopped" as const), doing: anyString(10), ms: fc.nat(), tokens: fc.nat(), tools: fc.nat(99) }, { requiredKeys: [] }),
      }),
    },
    { weight: 2, arbitrary: fc.record({ type: fc.constant("mark" as const), chat, turn: turnArb, block: markArb }) },
    { weight: 3, arbitrary: fc.record({ type: fc.constant("patch" as const), chat, turn: turnArb, id: idArb, patch: fc.record({ running: fc.boolean(), output: anyString(10), error: fc.boolean(), label: anyString(10) }, { requiredKeys: [] }) }) },
    { weight: 2, arbitrary: fc.record({ type: fc.constant("todo" as const), chat, turn: turnArb, items: todo }) },
    { weight: 3, arbitrary: fc.record({ type: fc.constant("ask" as const), chat, turn: turnArb, block: askArb }) },
    { weight: 3, arbitrary: fc.record({ type: fc.constant("answer" as const), chat, turn: turnArb, id: idArb, state: fc.constantFrom("pending" as const, "allowed" as const, "denied" as const) }) },
    { weight: 3, arbitrary: fc.record({ type: fc.constant("end" as const), chat, turn: turnArb, state: fc.constantFrom(...ENDS), detail: maybe(anyString(20)), ms: maybe(fc.nat()), undoable: maybe(fc.boolean()) }, { requiredKeys: ["type", "chat", "turn", "state"] }) },
    { weight: 1, arbitrary: fc.record({ type: fc.constant("undone" as const), chat, turn: turnArb }) },
    { weight: 1, arbitrary: fc.record({ type: fc.constant("title" as const), chat, title: anyString(30) }) },
    { weight: 1, arbitrary: fc.record({ type: fc.constant("usage" as const), chat, usage: usageArb }) },
    {
      weight: 1,
      arbitrary: fc.record(
        { type: fc.constant("config" as const), chat, model: anyString(12), effort: fc.constantFrom(...EFFORTS), permission: fc.constantFrom(...PERMISSIONS), session: fc.string({ maxLength: 12 }), cloud: fc.record({ url: fc.string({ maxLength: 12 }) }) },
        { requiredKeys: ["type", "chat"] },
      ),
    },
  ) as fc.Arbitrary<ChatEvent>;
}

const eventsArb = (max = 60): fc.Arbitrary<ChatEvent[]> => fc.array(eventArb(), { maxLength: max });
const clone = <T>(v: T): T => structuredClone(v);

function play(events: ChatEvent[], chat = newChat(CHAT, 0)): Chat {
  events.forEach((e, i) => applyEvent(chat, e, i + 1));
  return chat;
}

const agents = (chat: Chat): AgentItem[] => chat.items.filter((i): i is AgentItem => i.kind === "agent");

/** What must hold for every thread, however it was built. */
function checkShape(chat: Chat): void {
  const seen = new Set<string>();
  for (const item of chat.items) {
    if (item.kind === "user") {
      expect(typeof item.text).toBe("string");
      continue;
    }
    expect(seen.has(item.id)).toBe(false);
    seen.add(item.id);
    expect(["running", "done", "failed", "stopped"]).toContain(item.state);
    expect(item.blocks.filter((b) => b.type === "todo").length).toBeLessThanOrEqual(1);
    for (const b of item.blocks) {
      expect(["text", "tool", "todo", "ask", "agent", "mark"]).toContain(b.type);
      if (b.type === "text") expect(typeof b.text).toBe("string");
      if (b.type === "agent") {
        // A helper holds text and tool rows, never another block of its own kind, and only so many.
        expect(b.blocks.length).toBeLessThanOrEqual(MAX_SUBAGENT_BLOCKS);
        for (const n of b.blocks) expect(["text", "tool"]).toContain(n.type);
        expect(["running", "done", "failed", "stopped"]).toContain(b.state);
      }
    }
    // One block per helper, and one line per mark.
    for (const type of ["agent", "mark"] as const) {
      const ids = item.blocks.flatMap((b) => (b.type === type ? [b.id] : []));
      expect(new Set(ids).size).toBe(ids.length);
    }
    // Only the last block of a turn can still be streaming.
    item.blocks.slice(0, -1).forEach((b) => expect(b.type === "text" && b.streaming).toBeFalsy());
    if (item.state !== "running") {
      for (const b of item.blocks) {
        if (b.type === "text") expect(b.streaming).toBeUndefined();
        if (b.type === "tool") expect(b.running).toBeUndefined();
        if (b.type === "ask") expect(b.state).not.toBe("pending");
        if (b.type === "mark") expect(b.mark).not.toBe("compacting");
        if (b.type === "agent") {
          expect(b.state).not.toBe("running");
          expect(b.doing).toBeUndefined();
          for (const n of b.blocks) expect(n.type === "text" ? n.streaming : n.running).toBeUndefined();
        }
      }
    }
    if (item.undone) expect(item.undoable).toBe(false);
  }
}

describe("applyEvent with any sequence of events", () => {
  it("never throws and always leaves a well-formed thread that can be stored", () => {
    fc.assert(
      fc.property(eventsArb(80), (events) => {
        const chat = newChat(CHAT, 0);
        events.forEach((e, i) => {
          applyEvent(chat, e, i + 1);
          checkShape(chat);
        });
        const stored = JSON.parse(JSON.stringify(chat)) as Chat;
        checkShape(stored);
        expect(stored.items.length).toBe(chat.items.length);
        expect(chat.items.length).toBeLessThanOrEqual(events.filter((e) => e.type === "user" || e.type === "start").length);
        expect(chat.updatedAt).toBe(events.length);
      }),
      { numRuns: 2000 },
    );
  });

  it("leaves nothing streaming, running or waiting once a turn has ended, whatever arrives afterwards", () => {
    fc.assert(
      fc.property(eventsArb(40), fc.constantFrom(...TURNS), fc.constantFrom(...ENDS), eventsArb(40), (before, turn, state, after) => {
        const chat = play([...before, { type: "start", chat: CHAT, turn }, ...before, { type: "end", chat: CHAT, turn, state }]);
        const ended = clone(agents(chat).find((a) => a.id === turn)!);
        expect(ended.state).not.toBe("running");
        play(after, chat);
        const now = agents(chat).find((a) => a.id === turn)!;
        // Only "undone" may still touch a finished turn.
        const undone = after.some((e) => e.type === "undone" && e.turn === turn);
        expect({ ...now, undone: undefined, undoable: undefined }).toEqual({ ...ended, undone: undefined, undoable: undefined });
        if (!undone) expect(now).toEqual(ended);
        else expect(now).toMatchObject({ undone: true, undoable: false });
        checkShape(chat);
      }),
      { numRuns: 1500 },
    );
  });

  it("ignores every event meant for another chat", () => {
    fc.assert(
      fc.property(eventsArb(30), fc.array(eventArb(fc.constantFrom("other", "", "C", "c ")), { maxLength: 30 }), (mine, theirs) => {
        const chat = play(mine);
        const snapshot = clone(chat);
        theirs.forEach((e) => applyEvent(chat, e, 999_999));
        expect(chat).toEqual(snapshot);
      }),
      { numRuns: 1000 },
    );
  });

  it("ignores turn events for turns it has not seen start", () => {
    fc.assert(
      fc.property(eventsArb(30), eventsArb(30), (mine, strays) => {
        const chat = play(mine);
        const snapshot = clone(chat);
        for (const e of strays) {
          if (!("turn" in e) || e.type === "start") continue;
          applyEvent(chat, { ...e, turn: "never-started" } as ChatEvent, 5);
        }
        expect(chat.items).toEqual(snapshot.items);
        expect(chat.title).toBe(snapshot.title);
      }),
      { numRuns: 1000 },
    );
  });

  it("does not change the events it is given, and replays to the same thread", () => {
    fc.assert(
      fc.property(eventsArb(60), (events) => {
        const original = clone(events);
        const first = play(events);
        expect(events).toEqual(original);
        // The same events again, and a copy that went through JSON as it does on the wire.
        expect(play(events)).toEqual(first);
        expect(play(JSON.parse(JSON.stringify(original)) as ChatEvent[])).toEqual(JSON.parse(JSON.stringify(first)));
        // A thread and the events that built it share nothing: changing one cannot change the other.
        const prefix = play(events.slice(0, Math.floor(events.length / 2)));
        const snapshot = clone(prefix);
        play(events.slice(Math.floor(events.length / 2)), play(events.slice(0, Math.floor(events.length / 2))));
        expect(prefix).toEqual(snapshot);
      }),
      { numRuns: 1000 },
    );
  });

  it("is idempotent for the events that describe a state rather than add to it", () => {
    const idempotent = new Set(["start", "text", "patch", "todo", "answer", "end", "undone", "title", "usage", "config", "agent", "agent-patch", "mark"]);
    fc.assert(
      fc.property(eventsArb(40), eventArb(), (events, e) => {
        fc.pre(idempotent.has(e.type));
        const once = play([e], play(events));
        const twice = play([e, e], play(events));
        expect({ ...twice, updatedAt: 0 }).toEqual({ ...once, updatedAt: 0 });
      }),
      { numRuns: 2000 },
    );
  });

  it("starting a turn twice keeps one item, and a second start does not reset it", () => {
    fc.assert(
      fc.property(eventsArb(30), fc.constantFrom(...TURNS), (events, turn) => {
        const chat = play([{ type: "start", chat: CHAT, turn }, ...events]);
        const before = clone(chat.items);
        applyEvent(chat, { type: "start", chat: CHAT, turn }, 1);
        expect(chat.items).toEqual(before);
        expect(agents(chat).filter((a) => a.id === turn)).toHaveLength(1);
      }),
      { numRuns: 500 },
    );
  });

  it("joins deltas into one block and lets the finished text replace them", () => {
    fc.assert(
      fc.property(fc.array(anyString(10).filter((s) => s.length > 0), { minLength: 1, maxLength: 20 }), anyString(40), (deltas, text) => {
        const chat = play([{ type: "start", chat: CHAT, turn: "t1" }, ...deltas.map((d) => ({ type: "delta" as const, chat: CHAT, turn: "t1", text: d }))]);
        const item = agents(chat)[0]!;
        expect(item.blocks).toEqual([{ type: "text", text: deltas.join(""), streaming: true }]);
        applyEvent(chat, { type: "text", chat: CHAT, turn: "t1", text });
        expect(item.blocks).toEqual([{ type: "text", text }]);
        // The same finished text again adds nothing.
        applyEvent(chat, { type: "text", chat: CHAT, turn: "t1", text });
        expect(item.blocks).toEqual([{ type: "text", text }]);
      }),
      { numRuns: 1000 },
    );
  });

  it("keeps one checklist per turn, showing the latest", () => {
    fc.assert(
      fc.property(eventsArb(50), (events) => {
        const chat = play([{ type: "start", chat: CHAT, turn: "t1" }, ...events.filter((e) => e.type !== "end" && e.type !== "start")]);
        const todos = events.filter((e): e is Extract<ChatEvent, { type: "todo" }> => e.type === "todo" && e.turn === "t1");
        const block = agents(chat)[0]!.blocks.filter((b) => b.type === "todo");
        expect(block.length).toBe(todos.length ? 1 : 0);
        if (todos.length) expect(block[0]).toEqual({ type: "todo", items: todos[todos.length - 1]!.items });
      }),
      { numRuns: 500 },
    );
  });

  it("applies a patch to the row with that id and to nothing else", () => {
    fc.assert(
      fc.property(fc.array(toolArb, { minLength: 1, maxLength: 8 }), idArb, fc.record({ running: fc.boolean(), output: anyString(8), error: fc.boolean(), label: anyString(8) }, { requiredKeys: [] }), (rows, id, patch) => {
        const chat = play([{ type: "start", chat: CHAT, turn: "t1" }, ...rows.map((block) => ({ type: "tool" as const, chat: CHAT, turn: "t1", block }))]);
        applyEvent(chat, { type: "patch", chat: CHAT, turn: "t1", id, patch });
        const blocks = agents(chat)[0]!.blocks;
        const target = rows.findIndex((r) => r.id === id);
        rows.forEach((row, i) => expect(blocks[i]).toEqual(i === target ? { ...row, ...patch } : row));
      }),
      { numRuns: 1000 },
    );
  });

  it("answers the question with that id and no other", () => {
    fc.assert(
      fc.property(fc.uniqueArray(askArb, { minLength: 1, maxLength: 3, selector: (a) => a.id }), idArb, fc.constantFrom("allowed" as const, "denied" as const), (asks, id, state) => {
        const chat = play([{ type: "start", chat: CHAT, turn: "t1" }, ...asks.map((block) => ({ type: "ask" as const, chat: CHAT, turn: "t1", block }))]);
        applyEvent(chat, { type: "answer", chat: CHAT, turn: "t1", id, state });
        const blocks = agents(chat)[0]!.blocks as AskBlock[];
        asks.forEach((ask, i) => expect(blocks[i]).toEqual(ask.id === id ? { ...ask, state } : ask));
        // The end denies only what was still pending.
        applyEvent(chat, { type: "end", chat: CHAT, turn: "t1", state: "done" });
        asks.forEach((ask, i) => {
          const was = ask.id === id ? state : ask.state;
          expect(blocks[i]!.state).toBe(was === "pending" ? "denied" : was);
        });
      }),
      { numRuns: 1000 },
    );
  });

  it("takes the chat's settings and usage from the latest event that names them", () => {
    fc.assert(
      fc.property(eventsArb(40), (events) => {
        const chat = play(events);
        const last = <K extends "model" | "effort" | "permission" | "session" | "cloud">(key: K): unknown => {
          const hit = [...events].reverse().find((e) => e.type === "config" && e[key] !== undefined) as Extract<ChatEvent, { type: "config" }> | undefined;
          return hit?.[key];
        };
        for (const key of ["model", "effort", "permission", "session", "cloud"] as const) expect(chat[key]).toEqual(last(key));
        const usage = [...events].reverse().find((e) => e.type === "usage") as Extract<ChatEvent, { type: "usage" }> | undefined;
        expect(chat.usage).toEqual(usage?.usage);
        const title = [...events].reverse().find((e) => e.type === "title") as Extract<ChatEvent, { type: "title" }> | undefined;
        expect(chat.title).toBe(title ? title.title : "New chat");
      }),
      { numRuns: 500 },
    );
  });

  it("ends a turn with exactly what the end event says", () => {
    const chat = play([
      { type: "start", chat: CHAT, turn: "t1" },
      { type: "delta", chat: CHAT, turn: "t1", text: "half" },
      { type: "tool", chat: CHAT, turn: "t1", block: { type: "tool", kind: "run", label: "npm test", id: "a", running: true } },
      { type: "ask", chat: CHAT, turn: "t1", block: { type: "ask", id: "q", title: "Run?", detail: "npm test", state: "pending" } },
      { type: "delta", chat: CHAT, turn: "t1", text: "more" },
      { type: "end", chat: CHAT, turn: "t1", state: "failed", detail: "boom", ms: 12, undoable: true },
      // Stragglers.
      { type: "delta", chat: CHAT, turn: "t1", text: "late" },
      { type: "answer", chat: CHAT, turn: "t1", id: "q", state: "allowed" },
      { type: "patch", chat: CHAT, turn: "t1", id: "a", patch: { running: true } },
      { type: "ask", chat: CHAT, turn: "t1", block: { type: "ask", id: "q2", title: "x", detail: "y", state: "pending" } },
      { type: "end", chat: CHAT, turn: "t1", state: "done" },
    ]);
    expect(chat.items).toEqual([
      {
        kind: "agent",
        id: "t1",
        state: "failed",
        detail: "boom",
        ms: 12,
        undoable: true,
        blocks: [
          { type: "text", text: "half" },
          { type: "tool", kind: "run", label: "npm test", id: "a" },
          { type: "ask", id: "q", title: "Run?", detail: "npm test", state: "denied" },
          { type: "text", text: "more" },
        ],
      },
    ]);
  });
});

describe("transcript", () => {
  const chatArb = eventsArb(60).map((events) => play(events));

  it("never throws, stays within its cap and never cuts a character in half", () => {
    fc.assert(
      fc.property(chatArb, fc.integer({ min: 1, max: 400 }), (chat, cap) => {
        const text = transcript(chat, cap);
        expect(text.length).toBeLessThanOrEqual(cap + 1);
        const whole = transcript(chat, Number.MAX_SAFE_INTEGER);
        if (whole.length <= cap) expect(text).toBe(whole);
        else {
          expect(text.startsWith("…")).toBe(true);
          expect(whole.endsWith(text.slice(1))).toBe(true);
          expect(text.length).toBeGreaterThanOrEqual(cap);
        }
      }),
      { numRuns: 1500 },
    );
  });

  it("is well-formed text whenever the thread is", () => {
    const item: fc.Arbitrary<Item> = fc.oneof(
      fc.record({ kind: fc.constant("user" as const), id: fc.constant("u"), text: wellFormed() }),
      fc.record({ kind: fc.constant("agent" as const), id: fc.constant("t"), state: fc.constant("done" as const), blocks: fc.array(fc.record({ type: fc.constant("text" as const), text: wellFormed() }), { maxLength: 3 }) }),
    );
    fc.assert(
      fc.property(fc.array(item, { maxLength: 12 }), fc.integer({ min: 1, max: 300 }), (items, cap) => {
        const chat: Chat = { ...newChat(CHAT, 0), items };
        expect(wellFormedText(transcript(chat, cap))).toBe(true);
        expect(wellFormedText(transcript(chat))).toBe(true);
      }),
      { numRuns: 2000 },
    );
    // The cut that used to land between the halves of an emoji.
    const emoji: Chat = { ...newChat(CHAT, 0), items: [{ kind: "user", id: "u", text: "😀".repeat(50) }] };
    for (let cap = 1; cap < 40; cap++) expect(wellFormedText(transcript(emoji, cap))).toBe(true);
  });

  it("tells the story: who said what, which files changed, and what was undone", () => {
    const chat = play([
      { type: "user", chat: CHAT, item: { kind: "user", id: "u1", text: "make a card", circle: { label: "<h1> “Title”" } } },
      { type: "start", chat: CHAT, turn: "t1" },
      { type: "text", chat: CHAT, turn: "t1", text: "On it." },
      { type: "tool", chat: CHAT, turn: "t1", block: { type: "tool", kind: "read", label: "app/page.tsx", file: "app/page.tsx" } },
      { type: "tool", chat: CHAT, turn: "t1", block: { type: "tool", kind: "edit", label: "app/page.tsx", file: "app/page.tsx" } },
      { type: "tool", chat: CHAT, turn: "t1", block: { type: "tool", kind: "edit", label: "app/page.tsx", file: "app/page.tsx" } },
      { type: "tool", chat: CHAT, turn: "t1", block: { type: "tool", kind: "create", label: "card.tsx", file: "components/card.tsx" } },
      { type: "tool", chat: CHAT, turn: "t1", block: { type: "tool", kind: "run", label: "npm test", id: "r" } },
      { type: "todo", chat: CHAT, turn: "t1", items: [{ text: "secret plan", status: "done" }] },
      { type: "text", chat: CHAT, turn: "t1", text: "Done." },
      { type: "end", chat: CHAT, turn: "t1", state: "done", undoable: true },
      { type: "undone", chat: CHAT, turn: "t1" },
      { type: "user", chat: CHAT, item: { kind: "user", id: "u2", text: "thanks" } },
      { type: "start", chat: CHAT, turn: "t2" },
      { type: "end", chat: CHAT, turn: "t2", state: "stopped" },
    ]);
    expect(transcript(chat)).toBe(
      ["User (circled <h1> “Title”): make a card", "You: On it.\nDone.\n[changed: app/page.tsx, components/card.tsx] (the user undid these changes)", "User: thanks"].join("\n\n"),
    );
    expect(transcript(newChat("x"))).toBe("");
  });
});

describe("titleFrom", () => {
  it("is short, one line and never empty, for any text at all", () => {
    fc.assert(
      fc.property(anyString(300), (text) => {
        const title = titleFrom(text);
        expect(title.length).toBeGreaterThan(0);
        expect(title.length).toBeLessThanOrEqual(43);
        expect(title).not.toMatch(/[\n\r\t]/);
        expect(title).toBe(title.trim());
      }),
      { numRuns: 3000 },
    );
  });

  it("keeps a short message whole and cuts a long one at a word when it can", () => {
    fc.assert(
      fc.property(wellFormed(200), (text) => {
        const clean = text.replace(/\s+/g, " ").trim();
        const title = titleFrom(text);
        expect(wellFormedText(title)).toBe(true);
        if (clean.length === 0) expect(title).toBe("New chat");
        else if (clean.length <= 42) expect(title).toBe(clean);
        else {
          expect(title.endsWith("…")).toBe(true);
          expect(clean.startsWith(title.slice(0, -1))).toBe(true);
          expect(title.length).toBeGreaterThan(20);
        }
      }),
      { numRuns: 3000 },
    );
    expect(titleFrom("Build me a landing page for a bakery with a menu and a map")).toBe("Build me a landing page for a bakery with…");
    expect(titleFrom("x".repeat(100))).toBe(`${"x".repeat(42)}…`);
    expect(wellFormedText(titleFrom(`${"a".repeat(41)}😀 and more`))).toBe(true);
    expect(titleFrom("\n\t  \n")).toBe("New chat");
  });
});

describe("helpers and marks in a turn", () => {
  const helper = (id: string): SubagentBlock => ({ type: "agent", id, name: "Explore", label: "Look around", state: "running", blocks: [] });

  it("puts what a helper says and does inside its block, and drops what belongs to no helper", () => {
    const chat = play([
      { type: "start", chat: CHAT, turn: "t1" },
      { type: "delta", chat: CHAT, turn: "t1", text: "Let me" },
      { type: "agent", chat: CHAT, turn: "t1", block: helper("h1") },
      { type: "agent", chat: CHAT, turn: "t1", block: helper("h2") },
      { type: "tool", chat: CHAT, turn: "t1", parent: "h2", block: { type: "tool", kind: "run", label: "ls", id: "x", running: true } },
      { type: "text", chat: CHAT, turn: "t1", parent: "h1", text: "Found it." },
      { type: "text", chat: CHAT, turn: "t1", parent: "h1", text: "Found it." },
      { type: "text", chat: CHAT, turn: "t1", parent: "nobody", text: "Lost words." },
      { type: "tool", chat: CHAT, turn: "t1", parent: "nobody", block: { type: "tool", kind: "read", label: "a.ts" } },
      { type: "patch", chat: CHAT, turn: "t1", id: "x", patch: { running: false, output: "a.ts" } },
      { type: "agent-patch", chat: CHAT, turn: "t1", id: "h1", patch: { doing: "Reading", tokens: 1200 } },
      { type: "agent-patch", chat: CHAT, turn: "t1", id: "h1", patch: { state: "done", ms: 900 } },
      // Over is over: a late progress line does not bring it back.
      { type: "agent-patch", chat: CHAT, turn: "t1", id: "h1", patch: { state: "running", doing: "Still going" } },
      // What it handed back may come after the news that it ended; the first answer stands.
      { type: "agent-patch", chat: CHAT, turn: "t1", id: "h1", patch: { state: "failed", report: "It is in a.ts." } },
      { type: "agent-patch", chat: CHAT, turn: "t1", id: "h1", patch: { report: "Something else." } },
      { type: "agent", chat: CHAT, turn: "t1", block: { ...helper("h1"), label: "A second start with the same id" } },
    ]);
    expect(agents(chat)[0]!.blocks).toEqual([
      { type: "text", text: "Let me" },
      { type: "agent", id: "h1", name: "Explore", label: "Look around", state: "done", blocks: [{ type: "text", text: "Found it." }], tokens: 1200, ms: 900, report: "It is in a.ts." },
      { type: "agent", id: "h2", name: "Explore", label: "Look around", state: "running", blocks: [{ type: "tool", kind: "run", label: "ls", id: "x", running: false, output: "a.ts" }] },
    ]);
    applyEvent(chat, { type: "end", chat: CHAT, turn: "t1", state: "stopped" });
    expect(agents(chat)[0]!.blocks[2]).toEqual({ type: "agent", id: "h2", name: "Explore", label: "Look around", state: "stopped", blocks: [{ type: "tool", kind: "run", label: "ls", id: "x", output: "a.ts" }] });
  });

  it("leaves a helper that was sent to the background running when its turn ends well, and only then", () => {
    const begin: ChatEvent[] = [
      { type: "start", chat: CHAT, turn: "t1" },
      { type: "agent", chat: CHAT, turn: "t1", block: helper("bg") },
      { type: "agent", chat: CHAT, turn: "t1", block: helper("fg") },
      { type: "agent-patch", chat: CHAT, turn: "t1", id: "bg", patch: { background: true, doing: "Counting" } },
    ];
    const state = (chat: Chat, id: string): string | undefined => (agents(chat)[0]!.blocks.find((b) => b.type === "agent" && b.id === id) as SubagentBlock | undefined)?.state;
    const well = play([...begin, { type: "end", chat: CHAT, turn: "t1", state: "done" }]);
    expect([state(well, "bg"), state(well, "fg")]).toEqual(["running", "stopped"]);
    // How it ended arrives after the turn has, and still lands.
    applyEvent(well, { type: "agent-patch", chat: CHAT, turn: "t1", id: "bg", patch: { state: "done", report: "12 files" } });
    expect(agents(well)[0]!.blocks[0]).toMatchObject({ state: "done", report: "12 files", background: true });
    expect(agents(well)[0]!.state).toBe("done");
    // A turn that was stopped or failed took its process, and so its helpers, with it.
    for (const how of ["stopped", "failed"] as const) {
      const cut = play([...begin, { type: "end", chat: CHAT, turn: "t1", state: how }]);
      expect([state(cut, "bg"), state(cut, "fg")]).toEqual(["stopped", "stopped"]);
    }
    // And nothing is running in a chat read back from disk.
    const stored = play([...begin, { type: "end", chat: CHAT, turn: "t1", state: "done" }]);
    settleBlocks(agents(stored)[0]!);
    expect(state(stored, "bg")).toBe("stopped");
  });

  it("keeps only a helper's latest steps and counts the rest", () => {
    const steps = Array.from({ length: MAX_SUBAGENT_BLOCKS + 25 }, (_, i) => ({ type: "tool" as const, chat: CHAT, turn: "t1", parent: "h1", block: { type: "tool" as const, kind: "read" as const, label: `f${i}.ts` } }));
    const chat = play([{ type: "start", chat: CHAT, turn: "t1" }, { type: "agent", chat: CHAT, turn: "t1", block: helper("h1") }, ...steps]);
    const block = agents(chat)[0]!.blocks[0] as SubagentBlock;
    expect(block.blocks).toHaveLength(MAX_SUBAGENT_BLOCKS);
    expect(block.earlier).toBe(25);
    expect(block.blocks[0]).toMatchObject({ label: "f25.ts" });
    expect(block.blocks[MAX_SUBAGENT_BLOCKS - 1]).toMatchObject({ label: `f${MAX_SUBAGENT_BLOCKS + 24}.ts` });
  });

  it("replaces a mark by the one with the same id, and leaves no unfinished summary behind", () => {
    const chat = play([
      { type: "start", chat: CHAT, turn: "t1" },
      { type: "mark", chat: CHAT, turn: "t1", block: { type: "mark", id: "m0", mark: "compacting" } },
      { type: "mark", chat: CHAT, turn: "t1", block: { type: "mark", id: "m0", mark: "compacted", detail: "40k → 9k tokens" } },
      { type: "text", chat: CHAT, turn: "t1", text: "On we go." },
      { type: "mark", chat: CHAT, turn: "t1", block: { type: "mark", id: "m1", mark: "compacting" } },
    ]);
    const item = agents(chat)[0]!;
    const held = item.blocks;
    expect(item.blocks.map((b) => (b.type === "mark" ? b.mark : b.type))).toEqual(["compacted", "text", "compacting"]);
    applyEvent(chat, { type: "end", chat: CHAT, turn: "t1", state: "failed" });
    expect(item.blocks.map((b) => (b.type === "mark" ? b.mark : b.type))).toEqual(["compacted", "text"]);
    // The same list as before, changed in place: whoever was drawing it still has the turn's blocks.
    expect(item.blocks).toBe(held);
  });

  it("tells a new process about files a helper changed, and nothing from before the chat was cleared", () => {
    const chat = play([
      { type: "user", chat: CHAT, item: { kind: "user", id: "u0", text: "old story" } },
      { type: "start", chat: CHAT, turn: "t0" },
      { type: "mark", chat: CHAT, turn: "t0", block: { type: "mark", id: "c", mark: "cleared" } },
      { type: "end", chat: CHAT, turn: "t0", state: "done" },
      { type: "user", chat: CHAT, item: { kind: "user", id: "u1", text: "rename it" } },
      { type: "start", chat: CHAT, turn: "t1" },
      { type: "agent", chat: CHAT, turn: "t1", block: helper("h1") },
      { type: "tool", chat: CHAT, turn: "t1", parent: "h1", block: { type: "tool", kind: "edit", label: "a.ts", file: "a.ts" } },
      { type: "text", chat: CHAT, turn: "t1", text: "Renamed." },
      { type: "end", chat: CHAT, turn: "t1", state: "done" },
    ]);
    expect(transcript(chat)).toBe("User: rename it\n\nYou: Renamed.\n[changed: a.ts]");
  });
});
