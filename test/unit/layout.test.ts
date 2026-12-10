/**
 * The window layout tree: every operation, by example and against thousands of
 * generated sequences. Whatever people do to their tabs and splits, the layout
 * has to stay a layout: each pane once, no empty groups, sizes that add up,
 * focus on something that exists, and a saved copy that reads back the same.
 */
import { describe, expect, it } from "vitest";
import * as tree from "../../src/shell/layout/tree";
import type { Group, Layout, Node, Rect, Side, Split, Zone } from "../../src/shell/layout/tree";
import { fc } from "../fixtures/prop";

const EPS = 1e-9;
const SIDES: Side[] = ["left", "right", "up", "down"];
const ZONES: Zone[] = ["left", "right", "up", "down", "center"];
const POOL = Array.from({ length: 14 }, (_v, i) => `p${i}`);

// ---- helpers --------------------------------------------------------------------

/** Freezes a layout all the way down, so an operation that edits its input throws. */
function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) freeze(v);
  }
  return value;
}

function nodes(l: Layout): Node[] {
  const out: Node[] = [];
  const walk = (n: Node | null): void => {
    if (!n) return;
    out.push(n);
    if (n.type === "split") n.children.forEach(walk);
  };
  walk(l.root);
  return out;
}

const splits = (l: Layout): Split[] => nodes(l).filter((n): n is Split => n.type === "split");
const depthOf = (n: Node | null): number => (!n ? 0 : n.type === "group" ? 1 : 1 + Math.max(...n.children.map(depthOf)));
const sorted = (list: string[]): string[] => [...list].sort();
const membership = (l: Layout): Record<string, string[]> => Object.fromEntries(tree.groups(l).map((g) => [g.id, g.tabs]));

/** Where every node sits, worked out here independently of `rects()`. */
function place(l: Layout): Map<string, Rect> {
  const out = new Map<string, Rect>();
  const walk = (n: Node, r: Rect): void => {
    out.set(n.id, r);
    if (n.type === "group") return;
    let at = 0;
    n.children.forEach((child, i) => {
      const size = n.sizes[i]!;
      walk(child, n.dir === "row" ? { x: r.x + at * r.w, y: r.y, w: size * r.w, h: r.h } : { x: r.x, y: r.y + at * r.h, w: r.w, h: size * r.h });
      at += size;
    });
  };
  if (l.root) walk(l.root, { x: 0, y: 0, w: 1, h: 1 });
  return out;
}

const near = (a: number, b: number, eps = 1e-7): boolean => Math.abs(a - b) <= eps;

/** Everything that must be true of a layout, whatever happened to it. */
function check(l: Layout): void {
  const all = tree.groups(l);
  const everyNode = nodes(l);

  // Ids are unique across groups and splits, and new ones will not collide.
  const ids = everyNode.map((n) => n.id);
  expect(new Set(ids).size, `duplicate node ids in ${JSON.stringify(ids)}`).toBe(ids.length);
  expect(Number.isSafeInteger(l.seq) && l.seq >= 1, `seq ${l.seq}`).toBe(true);
  for (const id of ids) {
    const n = Number(id.slice(1));
    if (/^[gs]\d+$/.test(id)) expect(n, `id ${id} could be handed out again (seq ${l.seq})`).toBeLessThan(l.seq);
  }

  // Every pane exactly once.
  const tabs = all.flatMap((g) => g.tabs);
  expect(new Set(tabs).size, `a pane appears twice: ${JSON.stringify(tabs)}`).toBe(tabs.length);
  expect(tree.panes(l)).toEqual(tabs);

  for (const g of all) {
    expect(g.tabs.length, `group ${g.id} is empty`).toBeGreaterThan(0);
    expect(g.tabs, `group ${g.id} shows a tab it does not have`).toContain(g.active);
    for (const t of g.tabs) expect(typeof t).toBe("string");
  }

  for (const s of splits(l)) {
    expect(s.children.length, `split ${s.id} has fewer than two children`).toBeGreaterThanOrEqual(2);
    expect(s.sizes.length, `split ${s.id} sizes`).toBe(s.children.length);
    for (const size of s.sizes) expect(Number.isFinite(size) && size > 0, `split ${s.id} has size ${size}`).toBe(true);
    expect(near(s.sizes.reduce((a, b) => a + b, 0), 1), `split ${s.id} sizes add up to ${s.sizes.reduce((a, b) => a + b, 0)}`).toBe(true);
    expect(["row", "col"]).toContain(s.dir);
    // A row inside a row would be the same thing as more columns.
    for (const c of s.children) if (c.type === "split") expect(c.dir, `split ${c.id} repeats its parent's direction`).not.toBe(s.dir);
  }

  // Focus and maximise always name a group that is there.
  if (all.length === 0) {
    expect(l.root).toBeNull();
    expect(l.focus).toBeNull();
    expect(l.max).toBeNull();
  } else {
    expect(all.map((g) => g.id), "focus names a group that is not there").toContain(l.focus);
    expect(tree.focused(l)?.id).toBe(l.focus);
    expect(tree.activePane(l)).toBe(tree.focused(l)!.active);
  }
  if (l.max !== null) {
    expect(all.map((g) => g.id), "max names a group that is not there").toContain(l.max);
    expect(all.length, "one group on its own cannot be maximised").toBeGreaterThan(1);
    // The keyboard never ends up in a group hidden behind the maximised one.
    expect(l.focus, "the focused group is hidden behind the maximised one").toBe(l.max);
  }

  // The groups tile the dock.
  const rects = tree.rects(l);
  expect(sorted([...rects.keys()])).toEqual(sorted(all.map((g) => g.id)));
  if (l.max !== null) {
    for (const [id, r] of rects) expect(r).toEqual(id === l.max ? { x: 0, y: 0, w: 1, h: 1 } : { x: 0, y: 0, w: 0, h: 0 });
    expect(tree.sashes(l)).toEqual([]);
  } else {
    const mine = place(l);
    let area = 0;
    const list = [...rects];
    for (const [id, r] of list) {
      const want = mine.get(id)!;
      expect(near(r.x, want.x) && near(r.y, want.y) && near(r.w, want.w) && near(r.h, want.h), `group ${id} is at ${JSON.stringify(r)}, expected ${JSON.stringify(want)}`).toBe(true);
      expect(r.w > 0 && r.h > 0, `group ${id} has no size`).toBe(true);
      expect(r.x >= -EPS && r.y >= -EPS && r.x + r.w <= 1 + 1e-7 && r.y + r.h <= 1 + 1e-7, `group ${id} leaves the dock`).toBe(true);
      area += r.w * r.h;
    }
    if (list.length) expect(near(area, 1, 1e-6), `groups cover ${area} of the dock`).toBe(true);
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) {
        const a = list[i]![1];
        const b = list[j]![1];
        const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
        const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
        expect(ox > 1e-7 && oy > 1e-7, `groups ${list[i]![0]} and ${list[j]![0]} overlap`).toBe(false);
      }
    }
    // One sash per boundary, exactly on it.
    const sashes = tree.sashes(l);
    const wanted = splits(l).flatMap((s) => s.children.slice(0, -1).map((_c, i) => `${s.id}:${i}`));
    expect(sorted(sashes.map((s) => `${s.split}:${s.index}`))).toEqual(sorted(wanted));
    for (const sash of sashes) {
      const s = splits(l).find((x) => x.id === sash.split)!;
      const sr = mine.get(s.id)!;
      const next = mine.get(s.children[sash.index + 1]!.id)!;
      expect(sash.dir).toBe(s.dir);
      expect(near(sash.span, s.dir === "row" ? sr.w : sr.h)).toBe(true);
      if (s.dir === "row") expect(near(sash.rect.x, next.x) && near(sash.rect.y, sr.y) && near(sash.rect.h, sr.h) && sash.rect.w === 0).toBe(true);
      else expect(near(sash.rect.y, next.y) && near(sash.rect.x, sr.x) && near(sash.rect.w, sr.w) && sash.rect.h === 0).toBe(true);
    }
  }

  // Exactly the showing tab of each group that is on screen is visible.
  for (const g of all) for (const t of g.tabs) expect(tree.visible(l, t)).toBe(g.active === t && (l.max === null || l.max === g.id));

  // Neighbours really are on that side, and nothing off the edge is reachable. (Panes thinner than a
  // thousandth of the dock only exist in damaged files; there is nothing to aim at.)
  const flat = tree.rects({ ...l, max: null });
  const aimable = [...flat.values()].every((r) => r.w > 1e-3 && r.h > 1e-3);
  for (const g of aimable ? all : []) {
    const from = flat.get(g.id)!;
    for (const side of SIDES) {
      const n = tree.neighbor(l, g.id, side);
      const atEdge = side === "left" ? from.x < 1e-6 : side === "right" ? from.x + from.w > 1 - 1e-6 : side === "up" ? from.y < 1e-6 : from.y + from.h > 1 - 1e-6;
      if (atEdge) expect(n, `group ${g.id} at the ${side} edge has a neighbour there`).toBeNull();
      else expect(n, `group ${g.id} has nothing to its ${side}`).not.toBeNull();
      if (n === null) continue;
      const to = flat.get(n)!;
      expect(n).not.toBe(g.id);
      if (side === "left") expect(to.x + to.w).toBeLessThanOrEqual(from.x + 1e-6);
      if (side === "right") expect(to.x).toBeGreaterThanOrEqual(from.x + from.w - 1e-6);
      if (side === "up") expect(to.y + to.h).toBeLessThanOrEqual(from.y + 1e-6);
      if (side === "down") expect(to.y).toBeGreaterThanOrEqual(from.y + from.h - 1e-6);
    }
  }

  // A saved copy reads back as the same layout.
  const back = tree.sanitize(JSON.parse(JSON.stringify(l)), () => true);
  expect(back).toEqual(l);
}

