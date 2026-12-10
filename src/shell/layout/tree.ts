/**
 * The window layout as data: a tree of splits whose leaves are groups of
 * tabs. Every operation takes a layout and returns a new one, so the dock can
 * animate between them and the tests can check them without a DOM.
 */

export type Dir = "row" | "col";
export type Side = "left" | "right" | "up" | "down";
export type Zone = Side | "center";

export interface Group {
  type: "group";
  id: string;
  /** Pane ids, in tab order. Never empty in a normalised layout. */
  tabs: string[];
  active: string;
}

export interface Split {
  type: "split";
  id: string;
  dir: Dir;
  children: Node[];
  /** One fraction per child; they add up to 1. */
  sizes: number[];
}

export type Node = Group | Split;

export interface Layout {
  root: Node | null;
  /** The group keyboard commands act on. */
  focus: string | null;
  /** A group shown over everything else, or null. */
  max: string | null;
  /** Source of ids for new groups and splits. */
  seq: number;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Sash {
  split: string;
  /** The boundary between children `index` and `index + 1`. */
  index: number;
  dir: Dir;
  /** Where the boundary is, as a zero-thickness line in the unit square. */
  rect: Rect;
  /** The split's own extent along `dir`, to turn a pixel drag into a fraction. */
  span: number;
}

export function empty(): Layout {
  return { root: null, focus: null, max: null, seq: 1 };
}

const clone = (l: Layout): Layout => structuredClone(l);

// ---- reading ------------------------------------------------------------------

export function groups(l: Layout): Group[] {
  const out: Group[] = [];
  const walk = (n: Node | null): void => {
    if (!n) return;
    if (n.type === "group") out.push(n);
    else n.children.forEach(walk);
  };
  walk(l.root);
  return out;
}

export function panes(l: Layout): string[] {
  return groups(l).flatMap((g) => g.tabs);
}

export function findGroup(l: Layout, id: string | null): Group | undefined {
  return id === null ? undefined : groups(l).find((g) => g.id === id);
}

export function groupOf(l: Layout, pane: string): Group | undefined {
  return groups(l).find((g) => g.tabs.includes(pane));
}

export function has(l: Layout, pane: string): boolean {
  return !!groupOf(l, pane);
}

export function focused(l: Layout): Group | undefined {
  return findGroup(l, l.focus) ?? groups(l)[0];
}

/** The pane showing in the focused group. */
export function activePane(l: Layout): string | undefined {
  return focused(l)?.active;
}

/** Whether the pane is the one showing in its group (and not hidden behind a maximised group). */
export function visible(l: Layout, pane: string): boolean {
  const g = groupOf(l, pane);
  return !!g && g.active === pane && (l.max === null || l.max === g.id);
}

function parentOf(root: Node | null, id: string): { split: Split; index: number } | null {
  if (!root || root.type === "group") return null;
  for (let i = 0; i < root.children.length; i++) {
    const child = root.children[i]!;
    if (child.id === id) return { split: root, index: i };
    const deeper = parentOf(child, id);
    if (deeper) return deeper;
  }
  return null;
}

/** Where each group sits, as fractions of the dock. A maximised group takes all of it and the others get nothing. */
export function rects(l: Layout): Map<string, Rect> {
  const out = new Map<string, Rect>();
  const walk = (n: Node, r: Rect): void => {
    if (n.type === "group") {
      out.set(n.id, r);
      return;
    }
    let at = 0;
    n.children.forEach((child, i) => {
      const size = n.sizes[i] ?? 0;
      walk(child, n.dir === "row" ? { x: r.x + at * r.w, y: r.y, w: size * r.w, h: r.h } : { x: r.x, y: r.y + at * r.h, w: r.w, h: size * r.h });
      at += size;
    });
  };
  if (l.root) walk(l.root, { x: 0, y: 0, w: 1, h: 1 });
  if (l.max !== null && out.has(l.max)) {
    for (const id of out.keys()) out.set(id, id === l.max ? { x: 0, y: 0, w: 1, h: 1 } : { x: 0, y: 0, w: 0, h: 0 });
  }
  return out;
}

/** The draggable boundaries between panes. None while a group is maximised. */
export function sashes(l: Layout): Sash[] {
  const out: Sash[] = [];
  if (l.max !== null) return out;
  const walk = (n: Node, r: Rect): void => {
    if (n.type === "group") return;
    let at = 0;
    n.children.forEach((child, i) => {
      const size = n.sizes[i] ?? 0;
      const cr = n.dir === "row" ? { x: r.x + at * r.w, y: r.y, w: size * r.w, h: r.h } : { x: r.x, y: r.y + at * r.h, w: r.w, h: size * r.h };
      walk(child, cr);
      at += size;
      if (i < n.children.length - 1) {
        out.push({
          split: n.id,
          index: i,
          dir: n.dir,
          rect: n.dir === "row" ? { x: r.x + at * r.w, y: r.y, w: 0, h: r.h } : { x: r.x, y: r.y + at * r.h, w: r.w, h: 0 },
          span: n.dir === "row" ? r.w : r.h,
        });
      }
    });
  };
  if (l.root) walk(l.root, { x: 0, y: 0, w: 1, h: 1 });
  return out;
}

/** The group next to `id` on the given side: the one sharing the most edge, nearest first. */
export function neighbor(l: Layout, id: string, side: Side): string | null {
  const all = rects({ ...l, max: null });
  const from = all.get(id);
  if (!from) return null;
  const eps = 1e-6;
  let best: { id: string; overlap: number; gap: number } | null = null;
  for (const [other, r] of all) {
    if (other === id) continue;
    let gap: number;
    let overlap: number;
    if (side === "left" || side === "right") {
      gap = side === "right" ? r.x - (from.x + from.w) : from.x - (r.x + r.w);
      overlap = Math.min(from.y + from.h, r.y + r.h) - Math.max(from.y, r.y);
    } else {
      gap = side === "down" ? r.y - (from.y + from.h) : from.y - (r.y + r.h);
      overlap = Math.min(from.x + from.w, r.x + r.w) - Math.max(from.x, r.x);
    }
    if (gap < -eps || overlap <= eps) continue;
    if (!best || gap < best.gap - eps || (Math.abs(gap - best.gap) <= eps && overlap > best.overlap)) best = { id: other, overlap, gap };
  }
  return best?.id ?? null;
}

// ---- changing -------------------------------------------------------------------

/** Collapses what an edit left behind: empty groups, one-child splits, nested splits in the same direction, drifted sizes. */
function tidy(l: Layout): Layout {
  const fix = (n: Node): Node | null => {
    if (n.type === "group") {
      n.tabs = [...new Set(n.tabs)];
      if (n.tabs.length === 0) return null;
      if (!n.tabs.includes(n.active)) n.active = n.tabs[0]!;
      return n;
    }
    const children: Node[] = [];
    const sizes: number[] = [];
    n.children.forEach((child, i) => {
      const fixed = fix(child);
      if (!fixed) return;
      const size = Math.max(0, Number.isFinite(n.sizes[i]) ? n.sizes[i]! : 0) || 1 / n.children.length;
      if (fixed.type === "split" && fixed.dir === n.dir) {
        // A row inside a row is just more columns.
        fixed.children.forEach((c, j) => {
          children.push(c);
          sizes.push(size * (fixed.sizes[j] ?? 0));
        });
      } else {
        children.push(fixed);
        sizes.push(size);
      }
    });
    if (children.length === 0) return null;
    if (children.length === 1) return children[0]!;
    const total = sizes.reduce((a, b) => a + b, 0) || 1;
    n.children = children;
    // Sizes that already add up are left exactly as they are, so a saved layout reads back unchanged.
    n.sizes = Math.abs(total - 1) < 1e-9 ? sizes : sizes.map((s) => s / total);
    return n;
  };
  l.root = l.root ? fix(l.root) : null;
  const all = groups(l);
  if (!all.some((g) => g.id === l.focus)) l.focus = all[0]?.id ?? null;
  if (l.max !== null && !all.some((g) => g.id === l.max)) l.max = null;
  // One group on its own is already as large as it gets.
  if (all.length < 2) l.max = null;
  // The keyboard never sits in a group hidden behind the maximised one.
  if (l.max !== null) l.focus = l.max;
  return l;
}

function newGroup(l: Layout, pane: string): Group {
  return { type: "group", id: `g${l.seq++}`, tabs: [pane], active: pane };
}

/** Puts `node` beside the group `target`, taking `share` of its space. */
function insertBeside(l: Layout, target: string, node: Node, side: Side, share = 0.5): void {
  const dir: Dir = side === "left" || side === "right" ? "row" : "col";
  const before = side === "left" || side === "up";
  const at = parentOf(l.root, target);
  const s = Math.min(0.9, Math.max(0.1, share));
  if (at && at.split.dir === dir) {
    const size = at.split.sizes[at.index] ?? 0;
    at.split.sizes[at.index] = size * (1 - s);
    at.split.children.splice(before ? at.index : at.index + 1, 0, node);
    at.split.sizes.splice(before ? at.index : at.index + 1, 0, size * s);
    return;
  }
  const old = at ? at.split.children[at.index]! : l.root!;
  const split: Split = { type: "split", id: `s${l.seq++}`, dir, children: before ? [node, old] : [old, node], sizes: before ? [s, 1 - s] : [1 - s, s] };
  if (at) at.split.children[at.index] = split;
  else l.root = split;
}

export interface Where {
  /** The group to open in or beside. Default: the focused group. */
  group?: string | null;
  /** "center" adds a tab; a side makes a new group there. Default "center". */
  zone?: Zone;
  /** Tab position for "center". Default: after the active tab. */
  index?: number;
  /** Share of the target group's space a new group takes. */
  share?: number;
  /** Leave the keyboard focus where it is. */
  background?: boolean;
}

/** Shows a pane: focuses it if it is already somewhere, otherwise adds it where asked. */
export function open(layout: Layout, pane: string, where: Where = {}): Layout {
  const l = clone(layout);
  const existing = groupOf(l, pane);
  if (existing) {
    existing.active = pane;
    if (!where.background) l.focus = existing.id;
    if (l.max !== null && l.max !== existing.id && !where.background) l.max = null;
    return l;
  }
  if (!l.root) {
    const g = newGroup(l, pane);
    l.root = g;
    l.focus = g.id;
    return l;
  }
  const target = findGroup(l, where.group ?? null) ?? focused(l)!;
  const zone = where.zone ?? "center";
  if (zone === "center") {
    const at = where.index ?? target.tabs.indexOf(target.active) + 1;
    target.tabs.splice(Math.min(Math.max(0, at), target.tabs.length), 0, pane);
    if (!where.background) {
      target.active = pane;
      l.focus = target.id;
      if (l.max !== null && l.max !== target.id) l.max = null;
    }
    return l;
  }
  const g = newGroup(l, pane);
  insertBeside(l, target.id, g, zone, where.share);
  if (!where.background) {
    l.focus = g.id;
    l.max = null;
  }
  return tidy(l);
}

/** Makes a new group at an outer edge of the whole dock. */
export function openAtEdge(layout: Layout, pane: string, side: Side, share = 0.3): Layout {
  if (has(layout, pane) || !layout.root) return open(layout, pane);
  const l = clone(layout);
  const g = newGroup(l, pane);
  const dir: Dir = side === "left" || side === "right" ? "row" : "col";
  const before = side === "left" || side === "up";
  const s = Math.min(0.9, Math.max(0.1, share));
  l.root = { type: "split", id: `s${l.seq++}`, dir, children: before ? [g, l.root!] : [l.root!, g], sizes: before ? [s, 1 - s] : [1 - s, s] };
  l.focus = g.id;
  l.max = null;
  return tidy(l);
}

export function close(layout: Layout, pane: string): Layout {
  const l = clone(layout);
  const g = groupOf(l, pane);
  if (!g) return layout;
  const at = g.tabs.indexOf(pane);
  g.tabs.splice(at, 1);
  // The tab that slides into the gap takes over, like every tab bar people know.
  if (g.active === pane) g.active = g.tabs[Math.min(at, g.tabs.length - 1)] ?? "";
  if (g.tabs.length === 0 && l.focus === g.id) {
    const order = groups(l);
    const i = order.findIndex((x) => x.id === g.id);
    l.focus = (order[i - 1] ?? order[i + 1])?.id ?? null;
  }
  return tidy(l);
}

/** Closes every pane the test matches. */
export function closeWhere(layout: Layout, test: (pane: string) => boolean): Layout {
  let l = layout;
  for (const pane of panes(layout)) if (test(pane)) l = close(l, pane);
  return l;
}

export function activate(layout: Layout, pane: string): Layout {
  const g = groupOf(layout, pane);
  if (!g) return layout;
  if (g.active === pane && layout.focus === g.id && (layout.max === null || layout.max === g.id)) return layout;
  const l = clone(layout);
  const group = groupOf(l, pane)!;
  group.active = pane;
  l.focus = group.id;
  if (l.max !== null && l.max !== group.id) l.max = null;
  return l;
}

export function focusGroup(layout: Layout, id: string): Layout {
  if (layout.focus === id || !findGroup(layout, id)) return layout;
  return { ...layout, focus: id, max: layout.max !== null && layout.max !== id ? null : layout.max };
}

/** Moves a pane to another group (`center`) or to a new group on one of its sides. */
export function move(layout: Layout, pane: string, target: string, zone: Zone, index?: number): Layout {
  const from = groupOf(layout, pane);
  const to = findGroup(layout, target);
  if (!from || !to) return layout;
  if (zone === "center") {
    const l = clone(layout);
    const src = groupOf(l, pane)!;
    const dst = findGroup(l, target)!;
    const old = src.tabs.indexOf(pane);
    let at = index ?? dst.tabs.length;
    src.tabs.splice(old, 1);
    if (src === dst && at > old) at--;
    if (src.active === pane && src !== dst) src.active = src.tabs[Math.min(old, src.tabs.length - 1)] ?? "";
    dst.tabs.splice(Math.min(Math.max(0, at), dst.tabs.length), 0, pane);
    dst.active = pane;
    l.focus = dst.id;
    // A tab moved out of the maximised group is followed, not left hidden behind it.
    if (l.max !== null && l.max !== dst.id) l.max = null;
    return tidy(l);
  }
  // Splitting a group with its only tab would put it back where it was.
  if (from.id === to.id && from.tabs.length === 1) return layout;
  const l = clone(layout);
  const src = groupOf(l, pane)!;
  const old = src.tabs.indexOf(pane);
  src.tabs.splice(old, 1);
  if (src.active === pane) src.active = src.tabs[Math.min(old, src.tabs.length - 1)] ?? "";
  const g = newGroup(l, pane);
  insertBeside(l, target, g, zone);
  l.focus = g.id;
  l.max = null;
  return tidy(l);
}

/** Moves the pane one group over in a direction; at the edge of the dock it gets a new group there. */
export function movePane(layout: Layout, pane: string, side: Side): Layout {
  const from = groupOf(layout, pane);
  if (!from) return layout;
  const next = neighbor(layout, from.id, side);
  if (next) return move(layout, pane, next, "center");
  return move(layout, pane, from.id, side);
}

/** Swaps one pane id for another in place, keeping its tab position. */
export function replace(layout: Layout, pane: string, next: string): Layout {
  if (pane === next || !has(layout, pane)) return layout;
  if (has(layout, next)) return activate(close(layout, pane), next);
  const l = clone(layout);
  const g = groupOf(l, pane)!;
  g.tabs[g.tabs.indexOf(pane)] = next;
  if (g.active === pane) g.active = next;
  return l;
}

/** The next (or previous) tab in the focused group. */
export function cycle(layout: Layout, delta: number): Layout {
  const g = focused(layout);
  if (!g || g.tabs.length < 2) return layout;
  const n = g.tabs.length;
  const i = (((g.tabs.indexOf(g.active) + delta) % n) + n) % n;
  return activate(layout, g.tabs[i]!);
}

/** Moves the active tab left or right within its group. */
export function shiftTab(layout: Layout, pane: string, delta: number): Layout {
  const g = groupOf(layout, pane);
  if (!g) return layout;
  const i = g.tabs.indexOf(pane);
  const j = Math.min(g.tabs.length - 1, Math.max(0, i + delta));
  if (i === j) return layout;
  const l = clone(layout);
  const group = groupOf(l, pane)!;
  group.tabs.splice(i, 1);
  group.tabs.splice(j, 0, pane);
  return l;
}

export function focusSide(layout: Layout, side: Side): Layout {
  const g = focused(layout);
  if (!g) return layout;
  const next = neighbor(layout, g.id, side);
  return next ? focusGroup({ ...layout, max: null }, next) : layout;
}

export function toggleMax(layout: Layout, id?: string): Layout {
  if (id !== undefined && !findGroup(layout, id)) return layout;
  const g = findGroup(layout, id ?? layout.focus) ?? focused(layout);
  if (!g || groups(layout).length < 2) return layout.max === null ? layout : { ...layout, max: null };
  return { ...layout, max: layout.max === g.id ? null : g.id, focus: g.id };
}

/** Drags the boundary after child `index` of a split by `delta` (a fraction of the split). Neither side goes below `min`. */
export function resize(layout: Layout, splitId: string, index: number, delta: number, min = 0.08): Layout {
  const l = clone(layout);
  const find = (n: Node | null): Split | null => {
    if (!n || n.type === "group") return null;
    if (n.id === splitId) return n;
    for (const c of n.children) {
      const hit = find(c);
      if (hit) return hit;
    }
    return null;
  };
  const split = find(l.root);
  if (!split || !Number.isInteger(index) || index < 0 || index >= split.sizes.length - 1 || !Number.isFinite(delta)) return layout;
  const a = split.sizes[index]!;
  const b = split.sizes[index + 1]!;
  // A minimum that makes no sense must not be able to squeeze a pane to nothing.
  const lo = Math.min(Number.isFinite(min) ? Math.max(1e-4, min) : 0.08, a, b);
  const d = Math.min(b - lo, Math.max(lo - a, delta));
  split.sizes[index] = a + d;
  split.sizes[index + 1] = b - d;
  return l;
}

/** Gives every pane in each split the same share. */
export function equalize(layout: Layout): Layout {
  const l = clone(layout);
  const walk = (n: Node | null): void => {
    if (!n || n.type === "group") return;
    n.sizes = n.children.map(() => 1 / n.children.length);
    n.children.forEach(walk);
  };
  walk(l.root);
  return l;
}

/** The least room a node needs for every group in it to get `minW` by `minH`. */
function need(n: Node, minW: number, minH: number): { w: number; h: number } {
  if (n.type === "group") return { w: minW, h: minH };
  const kids = n.children.map((c) => need(c, minW, minH));
  const sum = (list: number[]): number => list.reduce((a, b) => a + b, 0);
  return n.dir === "row" ? { w: sum(kids.map((k) => k.w)), h: Math.max(...kids.map((k) => k.h)) } : { w: Math.max(...kids.map((k) => k.w)), h: sum(kids.map((k) => k.h)) };
}

/** Whether a dock of this size has room for every group to be at least `minW` by `minH`. */
export function fits(layout: Layout, width: number, height: number, minW: number, minH: number): boolean {
  if (!layout.root) return true;
  const n = need(layout.root, minW, minH);
  return n.w <= width + 1e-6 && n.h <= height + 1e-6;
}

/**
 * Widens any group that is under `minW` by `minH` in a dock of this size, taking the room from its
 * neighbours in proportion to what they have to spare. A split with no room for all its minimums is left alone.
 */
export function fit(layout: Layout, width: number, height: number, minW: number, minH: number): Layout {
  if (!layout.root || !(width > 0) || !(height > 0)) return layout;
  const l = clone(layout);
  let changed = false;
  const walk = (n: Node, w: number, h: number): void => {
    if (n.type === "group") return;
    const row = n.dir === "row";
    const extent = row ? w : h;
    const mins = n.children.map((c) => {
      const m = need(c, minW, minH);
      return (row ? m.w : m.h) / extent;
    });
    const total = mins.reduce((a, b) => a + b, 0);
    // The room handed down by the split above is a product of fractions: allow for its rounding.
    if (total <= 1 + 1e-9 && n.sizes.some((s, i) => s < mins[i]! - 1e-9)) {
      const over = n.sizes.map((s, i) => Math.max(0, s - mins[i]!));
      const spare = 1 - total;
      const sum = over.reduce((a, b) => a + b, 0);
      n.sizes = n.sizes.map((_s, i) => mins[i]! + (sum > 0 ? (over[i]! / sum) * spare : spare / n.sizes.length));
      changed = true;
    }
    n.children.forEach((c, i) => walk(c, row ? w * n.sizes[i]! : w, row ? h : h * n.sizes[i]!));
  };
  walk(l.root!, width, height);
  return changed ? l : layout;
}

/** Deeper than anyone can build by hand, shallow enough that a damaged file cannot exhaust the stack. */
const MAX_DEPTH = 64;

/** Rebuilds a layout from untrusted data (a saved file), dropping panes that no longer exist. */
export function sanitize(raw: unknown, valid: (pane: string) => boolean): Layout {
  const l = empty();
  const seen = new Set<string>();
  const ids = new Set<string>();
  // A saved id is kept unless it could clash with ids made later: "g" or "s" followed by a number too large to count past.
  const usable = (want: unknown): want is string => typeof want === "string" && want.length > 0 && want.length <= 64 && !ids.has(want) && (!/^[gs]\d/.test(want) || /^[gs]\d{1,12}$/.test(want));
  const uid = (prefix: string, want: unknown): string => {
    let id = usable(want) ? want : `${prefix}${l.seq++}`;
    while (ids.has(id)) id = `${prefix}${l.seq++}`;
    ids.add(id);
    return id;
  };
  const build = (n: unknown, depth: number): Node | null => {
    if (!n || typeof n !== "object" || depth > MAX_DEPTH) return null;
    const node = n as Record<string, unknown>;
    if (node.type === "group") {
      const tabs = (Array.isArray(node.tabs) ? node.tabs : []).filter((t): t is string => typeof t === "string" && !seen.has(t) && valid(t));
      tabs.forEach((t) => seen.add(t));
      if (tabs.length === 0) return null;
      return { type: "group", id: uid("g", node.id), tabs, active: typeof node.active === "string" && tabs.includes(node.active) ? node.active : tabs[0]! };
    }
    if (node.type === "split") {
      const kids = Array.isArray(node.children) ? node.children : [];
      const sizes = Array.isArray(node.sizes) ? node.sizes : [];
      const children: Node[] = [];
      const kept: number[] = [];
      kids.forEach((k, i) => {
        const child = build(k, depth + 1);
        if (!child) return;
        children.push(child);
        const s = sizes[i];
        kept.push(typeof s === "number" && Number.isFinite(s) && s >= 1e-9 ? s : 1 / kids.length);
      });
      if (children.length === 0) return null;
      return { type: "split", id: uid("s", node.id), dir: node.dir === "col" ? "col" : "row", children, sizes: kept };
    }
    return null;
  };
  const r = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  l.root = build(r.root, 0);
  // A counter from a damaged file could be too large to count up from.
  const seq = typeof r.seq === "number" && Number.isFinite(r.seq) && r.seq < 1e9 ? Math.floor(r.seq) : 1;
  l.seq = Math.max(l.seq, seq, 1);
  // Ids made from here on must not collide with ones that were kept.
  for (const id of ids) {
    const n = /^[gs]\d+$/.test(id) ? Number(id.slice(1)) : -1;
    if (n >= l.seq) l.seq = n + 1;
  }
  l.focus = typeof r.focus === "string" ? r.focus : null;
  l.max = typeof r.max === "string" ? r.max : null;
  return tidy(l);
}
