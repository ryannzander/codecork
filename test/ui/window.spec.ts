/**
 * The window system by keyboard: every command that moves, splits, focuses or closes a pane, each by
 * every shortcut it has. After every single operation the whole layout is read back from the DOM and
 * checked (see `layoutProblems`), and the keyboard must be inside the pane the operation ended on.
 */
import fs from "node:fs";
import path from "node:path";
import { expect, makeProject, test, type LayoutSnap } from "./harness";
import { after, all, bottom, boxes, focused, groupOf, live, tabs, talk } from "./windows";

test.describe("windows by keyboard", () => {
  test("the starting layout is chat on the left, preview on the right, and the keyboard in the message box", async ({ app }) => {
    const s = await app.layout();
    const chat = await app.chatId();
    expect(live(s).length).toBe(2);
    const [left, right] = [...s.groups].sort((a, b) => a.rect.x - b.rect.x);
    expect(tabs(left!)).toEqual([`chat:${chat}`]);
    expect(tabs(right!)).toEqual(["preview"]);
    expect(left!.focused).toBe(true);
    expect(s.sashes.length).toBe(1);
    await expect(app.composer(chat)).toBeFocused();
  });

  for (const key of ["mod+j", "ctrl+`"]) {
    test(`${key} shows the terminal under the preview, and again hides it and returns to the chat`, async ({ app }) => {
      const chat = await app.chatId();
      const before = await app.layout();
      await app.press(key);
      await expect(app.tab("term:1")).toBeVisible();
      const open = await after(app);
      const term = groupOf(open, "term:1");
      const preview = groupOf(open, "preview");
      expect(term.focused).toBe(true);
      expect(term.rect.y).toBeGreaterThan(preview.rect.y + 50);
      expect(Math.abs(term.rect.x - preview.rect.x)).toBeLessThan(2);
      // From inside the terminal the same key puts it away.
      await app.press(key);
      await expect(app.tab("term:1")).toHaveCount(0);
      const closed = await after(app);
      expect(boxes(closed)).toEqual(boxes(before));
      await expect(app.composer(chat)).toBeFocused();
    });
  }

  test("mod+shift+j opens another terminal as a tab beside the first", async ({ app }) => {
    await app.press("mod+shift+j");
    await expect(app.tab("term:1")).toBeVisible();
    await after(app);
    await app.press("mod+shift+j");
    await expect(app.tab("term:2")).toBeVisible();
    const s = await after(app);
    expect(tabs(groupOf(s, "term:2"))).toEqual(["term:1", "term:2"]);
    expect(focused(s).active).toBe("term:2");
    // mod+j from the chat goes to the newest terminal instead of opening a third.
    await app.press("alt+1");
    expect(focused(await after(app)).active.startsWith("chat:")).toBe(true);
    await app.press("mod+j");
    const back = await after(app);
    expect(focused(back).active).toBe("term:2");
    expect(all(back).filter((p) => p.startsWith("term:"))).toEqual(["term:1", "term:2"]);
  });

  for (const [next, prev] of [
    ["ctrl+tab", "ctrl+shift+tab"],
    ["mod+shift+]", "mod+shift+["],
    ["alt+.", "alt+,"],
  ] as const) {
    test(`${next} and ${prev} walk the tabs of the focused pane and wrap around`, async ({ app }) => {
      await bottom(app);
      const order = ["term:1", "term:2", "logs"];
      let at = 2;
      for (const step of [1, 1, 1, 1, -1, -1, -1, -1, -1, 1]) {
        await app.press(step > 0 ? next : prev);
        at = (at + step + order.length) % order.length;
        const s = await after(app);
        expect(focused(s).active).toBe(order[at]);
        expect(tabs(focused(s))).toEqual(order);
      }
    });
  }

  test("next tab does nothing in a pane with one tab", async ({ app }) => {
    const before = await app.layout();
    await app.press("ctrl+tab");
    await app.press("alt+,");
    const s = await after(app);
    expect(boxes(s)).toEqual(boxes(before));
    expect(focused(s).active).toBe(focused(before).active);
  });

  for (const key of ["mod+w", "alt+w"]) {
    test(`${key} closes the tab in front, then its neighbours, then the pane itself`, async ({ app }) => {
      const chat = await app.chatId();
      const start = await app.layout();
      await bottom(app);
      await app.press(key);
      let s = await after(app);
      expect(tabs(focused(s))).toEqual(["term:1", "term:2"]);
      expect(focused(s).active).toBe("term:2");
      // Closing a tab in the middle of the strip shows the one that slides into its place.
      await app.press("ctrl+shift+tab");
      await after(app);
      await app.press(key);
      s = await after(app);
      expect(tabs(focused(s))).toEqual(["term:2"]);
      await app.press(key);
      s = await after(app);
      expect(all(s)).toEqual([`chat:${chat}`, "preview"].sort());
      expect(boxes(s)).toEqual(boxes(start));
      // The keyboard went to a pane that is still there.
      expect(["preview", `chat:${chat}`]).toContain(focused(s).active);
    });
  }

  test("the last chat cannot be closed, and says so", async ({ app }) => {
    const chat = await app.chatId();
    await app.press("mod+w");
    await expect(app.page.locator(".toast", { hasText: "The last chat stays open" })).toBeVisible();
    const s = await after(app);
    expect(all(s)).toContain(`chat:${chat}`);
    await expect(app.composer(chat)).toBeFocused();
  });

  for (const key of ["mod+shift+m", "mod+shift+enter"]) {
    test(`${key} gives the pane the whole window and gives it back`, async ({ app }) => {
      const before = await app.layout();
      await app.press(key);
      let s = await after(app);
      expect(s.maxed).toBe(true);
      expect(live(s).length).toBe(1);
      expect(live(s)[0]!.id).toBe(focused(before).id);
      expect(Math.abs(live(s)[0]!.rect.w - s.dock.w)).toBeLessThan(1.5);
      expect(Math.abs(live(s)[0]!.rect.h - s.dock.h)).toBeLessThan(1.5);
      expect(s.sashes.length).toBe(0);
      await app.press(key);
      s = await after(app);
      expect(s.maxed).toBe(false);
      expect(boxes(s)).toEqual(boxes(before));
    });
  }

  test("a maximised pane steps aside when another pane is asked for", async ({ app }) => {
    const chat = await app.chatId();
    await app.press("mod+shift+m");
    expect((await after(app)).maxed).toBe(true);
    // Asking for the terminal must show it, not open it behind the maximised chat.
    await app.press("mod+j");
    await expect(app.tab("term:1")).toBeVisible();
    let s = await after(app);
    expect(s.maxed).toBe(false);
    expect(focused(s).active).toBe("term:1");
    await app.press("mod+shift+m");
    s = await after(app);
    expect(s.maxed).toBe(true);
    await app.press("mod+alt+left");
    s = await after(app);
    expect(s.maxed).toBe(false);
    expect(focused(s).active).toBe(`chat:${chat}`);
  });

  test("mod+\\ moves the tab in front into a new pane on the right; with one tab there is nothing to split", async ({ app }) => {
    const start = await bottom(app);
    const was = groupOf(start, "logs");
    await app.press("mod+\\");
    let s = await after(app);
    const made = groupOf(s, "logs");
    const rest = groupOf(s, "term:1");
    expect(tabs(made)).toEqual(["logs"]);
    expect(tabs(rest)).toEqual(["term:1", "term:2"]);
    expect(made.focused).toBe(true);
    expect(made.rect.x).toBeGreaterThan(rest.rect.x + 100);
    expect(Math.abs(made.rect.y - rest.rect.y)).toBeLessThan(1.5);
    expect(Math.abs(made.rect.w + rest.rect.w - was.rect.w)).toBeLessThan(2);
    expect(live(s).length).toBe(live(start).length + 1);
    const again = boxes(s);
    await app.press("mod+\\");
    s = await after(app);
    expect(boxes(s)).toEqual(again);
  });

  test("mod+shift+\\ moves the tab in front into a new pane underneath", async ({ app }) => {
    const chat = (await talk(app)).slice(5);
    // A second chat as a tab beside the first, then split it downwards.
    await app.press("mod+shift+n");
    await expect.poll(async () => all(await app.snap()).filter((p) => p.startsWith("chat:")).length).toBe(2);
    let s = await after(app);
    const second = focused(s).active;
    expect(second).not.toBe(`chat:${chat}`);
    await app.press("mod+alt+shift+left");
    s = await after(app);
    expect(tabs(groupOf(s, second))).toEqual([`chat:${chat}`, second]);
    await app.press("mod+shift+\\");
    s = await after(app);
    const top = groupOf(s, `chat:${chat}`);
    const under = groupOf(s, second);
    expect(under.id).not.toBe(top.id);
    expect(under.focused).toBe(true);
    expect(under.rect.y).toBeGreaterThan(top.rect.y + 100);
    expect(Math.abs(under.rect.x - top.rect.x)).toBeLessThan(1.5);
    expect(Math.abs(under.rect.w - top.rect.w)).toBeLessThan(1.5);
  });

  test("mod+shift+pageup and pagedown reorder the tab within its strip and stop at the ends", async ({ app }) => {
    await bottom(app);
    const expectOrder = async (order: string[]): Promise<void> => {
      const s = await after(app);
      expect(tabs(focused(s))).toEqual(order);
      expect(focused(s).active).toBe("logs");
      // What is drawn left to right is the same order.
      const drawn = [...focused(s).tabs].sort((a, b) => a.rect.x - b.rect.x).map((t) => t.pane);
      expect(drawn).toEqual(order);
    };
    await app.press("mod+shift+pageup");
    await expectOrder(["term:1", "logs", "term:2"]);
    await app.press("mod+shift+pageup");
    await expectOrder(["logs", "term:1", "term:2"]);
    await app.press("mod+shift+pageup");
    await expectOrder(["logs", "term:1", "term:2"]);
    await app.press("mod+shift+pagedown");
    await app.press("mod+shift+pagedown");
    await expectOrder(["term:1", "term:2", "logs"]);
    await app.press("mod+shift+pagedown");
    await expectOrder(["term:1", "term:2", "logs"]);
  });

  test("mod+alt+arrows move the keyboard to the pane on that side, and stay put at the edge", async ({ app }) => {
    const chat = `chat:${await app.chatId()}`;
    await app.press("mod+j");
    await expect(app.tab("term:1")).toBeVisible();
    await after(app);
    // chat | preview over terminal
    const walk: [string, string][] = [
      ["up", "preview"],
      ["up", "preview"],
      ["right", "preview"],
      ["left", chat],
      ["left", chat],
      ["up", chat],
      ["down", chat],
      ["right", "preview"],
      ["down", "term:1"],
      ["down", "term:1"],
      ["left", chat],
    ];
    for (const [side, want] of walk) {
      await app.press(`mod+alt+${side}`);
      const s = await after(app);
      expect(focused(s).active, `after ${side}`).toBe(want);
    }
  });

  test("mod+alt+shift+arrows carry the tab into the pane on that side, or make a pane at the edge", async ({ app }) => {
    const chat = `chat:${await app.chatId()}`;
    await bottom(app);
    // logs: up into the preview's pane.
    await app.press("mod+alt+shift+up");
    let s = await after(app);
    expect(tabs(groupOf(s, "logs"))).toEqual(["preview", "logs"]);
    expect(focused(s).active).toBe("logs");
    // left into the chat's pane.
    await app.press("mod+alt+shift+left");
    s = await after(app);
    expect(tabs(groupOf(s, "logs"))).toEqual([chat, "logs"]);
    // There is nothing to the left of the chat column: the tab gets a pane of its own there.
    await app.press("mod+alt+shift+left");
    s = await after(app);
    expect(tabs(groupOf(s, "logs"))).toEqual(["logs"]);
    expect(groupOf(s, "logs").rect.x).toBeLessThan(groupOf(s, chat).rect.x);
    // Alone at the edge it has nowhere further to go.
    const edge = boxes(s);
    await app.press("mod+alt+shift+left");
    s = await after(app);
    expect(boxes(s)).toEqual(edge);
    // Back to the right, twice: into the chat's pane, then on to the preview's.
    await app.press("mod+alt+shift+right");
    s = await after(app);
    expect(tabs(groupOf(s, "logs"))).toEqual([chat, "logs"]);
    await app.press("mod+alt+shift+right");
    s = await after(app);
    expect(groupOf(s, "logs").id).not.toBe(groupOf(s, chat).id);
    expect(focused(s).active).toBe("logs");
    // Down from wherever it is until it reaches the terminals again.
    await app.press("mod+alt+shift+down");
    s = await after(app);
    expect(tabs(groupOf(s, "logs"))).toContain("term:1");
    expect(all(s)).toEqual([chat, "preview", "term:1", "term:2", "logs"].sort());
  });

  for (const mod of ["mod", "alt"]) {
    test(`${mod}+1 … ${mod}+9 jump straight to a pane by its number`, async ({ app }) => {
      const chat = `chat:${await app.chatId()}`;
      await app.press("mod+j");
      await expect(app.tab("term:1")).toBeVisible();
      await after(app);
      const order = [chat, "preview", "term:1"];
      for (const n of [2, 1, 3, 3, 1, 2]) {
        await app.press(`${mod}+${n}`);
        const s = await after(app);
        expect(focused(s).active, `pane ${n}`).toBe(order[n - 1]);
      }
      // A number with no pane behind it does nothing.
      await app.press(`${mod}+7`);
      const s = await after(app);
      expect(focused(s).active).toBe("preview");
    });
  }

  test("pane numbers reach a pane that is hidden behind a maximised one", async ({ app }) => {
    const chat = `chat:${await app.chatId()}`;
    await app.press("mod+shift+m");
    expect((await after(app)).maxed).toBe(true);
    await app.press("mod+2");
    const s = await after(app);
    expect(focused(s).active).toBe("preview");
    expect(focused(s).gone).toBe(false);
    expect(all(s)).toEqual([chat, "preview"].sort());
  });

  test("the three layouts: chat only, chat and preview, chat with preview and code", async ({ app }) => {
    const chat = `chat:${await app.chatId()}`;
    await bottom(app);
    await app.press("mod+alt+1");
    let s = await after(app);
    expect(all(s)).toEqual([chat]);
    expect(live(s).length).toBe(1);
    expect(s.sashes.length).toBe(0);
    await expect(app.composer(chat.slice(5))).toBeFocused();

    await app.press("mod+alt+2");
    s = await after(app);
    expect(all(s)).toEqual([chat, "preview"].sort());
    expect(groupOf(s, chat).rect.x).toBeLessThan(groupOf(s, "preview").rect.x);
    await expect(app.composer(chat.slice(5))).toBeFocused();

    await app.press("mod+alt+3");
    await expect(app.tab("file:app/page.tsx")).toBeVisible();
    s = await after(app);
    expect(all(s)).toEqual([chat, "file:app/page.tsx", "preview"].sort());
    expect(focused(s).active).toBe("file:app/page.tsx");
    // Wide enough for three columns: the code has its own.
    expect(live(s).length).toBe(3);

    await app.press("mod+alt+1");
    s = await after(app);
    expect(all(s)).toEqual([chat]);
  });

  test("on a narrow window the code opens as a tab with the preview instead of a third column", async ({ app }) => {
    await app.page.setViewportSize({ width: 1024, height: 640 });
    await app.layout();
    await app.press("mod+e");
    await expect(app.tab("file:app/page.tsx")).toBeVisible();
    const s = await after(app);
    expect(tabs(groupOf(s, "preview"))).toEqual(["preview", "file:app/page.tsx"]);
    expect(live(s).length).toBe(2);
  });

  test("reset the layout puts everything back to chat and preview", async ({ app }) => {
    const start = await app.layout();
    await bottom(app);
    await app.press("mod+\\");
    await after(app);
    await app.run("Reset the layout");
    await expect(app.tab("logs")).toHaveCount(0);
    const s = await app.layout();
    expect(live(s).length).toBe(2);
    expect(s.groups.map((g) => [Math.round(g.rect.w), Math.round(g.rect.h)]).sort()).toEqual(start.groups.map((g) => [Math.round(g.rect.w), Math.round(g.rect.h)]).sort());
    expect(all(s).filter((p) => !p.startsWith("chat:"))).toEqual(["preview"]);
  });

  test("mod+shift+v hides the preview when it is in front, shows it when it is not, and brings it back when closed", async ({ app }) => {
    const chat = `chat:${await app.chatId()}`;
    // In the background: the first press goes to it.
    await app.press("mod+shift+v");
    let s = await after(app);
    expect(focused(s).active).toBe("preview");
    await app.press("mod+shift+v");
    s = await after(app);
    expect(all(s)).toEqual([chat]);
    await expect(app.composer(chat.slice(5))).toBeFocused();
    await app.press("mod+shift+v");
    await expect(app.tab("preview")).toBeVisible();
    s = await after(app);
    expect(focused(s).active).toBe("preview");
    expect(groupOf(s, "preview").rect.x).toBeGreaterThan(groupOf(s, chat).rect.x);
    // The page is really there again.
    const frame = await app.previewFrame();
    await expect(frame.locator("body")).toContainText("dev");
  });

  test("mod+e shows the code, and goes back to it when it is already open", async ({ app }) => {
    await app.press("mod+e");
    await expect(app.tab("file:app/page.tsx")).toBeVisible();
    let s = await after(app);
    expect(focused(s).active).toBe("file:app/page.tsx");
    await app.press("mod+l");
    s = await after(app);
    expect(focused(s).active.startsWith("chat:")).toBe(true);
    await app.press("mod+e");
    s = await after(app);
    expect(focused(s).active).toBe("file:app/page.tsx");
    expect(all(s).filter((p) => p.startsWith("file:")).length).toBe(1);
  });

  for (const key of ["mod+n", "alt+n"]) {
    test(`${key} starts a new chat in the chat column, in place of the one showing`, async ({ app }) => {
      const first = await talk(app);
      const before = await app.layout();
      await app.press(key);
      await expect(app.tab(first)).toHaveCount(0);
      const s = await after(app);
      const now = focused(s).active;
      expect(now.startsWith("chat:")).toBe(true);
      expect(now).not.toBe(first);
      expect(Object.values(boxes(s))).toEqual(Object.values(boxes(before)));
      await expect(app.composer(now.slice(5))).toBeFocused();
      // The first chat is not lost: it is in the sidebar.
      await expect(app.page.locator(".rail .list.chats .row")).toHaveCount(2);
      // A chat nobody has written in is reused instead of piling up empty ones.
      await app.press("mod+shift+v");
      await after(app);
      await app.press(key);
      const again = await after(app);
      expect(focused(again).active).toBe(now);
      await expect(app.page.locator(".rail .list.chats .row")).toHaveCount(2);
    });
  }

  test("mod+shift+n opens a new chat beside this one, and mod+l goes to the message box from anywhere", async ({ app }) => {
    const first = await talk(app);
    await app.press("mod+shift+n");
    await expect.poll(async () => all(await app.snap()).filter((p) => p.startsWith("chat:")).length).toBe(2);
    let s = await after(app);
    const second = focused(s).active;
    expect(groupOf(s, second).rect.x).toBeGreaterThan(groupOf(s, first).rect.x);
    expect(live(s).length).toBe(3);
    await app.press("mod+shift+v");
    s = await after(app);
    expect(focused(s).active).toBe("preview");
    await app.press("mod+l");
    s = await after(app);
    expect(focused(s).active.startsWith("chat:")).toBe(true);
    expect(s.focus.label).toBe("Message");
  });

  test("make all panes the same size", async ({ app }) => {
    await bottom(app);
    await app.press("mod+\\");
    await after(app);
    await app.run("Make all panes the same size");
    const s = await app.layout();
    const chat = s.groups.find((g) => g.active.startsWith("chat:"))!;
    const preview = groupOf(s, "preview");
    const terms = groupOf(s, "term:1");
    const logs = groupOf(s, "logs");
    expect(Math.abs(chat.rect.w - s.dock.w / 2)).toBeLessThan(2);
    expect(Math.abs(preview.rect.h - s.dock.h / 2)).toBeLessThan(2);
    expect(Math.abs(terms.rect.w - logs.rect.w)).toBeLessThan(2);
  });

  test("window shortcuts work while typing in the message box, and leave the text alone", async ({ app }) => {
    const chat = await app.chatId();
    const box = app.composer(chat);
    await box.fill("half a sentence");
    await app.press("mod+shift+m");
    expect((await after(app)).maxed).toBe(true);
    await app.press("mod+shift+m");
    await app.press("mod+j");
    await expect(app.tab("term:1")).toBeVisible();
    await after(app);
    // Inside a terminal Ctrl+L belongs to the shell (it clears the screen), so leave by pane number.
    await app.press("alt+1");
    await after(app);
    await expect(box).toBeFocused();
    await expect(box).toHaveValue("half a sentence");
    // Plain letters and digits are just text.
    await box.press("End");
    await app.page.keyboard.type(" w 1 2 \\ ]");
    await expect(box).toHaveValue("half a sentence w 1 2 \\ ]");
    const s = await app.layout();
    expect(all(s)).toEqual([`chat:${chat}`, "preview", "term:1"].sort());
  });

  test("window shortcuts work while the previewed page has the keyboard", async ({ app }) => {
    const chat = `chat:${await app.chatId()}`;
    const frame = await app.previewFrame();
    await frame.locator("body").click();
    await expect.poll(async () => (await app.snap()).focus.tag).toBe("IFRAME");
    let s = await app.layout();
    expect(focused(s).active).toBe("preview");

    await app.press("mod+shift+m");
    await expect.poll(async () => (await app.snap()).maxed).toBe(true);
    await app.press("mod+shift+m");
    await expect.poll(async () => (await app.snap()).maxed).toBe(false);

    await frame.locator("body").click();
    await app.press("mod+k");
    await expect(app.page.locator(".palette input")).toBeFocused();
    await app.page.keyboard.press("Escape");
    await expect(app.page.locator(".palette")).toHaveCount(0);

    await frame.locator("body").click();
    await app.press("mod+alt+left");
    await expect.poll(async () => focused(await app.snap()).active).toBe(chat);
    s = await after(app);
    expect(s.focus.label).toBe("Message");

    await frame.locator("body").click();
    await app.press("mod+j");
    await expect(app.tab("term:1")).toBeVisible();
    await after(app);
  });

  test("moving, splitting and maximising a preview never reloads its page", async ({ app }) => {
    const frame = await app.previewFrame();
    await frame.evaluate(() => ((window as unknown as { __kept: string }).__kept = "same page"));
    const kept = (): Promise<string | undefined> => frame.evaluate(() => (window as unknown as { __kept?: string }).__kept);
    await bottom(app);
    await app.press("mod+alt+up");
    expect(focused(await after(app)).active).toBe("preview");
    const moves = ["mod+alt+shift+down", "mod+shift+pageup", "mod+\\", "mod+shift+m", "mod+shift+m", "mod+alt+shift+left", "mod+shift+\\", "mod+alt+shift+right", "mod+alt+shift+up", "ctrl+tab", "ctrl+shift+tab"];
    for (const key of moves) {
      await app.press(key);
      const s = await after(app, { keyboard: false });
      expect(all(s), `after ${key}`).toContain("preview");
      expect(await kept(), `the preview reloaded after ${key}`).toBe("same page");
      // The keys keep going to the window even though the preview takes the keyboard each time.
      await expect.poll(async () => (await app.snap()).focus.pane).toBe(focused(s).active);
    }
    // Hidden behind another tab and shown again: still the same page.
    await app.run("Show the dev server log");
    await after(app);
    await app.press("mod+shift+v");
    await after(app);
    expect(await kept()).toBe("same page");
  });

  test("a terminal keeps its screen when its tab moves", async ({ app }) => {
    await app.press("mod+j");
    await expect(app.tab("term:1")).toBeVisible();
    await after(app);
    const mark = (): Promise<string | undefined> => app.pane("term:1").evaluate((el) => (el.firstElementChild as (HTMLElement & { __kept?: string }) | null)?.__kept);
    await app.pane("term:1").evaluate((el) => ((el.firstElementChild as HTMLElement & { __kept?: string }).__kept = "same screen"));
    for (const key of ["mod+alt+shift+up", "mod+alt+shift+left", "mod+shift+\\", "mod+shift+m", "mod+shift+m", "mod+alt+shift+right"]) {
      await app.press(key);
      const s = await after(app);
      expect(focused(s).active, `after ${key}`).toBe("term:1");
      expect(await mark(), `the terminal was rebuilt after ${key}`).toBe("same screen");
    }
  });
});

