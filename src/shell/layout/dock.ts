/**
 * Draws a layout and lets people rearrange it: drag a tab to another group or
 * to an edge to split, drag the line between panes to resize, double-click a
 * tab to give it the whole window.
 *
 * Panes are not children of their groups. They sit in one flat layer and are
 * positioned over the group they belong to, so moving a pane never re-parents
 * it: a preview keeps its page and a terminal keeps its screen.
 */
import { Emitter, h } from "../dom";
import { icons } from "../icons";
import { menu, toast, type MenuItem } from "../menu";
import { boxOf, calm, depart, DUR, EASE, glide, halt, leave, ListMotion, play, type Box } from "../motion";
import { iconOf, kindOf, split as splitId, type Badge, type PaneHandle, type PaneView } from "../panes";
import * as tree from "./tree";
import type { Layout, Side, Where, Zone } from "./tree";

const TAB_H = 38;
const MIN_PX = 150;
/** The least height a group is useful at: its tab strip and a few lines under it. */
const MIN_H = 110;
const DRAG_SLOP = 5;

interface Mounted {
  wrap: HTMLElement;
  view: PaneView | null;
  title: string;
  badge: Badge;
  shown: boolean;
  /** It has been in front before: brought back, it is simply there (see `again` in render). */
  seen?: boolean;
}

interface Frame {
  el: HTMLElement;
  tabs: HTMLElement;
  /** What the tab strip was last drawn from. */
  sig?: string;
  /** Carries the tabs from one drawing of the strip to the next. */
  motion: ListMotion;
}

/** Where everything on screen was, just before a change. */
interface Picture {
  frames: Map<string, Box>;
  panes: Map<string, { box: Box; group: string }>;
  max: string | null;
}

/** Something a change removed, kept on the page until it has been seen leaving. */
interface Retired {
  el: HTMLElement;
  box: Box;
}

const near = (a: number, b: number): boolean => Math.abs(a - b) < 1.5;

/** A journey: where it starts (or ends, for something leaving) and where it rests. */
interface Trip {
  far: Keyframe;
  rest: Keyframe;
}

/**
 * How a box that exists on only one side of a change comes or goes. A new pane has one edge the old
 * layout did not have (where it split off from its neighbour), so it comes from the opposite edge:
 * at the side of the dock it slides in whole, between two panes it is uncovered from its fixed edge.
 * Nothing is squashed on the way. Returns the far end of that journey and the resting end.
 */
function trip(box: Box, others: Box[], dock: Box): Trip {
  const edge = (v: number, across: boolean): boolean =>
    near(v, across ? dock.x : dock.y) ||
    near(v, across ? dock.x + dock.w : dock.y + dock.h) ||
    others.some((o) =>
      across
        ? (near(o.x, v) || near(o.x + o.w, v)) && o.y < box.y + box.h - 1 && o.y + o.h > box.y + 1
        : (near(o.y, v) || near(o.y + o.h, v)) && o.x < box.x + box.w - 1 && o.x + o.w > box.x + 1,
    );
  const left = !edge(box.x, true);
  const right = !edge(box.x + box.w, true);
  const top = !edge(box.y, false);
  const bottom = !edge(box.y + box.h, false);
  const slide = (x: number, y: number): Trip => ({ far: { transform: `translate(${x}px, ${y}px)` }, rest: { transform: "translate(0px, 0px)" } });
  const wipe = (t: number, r: number, b: number, l: number): Trip => ({ far: { clipPath: `inset(${t}% ${r}% ${b}% ${l}%)` }, rest: { clipPath: "inset(0% 0% 0% 0%)" } });
  if (left !== right && top === bottom) {
    if (left && near(box.x + box.w, dock.x + dock.w)) return slide(box.w, 0);
    if (right && near(box.x, dock.x)) return slide(-box.w, 0);
    return left ? wipe(0, 0, 0, 100) : wipe(0, 100, 0, 0);
  }
  if (top !== bottom && left === right) {
    if (top && near(box.y + box.h, dock.y + dock.h)) return slide(0, box.h);
    if (bottom && near(box.y, dock.y)) return slide(0, -box.h);
    return top ? wipe(100, 0, 0, 0) : wipe(0, 0, 100, 0);
  }
  // No single way in or out (the first pane, one swapped for another): it fades where it stands.
  return { far: { opacity: 0, transform: "scale(.985)" }, rest: { opacity: 1, transform: "scale(1)" } };
}

/** From the box it had to the whole of the box it has: the corner travels, the rest is uncovered. Nothing is stretched. */
function grown(from: Box, to: Box, solid: boolean): Keyframe[] {
  // Solid, so that what it grows over does not show through it on the way.
  const hold: Keyframe = solid ? { zIndex: 2, backgroundColor: "var(--bg)" } : { zIndex: 2 };
  return [
    {
      transform: `translate(${from.x - to.x}px, ${from.y - to.y}px)`,
      clipPath: `inset(0px ${Math.max(0, to.w - from.w)}px ${Math.max(0, to.h - from.h)}px 0px)`,
      ...hold,
    },
    { transform: "translate(0px, 0px)", clipPath: "inset(0px 0px 0px 0px)", ...hold },
  ];
}

