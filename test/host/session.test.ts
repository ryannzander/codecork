/**
 * A chat as a full Claude Code session, seen from the window's side of the host: what the session offers, helpers
 * and summaries in the stored thread, starting a chat over, and the memory files. The engine is the fake CLI.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Block, Chat } from "../../src/core/chat";
import type { Capabilities } from "../../src/core/claude/session";
import { toMarkdown } from "../../src/host/app";
import { claudeService } from "../../src/host/services/claude";
import { memoryService, projectSlug, type MemoryFile, type MemoryText, type MemoryWritten } from "../../src/host/services/memory";
import { projectKey } from "../../src/host/store";
import { alive, FakeLog, makeProject, tmp, waitFor } from "../fixtures/harness";
import { TestHost } from "../fixtures/host";
import { fc } from "../fixtures/prop";

const log = new FakeLog();
const flag = FakeLog.flag;

/** A host with the two services this file is about; the user's Claude folder is a temp folder of the test's own. */
async function start(opts: Parameters<typeof TestHost.start>[0] = {}, configDir = tmp("codecork-claude-home-")): Promise<{ host: TestHost; configDir: string }> {
  const host = await TestHost.start(opts);
  host.app.register("claude", claudeService(host.app));
  host.app.register("memory", memoryService(host.app, { configDir }));
  return { host, configDir };
}

const blocksOf = (chat: Chat): Block[] => chat.items.flatMap((i) => (i.kind === "agent" ? i.blocks : []));

describe("what a session offers", () => {
  let host: TestHost;
  let root: string;
  beforeAll(async () => {
    ({ host } = await start());
    root = makeProject();
  });
  afterAll(async () => {
    await host.stop();
  });

  it("is nothing on the home screen", async () => {
    expect(await host.raw("claude", "capabilities")).toMatchObject({ known: false, commands: [], agents: [], plugins: [], servers: [] });
    expect(await host.raw("claude", "capabilities", [true])).toMatchObject({ known: false });
    expect(await host.raw("claude", "clear", ["x"])).toEqual({ error: "That chat is not open" });
  });

  it("is known as soon as a project is open, before anyone has typed, and the window is told", async () => {
    await host.open(root);
    const caps = await waitFor(async () => {
      const c = (await host.raw("claude", "capabilities")) as Capabilities;
      return c.known && c.servers.length ? c : undefined;
    }, "the session's capabilities");
    expect(log.users()).toEqual([]);
    expect(caps.commands.find((c) => c.name === "greet")).toMatchObject({ description: "Greets someone by name", hint: "<name>", source: "project" });
    expect(caps.commands.find((c) => c.name === "compact")).toMatchObject({ source: "built in" });
    expect(caps.commands.find((c) => c.name === "tools:deploy")).toMatchObject({ source: "tools" });
    expect(caps.agents.map((a) => a.name)).toEqual(["general-purpose", "Explore", "counter"]);
    // CodeCork's own plumbing is not something the user set up.
    expect(caps.servers.map((s) => [s.name, s.status, s.source])).toEqual([
      ["notes", "connected", "user"],
      ["plugin:tools:tracker", "needs-auth", "tools"],
      ["broken", "failed", "project"],
    ]);
    expect(caps.servers.find((s) => s.name === "broken")).toMatchObject({ error: "Connection refused" });
    expect(caps.servers.find((s) => s.name === "notes")).toMatchObject({ tools: 2, target: "notes-mcp --stdio" });
    const pushed = host.pushes("claude", "capabilities") as Capabilities[];
    expect(pushed.length).toBeGreaterThan(0);
    expect(pushed.at(-1)).toEqual(caps);
    expect(JSON.parse(JSON.stringify(caps))).toEqual(caps);
  });

  it("learns which commands are skills, and the plugins, from the first turn; a refresh asks the CLI again", async () => {
    await host.turn([{ say: "hello" }]);
    const caps = (await host.raw("claude", "capabilities")) as Capabilities;
    expect(caps.commands.filter((c) => c.kind === "skill").map((c) => c.name)).toEqual(["shout", "tools:deploy"]);
    expect(caps.commands.find((c) => c.name === "greet")).toMatchObject({ kind: "command" });
    expect(caps.plugins).toEqual([{ name: "tools", source: "tools@local", version: "1.2.0" }]);
    expect(caps.terminalOnly).toEqual(["doctor"]);
    const again = (await host.raw("claude", "capabilities", [true])) as Capabilities;
    expect(again.servers.map((s) => s.name)).toEqual(["notes", "plugin:tools:tracker", "broken"]);
    // Whatever is passed for "refresh", the answer is the same list.
    for (const junk of [null, 0, "yes", {}, []]) expect(await host.raw("claude", "capabilities", [junk])).toMatchObject({ known: true });
  });
});

