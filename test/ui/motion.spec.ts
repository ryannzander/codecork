/**
 * Motion: what leaves plays its exit and is then really gone, a change of mind half way is taken in
 * stride, nothing is laid out again while it moves, and "reduce motion" means things appear in place.
 * These run with animations on whatever the rest of the suite does (see playwright.config.ts).
 */
import { expect, script, test, type AppPage } from "./harness";

test.use({ contextOptions: { reducedMotion: "no-preference" } });

/** Things that must never outlive their exit: anything marked as leaving, and the stand-in copies. */
const DEAD = "[data-leaving], .tab.ghost, .row.ghost, .backdrop.ghost, .pane.ghost, .tab-ink, i.ink";

async function nothingLeftBehind(app: AppPage): Promise<void> {
  await app.rest();
  await expect(app.page.locator(DEAD)).toHaveCount(0);
  // Nothing keeps a layer of its own once it has stopped.
  const hinted = await app.page.evaluate(() => [...document.querySelectorAll<HTMLElement>(".group, .pane, .tab, .row, .popover, .toast")].filter((el) => getComputedStyle(el).willChange !== "auto").length);
  expect(hinted).toBe(0);
}

/** Does something in the page and reports, in the same breath, what is marked as leaving. */
function leavingAfter(app: AppPage, key: string): Promise<{ leaving: string[]; inert: boolean }> {
  return app.page.evaluate((k) => {
    (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
    const els = [...document.querySelectorAll<HTMLElement>("[data-leaving]")];
    return { leaving: els.map((el) => el.className), inert: els.every((el) => el.inert && el.getAttribute("aria-hidden") === "true") };
  }, key);
}

test.describe("motion", () => {
  test("the app says it is moving while it is, and comes to rest", async ({ app }) => {
    expect(await app.page.evaluate(() => document.documentElement.dataset.motion)).toBe("full");
    await app.rest();
    expect(await app.moving()).toBe(false);
    await app.press("mod+j");
    expect(await app.moving()).toBe(true);
    await app.rest();
    expect(await app.moving()).toBe(false);
  });

  test("a menu plays its exit, cannot be used meanwhile, and is then gone", async ({ app }) => {
    const page = app.page;
    await page.locator(".titlebar .project").click();
    await expect(page.locator(".popover")).toHaveCount(1);
    await app.rest();
    const after = await leavingAfter(app, "Escape");
    expect(after.leaving.some((c) => c.includes("popover"))).toBe(true);
    expect(after.inert).toBe(true);
    await expect(page.locator(".popover")).toHaveCount(0);
    await nothingLeftBehind(app);
  });

  test("a dialog plays its exit and is then gone", async ({ app }) => {
    const page = app.page;
    await app.press("mod+,");
    await expect(page.locator(".backdrop .dialog")).toHaveCount(1);
    await app.rest();
    const after = await leavingAfter(app, "Escape");
    expect(after.leaving.some((c) => c.includes("backdrop"))).toBe(true);
    expect(after.inert).toBe(true);
    await expect(page.locator(".backdrop")).toHaveCount(0);
    await nothingLeftBehind(app);
    // The keyboard is back where it was, not lost in the dialog that left.
    await expect(page.locator(".composer textarea").first()).toBeFocused();
  });

  test("the palette plays its exit and is then gone", async ({ app }) => {
    const page = app.page;
    await app.press("mod+k");
    await expect(page.locator(".palette")).toHaveCount(1);
    await page.locator(".palette input").fill("term");
    await app.rest();
    await page.keyboard.press("Escape");
    await expect(page.locator(".palette")).toHaveCount(0);
    await nothingLeftBehind(app);
  });

  test("a toast arrives, leaves, and is then gone", async ({ app }) => {
    const page = app.page;
    await page.locator(".dock .tab").first().click({ button: "right" });
    await page.locator(".menu .item", { hasText: "Copy as Markdown" }).click();
    await expect(page.locator(".toast:not([data-leaving])")).toHaveCount(1);
    await expect(page.locator(".toast")).toHaveCount(0, { timeout: 10_000 });
    await nothingLeftBehind(app);
  });

  test("a closed pane leaves as a picture of itself and is then gone", async ({ app }) => {
    const page = app.page;
    await app.press("mod+j");
    const open = await app.layout();
    expect(open.groups.some((g) => g.active.startsWith("term"))).toBe(true);
    await app.press("mod+j");
    // On its way out: a copy that nothing can find by the pane it was, dead to the pointer and the keyboard.
    const leaving = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>(".dock [data-leaving]")].map((el) => ({ pane: el.dataset.pane ?? null, inert: el.inert })));
    expect(leaving.length).toBeGreaterThan(0);
    expect(leaving.every((l) => l.pane === null && l.inert)).toBe(true);
    const closed = await app.layout();
    expect(closed.groups.some((g) => g.active.startsWith("term"))).toBe(false);
    await nothingLeftBehind(app);
    expect(await page.locator(".dock-panes > .pane").count()).toBe(closed.panes.length);
    expect(await page.locator(".dock-frames > .group").count()).toBe(closed.groups.length);
  });

  test("a closed tab and a closed chat row leave no copy behind", async ({ app }) => {
    const page = app.page;
    await app.press("mod+e");
    await app.layout();
    const tabs = await page.locator(".dock .tab").count();
    await app.press("mod+w");
    await app.layout();
    await nothingLeftBehind(app);
    await expect(page.locator(".dock .tab")).toHaveCount(tabs - 1);

    const first = await app.send("FAKE:chat-plain a chat to remove");
    await app.idle(first);
    await app.press("mod+n");
    await expect(page.locator(".rail .list.chats .row")).toHaveCount(2);
    await page.locator(".rail .list.chats .row", { hasText: "a chat to remove" }).click({ button: "right" });
    await page.locator(".menu .item", { hasText: "Delete" }).click();
    await page.locator(".dialog button.danger").click();
    await expect(page.locator(".rail .list.chats .row:not(.ghost)")).toHaveCount(1);
    await nothingLeftBehind(app);
    await expect(page.locator(".rail .list.chats > *")).toHaveCount(1);
  });

  test("open, close, open again before anything has finished", async ({ app }) => {
    const page = app.page;
    // A pane.
    await app.press("mod+j");
    await app.press("mod+j");
    await app.press("mod+j");
    const s = await app.layout();
    expect(s.groups.filter((g) => g.active.startsWith("term"))).toHaveLength(1);
    await nothingLeftBehind(app);
    expect(await page.locator(".dock-panes > .pane").count()).toBe(s.panes.length);
    await app.press("mod+j");
    await app.press("mod+j");
    await app.press("mod+j");
    expect((await app.layout()).groups.some((g) => g.active.startsWith("term"))).toBe(false);
    await nothingLeftBehind(app);

    // A pane that fills the window, and gives it back, and fills it again.
    await app.press("mod+shift+m");
    await app.press("mod+shift+m");
    await app.press("mod+shift+m");
    expect((await app.layout()).maxed).toBe(true);
    await app.press("mod+shift+m");
    expect((await app.layout()).maxed).toBe(false);
    await nothingLeftBehind(app);
    // Every pane is back at full strength, none left half faded.
    const faint = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>(".dock .group, .dock .pane.active")].filter((el) => getComputedStyle(el).opacity !== "1" || getComputedStyle(el).visibility !== "visible").length);
    expect(faint).toBe(0);

    // A menu.
    const project = page.locator(".titlebar .project");
    await project.click();
    await expect(page.locator(".popover")).toHaveCount(1);
    // Closed and opened again in the same breath: the one fading out gives way, so there are never two.
    const together = await page.evaluate(() => {
      (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      const leaving = document.querySelectorAll(".popover[data-leaving]").length;
      document.querySelector<HTMLElement>(".titlebar .project")!.click();
      return { leaving, menus: document.querySelectorAll(".popover").length, open: document.querySelectorAll(".popover:not([data-leaving])").length };
    });
    expect(together).toEqual({ leaving: 1, menus: 1, open: 1 });
    await app.rest();
    await expect(page.locator(".popover")).toHaveCount(1);
    await expect(page.locator(".popover")).toHaveCSS("opacity", "1");
    await page.keyboard.press("Escape");

    // A dialog.
    await app.press("mod+,");
    await page.keyboard.press("Escape");
    await app.press("mod+,");
    await expect(page.locator(".backdrop:not([data-leaving])")).toHaveCount(1);
    await app.rest();
    await expect(page.locator(".backdrop")).toHaveCount(1);
    await expect(page.locator(".backdrop .dialog")).toHaveCSS("opacity", "1");
    await page.keyboard.press("Escape");
    await nothingLeftBehind(app);

    // The sidebar.
    await app.press("mod+b");
    await app.press("mod+b");
    await app.press("mod+b");
    await app.rest();
    await expect(page.locator(".rail")).not.toBeInViewport();
    await app.press("mod+b");
    await app.rest();
    await expect(page.locator(".rail")).toBeInViewport();
    await app.layout();
  });

  test("a pane is laid out once and then only carried: nothing is measured again while it moves", async ({ app }) => {
    const page = app.page;
    await app.rest();
    for (const combo of ["mod+j", "mod+j", "mod+shift+m", "mod+shift+m"]) {
      await app.press(combo);
      // Every frame from the first to the last: the same boxes in the layout, only transforms differ.
      const frames = await page.evaluate(async () => {
        const read = (): string =>
          [...document.querySelectorAll<HTMLElement>(".dock-frames > .group:not([data-leaving]), .dock-panes > .pane.active:not([data-leaving])")].map((el) => [el.offsetLeft, el.offsetTop, el.offsetWidth, el.offsetHeight].join(",")).join(" ");
        const seen: string[] = [];
        const motion = (window as unknown as { __motion: { busy(): boolean } }).__motion;
        for (let i = 0; i < 120; i++) {
          seen.push(read());
          if (!motion.busy()) break;
          await new Promise((r) => requestAnimationFrame(() => r(null)));
        }
        return seen;
      });
      expect(frames.length, combo).toBeGreaterThan(2);
      expect(new Set(frames).size, `${combo}: ${[...new Set(frames)].join(" | ")}`).toBe(1);
    }
  });

  test("the first frame is simply there: entrances wait for the window to be up", async ({ app }) => {
    const page = app.page;
    await page.addInitScript(() => {
      // What is moving at the moment the page calls itself ready.
      const w = window as unknown as { __atReady?: string[] };
      const look = (): void => {
        if (document.documentElement?.classList.contains("ready")) {
          w.__atReady = document
            .getAnimations()
            .filter((a) => a.effect?.getComputedTiming().iterations !== Infinity)
            .map((a) => `${((a.effect as KeyframeEffect).target as Element | null)?.className} ${(a as CSSAnimation).animationName ?? (a as CSSTransition).transitionProperty ?? a.id}`)
            // The message box taking the keyboard changes the colour of its border; that is not something arriving.
            .filter((name) => !name.endsWith("color"));
        } else requestAnimationFrame(look);
      };
      look();
    });
    await app.reload();
    expect(await page.evaluate(() => (window as unknown as { __atReady?: string[] }).__atReady)).toEqual([]);
    await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains("live"))).toBe(true);
    // Typing is not held up by anything.
    await page.keyboard.type("hello");
    await expect(page.locator(".composer textarea").first()).toHaveValue("hello");
  });
});