/** A layout built by hand: `row(group, col(group, group))`. */
let made = 0;
const G = (...tabs: string[]): Group => ({ type: "group", id: `g${++made}`, tabs, active: tabs[0]! });
const S = (dir: "row" | "col", children: Node[], sizes?: number[]): Split => ({ type: "split", id: `s${++made}`, dir, children, sizes: sizes ?? children.map(() => 1 / children.length) });
function L(root: Node | null, focus?: string): Layout {
  const l: Layout = { root, focus: null, max: null, seq: made + 1 };
  l.focus = focus ?? tree.groups(l)[0]?.id ?? null;
  return freeze(l);
}
const gid = (l: Layout, pane: string): string => tree.groupOf(l, pane)!.id;
const shape = (l: Layout): unknown => {
  const walk = (n: Node | null): unknown => (!n ? null : n.type === "group" ? n.tabs.join(",") : { [n.dir]: n.children.map(walk) });
  return walk(l.root);
};

/**
 * A property over many cases, in slices with a breath between them: one long
 * synchronous run would starve the test runner's own heartbeat.
 */
const SEED = process.env.FC_SEED ? Number(process.env.FC_SEED) : 20261210;
async function many<T extends [unknown, ...unknown[]]>(total: number, property: fc.IProperty<T>, slice = 200): Promise<void> {
  for (let done = 0; done < total; done += slice) {
    fc.assert(property, { numRuns: Math.min(slice, total - done), seed: SEED + done });
    await new Promise((r) => setTimeout(r, 0));
  }
}

// ---- by example -------------------------------------------------------------------

describe("layout: reading", () => {
  it("starts empty", () => {
    const l = tree.empty();
    expect(l).toEqual({ root: null, focus: null, max: null, seq: 1 });
    expect(tree.groups(l)).toEqual([]);
    expect(tree.panes(l)).toEqual([]);
    expect(tree.focused(l)).toBeUndefined();
    expect(tree.activePane(l)).toBeUndefined();
    expect(tree.rects(l).size).toBe(0);
    expect(tree.sashes(l)).toEqual([]);
    expect(tree.has(l, "a")).toBe(false);
    expect(tree.visible(l, "a")).toBe(false);
    expect(tree.findGroup(l, null)).toBeUndefined();
    expect(tree.neighbor(l, "g1", "left")).toBeNull();
    check(l);
  });

  it("gives each group its share of the dock", () => {
    const a = G("a");
    const b = G("b");
    const c = G("c");
    const l = L(S("row", [a, S("col", [b, c], [0.25, 0.75])], [0.4, 0.6]));
    const r = tree.rects(l);
    expect(r.get(a.id)).toEqual({ x: 0, y: 0, w: 0.4, h: 1 });
    expect(r.get(b.id)).toEqual({ x: 0.4, y: 0, w: 0.6, h: 0.25 });
    expect(r.get(c.id)).toEqual({ x: 0.4, y: 0.25, w: 0.6, h: 0.75 });
    const sashes = tree.sashes(l);
    expect(sashes).toHaveLength(2);
    expect(sashes.find((s) => s.dir === "row")).toMatchObject({ index: 0, rect: { x: 0.4, y: 0, w: 0, h: 1 }, span: 1 });
    expect(sashes.find((s) => s.dir === "col")).toMatchObject({ index: 0, rect: { x: 0.4, y: 0.25, w: 0.6, h: 0 }, span: 1 });
    check(l);
  });

  it("finds the neighbour that shares the most edge", () => {
    const a = G("a");
    const b = G("b");
    const c = G("c");
    const d = G("d");
    // a | b over c(wide) ; d under a
    const l = L(S("row", [S("col", [a, d], [0.7, 0.3]), S("col", [b, c], [0.2, 0.8])]));
    expect(tree.neighbor(l, a.id, "right")).toBe(c.id);
    expect(tree.neighbor(l, d.id, "right")).toBe(c.id);
    expect(tree.neighbor(l, b.id, "left")).toBe(a.id);
    expect(tree.neighbor(l, c.id, "left")).toBe(a.id);
    expect(tree.neighbor(l, a.id, "down")).toBe(d.id);
    expect(tree.neighbor(l, c.id, "up")).toBe(b.id);
    expect(tree.neighbor(l, a.id, "left")).toBeNull();
    expect(tree.neighbor(l, a.id, "up")).toBeNull();
    expect(tree.neighbor(l, "nope", "left")).toBeNull();
  });

  it("prefers the nearest group over a farther one with more shared edge", () => {
    const a = G("a");
    const b = G("b");
    const c = G("c");
    const l = L(S("row", [a, b, c]));
    expect(tree.neighbor(l, a.id, "right")).toBe(b.id);
    expect(tree.neighbor(l, c.id, "left")).toBe(b.id);
  });

  it("falls back to the first group when the focus is stale", () => {
    const a = G("a");
    const l = { root: a, focus: "gone", max: null, seq: 99 };
    expect(tree.focused(l)?.id).toBe(a.id);
    expect(tree.activePane(l)).toBe("a");
  });
});