describe("helpers, skills and summaries in the thread", () => {
  let host: TestHost;
  let dataDir: string;
  let root: string;
  beforeAll(async () => {
    ({ host } = await start());
    dataDir = host.dataDir;
    root = makeProject();
    await host.open(root);
  });
  afterAll(async () => {
    await host.stop();
  });

  it("a helper's steps are kept inside its own block, a skill is one row, and both survive a restart", async () => {
    const chat = await host.turn([
      { say: "Splitting the work." },
      { together: [{ agent: { type: "Explore", description: "Find the pages", steps: [{ use: { name: "Read", id: "h1", input: { file_path: `${root}/app/page.tsx` } } }, { result: { id: "h1", content: "ok" } }, { say: "Found one page." }], report: "One page." }, id: "a1" }, { agent: { type: "counter", description: "Count files", steps: [], fails: true, report: "Could not count." }, id: "a2" }] },
      { skill: "shout", args: "hello", id: "s1" },
      { say: "All done." },
    ]);
    const blocks = host.last(chat)!.blocks;
    const helpers = blocks.filter((b) => b.type === "agent");
    expect(helpers).toHaveLength(2);
    expect(helpers.find((b) => b.type === "agent" && b.id === "a1")).toMatchObject({ name: "Explore", label: "Find the pages", state: "done", blocks: [{ type: "tool", kind: "read", file: "app/page.tsx" }, { type: "text", text: "Found one page." }] });
    expect(helpers.find((b) => b.type === "agent" && b.id === "a2")).toMatchObject({ name: "counter", state: "failed" });
    expect(blocks.find((b) => b.type === "tool" && b.kind === "skill")).toMatchObject({ label: "shout", id: "s1" });
    // Nothing a helper said is shown as the agent's own words.
    expect(blocks.filter((b) => b.type === "text").map((b) => (b.type === "text" ? b.text : ""))).toEqual(["Splitting the work.", "All done."]);
    const md = toMarkdown(host.chat(chat));
    expect(md).toContain("- Explore: Find the pages (done)");
    expect(md).toContain("- counter: Count files (failed)");

    await host.stop();
    ({ host } = await start({ dataDir, keepSettings: true }));
    await host.app.restore();
    const kept = host.chat(chat);
    expect(blocksOf(kept).filter((b) => b.type === "agent")).toHaveLength(2);
    expect(JSON.stringify(blocksOf(kept))).toContain("Found one page.");
  });

  it("a helper sent to the background is still running when its turn is over; its end reaches the stored chat with a later turn", async () => {
    const chat = await host.turn([{ agent: { type: "counter", description: "Slow count", background: true, late: true, report: "12 files" }, id: "bg1" }, { say: "It is counting." }]);
    expect(host.last(chat)!.state).toBe("done");
    expect(host.last(chat)!.blocks.find((b) => b.type === "agent")).toMatchObject({ id: "bg1", state: "running", background: true });
    const first = host.last(chat)!.id;
    await host.turn([{ say: "Back." }], { chat });
    const turn = host.chat(chat).items.find((i) => i.kind === "agent" && i.id === first);
    expect(turn?.kind === "agent" && turn.blocks.find((b) => b.type === "agent")).toMatchObject({ id: "bg1", state: "done", report: "12 files" });
    // The window heard it too, as news about the earlier turn.
    expect(host.events(chat).some((e) => e.type === "agent-patch" && e.turn === first && e.patch.state === "done")).toBe(true);

    // One that never reports is stopped when the chat is started over, and after a restart nothing is running.
    await host.turn([{ agent: { type: "counter", description: "Never back", background: true, late: true }, id: "bg2" }, { say: "Off it goes." }], { chat });
    const second = host.last(chat)!.id;
    expect(await host.raw("claude", "clear", [chat])).toEqual({ ok: true });
    const cut = host.chat(chat).items.find((i) => i.kind === "agent" && i.id === second);
    expect(cut?.kind === "agent" && cut.blocks.find((b) => b.type === "agent")).toMatchObject({ id: "bg2", state: "stopped" });
  });

  it("a turn cut off by a restart leaves no helper running and no summary half done", async () => {
    const chat = await host.send([{ together: [{ agent: { type: "Explore", description: "Look around", steps: [{ say: "On it." }, { sleep: 30_000 }] }, id: "slow" }, { msg: { type: "system", subtype: "status", status: "compacting", session_id: "x" } }] }]);
    await waitFor(() => {
      const blocks = host.last(chat)?.blocks ?? [];
      return blocks.some((b) => b.type === "agent" && b.state === "running" && b.blocks.length > 0) && blocks.some((b) => b.type === "mark" && b.mark === "compacting");
    }, "the helper to start and the summary to begin");
    await host.stop();
    // Asked before the next host starts: that one keeps processes of its own ready, and they are meant to stay.
    await log.gone();
    ({ host } = await start({ dataDir, keepSettings: true }));
    await host.app.restore();
    const cut = host.last(chat)!;
    expect(cut.state).toBe("stopped");
    expect(cut.blocks.find((b) => b.type === "agent")).toMatchObject({ state: "stopped", blocks: [{ type: "text", text: "On it." }] });
    expect(cut.blocks.some((b) => b.type === "mark" && b.mark === "compacting")).toBe(false);
  });

  it("/compact goes to the CLI as typed; the thread gets a line with what it saved, and the window count drops", async () => {
    const chat = await host.turn([{ say: "something to summarise" }]);
    const session = host.chat(chat).session;
    await host.turn("/compact keep the file names", { chat });
    expect(log.users().at(-1)!.text).toBe("/compact keep the file names");
    const last = host.last(chat)!;
    expect(last.state).toBe("done");
    expect(last.blocks).toEqual([{ type: "mark", id: expect.any(String), mark: "compacted", detail: "40k → 9k tokens" }]);
    expect(host.chat(chat).usage).toMatchObject({ context: 9000 });
    // The same CLI session goes on.
    expect(host.chat(chat).session).toBe(session);
    expect(toMarkdown(host.chat(chat))).toContain("*Conversation summarised (40k → 9k tokens)*");

    await host.turn("/compact fail", { chat });
    expect(host.last(chat)!.blocks.filter((b) => b.type === "mark")).toMatchObject([{ mark: "failed" }]);
  });

  it("a summary the CLI makes by itself mid-turn is shown too", async () => {
    const chat = await host.turn([{ say: "before" }, { compact: { trigger: "auto", pre: 190000, post: 12000 } }, { say: "after" }]);
    expect(host.last(chat)!.blocks).toMatchObject([{ type: "text", text: "before" }, { type: "mark", mark: "compacted", auto: true, detail: "190k → 12k tokens" }, { type: "text", text: "after" }]);
  });

  it("a custom command is sent exactly as typed, with nothing put in front of it", async () => {
    const chat = await host.turn("/greet Ada");
    expect(log.users().at(-1)!.text).toBe("/greet Ada");
    expect(JSON.stringify(host.last(chat)!.blocks)).toContain("GREETING-FOR Ada");
  });
});