test("an arrival happens once: its mark comes off, and a pane that comes back replays nothing inside it", async ({ app }) => {
  const page = app.page;
  const id = await app.send(script([{ say: "An answer." }], "hello"));
  // While it is arriving it is marked...
  await expect(app.chat(id).locator(".user")).toHaveCount(1);
  await app.idle(id);
  await app.rest();
  // ...and afterwards it is not, or it would arrive again every time its tab came back to the front.
  await expect(page.locator(".fresh, [data-new]")).toHaveCount(0);

  // What moves inside any pane, apart from the pane itself being carried.
  const inside = (): Promise<string[]> =>
    page.evaluate(() =>
      document
        .getAnimations()
        .filter((a) => a.effect?.getComputedTiming().iterations !== Infinity)
        .map((a) => (a.effect as KeyframeEffect).target as Element | null)
        .filter((el): el is Element => !!el && !!el.closest(".dock-panes > .pane") && !el.matches(".dock-panes > .pane"))
        .map((el) => el.className),
    );
  // Covered by a pane that fills the window, and uncovered again: the hint over the preview and the
  // rest of what is in the covered pane do not make their entrance a second time.
  await app.press("mod+shift+m");
  expect(await app.moving()).toBe(true);
  expect(await inside()).toEqual([]);
  await app.rest();
  await app.press("mod+shift+m");
  expect(await app.moving()).toBe(true);
  expect(await inside()).toEqual([]);
  await app.rest();
  await nothingLeftBehind(app);
});

