/**
 * A cloud session's stream turned into chat events: what each kind of line becomes, and that a stream which
 * is opened again (after a network drop, after the app restarts) adds only what was missed.
 */
import { describe, expect, it } from "vitest";
import { applyEvent, newChat, type AgentItem, type Chat, type ChatEvent } from "../../src/core/chat";
import { classify, parseList } from "../../src/host/services/cloud-feed";
import { Mirror, shortPath, toolRow, type StreamMessage } from "../../src/host/services/cloud-mirror";

const CHAT = "cloud-session_01TEST";
let n = 0;
const uuid = (): string => `u-${++n}`;

const user = (text: string, id = uuid()): StreamMessage => ({ type: "user", uuid: id, message: { role: "user", content: [{ type: "text", text }] } });
const says = (text: string, id = uuid()): StreamMessage => ({ type: "assistant", uuid: id, message: { role: "assistant", content: [{ type: "text", text }] } });
const uses = (tool: string, input: object, toolId: string, id = uuid()): StreamMessage => ({ type: "assistant", uuid: id, message: { role: "assistant", content: [{ type: "tool_use", id: toolId, name: tool, input }] } });
const returns = (toolId: string, content: string, failed = false, id = uuid()): StreamMessage => ({ type: "user", uuid: id, message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolId, content, ...(failed ? { is_error: true } : {}) }] } });
const typed = (text: string): StreamMessage => ({ type: "stream_event", uuid: uuid(), event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
const done = (id = uuid()): StreamMessage => ({ type: "result", subtype: "success", is_error: false, uuid: id });
const asks = (request: string, tool: string, input: object, toolId?: string): StreamMessage => ({ type: "control_request", request_id: request, request: { subtype: "can_use_tool", tool_name: tool, input, tool_use_id: toolId } });

/** A mirror and the chat its events build. */
function pair(saved = {}, chat: Chat = newChat(CHAT)): { mirror: Mirror; chat: Chat; feed(...lines: StreamMessage[]): ChatEvent[]; apply(events: ChatEvent[]): void; turns(): AgentItem[] } {
  const mirror = new Mirror(CHAT, saved, "demo");
  const apply = (events: ChatEvent[]): void => {
    for (const e of events) applyEvent(chat, e);
  };
  return {
    mirror,
    chat,
    apply,
    feed: (...lines) => {
      const all = lines.flatMap((l) => mirror.feed(l));
      apply(all);
      return all;
    },
    turns: () => chat.items.filter((i): i is AgentItem => i.kind === "agent"),
  };
}

describe("a cloud session's stream as a chat", () => {
  it("shows the task, the agent's text, its tools and the end of the turn", () => {
    const p = pair();
    p.feed(user("Add a login page"), says("On it."), uses("Bash", { command: "npm test" }, "t1"));
    expect(p.mirror.phase).toBe("working");
    expect(p.turns()[0]!.state).toBe("running");
    expect(p.turns()[0]!.blocks[1]).toMatchObject({ type: "tool", kind: "run", label: "npm test", running: true });

    p.feed(returns("t1", "12 passed"), says("All green."), done());
    const turn = p.turns()[0]!;
    expect(p.chat.items[0]).toMatchObject({ kind: "user", text: "Add a login page" });
    expect(turn.state).toBe("done");
    expect(turn.blocks.map((b) => b.type)).toEqual(["text", "tool", "text"]);
    expect(turn.blocks[1]).toMatchObject({ output: "12 passed" });
    expect(turn.blocks[1]).not.toHaveProperty("running");
    expect(p.mirror.phase).toBe("done");
    expect(p.mirror.running).toBe(false);
  });

  it("types text out as it arrives and settles it when the message is whole", () => {
    const p = pair();
    p.feed(user("Go"), says("First."), typed("Half"), typed("way"));
    expect(p.turns()[0]!.blocks.at(-1)).toMatchObject({ type: "text", text: "Halfway", streaming: true });
    p.feed(says("Halfway there."));
    expect(p.turns()[0]!.blocks.at(-1)).toEqual({ type: "text", text: "Halfway there." });
    expect(p.turns()[0]!.blocks).toHaveLength(2);
  });

  it("names tools the way the thread does, with paths inside the repository", () => {
    expect(toolRow("Read", { file_path: "/home/user/demo/src/a.ts" }, "x", "demo")).toMatchObject({ kind: "read", label: "src/a.ts" });
    expect(toolRow("Write", { file_path: "/w/demo/new.txt" }, "x", "demo")).toMatchObject({ kind: "create", label: "new.txt" });
    expect(toolRow("Grep", { pattern: "TODO" }, "x")).toMatchObject({ kind: "search", label: "TODO" });
    expect(toolRow("mcp__github__create_pull_request", {}, "x")).toMatchObject({ kind: "setup", label: "github: create pull request" });
    expect(toolRow("TodoWrite", {}, "x")).toBeNull();
    expect(shortPath("/a/b/c/d/e.ts")).toBe("…/c/d/e.ts");
    expect(shortPath("C:\\work\\demo\\src\\x.ts", "demo")).toBe("src/x.ts");
  });

  it("keeps a checklist, marks a failed tool, and reports a failed turn with what the cloud said", () => {
    const p = pair();
    p.feed(user("Go"), uses("TodoWrite", { todos: [{ content: "One", status: "completed" }, { content: "Two", status: "in_progress" }] }, "t0"), uses("Read", { file_path: "/x/demo/a" }, "t1"), returns("t1", "No such file", true));
    const turn = p.turns()[0]!;
    expect(turn.blocks[0]).toEqual({ type: "todo", items: [{ text: "One", status: "done" }, { text: "Two", status: "active" }] });
    expect(turn.blocks[1]).toMatchObject({ kind: "read", error: true, output: "No such file" });
    p.feed({ type: "result", subtype: "error_during_execution", is_error: true, result: "The container ran out of disk space.", uuid: uuid() });
    expect(turn).toMatchObject({ state: "failed", detail: "The container ran out of disk space." });
    expect(p.mirror.phase).toBe("failed");
  });

  it("notices the branch that was pushed and the pull request that was opened", () => {
    const p = pair();
    p.feed(user("Go"), uses("Bash", { command: "git add -A && git commit -m x && git push -u origin claude/add-login-x1" }, "t1"));
    expect(p.mirror.work.branch).toBe("claude/add-login-x1");
    p.feed(returns("t1", " * [new branch]      claude/add-login-x1 -> claude/add-login-x1"), says("Opened https://github.com/acme/demo/pull/7 for review."));
    expect(p.mirror.work).toEqual({ branch: "claude/add-login-x1", pr: "https://github.com/acme/demo/pull/7" });

    const q = pair();
    q.feed(user("Go"), uses("Bash", { command: "git push origin HEAD:claude/other" }, "t1"), uses("Bash", { command: "git push --force-with-lease" }, "t2"));
    expect(q.mirror.work.branch).toBe("claude/other");
  });

  it("asks before a tool runs and answers in the CLI's own words", () => {
    const p = pair();
    p.feed(user("Clean up"), uses("Bash", { command: "rm -rf build" }, "t1"), asks("r1", "Bash", { command: "rm -rf build" }, "t1"));
    expect(p.mirror.phase).toBe("waiting");
    expect(p.mirror.asking("r1")).toBe(true);
    expect(p.turns()[0]!.blocks.at(-1)).toMatchObject({ type: "ask", id: "r1", title: "Run a command", detail: "rm -rf build", state: "pending" });

    const yes = p.mirror.answer("r1", true)!;
    expect(yes.reply).toEqual({ type: "control_response", response: { subtype: "success", request_id: "r1", response: { behavior: "allow", updatedInput: { command: "rm -rf build" } } } });
    p.apply(yes.events);
    expect(p.turns()[0]!.blocks.at(-1)).toMatchObject({ type: "ask", state: "allowed" });
    expect(p.mirror.phase).toBe("working");
    expect(p.mirror.answer("r1", true)).toBeUndefined();

    p.feed(asks("r2", "WebFetch", { url: "https://example.com" }, "t2"));
    const no = p.mirror.answer("r2", false)!;
    expect(no.reply).toMatchObject({ response: { request_id: "r2", response: { behavior: "deny" } } });
  });

  it("settles a card that was answered somewhere else", () => {
    const p = pair();
    p.feed(user("Go"), uses("Bash", { command: "make" }, "t1"), asks("r1", "Bash", { command: "make" }, "t1"), returns("t1", "built"));
    expect(p.turns()[0]!.blocks.find((b) => b.type === "ask")).toMatchObject({ state: "allowed" });
    expect(p.mirror.phase).toBe("working");
    expect(p.mirror.asking("r1")).toBe(false);

    p.feed(asks("r2", "Bash", { command: "x" }, "t2"), { type: "control_cancel_request", request_id: "r2" });
    expect(p.turns()[0]!.blocks.filter((b) => b.type === "ask").at(-1)).toMatchObject({ state: "denied" });
  });

  it("puts a question in the thread and takes words, or a number, as its answer", () => {
    const p = pair();
    const input = { questions: [{ question: "Which database?", options: [{ label: "Postgres" }, { label: "SQLite" }] }] };
    p.feed(user("Build it"), asks("q1", "AskUserQuestion", input, "t1"));
    expect(p.mirror.phase).toBe("waiting");
    expect(p.mirror.question()).toEqual({ request: "q1", questions: [{ question: "Which database?", options: ["Postgres", "SQLite"] }] });
    expect(p.turns()[0]!.blocks.at(-1)).toMatchObject({ type: "text", text: "**Which database?**\n1. Postgres\n2. SQLite" });

    const a = p.mirror.reply("2")!;
    expect(a.reply).toEqual({ type: "control_response", response: { subtype: "success", request_id: "q1", response: { behavior: "allow", updatedInput: { ...input, answers: { "Which database?": "SQLite" } } } } });
    p.apply(a.events);
    expect(p.chat.items.at(-1)).toMatchObject({ kind: "user", text: "SQLite" });
    expect(p.mirror.question()).toBeUndefined();
    expect(p.mirror.phase).toBe("working");
    expect(p.mirror.reply("again")).toBeUndefined();
  });

  it("collects an answer for each of several questions before replying", () => {
    const p = pair();
    p.feed(user("Build it"), asks("q1", "AskUserQuestion", { questions: [{ question: "A?", options: [] }, { question: "B?", options: [] }] }));
    const first = p.mirror.reply("one")!;
    expect(first.reply).toBeUndefined();
    expect(p.mirror.question()!.questions).toEqual([{ question: "B?", options: [] }]);
    const second = p.mirror.reply("two")!;
    expect(second.reply).toMatchObject({ response: { response: { updatedInput: { answers: { "A?": "one", "B?": "two" } } } } });
  });

  it("marks the turn stopped when a stop was asked for", () => {
    const p = pair();
    p.feed(user("Go"), says("Working."));
    p.mirror.stop();
    p.feed(done());
    expect(p.turns()[0]!.state).toBe("stopped");
    expect(p.mirror.phase).toBe("stopped");

    const q = pair();
    q.feed(user("Go"), says("Working."), { type: "result", subtype: "interrupted", uuid: uuid() });
    expect(q.turns()[0]!.state).toBe("stopped");
  });

  it("closes the turn when the session goes idle without a result", () => {
    const p = pair();
    p.feed(user("Go"), says("Hm."), { type: "system", subtype: "session_state_changed", state: "idle" });
    expect(p.turns()[0]!.state).toBe("done");
    expect(p.mirror.phase).toBe("done");
  });
});

describe("messages typed here", () => {
  it("shows a message at once and does not show its copy from the cloud again", () => {
    const p = pair();
    p.feed(user("Start"), says("Done."), done());
    p.apply([...p.mirror.local("Now add tests"), ...p.mirror.expect()]);
    expect(p.chat.items.at(-2)).toMatchObject({ kind: "user", text: "Now add tests" });
    expect(p.turns().at(-1)!.state).toBe("running");

    p.feed(user("Now add tests"), says("Adding tests."), done());
    expect(p.chat.items.filter((i) => i.kind === "user").map((i) => i.text)).toEqual(["Start", "Now add tests"]);
    expect(p.turns()).toHaveLength(2);
    expect(p.turns()[1]!.blocks).toEqual([{ type: "text", text: "Adding tests." }]);
    expect(p.turns()[1]!.state).toBe("done");
  });

  it("recognises its own task even when line breaks did not survive the trip", () => {
    const p = pair({ echoes: ["Do this\n\nand that"] });
    p.feed(user("Do this and that"), says("Ok."));
    expect(p.chat.items.filter((i) => i.kind === "user")).toHaveLength(0);
    expect(p.turns()).toHaveLength(1);
  });

  it("a message from somewhere else starts a new turn under itself", () => {
    const p = pair();
    p.feed(user("One"), says("A"), user("Two"), says("B"), done());
    expect(p.chat.items.map((i) => i.kind)).toEqual(["user", "agent", "user", "agent"]);
    expect(p.turns().map((t) => t.state)).toEqual(["done", "done"]);
  });
});

describe("a stream that is opened again", () => {
  const history = (): StreamMessage[] => [user("Start", "h1"), says("Looking.", "h2"), uses("Bash", { command: "npm test" }, "t1", "h3"), returns("t1", "ok", false, "h4"), says("Passing.", "h5")];

  it("adds nothing for what is already there, and carries on with what is new", () => {
    const p = pair();
    p.feed(...history());
    const before = JSON.stringify(p.chat.items);
    expect(p.feed(...history().map((m) => ({ ...m, isReplay: true })))).toEqual([]);
    expect(JSON.stringify(p.chat.items)).toBe(before);

    p.feed(...history(), says("And done.", "h6"), { ...done("h7") });
    expect(p.turns()).toHaveLength(1);
    expect(p.turns()[0]!.blocks.map((b) => (b.type === "text" ? b.text : b.type))).toEqual(["Looking.", "tool", "Passing.", "And done."]);
    expect(p.turns()[0]!.state).toBe("done");
  });

  it("carries on inside the open turn after the app was restarted", () => {
    const p = pair();
    p.feed(...history(), uses("Bash", { command: "npm run build" }, "t2", "h6"));
    const saved = JSON.parse(JSON.stringify(p.mirror.state()));
    expect(saved.turn).toBeTruthy();

    // What a restart leaves: the chat as it was saved, a mirror that only knows what was saved with it.
    const again = pair(saved, JSON.parse(JSON.stringify(p.chat)) as Chat);
    expect(again.mirror.phase).toBe("working");
    expect(again.feed(...history().map((m) => ({ ...m, isReplay: true })), { ...uses("Bash", { command: "npm run build" }, "t2", "h6"), isReplay: true })).toEqual([]);
    again.feed(returns("t2", "built", false, "h7"), done("h8"));
    expect(again.turns()).toHaveLength(1);
    expect(again.turns()[0]!.blocks.at(-1)).toMatchObject({ kind: "run", label: "npm run build", output: "built" });
    expect(again.turns()[0]!.state).toBe("done");
  });

  it("still takes the answer to a question that was open before the restart", () => {
    const ask = asks("r1", "Bash", { command: "rm -rf build" }, "t9");
    const p = pair();
    p.feed(...history(), done("h6"), user("More", "h7"), uses("Bash", { command: "rm -rf build" }, "t9", "h8"), ask);
    const again = pair(JSON.parse(JSON.stringify(p.mirror.state())), JSON.parse(JSON.stringify(p.chat)) as Chat);
    expect(again.mirror.asking("r1")).toBe(false);
    expect(again.feed(...history(), done("h6"), user("More", "h7"), uses("Bash", { command: "rm -rf build" }, "t9", "h8"), ask)).toEqual([]);
    expect(again.mirror.asking("r1")).toBe(true);
    expect(again.mirror.phase).toBe("waiting");
    const yes = again.mirror.answer("r1", true)!;
    again.apply(yes.events);
    expect(again.turns().at(-1)!.blocks.at(-1)).toMatchObject({ type: "ask", state: "allowed" });
  });

  it("does not take back a question whose answer is part of the replay", () => {
    const ask = asks("r1", "Bash", { command: "make" }, "t9");
    const lines = [...history(), uses("Bash", { command: "make" }, "t9", "h6"), ask, returns("t9", "made", false, "h7"), says("Next.", "h8")];
    const p = pair();
    p.feed(...lines);
    const again = pair(JSON.parse(JSON.stringify(p.mirror.state())), JSON.parse(JSON.stringify(p.chat)) as Chat);
    again.feed(...lines);
    expect(again.mirror.asking("r1")).toBe(false);
    expect(again.mirror.phase).toBe("working");
  });

  it("forgets the oldest ids first when a conversation is very long", () => {
    const p = pair();
    p.feed(user("Start"));
    for (let i = 0; i < 6100; i++) p.mirror.feed(says(`line ${i}`, `long-${i}`));
    expect(p.mirror.state().seen).toHaveLength(6000);
    expect(p.mirror.feed(says("line 6099", "long-6099"))).toEqual([]);
  });

  it("ignores lines that are not what they claim to be", () => {
    const p = pair();
    const junk = [{}, { type: 5 }, { type: "user" }, { type: "user", message: { content: 7 } }, { type: "assistant", message: null }, { type: "assistant", message: { content: [null, 3, { type: "tool_use" }, { type: "text", text: 9 }] } }, { type: "control_request" }, { type: "control_request", request: { subtype: "can_use_tool" } }, { type: "result" }, { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: 4 } } }] as unknown as StreamMessage[];
    for (const j of junk) expect(() => p.feed(j)).not.toThrow();
    expect(p.chat.items.filter((i) => i.kind === "user")).toHaveLength(0);
  });
});