/**
 * A copy of a pane as it looked, for the moment it takes to leave. Closing a pane tears down what it
 * showed straight away (an editor, a terminal), so the real thing would leave as an empty box.
 */
function copyOf(wrap: HTMLElement): HTMLElement {
  const copy = wrap.cloneNode(true) as HTMLElement;
  copy.removeAttribute("data-pane");
  // A copied frame would load its page a second time.
  for (const frame of copy.querySelectorAll("iframe")) {
    frame.removeAttribute("src");
    frame.removeAttribute("srcdoc");
  }
  // A copy starts scrolled to the top; it must show the lines the pane was showing.
  const real = wrap.querySelectorAll<HTMLElement>("*");
  const twin = copy.querySelectorAll<HTMLElement>("*");
  const scrolled: [HTMLElement, number, number][] = [];
  real.forEach((el, i) => {
    if ((el.scrollTop || el.scrollLeft) && twin[i]) scrolled.push([twin[i]!, el.scrollTop, el.scrollLeft]);
  });
  wrap.after(copy);
  for (const [el, top, left] of scrolled) {
    el.scrollTop = top;
    el.scrollLeft = left;
  }
  return copy;
}

export class Dock {
  readonly el = h("div", { class: "dock" });
  /** Fires after every change, with the new layout. */
  readonly changed = new Emitter<Layout>();
  /** Fires when a pane has been closed and disposed. */
  readonly closed = new Emitter<string>();
  private readonly framesEl = h("div", { class: "dock-frames" });
  private readonly layer = h("div", { class: "dock-panes" });
  private readonly sashEl = h("div", { class: "dock-sashes" });
  private readonly hint = h("div", { class: "drop-hint", hidden: true });
  private layoutValue: Layout = tree.empty();
  private readonly frames = new Map<string, Frame>();
  private readonly mounted = new Map<string, Mounted>();
  private readonly titles = new Map<string, string>();
  private readonly badges = new Map<string, Badge>();
  private readonly sashNodes = new Map<string, HTMLElement>();
  /** While a change is being drawn with motion: what it removed, to be shown leaving. */
  private retired: Map<string, Retired> | null = null;
  private before: Picture | null = null;
  /** How many moves are in flight; the dock carries `animate` while there are any. */
  private flights = 0;
  /** Where a tab was let go, so it settles into its slot from there. */
  private readonly dropped = new Map<string, Box>();

  constructor() {
    this.el.append(this.framesEl, this.layer, this.sashEl, this.hint);
    // Focus that lands inside a cross-origin frame (the preview) never reaches us as an event.
    window.addEventListener("blur", () => {
      setTimeout(() => {
        const active = document.activeElement;
        if (!(active instanceof HTMLIFrameElement)) return;
        const wrap = active.closest<HTMLElement>(".pane");
        const pane = wrap?.dataset.pane;
        if (pane) this.apply(tree.activate(this.layoutValue, pane), { animate: false, focus: false });
      }, 0);
    });
    // A smaller window (or a wider sidebar) must not leave a pane too thin to use.
    if (typeof ResizeObserver !== "undefined") {
      new ResizeObserver(() => {
        const box = this.el.getBoundingClientRect();
        if (box.width < 1 || box.height < 1) return;
        this.apply(tree.fit(this.layoutValue, box.width, box.height, MIN_PX, MIN_H), { animate: false, focus: false });
      }).observe(this.el);
    }
  }

  get layout(): Layout {
    return this.layoutValue;
  }

  // ---- public operations ------------------------------------------------------

  /** Replaces the whole layout (a project was opened, a preset was picked). */
  set(layout: Layout, animate = false): void {
    this.apply(layout, { animate, focus: false });
  }

  update(fn: (l: Layout) => Layout, opts: { animate?: boolean; focus?: boolean } = {}): void {
    this.apply(fn(this.layoutValue), { animate: opts.animate ?? true, focus: opts.focus ?? false });
  }

  has(pane: string): boolean {
    return tree.has(this.layoutValue, pane);
  }

  /** Shows a pane, creating its tab if needed, and gives it the keyboard unless asked not to. */
  open(pane: string, where: Where = {}): void {
    this.apply(tree.open(this.layoutValue, pane, where), { animate: true, focus: !where.background });
  }

  async close(pane: string): Promise<void> {
    if (!this.has(pane)) return;
    const { kind, arg } = splitId(pane);
    void kind;
    const ok = await (kindOf(pane)?.canClose?.(arg) ?? true);
    if (!ok) {
      // The press that asked may have left the keyboard on the tab's close button.
      this.focusActive();
      return;
    }
    this.apply(tree.close(this.layoutValue, pane), { animate: true, focus: true });
  }

  focus(pane: string): void {
    this.apply(tree.activate(this.layoutValue, pane), { animate: true, focus: true });
  }

  /** Gives the keyboard to whatever is showing in the focused group. */
  focusActive(): void {
    const pane = tree.activePane(this.layoutValue);
    if (pane) this.mounted.get(pane)?.view?.focus?.();
  }

  view(pane: string): PaneView | null {
    return this.mounted.get(pane)?.view ?? null;
  }

  titleOf(pane: string): string {
    return this.titles.get(pane) ?? kindOf(pane)?.title(splitId(pane).arg) ?? pane;
  }

