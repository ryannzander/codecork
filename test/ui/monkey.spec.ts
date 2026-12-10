/**
 * A monkey at the window system: hundreds of random keyboard and mouse operations in a row, the whole
 * layout checked from the DOM after every one. Each run is driven by a seed that is printed, so a
 * failure can be played again exactly:
 *
 *   MONKEY_SEEDS=12345 MONKEY_OPS=500 npm run test:ui -- monkey
 */
import { describeLayout, expect, layoutProblems, test, type AppPage, type Box, type GroupSnap, type LayoutSnap, type TabSnap } from "./harness";
import { all, focused, live, tabs } from "./windows";

const SEEDS = (process.env.MONKEY_SEEDS ?? "20261210,7,424242")
  .split(",")
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isFinite(n));
const OPS = Number(process.env.MONKEY_OPS ?? 500);
const TAB_H = 38;

/** A small seeded generator (mulberry32): the same seed gives the same run. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Monkey {
  app: AppPage;
  rand: () => number;
  pick<T>(list: readonly T[]): T;
  /** What the dock looked like before this operation. */
  s: LayoutSnap;
}

type Op = (m: Monkey) => Promise<string | null>;

const mid = (b: Box): { x: number; y: number } => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
const SIDES = ["left", "right", "up", "down"] as const;

/** Tabs that can be pointed at: in a group that is showing, and not scrolled out of its strip. */
function reachable(s: LayoutSnap): { g: GroupSnap; t: TabSnap }[] {
  return live(s).flatMap((g) => g.tabs.filter((t) => t.rect.w > 8 && t.rect.x >= g.rect.x - 1 && t.rect.x + t.rect.w <= g.rect.x + g.rect.w - 30).map((t) => ({ g, t })));
}

const key =
  (...combos: string[]): Op =>
  async (m) => {
    const combo = m.pick(combos);
    await m.app.press(combo);
    return `press ${combo}`;
  };

const palette =
  (title: string): Op =>
  async (m) => {
    await m.app.run(title);
    return `run "${title}"`;
  };

const clickTab: Op = async (m) => {
  const all_ = reachable(m.s);
  if (!all_.length) return null;
  const { t } = m.pick(all_);
  await m.app.page.mouse.click(t.rect.x + t.rect.w / 2 - 6, t.rect.y + t.rect.h / 2);
  return `click tab ${t.pane}`;
};

const middleClickTab: Op = async (m) => {
  const all_ = reachable(m.s);
  if (!all_.length) return null;
  const { t } = m.pick(all_);
  await m.app.page.mouse.click(t.rect.x + t.rect.w / 2 - 6, t.rect.y + t.rect.h / 2, { button: "middle" });
  return `middle-click tab ${t.pane}`;
};

const closeButton: Op = async (m) => {
  const all_ = reachable(m.s);
  if (!all_.length) return null;
  const { t } = m.pick(all_);
  await m.app.tab(t.pane).hover();
  await m.app.tab(t.pane).locator(".tab-x").click();
  return `close button of ${t.pane}`;
};

const doubleClickStrip: Op = async (m) => {
  const g = m.pick(live(m.s));
  await m.app.page.mouse.dblclick(g.rect.x + g.rect.w - 60, g.rect.y + TAB_H / 2);
  return `double-click the strip of ${g.id}`;
};

const maxButton: Op = async (m) => {
  const g = m.pick(live(m.s));
  const button = m.app.group(g.id).locator(".tab-actions button");
  if ((await button.count()) === 0) return null;
  await button.click();
  return `maximise button of ${g.id}`;
};

const dragTab: Op = async (m) => {
  const from = reachable(m.s);
  if (!from.length) return null;
  const { t } = m.pick(from);
  const target = m.pick(live(m.s));
  const zone = m.pick(["left", "right", "up", "down", "center", "strip", "strip"] as const);
  const b = { x: target.rect.x, y: target.rect.y + TAB_H, w: target.rect.w, h: target.rect.h - TAB_H };
  const to =
    zone === "strip"
      ? { x: target.rect.x + 10 + m.rand() * (target.rect.w - 20), y: target.rect.y + TAB_H / 2 }
      : zone === "left"
        ? { x: b.x + b.w * 0.1, y: b.y + b.h * 0.5 }
        : zone === "right"
          ? { x: b.x + b.w * 0.9, y: b.y + b.h * 0.5 }
          : zone === "up"
            ? { x: b.x + b.w * 0.5, y: b.y + b.h * 0.1 }
            : zone === "down"
              ? { x: b.x + b.w * 0.5, y: b.y + b.h * 0.9 }
              : mid(b);
  const cancel = m.rand() < 0.15;
  const mouse = m.app.page.mouse;
  const start = { x: t.rect.x + t.rect.w / 2 - 6, y: t.rect.y + t.rect.h / 2 };
  await mouse.move(start.x, start.y);
  await mouse.down();
  await mouse.move(start.x + 5, start.y + 9, { steps: 2 });
  await mouse.move(to.x, to.y, { steps: 4 });
  await mouse.move(to.x, to.y);
  const during = await m.app.snap();
  if (during.ghosts !== 1) throw new Error(`dragging ${t.pane}: ${during.ghosts} ghosts while the tab is held`);
  if (!during.hint) throw new Error(`dragging ${t.pane} over ${target.id} (${zone}): no drop hint`);
  if (cancel) await m.app.page.keyboard.press("Escape");
  await mouse.up();
  return `drag ${t.pane} to ${target.id} ${zone}${cancel ? ", then Escape" : ""}`;
};