describe("layout: open", () => {
  it("makes the first group", () => {
    const l = tree.open(tree.empty(), "a");
    expect(shape(l)).toBe("a");
    expect(l.focus).toBe(gid(l, "a"));
    check(l);
  });

  it("adds a tab after the active one and shows it", () => {
    let l = tree.open(tree.empty(), "a");
    l = tree.open(l, "b");
    l = tree.activate(l, "a");
    l = tree.open(l, "c");
    expect(shape(l)).toBe("a,c,b");
    expect(tree.activePane(l)).toBe("c");
    check(l);
  });

  it("puts a tab at the asked position, clamped", () => {
    let l = tree.open(tree.empty(), "a");
    l = tree.open(l, "b", { index: 0 });
    l = tree.open(l, "c", { index: 99 });
    l = tree.open(l, "d", { index: -5 });
    expect(shape(l)).toBe("d,b,a,c");
    check(l);
  });

  it("opens in the background without stealing the tab or the focus", () => {
    let l = tree.open(tree.empty(), "a");
    l = tree.open(l, "b", { zone: "right" });
    const focus = l.focus;
    l = tree.open(l, "c", { group: gid(l, "a"), background: true });
    expect(l.focus).toBe(focus);
    expect(tree.groupOf(l, "a")!.active).toBe("a");
    expect(tree.groupOf(l, "c")!.id).toBe(gid(l, "a"));
    l = tree.open(l, "d", { zone: "down", background: true });
    expect(l.focus).toBe(focus);
    check(l);
  });

  it("focuses a pane that is already open instead of opening it twice", () => {
    let l = tree.open(tree.empty(), "a");
    l = tree.open(l, "b", { zone: "right" });
    l = tree.open(l, "a", { zone: "down" });
    expect(tree.panes(l)).toEqual(["a", "b"]);
    expect(l.focus).toBe(gid(l, "a"));
    check(l);
  });

  it("splits on each side with the asked share", () => {
    for (const side of SIDES) {
      let l = tree.open(tree.empty(), "a");
      l = tree.open(l, "b", { zone: side, share: 0.3 });
      const before = side === "left" || side === "up";
      const root = l.root as Split;
      expect(root.dir).toBe(side === "left" || side === "right" ? "row" : "col");
      expect(tree.panes(l)).toEqual(before ? ["b", "a"] : ["a", "b"]);
      expect(root.sizes[before ? 0 : 1]).toBeCloseTo(0.3);
      expect(l.focus).toBe(gid(l, "b"));
      check(l);
    }
  });

  it("keeps a new split from being a sliver or the whole thing", () => {
    for (const share of [0, -1, 1, 5, 0.001]) {
      let l = tree.open(tree.empty(), "a");
      l = tree.open(l, "b", { zone: "right", share });
      const sizes = (l.root as Split).sizes;
      expect(Math.min(...sizes)).toBeGreaterThanOrEqual(0.1 - EPS);
      check(l);
    }
  });

  it("joins a split in the same direction rather than nesting", () => {
    let l = tree.open(tree.empty(), "a");
    l = tree.open(l, "b", { zone: "right" });
    l = tree.open(l, "c", { zone: "right" });
    l = tree.open(l, "d", { group: gid(l, "a"), zone: "left" });
    expect(shape(l)).toEqual({ row: ["d", "a", "b", "c"] });
    check(l);
  });

  it("opens beside the focused group when the asked group is gone", () => {
    let l = tree.open(tree.empty(), "a");
    l = tree.open(l, "b", { group: "nope" });
    expect(shape(l)).toBe("a,b");
    check(l);
  });

  it("leaves a maximised group when something opens elsewhere", () => {
    let l = tree.open(tree.empty(), "a");
    l = tree.open(l, "b", { zone: "right" });
    l = tree.toggleMax(l);
    expect(l.max).toBe(gid(l, "b"));
    const other = tree.open(l, "c", { group: gid(l, "a") });
    expect(other.max).toBeNull();
    const same = tree.open(l, "c");
    expect(same.max).toBe(gid(l, "b"));
    const split = tree.open(l, "c", { zone: "down" });
    expect(split.max).toBeNull();
    check(other);
    check(same);
    check(split);
  });

  it("opens at an outer edge of the whole dock", () => {
    let l = tree.open(tree.empty(), "a");
    l = tree.open(l, "b", { zone: "down" });
    l = tree.openAtEdge(l, "c", "left", 0.4);
    expect(shape(l)).toEqual({ row: ["c", { col: ["a", "b"] }] });
    expect((l.root as Split).sizes[0]).toBeCloseTo(0.4);
    expect(l.focus).toBe(gid(l, "c"));
    l = tree.openAtEdge(l, "d", "right");
    expect(shape(l)).toEqual({ row: ["c", { col: ["a", "b"] }, "d"] });
    l = tree.openAtEdge(l, "e", "down");
    l = tree.openAtEdge(l, "f", "up");
    expect((l.root as Split).dir).toBe("col");
    expect(tree.panes(l)[0]).toBe("f");
    expect(tree.panes(l).at(-1)).toBe("e");
    check(l);
    expect(tree.panes(tree.openAtEdge(l, "a", "left"))).toEqual(tree.panes(l));
    expect(shape(tree.openAtEdge(tree.empty(), "z", "left"))).toBe("z");
  });
});

describe("layout: close", () => {
  it("shows the tab that slides into the gap", () => {
    let l = tree.empty();
    for (const p of ["a", "b", "c"]) l = tree.open(l, p);
    l = tree.activate(l, "b");
    expect(tree.activePane(tree.close(l, "b"))).toBe("c");
    l = tree.activate(l, "c");
    expect(tree.activePane(tree.close(l, "c"))).toBe("b");
    expect(tree.activePane(tree.close(l, "a"))).toBe("c");
    check(tree.close(l, "a"));
  });

  it("removes the group with its last tab and hands the space back", () => {
    let l = tree.open(tree.empty(), "a");
    l = tree.open(l, "b", { zone: "right" });
    l = tree.open(l, "c", { zone: "down" });
    l = tree.close(l, "c");
    expect(shape(l)).toEqual({ row: ["a", "b"] });
    expect(l.focus).toBe(gid(l, "b"));
    l = tree.close(l, "b");
    expect(shape(l)).toBe("a");
    expect(l.focus).toBe(gid(l, "a"));
    l = tree.close(l, "a");
    expect(l).toMatchObject({ root: null, focus: null, max: null });
    check(l);
  });

  it("keeps the focus where it was when another group closes", () => {
    let l = tree.open(tree.empty(), "a");
    l = tree.open(l, "b", { zone: "right" });
    l = tree.open(l, "c", { zone: "right" });
    l = tree.focusGroup(l, gid(l, "a"));
    l = tree.close(l, "b");
    expect(l.focus).toBe(gid(l, "a"));
    check(l);
  });

  it("restores when the maximised group closes or is the only one left", () => {
    let l = tree.open(tree.empty(), "a");
    l = tree.open(l, "b", { zone: "right" });
    l = tree.toggleMax(l);
    expect(tree.close(l, "b").max).toBeNull();
    expect(tree.close(l, "a").max).toBeNull();
    check(tree.close(l, "a"));
  });

  it("closes everything a test matches", () => {
    let l = tree.empty();
    for (const p of ["chat:1", "preview", "file:a", "file:b"]) l = tree.open(l, p, { zone: p === "preview" ? "right" : "center" });
    l = tree.closeWhere(l, (p) => p.startsWith("file:"));
    expect(sorted(tree.panes(l))).toEqual(["chat:1", "preview"]);
    check(l);
    expect(tree.closeWhere(l, () => false)).toBe(l);
    expect(tree.closeWhere(l, () => true).root).toBeNull();
  });
});