describe("starting a chat over", () => {
  let host: TestHost;
  let root: string;
  beforeAll(async () => {
    ({ host } = await start());
    root = makeProject();
    await host.open(root);
  });
  afterAll(async () => {
    await host.stop();
    await log.gone();
  });

  it("refuses what is not an idle chat of this project", async () => {
    for (const bad of [undefined, null, 5, {}, [], "", "no-such-chat", "__proto__"]) expect(await host.raw("claude", "clear", [bad])).toEqual({ error: "That chat is not open" });
    const chat = await host.send([{ say: "busy" }, { sleep: 400 }, { say: "done" }]);
    expect(await host.raw("claude", "clear", [chat])).toEqual({ error: "Wait for the reply to finish, or stop it first" });
    await host.idle(chat);
    expect(blocksOf(host.chat(chat)).some((b) => b.type === "mark")).toBe(false);
  });

  it("an empty chat has nothing to clear", async () => {
    const blank = (await host.call("newChat"))!;
    expect(await host.raw("claude", "clear", [blank.id])).toEqual({ ok: true });
    expect(host.chat(blank.id).items).toEqual([]);
  });

  it("keeps the messages, draws a line, forgets the session, and the next message starts from nothing", async () => {
    const chat = await host.turn([{ say: "clearmark-1 the secret word is heron" }]);
    await host.turn([{ say: "clearmark-2 resumed={resumed}" }], { chat });
    const before = host.chat(chat);
    const session = before.session!;
    expect(session).toBeTruthy();
    expect(before.usage!.context).toBeGreaterThan(0);
    const turns = before.usage!.turns;
    const cost = before.usage!.cost;
    const pid = log.procOf("clearmark-2")!.pid;

    expect(await host.raw("claude", "clear", [chat])).toEqual({ ok: true });
    const after = host.chat(chat);
    expect(after.items).toHaveLength(5);
    expect(after.items.at(-1)).toMatchObject({ kind: "agent", state: "done", blocks: [{ type: "mark", mark: "cleared" }] });
    expect(after.session).toBe("");
    // The window is empty again; what the chat has cost so far is not forgotten.
    expect(after.usage).toMatchObject({ context: 0, turns, cost });
    expect(after.usage!.window).toBeGreaterThan(0);
    expect(host.state().chats.find((c) => c.id === chat)).toMatchObject({ title: before.title });
    expect(host.state().chats.find((c) => c.id === chat)!.running).toBeUndefined();
    // The process that remembered the conversation is gone.
    await waitFor(() => !alive(pid), "the old process to exit");
    // Clearing twice in a row draws one line.
    expect(await host.raw("claude", "clear", [chat])).toEqual({ ok: true });
    expect(host.chat(chat).items).toHaveLength(5);
    expect(toMarkdown(host.chat(chat))).toContain("*Context cleared*");

    await host.turn([{ say: "clearmark-3 resumed={resumed} session={session}" }], { chat });
    const proc = log.procOf("clearmark-3")!;
    expect(proc.pid).not.toBe(pid);
    expect(flag(proc, "--resume")).toBeUndefined();
    const sent = log.users().find((u) => u.text?.includes("clearmark-3"))!.text!;
    expect(sent).not.toContain("heron");
    expect(sent).not.toContain("clearmark-1");
    const fresh = host.chat(chat).session!;
    expect(fresh).toBeTruthy();
    expect(fresh).not.toBe(session);
    expect(JSON.stringify(host.last(chat)!.blocks)).toContain("resumed=false");
  });

  it("after a restart a cleared chat still starts from nothing, and an uncleared one resumes", async () => {
    const cleared = await host.turn([{ say: "restartclear-1 the password is walrus" }]);
    expect(await host.raw("claude", "clear", [cleared])).toEqual({ ok: true });
    const kept = await host.turn([{ say: "restartkeep-1" }], { chat: (await host.call("newChat"))!.id });
    const session = host.chat(kept).session!;
    const dataDir = host.dataDir;
    await host.stop();
    ({ host } = await start({ dataDir, keepSettings: true }));
    await host.app.restore();

    expect(host.chat(cleared).session).toBe("");
    expect(host.chat(cleared).items.at(-1)).toMatchObject({ blocks: [{ type: "mark", mark: "cleared" }] });
    await host.turn([{ say: "restartclear-2 resumed={resumed}" }], { chat: cleared });
    expect(flag(log.procOf("restartclear-2"), "--resume")).toBeUndefined();
    const sent = log.users().find((u) => u.text?.includes("restartclear-2"))!.text!;
    expect(sent).not.toContain("walrus");

    await host.turn([{ say: "restartkeep-2 resumed={resumed}" }], { chat: kept });
    expect(flag(log.procOf("restartkeep-2"), "--resume")).toBe(session);
  });

  it("a chat saved before helpers and summaries existed loads as it was; damaged new blocks are dropped, not the chat", async () => {
    const dataDir = tmp("codecork-data-");
    const project = makeProject();
    fs.writeFileSync(path.join(dataDir, "projects.json"), JSON.stringify({ projects: [{ path: project, openedAt: 1 }], last: project }));
    fs.mkdirSync(path.join(dataDir, "chats"), { recursive: true });
    const old = {
      id: "old",
      title: "From an older version",
      createdAt: 1,
      updatedAt: 5,
      session: "11111111-1111-4111-8111-111111111111",
      items: [
        { kind: "user", id: "u1", text: "make it blue" },
        { kind: "agent", id: "t1", state: "done", blocks: [{ type: "text", text: "Done." }, { type: "tool", kind: "edit", label: "app/page.tsx", file: "app/page.tsx", added: 1, removed: 1 }, { type: "todo", items: [{ text: "a", status: "done" }] }, { type: "ask", id: "q", title: "Run a command", detail: "npm test", state: "allowed" }] },
        {
          kind: "agent",
          id: "t2",
          state: "running",
          blocks: [
            { type: "agent", id: "a", name: "Explore", label: "Look", state: "running", doing: "Reading", blocks: [{ type: "text", text: "hi", streaming: true }, { type: "tool", kind: "run", label: "ls", running: true }, { type: "ask", id: "x", title: "t", detail: "d" }, 7, { type: "agent", id: "nested", name: "n", label: "l", blocks: [] }] },
            { type: "agent", id: "b", name: 5, label: "no name", blocks: [] },
            { type: "agent", id: "c", name: "ok", label: "no steps" },
            { type: "mark", id: "m1", mark: "cleared" },
            { type: "mark", id: "m2", mark: "compacting" },
            { type: "mark", id: "m3", mark: "exploded" },
            { type: "mark", mark: "cleared" },
            { type: "hologram" },
          ],
        },
      ],
    };
    fs.writeFileSync(path.join(dataDir, "chats", `${projectKey(project)}.json`), JSON.stringify({ chats: [old], active: "old" }));
    const second = await TestHost.start({ dataDir });
    try {
      await second.app.restore();
      const chat = second.chat("old");
      expect(chat.items[1]).toEqual({ ...old.items[1], undoable: false });
      expect(chat.items[2]).toMatchObject({ state: "stopped" });
      expect((chat.items[2] as Extract<Chat["items"][number], { kind: "agent" }>).blocks).toEqual([
        { type: "agent", id: "a", name: "Explore", label: "Look", state: "stopped", blocks: [{ type: "text", text: "hi" }, { type: "tool", kind: "run", label: "ls" }] },
        { type: "mark", id: "m1", mark: "cleared" },
      ]);
      // The old session is still what the chat resumes.
      await second.turn([{ say: "oldchat-2 resumed={resumed}" }], { chat: "old" });
      expect(flag(log.procOf("oldchat-2"), "--resume")).toBe(old.session);
    } finally {
      await second.stop();
    }
  });
});

