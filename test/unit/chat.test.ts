/**
 * The chat: the thread reducer on its own, then whole turns against the fake
 * Claude CLI, journalled the way the shell receives them.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyEvent, newChat, titleFrom, transcript, type AgentItem, type Chat, type ChatEvent } from "../../src/core/chat";
import { FsEditor } from "../../src/core/fsEditor";
import { isEmptyDir, scaffold, slug, uniqueDir } from "../../src/core/scaffold";
import { TaskManager, type Journal } from "../../src/core/tasks";

const FAKE = path.resolve(__dirname, process.platform === "win32" ? "../fixtures/fake-claude.cmd" : "../fixtures/fake-claude");

/** Removes a folder, waiting while a process that was just stopped still holds it (Windows). */
async function remove(dir: string): Promise<void> {
  for (let tries = 0; ; tries++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      if (tries >= 100 || !["EBUSY", "EPERM", "ENOTEMPTY"].includes((err as NodeJS.ErrnoException).code ?? "")) throw err;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}
const PAGE = `export default function Home() {
  return (
    <main className="p-6">
      <h1 className="text-4xl font-bold">Edit what you see</h1>
      <p className="mt-4">One</p>
      <p className="mt-4">Two</p>
    </main>
  );
}
`;

describe("thread reducer", () => {
  const play = (events: ChatEvent[]): Chat => {
    const chat = newChat("c");
    for (const e of events) applyEvent(chat, e);
    return chat;
  };

  it("builds a turn from streamed text, tools and an end", () => {
    const chat = play([
      { type: "user", chat: "c", item: { kind: "user", id: "u1", text: "build it" } },
      { type: "start", chat: "c", turn: "t1" },
      { type: "delta", chat: "c", turn: "t1", text: "Work" },
      { type: "delta", chat: "c", turn: "t1", text: "ing" },
      { type: "text", chat: "c", turn: "t1", text: "Working." },
      { type: "tool", chat: "c", turn: "t1", block: { type: "tool", kind: "edit", label: "app/page.tsx", file: "app/page.tsx", added: 2 } },
      { type: "delta", chat: "c", turn: "t1", text: "Done" },
      { type: "end", chat: "c", turn: "t1", state: "done", ms: 1200, undoable: true },
    ]);
    const agent = chat.items[1] as AgentItem;
    expect(chat.items.map((i) => i.kind)).toEqual(["user", "agent"]);
    // The finished block replaces what was streamed; a block cut off by the end is kept, no longer streaming.
    expect(agent.blocks).toEqual([
      { type: "text", text: "Working." },
      { type: "tool", kind: "edit", label: "app/page.tsx", file: "app/page.tsx", added: 2 },
      { type: "text", text: "Done" },
    ]);
    expect(agent).toMatchObject({ state: "done", ms: 1200, undoable: true });
  });

  it("marks a turn undone and no longer undoable", () => {
    const chat = play([
      { type: "start", chat: "c", turn: "t1" },
      { type: "end", chat: "c", turn: "t1", state: "done", ms: 5, undoable: true },
      { type: "undone", chat: "c", turn: "t1" },
    ]);
    expect(chat.items[0]).toMatchObject({ undone: true, undoable: false });
  });

  it("ignores events for turns it does not have", () => {
    const chat = play([{ type: "delta", chat: "c", turn: "nope", text: "x" }]);
    expect(chat.items).toEqual([]);
  });

  it("titles a chat from its first message and keeps a transcript within its cap", () => {
    expect(titleFrom("  Add a pricing section\nwith three plans  ")).toBe("Add a pricing section with three plans");
    expect(titleFrom("x".repeat(200)).length).toBeLessThanOrEqual(60);
    const chat = play([
      { type: "user", chat: "c", item: { kind: "user", id: "u1", text: "first ask" } },
      { type: "start", chat: "c", turn: "t1" },
      { type: "text", chat: "c", turn: "t1", text: "first answer" },
      { type: "tool", chat: "c", turn: "t1", block: { type: "tool", kind: "create", label: "app/a.tsx", file: "app/a.tsx" } },
      { type: "end", chat: "c", turn: "t1", state: "done", ms: 1, undoable: false },
    ]);
    const text = transcript(chat);
    expect(text).toContain("first ask");
    expect(text).toContain("first answer");
    expect(text).toContain("app/a.tsx");
    expect(transcript(chat, 20).length).toBeLessThanOrEqual(21);
  });
});

describe("scaffold", () => {
  let dir: string;
  beforeEach(() => (dir = fs.mkdtempSync(path.join(os.tmpdir(), "codecork-scaffold-"))));
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));

  it("names folders from the idea", () => {
    expect(slug("A habit tracker, with streaks!")).toBe("habit-tracker-with-streaks");
    expect(slug("   ")).toBe("new-app");
    expect(slug("x".repeat(200)).length).toBeLessThanOrEqual(40);
    fs.mkdirSync(path.join(dir, "app"));
    expect(uniqueDir(dir, "app")).toBe(path.join(dir, "app-2"));
    expect(uniqueDir(dir, "other")).toBe(path.join(dir, "other"));
  });

  it("writes a Next.js app that CodeCork recognises", () => {
    const target = path.join(dir, "new");
    expect(isEmptyDir(target)).toBe(false);
    fs.mkdirSync(target);
    expect(isEmptyDir(target)).toBe(true);
    scaffold(target, "Habit tracker");
    const pkg = JSON.parse(fs.readFileSync(path.join(target, "package.json"), "utf8"));
    expect(pkg.dependencies.next).toBeTruthy();
    expect(pkg.scripts.dev).toContain("next dev");
    for (const file of ["app/page.tsx", "app/layout.tsx", "app/globals.css", "tsconfig.json", ".gitignore"]) expect(fs.existsSync(path.join(target, file))).toBe(true);
    expect(fs.readFileSync(path.join(target, "app/layout.tsx"), "utf8")).toContain("Habit tracker");
    expect(isEmptyDir(target)).toBe(false);
  });
});

