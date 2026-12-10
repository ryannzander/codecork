/**
 * Keyboard shortcuts as data: how a shortcut is written ("mod+shift+p"), how
 * a key press is named, how it is shown, and which command a press reaches.
 * The window module is loaded with a stand-in for `window`, since nothing here
 * needs a page.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";
import { comboOf, type KeyLike } from "../../src/core/keys";
import { fc } from "../fixtures/prop";

type Commands = typeof import("../../src/shell/commands");
let commands: Commands;

beforeAll(async () => {
  vi.stubGlobal("window", { __BOOT__: { state: { platform: "linux", settings: {} }, ui: {}, token: "" }, addEventListener: () => undefined, setTimeout, clearTimeout });
  commands = await import("../../src/shell/commands");
});

const key = (code: string, k: string, mods: Partial<Pick<KeyLike, "ctrlKey" | "metaKey" | "altKey" | "shiftKey">> = {}): KeyLike => ({ code, key: k, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...mods });

describe("shortcuts: naming a key press", () => {
  it.each([
    [key("KeyP", "p", { ctrlKey: true, shiftKey: true }), "ctrl+shift+p"],
    [key("KeyP", "P", { ctrlKey: true, shiftKey: true }), "ctrl+shift+p"],
    [key("KeyK", "k", { metaKey: true }), "meta+k"],
    // Option on a Mac turns letters into symbols; the physical key still names the shortcut.
    [key("KeyW", "∑", { altKey: true }), "alt+w"],
    [key("KeyN", "˜", { altKey: true }), "alt+n"],
    [key("Digit1", "¡", { altKey: true }), "alt+1"],
    [key("Digit3", "#", { ctrlKey: true, shiftKey: true }), "ctrl+shift+3"],
    [key("Backslash", "\\", { ctrlKey: true }), "ctrl+\\"],
    [key("Backslash", "|", { ctrlKey: true, shiftKey: true }), "ctrl+shift+\\"],
    [key("BracketRight", "}", { ctrlKey: true, shiftKey: true }), "ctrl+shift+]"],
    [key("BracketLeft", "{", { metaKey: true, shiftKey: true }), "meta+shift+["],
    [key("Comma", ",", { ctrlKey: true }), "ctrl+,"],
    [key("Period", ">", { altKey: true, shiftKey: true }), "alt+shift+."],
    [key("Backquote", "`", { ctrlKey: true }), "ctrl+`"],
    [key("Tab", "Tab", { ctrlKey: true }), "ctrl+tab"],
    [key("Tab", "Tab", { ctrlKey: true, shiftKey: true }), "ctrl+shift+tab"],
    [key("Enter", "Enter", { ctrlKey: true, shiftKey: true }), "ctrl+shift+enter"],
    [key("NumpadEnter", "Enter", {}), "enter"],
    [key("Escape", "Escape", {}), "escape"],
    [key("ArrowLeft", "ArrowLeft", { ctrlKey: true, altKey: true }), "ctrl+alt+left"],
    [key("ArrowDown", "ArrowDown", { ctrlKey: true, altKey: true, shiftKey: true }), "ctrl+alt+shift+down"],
    [key("PageUp", "PageUp", { ctrlKey: true, shiftKey: true }), "ctrl+shift+pageup"],
    [key("PageDown", "PageDown", { ctrlKey: true, shiftKey: true }), "ctrl+shift+pagedown"],
    [key("F1", "F1", {}), "f1"],
    [key("F11", "F11", {}), "f11"],
    [key("Space", " ", { ctrlKey: true }), "ctrl+space"],
    [key("Numpad1", "1", { ctrlKey: true }), "ctrl+1"],
    [key("", "a", { ctrlKey: true }), "ctrl+a"],
    [key("", "A", { ctrlKey: true }), "ctrl+a"],
    [key("KeyA", "a", { ctrlKey: true, metaKey: true, altKey: true, shiftKey: true }), "ctrl+meta+alt+shift+a"],
  ])("%j is %s", (event, combo) => {
    expect(comboOf(event)).toBe(combo);
  });
});

describe("shortcuts: writing one down", () => {
  it("reads mod as Ctrl, or Cmd on a Mac", () => {
    expect(commands.normalize("mod+k", false)).toBe("ctrl+k");
    expect(commands.normalize("mod+k", true)).toBe("meta+k");
    expect(commands.normalize("Mod+Shift+P", false)).toBe("ctrl+shift+p");
    expect(commands.normalize("Mod+Shift+P", true)).toBe("meta+shift+p");
  });

  it("accepts the other names for the same keys, in any order and case", () => {
    expect(commands.normalize("Shift+Alt+Cmd+Control+X", false)).toBe("ctrl+meta+alt+shift+x");
    expect(commands.normalize("option+win+a", false)).toBe("meta+alt+a");
    expect(commands.normalize("opt + a", false)).toBe("alt+a");
    expect(commands.normalize("  f1 ", false)).toBe("f1");
    expect(commands.normalize("ctrl+ctrl+a", false)).toBe("ctrl+a");
    expect(commands.normalize("mod+\\", false)).toBe("ctrl+\\");
    expect(commands.normalize("mod+shift+]", true)).toBe("meta+shift+]");
  });

  it("gives the same name whatever the order and case of the parts", () => {
    const mods = fc.subarray(["mod", "ctrl", "meta", "cmd", "alt", "option", "shift", "win", "control", "opt"]);
    const main = fc.constantFrom("a", "z", "1", "0", "enter", "tab", "left", "pageup", "f1", "f12", "\\", "]", "[", ",", ".", "`", "escape", "space");
    fc.assert(
      fc.property(mods, main, fc.boolean(), fc.func(fc.boolean()), fc.infiniteStream(fc.nat()), (m, k, mac, upper, order) => {
        const parts = [...m, k];
        const shuffled = parts.map((p) => ({ p, at: order.next().value as number })).sort((a, b) => a.at - b.at).map((x) => x.p);
        const noisy = shuffled.map((p) => (upper(p) ? p.toUpperCase() : p)).join(" + ");
        const plain = commands.normalize(parts.join("+"), mac);
        // Only when the main key stays last does a reordering mean the same shortcut.
        if (shuffled[shuffled.length - 1] === k) expect(commands.normalize(noisy, mac)).toBe(plain);
        expect(commands.normalize(plain, mac)).toBe(plain);
        expect(plain.split("+").pop()).toBe(k);
        const names = plain.split("+").slice(0, -1);
        expect(names).toEqual(["ctrl", "meta", "alt", "shift"].filter((n) => names.includes(n)));
      }),
      { numRuns: 500 },
    );
  });

  it("names every written shortcut the way the matching key press is named", () => {
    // What a person presses for each shortcut the app registers, on a PC and on a Mac.
    const presses: [string, string, string][] = [
      ["mod+w", "KeyW", "w"],
      ["alt+w", "KeyW", "w"],
      ["ctrl+tab", "Tab", "Tab"],
      ["ctrl+shift+tab", "Tab", "Tab"],
      ["mod+shift+]", "BracketRight", "}"],
      ["mod+shift+[", "BracketLeft", "{"],
      ["alt+.", "Period", "."],
      ["alt+,", "Comma", ","],
      ["mod+shift+m", "KeyM", "M"],
      ["mod+shift+enter", "Enter", "Enter"],
      ["mod+\\", "Backslash", "\\"],
      ["mod+shift+\\", "Backslash", "|"],
      ["mod+shift+pageup", "PageUp", "PageUp"],
      ["mod+shift+pagedown", "PageDown", "PageDown"],
      ["mod+alt+left", "ArrowLeft", "ArrowLeft"],
      ["mod+alt+shift+up", "ArrowUp", "ArrowUp"],
      ["mod+1", "Digit1", "1"],
      ["alt+9", "Digit9", "9"],
      ["mod+alt+3", "Digit3", "3"],
      ["mod+shift+v", "KeyV", "V"],
      ["mod+j", "KeyJ", "j"],
      ["ctrl+`", "Backquote", "`"],
      ["mod+k", "KeyK", "k"],
      ["mod+shift+p", "KeyP", "P"],
      ["f1", "F1", "F1"],
      ["mod+p", "KeyP", "p"],
      ["mod+,", "Comma", ","],
      ["mod+b", "KeyB", "b"],
      ["mod+o", "KeyO", "o"],
      ["escape", "Escape", "Escape"],
      ["f11", "F11", "F11"],
    ];
    for (const mac of [false, true]) {
      for (const [written, code, k] of presses) {
        const want = commands.normalize(written, mac);
        const names = want.split("+");
        const event = key(code, k, { ctrlKey: names.includes("ctrl"), metaKey: names.includes("meta"), altKey: names.includes("alt"), shiftKey: names.includes("shift") });
        expect(comboOf(event), `${written} on ${mac ? "a Mac" : "a PC"}`).toBe(want);
      }
    }
  });
});

describe("shortcuts: showing one", () => {
  it("spells it out on a PC", () => {
    expect(commands.pretty("mod+shift+p", false)).toBe("Ctrl+Shift+P");
    expect(commands.pretty("mod+k", false)).toBe("Ctrl+K");
    expect(commands.pretty("alt+w", false)).toBe("Alt+W");
    expect(commands.pretty("ctrl+tab", false)).toBe("Ctrl+Tab");
    expect(commands.pretty("mod+alt+left", false)).toBe("Ctrl+Alt+←");
    expect(commands.pretty("mod+shift+enter", false)).toBe("Ctrl+Shift+↵");
    expect(commands.pretty("mod+\\", false)).toBe("Ctrl+\\");
    expect(commands.pretty("mod+shift+pageup", false)).toBe("Ctrl+Shift+PageUp");
    expect(commands.pretty("mod+shift+pagedown", false)).toBe("Ctrl+Shift+PageDown");
    expect(commands.pretty("f1", false)).toBe("F1");
    expect(commands.pretty("escape", false)).toBe("Esc");
    expect(commands.pretty("mod+1", false)).toBe("Ctrl+1");
    expect(commands.pretty("meta+a", false)).toBe("Win+A");
    expect(commands.pretty("ctrl+`", false)).toBe("Ctrl+`");
  });

  it("uses the key symbols on a Mac", () => {
    expect(commands.pretty("mod+shift+p", true)).toBe("⌘⇧P");
    expect(commands.pretty("mod+k", true)).toBe("⌘K");
    expect(commands.pretty("alt+w", true)).toBe("⌥W");
    expect(commands.pretty("ctrl+tab", true)).toBe("⌃Tab");
    expect(commands.pretty("mod+alt+shift+up", true)).toBe("⌘⌥⇧↑");
    expect(commands.pretty("f11", true)).toBe("F11");
  });

  it("shows the same thing however the shortcut was written", () => {
    for (const mac of [false, true]) {
      for (const k of ["Mod+Shift+P", "shift+mod+p", "MOD + SHIFT + P"]) expect(commands.pretty(k, mac)).toBe(commands.pretty("mod+shift+p", mac));
    }
  });
});

interface FakeEvent extends KeyLike {
  isComposing: boolean;
  target: { tagName: string; isContentEditable?: boolean } | null;
  prevented: boolean;
  stopped: boolean;
  preventDefault(): void;
  stopPropagation(): void;
}
const press = (code: string, k: string, mods: Parameters<typeof key>[2] = {}, target: FakeEvent["target"] = { tagName: "DIV" }, extra: Partial<FakeEvent> = {}): FakeEvent => {
  const e: FakeEvent = {
    ...key(code, k, mods),
    isComposing: false,
    target,
    prevented: false,
    stopped: false,
    preventDefault() {
      e.prevented = true;
    },
    stopPropagation() {
      e.stopped = true;
    },
    ...extra,
  };
  return e;
};
const dispatch = (e: FakeEvent): boolean => commands.dispatch(e as unknown as KeyboardEvent);

describe("shortcuts: reaching a command", () => {
  it("runs the command bound to the keys and swallows the press", () => {
    const ran: string[] = [];
    commands.register({ id: "t.one", title: "One", keys: ["mod+shift+9"], run: () => void ran.push("one") });
    const e = press("Digit9", "(", { ctrlKey: true, shiftKey: true });
    expect(dispatch(e)).toBe(true);
    expect(ran).toEqual(["one"]);
    expect(e.prevented && e.stopped).toBe(true);
    const other = press("Digit8", "*", { ctrlKey: true, shiftKey: true });
    expect(dispatch(other)).toBe(false);
    expect(other.prevented).toBe(false);
  });

  it("skips a command whose condition is false and tries the next one on the same keys", () => {
    const ran: string[] = [];
    let first = false;
    commands.register({ id: "t.first", title: "First", keys: ["ctrl+f9"], when: () => first, run: () => void ran.push("first") }, { id: "t.second", title: "Second", keys: ["ctrl+f9"], run: () => void ran.push("second") });
    dispatch(press("F9", "F9", { ctrlKey: true }));
    first = true;
    dispatch(press("F9", "F9", { ctrlKey: true }));
    expect(ran).toEqual(["second", "first"]);
    expect(commands.all().some((c) => c.id === "t.first")).toBe(true);
    first = false;
    expect(commands.all().some((c) => c.id === "t.first")).toBe(false);
    commands.run("t.first");
    expect(ran).toEqual(["second", "first"]);
  });

  it("leaves plain keys to the text field being typed in, but not shortcuts with a modifier", () => {
    const ran: string[] = [];
    commands.register(
      { id: "t.plain", title: "Plain", keys: ["f8"], run: () => void ran.push("plain") },
      { id: "t.shift", title: "Shifted", keys: ["shift+f8"], run: () => void ran.push("shift") },
      { id: "t.typed", title: "Typed", keys: ["f7"], inInput: true, run: () => void ran.push("typed") },
      { id: "t.mod", title: "Modified", keys: ["alt+f8"], run: () => void ran.push("mod") },
    );
    for (const target of [{ tagName: "INPUT" }, { tagName: "TEXTAREA" }, { tagName: "SELECT" }, { tagName: "DIV", isContentEditable: true }]) {
      expect(dispatch(press("F8", "F8", {}, target))).toBe(false);
      expect(dispatch(press("F8", "F8", { shiftKey: true }, target))).toBe(false);
      expect(dispatch(press("F7", "F7", {}, target))).toBe(true);
      expect(dispatch(press("F8", "F8", { altKey: true }, target))).toBe(true);
    }
    expect(ran).toEqual(["typed", "mod", "typed", "mod", "typed", "mod", "typed", "mod"]);
    expect(dispatch(press("F8", "F8", {}, { tagName: "BUTTON" }))).toBe(true);
    expect(dispatch(press("F8", "F8", {}, null))).toBe(true);
  });

  it("ignores keys pressed while an input method is composing", () => {
    let ran = 0;
    commands.register({ id: "t.ime", title: "Ime", keys: ["ctrl+f6"], run: () => void ran++ });
    expect(dispatch(press("F6", "F6", { ctrlKey: true }, { tagName: "DIV" }, { isComposing: true }))).toBe(false);
    expect(dispatch(press("F6", "Process", { ctrlKey: true }))).toBe(false);
    expect(ran).toBe(0);
  });

  it("keeps going when a command throws or rejects", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    commands.register({ id: "t.throws", title: "Throws", keys: ["ctrl+f5"], run: () => { throw new Error("boom"); } }, { id: "t.rejects", title: "Rejects", keys: ["ctrl+f4"], run: () => Promise.reject(new Error("later")) });
    expect(dispatch(press("F5", "F5", { ctrlKey: true }))).toBe(true);
    expect(dispatch(press("F4", "F4", { ctrlKey: true }))).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(errors).toHaveBeenCalledTimes(2);
    errors.mockRestore();
  });

  it("hands the preview only shortcuts with a modifier, and runs them by name", () => {
    let ran = 0;
    commands.register({ id: "view.chordTest", title: "Chord", keys: ["mod+f3", "f3", "shift+f3"], run: () => void ran++ });
    expect(commands.chords()).toContain("ctrl+f3");
    expect(commands.chords()).not.toContain("f3");
    expect(commands.chords()).not.toContain("shift+f3");
    for (const c of commands.chords()) expect(c).toMatch(/^(ctrl|meta|alt)\+/);
    expect(commands.runCombo("ctrl+f3")).toBe(true);
    expect(commands.runCombo("f3")).toBe(false);
    expect(commands.runCombo("shift+f3")).toBe(false);
    expect(commands.runCombo("ctrl+f2")).toBe(false);
    expect(ran).toBe(1);
  });

  it("lets the preview move the window around, and nothing else", () => {
    // The page in the preview can fake a shortcut. It must never be able to approve a command, send, save, open a folder or listen.
    const ran: string[] = [];
    const ids = ["chat.allow", "chat.deny", "chat.dictate", "project.open", "project.new", "project.close", "file.save", "git.commit", "git.push", "cloud.new", "claude.restart", "preview.restart", "preview.external", "app.devtools", "terminal.new", "files.new", "window.closeTest", "layout.test", "view.test", "app.palette", "chat.focus", "theme.toggle"];
    ids.forEach((id, i) => commands.register({ id, title: id, keys: [`ctrl+alt+f${(i % 12) + 1}`, `meta+shift+${String.fromCharCode(97 + i)}`], run: () => void ran.push(id) }));
    const allowed = new Set(["window.closeTest", "layout.test", "view.test", "app.palette", "chat.focus", "theme.toggle"]);
    ids.forEach((id, i) => {
      const combo = `meta+shift+${String.fromCharCode(97 + i)}`;
      expect(commands.runCombo(combo), id).toBe(allowed.has(id));
      expect(commands.chords().includes(combo), id).toBe(allowed.has(id));
    });
    expect(ran.sort()).toEqual([...allowed].sort());
    // The same keys pressed in the window itself still run everything.
    expect(dispatch(press("F1", "F1", { ctrlKey: true, altKey: true }))).toBe(true);
    expect(ran).toContain("chat.allow");
  });

  it("shows the first shortcut of a command as its hint", () => {
    commands.register({ id: "t.hint", title: "Hint", keys: ["mod+shift+f2", "f2"], run: () => undefined }, { id: "t.nohint", title: "No hint", run: () => undefined });
    expect(commands.hint("t.hint")).toBe("Ctrl+Shift+F2");
    expect(commands.hint("t.nohint")).toBe("");
    expect(commands.hint("t.missing")).toBe("");
    expect(commands.get("t.hint")?.title).toBe("Hint");
  });

  it("does not bind a command twice when it is registered again", () => {
    let ran = 0;
    const c = { id: "t.again", title: "Again", keys: ["ctrl+f1"], run: () => void ran++ };
    commands.register(c);
    commands.register(c);
    dispatch(press("F1", "F1", { ctrlKey: true }));
    expect(ran).toBe(1);
  });
});