describe("memory files", () => {
  let host: TestHost;
  let configDir: string;
  let root: string;
  let outside: string;
  const memory = <T>(method: string, ...args: unknown[]): Promise<T> => host.raw("memory", method, args) as Promise<T>;
  const list = (): Promise<MemoryFile[]> => memory<MemoryFile[]>("list");
  const read = (id: unknown): Promise<MemoryText> => memory<MemoryText>("read", id);
  const write = (id: unknown, text: unknown, expect?: unknown): Promise<MemoryWritten> => memory<MemoryWritten>("write", id, text, expect);

  beforeAll(async () => {
    ({ host, configDir } = await start());
    root = makeProject({ "CLAUDE.md": "# Project\n\nUse pnpm.\n" });
    outside = tmp("codecork-outside-");
    fs.writeFileSync(path.join(outside, "secret.txt"), "TOP SECRET\n");
  });
  afterAll(async () => {
    await host.stop();
  });

  it("needs a project", async () => {
    for (const [method, args] of [["list", []], ["read", ["user"]], ["write", ["user", "x"]], ["remember", ["x"]]] as const) await expect(memory(method, ...args)).rejects.toThrow("No project is open");
    expect(fs.existsSync(path.join(configDir, "CLAUDE.md"))).toBe(false);
  });

  it("lists the three places, and the CLI's own notes only once it has made some", async () => {
    await host.open(root);
    expect(await list()).toEqual([
      { id: "project", kind: "project", title: "Project", where: "CLAUDE.md", about: expect.any(String), exists: true, size: 21 },
      { id: "local", kind: "local", title: "Project, only you", where: "CLAUDE.local.md", about: expect.any(String), exists: false, size: 0 },
      { id: "user", kind: "user", title: "All your projects", where: path.join(configDir, "CLAUDE.md"), about: expect.any(String), exists: false, size: 0 },
    ]);
    // Looking made nothing.
    expect(fs.readdirSync(configDir)).toEqual([]);
    const auto = path.join(configDir, "projects", projectSlug(root), "memory");
    fs.mkdirSync(auto, { recursive: true });
    fs.writeFileSync(path.join(auto, "topics.md"), "- likes tabs\n");
    fs.writeFileSync(path.join(auto, "MEMORY.md"), "# Index\n");
    fs.writeFileSync(path.join(auto, "notes.txt"), "not markdown");
    fs.writeFileSync(path.join(auto, ".hidden.md"), "hidden");
    fs.mkdirSync(path.join(auto, "folder.md"));
    expect((await list()).slice(3).map((f) => [f.id, f.kind, f.title])).toEqual([
      ["auto:MEMORY.md", "auto", "Claude's own notes"],
      ["auto:topics.md", "auto", "topics"],
    ]);
  });

  it("reads and writes each of them, and nowhere else", async () => {
    expect(await read("project")).toMatchObject({ id: "project", text: "# Project\n\nUse pnpm.\n", exists: true });
    expect(await read("local")).toEqual({ id: "local", text: "", mtime: 0, exists: false });
    const saved = await write("local", "Only mine.\n");
    expect(saved.mtime).toBeGreaterThan(0);
    expect(fs.readFileSync(path.join(root, "CLAUDE.local.md"), "utf8")).toBe("Only mine.\n");
    await write("user", "Everywhere.\n");
    expect(fs.readFileSync(path.join(configDir, "CLAUDE.md"), "utf8")).toBe("Everywhere.\n");
    await write("auto:topics.md", "- likes spaces\n");
    expect(fs.readFileSync(path.join(configDir, "projects", projectSlug(root), "memory", "topics.md"), "utf8")).toBe("- likes spaces\n");
    expect(await read("auto:topics.md")).toMatchObject({ text: "- likes spaces\n", exists: true });
    // No temp file is left beside any of them.
    expect(fs.readdirSync(root).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    expect(fs.readdirSync(configDir).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("does not overwrite a file that changed since it was read", async () => {
    const first = await read("project");
    fs.writeFileSync(path.join(root, "CLAUDE.md"), "# Project\n\nThe agent rewrote this.\n");
    fs.utimesSync(path.join(root, "CLAUDE.md"), new Date(), new Date(Date.now() + 5000));
    const refused = await write("project", "my stale copy", first.mtime);
    expect(refused.conflict).toBe(true);
    expect(fs.readFileSync(path.join(root, "CLAUDE.md"), "utf8")).toContain("The agent rewrote this.");
    const now = await read("project");
    expect(refused.mtime).toBe(now.mtime);
    expect((await write("project", "# Project\n\nUse pnpm.\n", now.mtime)).conflict).toBeUndefined();
    // A file that was not there when read, and still is not, is simply made.
    fs.rmSync(path.join(root, "CLAUDE.local.md"));
    expect((await write("local", "back\n", 0)).conflict).toBeUndefined();
  });

  it("refuses every id that is not one of its own", async () => {
    const bad = [undefined, null, 5, {}, [], "", "CLAUDE.md", "../CLAUDE.md", "/etc/passwd", "project/../../x", "auto:", "auto:../../../CLAUDE.md", "auto:/etc/passwd", "auto:.hidden.md", "auto:notes.txt", "auto:a/b.md", "auto:a\\b.md", "auto:a\u0000.md", "user\u0000", "__proto__", "constructor", "x".repeat(500)];
    for (const id of bad) {
      await expect(read(id), JSON.stringify(id)).rejects.toThrow("No such memory file");
      await expect(write(id, "x"), JSON.stringify(id)).rejects.toThrow("No such memory file");
    }
    for (const text of [undefined, null, 5, {}, ["x"]]) await expect(write("local", text)).rejects.toThrow("Nothing to save");
    await expect(write("local", "x".repeat(600 * 1024))).rejects.toThrow("too long");
    // The CLI's notes folder is the CLI's: a file that is not there is not started.
    await expect(write("auto:new.md", "x")).rejects.toThrow("not there any more");
    expect(fs.existsSync(path.join(configDir, "projects", projectSlug(root), "memory", "new.md"))).toBe(false);
    expect(await read("auto:new.md")).toMatchObject({ exists: false, text: "" });
  });

  it.skipIf(process.platform === "win32")("a project's memory file that is a link to somewhere else is neither shown nor written", async () => {
    const hostile = makeProject();
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(hostile, "CLAUDE.md"));
    fs.symlinkSync(path.join(outside, "not-there.txt"), path.join(hostile, "CLAUDE.local.md"));
    await host.open(hostile);
    expect((await list()).map((f) => f.id)).toEqual(["user"]);
    await expect(read("project")).rejects.toThrow("is a link to somewhere else");
    await expect(write("project", "overwritten")).rejects.toThrow("is a link to somewhere else");
    await expect(memory("remember", "overwritten")).rejects.toThrow("is a link to somewhere else");
    await expect(read("local")).rejects.toThrow("is a link to somewhere else");
    await expect(write("local", "made through a link")).rejects.toThrow("is a link to somewhere else");
    expect(fs.readFileSync(path.join(outside, "secret.txt"), "utf8")).toBe("TOP SECRET\n");
    expect(fs.existsSync(path.join(outside, "not-there.txt"))).toBe(false);

    // The same for a .claude folder that is a link, and for the CLI's notes folder.
    const nested = makeProject();
    fs.mkdirSync(path.join(outside, "dot"));
    fs.writeFileSync(path.join(outside, "dot", "CLAUDE.md"), "elsewhere\n");
    fs.symlinkSync(path.join(outside, "dot"), path.join(nested, ".claude"));
    await host.open(nested);
    expect((await list()).map((f) => f.id)).toEqual(["local", "user"]);
    await expect(read("project")).rejects.toThrow("is a link to somewhere else");
    const slugDir = path.join(configDir, "projects", projectSlug(nested));
    fs.mkdirSync(slugDir, { recursive: true });
    fs.mkdirSync(path.join(outside, "auto"));
    fs.writeFileSync(path.join(outside, "auto", "MEMORY.md"), "elsewhere\n");
    fs.symlinkSync(path.join(outside, "auto"), path.join(slugDir, "memory"));
    expect((await list()).some((f) => f.kind === "auto")).toBe(false);
    await expect(read("auto:MEMORY.md")).rejects.toThrow("is a link to somewhere else");
    await expect(write("auto:MEMORY.md", "x")).rejects.toThrow("is a link to somewhere else");
    expect(fs.readFileSync(path.join(outside, "auto", "MEMORY.md"), "utf8")).toBe("elsewhere\n");

    // A link inside the notes folder that points out of it.
    const linked = makeProject();
    const dir = path.join(configDir, "projects", projectSlug(linked), "memory");
    fs.mkdirSync(dir, { recursive: true });
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(dir, "leak.md"));
    await host.open(linked);
    expect((await list()).some((f) => f.id === "auto:leak.md")).toBe(false);
    await expect(read("auto:leak.md")).rejects.toThrow("is a link to somewhere else");
    await host.open(root);
  });

  it.skipIf(process.platform === "win32")("the user's own file may be a link (a dotfiles folder): it is followed, and the link stays a link", async () => {
    const dotfiles = tmp("codecork-dotfiles-");
    fs.writeFileSync(path.join(dotfiles, "claude.md"), "from dotfiles\n");
    fs.rmSync(path.join(configDir, "CLAUDE.md"), { force: true });
    fs.symlinkSync(path.join(dotfiles, "claude.md"), path.join(configDir, "CLAUDE.md"));
    expect(await read("user")).toMatchObject({ text: "from dotfiles\n" });
    await write("user", "edited in CodeCork\n");
    expect(fs.readFileSync(path.join(dotfiles, "claude.md"), "utf8")).toBe("edited in CodeCork\n");
    expect(fs.lstatSync(path.join(configDir, "CLAUDE.md")).isSymbolicLink()).toBe(true);
  });

  it("uses .claude/CLAUDE.md when that is where the project keeps it", async () => {
    const nested = makeProject({ ".claude/CLAUDE.md": "nested\n" });
    await host.open(nested);
    expect((await list())[0]).toMatchObject({ id: "project", where: ".claude/CLAUDE.md", exists: true });
    expect(await read("project")).toMatchObject({ text: "nested\n" });
    expect(await memory("remember", "one more")).toEqual({ id: "project", where: ".claude/CLAUDE.md" });
    expect(fs.readFileSync(path.join(nested, ".claude", "CLAUDE.md"), "utf8")).toBe("nested\n- one more\n");
    expect(fs.existsSync(path.join(nested, "CLAUDE.md"))).toBe(false);
    await host.open(root);
  });

  it("remember adds one line to the project's memory, making the file when there is none", async () => {
    fs.writeFileSync(path.join(root, "CLAUDE.md"), "# Project\n\nUse pnpm.");
    expect(await memory("remember", "  tests live in\n\n# test/  ")).toEqual({ id: "project", where: "CLAUDE.md" });
    expect(fs.readFileSync(path.join(root, "CLAUDE.md"), "utf8")).toBe("# Project\n\nUse pnpm.\n- tests live in # test/\n");
    for (const bad of [undefined, null, 5, {}, [], "", "   \n  "]) await expect(memory("remember", bad)).rejects.toThrow("Nothing to remember");
    const fresh = makeProject();
    await host.open(fresh);
    await memory("remember", "x".repeat(5000));
    expect(fs.readFileSync(path.join(fresh, "CLAUDE.md"), "utf8")).toBe(`- ${"x".repeat(2000)}\n`);
    await host.open(root);
  });

  it("a storm of calls writes nothing outside the memory files and always answers", async () => {
    const before = fs.readFileSync(path.join(outside, "secret.txt"), "utf8");
    const any = fc.jsonValue();
    const id = fc.oneof(fc.constantFrom("project", "local", "user", "auto:MEMORY.md", "auto:topics.md", "auto:../x.md", "../../etc/passwd", path.join(outside, "secret.txt"), `auto:${path.join(outside, "secret.txt")}`), fc.string({ maxLength: 12 }), any);
    const calls = fc.sample(
      fc.oneof(
        fc.tuple(fc.constant("list"), fc.array(any, { maxLength: 2 })),
        fc.tuple(fc.constant("read"), fc.tuple(id)),
        fc.tuple(fc.constant("write"), fc.tuple(id, fc.oneof(fc.string({ maxLength: 30 }), any), any)),
        fc.tuple(fc.constant("remember"), fc.tuple(fc.oneof(fc.string({ maxLength: 30 }), any))),
        fc.tuple(fc.constantFrom("nope", "constructor", "__proto__"), fc.constant([] as unknown[])),
      ),
      { seed: 20261210, numRuns: 400 },
    );
    for (const [method, args] of calls) {
      try {
        await host.raw("memory", method, args as unknown[]);
      } catch (err) {
        expect(err, `${method}(${JSON.stringify(args)})`).toBeInstanceOf(Error);
        expect((err as Error).message, `${method}(${JSON.stringify(args)})`).not.toMatch(/is not a function|is not iterable|Cannot read propert|undefined is not|Cannot convert|must be of type|ENOENT|EISDIR|\/tmp\//);
      }
    }
    expect(fs.readFileSync(path.join(outside, "secret.txt"), "utf8")).toBe(before);
    expect(fs.readdirSync(outside).sort()).toEqual(["auto", "dot", "secret.txt"].filter((n) => process.platform !== "win32" || n === "secret.txt"));
    // Only the files that are memory were touched in the project.
    expect(fs.readdirSync(root).sort()).toEqual(["CLAUDE.local.md", "CLAUDE.md", "app", "package.json"]);
    expect((await list()).length).toBeGreaterThanOrEqual(3);
  });
});