  // ---- applying a layout --------------------------------------------------------

  /**
   * Keeps every group large enough to use. Tight groups take room from their neighbours. A new group
   * the window has no room for is not made: a new tab joins the group it would have split, and a tab
   * that was being moved stays where it was.
   */
  private roomy(prev: Layout, next: Layout): Layout {
    if (next === prev || !next.root) return next;
    const box = this.el.getBoundingClientRect();
    // Not on screen (the home screen is showing): there is nothing to measure against.
    if (box.width < 1 || box.height < 1) return next;
    if (!tree.fits(next, box.width, box.height, MIN_PX, MIN_H)) {
      const before = tree.groups(prev);
      const fresh = tree.groups(next).filter((g) => !before.some((b) => b.id === g.id));
      const grew = tree.groups(next).length > before.length;
      if (fresh.length === 1 && fresh[0]!.tabs.length === 1 && before.length > 0 && (grew || tree.fits(prev, box.width, box.height, MIN_PX, MIN_H))) {
        const made = fresh[0]!;
        const pane = made.tabs[0]!;
        if (tree.has(prev, pane)) {
          toast("There is no room for another pane here. Close one or make the window larger.");
          return prev;
        }
        const r = tree.rects(next).get(made.id)!;
        const x = r.x + r.w / 2;
        const y = r.y + r.h / 2;
        const old = tree.rects(prev);
        const host = before.find((g) => {
          const o = old.get(g.id);
          return !!o && x >= o.x && x <= o.x + o.w && y >= o.y && y <= o.y + o.h;
        });
        toast("There is no room for another pane, so this opened as a tab.");
        return tree.open(prev, pane, { group: host?.id ?? null, background: next.focus !== made.id });
      }
    }
    return tree.fit(next, box.width, box.height, MIN_PX, MIN_H);
  }

  private apply(wanted: Layout, opts: { animate: boolean; focus: boolean }): void {
    const prev = this.layoutValue;
    const next = this.roomy(prev, wanted);
    if (next === prev) {
      if (opts.focus) this.focusActive();
      return;
    }
    // With motion: note where everything is, put it all in its new place at once, then carry each thing
    // across with a transform. Nothing is laid out again while it moves.
    const box = opts.animate && !calm() && this.el.isConnected ? boxOf(this.el) : null;
    this.before = box && box.w > 1 && box.h > 1 ? this.picture() : null;
    this.retired = this.before ? new Map() : null;
    this.layoutValue = next;
    this.render();
    if (this.before && box) this.carry(this.before, this.retired!, box, prev, next);
    this.before = null;
    this.retired = null;
    if (opts.focus) this.focusActive();
    this.changed.emit(next);
  }

  private picture(): Picture {
    const frames = new Map<string, Box>();
    for (const [id, frame] of this.frames) if (!frame.el.classList.contains("gone")) frames.set(id, boxOf(frame.el));
    const panes = new Map<string, { box: Box; group: string }>();
    for (const [pane, m] of this.mounted) if (m.shown) panes.set(pane, { box: boxOf(m.wrap), group: tree.groupOf(this.layoutValue, pane)?.id ?? "" });
    return { frames, panes, max: this.layoutValue.max };
  }

  /** Counts a move in flight, so `animate` stays on the dock until the last one lands. */
  private fly(anim: Animation | null | undefined): void {
    if (!anim) return;
    this.flights++;
    this.el.classList.add("animate");
    const land = (): void => {
      if (--this.flights === 0) this.el.classList.remove("animate");
    };
    anim.finished.then(land, land);
  }

