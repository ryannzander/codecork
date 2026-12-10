/**
 * The window system by mouse: clicking, closing, dragging tabs to strips and edges, dragging the
 * lines between panes, and the right-click menu. As with the keyboard, the whole layout is read back
 * from the DOM and checked after every operation — and during a drag, while the hint is showing.
 */
import { expect, layoutProblems, test, type AppPage, type Box, type GroupSnap, type LayoutSnap } from "./harness";
import { after, all, bottom, boxes, focused, groupOf, keyboardIn, live, tabs } from "./windows";

const TAB_H = 38;
const mid = (b: Box): { x: number; y: number } => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });

/** The part of a group under its tab strip. */
const body = (g: GroupSnap): Box => ({ x: g.rect.x, y: g.rect.y + TAB_H, w: g.rect.w, h: g.rect.h - TAB_H });

/** A point well inside one side of a group's body, or its middle. */
function spot(g: GroupSnap, zone: "left" | "right" | "up" | "down" | "center"): { x: number; y: number } {
  const b = body(g);
  if (zone === "left") return { x: b.x + b.w * 0.08, y: b.y + b.h * 0.5 };
  if (zone === "right") return { x: b.x + b.w * 0.92, y: b.y + b.h * 0.5 };
  if (zone === "up") return { x: b.x + b.w * 0.5, y: b.y + b.h * 0.08 };
  if (zone === "down") return { x: b.x + b.w * 0.5, y: b.y + b.h * 0.92 };
  return mid(b);
}

/** Picks a tab up and carries it to a point, without letting go. Returns what the dock looks like mid-drag. */
async function carry(app: AppPage, pane: string, to: { x: number; y: number }): Promise<LayoutSnap> {
  const from = mid((await app.tab(pane).boundingBox().then((b) => ({ x: b!.x, y: b!.y, w: b!.width, h: b!.height }))) as Box);
  const mouse = app.page.mouse;
  await mouse.move(from.x, from.y);
  await mouse.down();
  await mouse.move(from.x + 4, from.y + 9, { steps: 2 });
  await mouse.move(to.x, to.y, { steps: 6 });
  // One more event at the same place, as a real hand would send.
  await mouse.move(to.x, to.y);
  // The hint glides to its place; read it once it has stopped.
  let s = await app.snap();
  for (let same = 0, tries = 0; same < 2 && tries < 60; tries++) {
    await app.page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(null))));
    const next = await app.snap();
    same = JSON.stringify(next.hint) === JSON.stringify(s.hint) ? same + 1 : 0;
    s = next;
  }
  expect(layoutProblems(s, { midDrag: true }), "the layout during the drag").toEqual([]);
  return s;
}

const near = (a: number, b: number, eps = 2): boolean => Math.abs(a - b) <= eps;
const sameBox = (a: Box, b: Box, eps = 2): boolean => near(a.x, b.x, eps) && near(a.y, b.y, eps) && near(a.w, b.w, eps) && near(a.h, b.h, eps);

