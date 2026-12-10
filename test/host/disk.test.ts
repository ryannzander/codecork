/** What the host keeps on disk: JSON files, settings, the project list and each project's chats. */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { newChat, type Chat, type ChatEvent } from "../../src/core/chat";
import { EFFORTS, PERMISSIONS } from "../../src/core/models";
import { JsonFile, readJson, writeJson } from "../../src/host/disk";
import { defaultSettings, sanitize, SettingsStore, type AppSettings } from "../../src/host/settings";
import { ChatStore, id, projectKey, samePath, settle, Store } from "../../src/host/store";
import { HOME, sleep, tmp } from "../fixtures/harness";
import { fc } from "../fixtures/prop";

const json = (file: string): unknown => JSON.parse(fs.readFileSync(file, "utf8"));

describe("readJson and writeJson", () => {
  it("gives the fallback for a missing, damaged or wrong-shaped file", () => {
    const dir = tmp();
    const file = path.join(dir, "x.json");
    expect(readJson(file, { a: 1 })).toEqual({ a: 1 });
    for (const text of ["", "{", "null", "42", '"text"', "[]", "true", "\x00\x00"]) {
      fs.writeFileSync(file, text);
      expect(readJson(file, { a: 1 }), text).toEqual({ a: 1 });
    }
    fs.writeFileSync(file, "{}");
    expect(readJson<unknown[]>(file, [])).toEqual([]);
    fs.writeFileSync(file, '{"b":2}');
    expect(readJson(file, { a: 1 })).toEqual({ b: 2 });
    // A folder where the file should be.
    expect(readJson(dir, { a: 1 })).toEqual({ a: 1 });
  });

  it("writes through a temp file and leaves nothing else behind", () => {
    const dir = tmp();
    const file = path.join(dir, "deep", "er", "x.json");
    writeJson(file, { a: 1 });
    writeJson(file, { a: 2 });
    expect(json(file)).toEqual({ a: 2 });
    expect(fs.readdirSync(path.dirname(file))).toEqual(["x.json"]);
  });

  it("round-trips any JSON object", () => {
    const file = path.join(tmp(), "x.json");
    fc.assert(
      fc.property(fc.dictionary(fc.string(), fc.jsonValue()), (value) => {
        writeJson(file, value);
        expect(readJson<Record<string, unknown>>(file, {})).toEqual(JSON.parse(JSON.stringify(value)));
      }),
      { numRuns: 200 },
    );
  });
});

describe("JsonFile", () => {
  it("batches many saves into one write, after the delay", async () => {
    const file = path.join(tmp(), "x.json");
    const store = new JsonFile<{ n: number }>(file, { n: 0 }, 40);
    for (let i = 1; i <= 50; i++) {
      store.value.n = i;
      store.save();
    }
    expect(fs.existsSync(file)).toBe(false);
    await sleep(90);
    expect(json(file)).toEqual({ n: 50 });
    // Nothing pending: flush has nothing to do.
    fs.rmSync(file);
    store.flush();
    expect(fs.existsSync(file)).toBe(false);
  });

  it("flush writes a pending save now, write() writes regardless, and a new instance reads it back", () => {
    const file = path.join(tmp(), "x.json");
    const store = new JsonFile<{ n: number }>(file, { n: 0 }, 60_000);
    store.value.n = 1;
    store.save();
    store.flush();
    expect(json(file)).toEqual({ n: 1 });
    store.value.n = 2;
    store.write();
    expect(new JsonFile<{ n: number }>(file, { n: 0 }).value).toEqual({ n: 2 });
  });

  it("keeps running on what is in memory when the folder cannot be written", () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "blocker"), "a file where a folder is needed");
    const store = new JsonFile<{ n: number }>(path.join(dir, "blocker", "x.json"), { n: 0 }, 10);
    store.value.n = 5;
    expect(() => store.write()).not.toThrow();
    expect(store.value.n).toBe(5);
  });
});

