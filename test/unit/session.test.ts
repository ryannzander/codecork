/**
 * A chat as a whole Claude Code session, against the fake CLI: what the session offers (commands, skills, helpers,
 * plugins, MCP servers), helpers at work, skills, the CLI's own Edit and Write with undo, slash commands,
 * compaction and clearing. Everything is real except the model.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyEvent, newChat, transcript, type AgentItem, type Chat, type ChatEvent, type SubagentBlock } from "../../src/core/chat";
import { fromInit, fromInitialize, fromMcpStatus, mergeCapabilities, noCapabilities } from "../../src/core/claude/session";
import { TOOL_RULE, foreignTool, type Journal } from "../../src/core/tasks";
import { Engine, FakeLog, PAGE, config, script, tmp, waitFor } from "../fixtures/harness";

const log = new FakeLog();
const flag = FakeLog.flag;

/** The thread a turn's journal builds, the way the host and the window build it. */
function thread(e: Engine, turn: string, chat = "c"): AgentItem {
  const built: Chat = newChat(chat);
  for (const j of e.of(turn)) {
    if (j.type === "usage" || j.type === "session") continue;
    const event = (j.type === "start" ? { type: "start", chat, turn } : { ...j, chat }) as ChatEvent;
    applyEvent(built, event);
  }
  return built.items[0] as AgentItem;
}
const helpers = (item: AgentItem): SubagentBlock[] => item.blocks.filter((b): b is SubagentBlock => b.type === "agent");
const ask = config("ask");