describe("layout: moving", () => {
  const three = (): Layout => {
    let l = tree.empty();
    for (const p of ["a", "b", "c"]) l = tree.open(l, p);
    return tree.open(l, "x", { zone: "right" });
  };

  it("reorders within a group", () => {
    const l = three();
    const g = gid(l, "a");
    expect(tree.groupOf(tree.move(l, "a", g, "center", 3), "a")!.tabs).toEqual(["b", "c", "a"]);
    expect(tree.groupOf(tree.move(l, "c", g, "center", 0), "a")!.tabs).toEqual(["c", "a", "b"]);
    expect(tree.groupOf(tree.move(l, "a", g, "center", 2), "a")!.tabs).toEqual(["b", "a", "c"]);
    expect(tree.groupOf(tree.move(l, "b", g, "center", 1), "a")!.tabs).toEqual(["a", "b", "c"]);
    expect(tree.groupOf(tree.move(l, "b", g, "center", 2), "a")!.tabs).toEqual(["a", "b", "c"]);
    expect(tree.groupOf(tree.move(l, "a", g, "center"), "a")!.tabs).toEqual(["b", "c", "a"]);
    check(tree.move(l, "a", g, "center", 3));
  });

  it("moves to another group and takes the focus along", () => {
    let l = three();
    l = tree.activate(l, "b");
    const to = gid(l, "x");
    const moved = tree.move(l, "b", to, "center", 0);
    expect(tree.groupOf(moved, "b")!.tabs).toEqual(["b", "x"]);
    expect(tree.groupOf(moved, "a")!.tabs).toEqual(["a", "c"]);
    expect(tree.groupOf(moved, "a")!.active).toBe("c");
    expect(moved.focus).toBe(to);
    expect(tree.activePane(moved)).toBe("b");
    check(moved);
  });

  it("removes a group whose last tab moved away", () => {
    const l = three();
    const moved = tree.move(l, "x", gid(l, "a"), "center");
    expect(shape(moved)).toBe("a,b,c,x");
    check(moved);
  });

  it("splits a group with one of its tabs", () => {
    const l = three();
    for (const side of SIDES) {
      const moved = tree.move(l, "b", gid(l, "a"), side);
      expect(tree.groupOf(moved, "b")!.tabs).toEqual(["b"]);
      expect(tree.groupOf(moved, "a")!.tabs).toEqual(["a", "c"]);
      expect(moved.focus).toBe(gid(moved, "b"));
      expect(tree.neighbor(moved, gid(moved, "b"), side === "left" ? "right" : side === "right" ? "left" : side === "up" ? "down" : "up")).toBe(gid(moved, "a"));
      check(moved);
    }
  });

  it("does nothing when a group's only tab is split off itself", () => {
    const l = three();
    for (const side of SIDES) expect(tree.move(l, "x", gid(l, "x"), side)).toBe(l);
  });

  it("moves a group's only tab beside another group", () => {
    const l = three();
    const moved = tree.move(l, "x", gid(l, "a"), "down");
    expect(shape(moved)).toEqual({ col: ["a,b,c", "x"] });
    check(moved);
  });

  it("follows a tab that leaves a maximised group", () => {
    let l = three();
    l = tree.toggleMax(l, gid(l, "a"));
    const moved = tree.move(l, "b", gid(l, "x"), "center");
    expect(moved.focus).toBe(gid(moved, "b"));
    expect(moved.max).toBeNull();
    check(moved);
    const stayed = tree.move(l, "x", gid(l, "a"), "center");
    check(stayed);
  });

  it("moves one group over, or makes a group at the edge", () => {
    let l = three();
    l = tree.activate(l, "b");
    const right = tree.movePane(l, "b", "right");
    expect(tree.groupOf(right, "b")!.tabs).toEqual(["x", "b"]);
    check(right);
    const left = tree.movePane(l, "b", "left");
    expect(shape(left)).toEqual({ row: ["b", "a,c", "x"] });
    check(left);
    const down = tree.movePane(l, "b", "down");
    expect(shape(down)).toEqual({ row: [{ col: ["a,c", "b"] }, "x"] });
    check(down);
    // A group's only tab at the edge has nowhere further to go.
    expect(tree.movePane(l, "x", "right")).toBe(l);
    expect(tree.movePane(l, "x", "up")).toBe(l);
  });

  it("shifts a tab along its strip and stops at the ends", () => {
    const l = three();
    expect(tree.groupOf(tree.shiftTab(l, "a", 1), "a")!.tabs).toEqual(["b", "a", "c"]);
    expect(tree.groupOf(tree.shiftTab(l, "a", 5), "a")!.tabs).toEqual(["b", "c", "a"]);
    expect(tree.groupOf(tree.shiftTab(l, "c", -1), "a")!.tabs).toEqual(["a", "c", "b"]);
    expect(tree.shiftTab(l, "a", -1)).toBe(l);
    expect(tree.shiftTab(l, "c", 1)).toBe(l);
    expect(tree.shiftTab(l, "x", 1)).toBe(l);
    check(tree.shiftTab(l, "a", 1));
  });

  it("swaps one pane for another in place", () => {
    let l = three();
    l = tree.activate(l, "b");
    const swapped = tree.replace(l, "b", "z");
    expect(tree.groupOf(swapped, "z")!.tabs).toEqual(["a", "z", "c"]);
    expect(tree.activePane(swapped)).toBe("z");
    check(swapped);
    const merged = tree.replace(l, "b", "x");
    expect(tree.has(merged, "b")).toBe(false);
    expect(tree.activePane(merged)).toBe("x");
    check(merged);
    expect(tree.replace(l, "b", "b")).toBe(l);
    expect(tree.replace(l, "nope", "z")).toBe(l);
  });
});

describe("layout: focus", () => {
  const grid = (): Layout => {
    let l = tree.open(tree.empty(), "a");
    l = tree.open(l, "a2");
    l = tree.open(l, "b", { zone: "right" });
    l = tree.open(l, "c", { zone: "down" });
    return l;
  };

  it("activates a tab and its group", () => {
    const l = grid();
    const next = tree.activate(l, "a");
    expect(next.focus).toBe(gid(l, "a"));
    expect(tree.activePane(next)).toBe("a");
    expect(tree.activate(next, "a")).toBe(next);
    expect(tree.activate(l, "nope")).toBe(l);
    check(next);
  });

  it("cycles through the tabs of the focused group, wrapping", () => {
    let l = tree.empty();
    for (const p of ["a", "b", "c"]) l = tree.open(l, p);
    expect(tree.activePane(tree.cycle(l, 1))).toBe("a");
    expect(tree.activePane(tree.cycle(l, -1))).toBe("b");
    expect(tree.activePane(tree.cycle(tree.cycle(l, 1), 1))).toBe("b");
    expect(tree.activePane(tree.cycle(l, -4))).toBe("b");
    expect(tree.activePane(tree.cycle(l, 300))).toBe("c");
    const one = tree.open(tree.empty(), "a");
    expect(tree.cycle(one, 1)).toBe(one);
    expect(tree.cycle(tree.empty(), 1)).toEqual(tree.empty());
  });

  it("moves the focus to the group on a side", () => {
    const l = grid();
    expect(tree.focused(l)!.active).toBe("c");
    expect(tree.focused(tree.focusSide(l, "up"))!.active).toBe("b");
    expect(tree.focused(tree.focusSide(l, "left"))!.active).toBe("a2");
    expect(tree.focusSide(l, "right")).toBe(l);
    expect(tree.focusSide(l, "down")).toBe(l);
    expect(tree.focusSide(tree.empty(), "left")).toEqual(tree.empty());
  });

  it("focuses a group by id and restores if it was hidden", () => {
    let l = grid();
    l = tree.toggleMax(l);
    const other = tree.focusGroup(l, gid(l, "a"));
    expect(other.max).toBeNull();
    expect(other.focus).toBe(gid(l, "a"));
    expect(tree.focusGroup(l, l.focus!)).toBe(l);
    expect(tree.focusGroup(l, "nope")).toBe(l);
    check(other);
  });

  it("restores when the focus moves sideways out of a maximised group", () => {
    let l = grid();
    l = tree.toggleMax(l);
    const next = tree.focusSide(l, "left");
    expect(next.max).toBeNull();
    expect(tree.focused(next)!.active).toBe("a2");
    check(next);
  });

  it("maximises and restores", () => {
    const l = grid();
    const max = tree.toggleMax(l);
    expect(max.max).toBe(l.focus);
    expect(tree.visible(max, "c")).toBe(true);
    expect(tree.visible(max, "b")).toBe(false);
    expect(tree.toggleMax(max).max).toBeNull();
    const other = tree.toggleMax(l, gid(l, "a"));
    expect(other.max).toBe(gid(l, "a"));
    expect(other.focus).toBe(gid(l, "a"));
    expect(tree.toggleMax(other, gid(l, "b")).max).toBe(gid(l, "b"));
    check(max);
    check(other);
    const one = tree.open(tree.empty(), "a");
    expect(tree.toggleMax(one)).toBe(one);
    expect(tree.toggleMax(l, "nope")).toBe(l);
  });
});