  /**
   * Shows the change that was just made. Everything already has its new size: text takes its new
   * shape at once and is never stretched. What moves is what changed place: tab strips and panes
   * travel to where they now are, a new pane slides in or is uncovered, a closed one slides away
   * over its neighbour, and a pane filling the window is uncovered outwards from where it was.
   */
  private carry(before: Picture, retired: Map<string, Retired>, dock: Box, was: Layout, now: Layout): void {
    const groups = tree.groups(now);
    const live = groups.filter((g) => now.max === null || now.max === g.id);
    halt([...this.frames.values()].map((f) => f.el));
    halt([...this.mounted.values()].flatMap((m) => [m.wrap, ...m.wrap.children]));
    const after = new Map<string, Box>();
    for (const g of live) after.set(g.id, boxOf(this.frames.get(g.id)!.el));
    const maxing = was.max !== now.max;
    const count = tree.groups(was).length;
    // Closing is quicker than opening; filling the window or giving it back is the one large move.
    const duration = maxing ? DUR.emph : groups.length > count ? DUR.move : groups.length < count ? DUR.std : DUR.move - 20;
    const easing = EASE.move;
    const old = [...before.frames.values()];
    for (const g of live) {
      const frame = this.frames.get(g.id)!;
      const to = after.get(g.id)!;
      const from = before.frames.get(g.id);
      const wrap = this.mounted.get(g.active)?.wrap;
      const shown = before.panes.get(g.active);
      if (from && maxing && now.max === g.id) {
        // Filling the window: its corner stays where it was and the rest of it is uncovered from there.
        this.fly(play(frame.el, grown(from, to, true), { duration, easing }));
        if (wrap) this.fly(play(wrap, grown(from, to, false), { duration, easing }));
      } else if (from && maxing) {
        // Giving the window back: it has its own size at once and travels home, corner first, as the others come up around it.
        const home = (solid: boolean): Keyframe[] => grown({ ...to, x: from.x, y: from.y }, to, solid);
        this.fly(play(frame.el, home(true), { duration, easing }));
        if (wrap) this.fly(play(wrap, home(false), { duration, easing }));
      } else if (from) {
        this.fly(glide(frame.el, from, to, { duration, easing, scale: false }));
        if (wrap && shown?.group === g.id) this.settle(wrap, shown.box, { duration, easing });
      } else if (before.max !== null && now.max === null) {
        // Back from behind a maximised pane: it was always there, so it only fades up.
        this.fly(play(frame.el, [{ opacity: 0 }, { opacity: 1 }], { duration: DUR.std, easing: "ease-out" }));
        if (wrap) this.fly(play(wrap, [{ opacity: 0 }, { opacity: 1 }], { duration: DUR.std, easing: "ease-out" }));
      } else {
        const { far, rest } = trip(to, old, dock);
        this.fly(play(frame.el, [far, rest], { duration, easing }));
        if (wrap) this.fly(play(wrap, [far, rest], { duration, easing }));
      }
    }
    const fresh = [...after.values()];
    for (const { el, box } of retired.values()) {
      if (maxing && now.max !== null) {
        // Covered by the pane that is filling the window.
        el.classList.add("fading");
        const anim = play(el, [{ visibility: "visible", opacity: 1 }, { visibility: "visible", opacity: 0 }], { duration: DUR.std, easing: "ease-out" });
        const done = (): void => el.classList.remove("fading");
        if (anim) anim.finished.then(done, done);
        else done();
        this.fly(anim);
        continue;
      }
      // It leaves over the top of whatever has already taken its place.
      const { far, rest } = trip(box, fresh, dock);
      // Closed in front of another tab of its group: it goes quickly, so its text is not left hanging over the next one.
      const swapped = "opacity" in far && fresh.some((b) => b.x <= box.x + 1 && b.y <= box.y + 1 && b.x + b.w >= box.x + box.w - 1 && b.y + b.h >= box.y + box.h - 1);
      depart(el, [{ ...rest, zIndex: 3 }, { ...far, zIndex: 3 }], swapped ? { duration: DUR.exit, easing: EASE.exit } : { duration, easing });
      this.fly(el.getAnimations().find((a) => a.id === "codecork-move"));
    }
  }

  /** A pane that stayed in its group, now in a new box. */
  private settle(wrap: HTMLElement, from: Box, opts: { duration: number; easing: string }): void {
    const to = boxOf(wrap);
    this.fly(glide(wrap, from, to, { ...opts, scale: false }));
    // A picture of a page can stretch for a moment where words cannot, so the page fills its box all the way.
    const picture = wrap.querySelector<HTMLElement>(".stage");
    if (!picture) return;
    const now = boxOf(picture);
    const was = { x: from.x + (now.x - to.x), y: from.y + (now.y - to.y), w: from.w - (to.w - now.w), h: from.h - (to.h - now.h) };
    if (was.w < 1 || was.h < 1) return;
    // Its place is already carried by the pane around it; only its size is its own.
    this.fly(glide(picture, { ...was, x: now.x, y: now.y }, now, opts));
  }

  private handle(pane: string): PaneHandle {
    const dock = this;
    return {
      id: pane,
      arg: splitId(pane).arg,
      setTitle: (title) => {
        if (dock.titles.get(pane) === title) return;
        dock.titles.set(pane, title);
        dock.renderTabs();
      },
      setBadge: (badge) => {
        if ((dock.badges.get(pane) ?? null) === badge) return;
        dock.badges.set(pane, badge);
        dock.renderTabs();
      },
      close: () => void dock.close(pane),
      visible: () => tree.visible(dock.layoutValue, pane),
    };
  }

  private mount(pane: string): Mounted {
    let m = this.mounted.get(pane);
    if (m) return m;
    const wrap = h("div", { class: "pane", "data-pane": pane, "data-kind": splitId(pane).kind });
    m = { wrap, view: null, title: "", badge: null, shown: false };
    this.mounted.set(pane, m);
    this.layer.append(wrap);
    wrap.addEventListener("pointerdown", () => this.apply(tree.activate(this.layoutValue, pane), { animate: false, focus: false }), true);
    wrap.addEventListener("focusin", () => this.apply(tree.activate(this.layoutValue, pane), { animate: false, focus: false }));
    // A click on a part of the pane that takes no keyboard (a margin, the edge of a toolbar) still means
    // "this pane": its main control gets the keyboard, unless the click was selecting text.
    wrap.addEventListener("click", () => {
      if (document.activeElement !== document.body || !(window.getSelection()?.isCollapsed ?? true)) return;
      this.mounted.get(pane)?.view?.focus?.();
    });
    const kind = kindOf(pane);
    if (!kind) {
      wrap.append(h("div", { class: "pane-missing" }, "This tab cannot be shown."));
      return m;
    }
    try {
      m.view = kind.create(splitId(pane).arg, this.handle(pane));
      wrap.append(m.view.el);
    } catch (err) {
      console.error(`pane ${pane} failed to open`, err);
      wrap.append(h("div", { class: "pane-missing" }, `This tab could not open: ${(err as Error).message}`));
    }
    return m;
  }