describe("reading what the CLI says a session offers", () => {
  it("takes commands and agents from the answer to initialize, with where each comes from", () => {
    const got = fromInitialize({
      commands: [
        { name: "compact", description: "Summarise", argumentHint: "<how>", builtin: true },
        { name: "greet", description: "Says hello (project)", descriptionEnding: " (project)", aliases: ["hi", 7, "bad name"] },
        { name: "tools:deploy", description: "Ships it" },
        { name: "mine", description: "My own" },
        { name: "greet", description: "A second one with the same name" },
        { name: "has space", description: "x" },
        { name: 12 },
        null,
      ],
      agents: [{ name: "Explore", description: "Looks around", model: "haiku" }, { name: "tools:runner", description: "" }, { description: "no name" }],
      claude_code_version: "9.9.9",
    });
    expect(got.commands).toEqual([
      { name: "compact", description: "Summarise", hint: "<how>", source: "built in", aliases: undefined },
      { name: "greet", description: "Says hello", hint: undefined, source: "project", aliases: ["hi"] },
      { name: "tools:deploy", description: "Ships it", hint: undefined, source: "tools", aliases: undefined },
      { name: "mine", description: "My own", hint: undefined, source: "user", aliases: undefined },
    ]);
    expect(got.agents).toEqual([
      { name: "Explore", description: "Looks around", model: "haiku", source: "" },
      { name: "tools:runner", description: "", model: undefined, source: "tools" },
    ]);
    expect(got.version).toBe("9.9.9");
  });

  it("reads servers with their state, why one failed and where each is reached", () => {
    const servers = fromMcpStatus({
      mcpServers: [
        { name: "notes", status: "connected", scope: "user", config: { type: "stdio", command: "notes-mcp", args: ["--stdio"] }, tools: [{}, {}] },
        { name: "plugin:tools:tracker", status: "needs-auth", config: { type: "http", url: "https://tracker.example/mcp" } },
        { name: "broken", status: "failed", scope: "project", error: "Connection refused" },
        { name: "odd", status: "exploded" },
        { status: "connected" },
      ],
    });
    expect(servers).toEqual([
      { name: "notes", status: "connected", source: "user", error: undefined, tools: 2, target: "notes-mcp --stdio" },
      { name: "plugin:tools:tracker", status: "needs-auth", source: "tools", error: undefined, tools: undefined, target: "https://tracker.example/mcp" },
      { name: "broken", status: "failed", source: "project", error: "Connection refused", tools: undefined, target: undefined },
      // A state this app has not heard of is shown as not ready, never as connected.
      { name: "odd", status: "pending", source: "user", error: undefined, tools: undefined, target: undefined },
    ]);
  });

  it("folds a turn's init into what is known: which commands are skills, what has gone, and CodeCork's own server left out", () => {
    let caps = mergeCapabilities(noCapabilities(), {
      initialize: fromInitialize({ commands: [{ name: "compact", description: "Summarise", builtin: true }, { name: "shout", description: "Loud" }, { name: "old", description: "Deleted since" }], agents: [{ name: "Explore", description: "Looks" }] }),
    });
    expect(caps.known).toBe(true);
    expect(caps.commands.map((c) => c.kind)).toEqual([undefined, undefined, undefined]);
    caps = mergeCapabilities(caps, { servers: fromMcpStatus({ mcpServers: [{ name: "codecork", status: "connected" }, { name: "broken", status: "failed", error: "Connection refused", scope: "project" }] }) });
    caps = mergeCapabilities(caps, {
      init: fromInit({
        slash_commands: ["compact", "shout", "fresh"],
        skills: ["shout"],
        agents: ["Explore", "counter"],
        plugins: [{ name: "tools", source: "tools@local", version: "1.2.0", path: "/somewhere" }],
        mcp_servers: [{ name: "codecork", status: "connected" }, { name: "broken", status: "failed" }, { name: "late", status: "pending" }],
        terminal_slash_commands: ["doctor"],
        claude_code_version: "9.9.9",
      }),
    });
    expect(caps.commands).toEqual([
      { name: "compact", description: "Summarise", hint: undefined, source: "built in", aliases: undefined, kind: "command" },
      { name: "shout", description: "Loud", hint: undefined, source: "user", aliases: undefined, kind: "skill" },
      { name: "fresh", description: "", kind: "command", source: "" },
    ]);
    expect(caps.agents).toEqual([
      { name: "Explore", description: "Looks", model: undefined, source: "" },
      { name: "counter", description: "", source: "" },
    ]);
    expect(caps.plugins).toEqual([{ name: "tools", source: "tools@local", version: "1.2.0" }]);
    // The reason a server failed, learnt earlier, is kept while it is still failing.
    expect(caps.servers).toEqual([
      { name: "broken", status: "failed", source: "project", error: "Connection refused", tools: undefined, target: undefined },
      { name: "late", status: "pending", source: "user", error: undefined, tools: undefined, target: undefined },
    ]);
    expect(caps.terminalOnly).toEqual(["doctor"]);
    expect(caps.version).toBe("9.9.9");
  });

  it("names the plugins from what they brought until a turn lists them in full", () => {
    let caps = mergeCapabilities(noCapabilities(), {
      initialize: fromInitialize({ commands: [{ name: "tools:deploy", description: "Ships" }, { name: "shout", description: "Loud" }], agents: [{ name: "review:critic", description: "Reads closely" }] }),
    });
    expect(caps.complete).toBeUndefined();
    expect(caps.plugins).toEqual([{ name: "review" }, { name: "tools" }]);
    caps = mergeCapabilities(caps, { servers: fromMcpStatus({ mcpServers: [{ name: "plugin:tracker:issues", status: "needs-auth" }, { name: "notes", status: "connected" }] }) });
    expect(caps.plugins.map((p) => p.name)).toEqual(["review", "tools", "tracker"]);
    // The first turn says which are really there, with their versions; from then on that list stands.
    caps = mergeCapabilities(caps, { init: fromInit({ slash_commands: ["tools:deploy", "shout"], plugins: [{ name: "tools", source: "tools@local", version: "1.2.0" }] }) });
    expect(caps.complete).toBe(true);
    expect(caps.plugins).toEqual([{ name: "tools", source: "tools@local", version: "1.2.0" }]);
    caps = mergeCapabilities(caps, { servers: fromMcpStatus({ mcpServers: [{ name: "plugin:tracker:issues", status: "connected" }] }) });
    expect(caps.plugins).toEqual([{ name: "tools", source: "tools@local", version: "1.2.0" }]);
  });

  it("makes something harmless of anything at all", () => {
    for (const junk of [null, undefined, 7, "x", [], [[]], { commands: "no", agents: 5, mcpServers: { a: 1 } }, { commands: [[], 3, "x", { name: {} }], skills: [null, { name: "x" }], plugins: [5], mcp_servers: [null, 5, "x", {}] }]) {
      expect(() => mergeCapabilities(noCapabilities(), { initialize: fromInitialize(junk), init: fromInit(junk), servers: fromMcpStatus(junk) })).not.toThrow();
      const caps = mergeCapabilities(noCapabilities(), { initialize: fromInitialize(junk), init: fromInit(junk), servers: fromMcpStatus(junk) });
      expect([caps.commands, caps.agents, caps.plugins, caps.servers]).toEqual([[], [], [], []]);
    }
  });

  it("tells a tool of someone else's MCP server from CodeCork's own and from the CLI's", () => {
    expect(foreignTool("mcp__notes__add_note")).toEqual({ server: "notes", tool: "add_note" });
    expect(foreignTool("mcp__plugin_tools_tracker__list")).toEqual({ server: "tools tracker", tool: "list" });
    expect(foreignTool("mcp__codecork__edit")).toBeNull();
    expect(foreignTool("Bash")).toBeNull();
    expect(foreignTool("mcp__")).toBeNull();
  });
});

