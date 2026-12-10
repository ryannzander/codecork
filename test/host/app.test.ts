/**
 * The app as the window drives it: every call goes through `app.call`, the
 * engine is the fake CLI, and each test group has its own data folder.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Chat, ChatEvent } from "../../src/core/chat";
import { toMarkdown } from "../../src/host/app";
import type { AppState } from "../../src/shell/protocol";
import { alive, FAKE, FakeLog, HOME, makeProject, PAGE, remove, sleep, tmp, waitFor } from "../fixtures/harness";
import { TestHost } from "../fixtures/host";

const log = new FakeLog();
const flag = FakeLog.flag;
const json = (file: string): unknown => JSON.parse(fs.readFileSync(file, "utf8"));
const DEV_PKG = JSON.stringify({ scripts: { dev: "next dev" }, dependencies: { next: "15" } });
const PIXEL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const EDIT = { tool: "edit", args: { path: "app/page.tsx", old_text: "One", new_text: "Uno" } };

describe("on the home screen", () => {
  let host: TestHost;
  const opened: string[] = [];
  const revealed: string[] = [];
  beforeAll(async () => {
    host = await TestHost.start({ platform: { pickFolder: async () => "/picked/folder", openExternal: (url) => void opened.push(url), reveal: (file) => void revealed.push(file) } });
  });
  afterAll(() => host.stop());

  it("state says who we are and that nothing is open, and survives a trip through JSON", () => {
    const state = host.state();
    expect(state).toMatchObject({
      version: "0.0.0-test",
      platform: process.platform === "darwin" ? "mac" : process.platform === "win32" ? "win" : "linux",
      desktop: false,
      project: null,
      projects: [],
      chats: [],
      preview: { origin: "", state: "off", stamped: null },
      modifier: process.platform === "darwin" ? "⌥" : "Alt",
      queues: {},
      rules: [],
    });
    expect(state.active).toBeUndefined();
    expect(state.problem).toBeUndefined();
    expect(state.settings).toMatchObject({ claudePath: FAKE, permission: "ask", theme: "dark" });
    expect(state.models.length).toBeGreaterThan(0);
    expect(JSON.parse(JSON.stringify(state))).toEqual(JSON.parse(JSON.stringify(host.state())));
    expect(host.app.boot()).toEqual({ state: host.state(), ui: {} });
  });

  it("calls that need a project do nothing, quietly", async () => {
    expect(await host.call("newChat")).toBeNull();
    expect(await host.call("chat", "x")).toBeNull();
    expect(await host.call("forkChat", "x")).toBeNull();
    expect(await host.call("exportChat", "x")).toBe("");
    expect(await host.call("undo", "x")).toBe(false);
    expect(await host.call("logs")).toBe("");
    for (const [method, args] of [["stop", ["c"]], ["answer", ["c", "a", true, true]], ["configure", ["c", { model: "opus" }]], ["activate", ["c"]], ["deleteChat", ["c"]], ["renameChat", ["c", "t"]], ["unqueue", ["c", "q"]], ["restartPreview", []], ["setDevServer", ["http://localhost:1"]], ["removeRule", ["npm"]], ["reveal", ["a.txt"]], ["restartClaude", []], ["closeProject", []]] as [string, unknown[]][]) {
      expect(await host.raw("app", method, args), method).toBeUndefined();
    }
    await expect(host.call("openIn", "vscode")).rejects.toThrow("No project is open");
    expect(revealed).toEqual([]);
    expect(host.state().project).toBeNull();
  });

  it("refuses calls that are not part of the service", async () => {
    for (const method of ["nope", "", "constructor", "toString", "__proto__", "hasOwnProperty", "dispose", "store"]) {
      await expect(host.raw("app", method), method).rejects.toThrow(`Unknown call app.${method}`);
    }
    await expect(host.raw("nope", "state")).rejects.toThrow("Unknown call nope.state");
    await expect(host.raw("__proto__", "state")).rejects.toThrow("Unknown call __proto__.state");
  });

  it("asks the system for a folder when there is one to ask", async () => {
    expect(await host.call("pickFolder")).toBe("/picked/folder");
    const plain = await TestHost.start();
    expect(await plain.call("pickFolder")).toBeNull();
    await plain.stop();
  });

  it("opens links through the system, and only links", async () => {
    await host.call("openExternal", "https://example.com/docs?q=1");
    await host.call("openExternal", "HTTP://EXAMPLE.COM");
    // Nothing to resolve a path against, and nothing that is not a web address.
    for (const target of ["/about", "javascript:alert(1)", "file:///etc/passwd", "", 5, null, { url: "https://x" }]) await host.raw("app", "openExternal", [target]);
    expect(opened).toEqual(["https://example.com/docs?q=1", "HTTP://EXAMPLE.COM"]);
  });

  it("browses folders for the open dialog", async () => {
    const dir = tmp();
    for (const name of ["zeta", "Alpha", "beta", ".hidden", "node_modules"]) fs.mkdirSync(path.join(dir, name));
    fs.writeFileSync(path.join(dir, "file.txt"), "");
    fs.writeFileSync(path.join(dir, "beta", "next.config.mjs"), "");
    expect(await host.call("browse", dir)).toEqual({ path: dir, parent: path.dirname(dir), dirs: ["Alpha", "beta", "zeta"], next: false });
    expect(await host.call("browse", path.join(dir, "beta"))).toMatchObject({ dirs: [], next: true });
    expect(await host.call("browse", `${dir}/zeta/../beta/`)).toMatchObject({ path: path.join(dir, "beta") });
    // Home by default, and for anything that is not a path.
    expect(await host.call("browse")).toMatchObject({ path: HOME, parent: path.dirname(HOME) });
    for (const odd of ["", null, 5, {}, []]) expect(await host.raw("app", "browse", [odd])).toMatchObject({ path: HOME });
    fs.mkdirSync(path.join(HOME, "work"), { recursive: true });
    expect(await host.call("browse", "~")).toMatchObject({ path: HOME });
    expect(await host.call("browse", "~/work")).toMatchObject({ path: path.join(HOME, "work"), parent: HOME });
    expect(await host.call("browse", "/")).toMatchObject({ path: path.parse(process.cwd()).root, parent: null });
    expect(await host.call("browse", path.join(dir, "missing"))).toEqual({ path: path.join(dir, "missing"), parent: dir, dirs: [], next: false });
    expect(await host.call("browse", path.join(dir, "file.txt"))).toMatchObject({ dirs: [] });
  });

  it("keeps window layout by key, within limits, and across a restart", async () => {
    await host.call("saveUi", "layout", { split: 0.4, panes: ["chat", "preview"] });
    await host.call("saveUi", "n", 0);
    await host.call("saveUi", "flag", false);
    await host.call("saveUi", "gone", "soon");
    await host.call("saveUi", "gone", null);
    await host.call("saveUi", "never", undefined);
    // Too long a key, too large a value, not a key at all: ignored.
    await host.call("saveUi", "k".repeat(201), 1);
    await host.call("saveUi", "huge", "x".repeat(200_001));
    for (const key of [5, null, {}, ["a"]]) await host.raw("app", "saveUi", [key, 1]);
    await host.call("saveUi", "__proto__", { polluted: true });
    await host.call("saveUi", "constructor", { fine: true });
    const expected = { layout: { split: 0.4, panes: ["chat", "preview"] }, n: 0, flag: false, constructor: { fine: true } };
    expect(host.app.boot().ui).toEqual(expected);
    expect((host.app.boot().ui as { polluted?: boolean }).polluted).toBeUndefined();
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
    await host.call("saveUi", "k".repeat(200), "edge");
    await host.call("saveUi", "k".repeat(200), null);

    const dataDir = host.dataDir;
    await host.stop();
    expect(json(path.join(dataDir, "ui.json"))).toEqual(expected);
    host = await TestHost.start({ dataDir });
    expect(host.app.boot().ui).toEqual(expected);
  });
});

describe("opening projects", () => {
  let host: TestHost;
  const hooks: unknown[][] = [];
  beforeAll(async () => {
    host = await TestHost.start();
    for (const name of ["project", "session-closed", "turn-end", "dispose"]) host.app.hooks.on(name, (...args: unknown[]) => void hooks.push([name, ...args]));
  });
  afterAll(() => host.stop());
  afterEach(async () => {
    await host.call("closeProject");
    for (const p of [...host.app.store.recents()]) host.app.store.forget(p.path);
    hooks.length = 0;
  });

  it("says what is wrong with a folder it cannot open", async () => {
    for (const bad of ["", "   ", 5, null, undefined, {}, ["/tmp"], true]) expect(await host.raw("app", "openProject", [bad]), String(bad)).toEqual({ error: "No folder given" });
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "file.txt"), "");
    expect(await host.call("openProject", path.join(dir, "file.txt"))).toEqual({ error: "That is a file, not a folder" });
    expect(await host.call("openProject", path.join(dir, "missing"))).toEqual({ error: "That folder no longer exists" });
    expect(host.state().project).toBeNull();
    expect(host.state().projects).toEqual([]);
    expect(hooks).toEqual([]);
  });

  it("opens a folder: state, recents, the proxy, spare CLI processes, and a hook for services", async () => {
    const root = makeProject();
    log.clear();
    expect(await host.call("openProject", root)).toEqual({ ok: true });
    const state = host.state();
    expect(state.project).toEqual({ name: path.basename(root), path: root, next: false });
    expect(state.projects).toEqual([{ name: path.basename(root), path: root, current: true }]);
    expect(state.preview).toMatchObject({ state: "off", stamped: null });
    expect(state.preview.origin).toMatch(/^http:\/\/(127\.0\.0\.1|localhost):\d+$/);
    expect(state.preview.detail).toContain("no dev script");
    expect(state.chats).toEqual([]);
    expect(hooks).toEqual([["project", root]]);
    expect(host.app.root()).toBe(root);
    // Processes are warmed up in the project folder so the first message does not wait for one.
    await waitFor(() => log.starts().length >= 4, "the spare processes");
    expect(new Set(log.starts().map((s) => s.cwd))).toEqual(new Set([root]));
    // Opening what is already open changes nothing.
    expect(await host.call("openProject", `${root}/`)).toEqual({ ok: true });
    expect(hooks).toEqual([["project", root]]);
    expect(host.state().projects).toHaveLength(1);
  });

  it("understands ~ and works in the Next.js app inside a monorepo", async () => {
    const home = path.join(HOME, "my-site");
    fs.mkdirSync(home, { recursive: true });
    expect(await host.call("openProject", "~/my-site")).toEqual({ ok: true });
    expect(host.state().project).toMatchObject({ path: home, name: "my-site", next: false });

    const mono = makeProject({ "apps/web/next.config.mjs": "export default {}", "apps/web/package.json": "{}" });
    expect(await host.call("openProject", mono)).toEqual({ ok: true });
    expect(host.state().project).toEqual({ name: "web", path: path.join(mono, "apps", "web"), next: true });
    expect(host.state().projects.map((p) => p.path)).toEqual([path.join(mono, "apps", "web"), home]);
    host.app.store.forget(home);
  });

  it("closes a background project that has nothing running when another is opened", async () => {
    const a = makeProject();
    const b = makeProject();
    log.clear();
    await host.open(a);
    await waitFor(() => log.starts().length >= 4, "the first project's processes");
    const first = log.pids();
    await host.open(b);
    expect(hooks).toEqual([["project", a], ["project", b], ["session-closed", a]]);
    await waitFor(() => first.every((p) => !alive(p)), "the first project's processes to exit");
    expect(host.state().projects.map((p) => [p.path, p.current])).toEqual([[b, true], [a, false]]);
    expect(host.state().projects.every((p) => p.running === undefined)).toBe(true);
  });

  it("lets a background project finish its turn, keeps what it said, and then closes it", async () => {
    const a = makeProject();
    const b = makeProject();
    await host.open(a);
    const chat = await host.send([{ say: "started" }, { sleep: 250 }, { say: "finished in the background" }]);
    await waitFor(() => host.last(chat)?.blocks.length, "the first words");
    host.messages.length = 0;
    await host.open(b);
    expect(host.state().projects.find((p) => p.path === a)).toMatchObject({ running: true, current: false });
    expect(hooks.filter((h) => h[0] === "session-closed")).toEqual([]);
    await waitFor(() => hooks.some((h) => h[0] === "session-closed" && h[1] === a), "the background project to close");
    expect(hooks).toContainEqual(["turn-end", a, chat]);
    // The window is showing the other project: it is not sent this chat's events.
    expect(host.events(chat)).toEqual([]);
    expect(host.state().projects.find((p) => p.path === a)?.running).toBeUndefined();
    await host.open(a);
    const item = host.last(chat)!;
    expect(item.state).toBe("done");
    expect(item.blocks.map((b) => (b.type === "text" ? b.text : ""))).toEqual(["started", "finished in the background"]);
  });

  it("closeProject goes home and stays there on the next launch; forgetProject drops it from the list", async () => {
    const a = makeProject();
    const b = makeProject();
    await host.open(a);
    await host.open(b);
    expect(host.app.store.last).toBe(b);
    await host.call("closeProject");
    expect(host.state().project).toBeNull();
    expect(host.app.store.last).toBeUndefined();
    expect(hooks.at(-2)).toEqual(["project", null]);
    expect(hooks.at(-1)).toEqual(["session-closed", b]);
    await host.app.restore();
    expect(host.state().project).toBeNull();

    await host.open(a);
    for (const odd of [5, null, {}, undefined]) await host.raw("app", "forgetProject", [odd]);
    expect(host.state().projects).toHaveLength(2);
    await host.call("forgetProject", b);
    expect(host.state().projects.map((p) => p.path)).toEqual([a]);
    expect(host.state().project?.path).toBe(a);
    // Forgetting the open project closes it too.
    await host.call("forgetProject", `${a}/`);
    expect(host.state().project).toBeNull();
    expect(host.state().projects).toEqual([]);
    expect(fs.existsSync(a)).toBe(true);
  });

  it("forgets a project whose folder has gone, and leaves it out of the list meanwhile", async () => {
    const gone = makeProject();
    await host.open(gone);
    await host.call("closeProject");
    await remove(gone);
    expect(host.state().projects).toEqual([]);
    expect(host.app.store.recents().map((p) => p.path)).toEqual([gone]);
    expect(await host.call("openProject", gone)).toEqual({ error: "That folder no longer exists" });
    expect(host.app.store.recents()).toEqual([]);
  });

  it("goes back home when a project cannot be started", async () => {
    const root = makeProject();
    await host.open(root);
    await host.call("closeProject");
    hooks.length = 0;
    // An address the proxy cannot be built around, as an older version might have stored it.
    host.app.store.patch(root, { devServerUrl: "http://a b" });
    const res = await host.call("openProject", root);
    expect(res).toMatchObject({ error: expect.stringMatching(/^Could not open the project: /) });
    expect(host.state().project).toBeNull();
    expect(hooks).toEqual([["project", root], ["project", null]]);
    host.app.store.patch(root, { devServerUrl: undefined });
    expect(await host.call("openProject", root)).toEqual({ ok: true });
  });
});

describe("sending messages", () => {
  let host: TestHost;
  let root: string;
  beforeAll(async () => {
    host = await TestHost.start();
    root = makeProject();
    await host.open(root);
  });
  afterAll(() => host.stop());

  it("has nothing to send without words or pictures", async () => {
    for (const req of [{ text: "", images: [] }, { text: "  \n\t ", images: [] }, { text: 5 }, { images: ["not-an-image"] }, {}, null, undefined, "text", 7, []]) {
      expect(await host.raw("app", "send", [req]), JSON.stringify(req)).toEqual({ error: "Nothing to send" });
    }
    expect(host.state().chats).toEqual([]);
  });

  it("runs a turn: the thread fills in, the window hears each step, and it is all on disk afterwards", async () => {
    const ended: unknown[][] = [];
    const onEnd = (...args: unknown[]): void => void ended.push(args);
    host.app.hooks.on("turn-end", onEnd);
    host.messages.length = 0;
    const chat = await host.send([{ delta: "Hel" }, { delta: "lo" }, { say: "Hello there" }, { cost: 0.5 }], {});
    expect(host.state().active).toBe(chat);
    const item = await host.idle(chat);
    host.app.hooks.off("turn-end", onEnd);

    const stored = host.chat(chat);
    expect(stored.title).toMatch(/^FAKE:script/);
    expect(stored.items).toHaveLength(2);
    expect(stored.items[0]).toMatchObject({ kind: "user", text: expect.stringContaining("FAKE:script") });
    expect(item).toMatchObject({ kind: "agent", state: "done", blocks: [{ type: "text", text: "Hello there" }] });
    expect(stored.session).toMatch(/^[0-9a-f-]{36}$/);
    expect(stored.usage).toMatchObject({ cost: 0.5, turns: 1 });

    const kinds = host.events(chat).map((e) => e.type);
    expect(kinds.slice(0, 3)).toEqual(["user", "title", "start"]);
    expect(kinds).toContain("delta");
    expect(kinds.indexOf("text")).toBeGreaterThan(kinds.indexOf("delta"));
    expect(kinds.filter((k) => k === "end")).toHaveLength(1);
    expect(kinds.indexOf("end")).toBeGreaterThan(kinds.indexOf("text"));
    expect(ended).toEqual([[root, chat]]);
    expect(host.state().chats).toEqual([{ id: chat, title: stored.title, updatedAt: stored.updatedAt }]);
    // The window was told the list changed, more than once, and each state it got was whole.
    const states = host.messages.flatMap((m) => (m.type === "state" ? [m.state] : []));
    expect(states.length).toBeGreaterThanOrEqual(2);
    expect(states.at(-1)!.chats[0]).toMatchObject({ id: chat });
    expect(states.some((s) => s.chats[0]?.running)).toBe(true);

    host.app.store.flush();
    const file = fs.readdirSync(path.join(host.dataDir, "chats"))[0]!;
    const disk = json(path.join(host.dataDir, "chats", file)) as { chats: Chat[]; active: string };
    expect(disk.active).toBe(chat);
    expect(disk.chats.find((c) => c.id === chat)).toEqual(JSON.parse(JSON.stringify(stored)));
  });

  it("adds each turn's cost and count to the chat's running total", async () => {
    const chat = (await host.call("newChat"))!.id;
    await host.turn([{ say: "one" }, { cost: 0.25 }], { chat });
    await host.turn([{ say: "two" }, { cost: 0.75 }], { chat });
    expect(host.chat(chat).usage).toMatchObject({ turns: 2 });
    expect(host.chat(chat).usage!.cost).toBeCloseTo(1, 5);
    expect(host.chat(chat).items).toHaveLength(4);
    // Both turns went to the one process the chat owns.
    expect(new Set(log.users().filter((u) => u.text?.includes('"one"') || u.text?.includes('"two"')).map((u) => u.pid)).size).toBe(1);
  });

  it("sends to the chat it is told to, or the active one, and to a new one for an unknown id", async () => {
    const a = (await host.call("newChat"))!.id;
    await host.turn([{ say: "in a" }], { chat: a });
    const b = (await host.call("newChat"))!.id;
    expect(b).not.toBe(a);
    expect(await host.turn([{ say: "in b" }])).toBe(b);
    expect(await host.turn([{ say: "more in a" }], { chat: a })).toBe(a);
    expect(host.state().active).toBe(b);
    expect(await host.turn([{ say: "unknown id" }], { chat: "no-such-chat" })).toBe(b);
    for (const odd of [5, null, {}, ["x"]]) expect(await host.turn([{ say: "odd id" }], { chat: odd })).toBe(b);
    expect(host.chat(a).items).toHaveLength(4);
  });

  it("keeps pictures that are pictures, at most eight, and passes them to the CLI", async () => {
    const images = [PIXEL, "data:text/html;base64,AAAA", "https://example.com/x.png", 5, null, `data:image/png;base64,${"A".repeat(8_000_001)}`, ...Array.from({ length: 12 }, () => PIXEL)];
    const chat = await host.turn([{ say: "saw them imgmark" }], { images });
    expect(host.chat(chat).items.at(-2)).toMatchObject({ kind: "user", images: 8 });
    expect(log.users().find((u) => u.text?.includes("imgmark"))?.images).toBe(8);
    // A picture alone is a message.
    const res = (await host.raw("app", "send", [{ text: "", images: [PIXEL] }])) as { chat: string };
    await host.idle(res.chat);
    expect(host.chat(res.chat).items.at(-2)).toMatchObject({ kind: "user", text: "", images: 1 });
  });

  it("cuts a message that is far too long", async () => {
    const chat = (await host.call("newChat"))!.id;
    await host.turn(`FAKE:script [{"say":"long one"}] ${"x".repeat(150_000)}`, { chat });
    const first = host.chat(chat).items[0]!;
    expect(first.kind === "user" && first.text.length).toBe(100_000);
    expect(host.chat(chat).title.length).toBeLessThanOrEqual(80);
  });

  it("tells the agent which files the user pointed at, leaving out what is not a project file", async () => {
    const chat = await host.turn([{ say: "{input}" }], { files: ["app/page.tsx", "../outside.txt", "/etc/passwd", 5, null, "package.json"] });
    const said = host.last(chat)!.blocks.map((b) => (b.type === "text" ? b.text : "")).join("");
    expect(said).toContain("The user pointed at these files: app/page.tsx, package.json");
    expect(said).not.toContain("outside.txt");
    expect(said).not.toContain("passwd");
    // A list that is not a list is the same as none.
    for (const files of ["app/page.tsx", 5, { 0: "app/page.tsx" }, null]) {
      const c = await host.turn([{ say: "{input}" }], { files });
      expect(host.last(c)!.state).toBe("done");
      expect(JSON.stringify(host.last(c)!.blocks)).not.toContain("The user pointed at");
    }
  });

  it("starts in plan mode when asked to plan first, whatever the chat is set to", async () => {
    const chat = (await host.call("newChat"))!.id;
    await host.call("configure", chat, { permission: "full" });
    const page = path.join(root, "app/page.tsx");
    fs.writeFileSync(page, PAGE);
    await host.turn([EDIT, { say: "{log}" }], { chat, plan: true });
    expect(JSON.stringify(host.last(chat)!.blocks)).toContain("Plan only");
    expect(fs.readFileSync(page, "utf8")).toBe(PAGE);
    // Only a real yes counts.
    const other = (await host.call("newChat"))!.id;
    await host.turn([EDIT, { say: "{log}" }], { chat: other, plan: "yes" });
    expect(JSON.stringify(host.last(other)!.blocks)).not.toContain("Plan only");
    expect(fs.readFileSync(page, "utf8")).toContain("Uno");
    expect(await host.call("undo", host.last(other)!.id)).toBe(true);
  });

  it("shows a failed turn with what went wrong", async () => {
    const chat = (await host.call("newChat"))!.id;
    await host.turn([{ say: "about to fall over" }, { stderr: "Segmentation fault" }, { exit: 3 }], { chat });
    const item = host.last(chat)!;
    expect(item.state).toBe("failed");
    expect(item.detail).toContain("Segmentation fault");
    expect(host.state().problem).toBeUndefined();
    // The chat is usable again straight away.
    await host.turn([{ say: "back" }], { chat });
    expect(host.last(chat)).toMatchObject({ state: "done", blocks: [{ type: "text", text: "back" }] });
  });
});

describe("the queue behind a running turn", () => {
  let host: TestHost;
  beforeAll(async () => {
    host = await TestHost.start();
    await host.open(makeProject());
  });
  afterAll(() => host.stop());

  it("holds messages sent while the agent is busy and hands them over one at a time, in order", async () => {
    const chat = await host.send([{ say: "first" }, { sleep: 200 }]);
    expect(await host.send([{ say: "second" }], { chat })).toBe(chat);
    expect(await host.send([{ say: "third" }], { chat, images: [PIXEL], files: ["app/page.tsx"] })).toBe(chat);
    const queued = host.state().queues[chat]!;
    expect(queued).toHaveLength(2);
    expect(queued[0]).toEqual({ id: expect.any(String), text: expect.stringContaining("second"), images: 0 });
    expect(queued[1]).toMatchObject({ images: 1 });
    // Nothing of the queued messages is in the thread yet.
    expect(host.chat(chat).items).toHaveLength(2);
    await host.idle(chat);
    expect(host.state().queues).toEqual({});
    const texts = host.chat(chat).items.flatMap((i) => (i.kind === "agent" ? i.blocks.flatMap((b) => (b.type === "text" ? [b.text] : [])) : []));
    expect(texts).toEqual(["first", "second", "third"]);
    expect(host.chat(chat).items.map((i) => i.kind)).toEqual(["user", "agent", "user", "agent", "user", "agent"]);
    expect(host.chat(chat).items[4]).toMatchObject({ images: 1 });
  });

  it("takes back a queued message, and only that one", async () => {
    const chat = (await host.call("newChat"))!.id;
    await host.send([{ say: "busy" }, { sleep: 200 }], { chat });
    await host.send([{ say: "dropped" }], { chat });
    await host.send([{ say: "kept" }], { chat });
    const [first] = host.state().queues[chat]!;
    await host.call("unqueue", chat, first!.id);
    await host.call("unqueue", chat, "no-such-id");
    await host.call("unqueue", "no-such-chat", first!.id);
    for (const odd of [null, 5, {}]) await host.raw("app", "unqueue", [odd, odd]);
    expect(host.state().queues[chat]).toHaveLength(1);
    await host.idle(chat);
    const said = JSON.stringify(host.chat(chat).items);
    expect(said).toContain("kept");
    expect(said).not.toContain("dropped");
  });

  it("stop ends the turn and throws away what was waiting behind it", async () => {
    const chat = (await host.call("newChat"))!.id;
    await host.send([{ say: "working" }, { hang: true }], { chat });
    await waitFor(() => host.last(chat)?.blocks.length, "the first words");
    await host.send([{ say: "never sent" }], { chat });
    await host.send([{ say: "never sent either" }], { chat });
    expect(host.state().chats.find((c) => c.id === chat)).toMatchObject({ running: true });
    await host.call("stop", chat);
    expect(host.state().queues).toEqual({});
    const item = await host.idle(chat);
    expect(item.state).toBe("stopped");
    await sleep(60);
    expect(host.chat(chat).items).toHaveLength(2);
    expect(host.state().chats.find((c) => c.id === chat)?.running).toBeUndefined();
    // Stopping what is not running is nothing.
    await host.call("stop", chat);
    for (const odd of ["no-such-chat", null, 5, {}]) await host.raw("app", "stop", [odd]);
    await host.turn([{ say: "after the stop" }], { chat });
    expect(host.last(chat)).toMatchObject({ state: "done" });
  });

  it("holds at most twenty", async () => {
    const chat = (await host.call("newChat"))!.id;
    await host.send([{ say: "busy" }, { hang: true }], { chat });
    for (let i = 0; i < 20; i++) expect(await host.send(`queued ${i}`, { chat })).toBe(chat);
    expect(await host.raw("app", "send", [{ text: "one too many", images: [], chat }])).toEqual({ error: "Too many messages are waiting" });
    expect(host.state().queues[chat]).toHaveLength(20);
    await host.call("stop", chat);
    await host.idle(chat);
  });

  it("a queued message with nonsense in it is sent like any other when its turn comes", async () => {
    const errors: unknown[] = [];
    const onError = (err: unknown): void => void errors.push(err);
    process.on("uncaughtException", onError);
    try {
      const chat = (await host.call("newChat"))!.id;
      await host.send([{ say: "busy" }, { sleep: 120 }], { chat });
      for (const files of ["app/page.tsx", 5, { length: 2 }, true]) await host.send([{ say: "queued with odd files" }], { chat, files, plan: "maybe" });
      await host.idle(chat);
      await sleep(30);
      expect(host.chat(chat).items.filter((i) => i.kind === "agent" && i.state === "done")).toHaveLength(5);
      expect(errors).toEqual([]);
    } finally {
      process.off("uncaughtException", onError);
    }
  });

  it("deleting a chat mid-turn ends the turn, drops its queue and removes it", async () => {
    const keep = await host.turn([{ say: "the one that stays" }], { chat: (await host.call("newChat"))!.id });
    const chat = (await host.call("newChat"))!.id;
    await host.send([{ say: "doomed deletemark" }, { hang: true }], { chat });
    await waitFor(() => host.last(chat)?.blocks.length, "the first words");
    await host.send("queued behind", { chat });
    const pid = log.users().find((u) => u.text?.includes("deletemark"))!.pid;
    await host.call("deleteChat", chat);
    expect(await host.call("chat", chat)).toBeNull();
    expect(host.state().chats.map((c) => c.id)).not.toContain(chat);
    expect(host.state().queues).toEqual({});
    expect(host.state().active).toBe(keep);
    await waitFor(() => !alive(pid), "the chat's process to exit");
    for (const odd of ["no-such-chat", null, 5, {}]) await host.raw("app", "deleteChat", [odd]);
    expect(host.state().chats.map((c) => c.id)).toContain(keep);
  });
});

describe("permission questions", () => {
  let host: TestHost;
  let root: string;
  beforeAll(async () => {
    host = await TestHost.start();
    root = makeProject();
    await host.open(root);
  });
  afterAll(() => host.stop());

  const run = (command: string, id: string): unknown => ({ bash: command, id });
  /** Each test in a chat of its own, so one left waiting cannot hold up the next. */
  const inNewChat = async (steps: unknown[]): Promise<string> => host.send(steps, { chat: (await host.call("newChat"))!.id });
  const verdicts = (chat: string): string[] =>
    host
      .last(chat)!
      .blocks.flatMap((b) => (b.type === "text" ? b.text.split("\n") : []))
      .filter((l) => /^Bash:/.test(l));

  it("shows the question, marks the chat as waiting, and carries the answer back", async () => {
    const chat = await inNewChat([run("npm test", "q1"), { say: "{log}" }]);
    const ask = await host.ask(chat);
    expect(ask).toEqual({ type: "ask", id: "q1", title: "Run this command?", detail: "npm test", state: "pending", rule: "npm test" });
    expect(host.state().chats.find((c) => c.id === chat)).toMatchObject({ running: true, waiting: true });
    // Answers that are not for this question change nothing.
    await host.call("answer", "no-such-chat", ask.id, true);
    await host.call("answer", chat, "no-such-ask", true);
    for (const odd of [null, 5, {}]) await host.raw("app", "answer", [odd, odd, odd, odd]);
    expect((await host.ask(chat)).state).toBe("pending");
    await host.call("answer", chat, ask.id, true);
    await host.idle(chat);
    expect((await host.ask(chat)).state).toBe("allowed");
    expect(verdicts(chat)).toEqual(["Bash:allow"]);
    expect(host.state().chats.find((c) => c.id === chat)?.waiting).toBeUndefined();
    expect(host.state().rules).toEqual([]);
  });

  it("a no reaches the agent as a no", async () => {
    const chat = await inNewChat([run("npm run deploy", "q1"), { say: "{log}" }]);
    const ask = await host.ask(chat);
    await host.call("answer", chat, ask.id, false, true);
    await host.idle(chat);
    expect((await host.ask(chat)).state).toBe("denied");
    expect(verdicts(chat)[0]).toMatch(/^Bash:deny/);
    // "Always" with a no is still a no, and no rule.
    expect(host.state().rules).toEqual([]);
  });

  it("always-allow becomes a rule for the project: asked once, then never again, until the rule is removed", async () => {
    const chat = await inNewChat([run("npm install left-pad", "q1"), run("npm install right-pad", "q2"), { say: "{log}" }]);
    const ask = await host.ask(chat);
    expect(ask.rule).toBe("npm install");
    await host.call("answer", chat, ask.id, true, true);
    await host.idle(chat);
    // The second install in the same turn went through on the new rule.
    expect(verdicts(chat)).toEqual(["Bash:allow", "Bash:allow"]);
    expect(host.chat(chat).items.flatMap((i) => (i.kind === "agent" ? i.blocks.filter((b) => b.type === "ask") : []))).toHaveLength(1);
    expect(host.state().rules).toEqual(["npm install"]);
    expect(host.app.store.project(root)?.rules).toEqual(["npm install"]);

    // A new chat in the same project starts with the rule.
    const next = await host.turn([run("npm install third", "q3"), { say: "{log}" }], { chat: (await host.call("newChat"))!.id });
    expect(verdicts(next)).toEqual(["Bash:allow"]);
    // The rule does not stretch to a risky command that happens to start the same way.
    const risky = await host.send([run("npm install x; rm -rf ~", "q4"), { say: "{log}" }], { chat: (await host.call("newChat"))!.id });
    const again = await host.ask(risky);
    expect(again.rule).toBeUndefined();
    await host.call("answer", risky, again.id, false);
    await host.idle(risky);

    await host.call("removeRule", "npm install");
    await host.call("removeRule", "never-was-a-rule");
    for (const odd of [null, 5, {}]) await host.raw("app", "removeRule", [odd]);
    expect(host.state().rules).toEqual([]);
    const asked = await host.send([run("npm install fourth", "q5"), { say: "{log}" }], { chat: (await host.call("newChat"))!.id });
    const fresh = await host.ask(asked);
    expect(fresh.state).toBe("pending");
    await host.call("answer", asked, fresh.id, true);
    await host.idle(asked);
  });

  it("does not make a rule from a question that was already answered", async () => {
    const chat = await inNewChat([run("yarn build:docs", "q1"), { sleep: 150 }, { say: "{log}" }]);
    const ask = await host.ask(chat);
    await host.call("answer", chat, ask.id, false);
    await waitFor(async () => (await host.ask(chat)).state === "denied", "the no to land");
    // A second click, on a button that should have gone: "always allow".
    await host.call("answer", chat, ask.id, true, true);
    await host.idle(chat);
    expect(host.state().rules).toEqual([]);
    expect((await host.ask(chat)).state).toBe("denied");
  });

  it("keeps the same rule only once, and at most two hundred of them", async () => {
    host.app.store.patch(root, { rules: Array.from({ length: 200 }, (_, i) => `tool${i} run`) });
    const chat = await inNewChat([run("pnpm test", "q1"), { say: "{log}" }]);
    const ask = await host.ask(chat);
    await host.call("answer", chat, ask.id, true, true);
    await host.idle(chat);
    const rules = host.state().rules;
    expect(rules).toHaveLength(200);
    expect(rules.at(-1)).toBe("pnpm test");
    expect(rules[0]).toBe("tool1 run");
    host.app.store.patch(root, { rules: [] });
  });
});