// A reply is redrawn whole when it ends. Drawn a frame earlier with all its text, the new copy used to
// be a short placeholder for one frame: the thread shrank, lost its place at the end and stayed at the top.
async function repliesThenEnds(app: AppPage): Promise<void> {
  const long = Array.from({ length: 60 }, (_v, i) => `Line ${i} of a long answer.`).join("\n\n");
  const id = await app.send(script([{ say: long }, { sleep: 120 }], "redrawn"));
  await app.idle(id);
  const thread = app.chat(id).locator(".thread");
  const gap = (): Promise<number> => thread.evaluate((t) => Math.round(t.scrollHeight - t.scrollTop - t.clientHeight));
  expect(await thread.evaluate((t) => t.scrollHeight - t.clientHeight)).toBeGreaterThan(500);
  await expect.poll(gap).toBeLessThanOrEqual(2);
  await app.rest();
  expect(await gap()).toBeLessThanOrEqual(2);
  await expect(app.chat(id).locator(".jump")).toBeHidden();
}

test("a row that is redrawn while it arrives goes on arriving, and rows make room before it shows", async ({ app }) => {
  const page = app.page;
  // The entrance is stretched so that the test cannot miss it, however busy the machine is.
  await page.addStyleTag({ content: ".frow[data-new] { animation-duration: 4s !important; }" });
  await page.locator('.rail-switch button[title="Files"]').click();
  const folder = page.locator(".frow", { hasText: "app" }).first();
  await expect(folder).toBeVisible();
  await app.rest();
  await folder.click();
  const arriving = page.locator(".frow[data-new]");
  await expect(arriving).not.toHaveCount(0);
  // It holds back while the rows below it get out of its way.
  const held = await arriving.first().evaluate((row) => ({ delay: parseFloat(getComputedStyle(row).animationDelay), fill: getComputedStyle(row).animationFillMode }));
  expect(held.delay).toBeGreaterThan(0);
  expect(held.fill).toBe("backwards");

  const progress = (): Promise<number> =>
    arriving.first().evaluate((row) => Number(row.getAnimations().find((a) => a instanceof CSSAnimation)?.currentTime ?? -1));
  await expect.poll(progress).toBeGreaterThan(300);
  const result = await page.evaluate(async () => {
    const first = (): HTMLElement => document.querySelector<HTMLElement>(".frow[data-new]")!;
    const before = first();
    const title = before.title;
    const was = Number(before.getAnimations().find((a) => a instanceof CSSAnimation)!.currentTime);
    // Scrolling draws the rows again.
    document.querySelector(".ftree")!.dispatchEvent(new Event("scroll"));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(null))));
    const after = [...document.querySelectorAll<HTMLElement>(".frow")].find((row) => row.title === title)!;
    const entrance = after.getAnimations().find((a) => a instanceof CSSAnimation);
    return { redrawn: after !== before, marked: after.dataset.new !== undefined, was, now: Number(entrance?.currentTime ?? -1) };
  });
  expect(result.redrawn).toBe(true);
  expect(result.marked).toBe(true);
  expect(result.now).toBeGreaterThanOrEqual(result.was);
});