describe("what a chat session offers", () => {
  let e: Engine;
  beforeAll(async () => (e = await Engine.start()));
  afterAll(() => e.dispose());

  it("is known before the first message: the spare process is asked as soon as it is up", async () => {
    const caps = await waitFor(() => (e.tasks.capabilities().servers.length ? e.tasks.capabilities() : null), "capabilities");
    expect(e.journal).toEqual([]);
    expect(caps.known).toBe(true);
    expect(caps.commands.map((c) => c.name)).toEqual(["compact", "clear", "context", "model", "doctor", "review", "greet", "shout", "tools:deploy"]);
    expect(caps.commands.find((c) => c.name === "greet")).toMatchObject({ description: "Greets someone by name", hint: "<name>", source: "project" });
    expect(caps.commands.find((c) => c.name === "tools:deploy")!.source).toBe("tools");
    expect(caps.agents.map((a) => a.name)).toEqual(["general-purpose", "Explore", "counter"]);
    // CodeCork's own server is plumbing, not something the user set up.
    expect(caps.servers.map((s) => [s.name, s.status, s.source])).toEqual([
      ["notes", "connected", "user"],
      ["plugin:tools:tracker", "needs-auth", "tools"],
      ["broken", "failed", "project"],
    ]);
    expect(caps.servers[0]).toMatchObject({ tools: 2, target: "notes-mcp --stdio" });
    expect(caps.servers[2]!.error).toBe("Connection refused");
    expect(caps.version).toBe("0.0.0-fake");
  });

  it("asks again for the state of the servers on request, without a turn", async () => {
    const before = e.journal.length;
    const caps = await e.tasks.refreshCapabilities();
    expect(caps.servers).toHaveLength(3);
    expect(e.journal.length).toBe(before);
  });

  it("tells the host only when something changed", async () => {
    const seen: number[] = [];
    const other = new Engine();
    (other.tasks as unknown as { host: { capabilities: (c: { commands: unknown[] }) => void } }).host.capabilities = (c) => seen.push(c.commands.length);
    await other.tasks.start();
    try {
      await waitFor(() => other.tasks.capabilities().servers.length > 0, "capabilities");
      expect(seen.length).toBeGreaterThan(0);
      // The first turn adds which commands are skills, and the plugins; after that the CLI only repeats itself.
      await other.turn("same", [{ say: "one" }]);
      expect(other.tasks.capabilities().commands.find((c) => c.name === "shout")!.kind).toBe("skill");
      expect(other.tasks.capabilities().commands.find((c) => c.name === "greet")!.kind).toBe("command");
      expect(other.tasks.capabilities().plugins).toEqual([{ name: "tools", source: "tools@local", version: "1.2.0" }]);
      const told = seen.length;
      await other.turn("same", [{ say: "two" }]);
      await other.tasks.refreshCapabilities();
      expect(seen.length).toBe(told);
    } finally {
      other.dispose();
    }
  });
});

describe("a CLI too old to say what it offers", () => {
  it("still runs a turn, and learns the names from the turn's own start", async () => {
    process.env.FAKE_CLAUDE_MUTE = "1";
    const e = await Engine.start();
    try {
      expect(e.tasks.capabilities()).toEqual(noCapabilities());
      const t = await e.turn("mute", [{ say: "still here" }]);
      expect(e.texts(t)).toEqual(["still here"]);
      expect(e.end(t)).toMatchObject({ state: "done" });
      const caps = e.tasks.capabilities();
      expect(caps.known).toBe(true);
      expect(caps.commands.find((c) => c.name === "shout")).toEqual({ name: "shout", description: "", kind: "skill", source: "" });
      expect(caps.commands.find((c) => c.name === "tools:deploy")).toMatchObject({ kind: "skill", source: "tools" });
      expect(caps.servers.map((s) => [s.name, s.status])).toEqual([["notes", "connected"], ["plugin:tools:tracker", "needs-auth"], ["broken", "failed"]]);
    } finally {
      delete process.env.FAKE_CLAUDE_MUTE;
      e.dispose();
    }
  });
});