const dragSash: Op = async (m) => {
  if (!m.s.sashes.length) return null;
  const sash = m.pick(m.s.sashes);
  const at = mid(sash.rect);
  const by = Math.round((m.rand() - 0.5) * 900);
  const mouse = m.app.page.mouse;
  await mouse.move(at.x, at.y);
  await mouse.down();
  await mouse.move(sash.dir === "row" ? at.x + by : at.x, sash.dir === "row" ? at.y : at.y + by, { steps: 3 });
  await mouse.up();
  return `drag a ${sash.dir === "row" ? "vertical" : "horizontal"} line by ${by}`;
};

const doubleClickSash: Op = async (m) => {
  if (!m.s.sashes.length) return null;
  const at = mid(m.pick(m.s.sashes).rect);
  await m.app.page.mouse.dblclick(at.x, at.y);
  return "double-click a line";
};

const tabMenu: Op = async (m) => {
  const all_ = reachable(m.s);
  if (!all_.length) return null;
  const { t } = m.pick(all_);
  await m.app.page.mouse.click(t.rect.x + t.rect.w / 2 - 6, t.rect.y + t.rect.h / 2, { button: "right" });
  const menu = m.app.page.locator(".menu");
  await expect(menu).toBeVisible();
  const label = m.pick(["Close", "Close others", "Split right", "Split down", "Maximise", "Restore", "(escape)"]);
  const item = menu.locator(".item", { has: m.app.page.locator(".label", { hasText: new RegExp(`^${label}$`) }) });
  if (label === "(escape)" || (await item.count()) === 0 || (await item.isDisabled())) {
    await m.app.page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    return `menu of ${t.pane}, then Escape`;
  }
  await item.click();
  return `menu of ${t.pane}: ${label}`;
};

const newTerminal: Op = async (m) => {
  // The host allows a dozen terminals per project; stay well under it.
  if (all(m.s).filter((p) => p.startsWith("term:")).length >= 5) return null;
  await m.app.press("mod+shift+j");
  return "press mod+shift+j";
};

const clickPane: Op = async (m) => {
  const g = m.pick(live(m.s));
  // Just under the tab strip, where every kind of pane has something harmless (a toolbar edge or its text).
  await m.app.page.mouse.click(g.rect.x + g.rect.w / 2, g.rect.y + g.rect.h - 6);
  return `click inside ${g.active}`;
};

/** Each operation and how often it is tried, relative to the others. */
const OPERATIONS: [number, Op][] = [
  [6, key("ctrl+tab", "mod+shift+]", "alt+.")],
  [5, key("ctrl+shift+tab", "mod+shift+[", "alt+,")],
  [5, key("mod+w", "alt+w")],
  [4, key("mod+shift+m", "mod+shift+enter")],
  [5, key("mod+\\")],
  [5, key("mod+shift+\\")],
  [3, key("mod+shift+pageup")],
  [3, key("mod+shift+pagedown")],
  [8, key("mod+alt+left", "mod+alt+right", "mod+alt+up", "mod+alt+down")],
  [9, key("mod+alt+shift+left", "mod+alt+shift+right", "mod+alt+shift+up", "mod+alt+shift+down")],
  [6, key("mod+1", "mod+2", "mod+3", "mod+4", "mod+5", "alt+1", "alt+2", "alt+3", "alt+6", "alt+9")],
  [1, key("mod+alt+1")],
  [1, key("mod+alt+2")],
  [1, key("mod+alt+3")],
  [3, key("mod+shift+v")],
  [3, key("mod+j", "ctrl+`")],
  [4, newTerminal],
  [2, key("mod+e")],
  [2, key("mod+n", "alt+n", "mod+shift+n")],
  [2, key("mod+l")],
  [2, palette("Show the dev server log")],
  [1, palette("Make all panes the same size")],
  [1, palette("Reset the layout")],
  [6, clickTab],
  [3, middleClickTab],
  [3, closeButton],
  [3, doubleClickStrip],
  [2, maxButton],
  [12, dragTab],
  [5, dragSash],
  [1, doubleClickSash],
  [4, tabMenu],
  [3, clickPane],
];
const TOTAL = OPERATIONS.reduce((n, [w]) => n + w, 0);