describe("layout: sizes", () => {
  it("drags a boundary and keeps both sides above the minimum", () => {
    let l = tree.open(tree.empty(), "a");
    l = tree.open(l, "b", { zone: "right", share: 0.5 });
    const id = (l.root as Split).id;
    expect((tree.resize(l, id, 0, 0.2).root as Split).sizes).toEqual([0.7, 0.3]);
    expect((tree.resize(l, id, 0, -0.2).root as Split).sizes).toEqual([0.3, 0.7]);
    const far = (tree.resize(l, id, 0, 5).root as Split).sizes;
    expect(far[0]).toBeCloseTo(0.92);
    expect(far[1]).toBeCloseTo(0.08);
    const back = (tree.resize(l, id, 0, -5, 0.25).root as Split).sizes;
    expect(back[0]).toBeCloseTo(0.25);
    expect(back[1]).toBeCloseTo(0.75);
    check(tree.resize(l, id, 0, 5));
  });

  it("only moves the two panes next to the boundary", () => {
    let l = tree.open(tree.empty(), "a");
    l = tree.open(l, "b", { zone: "right" });
    l = tree.open(l, "c", { zone: "right" });
    l = tree.equalize(l);
    const id = (l.root as Split).id;
    const sizes = (tree.resize(l, id, 1, 0.1).root as Split).sizes;
    expect(sizes[0]).toBeCloseTo(1 / 3);
    expect(sizes[1]).toBeCloseTo(1 / 3 + 0.1);
    expect(sizes[2]).toBeCloseTo(1 / 3 - 0.1);
    check(tree.resize(l, id, 1, 0.1));
  });

  it("never grows a pane that is already under the minimum by shrinking it further", () => {
    const a = G("a");
    const b = G("b");
    const l = L(S("row", [a, b], [0.03, 0.97]));
    const id = (l.root as Split).id;
    const sizes = (tree.resize(l, id, 0, -0.5).root as Split).sizes;
    expect(sizes[0]).toBeCloseTo(0.03);
    const grown = (tree.resize(l, id, 0, 0.2).root as Split).sizes;
    expect(grown[0]).toBeCloseTo(0.23);
  });

  it("ignores a drag it cannot make sense of", () => {
    let l = tree.open(tree.empty(), "a");
    l = tree.open(l, "b", { zone: "right" });
    const id = (l.root as Split).id;
    expect(tree.resize(l, "nope", 0, 0.1)).toBe(l);
    expect(tree.resize(l, id, 1, 0.1)).toBe(l);
    expect(tree.resize(l, id, -1, 0.1)).toBe(l);
    expect(tree.resize(l, id, 0, NaN)).toBe(l);
    expect(tree.resize(l, id, 0, Infinity)).toBe(l);
    expect(tree.resize(l, id, 0.5, 0.1)).toBe(l);
    for (const min of [NaN, -1, 5, Infinity]) check(tree.resize(l, id, 0, 0.3, min));
  });

  it("gives every pane the same share", () => {
    const l = L(S("row", [G("a"), S("col", [G("b"), G("c"), G("d")], [0.1, 0.2, 0.7])], [0.9, 0.1]));
    const eq = tree.equalize(l);
    expect((eq.root as Split).sizes).toEqual([0.5, 0.5]);
    expect(((eq.root as Split).children[1] as Split).sizes).toEqual([1 / 3, 1 / 3, 1 / 3]);
    check(eq);
  });
});

describe("layout: room for every pane", () => {
  const px = (l: Layout, w: number, h: number): Map<string, Rect> => new Map([...tree.rects(l)].map(([id, r]) => [id, { x: r.x * w, y: r.y * h, w: r.w * w, h: r.h * h }]));

  it("widens a pane that is under the minimum by taking from the others", () => {
    const l = L(S("row", [G("a"), G("b"), G("c")], [0.05, 0.25, 0.7]));
    const fitted = tree.fit(l, 1000, 600, 150, 100);
    const sizes = (fitted.root as Split).sizes;
    expect(sizes[0]).toBeCloseTo(0.15);
    // The others give up room in proportion to what they had to spare: 100 px short, 100 and 550 spare.
    expect(sizes[1]).toBeCloseTo(0.25 - 0.1 * (100 / 650));
    expect(sizes[2]).toBeCloseTo(0.7 - 0.1 * (550 / 650));
    check(fitted);
    expect(tree.fit(fitted, 1000, 600, 150, 100)).toBe(fitted);
  });

  it("counts the panes nested inside a neighbour", () => {
    const l = L(S("row", [G("a"), S("col", [G("b"), S("row", [G("c"), G("d")])])], [0.8, 0.2]));
    const fitted = tree.fit(l, 1000, 600, 150, 100);
    expect((fitted.root as Split).sizes[1]).toBeCloseTo(0.3);
    for (const r of px(fitted, 1000, 600).values()) {
      expect(r.w).toBeGreaterThanOrEqual(150 - 1e-6);
      expect(r.h).toBeGreaterThanOrEqual(100 - 1e-6);
    }
    check(fitted);
  });

  it("leaves a layout alone when everything already has room, or nothing can", () => {
    const roomy = L(S("row", [G("a"), G("b")], [0.5, 0.5]));
    expect(tree.fit(roomy, 1000, 600, 150, 100)).toBe(roomy);
    const cramped = L(S("row", [G("a"), G("b"), G("c")], [0.1, 0.1, 0.8]));
    expect(tree.fit(cramped, 400, 600, 150, 100)).toBe(cramped);
    expect(tree.fit(tree.empty(), 1000, 600, 150, 100)).toEqual(tree.empty());
    for (const size of [0, -5, NaN]) expect(tree.fit(roomy, size, 600, 150, 100)).toBe(roomy);
  });

  it("knows whether there is room for every pane", () => {
    const l = L(S("row", [G("a"), S("col", [G("b"), G("c"), G("d")])]));
    expect(tree.fits(l, 300, 300, 150, 100)).toBe(true);
    expect(tree.fits(l, 299, 300, 150, 100)).toBe(false);
    expect(tree.fits(l, 300, 299, 150, 100)).toBe(false);
    expect(tree.fits(tree.empty(), 0, 0, 150, 100)).toBe(true);
  });

  it("gives every pane its minimum whenever the dock has room (1000 layouts)", async () => {
    await many(
      1000,
      fc.property(fc.array(cmd, { minLength: 3, maxLength: 40 }), fc.integer({ min: 200, max: 3000 }), fc.integer({ min: 150, max: 2000 }), (cmds, w, h) => {
        let l = tree.empty();
        for (const c of cmds) l = step(l, c);
        const before = freeze({ ...l, max: null });
        const fitted = tree.fit(before, w, h, 150, 100);
        check(fitted);
        expect(membership(fitted)).toEqual(membership(before));
        expect(fitted.focus).toBe(before.focus);
        // Doing it again changes nothing.
        expect(tree.fit(fitted, w, h, 150, 100)).toBe(fitted);
        if (tree.fits(before, w, h, 150, 100)) {
          for (const r of px(fitted, w, h).values()) {
            expect(r.w).toBeGreaterThanOrEqual(150 - 1e-6);
            expect(r.h).toBeGreaterThanOrEqual(100 - 1e-6);
          }
        }
      }),
    );
  });
});