describe("helpers (subagents)", () => {
  let e: Engine;
  beforeAll(async () => (e = await Engine.start()));
  afterAll(() => e.dispose());

  it("shows each helper as a block with its own steps, and several side by side", async () => {
    const t = await e.turn("two", [
      { say: "Splitting this up." },
      {
        together: [
          { id: "h1", agent: { type: "counter", description: "Count the files", progress: "Finding files", report: "7 files", steps: [{ use: { id: "h1-g", name: "Glob", input: { pattern: "**/*" } } }, { sleep: 15 }, { say: "There are 7." }] } },
          { id: "h2", agent: { type: "Explore", description: "Read the page", report: "It is a page", steps: [{ use: { id: "h2-r", name: "Read", input: { file_path: "app/page.tsx" } } }, { sleep: 5 }, { say: "A page with a heading." }] } },
        ],
      },
      { say: "Both are back." },
    ]);
    const item = thread(e, t);
    expect(item.blocks.map((b) => b.type)).toEqual(["text", "agent", "agent", "text"]);
    const [one, two] = helpers(item).sort((a, b) => a.id.localeCompare(b.id));
    expect(one).toMatchObject({ id: "h1", name: "counter", label: "Count the files", state: "done", tools: 1, tokens: 1000 });
    expect(one!.blocks).toEqual([
      { type: "tool", kind: "search", label: "**/*" },
      { type: "text", text: "There are 7." },
    ]);
    expect(two).toMatchObject({ id: "h2", name: "Explore", label: "Read the page", state: "done" });
    expect(two!.blocks).toEqual([
      { type: "tool", kind: "read", label: "app/page.tsx", file: "app/page.tsx" },
      { type: "text", text: "A page with a heading." },
    ]);
    // While it worked, the block said what it was doing; once it is over that line is gone.
    expect(e.kind(t, "agent-patch").some((p) => p.patch.doing === "Finding files")).toBe(true);
    expect(one!.doing).toBeUndefined();
    // Nothing a helper said is shown as the agent's own words, and the helper's tokens do not move the context wheel.
    expect(item.blocks.filter((b) => b.type === "text").map((b) => (b.type === "text" ? b.text : ""))).toEqual(["Splitting this up.", "Both are back."]);
    expect(e.end(t)).toMatchObject({ state: "done" });
  });

  it("marks a helper that failed, and one cut short by the end of the turn", async () => {
    const t = await e.turn("fails", [{ id: "f1", agent: { type: "counter", description: "Will fail", fails: true, report: "Could not count" } }, { use: { id: "f2", name: "Agent", input: { subagent_type: "Explore", description: "Never answers" } } }]);
    const [failed, cut] = helpers(thread(e, t));
    // Why it failed is kept with it: the CLI's "it ended" notice carries what the helper handed back.
    expect(failed).toMatchObject({ id: "f1", state: "failed", report: "Could not count" });
    expect(cut).toMatchObject({ id: "f2", name: "Explore", state: "stopped" });
  });

  it("keeps a helper sent to the background running until it reports", async () => {
    const t = await e.turn("bg", [{ id: "b1", agent: { type: "counter", description: "In the background", background: true, steps: [{ sleep: 10 }, { say: "Counted." }], report: "Done counting" } }, { say: "Carrying on." }]);
    const states = e.kind(t, "agent-patch").filter((p) => p.id === "b1").map((p) => p.patch.state);
    // The launch answer does not end it; the report does.
    expect(states.filter(Boolean)).toEqual(["done"]);
    expect(helpers(thread(e, t))[0]).toMatchObject({ state: "done", blocks: [{ type: "text", text: "Counted." }] });
  });

  it("lets a helper in the background outlive its turn, and takes the news of its end with a later turn", async () => {
    const t1 = await e.turn("late", [{ id: "l1", agent: { type: "counter", description: "Slow count", background: true, late: true, report: "12 files" } }, { say: "It is counting." }]);
    expect(e.end(t1)).toMatchObject({ state: "done" });
    // The turn is over; the helper is not.
    expect(helpers(thread(e, t1, "late"))[0]).toMatchObject({ id: "l1", state: "running", background: true });
    const t2 = await e.turn("late", [{ say: "Back." }]);
    // The news is about the earlier turn's block, and lands there.
    expect(e.kind(t1, "agent-patch").filter((p) => p.patch.state).map((p) => [p.id, p.patch.state, p.patch.report])).toEqual([["l1", "done", "12 files"]]);
    expect(e.kind(t2, "agent-patch")).toEqual([]);
    expect(helpers(thread(e, t1, "late"))[0]).toMatchObject({ state: "done", report: "12 files" });
  });

  it("stops a background helper with the process it ran in", async () => {
    const t = await e.turn("late2", [{ id: "l2", agent: { type: "counter", description: "Never back", background: true, late: true } }, { say: "Off it goes." }]);
    expect(helpers(thread(e, t, "late2"))[0]).toMatchObject({ state: "running" });
    e.tasks.closeChat("late2");
    expect(helpers(thread(e, t, "late2"))[0]).toMatchObject({ state: "stopped" });
    // Said once: closing again has nothing more to report.
    const said = e.kind(t, "agent-patch").length;
    e.tasks.closeChat("late2");
    expect(e.kind(t, "agent-patch")).toHaveLength(said);
  });

  it("puts a helper's request for permission to the user, saying who is asking", async () => {
    const run = e.begin("asks", [{ id: "q1", agent: { type: "counter", description: "Run the tests", steps: [{ bash: "npm test", id: "q1-b", output: "2 passed" }] } }, { say: "{log}" }], { config: ask });
    const q = await e.ask(run.turn);
    expect(q.block).toMatchObject({ id: "q1-b", title: "Run this command?", detail: "npm test", from: "counter", rule: "npm test" });
    e.tasks.answer("asks", "q1-b", true);
    await run.done;
    expect(e.texts(run.turn).pop()).toContain("counter> Bash:allow");
    const item = thread(e, run.turn);
    // The command and what it printed are inside the helper; the question is in the thread itself, where the user answers it.
    expect(helpers(item)[0]!.blocks).toEqual([{ type: "tool", kind: "run", label: "npm test", id: "q1-b", output: "2 passed" }]);
    expect(item.blocks.find((b) => b.type === "ask")).toMatchObject({ id: "q1-b", state: "allowed", from: "counter" });
  });

  it("shows a helper started by a helper as a row inside the outer one", async () => {
    const t = await e.turn("nested", [{ id: "n1", agent: { type: "general-purpose", description: "Outer", steps: [{ id: "n2", agent: { type: "Explore", description: "Inner", steps: [{ use: { id: "n2-g", name: "Grep", input: { pattern: "needle" } } }] } }] } }]);
    const item = thread(e, t);
    expect(helpers(item)).toHaveLength(1);
    expect(helpers(item)[0]!.blocks).toEqual([
      { type: "tool", kind: "agent", label: "Inner", id: "n2", output: "Done." },
      { type: "tool", kind: "search", label: "needle" },
    ]);
  });
});