describe("settings", () => {
  const KEYS = Object.keys(defaultSettings()) as (keyof AppSettings)[];

  it("start from defaults that keep new projects inside the home folder", () => {
    const d = defaultSettings();
    expect(d.projectsFolder).toBe(path.join(HOME, "CodeCork"));
    expect(d).toMatchObject({ claudePath: "claude", permission: "ask", theme: "dark", fontSize: 13, stamping: true });
    expect(sanitize(undefined)).toEqual(d);
    expect(sanitize(null)).toEqual(d);
    expect(sanitize("x")).toEqual(d);
    expect(sanitize([])).toEqual(d);
  });

  it("keep good values and drop bad ones, key by key", () => {
    const got = sanitize({
      claudePath: "/opt/claude",
      model: "opus",
      effort: "high",
      permission: "full",
      modifier: "meta",
      theme: "light",
      voiceModel: "tiny",
      fontSize: 99.6,
      quickCrop: true,
      sound: "yes",
      shell: 7,
      nonsense: 1,
      projectsFolder: "   ",
      quickModel: "",
      fullModel: "x".repeat(81),
    });
    expect(got).toMatchObject({ claudePath: "/opt/claude", model: "opus", effort: "high", permission: "full", modifier: "meta", theme: "light", voiceModel: "tiny", fontSize: 24, quickCrop: true, sound: false, shell: "" });
    expect(got.projectsFolder).toBe(defaultSettings().projectsFolder);
    expect(got.quickModel).toBe("haiku");
    expect(got.fullModel).toBe("sonnet");
    expect(Object.keys(got).sort()).toEqual([...KEYS].sort());
    expect(sanitize({ fontSize: 3 }).fontSize).toBe(10);
    expect(sanitize({ fontSize: Number.NaN }).fontSize).toBe(13);
    expect(sanitize({ fontSize: "14" }).fontSize).toBe(13);
    expect(sanitize({ effort: "extreme", permission: "root", theme: "pink", modifier: "fn" })).toEqual(defaultSettings());
  });

  it("always come out whole and well-typed, whatever goes in", () => {
    const base = defaultSettings();
    const frozen = JSON.stringify(base);
    const anything = fc.oneof(fc.jsonValue(), fc.dictionary(fc.constantFrom(...KEYS, "__proto__", "constructor", "extra"), fc.jsonValue()));
    fc.assert(
      fc.property(anything, anything, (first, second) => {
        // Applied twice, the way a stored file and then a patch from the window are.
        const out = sanitize(second, sanitize(first, base));
        expect(Object.keys(out).sort()).toEqual([...KEYS].sort());
        for (const k of KEYS) expect(typeof out[k]).toBe(typeof base[k]);
        expect(Number.isInteger(out.fontSize) && out.fontSize >= 10 && out.fontSize <= 24).toBe(true);
        expect(EFFORTS).toContain(out.effort);
        expect(PERMISSIONS).toContain(out.permission);
        expect(["alt", "ctrl", "meta", "shift"]).toContain(out.modifier);
        expect(["dark", "light", "system"]).toContain(out.theme);
        expect(["tiny", "base", "small"]).toContain(out.voiceModel);
        for (const k of ["claudePath", "model", "quickModel", "fullModel", "projectsFolder"] as const) expect(out[k].trim()).not.toBe("");
        expect(out.claudePath.length).toBeLessThanOrEqual(500);
        expect(out.model.length).toBeLessThanOrEqual(80);
        expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
      }),
      { numRuns: 1500 },
    );
    expect(JSON.stringify(base)).toBe(frozen);
    expect(({} as Record<string, unknown>).claudePath).toBeUndefined();
  });

  it("store only what differs from the defaults, report what changed, and come back after a restart", () => {
    const dir = tmp();
    const store = new SettingsStore(dir);
    expect(store.get()).toEqual(defaultSettings());
    expect(store.update({ theme: "light", fontSize: 16, bogus: true })).toEqual(expect.arrayContaining(["theme", "fontSize"]));
    expect(json(path.join(dir, "settings.json"))).toEqual({ theme: "light", fontSize: 16 });
    // The same values again change nothing; neither does rubbish.
    expect(store.update({ theme: "light" })).toEqual([]);
    for (const bad of [null, undefined, 4, "x", [], { theme: 5 }, { fontSize: "big" }]) expect(store.update(bad)).toEqual([]);
    // Back to the default: the key leaves the file.
    expect(store.update({ theme: "dark" })).toEqual(["theme"]);
    expect(json(path.join(dir, "settings.json"))).toEqual({ fontSize: 16 });
    expect(new SettingsStore(dir).get()).toEqual({ ...defaultSettings(), fontSize: 16 });
  });

  it("open with defaults when the file is damaged or hand-edited into nonsense", () => {
    for (const text of ["{", "[1,2]", "null", '{"theme":"neon","fontSize":"huge","claudePath":""}']) {
      const dir = tmp();
      fs.writeFileSync(path.join(dir, "settings.json"), text);
      expect(new SettingsStore(dir).get(), text).toEqual(defaultSettings());
    }
  });
});