describe("layout: reading a saved layout", () => {
  const ok = (): boolean => true;

  it("reads back what was saved", () => {
    let l = tree.open(tree.empty(), "chat:1");
    l = tree.open(l, "preview", { zone: "right", share: 0.6 });
    l = tree.open(l, "term:1", { zone: "down", share: 0.34 });
    l = tree.open(l, "file:a.ts", { group: gid(l, "preview") });
    l = tree.toggleMax(l);
    expect(tree.sanitize(JSON.parse(JSON.stringify(l)), ok)).toEqual(l);
  });

  it("drops panes that no longer exist and closes the gaps", () => {
    let l = tree.open(tree.empty(), "chat:1");
    l = tree.open(l, "preview", { zone: "right" });
    l = tree.open(l, "file:gone.ts", { zone: "down" });
    l = tree.open(l, "file:kept.ts");
    const back = tree.sanitize(JSON.parse(JSON.stringify(l)), (p) => p !== "file:gone.ts" && p !== "chat:1");
    expect(shape(back)).toEqual({ col: ["preview", "file:kept.ts"] });
    expect(tree.groupOf(back, "file:kept.ts")!.active).toBe("file:kept.ts");
    check(back);
    expect(tree.sanitize(JSON.parse(JSON.stringify(l)), () => false)).toMatchObject({ root: null, focus: null, max: null });
  });

  it("moves the focus and un-maximises when their group is gone", () => {
    let l = tree.open(tree.empty(), "a");
    l = tree.open(l, "b", { zone: "right" });
    l = tree.open(l, "c", { zone: "right" });
    l = tree.toggleMax(l);
    const back = tree.sanitize(JSON.parse(JSON.stringify(l)), (p) => p !== "c");
    expect(back.max).toBeNull();
    expect(back.focus).toBe(gid(back, "a"));
    check(back);
  });

  it.each([
    ["nothing", undefined],
    ["null", null],
    ["a number", 7],
    ["a string", "layout"],
    ["an array", [1, 2, 3]],
    ["an empty object", {}],
    ["a root of the wrong type", { root: "x", focus: 1, max: {}, seq: "9" }],
    ["a node without a type", { root: { tabs: ["a"] } }],
    ["a group with no tabs", { root: { type: "group", id: "g1", tabs: [], active: "" } }],
    ["tabs of the wrong type", { root: { type: "group", id: "g1", tabs: [1, null, {}, ["a"]], active: 4 } }],
    ["a split with no children", { root: { type: "split", id: "s1", dir: "row", children: [], sizes: [] } }],
    ["a split with children of the wrong type", { root: { type: "split", id: "s1", dir: "row", children: "ab", sizes: 5 } }],
  ])("makes an empty layout out of %s", (_name, raw) => {
    const l = tree.sanitize(raw, ok);
    expect(l).toEqual(tree.empty());
    check(l);
  });

  it("repairs what it can", () => {
    const raw = {
      root: {
        type: "split",
        id: "s1",
        dir: "diagonal",
        sizes: [NaN, -3, "big", 0, 1e400],
        children: [
          { type: "group", id: "g1", tabs: ["a", "a", "b"], active: "zzz" },
          { type: "group", id: "g1", tabs: ["b", "c"], active: "c" },
          { type: "group", id: "s1", tabs: ["d"], active: "d" },
          { type: "split", id: "s9", dir: "col", children: [{ type: "group", id: 5, tabs: ["e"] }], sizes: [] },
          { type: "split", id: "g1", dir: "row", children: [{ type: "group", tabs: ["f"] }, { type: "group", tabs: ["g"] }], sizes: [3, 1] },
        ],
      },
      focus: "nope",
      max: "g1",
      seq: -4,
    };
    const l = tree.sanitize(raw, ok);
    expect(tree.panes(l)).toEqual(["a", "b", "c", "d", "e", "f", "g"]);
    expect(tree.groupOf(l, "a")!.active).toBe("a");
    expect(l.max).toBe(gid(l, "a"));
    expect(l.focus).toBe(l.max);
    check(l);
  });

  it("keeps saved ids and never hands one out again", () => {
    const raw = { root: { type: "split", id: "s40", dir: "row", children: [{ type: "group", id: "g7", tabs: ["a"], active: "a" }, { type: "group", id: "g12", tabs: ["b"], active: "b" }], sizes: [0.5, 0.5] }, focus: "g12", max: null, seq: 2 };
    let l = tree.sanitize(raw, ok);
    expect(l.focus).toBe("g12");
    expect(l.seq).toBeGreaterThan(40);
    l = tree.open(l, "c", { zone: "down" });
    l = tree.open(l, "d", { zone: "right" });
    check(l);
  });

  it("does not trust huge or odd numbers in ids and counters", () => {
    for (const seq of [1e308, Number.MAX_SAFE_INTEGER, 2 ** 53 + 2, Infinity, -Infinity, NaN, 3.7, -1]) {
      for (const id of ["g9007199254740993", "g1e300", "g5.5", "g-3", "g0x10", "g", "", "g 7", "g007"]) {
        const raw = { root: { type: "split", id: "s1", dir: "row", children: [{ type: "group", id, tabs: ["a"], active: "a" }, { type: "group", id: "g2", tabs: ["b"], active: "b" }], sizes: [0.5, 0.5] }, focus: id, max: null, seq };
        let l = tree.sanitize(raw, ok);
        check(l);
        // New groups made after loading must still get ids of their own.
        for (const p of ["c", "d", "e"]) l = tree.open(l, p, { zone: "right" });
        l = tree.move(l, "c", gid(l, "a"), "down");
        check(l);
      }
    }
  });

  it("survives a layout nested far deeper than anyone would build", () => {
    let node: unknown = { type: "group", id: "g0", tabs: ["deep"], active: "deep" };
    for (let i = 0; i < 5000; i++) node = { type: "split", id: `s${i}`, dir: i % 2 ? "row" : "col", children: [node, { type: "group", id: `x${i}`, tabs: [`t${i}`], active: `t${i}` }], sizes: [0.5, 0.5] };
    const l = tree.sanitize({ root: node, focus: "g0", max: null, seq: 1 }, ok);
    expect(tree.panes(l).length).toBeGreaterThan(0);
    check(l);
  });

  it("survives a layout that contains itself", () => {
    const loop: Record<string, unknown> = { type: "split", id: "s1", dir: "row", sizes: [0.5, 0.5] };
    loop.children = [{ type: "group", id: "g1", tabs: ["a"], active: "a" }, loop];
    const l = tree.sanitize({ root: loop, focus: "g1", max: null, seq: 1 }, ok);
    expect(tree.panes(l)).toEqual(["a"]);
    check(l);
  });

  it("keeps a layout as deep as people can really build", () => {
    let l = tree.open(tree.empty(), "p0");
    for (let i = 1; i < 30; i++) l = tree.open(l, `p${i}`, { zone: i % 2 ? "right" : "down" });
    expect(depthOf(l.root)).toBe(30);
    check(l);
  });
});

// ---- by generated sequences ---------------------------------------------------------

type Cmd =
  | { op: "open"; pane: number; real: boolean; group: number; knownGroup: boolean; zone: Zone; index: number | null; share: number | null; background: boolean }
  | { op: "openAtEdge"; pane: number; side: Side; share: number | null }
  | { op: "close"; pane: number; real: boolean }
  | { op: "closeWhere"; mask: number }
  | { op: "activate"; pane: number; real: boolean }
  | { op: "focusGroup"; group: number; knownGroup: boolean }
  | { op: "move"; pane: number; real: boolean; group: number; knownGroup: boolean; zone: Zone; index: number | null }
  | { op: "movePane"; pane: number; real: boolean; side: Side }
  | { op: "replace"; pane: number; real: boolean; next: number }
  | { op: "cycle"; delta: number }
  | { op: "shiftTab"; pane: number; real: boolean; delta: number }
  | { op: "focusSide"; side: Side }
  | { op: "toggleMax"; group: number | null; knownGroup: boolean }
  | { op: "resize"; split: number; knownSplit: boolean; index: number; delta: number; min: number | null }
  | { op: "equalize" }
  | { op: "reload"; drop: number };

const side = fc.constantFrom<Side>(...SIDES);
const zone = fc.constantFrom<Zone>(...ZONES);
const n = fc.nat({ max: 40 });
const mostly = fc.boolean().chain((a) => fc.boolean().map((b) => a || b)); // true three times in four
const share = fc.option(fc.oneof(fc.double({ min: -1, max: 2, noNaN: true }), fc.constantFrom(0, 1, 0.5, NaN, Infinity)), { nil: null });
const index = fc.option(fc.integer({ min: -3, max: 8 }), { nil: null });
const delta = fc.oneof(fc.double({ min: -1.5, max: 1.5, noNaN: true }), fc.constantFrom(0, 1e-12, -1e-12, NaN, Infinity, -Infinity));

const cmd: fc.Arbitrary<Cmd> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ op: fc.constant("open" as const), pane: n, real: fc.boolean(), group: n, knownGroup: mostly, zone, index, share, background: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("openAtEdge" as const), pane: n, side, share }) },
  { weight: 3, arbitrary: fc.record({ op: fc.constant("close" as const), pane: n, real: mostly }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("closeWhere" as const), mask: fc.nat({ max: 7 }) }) },
  { weight: 3, arbitrary: fc.record({ op: fc.constant("activate" as const), pane: n, real: mostly }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("focusGroup" as const), group: n, knownGroup: mostly }) },
  { weight: 6, arbitrary: fc.record({ op: fc.constant("move" as const), pane: n, real: mostly, group: n, knownGroup: mostly, zone, index }) },
  { weight: 4, arbitrary: fc.record({ op: fc.constant("movePane" as const), pane: n, real: mostly, side }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("replace" as const), pane: n, real: mostly, next: n }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("cycle" as const), delta: fc.integer({ min: -5, max: 5 }) }) },
  { weight: 2, arbitrary: fc.record({ op: fc.constant("shiftTab" as const), pane: n, real: mostly, delta: fc.integer({ min: -4, max: 4 }) }) },
  { weight: 3, arbitrary: fc.record({ op: fc.constant("focusSide" as const), side }) },
  { weight: 3, arbitrary: fc.record({ op: fc.constant("toggleMax" as const), group: fc.option(n, { nil: null }), knownGroup: mostly }) },
  { weight: 3, arbitrary: fc.record({ op: fc.constant("resize" as const), split: n, knownSplit: mostly, index: fc.integer({ min: -1, max: 4 }), delta, min: fc.option(fc.double({ min: -0.2, max: 0.6, noNaN: true }), { nil: null }) }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("equalize" as const) }) },
  { weight: 1, arbitrary: fc.record({ op: fc.constant("reload" as const), drop: fc.nat({ max: 5 }) }) },
);