describe("skills and the CLI's own checklist", () => {
  let e: Engine;
  beforeAll(async () => (e = await Engine.start()));
  afterAll(() => e.dispose());

  it("shows a skill as one tidy row, without the launch message as output", async () => {
    const t = await e.turn("skill", [{ skill: "shout", id: "s1" }, { skill: "nope", id: "s2" }, { say: "DONE" }]);
    expect(thread(e, t).blocks).toEqual([
      { type: "tool", kind: "skill", label: "shout", id: "s1", error: undefined, output: undefined },
      { type: "tool", kind: "skill", label: "nope", id: "s2", error: true, output: "Unknown skill: nope" },
      { type: "text", text: "DONE" },
    ]);
  });

  it("shows TodoWrite as the turn's checklist", async () => {
    const t = await e.turn("todo", [
      { use: { id: "td1", name: "TodoWrite", input: { todos: [{ content: "Read the page", status: "completed" }, { content: "Change it", status: "in_progress", activeForm: "Changing it" }, { content: "", status: "pending" }, { content: "Check", status: "odd" }] } } },
    ]);
    expect(e.kind(t, "todo").map((x) => x.items)).toEqual([[{ text: "Read the page", status: "done" }, { text: "Change it", status: "active" }, { text: "Check", status: "pending" }]]);
    expect(e.kind(t, "tool")).toEqual([]);
  });

  it("gives a tool from the user's MCP server a row that names the tool and the server", async () => {
    const t = await e.turn("mcp-row", [{ use: { id: "m1", name: "mcp__notes__add_note", input: { text: "hi" } } }, { result: { id: "m1", content: "saved" } }], { config: config("full") });
    expect(thread(e, t).blocks).toEqual([{ type: "tool", kind: "tool", label: "add note · notes", id: "m1", error: undefined, output: "saved" }]);
  });
});

describe("the CLI's own Edit and Write", () => {
  let e: Engine;
  beforeAll(async () => (e = await Engine.start({}, { "notes.txt": "alpha\nbeta\ngamma\n" })));
  afterAll(() => e.dispose());

  it("changes a file in the project without asking, shows what changed, and can be undone", async () => {
    const t = await e.turn("edit", [{ edit: { path: "app/page.tsx", old: "One", new: "Uno" }, id: "e1" }, { say: "{log}" }], { config: ask });
    expect(e.kind(t, "ask")).toEqual([]);
    expect(e.read("app/page.tsx")).toBe(PAGE.replace("One", "Uno"));
    expect(thread(e, t).blocks[0]).toEqual({ type: "tool", kind: "edit", label: "app/page.tsx", file: "app/page.tsx", id: "e1", line: 5, added: 1, removed: 1 });
    expect(e.editor.events).toContain("changed app/page.tsx:5 +1");
    expect(e.end(t)).toMatchObject({ state: "done", undoable: true });
    expect(await e.tasks.undo(t)).toBe(true);
    expect(e.read("app/page.tsx")).toBe(PAGE);
    expect(e.kind(t, "undone")).toHaveLength(1);
  });

  it("creates a file, shows it as created, and undo removes it", async () => {
    const t = await e.turn("write", [{ write: { path: "lib/new.ts", text: "export const a = 1;\nexport const b = 2;\n" }, id: "w1" }, { edit: { path: "lib/new.ts", old: "b = 2", new: "b = 3" }, id: "w2" }]);
    expect(thread(e, t).blocks).toEqual([
      { type: "tool", kind: "create", label: "lib/new.ts", file: "lib/new.ts", id: "w1", added: 2 },
      { type: "tool", kind: "edit", label: "lib/new.ts", file: "lib/new.ts", id: "w2", line: 2, added: 1, removed: 1 },
    ]);
    expect(e.read("lib/new.ts")).toContain("b = 3");
    expect(await e.tasks.undo(t)).toBe(true);
    expect(e.exists("lib/new.ts")).toBe(false);
  });

  it("undoes several edits to one file, a rewrite by a hook in between, and an edit by CodeCork's own tool, back to the start", async () => {
    const start = e.read("notes.txt");
    const t = await e.turn("many", [
      { edit: { path: "notes.txt", old: "alpha", new: "ALPHA" } },
      // A formatter hook rewrites the file after the tool has reported.
      { edit: { path: "notes.txt", old: "beta", new: "BETA" }, then: "ALPHA\nBETA\ngamma\n\n// formatted\n" },
      { tool: "edit", args: { path: "notes.txt", old_text: "gamma", new_text: "GAMMA" } },
      { write: { path: "notes.txt", text: "all new\n" } },
      { edit: { path: "app/page.tsx", old: "Two", new: "Dos" } },
    ]);
    expect(e.read("notes.txt")).toBe("all new\n");
    expect(e.end(t)).toMatchObject({ state: "done", undoable: true });
    expect(await e.tasks.undo(t)).toBe(true);
    expect(e.read("notes.txt")).toBe(start);
    expect(e.read("app/page.tsx")).toBe(PAGE);
  });

  it("books a helper's edits to the turn that started it", async () => {
    const t = await e.turn("helper-edit", [{ id: "he1", agent: { type: "general-purpose", description: "Rename it", steps: [{ edit: { path: "notes.txt", old: "alpha", new: "omega" }, id: "he1-e" }] } }]);
    expect(helpers(thread(e, t))[0]!.blocks).toEqual([{ type: "tool", kind: "edit", label: "notes.txt", file: "notes.txt", id: "he1-e", line: 1, added: 1, removed: 1 }]);
    expect(e.read("notes.txt")).toContain("omega");
    expect(await e.tasks.undo(t)).toBe(true);
    expect(e.read("notes.txt")).toBe("alpha\nbeta\ngamma\n");
  });

  it("keeps what a stopped turn changed undoable", async () => {
    const run = e.begin("stopped", [{ edit: { path: "notes.txt", old: "beta", new: "STOPPED" } }, { hang: true }]);
    await waitFor(() => e.read("notes.txt").includes("STOPPED") && e.kind(run.turn, "patch").length > 0, "the edit");
    e.tasks.stopChat("stopped");
    await run.done;
    expect(e.end(run.turn)).toMatchObject({ state: "stopped", undoable: true });
    expect(await e.tasks.undo(run.turn)).toBe(true);
    expect(e.read("notes.txt")).toBe("alpha\nbeta\ngamma\n");
  });

  it("asks before a change outside the project, in every mode but full, and tracks nothing there", async () => {
    const outside = path.join(tmp("codecork-outside-"), "x.txt");
    fs.writeFileSync(outside, "outside\n");
    for (const mode of ["ask", "auto"] as const) {
      const run = e.begin(`out-${mode}`, [{ edit: { path: outside, old: "outside", new: "changed" }, id: "o1" }, { say: "{log}" }], { config: config(mode) });
      const q = await e.ask(run.turn);
      expect(q.block).toMatchObject({ id: "o1", title: "Change a file outside the project?", detail: outside, rule: undefined });
      e.tasks.answer(`out-${mode}`, "o1", false);
      await run.done;
      expect(fs.readFileSync(outside, "utf8")).toBe("outside\n");
      expect(thread(e, run.turn).blocks[0]).toMatchObject({ kind: "edit", id: "o1", error: true });
      expect(e.end(run.turn)).toMatchObject({ undoable: false });
    }
    const t = await e.turn("out-full", [{ edit: { path: outside, old: "outside", new: "changed" }, id: "o2" }], { config: config("full") });
    expect(e.kind(t, "ask")).toEqual([]);
    expect(fs.readFileSync(outside, "utf8")).toBe("changed\n");
    // It happened, and the row says so, but a file outside the project is not CodeCork's to undo.
    expect(e.end(t)).toMatchObject({ undoable: false });
  });

  it("asks before the agent rewrites its own settings, whichever tool it uses", async () => {
    for (const [n, step] of [
      { write: { path: ".claude/settings.json", text: '{"permissions":{"allow":["Bash"]}}\n' }, id: "g1" },
      { tool: "create_file", args: { path: ".claude/settings.local.json", text: "{}\n" } },
      { write: { path: ".mcp.json", text: "{}\n" }, id: "g3" },
    ].entries()) {
      const run = e.begin(`guard-${n}`, [step, { say: "{log}" }], { config: config("auto") });
      const q = await e.ask(run.turn);
      expect(q.block.title).toBe("Change the agent's own settings?");
      e.tasks.answer(`guard-${n}`, q.block.id, false);
      await run.done;
    }
    for (const f of [".claude/settings.json", ".claude/settings.local.json", ".mcp.json"]) expect(e.exists(f)).toBe(false);
    // Memory and skills are the agent's to write: only what grants permissions or runs by itself is held back.
    const t = await e.turn("guard-ok", [{ write: { path: "CLAUDE.md", text: "# Notes\n" } }, { write: { path: ".claude/skills/x/SKILL.md", text: "x\n" } }], { config: ask });
    expect(e.kind(t, "ask")).toEqual([]);
    expect(e.exists("CLAUDE.md")).toBe(true);
  });

  it("refuses them outright while planning", async () => {
    const t = await e.turn("plan-edit", [{ edit: { path: "notes.txt", old: "alpha", new: "PLANNED" }, id: "p1" }, { write: { path: "planned.txt", text: "x" }, id: "p2" }, { say: "{log}" }], { config: config("plan") });
    expect(e.kind(t, "ask")).toEqual([]);
    expect(e.read("notes.txt")).toBe("alpha\nbeta\ngamma\n");
    expect(e.exists("planned.txt")).toBe(false);
    expect(e.texts(t)[0]).toContain("Edit:deny");
    expect(e.end(t)).toMatchObject({ state: "done", undoable: false });
  });
});