  private render(): void {
    const l = this.layoutValue;
    const rects = tree.rects(l);
    // A pane hidden behind one that fills the window stays in the place it has without it: it is covered there and
    // uncovered there, and the page is the same whether it was just maximised or loaded that way.
    const home = l.max !== null ? tree.rects({ ...l, max: null }) : rects;
    const all = tree.groups(l);
    const live = new Set(all.map((g) => g.id));
    this.el.classList.toggle("maxed", l.max !== null);
    this.el.classList.toggle("empty", all.length === 0);

    for (const [id, frame] of this.frames) {
      if (live.has(id)) continue;
      const box = this.before?.frames.get(id);
      if (box && this.retired) this.retired.set(`group ${id}`, { el: frame.el, box });
      else frame.el.remove();
      this.frames.delete(id);
    }
    for (const g of all) {
      let frame = this.frames.get(g.id);
      if (!frame) {
        const tabs = h("div", { class: "tabs", role: "tablist" });
        // A mouse wheel moves along a crowded tab strip.
        tabs.addEventListener(
          "wheel",
          (e) => {
            if (tabs.scrollWidth <= tabs.clientWidth || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
            tabs.scrollLeft += e.deltaY;
            e.preventDefault();
          },
          { passive: false },
        );
        const el = h("div", { class: "group", "data-group": g.id }, tabs);
        const motion = new ListMotion(tabs, {
          axis: "x",
          key: (tab) => (tab.classList.contains("tab") ? tab.dataset.pane : null),
          active: ".tab.active",
          ink: "tab-ink",
          exits: true,
          from: (pane) => this.dropped.get(pane),
        });
        frame = { el, tabs, motion };
        this.frames.set(g.id, frame);
        this.framesEl.append(el);
        el.addEventListener("pointerdown", () => this.apply(tree.focusGroup(this.layoutValue, g.id), { animate: false, focus: false }), true);
        // A press anywhere on the strip brings the group forward and puts the keyboard in its pane.
        // Without this the press would leave the group looking focused and the keyboard nowhere.
        tabs.addEventListener("pointerdown", (e) => {
          if ((e.target as HTMLElement).closest("button")) return;
          this.apply(tree.focusGroup(this.layoutValue, g.id), { animate: false, focus: true });
        });
        tabs.addEventListener("mousedown", (e) => {
          if (!(e.target as HTMLElement).closest("button")) e.preventDefault();
        });
        tabs.addEventListener("dblclick", (e) => {
          if ((e.target as HTMLElement).closest("button.tab-x, .tab-actions")) return;
          this.apply(tree.toggleMax(this.layoutValue, g.id), { animate: true, focus: true });
        });
      }
      frame.el.classList.toggle("focused", l.focus === g.id);
      const gone = l.max !== null && l.max !== g.id;
      // Hidden behind a pane that is filling the window: it stays drawn, where it was, while that pane grows over it.
      const box = gone && !frame.el.classList.contains("gone") ? this.before?.frames.get(g.id) : undefined;
      if (box && this.retired) this.retired.set(`group ${g.id}`, { el: frame.el, box });
      frame.el.classList.toggle("gone", gone);
      const at = (gone ? home : rects).get(g.id)!;
      place(frame.el, at);
      frame.el.classList.toggle("edge-left", at.x < 1e-6);
      frame.el.classList.toggle("edge-top", at.y < 1e-6);
      frame.el.classList.toggle("edge-right", at.x + at.w > 1 - 1e-6);
    }

    // Panes: make the visible ones, place them, drop the closed ones.
    const present = new Set(tree.panes(l));
    for (const [pane, m] of this.mounted) {
      if (present.has(pane)) continue;
      const shown = this.before?.panes.get(pane);
      if (shown && this.retired) this.retired.set(`pane ${pane}`, { el: copyOf(m.wrap), box: shown.box });
      try {
        m.view?.dispose?.();
      } catch (err) {
        console.error(`pane ${pane} failed to close cleanly`, err);
      }
      m.wrap.remove();
      this.mounted.delete(pane);
      this.titles.delete(pane);
      this.badges.delete(pane);
      this.closed.emit(pane);
    }
    for (const g of all) {
      const hiddenGroup = l.max !== null && l.max !== g.id;
      const rect = (hiddenGroup ? home : rects).get(g.id)!;
      for (const pane of g.tabs) {
        const active = g.active === pane && !hiddenGroup;
        // A tab that has never been looked at costs nothing until it is.
        if (!active && !this.mounted.has(pane)) continue;
        const m = this.mount(pane);
        // Told while it can still be seen: a pane that keeps its place (an editor's scroll position) reads it now or never.
        if (!active && m.shown) {
          m.shown = false;
          m.view?.hidden?.();
          // Covered by a pane that is filling the window: it fades under it instead of vanishing.
          const shown = hiddenGroup ? this.before?.panes.get(pane) : undefined;
          if (shown && this.retired && this.before?.max === null) this.retired.set(`pane ${pane}`, { el: m.wrap, box: shown.box });
        }
        place(m.wrap, rect);
        if (active && !m.wrap.classList.contains("active")) {
          // Brought back to the front, what is inside it does not arrive a second time: only the pane
          // as a whole fades up. Back from behind a pane that filled the window, not even that, since
          // the pane is carried as one piece.
          if (m.seen && !calm()) {
            const back = this.before?.max != null && l.max === null;
            const marks = back ? ["again", "whole"] : ["again"];
            m.wrap.classList.add(...marks);
            requestAnimationFrame(() => requestAnimationFrame(() => m.wrap.classList.remove(...marks)));
          }
          m.seen = true;
        }
        m.wrap.classList.toggle("active", active);
        m.wrap.classList.toggle("focused", active && l.focus === g.id);
        if (active !== m.shown) {
          m.shown = active;
          if (active) queueMicrotask(() => m.view?.shown?.());
          else m.view?.hidden?.();
        }
      }
    }
    this.renderTabs();
    this.renderSashes();
  }

  /** Tells every visible pane its size may have changed (the window, the rail or a sash moved). */
  resized(): void {
    for (const m of this.mounted.values()) if (m.shown) m.view?.shown?.();
  }

  private renderTabs(): void {
    const l = this.layoutValue;
    for (const g of tree.groups(l)) {
      const frame = this.frames.get(g.id);
      if (!frame) continue;
      // Rebuilding the strip under the pointer would swallow the click that is in progress, so only do it when it differs.
      const multi = tree.groups(l).length > 1;
      const sig = JSON.stringify([g.tabs.map((t) => [t, this.titleOf(t), this.badges.get(t) ?? null]), g.active, l.max === g.id, multi]);
      if (frame.sig === sig) continue;
      frame.sig = sig;
      const nodes: HTMLElement[] = g.tabs.map((pane) => {
        const badge = this.badges.get(pane) ?? null;
        const tab = h(
          "div",
          {
            class: `tab${g.active === pane ? " active" : ""}${badge ? ` ${badge}` : ""}`,
            role: "tab",
            "aria-selected": g.active === pane ? "true" : "false",
            "data-pane": pane,
            title: this.titleOf(pane),
          },
          h("i", { class: "tab-icon", html: iconOf(pane) }),
          h("span", { class: "tab-title" }, this.titleOf(pane)),
          h("i", { class: "tab-badge" }),
          h("button", {
            class: "tab-x",
            type: "button",
            title: "Close",
            "aria-label": `Close ${this.titleOf(pane)}`,
            html: icons.x,
            onpointerdown: (e: PointerEvent) => e.stopPropagation(),
            onclick: (e: MouseEvent) => {
              e.stopPropagation();
              void this.close(pane);
            },
          }),
        );
        tab.addEventListener("pointerdown", (e) => this.tabDown(e, pane, tab));
        tab.addEventListener("auxclick", (e) => {
          if (e.button === 1) {
            e.preventDefault();
            void this.close(pane);
          }
        });
        tab.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          this.tabMenu(pane, { x: e.clientX, y: e.clientY });
        });
        return tab;
      });
      const actions = h(
        "div",
        { class: "tab-actions" },
        h("button", {
          class: "icon-btn",
          type: "button",
          title: l.max === g.id ? "Restore" : "Maximise",
          "aria-label": l.max === g.id ? "Restore" : "Maximise",
          html: l.max === g.id ? icons.minimize : icons.maximize,
          onclick: () => this.apply(tree.toggleMax(this.layoutValue, g.id), { animate: true, focus: true }),
        }),
      );
      // Tabs that stay slide to their new places, a new one arrives, a closed one fades where it was,
      // and the highlight glides to the tab now in front.
      const strip: HTMLElement[] = [...nodes, h("div", { class: "tab-fill" }), ...(multi ? [actions] : [])];
      const draw = (): void => {
        frame.tabs.replaceChildren(...strip);
        frame.tabs.querySelector<HTMLElement>(".tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
      };
      // The same tabs in the same places (only a badge came on or went off): nothing to carry, nothing to measure.
      if (frame.motion.unchanged(strip)) {
        frame.motion.quietly(draw);
        continue;
      }
      frame.motion.read();
      draw();
      frame.motion.play();
    }
  }