describe("chat turns", () => {
  let root: string;
  let editor: FsEditor;
  let tasks: TaskManager;
  let journal: Journal[];
  let logs: string[];
  const read = (file: string): string => fs.readFileSync(path.join(root, file), "utf8");
  const of = (turn: string): Journal[] => journal.filter((e) => e.turn === turn);

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "codecork-chat-"));
    fs.mkdirSync(path.join(root, "app"));
    fs.writeFileSync(path.join(root, "app/page.tsx"), PAGE);
    fs.writeFileSync(path.join(root, "package.json"), "{}\n");
    journal = [];
    logs = [];
    editor = new FsEditor(root);
    tasks = new TaskManager({
      editor,
      send: () => undefined,
      log: (l) => logs.push(l),
      journal: (e) => journal.push(e),
      settings: () => ({ claudeCommand: FAKE, quickModel: "haiku", fullModel: "sonnet", chatModel: "sonnet", quickCrop: false, modifier: "alt", subscriptionOnly: true }),
      scratch: path.join(root, ".scratch"),
    });
    await tasks.start();
  });

  afterEach(async () => {
    tasks.dispose();
    await remove(root);
  });

  it("streams text, edits through the tools and journals every step", async () => {
    await tasks.sendChat({ chat: "c1", turn: "t1", text: "FAKE:chat-build" });
    expect(read("app/page.tsx")).toContain("Uno");
    expect(read("app/page.tsx")).toContain("Dos");
    expect(read("components/card.tsx")).toContain("Card");

    const events = of("t1");
    expect(events[0]).toMatchObject({ type: "start", chat: "c1", mode: "chat" });
    expect(events.filter((e) => e.type === "delta").map((e) => (e as { text: string }).text)).toEqual(["Building ", "it."]);
    expect(events.filter((e) => e.type === "text").map((e) => (e as { text: string }).text)).toEqual(["Building it.", "Built. context=false turn=1"]);
    const tools = events.flatMap((e) => (e.type === "tool" ? [e.block] : []));
    expect(tools.map((b) => `${b.kind} ${b.label}`)).toEqual(["read app/page.tsx", "create components/card.tsx", "edit app/page.tsx", "edit app/page.tsx", "open app/page.tsx"]);
    expect(tools[1]).toMatchObject({ added: 1 });
    expect(tools[2]).toMatchObject({ added: 1, removed: 1 });
    expect(events[events.length - 1]).toMatchObject({ type: "end", state: "done", undoable: true });
    // The agent pulled the file up for the user.
    expect(editor.events).toContain("present app/page.tsx:5");
  });

  it("keeps one process per chat across turns and passes context through", async () => {
    await tasks.sendChat({ chat: "c1", turn: "t1", text: "FAKE:chat-plain" });
    await tasks.sendChat({ chat: "c1", turn: "t2", text: "FAKE:chat-plain", context: "Earlier: something" });
    await tasks.sendChat({ chat: "c2", turn: "t3", text: "FAKE:chat-plain" });
    const said = (turn: string): string => (of(turn).find((e) => e.type === "text") as { text: string }).text;
    expect(said("t1")).toBe("Hello. turn=1");
    expect(said("t2")).toBe("Hello. turn=2");
    expect(said("t3")).toBe("Hello. turn=1");
    expect(of("t2")[of("t2").length - 1]).toMatchObject({ type: "end", state: "done", undoable: false });
  });

  it("undoes one turn's edits and created files", async () => {
    await tasks.sendChat({ chat: "c1", turn: "t1", text: "FAKE:chat-build" });
    expect(await tasks.undo("t1")).toBe(true);
    expect(read("app/page.tsx")).toBe(PAGE);
    expect(fs.existsSync(path.join(root, "components/card.tsx"))).toBe(false);
    expect(journal.some((e) => e.type === "undone" && e.turn === "t1")).toBe(true);
    expect(await tasks.undo("t1")).toBe(false);
  });

  it("stops a running turn and starts clean on the next message", async () => {
    const running = tasks.sendChat({ chat: "c1", turn: "t1", text: "FAKE:chat-hang" });
    await expect.poll(() => journal.some((e) => e.type === "text" && e.turn === "t1")).toBe(true);
    expect(tasks.chatBusy("c1")).toBe(true);
    await expect(tasks.sendChat({ chat: "c1", turn: "tx", text: "FAKE:chat-plain" })).rejects.toThrow(/still working/);
    tasks.stopChat("c1");
    await running;
    expect(of("t1")[of("t1").length - 1]).toMatchObject({ type: "end", state: "stopped" });
    expect(tasks.chatBusy("c1")).toBe(false);
    await tasks.sendChat({ chat: "c1", turn: "t2", text: "FAKE:chat-plain" });
    expect(of("t2")[of("t2").length - 1]).toMatchObject({ type: "end", state: "done" });
  });
});