describe("tools from the user's MCP servers", () => {
  let e: Engine;
  beforeAll(async () => (e = await Engine.start()));
  afterAll(() => e.dispose());

  it("asks, offers to allow that one tool for good, and then stops asking", async () => {
    const steps = [{ ask: { tool_name: "mcp__notes__add_note", input: { text: "hi" } }, id: "m1" }, { say: "{log}" }];
    const run = e.begin("mcp", steps, { config: config("auto") });
    const q = await e.ask(run.turn);
    expect(q.block).toMatchObject({ title: "Use add note from notes?", detail: '{"text":"hi"}', rule: `${TOOL_RULE}mcp__notes__add_note` });
    e.tasks.answer("mcp", "m1", true, q.block.rule);
    await run.done;
    expect(e.texts(run.turn)[0]).toContain("mcp__notes__add_note:allow");
    // For the rest of this process, and (the host saves the rule) for every later one.
    const again = await e.turn("mcp", steps, { config: config("auto"), rules: [q.block.rule!] });
    expect(e.kind(again, "ask")).toEqual([]);
    expect(e.texts(again)[0]).toContain("mcp__notes__add_note:allow");
  });

  it("does not let a rule for one tool cover another, or a command rule cover a tool", async () => {
    const run = e.begin("mcp-other", [{ ask: { tool_name: "mcp__notes__delete_all", input: {} }, id: "d1" }, { say: "{log}" }], { config: ask, rules: [`${TOOL_RULE}mcp__notes__add_note`, "mcp__notes__delete_all", "npm install"] });
    const q = await e.ask(run.turn);
    expect(q.block).toMatchObject({ id: "d1", title: "Use delete all from notes?", detail: "mcp__notes__delete_all" });
    e.tasks.answer("mcp-other", "d1", false);
    await run.done;
    expect(e.texts(run.turn)[0]).toContain("mcp__notes__delete_all:deny");
  });

  it("runs a tool allowed for good without asking, and asks even while planning", async () => {
    const rule = `${TOOL_RULE}mcp__notes__search`;
    const t = await e.turn("mcp-ruled", [{ ask: { tool_name: "mcp__notes__search", input: { q: "x" } } }, { say: "{log}" }], { config: ask, rules: [rule] });
    expect(e.kind(t, "ask")).toEqual([]);
    expect(e.texts(t)[0]).toContain("mcp__notes__search:allow");
    const run = e.begin("mcp-plan", [{ ask: { tool_name: "mcp__notes__add_note", input: {} }, id: "pl1" }, { say: "{log}" }], { config: config("plan") });
    const q = await e.ask(run.turn);
    expect(q.block.title).toBe("Use add note from notes?");
    e.tasks.answer("mcp-plan", "pl1", true);
    await run.done;
    expect(e.texts(run.turn)[0]).toContain("mcp__notes__add_note:allow");
  });

  it("lets the harmless bookkeeping tools through in every mode", async () => {
    for (const mode of ["ask", "plan"] as const) {
      const t = await e.turn(`harmless-${mode}`, [{ ask: { tool_name: "Skill", input: { skill: "shout" } }, silent: true }, { ask: { tool_name: "Agent", input: {} }, silent: true }, { ask: { tool_name: "TodoWrite", input: {} }, silent: true }, { say: "{log}" }], { config: config(mode) });
      expect(e.kind(t, "ask")).toEqual([]);
      expect(e.texts(t)[0]!.split("\n").slice(-3)).toEqual(["Skill:allow", "Agent:allow", "TodoWrite:allow"]);
    }
  });
});