  private tabMenu(pane: string, at: { x: number; y: number }): void {
    const l = this.layoutValue;
    const g = tree.groupOf(l, pane);
    if (!g) return;
    const extra = kindOf(pane)?.menu?.(splitId(pane).arg) ?? [];
    const items: MenuItem[] = [
      ...extra,
      ...(extra.length ? [{ sep: true }] : []),
      { label: "Close", run: () => void this.close(pane) },
      { label: "Close others", disabled: g.tabs.length < 2, run: () => g.tabs.filter((t) => t !== pane).forEach((t) => void this.close(t)) },
      { sep: true },
      { label: "Split right", icon: icons.splitRight, disabled: g.tabs.length < 2, run: () => this.update((x) => tree.move(x, pane, g.id, "right"), { focus: true }) },
      { label: "Split down", icon: icons.splitDown, disabled: g.tabs.length < 2, run: () => this.update((x) => tree.move(x, pane, g.id, "down"), { focus: true }) },
      { label: l.max === g.id ? "Restore" : "Maximise", icon: icons.maximize, disabled: tree.groups(l).length < 2, run: () => this.update((x) => tree.toggleMax(x, g.id), { focus: true }) },
    ];
    menu(at, items);
  }

  // ---- resizing -------------------------------------------------------------------

  private renderSashes(): void {
    const list = tree.sashes(this.layoutValue);
    const live = new Set<string>();
    for (const s of list) {
      const key = `${s.split}:${s.index}`;
      live.add(key);
      let node = this.sashNodes.get(key);
      if (!node) {
        node = h("div", { class: "sash", role: "separator" });
        this.sashNodes.set(key, node);
        this.sashEl.append(node);
        node.addEventListener("pointerdown", (e) => this.sashDown(e, key));
        node.addEventListener("dblclick", () => this.apply(tree.equalize(this.layoutValue), { animate: true, focus: false }));
      }
      node.className = `sash ${s.dir}`;
      node.setAttribute("aria-orientation", s.dir === "row" ? "vertical" : "horizontal");
      node.style.left = `${s.rect.x * 100}%`;
      node.style.top = `${s.rect.y * 100}%`;
      node.style.width = s.dir === "row" ? "" : `${s.rect.w * 100}%`;
      node.style.height = s.dir === "row" ? `${s.rect.h * 100}%` : "";
    }
    for (const [key, node] of this.sashNodes) {
      if (live.has(key)) continue;
      node.remove();
      this.sashNodes.delete(key);
    }
  }

