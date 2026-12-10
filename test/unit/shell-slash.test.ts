/**
 * The "/" list as data: which commands are offered and in what order, how typing narrows it, and what counts as a
 * command or a memory note at the start of a message. The window module is loaded with a stand-in for `window`
 * and `document`, since nothing here needs a page.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { SlashCommand } from "../../src/core/claude/session";

type Slash = typeof import("../../src/shell/slash");
let slash: Slash;

beforeAll(async () => {
  const nothing = (): undefined => undefined;
  const el = (): Record<string, unknown> => ({ append: nothing, addEventListener: nothing, setAttribute: nothing, classList: { add: nothing, remove: nothing, toggle: nothing }, style: {}, dataset: {} });
  vi.stubGlobal("window", { __BOOT__: { state: { platform: "linux", settings: {}, project: null, chats: [], projects: [], rules: [], queues: {} }, ui: {}, token: "" }, addEventListener: nothing, setTimeout, clearTimeout, matchMedia: () => ({ matches: false, addEventListener: nothing }), location: { protocol: "http:", host: "127.0.0.1" } });
  vi.stubGlobal("document", { createElement: el, addEventListener: nothing, documentElement: el(), body: el(), querySelector: () => null, querySelectorAll: () => [] });
  // The motion module starts its bookkeeping when it loads: a frame to wait for, and a watch on the page.
  vi.stubGlobal("requestAnimationFrame", nothing);
  vi.stubGlobal("MutationObserver", class { observe = nothing; disconnect = nothing; });
  slash = await import("../../src/shell/slash");
});

const cmd = (name: string, source: string, more: Partial<SlashCommand> = {}): SlashCommand => ({ name, description: `About ${name}`, source, ...more });
const NATIVE = ["clear", "compact", "model", "memory", "mcp", "config", "rename", "export"];

describe("the slash list", () => {
  it("offers CodeCork's own first, then the project's, the user's, the CLI's and the plugins'", () => {
    const items = slash.slashItems(
      [cmd("review", "built in"), cmd("tools:deploy", "tools", { kind: "skill" }), cmd("mine", "user"), cmd("greet", "project", { hint: "<name>" }), cmd("shout", "project", { kind: "skill" })],
      [],
    );
    expect(items.map((i) => i.name)).toEqual([...NATIVE, "greet", "shout", "mine", "review", "tools:deploy"]);
    expect(items.find((i) => i.name === "greet")).toMatchObject({ hint: "<name>", tag: "project", description: "About greet" });
    expect(items.find((i) => i.name === "shout")!.tag).toBe("skill · project");
    expect(items.find((i) => i.name === "tools:deploy")!.tag).toBe("skill · tools");
    expect(items.find((i) => i.name === "review")!.tag).toBe("");
  });

  it("lists a command CodeCork carries out once, and leaves out what needs a terminal", () => {
    const items = slash.slashItems(
      [cmd("clear", "built in", { aliases: ["reset", "new"] }), cmd("model", "built in"), cmd("plugin", "built in"), cmd("settings", "built in", { aliases: ["config"] }), cmd("doctor", "built in"), cmd("vim", "built in"), cmd("odd-one", "built in"), cmd("context", "built in")],
      ["odd-one"],
    );
    // /plugin and /settings are other names for views CodeCork already offers; /doctor and /vim draw in a terminal;
    // "odd-one" the CLI itself called terminal-only.
    expect(items.map((i) => i.name)).toEqual([...NATIVE, "context"]);
  });

  it("lets the user's own command of the same name win over CodeCork's and over the terminal-only rule", () => {
    const items = slash.slashItems([cmd("clear", "project"), cmd("doctor", "user"), cmd("model", "built in")], []);
    const names = items.map((i) => i.name);
    expect(names.filter((n) => n === "clear")).toHaveLength(1);
    expect(items.find((i) => i.name === "clear")).toMatchObject({ tag: "project", description: "About clear" });
    expect(items.find((i) => i.name === "clear")!.native).toBeUndefined();
    expect(names).toContain("doctor");
    // Before the CLI has said where a command comes from, it is not taken for the user's.
    expect(slash.slashItems([cmd("clear", "")], []).find((i) => i.name === "clear")!.native).toBeDefined();
  });

  it("narrows by what was typed: names that start with it, then parts that do, then loose matches", () => {
    const items = slash.slashItems([cmd("context", "built in"), cmd("tools:compare", "tools"), cmd("recount", "user")], []);
    expect(slash.filterSlash(items, "").map((i) => i.name)).toEqual(items.map((i) => i.name));
    expect(slash.filterSlash(items, "co").map((i) => i.name)).toEqual(["config", "compact", "context", "tools:compare", "recount"]);
    expect(slash.filterSlash(items, "CON").map((i) => i.name).slice(0, 2)).toEqual(["config", "context"]);
    // Another name for a command finds it too.
    expect(slash.filterSlash(items, "reset").map((i) => i.name)).toEqual(["clear"]);
    expect(slash.filterSlash(items, "plug").map((i) => i.name)).toEqual(["mcp"]);
    expect(slash.filterSlash(items, "zzzz")).toEqual([]);
    expect(slash.filterSlash(items, "", 3)).toHaveLength(3);
  });
});

describe("what counts as a command or a note", () => {
  it.each([
    ["/clear", { name: "clear", arg: "" }],
    ["  /greet  Ada Lovelace \n", { name: "greet", arg: "Ada Lovelace" }],
    ["/tools:deploy now\nand then", { name: "tools:deploy", arg: "now\nand then" }],
    ["/", null],
    ["/ clear", null],
    ["look in src/app", null],
    ["/usr/bin/env node", null],
    ["", null],
  ])("reads %j as a command: %j", (text, want) => {
    expect(slash.parseSlash(text)).toEqual(want);
  });

  it.each([
    ["# Always use pnpm", "Always use pnpm"],
    ["#no space", "no space"],
    ["  #  padded  ", "padded"],
    ["## A heading", null],
    ["#", null],
    ["# ", null],
    ["# two\nlines", null],
    ["not # first", null],
  ])("reads %j as a note: %j", (text, want) => {
    expect(slash.parseNote(text)).toBe(want);
  });
});