describe("store helpers", () => {
  it("id() does not repeat", () => {
    const seen = new Set(Array.from({ length: 5000 }, () => id()));
    expect(seen.size).toBe(5000);
    for (const one of [...seen].slice(0, 50)) expect(one).toMatch(/^[a-z0-9]{9,}$/);
  });

  it("samePath sees through relative parts and trailing slashes", () => {
    expect(samePath("/a/b", "/a/b/")).toBe(true);
    expect(samePath("/a/b", "/a/c/../b")).toBe(true);
    expect(samePath("/a/b", "/a/bc")).toBe(false);
    expect(samePath("/a/b", "/a")).toBe(false);
    if (process.platform === "linux") expect(samePath("/a/B", "/a/b")).toBe(false);
  });

  it("projectKey is a safe file name, the same for the same folder and different for different ones", () => {
    expect(projectKey("/home/me/My App!")).toMatch(/^My-App--[0-9a-f]{10}$/);
    expect(projectKey("/")).toMatch(/^project-[0-9a-f]{10}$/);
    expect(projectKey("/a/b/")).toBe(projectKey("/a/b"));
    expect(projectKey("/a/b")).not.toBe(projectKey("/c/b"));
    fc.assert(
      fc.property(fc.string({ unit: "grapheme", maxLength: 80 }), fc.string({ unit: "grapheme", maxLength: 80 }), (a, b) => {
        // A NUL cannot be in a path at all.
        fc.pre(!a.includes("\x00") && !b.includes("\x00"));
        const ka = projectKey(`/root/${a}`);
        expect(ka).toMatch(/^[\w.-]{1,40}-[0-9a-f]{10}$/);
        expect(ka.length).toBeLessThanOrEqual(51);
        expect(ka === projectKey(`/root/${b}`)).toBe(path.resolve(`/root/${a}`) === path.resolve(`/root/${b}`));
      }),
      { numRuns: 1000 },
    );
  });

  it("settle leaves a loaded chat with nothing running and nothing to undo", () => {
    const chat: Chat = {
      ...newChat("c"),
      items: [
        { kind: "user", id: "u1", text: "hi" },
        {
          kind: "agent",
          id: "t1",
          state: "running",
          undoable: true,
          blocks: [
            { type: "text", text: "so far", streaming: true },
            { type: "tool", kind: "run", label: "npm test", running: true },
            { type: "ask", id: "a", title: "Run a command", detail: "rm x", state: "pending" },
            { type: "ask", id: "b", title: "Run a command", detail: "ls", state: "allowed" },
          ],
        },
        { kind: "agent", id: "t0", state: "done", undoable: true, blocks: [] },
      ],
    };
    settle(chat);
    expect(chat.items[1]).toEqual({
      kind: "agent",
      id: "t1",
      state: "stopped",
      undoable: false,
      blocks: [
        { type: "text", text: "so far" },
        { type: "tool", kind: "run", label: "npm test" },
        { type: "ask", id: "a", title: "Run a command", detail: "rm x", state: "denied" },
        { type: "ask", id: "b", title: "Run a command", detail: "ls", state: "allowed" },
      ],
    });
    expect(chat.items[2]).toMatchObject({ state: "done", undoable: false });
  });
});