  private sashDown(e: PointerEvent, key: string): void {
    if (e.button !== 0) return;
    e.preventDefault();
    const node = this.sashNodes.get(key)!;
    const start = this.layoutValue;
    const sash = tree.sashes(start).find((s) => `${s.split}:${s.index}` === key);
    if (!sash) return;
    const box = this.el.getBoundingClientRect();
    const total = (sash.dir === "row" ? box.width : box.height) * sash.span;
    const from = sash.dir === "row" ? e.clientX : e.clientY;
    node.setPointerCapture(e.pointerId);
    node.classList.add("dragging");
    this.el.classList.add("resizing");
    const moveTo = (ev: PointerEvent): void => {
      const delta = ((sash.dir === "row" ? ev.clientX : ev.clientY) - from) / (total || 1);
      this.apply(tree.resize(start, sash.split, sash.index, delta, Math.min(0.45, MIN_PX / (total || 1))), { animate: false, focus: false });
      this.resized();
    };
    const up = (): void => {
      node.removeEventListener("pointermove", moveTo);
      node.removeEventListener("pointerup", up);
      node.removeEventListener("pointercancel", up);
      node.classList.remove("dragging");
      this.el.classList.remove("resizing");
      this.resized();
    };
    node.addEventListener("pointermove", moveTo);
    node.addEventListener("pointerup", up);
    node.addEventListener("pointercancel", up);
  }

  // ---- dragging tabs ---------------------------------------------------------------