test("a long reply that is redrawn when it ends leaves the thread at its end", async ({ app }) => {
  await repliesThenEnds(app);
});

test.describe("reduced motion", () => {
  test.use({ contextOptions: { reducedMotion: "reduce" } });

  test("a long reply that is redrawn when it ends leaves the thread at its end", async ({ app }) => {
    await repliesThenEnds(app);
  });

  test("with the system asking for less motion, things appear and go in place", async ({ app }) => {
    const page = app.page;
    expect(await page.evaluate(() => document.documentElement.dataset.motion)).toBe("reduce");
    const moving = (): Promise<number> => page.evaluate(() => document.querySelectorAll("[data-leaving], .tab.ghost, .row.ghost, .backdrop.ghost").length + document.getAnimations().filter((a) => a.id === "codecork-move").length);
    await app.press("mod+j");
    expect(await moving()).toBe(0);
    await app.press("mod+j");
    expect(await moving()).toBe(0);
    await app.press("mod+shift+m");
    expect(await moving()).toBe(0);
    await app.press("mod+shift+m");
    await app.layout();
    // A menu is gone the moment it is closed.
    await page.locator(".titlebar .project").click();
    await expect(page.locator(".popover")).toHaveCount(1);
    const left = await page.evaluate(() => {
      (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      return document.querySelectorAll(".popover").length;
    });
    expect(left).toBe(0);
    // Nothing takes longer than a blink to arrive.
    await app.press("mod+,");
    const longest = await page.evaluate(() => Math.max(0, ...document.getAnimations().filter((a) => a.effect?.getComputedTiming().iterations !== Infinity).map((a) => Number(a.effect?.getComputedTiming().endTime ?? 0))));
    expect(longest).toBeLessThanOrEqual(100);
    await page.keyboard.press("Escape");
    await expect(page.locator(".backdrop")).toHaveCount(0);
  });

  test("the setting overrides the system, both ways", async ({ app }) => {
    const page = app.page;
    const motion = (): Promise<string | undefined> => page.evaluate(() => document.documentElement.dataset.motion);
    const choose = async (value: string): Promise<void> => {
      await app.press("mod+,");
      await page.locator('select[data-key="reduceMotion"]').selectOption(value);
      await page.keyboard.press("Escape");
      await expect(page.locator(".backdrop")).toHaveCount(0);
    };
    expect(await motion()).toBe("reduce");
    await choose("off");
    await expect.poll(motion).toBe("full");
    expect(await page.evaluate(() => (window as unknown as { __motion: { reduced(): boolean } }).__motion.reduced())).toBe(false);
    await app.press("mod+j");
    expect(await app.moving()).toBe(true);
    await app.rest();
    await app.press("mod+j");
    await app.layout();

    await page.emulateMedia({ reducedMotion: "no-preference" });
    await choose("on");
    await expect.poll(motion).toBe("reduce");
    await choose("system");
    await expect.poll(motion).toBe("full");
    // It follows the system as the system changes, without a reload.
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect.poll(motion).toBe("reduce");
    // And it is remembered.
    await choose("off");
    await app.reload();
    expect(await motion()).toBe("full");
  });
});