/** Runs one command and checks what that operation promises on top of the general invariants. */
function step(l: Layout, c: Cmd): Layout {
  freeze(l);
  const all = tree.groups(l);
  const existing = tree.panes(l);
  const paneOf = (i: number, real: boolean): string => (real && existing.length ? existing[i % existing.length]! : POOL[i % POOL.length]!);
  const groupOf = (i: number, known: boolean): string => (known && all.length ? all[i % all.length]!.id : `nope${i}`);
  const before = sorted(existing);
  let out: Layout;

  switch (c.op) {
    case "open": {
      const pane = paneOf(c.pane, c.real);
      const had = existing.includes(pane);
      const where = { group: groupOf(c.group, c.knownGroup), zone: c.zone, index: c.index ?? undefined, share: c.share ?? undefined, background: c.background };
      out = tree.open(l, pane, where);
      expect(sorted(tree.panes(out))).toEqual(had ? before : sorted([...before, pane]));
      if (!c.background) {
        expect(tree.activePane(out)).toBe(pane);
        expect(tree.visible(out, pane)).toBe(true);
      } else if (existing.length) {
        expect(out.focus).toBe(l.focus);
        expect(out.max).toBe(l.max);
      }
      if (!had && existing.length && c.zone !== "center") expect(tree.groupOf(out, pane)!.tabs).toEqual([pane]);
      if (!had && existing.length && c.zone === "center") {
        const target = c.knownGroup ? where.group : tree.focused(l)!.id;
        expect(tree.groupOf(out, pane)!.id).toBe(target);
      }
      break;
    }
    case "openAtEdge": {
      const pane = POOL[c.pane % POOL.length]!;
      const had = existing.includes(pane);
      out = tree.openAtEdge(l, pane, c.side, c.share ?? undefined);
      expect(sorted(tree.panes(out))).toEqual(had ? before : sorted([...before, pane]));
      expect(tree.activePane(out)).toBe(pane);
      if (!had && existing.length) {
        const r = tree.rects(out).get(tree.groupOf(out, pane)!.id)!;
        // It spans the whole dock along the edge it was put on.
        if (c.side === "left" || c.side === "right") expect(near(r.h, 1) && near(c.side === "left" ? r.x : r.x + r.w, c.side === "left" ? 0 : 1)).toBe(true);
        else expect(near(r.w, 1) && near(c.side === "up" ? r.y : r.y + r.h, c.side === "up" ? 0 : 1)).toBe(true);
      }
      break;
    }
    case "close": {
      const pane = paneOf(c.pane, c.real);
      out = tree.close(l, pane);
      if (!existing.includes(pane)) expect(out).toBe(l);
      expect(sorted(tree.panes(out))).toEqual(before.filter((p) => p !== pane));
      // Closing a tab never moves the focus to another group unless its own group went away.
      const g = tree.groupOf(l, pane);
      if (g && (g.tabs.length > 1 || g.id !== l.focus)) expect(out.focus).toBe(l.focus);
      break;
    }
    case "closeWhere": {
      const test = (p: string): boolean => Number(p.slice(1)) % 8 === c.mask;
      out = tree.closeWhere(l, test);
      expect(sorted(tree.panes(out))).toEqual(before.filter((p) => !test(p)));
      break;
    }
    case "activate": {
      const pane = paneOf(c.pane, c.real);
      out = tree.activate(l, pane);
      if (!existing.includes(pane)) expect(out).toBe(l);
      else {
        expect(tree.activePane(out)).toBe(pane);
        expect(tree.visible(out, pane)).toBe(true);
      }
      expect(membership(out)).toEqual(membership(l));
      break;
    }
    case "focusGroup": {
      const id = groupOf(c.group, c.knownGroup);
      out = tree.focusGroup(l, id);
      if (!c.knownGroup || !all.length) expect(out).toBe(l);
      else expect(out.focus).toBe(id);
      expect(membership(out)).toEqual(membership(l));
      break;
    }
    case "move": {
      const pane = paneOf(c.pane, c.real);
      const target = groupOf(c.group, c.knownGroup);
      out = tree.move(l, pane, target, c.zone, c.index ?? undefined);
      expect(sorted(tree.panes(out))).toEqual(before);
      if (!existing.includes(pane) || !c.knownGroup) expect(out).toBe(l);
      else if (out !== l) {
        expect(tree.activePane(out)).toBe(pane);
        expect(tree.visible(out, pane)).toBe(true);
        if (c.zone === "center") {
          expect(tree.groupOf(out, pane)!.id).toBe(target);
          const from = tree.groupOf(l, pane)!;
          const others = (g: Group | undefined): string[] => (g?.tabs ?? []).filter((t) => t !== pane);
          // Everyone else keeps their order.
          expect(others(tree.groupOf(out, pane))).toEqual(others(tree.findGroup(l, target)));
          if (from.id !== target) expect(others(tree.findGroup(out, from.id))).toEqual(others(from));
          if (c.index !== null) {
            const dst = tree.findGroup(l, target)!;
            const slot = Math.min(Math.max(0, c.index), dst.tabs.length);
            const want = dst.tabs.slice(0, slot).filter((t) => t !== pane).length;
            expect(tree.groupOf(out, pane)!.tabs.indexOf(pane)).toBe(want);
          }
        } else expect(tree.groupOf(out, pane)!.tabs).toEqual([pane]);
      }
      break;
    }
    case "movePane": {
      const pane = paneOf(c.pane, c.real);
      out = tree.movePane(l, pane, c.side);
      expect(sorted(tree.panes(out))).toEqual(before);
      if (!existing.includes(pane)) expect(out).toBe(l);
      else if (out !== l) expect(tree.activePane(out)).toBe(pane);
      else expect(tree.groupOf(l, pane)!.tabs).toEqual([pane]);
      break;
    }
    case "replace": {
      const pane = paneOf(c.pane, c.real);
      const next = POOL[c.next % POOL.length]!;
      out = tree.replace(l, pane, next);
      if (!existing.includes(pane) || pane === next) expect(out).toBe(l);
      else {
        expect(sorted(tree.panes(out))).toEqual(sorted([...new Set(existing.map((p) => (p === pane ? next : p)))]));
        if (!existing.includes(next)) {
          const g = tree.groupOf(l, pane)!;
          expect(tree.groupOf(out, next)!.tabs).toEqual(g.tabs.map((t) => (t === pane ? next : t)));
        }
      }
      break;
    }
    case "cycle": {
      out = tree.cycle(l, c.delta);
      expect(membership(out)).toEqual(membership(l));
      const g = tree.focused(l);
      if (g && g.tabs.length > 1) {
        const want = g.tabs[(((g.tabs.indexOf(g.active) + c.delta) % g.tabs.length) + g.tabs.length) % g.tabs.length];
        expect(tree.activePane(out)).toBe(want);
        expect(out.focus).toBe(l.focus);
      } else expect(out).toBe(l);
      break;
    }
    case "shiftTab": {
      const pane = paneOf(c.pane, c.real);
      out = tree.shiftTab(l, pane, c.delta);
      const g = tree.groupOf(l, pane);
      if (!g) expect(out).toBe(l);
      else {
        const after = tree.groupOf(out, pane)!;
        expect(after.id).toBe(g.id);
        expect(after.tabs.indexOf(pane)).toBe(Math.min(g.tabs.length - 1, Math.max(0, g.tabs.indexOf(pane) + c.delta)));
        expect(after.tabs.filter((t) => t !== pane)).toEqual(g.tabs.filter((t) => t !== pane));
        expect(after.active).toBe(g.active);
        expect(out.focus).toBe(l.focus);
      }
      break;
    }
    case "focusSide": {
      out = tree.focusSide(l, c.side);
      expect(membership(out)).toEqual(membership(l));
      const from = tree.focused(l);
      const want = from ? tree.neighbor(l, from.id, c.side) : null;
      if (want) expect(out.focus).toBe(want);
      else expect(out).toBe(l);
      break;
    }
    case "toggleMax": {
      const id = c.group === null ? undefined : groupOf(c.group, c.knownGroup);
      out = tree.toggleMax(l, id);
      expect(membership(out)).toEqual(membership(l));
      if (id !== undefined && !tree.findGroup(l, id)) expect(out).toBe(l);
      else if (all.length >= 2) {
        const target = id ?? l.focus!;
        expect(out.max).toBe(l.max === target ? null : target);
        expect(out.focus).toBe(target);
      } else expect(out.max).toBeNull();
      break;
    }
    case "resize": {
      const list = splits(l);
      const id = c.knownSplit && list.length ? list[c.split % list.length]!.id : `nope${c.split}`;
      out = tree.resize(l, id, c.index, c.delta, c.min ?? undefined);
      expect(membership(out)).toEqual(membership(l));
      expect(out.focus).toBe(l.focus);
      expect(out.max).toBe(l.max);
      const was = list.find((s) => s.id === id);
      if (!was || c.index < 0 || c.index >= was.sizes.length - 1 || !Number.isFinite(c.delta)) expect(out).toBe(l);
      else {
        const now = splits(out).find((s) => s.id === id)!;
        const a = was.sizes[c.index]!;
        const b = was.sizes[c.index + 1]!;
        now.sizes.forEach((s, i) => {
          if (i !== c.index && i !== c.index + 1) expect(s).toBe(was.sizes[i]);
        });
        expect(near(now.sizes[c.index]! + now.sizes[c.index + 1]!, a + b)).toBe(true);
        // A drag never squeezes a pane below the minimum, and never below where it already was.
        const min = c.min ?? 0.08;
        const floor = Math.min(Number.isFinite(min) ? Math.max(min, 0) : 0.08, a, b);
        if (c.delta < 0) expect(now.sizes[c.index]!).toBeGreaterThanOrEqual(Math.min(a, floor) - 1e-9);
        if (c.delta > 0) expect(now.sizes[c.index + 1]!).toBeGreaterThanOrEqual(Math.min(b, floor) - 1e-9);
        if (c.delta > 0) expect(now.sizes[c.index]!).toBeGreaterThanOrEqual(a - 1e-12);
        if (c.delta < 0) expect(now.sizes[c.index]!).toBeLessThanOrEqual(a + 1e-12);
      }
      break;
    }
    case "equalize": {
      out = tree.equalize(l);
      expect(membership(out)).toEqual(membership(l));
      for (const s of splits(out)) for (const size of s.sizes) expect(size).toBe(1 / s.children.length);
      break;
    }
    case "reload": {
      // What opening the project again does: read the saved copy, minus the panes that are gone.
      const gone = (p: string): boolean => c.drop > 0 && Number(p.slice(1)) % 6 === c.drop;
      out = tree.sanitize(JSON.parse(JSON.stringify(l)), (p) => !gone(p));
      expect(sorted(tree.panes(out))).toEqual(before.filter((p) => !gone(p)));
      if (!before.some(gone)) expect(out).toEqual(l);
      break;
    }
  }
  check(out);
  return out;
}