describe("ChatStore", () => {
  const file = (): string => path.join(tmp(), "chats", "p.json");
  const user = (chat: string, n: number): ChatEvent => ({ type: "user", chat, item: { kind: "user", id: `u${n}`, text: `message ${n}` } });

  it("hands out one blank chat at a time and makes a new one only when asked for fresh", () => {
    const store = new ChatStore(file());
    expect(store.list()).toEqual([]);
    expect(store.current).toBeUndefined();
    const a = store.ensure();
    expect(store.active).toBe(a.id);
    expect(store.ensure()).toBe(a);
    expect(store.ensure(true)).toBe(a);
    expect(store.blank()).toBe(a);
    store.apply(user(a.id, 1));
    const b = store.ensure(true);
    expect(b).not.toBe(a);
    expect(store.active).toBe(b.id);
    expect(store.blank()).toBe(b);
    expect(store.list()).toHaveLength(2);
  });

  it("applies events to the right chat, ignores unknown chats, and lists newest first", async () => {
    const store = new ChatStore(file());
    const a = store.ensure();
    store.apply(user(a.id, 1));
    const b = store.ensure(true);
    await sleep(3);
    store.apply(user(b.id, 2));
    store.apply(user("nope", 3));
    expect(store.get(a.id)!.items).toHaveLength(1);
    expect(store.list().map((c) => c.id)).toEqual([b.id, a.id]);
    await sleep(3);
    store.apply({ type: "title", chat: a.id, title: "Renamed" });
    expect(store.list().map((c) => c.id)).toEqual([a.id, b.id]);
    expect(store.get(undefined)).toBeUndefined();
  });

  it("removing the active chat moves on to the most recent one left", async () => {
    const store = new ChatStore(file());
    const a = store.ensure();
    store.apply(user(a.id, 1));
    await sleep(3);
    const b = store.ensure(true);
    store.apply(user(b.id, 2));
    await sleep(3);
    const c = store.ensure(true);
    store.apply(user(c.id, 3));
    store.remove(c.id);
    expect(store.active).toBe(b.id);
    store.remove(a.id);
    expect(store.active).toBe(b.id);
    store.remove(b.id);
    expect(store.active).toBeUndefined();
    store.remove("nope");
    expect(store.list()).toEqual([]);
  });

  it("keeps the newest 600 items of a chat and the newest 60 chats, never dropping the active one", () => {
    const store = new ChatStore(file());
    const first = store.ensure();
    for (let n = 0; n < 650; n++) store.apply(user(first.id, n));
    expect(first.items).toHaveLength(600);
    expect(first.items[0]).toMatchObject({ id: "u50" });
    expect(first.items.at(-1)).toMatchObject({ id: "u649" });

    first.updatedAt = 1;
    for (let n = 0; n < 70; n++) {
      const chat: Chat = { ...newChat(`c${n}`), updatedAt: 1000 + n, items: [{ kind: "user", id: "u", text: "x" }] };
      store.add(chat);
    }
    store.open(first.id);
    store.apply({ type: "config", chat: "c69", model: "opus" });
    const ids = store.list().map((c) => c.id);
    expect(ids.length).toBeLessThanOrEqual(61);
    expect(ids).toContain(first.id);
    expect(ids).toContain("c69");
    expect(ids).not.toContain("c0");
  });

  it("writes on flush and comes back settled after a restart", () => {
    const f = file();
    const store = new ChatStore(f);
    const a = store.ensure();
    store.apply(user(a.id, 1));
    store.apply({ type: "start", chat: a.id, turn: "t1" });
    store.apply({ type: "delta", chat: a.id, turn: "t1", text: "half a rep" });
    store.apply({ type: "ask", chat: a.id, turn: "t1", block: { type: "ask", id: "q", title: "Run a command", detail: "ls", state: "pending" } });
    store.flush();
    const again = new ChatStore(f);
    expect(again.active).toBe(a.id);
    const agent = again.get(a.id)!.items[1]!;
    expect(agent).toMatchObject({ kind: "agent", state: "stopped", undoable: false });
    expect(agent.kind === "agent" && agent.blocks).toEqual([
      { type: "text", text: "half a rep" },
      { type: "ask", id: "q", title: "Run a command", detail: "ls", state: "denied" },
    ]);
  });

  it("opens whatever is in the file, keeping the chats that make sense", () => {
    const good = { id: "ok", title: "Fine", createdAt: 1, updatedAt: 2, items: [{ kind: "user", id: "u", text: "hi" }] };
    const cases: [unknown, string[]][] = [
      [{ chats: [good] }, ["ok"]],
      [{ chats: "nope" }, []],
      [{ chats: [null, 4, "x", [], {}, good] }, ["ok"]],
      [{ chats: [{ ...good, id: 7 }, { ...good, title: null }, { ...good, items: "x" }, { ...good, updatedAt: "now" }] }, []],
      [{ chats: [good], active: 42 }, ["ok"]],
      // Items and blocks that are not what they should be go; the chat around them stays.
      [{ chats: [{ ...good, items: [null, 5, "x", { kind: "user" }, { kind: "agent", id: "t" }, { kind: "agent", id: "t2", blocks: [null, 3, { type: "text", text: "kept" }], state: "running" }, { kind: "user", id: "u", text: "hi" }] }] }, ["ok"]],
    ];
    for (const [content, ids] of cases) {
      const f = file();
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, JSON.stringify(content));
      const store = new ChatStore(f);
      expect(store.list().map((c) => c.id), JSON.stringify(content)).toEqual(ids);
      for (const chat of store.list()) {
        for (const item of chat.items) {
          expect(item.kind === "user" || item.kind === "agent").toBe(true);
          if (item.kind === "agent") for (const b of item.blocks) expect(typeof b.type).toBe("string");
        }
      }
    }
    const f = file();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify(cases.at(-1)![0]));
    const kept = new ChatStore(f).get("ok")!.items;
    expect(kept).toEqual([
      { kind: "agent", id: "t2", blocks: [{ type: "text", text: "kept" }], state: "stopped", undoable: false },
      { kind: "user", id: "u", text: "hi" },
    ]);
  });

  it("never fails to open, list, or take an event, whatever the file holds", () => {
    const f = file();
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const item = fc.oneof(
      fc.jsonValue(),
      fc.record({ kind: fc.constantFrom("user", "agent", "other"), id: fc.oneof(fc.string(), fc.integer()), text: fc.oneof(fc.string(), fc.constant(null)), blocks: fc.oneof(fc.jsonValue(), fc.array(fc.oneof(fc.jsonValue(), fc.record({ type: fc.constantFrom("text", "tool", "todo", "ask", "x"), text: fc.jsonValue(), state: fc.jsonValue(), items: fc.jsonValue() })))), state: fc.constantFrom("running", "done", "failed", "stopped", 3) }, { requiredKeys: [] }),
    );
    const chat = fc.oneof(fc.jsonValue(), fc.record({ id: fc.constantFrom("a", "b"), title: fc.string(), updatedAt: fc.integer(), createdAt: fc.integer(), items: fc.oneof(fc.jsonValue(), fc.array(item)) }, { requiredKeys: ["id", "title", "updatedAt", "items"] }));
    const content = fc.oneof(fc.jsonValue(), fc.record({ chats: fc.oneof(fc.jsonValue(), fc.array(chat)), active: fc.jsonValue() }, { requiredKeys: [] }));
    fc.assert(
      fc.property(content, (value) => {
        fs.writeFileSync(f, JSON.stringify(value));
        const store = new ChatStore(f);
        for (const c of store.list()) {
          // Everything the rest of the host does with a stored chat.
          store.apply({ type: "start", chat: c.id, turn: "t" });
          store.apply({ type: "delta", chat: c.id, turn: "t", text: "x" });
          store.apply({ type: "end", chat: c.id, turn: "t", state: "done" });
          expect(() => JSON.stringify(c)).not.toThrow();
        }
        const made = store.ensure(true);
        expect(store.active).toBe(made.id);
        store.remove(made.id);
        store.flush();
        // What was written opens again.
        expect(() => new ChatStore(f).list()).not.toThrow();
      }),
      { numRuns: 600 },
    );
  });
});