test.describe("windows by mouse", () => {
  test("clicking a tab shows it and gives its pane the keyboard", async ({ app }) => {
    const chat = `chat:${await app.chatId()}`;
    await bottom(app);
    await app.tab("term:1").click();
    let s = await after(app);
    expect(focused(s).active).toBe("term:1");
    expect(tabs(focused(s))).toEqual(["term:1", "term:2", "logs"]);
    await app.tab("preview").click();
    s = await after(app);
    expect(focused(s).active).toBe("preview");
    await app.tab(chat).click();
    s = await after(app);
    expect(focused(s).active).toBe(chat);
    expect(s.focus.label).toBe("Message");
    // The tab that was showing in the group that lost focus is still the one showing there.
    expect(groupOf(s, "term:1").active).toBe("term:1");
  });

  test("clicking inside a pane focuses its group", async ({ app }) => {
    const chat = `chat:${await app.chatId()}`;
    await app.pane("preview").locator(".pbar").click({ position: { x: 200, y: 8 } });
    let s = await app.layout();
    expect(focused(s).active).toBe("preview");
    await app.pane(chat).locator(".thread").click();
    s = await app.layout();
    expect(focused(s).active).toBe(chat);
    // Clicking into the previewed page itself counts too, though the click never reaches the window.
    const frame = await app.previewFrame();
    await frame.locator("body").click();
    await expect.poll(async () => focused(await app.snap()).active).toBe("preview");
    await app.layout();
  });

  test("the close button closes its tab, also one that is not in front, without showing it first", async ({ app }) => {
    await bottom(app);
    // Tabs show their close button on hover.
    await app.tab("term:1").hover();
    await app.tab("term:1").locator(".tab-x").click();
    await expect(app.tab("term:1")).toHaveCount(0);
    let s = await after(app);
    expect(tabs(focused(s))).toEqual(["term:2", "logs"]);
    expect(focused(s).active).toBe("logs");
    await app.tab("logs").locator(".tab-x").click();
    s = await after(app);
    expect(tabs(focused(s))).toEqual(["term:2"]);
    await app.tab("term:2").locator(".tab-x").click();
    s = await after(app);
    expect(live(s).length).toBe(2);
    expect(all(s).filter((p) => !p.startsWith("chat:"))).toEqual(["preview"]);
  });

  test("a middle click closes a tab", async ({ app }) => {
    await bottom(app);
    await app.tab("term:2").click({ button: "middle" });
    await expect(app.tab("term:2")).toHaveCount(0);
    let s = await after(app);
    expect(tabs(groupOf(s, "logs"))).toEqual(["term:1", "logs"]);
    await app.tab("preview").click({ button: "middle" });
    await expect(app.tab("preview")).toHaveCount(0);
    s = await after(app);
    expect(all(s)).not.toContain("preview");
    // A middle click elsewhere in the strip closes nothing, and the keyboard stays in that pane.
    await app.group(groupOf(s, "logs").id).locator(".tab-fill").click({ button: "middle" });
    s = await after(app);
    expect(tabs(groupOf(s, "logs"))).toEqual(["term:1", "logs"]);
    expect(focused(s).active).toBe("logs");
    // So does a plain click on the empty part of a strip: the pane comes forward with the keyboard in it.
    await app.group(s.groups.find((g) => g.active.startsWith("chat:"))!.id).locator(".tab-fill").click();
    s = await after(app);
    expect(s.focus.label).toBe("Message");
    await app.group(groupOf(s, "logs").id).locator(".tab-fill").click();
    s = await after(app);
    expect(focused(s).active).toBe("logs");
  });

  test("closing the tab of the only chat by mouse leaves a chat to type into", async ({ app }) => {
    const chat = `chat:${await app.chatId()}`;
    await app.tab(chat).hover();
    await app.tab(chat).locator(".tab-x").click();
    await expect(app.page.locator(".toast", { hasText: "The last chat stays open" })).toBeVisible();
    let s = await app.layout();
    expect(all(s)).toContain(chat);
    // The same by middle click and from the tab's menu: there is always somewhere to type.
    await app.tab(chat).click({ button: "middle" });
    await app.tab(chat).click({ button: "right" });
    await app.page.locator(".menu .item", { hasText: /^Close$/ }).click();
    s = await app.layout();
    expect(all(s)).toContain(chat);
    await app.tab("preview").click({ button: "middle" });
    await expect(app.tab("preview")).toHaveCount(0);
    s = await after(app);
    expect(all(s)).toEqual([chat]);
  });

  test("a double click on the tab strip maximises the pane, and another restores it", async ({ app }) => {
    const before = await app.layout();
    const preview = groupOf(before, "preview");
    await app.group(preview.id).locator(".tab-fill").dblclick();
    let s = await after(app);
    expect(s.maxed).toBe(true);
    expect(live(s)[0]!.id).toBe(preview.id);
    await app.group(preview.id).locator(".tab-fill").dblclick();
    s = await after(app);
    expect(s.maxed).toBe(false);
    expect(boxes(s)).toEqual(boxes(before));
    // On the tab itself too.
    await app.tab("preview").dblclick();
    s = await after(app);
    expect(s.maxed).toBe(true);
    await app.tab("preview").dblclick();
    s = await after(app);
    expect(s.maxed).toBe(false);
    // A double click on the close button closes; it does not maximise.
    await app.press("mod+j");
    await expect(app.tab("term:1")).toBeVisible();
    await after(app);
    await app.tab("term:1").locator(".tab-x").dblclick();
    s = await app.layout();
    expect(s.maxed).toBe(false);
    expect(all(s)).not.toContain("term:1");
  });

  test("the maximise button in the strip toggles, and is not offered when there is only one pane", async ({ app }) => {
    const before = await app.layout();
    const chat = focused(before);
    const button = app.group(chat.id).locator(".tab-actions button");
    await expect(button).toHaveAttribute("aria-label", "Maximise");
    await button.click();
    let s = await after(app);
    expect(s.maxed).toBe(true);
    await expect(button).toHaveAttribute("aria-label", "Restore");
    await button.click();
    s = await after(app);
    expect(s.maxed).toBe(false);
    await app.press("mod+alt+1");
    s = await after(app);
    expect(live(s).length).toBe(1);
    await expect(app.page.locator(".dock .tab-actions button")).toHaveCount(0);
  });

  for (const zone of ["left", "right", "up", "down"] as const) {
    test(`dragging a tab to the ${zone} side of a pane shows where it will land and splits there`, async ({ app }) => {
      const start = await bottom(app);
      const target = groupOf(start, "preview");
      const mid_ = await carry(app, "logs", spot(target, zone));
      // The hint covers the half the tab will take.
      const b = body(target);
      const want: Box =
        zone === "left" ? { x: b.x, y: b.y, w: b.w / 2, h: b.h } : zone === "right" ? { x: b.x + b.w / 2, y: b.y, w: b.w / 2, h: b.h } : zone === "up" ? { x: b.x, y: b.y, w: b.w, h: b.h / 2 } : { x: b.x, y: b.y + b.h / 2, w: b.w, h: b.h / 2 };
      expect(mid_.hint, "the drop hint").not.toBeNull();
      expect(sameBox(mid_.hint!, want, 3), `hint at ${JSON.stringify(mid_.hint)}, wanted ${JSON.stringify(want)}`).toBe(true);
      expect(mid_.ghosts).toBe(1);
      await expect(app.page.locator(".tab-ghost")).toContainText("Dev server");
      // Nothing has moved yet.
      expect(boxes(mid_)).toEqual(boxes(start));

      await app.page.mouse.up();
      const s = await after(app);
      const made = groupOf(s, "logs");
      const preview = groupOf(s, "preview");
      expect(tabs(made)).toEqual(["logs"]);
      expect(made.focused).toBe(true);
      expect(tabs(groupOf(s, "term:1"))).toEqual(["term:1", "term:2"]);
      if (zone === "left") expect(made.rect.x + made.rect.w).toBeLessThanOrEqual(preview.rect.x + 1);
      if (zone === "right") expect(made.rect.x).toBeGreaterThanOrEqual(preview.rect.x + preview.rect.w - 1);
      if (zone === "up") expect(made.rect.y + made.rect.h).toBeLessThanOrEqual(preview.rect.y + 1);
      if (zone === "down") expect(made.rect.y).toBeGreaterThanOrEqual(preview.rect.y + preview.rect.h - 1);
      // Together they take the room the preview had.
      const horizontal = zone === "left" || zone === "right";
      expect(near(horizontal ? made.rect.w + preview.rect.w : made.rect.h + preview.rect.h, horizontal ? target.rect.w : target.rect.h, 3)).toBe(true);
    });
  }

  test("dragging a tab onto the middle of another pane adds it there as a tab", async ({ app }) => {
    const chat = `chat:${await app.chatId()}`;
    const start = await bottom(app);
    const target = groupOf(start, chat);
    const mid_ = await carry(app, "term:2", spot(target, "center"));
    expect(sameBox(mid_.hint!, body(target), 3)).toBe(true);
    await app.page.mouse.up();
    const s = await after(app);
    expect(tabs(groupOf(s, chat))).toEqual([chat, "term:2"]);
    expect(focused(s).active).toBe("term:2");
    expect(tabs(groupOf(s, "term:1"))).toEqual(["term:1", "logs"]);
  });

  test("dragging a tab along a strip shows a line between tabs and drops it exactly there", async ({ app }) => {
    const start = await bottom(app);
    const strip = groupOf(start, "logs");
    const first = strip.tabs[0]!.rect;
    // Onto the left half of the first tab: before it.
    let mid_ = await carry(app, "logs", { x: first.x + first.w * 0.25, y: first.y + first.h / 2 });
    expect(mid_.hint).not.toBeNull();
    expect(mid_.hint!.w).toBeLessThanOrEqual(3);
    expect(near(mid_.hint!.x, first.x, 3)).toBe(true);
    await app.page.mouse.up();
    let s = await after(app);
    expect(tabs(groupOf(s, "logs"))).toEqual(["logs", "term:1", "term:2"]);
    expect(focused(s).active).toBe("logs");

    // From another pane into the middle of this strip.
    const second = groupOf(s, "logs").tabs[1]!.rect;
    mid_ = await carry(app, "preview", { x: second.x + second.w * 0.75, y: second.y + second.h / 2 });
    expect(mid_.hint!.w).toBeLessThanOrEqual(3);
    await app.page.mouse.up();
    s = await after(app);
    expect(tabs(groupOf(s, "logs"))).toEqual(["logs", "term:1", "preview", "term:2"]);
    expect(focused(s).active).toBe("preview");

    // Onto the empty end of the strip: last.
    const g = groupOf(s, "logs");
    mid_ = await carry(app, "logs", { x: g.rect.x + g.rect.w - 80, y: g.rect.y + TAB_H / 2 });
    await app.page.mouse.up();
    s = await after(app);
    expect(tabs(groupOf(s, "logs"))).toEqual(["term:1", "preview", "term:2", "logs"]);
  });

  test("Escape cancels a drag, and so does letting go outside the panes", async ({ app }) => {
    const start = await bottom(app);
    const target = groupOf(start, "preview");
    let mid_ = await carry(app, "logs", spot(target, "left"));
    expect(mid_.hint).not.toBeNull();
    await app.page.keyboard.press("Escape");
    let s = await app.snap();
    expect(s.hint).toBeNull();
    expect(s.ghosts).toBe(0);
    await app.page.mouse.up();
    s = await after(app);
    expect(boxes(s)).toEqual(boxes(start));
    expect(tabs(groupOf(s, "logs"))).toEqual(["term:1", "term:2", "logs"]);
    // Escape during a drag must not also do what Escape does elsewhere (stop a turn, close something).
    expect(all(s)).toEqual(all(start));

    // Over the sidebar there is nowhere to drop: the hint goes away and nothing moves.
    mid_ = await carry(app, "logs", { x: 60, y: 300 });
    expect(mid_.hint).toBeNull();
    expect(mid_.ghosts).toBe(1);
    await app.page.mouse.up();
    s = await after(app);
    expect(boxes(s)).toEqual(boxes(start));

    // Leaving the window altogether and letting go there.
    await carry(app, "term:1", { x: 700, y: 400 });
    await app.page.mouse.move(-20, -20);
    await app.page.mouse.up();
    s = await app.layout();
    expect(s.ghosts).toBe(0);
  });

  test("a click that wobbles a few pixels is a click, not a drag", async ({ app }) => {
    const start = await bottom(app);
    const box = groupOf(start, "term:1").tabs[0]!.rect;
    await app.page.mouse.move(box.x + 20, box.y + 15);
    await app.page.mouse.down();
    await app.page.mouse.move(box.x + 22, box.y + 17);
    const s = await app.snap();
    expect(s.ghosts).toBe(0);
    expect(s.dragging).toBe(false);
    await app.page.mouse.up();
    const done = await after(app);
    expect(focused(done).active).toBe("term:1");
    expect(boxes(done)).toEqual(boxes(start));
  });

  test("a pane's only tab cannot be split against itself, but can go to another pane", async ({ app }) => {
    const chat = `chat:${await app.chatId()}`;
    const start = await app.layout();
    const own = groupOf(start, "preview");
    const mid_ = await carry(app, "preview", spot(own, "left"));
    // Over its own pane the hint shows the whole pane: dropping changes nothing.
    expect(sameBox(mid_.hint!, body(own), 3)).toBe(true);
    await app.page.mouse.up();
    let s = await after(app, { keyboard: false });
    expect(boxes(s)).toEqual(boxes(start));

    await carry(app, "preview", spot(groupOf(s, chat), "down"));
    await app.page.mouse.up();
    s = await after(app, { keyboard: false });
    expect(live(s).length).toBe(2);
    expect(groupOf(s, "preview").rect.y).toBeGreaterThan(groupOf(s, chat).rect.y + 100);
    expect(near(groupOf(s, "preview").rect.w, s.dock.w)).toBe(true);
  });

  test("dragging the preview's tab around never reloads its page, and the pointer is not lost over it", async ({ app }) => {
    const chat = `chat:${await app.chatId()}`;
    const frame = await app.previewFrame();
    await frame.evaluate(() => ((window as unknown as { __kept: string }).__kept = "same page"));
    const kept = (): Promise<string | undefined> => frame.evaluate(() => (window as unknown as { __kept?: string }).__kept);
    let s = await bottom(app);
    // Over the previewed page itself the drag keeps tracking (the page must not swallow the pointer).
    let mid_ = await carry(app, "logs", spot(groupOf(s, "preview"), "center"));
    expect(mid_.hint).not.toBeNull();
    await app.page.mouse.up();
    s = await after(app);
    expect(tabs(groupOf(s, "preview"))).toEqual(["preview", "logs"]);
    expect(await kept()).toBe("same page");

    for (const [target, zone] of [
      [chat, "left"],
      ["term:1", "center"],
      [chat, "up"],
      ["logs", "right"],
    ] as const) {
      mid_ = await carry(app, "preview", spot(groupOf(s, target), zone));
      expect(mid_.hint, `hint over ${target} ${zone}`).not.toBeNull();
      await app.page.mouse.up();
      s = await after(app, { keyboard: false });
      expect(focused(s).active).toBe("preview");
      expect(await kept(), `the preview reloaded after dropping on ${target} ${zone}`).toBe("same page");
    }
  });

  test("dragging the line between two panes resizes them, down to a smallest size and no further", async ({ app }) => {
    const chat = `chat:${await app.chatId()}`;
    const start = await app.layout();
    expect(start.sashes.length).toBe(1);
    const sash = start.sashes[0]!;
    const from = mid(sash.rect);
    const mouse = app.page.mouse;

    await mouse.move(from.x, from.y);
    await mouse.down();
    await mouse.move(from.x + 120, from.y, { steps: 4 });
    let s = await app.snap();
    expect(near(groupOf(s, chat).rect.w, groupOf(start, chat).rect.w + 120, 3)).toBe(true);
    await mouse.up();
    s = await app.layout();
    expect(near(groupOf(s, chat).rect.w, groupOf(start, chat).rect.w + 120, 3)).toBe(true);
    expect(near(groupOf(s, "preview").rect.w, groupOf(start, "preview").rect.w - 120, 3)).toBe(true);

    // All the way left: the chat keeps a usable width.
    let at = mid(s.sashes[0]!.rect);
    await mouse.move(at.x, at.y);
    await mouse.down();
    await mouse.move(s.dock.x - 200, at.y, { steps: 6 });
    await mouse.up();
    s = await app.layout();
    expect(groupOf(s, chat).rect.w).toBeGreaterThanOrEqual(149);
    expect(groupOf(s, chat).rect.w).toBeLessThan(160);

    // All the way right: so does the preview.
    at = mid(s.sashes[0]!.rect);
    await mouse.move(at.x, at.y);
    await mouse.down();
    await mouse.move(s.dock.x + s.dock.w + 300, at.y, { steps: 6 });
    await mouse.up();
    s = await app.layout();
    expect(groupOf(s, "preview").rect.w).toBeGreaterThanOrEqual(149);
    expect(groupOf(s, "preview").rect.w).toBeLessThan(160);

    // A double click on the line shares the room equally again.
    at = mid(s.sashes[0]!.rect);
    await mouse.dblclick(at.x, at.y);
    s = await app.layout();
    expect(near(groupOf(s, chat).rect.w, s.dock.w / 2, 2)).toBe(true);
  });

  test("resizing keeps every nested pane usable, in both directions", async ({ app }) => {
    await bottom(app);
    await app.press("mod+\\");
    let s = await after(app);
    // chat | preview over (terminals | log). Squeeze the right column as far as it goes.
    const column = s.sashes.filter((x) => x.dir === "row").sort((a, b) => a.rect.x - b.rect.x)[0]!;
    let at = mid(column.rect);
    const mouse = app.page.mouse;
    await mouse.move(at.x, at.y - 200);
    await mouse.down();
    await mouse.move(s.dock.x + s.dock.w + 200, at.y - 200, { steps: 8 });
    await mouse.up();
    s = await app.layout();
    expect(groupOf(s, "term:1").rect.w).toBeGreaterThanOrEqual(149);
    expect(groupOf(s, "logs").rect.w).toBeGreaterThanOrEqual(149);

    // The line under the preview, all the way up and all the way down.
    const row = s.sashes.find((x) => x.dir === "col")!;
    at = mid(row.rect);
    await mouse.move(at.x, at.y);
    await mouse.down();
    await mouse.move(at.x, s.dock.y - 300, { steps: 8 });
    await mouse.up();
    s = await app.layout();
    expect(groupOf(s, "preview").rect.h).toBeGreaterThanOrEqual(109);
    at = mid(s.sashes.find((x) => x.dir === "col")!.rect);
    await mouse.move(at.x, at.y);
    await mouse.down();
    await mouse.move(at.x, s.dock.y + s.dock.h + 300, { steps: 8 });
    await mouse.up();
    s = await app.layout();
    expect(groupOf(s, "term:1").rect.h).toBeGreaterThanOrEqual(109);
  });

  test("the right-click menu of a tab: close, close others, split, maximise", async ({ app }) => {
    const start = await bottom(app);
    const item = (label: string) => app.page.locator(".menu .item", { has: app.page.locator(".label", { hasText: new RegExp(`^${label}$`) }) });

    await app.tab("term:2").click({ button: "right" });
    await expect(app.page.locator(".menu")).toBeVisible();
    for (const label of ["Close", "Close others", "Split right", "Split down", "Maximise"]) await expect(item(label)).toBeEnabled();
    await item("Split right").click();
    let s = await after(app);
    expect(tabs(groupOf(s, "term:2"))).toEqual(["term:2"]);
    expect(groupOf(s, "term:2").rect.x).toBeGreaterThan(groupOf(s, "term:1").rect.x);
    expect(focused(s).active).toBe("term:2");

    // Alone in its pane there is nothing to split off and nothing else to close.
    await app.tab("term:2").click({ button: "right" });
    await expect(item("Split right")).toBeDisabled();
    await expect(item("Split down")).toBeDisabled();
    await expect(item("Close others")).toBeDisabled();
    await item("Maximise").click();
    s = await after(app);
    expect(s.maxed).toBe(true);
    await app.tab("term:2").click({ button: "right" });
    await item("Restore").click();
    s = await after(app);
    expect(s.maxed).toBe(false);

    await app.tab("logs").click({ button: "right" });
    await item("Split down").click();
    s = await after(app);
    expect(groupOf(s, "logs").rect.y).toBeGreaterThan(groupOf(s, "term:1").rect.y);

    await app.tab("term:2").click({ button: "right" });
    await item("Close").click();
    await expect(app.tab("term:2")).toHaveCount(0);
    s = await after(app, { keyboard: false });
    expect(all(s)).not.toContain("term:2");

    // Close others, from a strip with three tabs.
    await app.press("mod+alt+2");
    await after(app);
    await bottom(app);
    await app.tab("term:2").click({ button: "right" });
    await item("Close others").click();
    await expect(app.tab("term:1")).toHaveCount(0);
    await expect(app.tab("logs")).toHaveCount(0);
    s = await after(app, { keyboard: false });
    expect(tabs(groupOf(s, "term:2"))).toEqual(["term:2"]);
    expect(live(s).length).toBe(live(start).length);

    // Escape closes the menu, changes nothing, and the keyboard is in the pane whose tab was pressed.
    await app.tab("preview").click({ button: "right" });
    await expect(app.page.locator(".menu")).toBeVisible();
    await app.page.keyboard.press("Escape");
    await expect(app.page.locator(".menu")).toHaveCount(0);
    s = await after(app);
    expect(focused(s).active).toBe("preview");
  });

  test("when there is no room for another pane the tab stays put and the window says why", async ({ app }) => {
    await app.page.setViewportSize({ width: 820, height: 420 });
    await app.layout({ minSize: false });
    await bottom(app);
    let s = await app.layout();
    // Keep splitting the log off and adding terminals until the window refuses.
    let refused = false;
    for (let i = 0; i < 8 && !refused; i++) {
      const before = live(s).length;
      await app.press("mod+shift+j");
      await expect(app.tab(`term:${i + 3}`)).toBeVisible();
      await app.press("mod+\\");
      s = await app.layout();
      refused = live(s).length === before;
    }
    expect(refused, "the window should run out of room on a small screen").toBe(true);
    await expect(app.page.locator(".toast", { hasText: /no room/i }).first()).toBeVisible();
    for (const g of live(s)) {
      expect(g.rect.w).toBeGreaterThanOrEqual(149);
      expect(g.rect.h).toBeGreaterThanOrEqual(109);
    }
    await keyboardIn(app, focused(s).active);
  });

  test("making the window smaller never leaves a pane too thin to use", async ({ app }) => {
    await bottom(app);
    await app.press("mod+\\");
    await after(app);
    // Squeeze the log column, then shrink the window: the minimum is kept by taking room from the others.
    for (const size of [
      { width: 1100, height: 700 },
      { width: 900, height: 560 },
      { width: 1440, height: 900 },
      { width: 860, height: 600 },
    ]) {
      await app.page.setViewportSize(size);
      const s = await app.layout();
      expect(live(s).length).toBe(4);
    }
  });
});