describe("layout: any sequence of operations", () => {
  it("keeps the layout valid (2000 random sessions)", { timeout: 300_000 }, async () => {
    await many(
      2000,
      fc.property(fc.array(cmd, { minLength: 1, maxLength: 70 }), (cmds) => {
        let l = tree.empty();
        for (const c of cmds) l = step(l, c);
      }),
    );
  });

  it("keeps the layout valid over very long sessions", { timeout: 300_000 }, async () => {
    await many(
      60,
      fc.property(fc.array(cmd, { minLength: 300, maxLength: 600 }), (cmds) => {
        let l = tree.empty();
        for (const c of cmds) l = step(l, c);
      }),
      10,
    );
  });

  it("starts from any saved layout, not only from empty", { timeout: 300_000 }, async () => {
    await many(
      500,
      fc.property(fc.array(cmd, { minLength: 5, maxLength: 30 }), fc.array(cmd, { minLength: 1, maxLength: 30 }), (setup, cmds) => {
        let l = tree.empty();
        for (const c of setup) l = step(l, c);
        l = tree.sanitize(JSON.parse(JSON.stringify(l)), () => true);
        for (const c of cmds) l = step(l, c);
      }),
    );
  });

  it("can always walk the focus from any group to any other", { timeout: 120_000 }, async () => {
    await many(
      500,
      fc.property(fc.array(cmd, { minLength: 5, maxLength: 50 }), (cmds) => {
        let l = tree.empty();
        for (const c of cmds) l = step(l, c);
        const all = tree.groups(l).map((g) => g.id);
        if (all.length < 2) return;
        // Breadth-first over "focus the pane to the left/right/above/below".
        const seen = new Set<string>([all[0]!]);
        const queue = [all[0]!];
        while (queue.length) {
          const at = queue.shift()!;
          for (const s of SIDES) {
            const next = tree.focusSide(tree.focusGroup(l, at), s).focus!;
            if (!seen.has(next)) {
              seen.add(next);
              queue.push(next);
            }
          }
        }
        expect(sorted([...seen])).toEqual(sorted(all));
      }),
    );
  });
});

describe("layout: any saved data", () => {
  const paneName = fc.oneof(fc.constantFrom(...POOL, "", "__proto__", "constructor", "chat:1", "preview"), fc.string({ maxLength: 6 }));
  const junk = fc.oneof(fc.constant(null), fc.constant(undefined), fc.boolean(), fc.double(), fc.string({ maxLength: 5 }), fc.constantFrom(NaN, Infinity, -Infinity, -0, 1e308, [], {}));
  const idArb = fc.oneof({ weight: 5, arbitrary: fc.constantFrom("g1", "g2", "g3", "s1", "s2", "g9007199254740993", "g1e300", "", "__proto__") }, { weight: 2, arbitrary: fc.string({ maxLength: 4 }) }, { weight: 1, arbitrary: junk });
  const sizeArb = fc.oneof({ weight: 4, arbitrary: fc.double({ min: 0, max: 1, noNaN: true }) }, { weight: 1, arbitrary: fc.constantFrom(0, -1, NaN, Infinity, 1e-320, 1e308) }, { weight: 1, arbitrary: junk });
  const node: fc.Arbitrary<unknown> = fc.letrec<{ node: unknown; group: unknown; split: unknown }>((tie) => ({
    node: fc.oneof({ maxDepth: 6 }, { weight: 5, arbitrary: tie("group") }, { weight: 4, arbitrary: tie("split") }, { weight: 1, arbitrary: junk }),
    group: fc.record({ type: fc.constantFrom("group", "group", "group", "split", "tab", 3), id: idArb, tabs: fc.oneof({ weight: 6, arbitrary: fc.array(fc.oneof({ weight: 8, arbitrary: paneName }, { weight: 1, arbitrary: junk }), { maxLength: 5 }) }, { weight: 1, arbitrary: junk }), active: fc.oneof(paneName, junk) }, { requiredKeys: [] }),
    split: fc.record({ type: fc.constantFrom("split", "split", "split", "group", 0), id: idArb, dir: fc.constantFrom("row", "col", "x", null, 4), children: fc.oneof({ weight: 8, arbitrary: fc.array(tie("node"), { maxLength: 4 }) }, { weight: 1, arbitrary: junk }), sizes: fc.oneof({ weight: 8, arbitrary: fc.array(sizeArb, { maxLength: 5 }) }, { weight: 1, arbitrary: junk }) }, { requiredKeys: [] }),
  })).node;
  const saved = fc.record({ root: node, focus: idArb, max: idArb, seq: fc.oneof(fc.integer(), fc.double(), junk) }, { requiredKeys: [] });

  it("turns layout-shaped garbage into a valid layout (3000 cases)", { timeout: 300_000 }, async () => {
    await many(
      3000,
      fc.property(saved, fc.nat({ max: 3 }), fc.array(cmd, { maxLength: 8 }), (raw, drop, cmds) => {
        const valid = (p: string): boolean => drop === 0 || p.length % 4 !== drop;
        let l = tree.sanitize(raw, valid);
        check(l);
        for (const p of tree.panes(l)) expect(valid(p)).toBe(true);
        // Reading it a second time changes nothing.
        expect(tree.sanitize(l, valid)).toEqual(l);
        // And it is a layout people can go on using.
        for (const c of cmds) l = step(l, c);
      }),
      500,
    );
  });

  it("turns anything at all into a valid layout (3000 cases)", { timeout: 300_000 }, async () => {
    await many(
      3000,
      fc.property(fc.anything({ withBigInt: true, withDate: true, withMap: true, withSet: true, withNullPrototype: true, withObjectString: true }), (raw) => {
        check(tree.sanitize(raw, () => true));
      }),
      500,
    );
  });

  it("never changes what it was given", () => {
    fc.assert(
      fc.property(saved, (raw) => {
        const copy = structuredClone(raw);
        tree.sanitize(raw, () => true);
        expect(raw).toEqual(copy);
      }),
      { numRuns: 500 },
    );
  });
});