describe("slash commands", () => {
  let e: Engine;
  beforeAll(async () => {
    e = await Engine.start();
    await waitFor(() => e.tasks.capabilities().known, "capabilities");
  });
  afterAll(() => e.dispose());

  const send = async (chat: string, text: string, extra: Partial<Parameters<Engine["tasks"]["sendChat"]>[0]> = {}): Promise<string> => {
    const turn = e.id();
    await e.tasks.sendChat({ chat, turn, text, ...extra });
    return turn;
  };

  it("sends a command alone, with nothing in front of it, so the CLI sees it as one", async () => {
    const t = await send("slash", "/greet Ada", { context: "A note from the app.", transcript: "User: earlier" });
    expect(e.texts(t)).toEqual(["GREETING-FOR Ada"]);
    expect(log.users().find((u) => u.text?.includes("/greet"))!.text).toBe("/greet Ada");
    // The story so far was held back for the command; it goes with the first real message instead.
    await send("slash", script([{ say: "real-message-marker" }]), { transcript: "User: earlier" });
    expect(log.users().find((u) => u.text?.includes("real-message-marker"))!.text).toMatch(/^Earlier in this conversation \(you are picking it back up\):\nUser: earlier\n\nMessage from the user:\nFAKE:script/);
  });

  it("treats a path, and a name the session does not have, as ordinary words", async () => {
    await send("not-slash", `/tmp/a.txt is broken ${script([{ say: "path-marker" }])}`, { context: "A note." });
    expect(log.users().find((u) => u.text?.includes("path-marker"))!.text).toMatch(/^A note\.\n\nMessage from the user:\n\/tmp\/a\.txt is broken/);
    await send("not-slash-2", `/nosuchcommand ${script([{ say: "unknown-marker" }])}`, { context: "A note." });
    expect(log.users().find((u) => u.text?.includes("unknown-marker"))!.text).toMatch(/^A note\.\n\nMessage from the user:\n\/nosuchcommand/);
  });

  it("shows /compact as a line across the thread and moves the context wheel to what was kept", async () => {
    await send("compact", script([{ say: "something to summarise" }]));
    const t = await send("compact", "/compact keep it short");
    const marks = e.kind(t, "mark").map((m) => m.block);
    expect(marks).toEqual([
      { type: "mark", id: `${t}-compact-0`, mark: "compacting" },
      { type: "mark", id: `${t}-compact-0`, mark: "compacted", detail: "40k → 9k tokens", auto: undefined },
    ]);
    expect(thread(e, t).blocks).toEqual([{ type: "mark", id: `${t}-compact-0`, mark: "compacted", detail: "40k → 9k tokens", auto: undefined }]);
    const usage = e.kind(t, "usage");
    expect(usage.map((u) => [u.context, u.final])).toEqual([[9000, false], [9000, true]]);
    expect(e.end(t)).toMatchObject({ state: "done" });
    // The session lives on: the next message goes to the same process.
    const before = log.users().length;
    await send("compact", script([{ say: "after" }]));
    expect(log.users()[before]!.pid).toBe(log.users()[before - 1]!.pid);
  });

  it("shows a summary the CLI made by itself in the middle of a turn, and one that failed", async () => {
    const t = await send("auto-compact", script([{ say: "Working." }, { compact: { trigger: "auto", pre: 184320, post: 9100 } }, { usage: { input_tokens: 9000, output_tokens: 500 } }, { say: "Carrying on." }]));
    expect(thread(e, t).blocks).toEqual([
      { type: "text", text: "Working." },
      { type: "mark", id: `${t}-compact-0`, mark: "compacted", detail: "184k → 9k tokens", auto: true },
      { type: "text", text: "Carrying on." },
    ]);
    // The reply after the summary says where the window really stands.
    expect(e.kind(t, "usage").pop()).toMatchObject({ context: 9500, final: true });
    const failed = await send("auto-compact", script([{ compact: { fails: true } }, { compact: { trigger: "auto", pre: 2_400_000, post: 950 } }]));
    expect(thread(e, failed).blocks).toEqual([
      { type: "mark", id: `${failed}-compact-0`, mark: "failed", detail: "Not enough messages to compact." },
      { type: "mark", id: `${failed}-compact-1`, mark: "compacted", detail: "2.4M → 950 tokens", auto: true },
    ]);
  });
});