/** The keyboard ends up in the pane that is in front (panes that load late take it a moment later). */
async function keyboardSettles(app: AppPage): Promise<void> {
  const deadline = Date.now() + 4000;
  let last: LayoutSnap | null = null;
  while (Date.now() < deadline) {
    last = await app.snap();
    if (last.focus.pane === focused(last).active) return;
    await app.page.waitForTimeout(25);
  }
  throw new Error(`the keyboard is not in the pane in front (${focused(last!).active}): it is on ${JSON.stringify(last!.focus)}`);
}

/** What must be the same after a reload. `known` leaves out tabs that were not there before (see below). */
const shape = (s: LayoutSnap, known?: Set<string>): unknown =>
  [...s.groups]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((g) => ({ id: g.id, tabs: tabs(g).filter((t) => !known || known.has(t)), active: g.active, focused: g.focused, gone: g.gone, box: [g.rect.x, g.rect.y, g.rect.w, g.rect.h].map((n) => Math.round(n / 2)) }));

test.describe("window monkey", () => {
  test.describe.configure({ mode: "parallel" });

  for (const seed of SEEDS) {
    test(`${OPS} random window operations, seed ${seed}`, async ({ app }) => {
      test.setTimeout(120_000 + OPS * 900);
      console.log(`monkey: seed ${seed}, ${OPS} operations (replay with MONKEY_SEEDS=${seed} MONKEY_OPS=${OPS})`);
      // Motion is tested elsewhere; here it only slows the monkey down.
      await app.page.emulateMedia({ reducedMotion: "reduce" });
      app.still = true;
      const rand = rng(seed);
      const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)]!;
      const done: string[] = [];
      const counts = new Map<string, number>();
      let s = await app.layout();
      const fail = (i: number, what: string): never => {
        throw new Error(`seed ${seed}, operation ${i + 1}: ${what}\n\nthe last operations:\n  ${done.slice(-15).join("\n  ")}\n\nthe layout before it:\n${describeLayout(s)}`);
      };

      for (let i = 0; i < OPS; i++) {
        let roll = rand() * TOTAL;
        const op = OPERATIONS.find(([w]) => (roll -= w) < 0)![1];
        let said: string | null = null;
        try {
          said = await op({ app, rand, pick, s });
        } catch (err) {
          done.push("(the operation itself failed)");
          fail(i, (err as Error).message);
        }
        if (said === null) {
          i--;
          continue;
        }
        done.push(`${i + 1}. ${said}`);
        const kind = said.replace(/ (tab|of|to|by|inside) .*$/, "").replace(/^press .*/, "press a shortcut");
        counts.set(kind, (counts.get(kind) ?? 0) + 1);

        // Nothing may be left open in front of the window.
        for (const sel of [".palette", ".menu", ".backdrop"]) {
          if (await app.page.locator(sel).count()) {
            await app.page.keyboard.press("Escape");
            await expect(app.page.locator(sel), `${sel} after "${said}"`).toHaveCount(0);
          }
        }
        let next: LayoutSnap;
        try {
          next = await app.layout();
          await keyboardSettles(app);
        } catch (err) {
          // Was that a moment in passing, or is the window stuck like this?
          await app.page.waitForTimeout(600);
          const later = await app.snap();
          const still = layoutProblems(later);
          const motion = await app.page.evaluate(() => ({ reduced: matchMedia("(prefers-reduced-motion: reduce)").matches, animate: !!document.querySelector(".dock.animate"), running: document.getAnimations().length }));
          fail(i, `${(err as Error).message}\n\nhalf a second later: ${still.length ? `still broken (${still.join("; ")})` : "sound again"}; focus on ${JSON.stringify(later.focus)}; ${JSON.stringify(motion)}\n${describeLayout(later)}`);
          return;
        }
        if (!all(next).some((p) => p.startsWith("chat:"))) fail(i, "there is no chat left to type into");
        const errors = app.unexpected();
        if (errors.length) fail(i, `the page reported an error:\n  ${errors.join("\n  ")}`);
        s = next;

        // Now and then: close the window and open it again. Everything must come back as it was.
        if ((i + 1) % 60 === 0) {
          await app.page.waitForTimeout(250);
          const before = await app.layout();
          await app.reload();
          const afterReload = await app.layout();
          try {
            // A terminal that was hidden with its shell still running gets its tab back when the window
            // reopens; that is meant. Nothing else may differ.
            const extra = all(afterReload).filter((p) => !all(before).includes(p));
            expect(extra.filter((p) => !p.startsWith("term:")), "tabs that appeared from nowhere").toEqual([]);
            expect(shape(afterReload, new Set(all(before)))).toEqual(shape(before));
            await keyboardSettles(app);
          } catch (err) {
            done.push(`${i + 1}b. reload`);
            fail(i, `the layout did not survive a reload: ${(err as Error).message}`);
          }
          s = afterReload;
        }
      }
      console.log(`monkey: seed ${seed} done — ${[...counts].map(([k, n]) => `${k} ×${n}`).join(", ")}`);
      console.log(`monkey: seed ${seed} ended with\n${describeLayout(s)}`);
    });
  }
});