describe("Store", () => {
  it("keeps the project list newest first, without duplicates, capped at 40", () => {
    const dir = tmp();
    const store = new Store(dir);
    expect(store.recents()).toEqual([]);
    store.touch("/p/one");
    store.touch("/p/two");
    store.touch("/p/one/");
    expect(store.recents().map((p) => p.path)).toEqual([path.resolve("/p/one"), path.resolve("/p/two")]);
    for (let n = 0; n < 45; n++) store.touch(`/p/n${n}`);
    expect(store.recents()).toHaveLength(40);
    expect(store.recents()[0]!.path).toBe(path.resolve("/p/n44"));
    expect(store.project("/p/one")).toBeUndefined();
  });

  it("remembers rules, the dev server address and the last project across a restart", () => {
    const dir = tmp();
    const store = new Store(dir);
    store.touch("/p/one");
    store.patch("/p/one", { rules: ["npm install"], devServerUrl: "http://localhost:3000" });
    store.patch("/p/unknown", { rules: ["rm"] });
    store.setLast("/p/one");
    // Touching again keeps what was set.
    store.touch("/p/one");
    store.flush();
    const again = new Store(dir);
    expect(again.project("/p/one")).toMatchObject({ rules: ["npm install"], devServerUrl: "http://localhost:3000" });
    expect(again.project("/p/unknown")).toBeUndefined();
    expect(again.last).toBe("/p/one");
    again.forget("/p/one/");
    expect(again.recents()).toEqual([]);
    expect(again.last).toBeUndefined();
    again.forget("/p/never");
  });

  it("gives each project its own chats file and the same store each time", () => {
    const dir = tmp();
    const store = new Store(dir);
    const a = store.chatsFor("/p/one");
    expect(store.chatsFor("/p/one/")).toBe(a);
    expect(store.chatsFor("/p/two")).not.toBe(a);
    a.ensure();
    store.flush();
    expect(fs.readdirSync(path.join(dir, "chats"))).toEqual([`${projectKey("/p/one")}.json`]);
  });

  it("opens with whatever projects.json holds, keeping only entries that make sense", () => {
    const entry = { path: "/p/ok", openedAt: 5 };
    const cases: [unknown, string[]][] = [
      [{ projects: [entry] }, ["/p/ok"]],
      [{ projects: "x" }, []],
      [{ projects: [null, 3, {}, { path: 5, openedAt: 1 }, { path: "/p/x" }, entry] }, ["/p/ok"]],
      [{ projects: [{ ...entry, rules: "all", devServerUrl: 80 }], last: 12 }, ["/p/ok"]],
      [{ projects: [{ ...entry, rules: ["npm test", 4, null, "x".repeat(600)], devServerUrl: "not a url" }], last: {} }, ["/p/ok"]],
      [[], []],
    ];
    for (const [content, paths] of cases) {
      const dir = tmp();
      fs.writeFileSync(path.join(dir, "projects.json"), JSON.stringify(content));
      const store = new Store(dir);
      expect(store.recents().map((p) => p.path), JSON.stringify(content)).toEqual(paths);
      const p = store.project("/p/ok");
      if (p) {
        // What the engine is handed as rules is always a list of strings; a stored address is always one the proxy can use.
        expect(Array.isArray(p.rules ?? []) && (p.rules ?? []).every((r) => typeof r === "string")).toBe(true);
        expect(p.devServerUrl === undefined || /^https?:\/\//.test(p.devServerUrl)).toBe(true);
      }
      expect(store.last === undefined || typeof store.last === "string").toBe(true);
      expect(() => store.forget("/p/ok")).not.toThrow();
    }
    const dir = tmp();
    fs.writeFileSync(path.join(dir, "projects.json"), JSON.stringify(cases[4]![0]));
    expect(new Store(dir).project("/p/ok")).toEqual({ ...entry, rules: ["npm test"] });
  });

  it("never fails to open or be used, whatever projects.json holds", () => {
    const dir = tmp();
    const entry = fc.oneof(fc.jsonValue(), fc.record({ path: fc.oneof(fc.constantFrom("/p/a", "/p/b", ""), fc.jsonValue()), openedAt: fc.jsonValue(), rules: fc.jsonValue(), devServerUrl: fc.jsonValue() }, { requiredKeys: [] }));
    const content = fc.oneof(fc.jsonValue(), fc.record({ projects: fc.oneof(fc.jsonValue(), fc.array(entry)), last: fc.jsonValue() }, { requiredKeys: [] }));
    fc.assert(
      fc.property(content, (value) => {
        fs.writeFileSync(path.join(dir, "projects.json"), JSON.stringify(value));
        const store = new Store(dir);
        for (const p of store.recents()) {
          expect(typeof p.path).toBe("string");
          expect((p.rules ?? []).every((r) => typeof r === "string")).toBe(true);
          expect(p.devServerUrl === undefined || typeof p.devServerUrl === "string").toBe(true);
        }
        store.project("/p/a");
        store.forget("/p/b");
        store.touch("/p/a");
        store.patch("/p/a", { rules: ["x"] });
        store.setLast("/p/a");
        store.forget("/p/a");
        store.flush();
      }),
      { numRuns: 600 },
    );
  });
});