describe("chats", () => {
  let host: TestHost;
  let root: string;
  beforeAll(async () => {
    host = await TestHost.start();
    root = makeProject();
    await host.open(root);
  });
  afterAll(() => host.stop());

  it("newChat gives one blank chat and makes it the active one", async () => {
    const a = (await host.call("newChat"))!;
    expect(a).toMatchObject({ title: expect.any(String), items: [] });
    expect((await host.call("newChat"))!.id).toBe(a.id);
    expect(host.state().active).toBe(a.id);
    // The blank one is listed while it is the active one, so the window has something to show.
    expect(host.state().chats.map((c) => c.id)).toEqual([a.id]);
    expect(await host.call("chat", a.id)).toEqual(a);
    for (const odd of ["no-such-chat", null, 5, {}, undefined]) expect(await host.raw("app", "chat", [odd])).toBeNull();
  });

  it("activate switches chats and ignores what is not one", async () => {
    const a = await host.turn([{ say: "a" }]);
    const b = (await host.call("newChat"))!.id;
    await host.turn([{ say: "b" }], { chat: b });
    await host.call("activate", a);
    expect(host.state().active).toBe(a);
    for (const odd of ["no-such-chat", null, 5, {}]) await host.raw("app", "activate", [odd]);
    expect(host.state().active).toBe(a);
    // An empty chat that is no longer the active one drops out of the list.
    const blank = (await host.call("newChat"))!.id;
    await host.call("activate", b);
    expect(host.state().chats.map((c) => c.id)).not.toContain(blank);
    expect(host.state().chats.map((c) => c.id).sort()).toEqual([a, b].sort());
  });

  it("renames with a tidy title, or not at all", async () => {
    const chat = await host.turn([{ say: "x" }], { chat: (await host.call("newChat"))!.id });
    host.messages.length = 0;
    await host.call("renameChat", chat, "  My \n\t  new   title  ");
    expect(host.chat(chat).title).toBe("My new title");
    expect(host.events(chat)).toEqual([{ type: "title", chat, title: "My new title" }]);
    await host.call("renameChat", chat, "x".repeat(300));
    expect(host.chat(chat).title).toBe("x".repeat(80));
    for (const odd of ["", "   ", null, 5, {}, ["t"]]) await host.raw("app", "renameChat", [chat, odd]);
    expect(host.chat(chat).title).toBe("x".repeat(80));
    await host.call("renameChat", "no-such-chat", "t");
    expect(host.state().chats.find((c) => c.id === chat)?.title).toBe("x".repeat(80));
  });

  it("configure sets the chat's model, effort and permission, dropping what it does not know", async () => {
    const chat = (await host.call("newChat"))!.id;
    await host.turn([{ say: "cfgmark-1" }], { chat });
    host.messages.length = 0;
    await host.call("configure", chat, { model: "  opus ", effort: "high", permission: "auto" });
    expect(host.chat(chat)).toMatchObject({ model: "opus", effort: "high", permission: "auto" });
    expect(host.events(chat)).toEqual([{ type: "config", chat, model: "opus", effort: "high", permission: "auto" }]);
    for (const patch of [null, 5, "opus", [], {}, { model: "" }, { model: 7 }, { model: "m".repeat(81) }, { effort: "extreme" }, { permission: "root" }, { permission: null }, { nonsense: true }]) {
      await host.raw("app", "configure", [chat, patch]);
    }
    await host.call("configure", "no-such-chat", { model: "haiku" });
    expect(host.chat(chat)).toMatchObject({ model: "opus", effort: "high", permission: "auto" });
    // One good key among bad ones still counts.
    await host.raw("app", "configure", [chat, { permission: "full", effort: "silly", model: 5 }]);
    expect(host.chat(chat)).toMatchObject({ model: "opus", effort: "high", permission: "full" });

    await host.turn([{ say: "cfgmark-2 resumed={resumed}" }], { chat });
    const proc = log.procOf("cfgmark-2");
    expect(flag(proc, "--model")).toBe("opus");
    expect(flag(proc, "--effort")).toBe("high");
    // The conversation carried over into the new process.
    expect(flag(proc, "--resume")).toBe(flag(log.procOf("cfgmark-1"), "--session-id") ?? host.chat(chat).session);
    expect(JSON.stringify(host.last(chat)!.blocks)).toContain("resumed=true");
  });

  it("configure moves an effort the new model does not have to the nearest it does", async () => {
    const chat = (await host.call("newChat"))!.id;
    const models = host.state().models;
    const picky = models.find((m) => m.efforts.length > 0 && m.efforts.length < 5);
    const none = models.find((m) => m.efforts.length === 0);
    const full = models.find((m) => m.efforts.includes("max")) ?? models[0]!;
    await host.call("configure", chat, { model: full.id, effort: full.efforts.at(-1) });
    if (picky) {
      await host.call("configure", chat, { model: picky.id });
      expect(picky.efforts).toContain(host.chat(chat).effort);
    }
    if (none) {
      await host.call("configure", chat, { model: none.id, effort: "high" });
      expect(host.chat(chat).model).toBe(none.id);
    }
    expect(models.length).toBeGreaterThan(0);
  });

  it("forks a chat into a copy that stands on its own", async () => {
    const chat = (await host.call("newChat"))!.id;
    await host.turn([EDIT, { say: "first answer" }], { chat });
    await host.turn([{ say: "second answer" }], { chat });
    await host.call("renameChat", chat, "Original");
    await host.call("configure", chat, { model: "opus", permission: "auto" });
    const source = host.chat(chat);
    expect(source.items).toHaveLength(4);
    expect(source.items[1]).toMatchObject({ undoable: true });

    const copy = (await host.call("forkChat", chat))!;
    expect(copy.id).not.toBe(chat);
    expect(copy).toMatchObject({ title: "Original (copy)", model: "opus", permission: "auto" });
    expect(copy.session).toBeUndefined();
    expect(copy.usage).toBeUndefined();
    expect(copy.items).toHaveLength(4);
    expect(copy.items.every((i) => i.kind !== "agent" || i.undoable === false)).toBe(true);
    expect(host.state().active).toBe(copy.id);
    // A copy, not a view: changing one leaves the other alone.
    await host.turn([{ say: "only in the copy forkmark" }], { chat: copy.id });
    expect(host.chat(copy.id).items).toHaveLength(6);
    expect(host.chat(chat).items).toHaveLength(4);
    expect(host.chat(chat).items[1]).toMatchObject({ undoable: true });
    // Its process has not seen the conversation, so it is started fresh and told the story so far.
    const proc = log.procOf("forkmark");
    expect(flag(proc, "--resume")).toBeUndefined();
    expect(log.users().find((u) => u.text?.includes("forkmark"))?.text).toContain("first answer");

    const upto = (await host.call("forkChat", chat, source.items[1]!.id))!;
    expect(upto.items.map((i) => i.id)).toEqual(source.items.slice(0, 2).map((i) => i.id));
    expect((await host.call("forkChat", chat, "no-such-item"))!.items).toHaveLength(4);
    expect((await host.call("forkChat", copy.id))!.title).toBe("Original (copy)");
    await host.call("renameChat", chat, "t".repeat(80));
    expect((await host.call("forkChat", chat))!.title).toHaveLength(80);
    for (const odd of ["no-such-chat", null, 5, {}]) expect(await host.raw("app", "forkChat", [odd, odd])).toBeNull();
  });

  it("a fork of a chat that is mid-turn shows that turn as stopped", async () => {
    const chat = (await host.call("newChat"))!.id;
    await host.send([{ say: "half way" }, { hang: true }], { chat });
    await waitFor(() => host.last(chat)?.blocks.length, "the first words");
    const copy = (await host.call("forkChat", chat))!;
    expect(copy.items.at(-1)).toMatchObject({ kind: "agent", state: "stopped", undoable: false });
    expect(host.last(chat)!.state).toBe("running");
    expect(host.state().chats.find((c) => c.id === copy.id)?.running).toBeUndefined();
    await host.call("stop", chat);
    await host.idle(chat);
  });

  it("exports a chat as something a person could read", async () => {
    const chat: Chat = {
      id: "c",
      title: "Make it red",
      createdAt: 1,
      updatedAt: 2,
      items: [
        { kind: "user", id: "u1", text: "Make the button red", circle: { label: "<button>" } },
        {
          kind: "agent",
          id: "t1",
          state: "failed",
          detail: "The model stopped answering",
          blocks: [
            { type: "text", text: "On it." },
            { type: "tool", kind: "edit", label: "Edit", file: "app/page.tsx", added: 2, removed: 1 },
            { type: "tool", kind: "run", label: "npm test" },
            { type: "todo", items: [{ text: "Find the button", status: "done" }, { text: "Change it", status: "active" }] },
            { type: "ask", id: "a", title: "Run a command", detail: "npm test", state: "allowed" },
          ],
        },
        { kind: "user", id: "u2", text: "Thanks" },
      ],
    };
    expect(toMarkdown(chat)).toBe(
      [
        "# Make it red",
        "",
        "**You** (selected <button>)",
        "",
        "Make the button red",
        "",
        "**CodeCork**",
        "",
        "On it.",
        "",
        "- Edit `app/page.tsx` (+2 −1)",
        "- npm test",
        "- [x] Find the button",
        "- [ ] Change it",
        "",
        "- Run a command: `npm test` (allowed)",
        "",
        "> The model stopped answering",
        "",
        "**You**",
        "",
        "Thanks",
        "",
      ].join("\n"),
    );
    const real = await host.turn([{ say: "exported words" }], { chat: (await host.call("newChat"))!.id });
    const text = await host.call("exportChat", real);
    expect(text).toMatch(/^# FAKE:script/);
    expect(text).toContain("**CodeCork**\n\nexported words\n");
    for (const odd of ["no-such-chat", null, 5, {}]) expect(await host.raw("app", "exportChat", [odd])).toBe("");
  });

  it("undo puts a turn's edits back and marks the turn", async () => {
    const chat = (await host.call("newChat"))!.id;
    const before = fs.readFileSync(path.join(root, "app/page.tsx"), "utf8");
    await host.turn([{ tool: "edit", args: { path: "app/page.tsx", old_text: "Two", new_text: "Dos" } }, { say: "changed it" }], { chat });
    const turn = host.last(chat)!;
    expect(fs.readFileSync(path.join(root, "app/page.tsx"), "utf8")).toContain("Dos");
    expect(turn).toMatchObject({ undoable: true, state: "done" });
    expect(turn.blocks.find((b) => b.type === "tool")).toMatchObject({ kind: "edit", file: "app/page.tsx" });
    host.messages.length = 0;
    expect(await host.call("undo", turn.id)).toBe(true);
    expect(fs.readFileSync(path.join(root, "app/page.tsx"), "utf8")).toBe(before);
    expect(host.last(chat)).toMatchObject({ undone: true, undoable: false });
    expect(host.events(chat)).toContainEqual({ type: "undone", chat, turn: turn.id });
    expect(await host.call("undo", turn.id)).toBe(false);
    for (const odd of ["no-such-turn", null, 5, {}]) expect(await host.raw("app", "undo", [odd])).toBe(false);
  });

  it("tells services and the code pane about each file the agent changes", async () => {
    const edited: unknown[][] = [];
    const onEdit = (...args: unknown[]): void => void edited.push(args);
    host.app.hooks.on("edited", onEdit);
    host.messages.length = 0;
    await host.turn([{ tool: "create_file", args: { path: "app/new.tsx", text: "export const N = 1;\n" } }, { tool: "edit", args: { path: "app/new.tsx", old_text: "1", new_text: "2" } }, { say: "made it" }], { chat: (await host.call("newChat"))!.id });
    host.app.hooks.off("edited", onEdit);
    expect(edited).toEqual([[root, "app/new.tsx"], [root, "app/new.tsx"]]);
    const changed = host.pushes("editor", "changed") as { file: string; created?: boolean }[];
    expect(changed.map((c) => c.file)).toEqual(["app/new.tsx", "app/new.tsx"]);
    expect(changed[0]).toMatchObject({ created: true });
    expect(fs.readFileSync(path.join(root, "app/new.tsx"), "utf8")).toBe("export const N = 2;\n");
  });
});

describe("settings, the CLI and the preview", () => {
  let host: TestHost;
  let root: string;
  const opened: string[] = [];
  const revealed: string[] = [];
  beforeAll(async () => {
    host = await TestHost.start({ platform: { openExternal: (url) => void opened.push(url), reveal: (file) => void revealed.push(file) } });
    root = makeProject();
    await host.open(root);
  });
  afterAll(() => host.stop());

  it("settings takes good values, tells the window, and writes them down", async () => {
    host.messages.length = 0;
    await host.call("settings", { theme: "light", fontSize: 15, modifier: "ctrl" });
    expect(host.state().settings).toMatchObject({ theme: "light", fontSize: 15, modifier: "ctrl" });
    expect(host.state().modifier).toBe("Ctrl");
    expect(json(host.settingsFile)).toMatchObject({ theme: "light", fontSize: 15, modifier: "ctrl", claudePath: FAKE });
    await waitFor(() => host.messages.some((m) => m.type === "state" && m.state.settings.theme === "light"), "the window to hear");
    host.messages.length = 0;
    for (const patch of [null, 5, "x", [], {}, { theme: "neon" }, { fontSize: "big" }, { nonsense: 1 }, { theme: "light" }]) await host.raw("app", "settings", [patch]);
    await sleep(10);
    // Nothing about settings reaches the window. (Other news may: a CLI started by the change above reports in.)
    expect(host.messages.filter((m) => m.type === "state")).toEqual([]);
    expect(host.state().settings).toMatchObject({ theme: "light", fontSize: 15 });
    await host.call("settings", { theme: "dark", fontSize: 13, modifier: "alt" });
  });

  it("new chats take their model and permission from settings", async () => {
    await host.call("settings", { model: "opus", effort: "high", permission: "full" });
    await host.turn([{ say: "defaultsmark" }], { chat: (await host.call("newChat"))!.id });
    const proc = log.procOf("defaultsmark");
    expect(flag(proc, "--model")).toBe("opus");
    expect(flag(proc, "--effort")).toBe("high");
    await host.call("settings", { model: "sonnet", effort: "medium", permission: "ask" });
  });

  it("says so when the Claude CLI is missing, and clears the notice once it is fixed", async () => {
    await host.call("settings", { claudePath: path.join(tmp(), "no-claude-here") });
    const chat = (await host.call("newChat"))!.id;
    await host.turn([{ say: "never arrives" }], { chat });
    expect(host.last(chat)).toMatchObject({ state: "failed", detail: expect.stringContaining("Claude Code CLI not found") });
    expect(host.state().problem).toContain("Claude Code CLI not found");
    await host.call("restartClaude");
    expect(host.state().problem).toBeUndefined();
    await host.turn([{ say: "still missing" }], { chat });
    expect(host.state().problem).toContain("Claude Code CLI not found");
    await host.call("settings", { claudePath: FAKE });
    expect(host.state().problem).toBeUndefined();
    await host.turn([{ say: "found again" }], { chat });
    expect(host.last(chat)).toMatchObject({ state: "done", blocks: [{ type: "text", text: "found again" }] });
    expect(host.state().problem).toBeUndefined();
  });

  it("says so when the CLI is not logged in", async () => {
    const chat = (await host.call("newChat"))!.id;
    await host.turn([{ stderr: "Invalid API key · Please run /login" }, { exit: 1 }], { chat });
    expect(host.last(chat)!.detail).toContain("not logged in");
    expect(host.state().problem).toContain("not logged in");
    // A turn that works clears it.
    await host.turn([{ say: "fine now" }], { chat });
    expect(host.state().problem).toBeUndefined();
  });

  it("opens links and files through the system", async () => {
    const origin = host.state().preview.origin;
    await host.call("openExternal", "https://example.com/a");
    await host.call("openExternal", "/pricing?x=1");
    await host.call("openExternal", "//evil.example/path");
    await host.call("openExternal", "javascript:alert(1)");
    expect(opened).toEqual(["https://example.com/a", `${origin}/pricing?x=1`, `${origin}//evil.example/path`, `${origin}/`]);
    await host.call("reveal", "app/page.tsx");
    for (const odd of ["../outside.txt", "/etc/passwd", null, 5, {}]) await host.raw("app", "reveal", [odd]);
    expect(revealed).toEqual([path.join(root, "app/page.tsx")]);
  });

  it("tells the window to open a link itself when there is no system to ask", async () => {
    const plain = await TestHost.start();
    await plain.call("openExternal", "https://example.com/b");
    expect(plain.pushes("app", "open")).toEqual([{ url: "https://example.com/b" }]);
    await plain.stop();
  });

  it("opens the project in another editor, when that editor is there", async () => {
    revealed.length = 0;
    expect(await host.call("openIn", "folder")).toEqual({ ok: true });
    expect(revealed).toEqual([root]);
    expect(await host.call("openIn", "vscode")).toEqual({ ok: true });
    expect(await host.call("openIn", "zed")).toEqual({ ok: true });
    await waitFor(() => fs.existsSync(path.join(HOME, ".opened")) && fs.readFileSync(path.join(HOME, ".opened"), "utf8").split("\n").filter(Boolean).length >= 2, "the editors to be started");
    expect(fs.readFileSync(path.join(HOME, ".opened"), "utf8").split("\n").filter(Boolean).sort()).toEqual([`code ${root}`, `zed ${root}`]);
    for (const odd of ["emacs", "", "__proto__", "constructor", null, 5, {}, ["vscode"]]) expect(await host.raw("app", "openIn", [odd])).toEqual({ error: "Unknown editor" });
    const saved = process.env.PATH;
    process.env.PATH = tmp();
    try {
      expect(await host.call("openIn", "cursor")).toEqual({ error: "Could not start Cursor. Is it installed?" });
    } finally {
      process.env.PATH = saved;
    }
  });

  it("points the preview at the user's own dev server, or back at nothing", async () => {
    const upstream = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html><head></head><body>my own server</body></html>");
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
    const url = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    try {
      for (const bad of ["localhost:3000", "ftp://localhost:3000", "http://", "http://a b", "http:// localhost", "javascript:alert(1)", "//localhost:3000", `http://${"h".repeat(600)}`, "http://example.com", "https://preview.example.com:3000", "http://localhost.example.com:3000", "http://192.168.1.20:3000", "http://127.0.0.1.example.com"]) {
        await expect(host.call("setDevServer", bad), bad).rejects.toThrow("Use an address like http://localhost:3000");
      }
      expect(host.app.store.project(root)?.devServerUrl).toBeUndefined();

      await host.call("setDevServer", `  ${url}  `);
      expect(host.app.store.project(root)?.devServerUrl).toBe(url);
      await waitFor(() => host.state().preview.state === "ready", "the preview to find the server");
      expect(host.state().preview).toMatchObject({ external: url, state: "ready" });
      const page = await (await fetch(host.state().preview.origin, { headers: { accept: "text/html" } })).text();
      expect(page).toContain("my own server");
      // The chats came through the restart of the session.
      const chat = await host.turn([{ say: "after the switch" }], { chat: (await host.call("newChat"))!.id });
      expect(host.last(chat)).toMatchObject({ state: "done" });

      await new Promise((resolve) => upstream.close(resolve));
      await host.call("restartPreview");
      expect(host.state().preview).toMatchObject({ state: "off", external: url, detail: `Nothing is answering at ${url}. Start your dev server, then try again.` });

      for (const clear of ["", "   ", null, 5]) {
        await host.raw("app", "setDevServer", [clear]);
        expect(host.app.store.project(root)?.devServerUrl).toBeUndefined();
      }
      expect(host.state().preview.external).toBeUndefined();
      expect(host.state().preview.detail).toContain("no dev script");
    } finally {
      upstream.close();
    }
  });

  it("will not rewire the preview under a running turn, and changes nothing when it refuses", async () => {
    const chat = (await host.call("newChat"))!.id;
    await host.send([{ say: "busy" }, { hang: true }], { chat });
    await waitFor(() => host.last(chat)?.blocks.length, "the first words");
    await expect(host.call("setDevServer", "http://localhost:4999")).rejects.toThrow("Wait for the running turn to finish, then try again");
    expect(host.app.store.project(root)?.devServerUrl).toBeUndefined();
    expect(host.last(chat)!.state).toBe("running");
    await host.call("stop", chat);
    await host.idle(chat);
  });
});

describe("starting from scratch", () => {
  let host: TestHost;
  beforeAll(async () => {
    host = await TestHost.start();
  });
  afterAll(() => host.stop());

  it("makes a project for the first message, opens it, runs its dev server and shows it through the proxy", async () => {
    const hooks: unknown[] = [];
    host.app.hooks.on("project", (dir: unknown) => void hooks.push(dir));
    const res = (await host.raw("app", "send", [{ text: `Build me a Pet Café landing page FAKE:script [{"say":"{input}"}]`, images: [] }])) as { chat: string };
    const project = host.state().project!;
    expect(path.dirname(project.path)).toBe(host.projectsFolder);
    expect(project).toMatchObject({ next: true });
    expect(project.name).toMatch(/^[a-z0-9-]+$/);
    expect(project.name).toContain("pet-cafe");
    expect(hooks).toEqual([project.path]);
    for (const file of ["package.json", "app/page.tsx", "app/layout.tsx", "next.config.ts"]) expect(fs.existsSync(path.join(project.path, file)), file).toBe(true);
    expect((json(path.join(project.path, "package.json")) as { scripts: { dev: string } }).scripts.dev).toContain("next dev");

    const item = await host.idle(res.chat);
    expect(item.state).toBe("done");
    // The agent is told the project is brand new.
    expect(JSON.stringify(item.blocks)).toContain("blank starter");
    expect(host.chat(res.chat).items[0]).toMatchObject({ kind: "user", text: expect.stringContaining("Pet Café") });

    // The stub package manager installs, then serves; the preview follows along.
    await waitFor(() => host.state().preview.state === "ready", "the dev server", 10_000);
    const states = (host.pushes("preview", "state") as { state: string }[]).map((s) => s.state);
    expect(states).toEqual(["installing", "starting", "ready"]);
    expect(await host.call("logs")).toContain("added 1 package");
    expect((host.pushes("preview", "log") as { text: string }[]).map((l) => l.text).join("")).toContain("Local:");
    const page = await (await fetch(host.state().preview.origin, { headers: { accept: "text/html" } })).text();
    expect(page).toContain("<body>dev</body>");
    // The overlay is injected into pages that pass through.
    expect(page).toMatch(/<script[^>]*>/);
    const npm = fs.readFileSync(path.join(project.path, ".npm-log"), "utf8");
    expect(npm).toContain(`--require "${path.join(host.dist, "stamp", "preload.cjs").replace(/\\/g, "/")}"`);

    // restartPreview brings up a new server.
    const before = Number(fs.readFileSync(path.join(project.path, ".dev-pid"), "utf8"));
    await host.call("restartPreview");
    expect(host.state().preview.state).toBe("ready");
    const after = Number(fs.readFileSync(path.join(project.path, ".dev-pid"), "utf8"));
    expect(after).not.toBe(before);
    await waitFor(() => !alive(before), "the old dev server to exit");

    // A second project from the same words gets a folder of its own.
    const again = (await host.raw("app", "send", [{ text: `Build me a Pet Café landing page FAKE:script [{"say":"two"}]`, images: [], scratch: true }])) as { chat: string };
    const second = host.state().project!;
    expect(second.path).not.toBe(project.path);
    expect(path.dirname(second.path)).toBe(host.projectsFolder);
    await host.idle(again.chat);
    // The first project had nothing running: its dev server went with it.
    await waitFor(() => !alive(after), "the first project's dev server to exit");
    await host.call("closeProject");
  });

  it("says why when the project cannot be made", async () => {
    const blocker = path.join(tmp(), "a-file");
    fs.writeFileSync(blocker, "");
    await host.call("settings", { projectsFolder: blocker });
    const res = await host.raw("app", "send", [{ text: "Build a thing", images: [] }]);
    expect(res).toEqual({ error: expect.stringMatching(/^Could not create the project: /) });
    expect(host.state().project).toBeNull();
  });
});

describe("shutting down and coming back", () => {
  it("dispose saves everything, stops every child process, and nothing writes afterwards", async () => {
    log.clear();
    const host = await TestHost.start();
    const root = makeProject({ "package.json": DEV_PKG, "node_modules/next/package.json": "{}" });
    let disposed = 0;
    host.app.hooks.on("dispose", () => void disposed++);
    await host.open(root);
    await waitFor(() => host.state().preview.state === "ready", "the dev server");
    const dev = Number(fs.readFileSync(path.join(root, ".dev-pid"), "utf8"));
    const done = await host.turn([{ say: "finished before the quit" }]);
    const running = (await host.call("newChat"))!.id;
    await host.send([{ say: "cut short by the quit" }, { hang: true }], { chat: running });
    await waitFor(() => host.last(running)?.blocks.length, "the first words");
    await host.send("queued and never sent", { chat: running });
    await host.call("saveUi", "layout", { split: 0.3 });
    const origin = host.state().preview.origin;

    await host.stop();
    expect(disposed).toBe(1);
    await log.gone();
    await waitFor(() => !alive(dev), "the dev server to exit");
    await expect(fetch(origin)).rejects.toThrow();
    await expect(fetch(host.origin)).rejects.toThrow();

    const chatsFile = path.join(host.dataDir, "chats", fs.readdirSync(path.join(host.dataDir, "chats"))[0]!);
    const disk = json(chatsFile) as { chats: Chat[]; active: string };
    expect(disk.active).toBe(running);
    expect(disk.chats.find((c) => c.id === done)!.items.at(-1)).toMatchObject({ state: "done" });
    // The turn that was cut short is on disk with what it had said; loading it again is what marks it stopped.
    expect(disk.chats.find((c) => c.id === running)!.items.at(-1)).toMatchObject({ kind: "agent", blocks: [{ type: "text", text: "cut short by the quit" }] });
    expect(JSON.stringify(disk)).not.toContain("queued and never sent");
    expect(json(path.join(host.dataDir, "projects.json"))).toMatchObject({ last: root, projects: [{ path: root }] });
    expect(json(path.join(host.dataDir, "ui.json"))).toEqual({ layout: { split: 0.3 } });

    // Whatever was still on its way out when the app closed must not bring the data folder back.
    await remove(host.dataDir);
    await sleep(1000);
    expect(fs.existsSync(host.dataDir)).toBe(false);
    // Stopping again, or calling in afterwards, is harmless.
    await host.stop();
    await host.app.dispose();
    expect(disposed).toBe(1);
    expect(() => host.state()).not.toThrow();
  });

  it("a restart brings back the project, its chats and its rules, with nothing running", async () => {
    const first = await TestHost.start({ settings: { theme: "light" } });
    const dataDir = first.dataDir;
    const root = makeProject();
    await first.open(root);
    const done = await first.turn([EDIT, { say: "an answer to keep restartmark-1" }]);
    const session = first.chat(done).session!;
    first.app.store.patch(root, { rules: ["npm test"] });
    const waiting = (await first.call("newChat"))!.id;
    await first.send([{ bash: "npm run deploy", id: "q1" }, { say: "unreachable" }], { chat: waiting });
    await first.ask(waiting);
    await first.send("queued behind the question", { chat: waiting });
    expect(first.state().queues[waiting]).toHaveLength(1);
    await first.stop();
    await log.gone();

    log.clear();
    const second = await TestHost.start({ dataDir, keepSettings: true });
    try {
      expect(second.state().project).toBeNull();
      await second.app.restore();
      const state = second.state();
      expect(state.project).toMatchObject({ path: root });
      expect(state.settings.theme).toBe("light");
      expect(state.rules).toEqual(["npm test"]);
      expect(state.active).toBe(waiting);
      expect(state.queues).toEqual({});
      expect(state.chats.map((c) => c.id).sort()).toEqual([done, waiting].sort());
      expect(state.chats.every((c) => !c.running && !c.waiting)).toBe(true);

      const kept = second.chat(done);
      expect(kept.session).toBe(session);
      expect(kept.items.at(-1)).toMatchObject({ kind: "agent", state: "done", undoable: false });
      const cut = second.last(waiting)!;
      expect(cut.state).toBe("stopped");
      expect(cut.blocks.find((b) => b.type === "ask")).toMatchObject({ state: "denied" });
      expect(JSON.stringify(second.chat(waiting))).not.toContain("queued behind the question");

      // Spare processes are warmed up, but nobody has been sent anything.
      await waitFor(() => log.starts().length >= 4, "the spare processes");
      await sleep(100);
      expect(log.users()).toEqual([]);
      expect(second.app.session()!.tasks.busy).toBe(0);
      // The turn from before the restart cannot be undone: its undo stack did not survive.
      expect(await second.call("undo", kept.items.at(-1)!.id)).toBe(false);

      // The old chat picks up where its CLI session left off.
      await second.turn([{ say: "restartmark-2 resumed={resumed}" }], { chat: done });
      expect(flag(log.procOf("restartmark-2"), "--resume")).toBe(session);
      expect(JSON.stringify(second.last(done)!.blocks)).toContain("resumed=true");
      expect(second.chat(done).usage).toMatchObject({ turns: 2 });
    } finally {
      await second.stop();
    }
  });

  it("starts at home when the last project has gone, or when told a folder to open instead", async () => {
    const first = await TestHost.start();
    const dataDir = first.dataDir;
    const gone = makeProject();
    const other = makeProject();
    await first.open(gone);
    await first.stop();
    await remove(gone);

    const second = await TestHost.start({ dataDir, keepSettings: true });
    await second.app.restore();
    expect(second.state().project).toBeNull();
    await second.app.restore(path.join(other, "missing"));
    expect(second.state().project).toBeNull();
    await second.app.restore(other);
    expect(second.state().project).toMatchObject({ path: other });
    await second.stop();
  });

  it("opens with damaged files in the data folder", async () => {
    const dataDir = tmp("codecork-data-");
    const root = makeProject();
    fs.writeFileSync(path.join(dataDir, "projects.json"), JSON.stringify({ projects: [{ path: root, openedAt: 1, rules: "everything", devServerUrl: "http://a b" }, null, 5], last: { not: "a path" } }));
    fs.writeFileSync(path.join(dataDir, "ui.json"), "[1,2,3");
    fs.writeFileSync(path.join(dataDir, "settings.json"), JSON.stringify({ claudePath: FAKE, theme: 7, fontSize: "huge", permission: "root" }));
    const host = await TestHost.start({ dataDir, keepSettings: true });
    try {
      await host.app.restore();
      expect(host.state().project).toBeNull();
      expect(host.state().settings).toMatchObject({ theme: "dark", fontSize: 13, permission: "ask" });
      expect(host.app.boot().ui).toEqual({});
      // The one entry that was a project is still offered, and opens, with its bad rules and address gone.
      expect(host.state().projects.map((p) => p.path)).toEqual([root]);
      fs.mkdirSync(path.join(dataDir, "chats"), { recursive: true });
      const { projectKey } = await import("../../src/host/store");
      fs.writeFileSync(path.join(dataDir, "chats", `${projectKey(root)}.json`), JSON.stringify({ chats: [{ id: "ok", title: "Kept", updatedAt: 5, createdAt: 1, items: [null, { kind: "user", id: "u", text: "hello" }, { kind: "agent", id: "t" }] }, "junk"], active: "ok" }));
      expect(await host.call("openProject", root)).toEqual({ ok: true });
      expect(host.state().rules).toEqual([]);
      expect(host.state().preview.external).toBeUndefined();
      expect(host.state().chats).toEqual([{ id: "ok", title: "Kept", updatedAt: 5 }]);
      expect(host.chat("ok").items).toEqual([{ kind: "user", id: "u", text: "hello" }]);
      await host.turn([{ say: "and it still works" }], { chat: "ok" });
      expect(host.last("ok")).toMatchObject({ state: "done" });
    } finally {
      await host.stop();
    }
  });
});

describe("what the window is told", () => {
  it("every state it is sent is whole, and every event applies cleanly to a copy of the chat", async () => {
    const host = await TestHost.start();
    const { applyEvent, newChat } = await import("../../src/core/chat");
    try {
      await host.open(makeProject());
      const chat = await host.send([{ delta: "thin" }, { say: "thinking" }, { plan: [{ text: "Look", status: "done" }, { text: "Change", status: "active" }] }, EDIT, { bash: "npm test", id: "q1" }, { say: "done" }]);
      const ask = await host.ask(chat);
      await host.call("answer", chat, ask.id, true);
      await host.idle(chat);
      await sleep(20);

      // A window that only ever saw the events ends up with the same thread the host stored.
      const mirror = newChat(chat);
      for (const e of host.events(chat) as ChatEvent[]) applyEvent(mirror, e);
      const strip = (c: Chat): unknown => JSON.parse(JSON.stringify({ ...c, createdAt: 0, updatedAt: 0 }));
      expect(strip(mirror)).toEqual(strip(host.chat(chat)));

      const states = host.messages.flatMap((m) => (m.type === "state" ? [m.state] : []));
      expect(states.length).toBeGreaterThan(3);
      const always: (keyof AppState)[] = ["version", "platform", "desktop", "project", "projects", "chats", "preview", "settings", "models", "modifier", "queues", "rules"];
      for (const s of states) expect(Object.keys(JSON.parse(JSON.stringify(s)) as AppState)).toEqual(expect.arrayContaining(always));
      expect(states.some((s) => s.chats.some((c) => c.waiting))).toBe(true);
      // An update notice from the desktop shell rides along in state.
      host.app.setUpdate({ state: "available", version: "9.9.9" });
      expect(host.state().update).toEqual({ state: "available", version: "9.9.9" });
      // A listener that has gone hears nothing more.
      const heard: unknown[] = [];
      const off = host.app.listen((m) => void heard.push(m));
      host.app.push("test", "ping", 1);
      off();
      host.app.push("test", "ping", 2);
      expect(heard).toEqual([{ type: "push", service: "test", name: "ping", data: 1 }]);
    } finally {
      await host.stop();
    }
  });
});

describe("a folder never opened before", () => {
  let asking: TestHost;
  afterEach(async () => {
    await asking?.stop();
  });

  it("waits for a yes, and is not asked about again", async () => {
    asking = await TestHost.start({ confirmNewFolders: true });
    const root = makeProject({ "package.json": DEV_PKG });
    log.clear();
    expect(await asking.raw("app", "openProject", [root])).toEqual({ confirm: root });
    // Nothing of it has started: no project, no entry in the list, no CLI, no dev server.
    expect(asking.state().project).toBeNull();
    expect(asking.state().projects).toEqual([]);
    await sleep(150);
    expect(log.starts()).toEqual([]);
    // Anything but a plain true is still a question.
    for (const not of [false, "true", 1, {}, null]) expect(await asking.raw("app", "openProject", [root, not]), String(not)).toEqual({ confirm: root });
    expect(await asking.raw("app", "openProject", [root, true])).toEqual({ ok: true });
    expect(asking.state().project?.path).toBe(root);
    await asking.call("closeProject");
    expect(await asking.raw("app", "openProject", [root])).toEqual({ ok: true });
    // Taken off the list, it is new again.
    await asking.call("closeProject");
    await asking.call("forgetProject", root);
    expect(await asking.raw("app", "openProject", [root])).toEqual({ confirm: root });
  });

  it("asks about the app inside a monorepo by the folder it would really run", async () => {
    asking = await TestHost.start({ confirmNewFolders: true });
    const mono = makeProject({ "apps/web/next.config.mjs": "export default {}", "apps/web/package.json": "{}" });
    expect(await asking.raw("app", "openProject", [mono])).toEqual({ confirm: path.join(mono, "apps", "web") });
  });

  it("does not ask about a project it made itself, or the one that was open last time", async () => {
    asking = await TestHost.start({ confirmNewFolders: true });
    const sent = (await asking.call("send", { text: "A tiny page FAKE:say", images: [], scratch: true })) as { chat?: string; error?: string };
    expect(sent.error).toBeUndefined();
    const made = asking.state().project!.path;
    expect(made).toBeTruthy();
    const dataDir = asking.dataDir;
    await asking.stop();
    asking = await TestHost.start({ confirmNewFolders: true, dataDir, keepSettings: true });
    await asking.app.restore();
    expect(asking.state().project?.path).toBe(made);
  });

  it("holds a folder handed over at launch until the window asks about it, once", async () => {
    asking = await TestHost.start({ confirmNewFolders: true });
    const root = makeProject();
    await asking.app.restore(root, false);
    expect(asking.state().project).toBeNull();
    expect(await asking.raw("app", "waitingFolder", [])).toBe(root);
    expect(await asking.raw("app", "waitingFolder", [])).toBeNull();
    // Named by the person at the keyboard (web mode's --open), it opens straight away.
    await asking.app.restore(root);
    expect(asking.state().project?.path).toBe(root);
  });
});