  private tabDown(e: PointerEvent, pane: string, tab: HTMLElement): void {
    if (e.button !== 0) return;
    // No text selection and no native drag while a tab is being moved.
    e.preventDefault();
    this.apply(tree.activate(this.layoutValue, pane), { animate: false, focus: true });
    const startX = e.clientX;
    const startY = e.clientY;
    let dragging = false;
    let ghost: HTMLElement | null = null;
    let target: { group: string; zone: Zone; index?: number } | null = null;
    // The room the tab takes in a strip: its own width and the gap beside it.
    const room = tab.offsetWidth + 2;

    const onMove = (ev: PointerEvent): void => {
      if (!dragging) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < DRAG_SLOP) return;
        dragging = true;
        ghost = h("div", { class: "tab-ghost" }, h("i", { html: iconOf(pane) }), h("span", {}, this.titleOf(pane)));
        document.body.append(ghost);
        this.el.classList.add("dragging");
        document.body.classList.add("dragging-tab");
      }
      // The strip may have been redrawn under the pointer (a title changed): the tab stays out of sight while it is held.
      this.tabOf(pane)?.classList.add("held");
      ghost!.style.transform = `translate(${ev.clientX + 12}px, ${ev.clientY + 14}px)`;
      target = this.dropTarget(ev.clientX, ev.clientY, pane);
      this.showHint(target);
      this.part(pane, target, room);
    };
    const finish = (commit: boolean): void => {
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("pointercancel", onCancel, true);
      window.removeEventListener("keydown", onKey, true);
      this.hint.hidden = true;
      this.el.classList.remove("dragging");
      document.body.classList.remove("dragging-tab");
      const landing = dragging && commit && target?.index !== undefined;
      // Dropped between tabs, the tab itself carries on from under the pointer; anywhere else the picture of it fades.
      if (ghost && landing && !calm()) this.dropped.set(pane, boxOf(ghost));
      if (ghost && !landing) leave(ghost);
      else ghost?.remove();
      if (dragging && commit && target) {
        this.apply(tree.move(this.layoutValue, pane, target.group, target.zone, target.index), { animate: true, focus: true });
      }
      this.dropped.clear();
      // Strips that were not redrawn close ranks again.
      this.part(pane, null, room);
      this.tabOf(pane)?.classList.remove("held");
    };
    const onUp = (): void => finish(true);
    const onCancel = (): void => finish(false);
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        finish(false);
      }
    };
    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("pointercancel", onCancel, true);
    window.addEventListener("keydown", onKey, true);
    void tab;
  }

  private tabOf(pane: string): HTMLElement | null {
    for (const frame of this.frames.values()) for (const t of frame.tabs.querySelectorAll<HTMLElement>(".tab:not(.ghost)")) if (t.dataset.pane === pane) return t;
    return null;
  }

  /**
   * While a tab is held, the others get out of its way: the strip it came from closes up, and the
   * strip under the pointer opens a space where it would land. Only transforms: the tabs' real
   * places (which the drop is worked out from) do not change.
   */
  private part(pane: string, target: { group: string; index?: number } | null, room: number): void {
    const still = calm();
    for (const [id, frame] of this.frames) {
      const tabs = [...frame.tabs.querySelectorAll<HTMLElement>(".tab:not(.ghost)")];
      const from = tabs.findIndex((t) => t.dataset.pane === pane);
      const to = target && target.group === id && target.index !== undefined ? target.index : -1;
      const held = !!target && from >= 0 && tabs[from]!.classList.contains("held");
      tabs.forEach((t, i) => {
        let x = 0;
        if (!still && i !== from) {
          if (held && i > from) x -= room;
          if (to >= 0 && i >= to) x += room;
        }
        const value = x ? `translateX(${x}px)` : "";
        if (t.style.transform !== value) t.style.transform = value;
      });
    }
  }

  /** What dropping at a point would do: which group, and whether as a tab or as a split on one side. */
  private dropTarget(x: number, y: number, pane: string): { group: string; zone: Zone; index?: number } | null {
    const l = this.layoutValue;
    for (const g of tree.groups(l)) {
      const frame = this.frames.get(g.id);
      if (!frame || frame.el.classList.contains("gone")) continue;
      const r = frame.el.getBoundingClientRect();
      if (x < r.left || x > r.right || y < r.top || y > r.bottom) continue;
      if (y - r.top <= TAB_H) {
        // Over the tab strip: drop between tabs. Measured from where the tabs really are, not from where
        // they have moved to out of the way, or the answer would change as they move.
        const tabs = [...frame.tabs.querySelectorAll<HTMLElement>(".tab:not(.ghost)")];
        const base = frame.tabs.getBoundingClientRect().left - frame.tabs.scrollLeft;
        let index = tabs.length;
        for (let i = 0; i < tabs.length; i++) {
          if (x < base + tabs[i]!.offsetLeft + tabs[i]!.offsetWidth / 2) {
            index = i;
            break;
          }
        }
        return { group: g.id, zone: "center", index };
      }
      const fx = (x - r.left) / r.width;
      const fy = (y - r.top - TAB_H) / Math.max(1, r.height - TAB_H);
      const edge = 0.26;
      const own = tree.groupOf(l, pane);
      const sole = own?.id === g.id && own.tabs.length === 1;
      let zone: Zone = "center";
      const near = Math.min(fx, 1 - fx, fy, 1 - fy);
      if (near < edge && !sole) zone = near === fx ? "left" : near === 1 - fx ? "right" : near === fy ? "up" : "down";
      return { group: g.id, zone };
    }
    return null;
  }

  private showHint(target: { group: string; zone: Zone; index?: number } | null): void {
    const frame = target ? this.frames.get(target.group) : undefined;
    if (!target || !frame) {
      this.hint.hidden = true;
      return;
    }
    const box = this.el.getBoundingClientRect();
    const r = frame.el.getBoundingClientRect();
    let left = r.left;
    let top = r.top + TAB_H;
    let width = r.width;
    let height = r.height - TAB_H;
    this.hint.classList.toggle("line", target.index !== undefined);
    if (target.index !== undefined) {
      const tabs = [...frame.tabs.querySelectorAll<HTMLElement>(".tab:not(.ghost)")];
      const base = frame.tabs.getBoundingClientRect().left - frame.tabs.scrollLeft;
      const lastTab = tabs[tabs.length - 1];
      const at = tabs[target.index] ? base + tabs[target.index]!.offsetLeft : lastTab ? base + lastTab.offsetLeft + lastTab.offsetWidth : r.left;
      left = at - 1;
      top = r.top + 6;
      width = 2;
      height = TAB_H - 12;
    } else if (target.zone === "left") width /= 2;
    else if (target.zone === "right") {
      left += width / 2;
      width /= 2;
    } else if (target.zone === "up") height /= 2;
    else if (target.zone === "down") {
      top += height / 2;
      height /= 2;
    }
    this.hint.hidden = false;
    this.hint.style.left = `${left - box.left}px`;
    this.hint.style.top = `${top - box.top}px`;
    this.hint.style.width = `${width}px`;
    this.hint.style.height = `${height}px`;
  }
}

function place(el: HTMLElement, r: tree.Rect): void {
  el.style.left = `${r.x * 100}%`;
  el.style.top = `${r.y * 100}%`;
  el.style.width = `${r.w * 100}%`;
  el.style.height = `${r.h * 100}%`;
}

export type { Layout, Side, Where, Zone };