describe("what the CLI lists and what its errors mean", () => {
  it("reads the cloud sessions out of the list and skips the ones on this computer", () => {
    const out = JSON.stringify([
      { pid: 368, cwd: "/home/user/x", kind: "interactive", startedAt: 1750000000000, sessionId: "0b7f8c1e-6a0e-4c57-9d5b-3f1f6f0a9a11", name: "local", status: "busy" },
      { kind: "cloud", sessionId: "session_01AAAAAAAAAAAAAAAAAAAAAA", name: "Add  login\npage", status: "busy", startedAt: 1750000000000, updatedAt: "2025-06-15T15:07:00Z", url: "https://claude.ai/code/session_01AAAAAAAAAAAAAAAAAAAAAA", repo: "acme/demo", baseBranch: "main", branch: "claude/add-login", pr: "https://github.com/acme/demo/pull/7" },
      { id: "cse_01BBBBBBBBBBBB", title: "Other", status: "requires_action", url: "https://evil.example/claude.ai/code/x", repo: "not a repo", branch: "--upload-pack=x", pr: "javascript:alert(1)" },
      { kind: "cloud", sessionId: "session_01AAAAAAAAAAAAAAAAAAAAAA", name: "duplicate" },
      { kind: "cloud", sessionId: "../../etc/passwd" },
      null,
      "text",
    ]);
    const parsed = parseList(`some banner\n${out}\n`)!;
    expect(parsed.cloud).toBe(true);
    expect(parsed.sessions).toEqual([
      { id: "session_01AAAAAAAAAAAAAAAAAAAAAA", title: "Add login page", status: "working", createdAt: 1750000000000, updatedAt: Date.parse("2025-06-15T15:07:00Z"), url: "https://claude.ai/code/session_01AAAAAAAAAAAAAAAAAAAAAA", repo: "acme/demo", branch: "claude/add-login", base: "main", pr: "https://github.com/acme/demo/pull/7" },
      { id: "cse_01BBBBBBBBBBBB", title: "Other", status: "waiting", createdAt: undefined, updatedAt: undefined, url: undefined, repo: undefined, branch: undefined, base: undefined, pr: undefined },
    ]);
    expect(parseList(JSON.stringify([{ pid: 1, kind: "interactive", sessionId: "0b7f8c1e-6a0e-4c57-9d5b-3f1f6f0a9a11" }]))).toEqual({ sessions: [], cloud: false });
    expect(parseList("not json")).toBeUndefined();
    expect(parseList("[1, 2")).toBeUndefined();
  });

  it("tells apart a CLI that cannot, a sign-in problem, a lost network and a session that is gone", () => {
    expect(classify("Error: --cloud <session_id> does not support --output-format stream-json").reason).toBe("unsupported");
    expect(classify("error: unknown command 'agents'").reason).toBe("unsupported");
    expect(classify("Error: failed to send message to cloud session session_01A: Session expired. Please run /login to sign in again.").reason).toBe("signin");
    expect(classify("Error: fetch failed (getaddrinfo ENOTFOUND)").reason).toBe("offline");
    expect(classify("Error: Session not found: session_01A").reason).toBe("gone");
    expect(classify("Error: cloud session session_01A is archived and can no longer be attached").reason).toBe("archived");
    expect(classify("Segmentation fault").reason).toBe("failed");
    // Whatever the CLI printed, the words shown to the person are fixed ones: nothing of the output is repeated.
    expect(classify("Error: fetch failed for https://user:tok3n@host/").message).not.toMatch(/tok3n/);
  });
});