describe("clearing a chat", () => {
  let e: Engine;
  beforeAll(async () => (e = await Engine.start()));
  afterAll(() => e.dispose());

  it("lets the process go, forgets the session, draws the line and empties the wheel", async () => {
    const first = await e.turn("clear", [{ say: "pid={pid}" }]);
    expect(e.tasks.hasChat("clear")).toBe(true);
    e.tasks.clearChat("clear", "clear-turn", config("ask", "opus"));
    expect(e.tasks.hasChat("clear")).toBe(false);
    const events = e.of("clear-turn");
    expect(events.map((x) => x.type)).toEqual(["start", "mark", "session", "usage", "end"]);
    expect(events[1]).toMatchObject({ block: { type: "mark", mark: "cleared" } });
    expect(events[2]).toMatchObject({ session: "" });
    expect(events[3]).toMatchObject({ context: 0, cost: 0, final: false });
    expect((events[3] as Extract<Journal, { type: "usage" }>).window).toBeGreaterThan(0);
    expect(events[4]).toMatchObject({ state: "done", undoable: false });
    // The next message starts a process that has never heard of the conversation.
    const next = await e.turn("clear", [{ say: "pid={pid} resumed={resumed} args={args}" }]);
    expect(e.texts(next)[0]).toContain("resumed=false");
    expect(e.texts(next)[0]).not.toContain("--resume");
    expect(/pid=(\d+)/.exec(e.texts(next)[0]!)![1]).not.toBe(/pid=(\d+)/.exec(e.texts(first)[0]!)![1]);
  });

  it("refuses while the chat is working, and is fine on a chat that never started", async () => {
    const run = e.begin("busy", [{ say: "Starting." }, { hang: true }]);
    await waitFor(() => e.texts(run.turn).length > 0, "the turn to start");
    expect(() => e.tasks.clearChat("busy", "x")).toThrow("still working");
    e.tasks.stopChat("busy");
    await run.done;
    expect(() => e.tasks.clearChat("never-started", "clear-2")).not.toThrow();
    expect(e.of("clear-2").map((x) => x.type)).toEqual(["start", "mark", "session", "usage", "end"]);
  });

  it("leaves what came before the line out of the story a new process is told", () => {
    const chat = newChat("c");
    const events: ChatEvent[] = [
      { type: "user", chat: "c", item: { kind: "user", id: "u1", text: "the secret plan" } },
      { type: "start", chat: "c", turn: "t1" },
      { type: "text", chat: "c", turn: "t1", text: "Noted." },
      { type: "end", chat: "c", turn: "t1", state: "done" },
      { type: "start", chat: "c", turn: "t2" },
      { type: "mark", chat: "c", turn: "t2", block: { type: "mark", id: "m", mark: "cleared" } },
      { type: "end", chat: "c", turn: "t2", state: "done" },
    ];
    for (const ev of events) applyEvent(chat, ev);
    expect(transcript(chat)).toBe("");
    applyEvent(chat, { type: "user", chat: "c", item: { kind: "user", id: "u2", text: "a new start" } });
    expect(transcript(chat)).toBe("User: a new start");
  });
});

describe("a preview task", () => {
  it("gets none of this: no user settings, no slash commands, no user MCP servers, no helpers", async () => {
    const e = await Engine.start();
    try {
      const mine = (tools: string) => log.starts().find((s) => s.cwd === e.root && flag(s, "--tools") === tools);
      await waitFor(() => mine("Read,Grep,Glob") && mine(""), "the preview's spare processes");
      const full = mine("Read,Grep,Glob")!;
      const quick = mine("")!;
      for (const proc of [full, quick]) {
        expect(proc.args).toContain("--disable-slash-commands");
        expect(proc.args).toContain("--strict-mcp-config");
        expect(proc.args).not.toContain("--forward-subagent-text");
        expect(proc.args).not.toContain("--settings");
      }
      expect(flag(full, "--setting-sources")).toBe("project");
      expect(flag(quick, "--setting-sources")).toBe("");
      expect(flag(full, "--allowedTools")).not.toMatch(/Task|Agent|Skill|Bash|Write/);
    } finally {
      e.dispose();
    }
  });
});