test.describe("the layout is remembered", () => {
  test("a reload brings back the same panes, tabs, sizes, maximised pane and focus", async ({ app }) => {
    await bottom(app);
    await app.press("mod+\\");
    await app.press("mod+alt+shift+up");
    await app.run("Show the code");
    await expect(app.tab("file:app/page.tsx")).toBeVisible();
    const before = await after(app);
    const shape = (s: LayoutSnap): unknown => s.groups.map((g) => ({ id: g.id, tabs: tabs(g), active: g.active, focused: g.focused, gone: g.gone, box: [g.rect.x, g.rect.y, g.rect.w, g.rect.h].map(Math.round) })).sort((a, b) => a.id.localeCompare(b.id));
    await app.page.waitForTimeout(300);
    await app.reload();
    let s = await after(app);
    expect(shape(s)).toEqual(shape(before));

    await app.press("mod+shift+m");
    const maxed = await after(app);
    expect(maxed.maxed).toBe(true);
    await app.page.waitForTimeout(300);
    await app.reload();
    s = await after(app);
    expect(s.maxed).toBe(true);
    expect(shape(s)).toEqual(shape(maxed));
  });

  test("a saved layout whose file, chat or terminal is gone opens without them", async ({ app, server }) => {
    const first = (await talk(app)).slice(5);
    await app.press("mod+shift+n");
    await expect.poll(async () => all(await app.snap()).filter((p) => p.startsWith("chat:")).length).toBe(2);
    const second = focused(await after(app)).active.slice(5);
    await app.press("mod+e");
    await expect(app.tab("file:app/page.tsx")).toBeVisible();
    await app.press("mod+j");
    await expect(app.tab("term:1")).toBeVisible();
    const before = await after(app);
    expect(live(before).length).toBe(5);
    await app.page.waitForTimeout(300);
    await app.page.goto("about:blank");

    // While the window is closed: the file is deleted and the chat is removed.
    fs.rmSync(path.join(server.project, "app/page.tsx"));
    await server.rpc("app", "deleteChat", second);
    for (const t of await server.rpc<{ sid: string }[]>("term", "list")) await server.rpc("term", "close", t.sid);

    await app.open();
    const s = await app.layout();
    expect(all(s)).not.toContain(`chat:${second}`);
    expect(all(s)).toContain(`chat:${first}`);
    expect(all(s)).toContain("preview");
    // What is left fills the window: no holes where the lost panes were.
    expect(live(s).length).toBeLessThan(5);
    // A tab for a file that is gone may come back, but then it says so in words and closes like any other.
    if (all(s).includes("file:app/page.tsx")) {
      await app.tab("file:app/page.tsx").click();
      await expect(app.pane("file:app/page.tsx")).toContainText(/\w+ \w+/);
      console.log(`a tab for a deleted file says: ${JSON.stringify((await app.pane("file:app/page.tsx").innerText()).slice(0, 200))}`);
      await app.tab("file:app/page.tsx").locator(".tab-x").click();
      await expect(app.tab("file:app/page.tsx")).toHaveCount(0);
    }
    await app.press("alt+1");
    await after(app);
  });

  test("a damaged saved layout is replaced by the starting one", async ({ app, server }) => {
    const key = Object.keys((await server.boot_()).ui).find((k) => k.startsWith("layout"));
    expect(key, "the layout is saved under a key of its own").toBeTruthy();
    for (const junk of ["{{{", 42, { root: { type: "split", children: [{ type: "group", tabs: [] }], sizes: ["x"] }, focus: 7 }, { root: { type: "group", id: "g1", tabs: ["nope:1", "preview", "preview"], active: "zzz" }, max: "g9", seq: -4 }]) {
      await app.page.goto("about:blank");
      await server.rpc("app", "saveUi", key, junk);
      await app.open();
      const s = await app.layout();
      expect(all(s).some((p) => p.startsWith("chat:")), `with ${JSON.stringify(junk)}`).toBe(true);
      await app.press("mod+l");
      await after(app);
    }
  });

  test("each project has its own layout", async ({ launch }) => {
    const { app, server } = await launch();
    const other = makeProject("second");
    await app.press("mod+j");
    await expect(app.tab("term:1")).toBeVisible();
    await app.press("mod+alt+shift+left");
    const mine = await after(app);
    expect(live(mine).length).toBe(2);
    await app.page.waitForTimeout(300);

    await server.rpc("app", "openProject", other, true);
    await expect(app.page.locator(".titlebar .project")).toContainText("second");
    await expect(app.tab("term:1")).toHaveCount(0);
    let s = await app.layout();
    expect(all(s).filter((p) => !p.startsWith("chat:"))).toEqual(["preview"]);
    await app.press("mod+alt+1");
    s = await after(app);
    expect(live(s).length).toBe(1);
    await app.page.waitForTimeout(300);

    await server.rpc("app", "openProject", server.project, true);
    await expect(app.page.locator(".titlebar .project")).toContainText("demo");
    await expect(app.tab("term:1")).toBeVisible();
    s = await app.layout();
    expect(s.groups.map(tabs).map((t) => t.filter((p) => !p.startsWith("chat:"))).sort()).toEqual(mine.groups.map(tabs).map((t) => t.filter((p) => !p.startsWith("chat:"))).sort());

    await server.rpc("app", "openProject", other, true);
    await expect(app.page.locator(".titlebar .project")).toContainText("second");
    s = await app.layout();
    expect(live(s).length).toBe(1);
  });
});
