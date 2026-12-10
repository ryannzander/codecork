/**
 * How things move. One small vocabulary of durations and curves (the same
 * values live in style/motion.css as custom properties), and the few helpers
 * CSS alone cannot give: taking something off the page after its exit has
 * played, and moving things that changed place (measure, change, measure,
 * animate the difference with a transform: nothing is laid out per frame).
 *
 * Everything here is skipped when motion is reduced: changes then land at once.
 */

export const DUR = { instant: 80, snap: 140, std: 220, move: 260, emph: 320, exit: 110, spring: 360 } as const;
export const EASE = {
  /** Fast away, long settle. For small things arriving: the answer to a click must start at once. */
  out: "cubic-bezier(.25, 1, .5, 1)",
  /** For what travels across the window: a short gathering of speed, then a long settle, so the eye can follow it. */
  move: "cubic-bezier(.2, 0, 0, 1)",
  /** Leaving: starts slowly and is gone. */
  exit: "cubic-bezier(.4, 0, 1, 1)",
  /** A spring that passes its target by a few percent and comes back: small things that should feel light. */
  spring: "linear(0, .061, .201, .372, .542, .693, .815, .908, .972, 1.013, 1.036, 1.045, 1.045, 1.041, 1.033, 1.025, 1.018, 1.011, 1.006, 1.003, 1, .999, .998, .998, 1)",
} as const;

export type MotionSetting = "system" | "on" | "off";

const root = document.documentElement;
const media = window.matchMedia("(prefers-reduced-motion: reduce)");
let setting: MotionSetting = "system";

/** True when movement should be left out: the setting says so, or the system does and the setting follows it. */
export function reduced(): boolean {
  return setting === "on" || (setting === "system" && media.matches);
}

function sync(): void {
  root.dataset.motion = reduced() ? "reduce" : "full";
}

/** The "Reduce motion" setting: follow the system, always, or never. */
export function setReduceMotion(value: MotionSetting | undefined): void {
  setting = value === "on" || value === "off" ? value : "system";
  sync();
}

media.addEventListener("change", sync);
sync();
// Entrances are for things that arrive later. What the first frame shows is simply there, so the
// class that turns them on is set once that frame has been painted.
let live = false;
requestAnimationFrame(() =>
  requestAnimationFrame(() => {
    live = true;
    root.classList.add("live");
  }),
);

/**
 * True when nothing should be measured or moved: motion is reduced, or the window is not up yet.
 * Until the first frame is on screen every helper here simply makes its change, so starting up costs
 * no extra layout.
 */
export function calm(): boolean {
  return !live || reduced();
}

// ---- knowing when everything has come to rest ---------------------------------------------

const running = new Set<Animation>();

function track(anim: Animation): Animation {
  running.add(anim);
  const drop = (): void => void running.delete(anim);
  anim.finished.then(drop, drop);
  return anim;
}

const endless = (a: Animation): boolean => a.effect?.getComputedTiming().iterations === Infinity;

/** True while anything is on its way somewhere. Things that loop for as long as they show (a spinner) do not count. */
export function busy(): boolean {
  if (running.size > 0 || document.querySelector("[data-leaving]")) return true;
  return document.getAnimations().some((a) => a.playState === "running" && !endless(a));
}

/** Resolves once nothing is moving. */
export function settled(): Promise<void> {
  return new Promise((resolve) => {
    const look = (): void => (busy() ? void requestAnimationFrame(look) : resolve());
    look();
  });
}

/** How many times longer than its animation an exit may take before it is cut short (raised by tools that slow the clock to look at frames). */
let patience = 1;

// Read by the interface tests, so they can wait for the window to come to rest instead of sleeping.
(window as unknown as { __motion: unknown }).__motion = { busy, settled, reduced, patience: (n: number) => void (patience = n) };

// ---- leaving --------------------------------------------------------------------------------

/**
 * Takes an element off the page after its exit has played. The exit itself is CSS: whatever
 * `[data-leaving]` changes on the element or inside it. While it plays the element is dead to the
 * keyboard, the pointer and screen readers, so closing something never blocks what is behind it.
 * With no exit styled, or motion reduced, it is removed at once.
 */
export function leave(el: HTMLElement, done?: () => void): void {
  if (el.dataset.leaving !== undefined) return;
  if (reduced() || !el.isConnected) {
    el.remove();
    done?.();
    return;
  }
  el.dataset.leaving = "";
  el.inert = true;
  el.setAttribute("aria-hidden", "true");
  let over = false;
  const finish = (): void => {
    if (over) return;
    over = true;
    clearTimeout(timer);
    el.remove();
    done?.();
  };
  // A window in the background does not advance its animations: never wait on them for ever.
  const timer = window.setTimeout(finish, 450 * patience);
  const exits = el.getAnimations({ subtree: true }).filter((a) => !endless(a));
  if (exits.length === 0) finish();
  else void Promise.allSettled(exits.map((a) => a.finished)).then(finish);
}

/**
 * The same, for an exit that is worked out rather than styled: plays `keyframes` (ending where the
 * element should vanish) and then takes it off the page.
 */
export function depart(el: HTMLElement, keyframes: Keyframe[], opts: { duration?: number; easing?: string } = {}): void {
  if (el.dataset.leaving !== undefined) return;
  const anim = el.isConnected ? play(el, keyframes, opts) : null;
  if (!anim) {
    el.remove();
    return;
  }
  el.dataset.leaving = "";
  el.inert = true;
  el.setAttribute("aria-hidden", "true");
  const finish = (): void => {
    clearTimeout(timer);
    el.remove();
  };
  const timer = window.setTimeout(finish, ((opts.duration ?? DUR.std) + 250) * patience);
  anim.finished.then(finish, finish);
}

/**
 * A dialog taken straight off the page by code that knows nothing about exits still gets one: a
 * copy takes its place for the moment it needs to fade. (Dialogs that scroll are closed with
 * `leave`, which keeps the real thing and so its scroll position.)
 */
function ghostExits(): void {
  new MutationObserver((records) => {
    if (reduced()) return;
    for (const record of records) {
      for (const node of record.removedNodes) {
        if (!(node instanceof HTMLElement) || !node.classList.contains("backdrop") || node.dataset.leaving !== undefined || node.classList.contains("ghost")) continue;
        const copy = node.cloneNode(true) as HTMLElement;
        copy.classList.add("ghost");
        // A picture of the dialog, not a second one: nothing in it may be found by a name the next dialog uses.
        for (const el of [copy, ...copy.querySelectorAll("[id], [name], [for]")]) for (const name of ["id", "name", "for"]) el.removeAttribute(name);
        document.body.append(copy);
        leave(copy);
      }
    }
  }).observe(document.body, { childList: true });
}
if (document.body) ghostExits();
else document.addEventListener("DOMContentLoaded", ghostExits, { once: true });

// ---- moving what changed place -----------------------------------------------------------------

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const boxOf = (el: Element): Box => {
  const r = el.getBoundingClientRect();
  return { x: r.x, y: r.y, w: r.width, h: r.height };
};

const moved = (a: Box, b: Box): boolean => Math.abs(a.x - b.x) > 0.5 || Math.abs(a.y - b.y) > 0.5 || Math.abs(a.w - b.w) > 0.5 || Math.abs(a.h - b.h) > 0.5;

export interface GlideOptions {
  duration?: number;
  easing?: string;
  /** Stretch from the old size as well as moving from the old place. Off for things with text that must not squash. */
  scale?: boolean;
  /** Extra properties held for the length of the move (e.g. zIndex to stay on top). */
  hold?: Keyframe;
  /** Opacity to start from. */
  fade?: number;
}

const MOVE_ID = "codecork-move";

/** Stops the moves in flight on these elements. Measure first: where they are now is where the next move starts. */
export function halt(els: Iterable<Element>): void {
  for (const el of els) for (const a of el.getAnimations()) if (a.id === MOVE_ID) a.cancel();
}

/** Plays `keyframes` on `el` as a move: counted by `busy()`, replaced by the next move on the same element. */
export function play(el: HTMLElement, keyframes: Keyframe[], opts: { duration?: number; easing?: string } = {}): Animation | null {
  if (calm()) return null;
  const anim = el.animate(keyframes, { duration: opts.duration ?? DUR.std, easing: opts.easing ?? EASE.out, fill: "none" });
  anim.id = MOVE_ID;
  return track(anim);
}

/** The element is already where it belongs (`to`); shows it travelling there from `from`. */
export function glide(el: HTMLElement, from: Box, to: Box, opts: GlideOptions = {}): Animation | null {
  if (calm() || !moved(from, to) || to.w < 1 || to.h < 1) return null;
  // Not stretched, and it has not changed place: there is nothing to show.
  if (opts.scale === false && opts.fade === undefined && Math.abs(from.x - to.x) < 0.5 && Math.abs(from.y - to.y) < 0.5) return null;
  const sx = opts.scale === false ? 1 : from.w / to.w;
  const sy = opts.scale === false ? 1 : from.h / to.h;
  const first: Keyframe = { transformOrigin: "0 0", transform: `translate(${from.x - to.x}px, ${from.y - to.y}px) scale(${sx}, ${sy})`, ...opts.hold };
  const last: Keyframe = { transformOrigin: "0 0", transform: "none", ...opts.hold };
  if (opts.fade !== undefined) {
    first.opacity = opts.fade;
    last.opacity = 1;
  }
  return play(el, [first, last], opts);
}

/**
 * Changes the page with `change`, then shows each of `els` travelling from where it was to where it
 * now is. Asked again mid-way, the next move starts from wherever things have got to.
 */
export function morph(els: HTMLElement[], change: () => void, opts: GlideOptions = {}): void {
  if (calm()) {
    change();
    return;
  }
  const before = els.map(boxOf);
  halt(els);
  change();
  els.forEach((el, i) => glide(el, before[i]!, boxOf(el), { duration: DUR.move, easing: EASE.move, ...opts }));
}

// ---- lists that are redrawn whole ---------------------------------------------------------------

export interface ListOptions {
  /** Which way the list runs. */
  axis?: "x" | "y";
  /** What makes an item the same item after a redraw. Items without a key are left alone. */
  key: (el: HTMLElement) => string | null | undefined;
  /** Selector for the selected item: its highlight glides from the old one to the new one. */
  active?: string;
  /** Class of the highlight drawn while it glides. */
  ink?: string;
  /** Where an item sits along the axis, when layout does not say (rows drawn in a moving window). */
  place?: (el: HTMLElement) => number;
  /** Return false to let a redraw through untouched (a scroll that only changes which rows are drawn). */
  when?: () => boolean;
  /** Items that go leave a fading copy behind. */
  exits?: boolean;
  /** Where an item starts from instead of where it was (a tab dropped from under the pointer). */
  from?: (key: string) => Box | undefined;
}

interface Spot {
  at: number;
  cross: number;
  size: number;
  thick: number;
  /** Where it is drawn right now, on the page. */
  box: Box;
  el: HTMLElement;
}

interface ListState {
  spots: Map<string, Spot>;
  active: string | null;
}

/**
 * Smooths a list whose items are thrown away and made again on every change. Call `read()` before a
 * redraw and `play()` after it: items that stayed glide to their new places, new ones arrive, ones
 * that went fade where they were, and the selection's highlight slides across.
 */
export class ListMotion {
  private state: ListState = { spots: new Map(), active: null };
  /** The first drawing is not an arrival: nothing makes an entrance until the list has been drawn once. */
  private drawn = false;
  private inkEl: HTMLElement | null = null;
  private inkAnim: Animation | null = null;
  /** How far along each looping animation was (a "working" dot), so a redraw does not start it over. */
  private loops = new Map<string, number>();
  /** How far along each item's entrance was, so a redraw in the middle of one does not cut it short. */
  private arrivals = new Map<string, number>();

  constructor(
    private readonly host: HTMLElement,
    private readonly opts: ListOptions,
  ) {}

  private items(): HTMLElement[] {
    return ([...this.host.children] as HTMLElement[]).filter((el) => el.dataset.leaving === undefined && el !== this.inkEl);
  }

  private spot(el: HTMLElement): Spot {
    const x = this.opts.axis === "x";
    const at = this.opts.place ? this.opts.place(el) : x ? el.offsetLeft : el.offsetTop;
    return { at, cross: x ? el.offsetTop : el.offsetLeft, size: x ? el.offsetWidth : el.offsetHeight, thick: x ? el.offsetHeight : el.offsetWidth, box: boxOf(el), el };
  }

  private loopsNow(): Map<string, Animation> {
    const out = new Map<string, Animation>();
    for (const a of this.host.getAnimations({ subtree: true })) {
      const name = loopKey(a);
      let item = (a.effect as KeyframeEffect).target as HTMLElement | null;
      while (item && item.parentElement !== this.host) item = item.parentElement;
      const key = item && name ? this.opts.key(item) : null;
      if (key) out.set(`${key}|${name}`, a);
    }
    return out;
  }

  private arrivalsNow(): Map<string, number> {
    const out = new Map<string, number>();
    for (const el of this.items()) {
      if (el.dataset.new === undefined) continue;
      const key = this.opts.key(el);
      const entrance = el.getAnimations().find((a) => a instanceof CSSAnimation && !endless(a));
      if (key && entrance && entrance.playState !== "finished" && typeof entrance.currentTime === "number") out.set(key, entrance.currentTime);
    }
    return out;
  }

  /** The new copy of an item that was still arriving goes on arriving from where the old one had got to. */
  private carryOn(arrivals: Map<string, number>): void {
    if (arrivals.size === 0) return;
    for (const el of this.items()) {
      const key = this.opts.key(el);
      const t = key ? arrivals.get(key) : undefined;
      if (t === undefined || el.dataset.new !== undefined) continue;
      el.dataset.new = "";
      const entrance = el.getAnimations().find((a) => a instanceof CSSAnimation && !endless(a));
      if (entrance) entrance.currentTime = t;
      unmarkLater(el);
    }
  }

  /** What the list shows, without measuring anything: which items, in which order, which one is selected. */
  private mark(els: Iterable<Node>): string {
    let out = "";
    for (const el of els) {
      if (!(el instanceof HTMLElement) || el === this.inkEl || el.dataset.leaving !== undefined) continue;
      out += `${this.opts.key(el) ?? ""}:${this.opts.active && el.matches(this.opts.active) ? 1 : 0}:${el.textContent?.length ?? 0}|`;
    }
    return out;
  }

  /**
   * True when drawing `next` would put the same items in the same places as now and nothing is on
   * its way: then there is nothing to carry, and nothing needs measuring. Most redraws are like this
   * (a chat's "working" dot coming on, a time ticking over), many of them while a reply streams in.
   */
  unchanged(next: Iterable<Node>): boolean {
    if (!this.drawn || this.host.querySelector("[data-leaving]")) return false;
    if (this.inkAnim?.playState === "running") return false;
    if (this.mark(next) !== this.mark(this.host.children)) return false;
    return !this.host.getAnimations({ subtree: true }).some((a) => a.id === MOVE_ID);
  }

  /** Redraws without moving anything, keeping only what loops (a "working" dot) in step. */
  quietly(redraw: () => void): void {
    const loops = new Map<string, number>();
    for (const [key, a] of this.loopsNow()) if (typeof a.currentTime === "number") loops.set(key, a.currentTime);
    const arrivals = this.arrivalsNow();
    redraw();
    this.carryOn(arrivals);
    if (loops.size === 0) return;
    for (const [key, a] of this.loopsNow()) {
      const t = loops.get(key);
      if (t !== undefined) a.currentTime = t;
    }
  }

  /**
   * A redraw that shows no change of its own (the list was scrolled): nothing is measured or moved,
   * but what was arriving goes on arriving, and from here on a new item is an arrival.
   */
  plainly(redraw: () => void): void {
    const arrivals = this.arrivalsNow();
    redraw();
    this.carryOn(arrivals);
    this.drawn = true;
  }

  /** Notes where everything is. */
  read(): void {
    if (calm()) return;
    this.loops.clear();
    for (const [key, a] of this.loopsNow()) if (typeof a.currentTime === "number") this.loops.set(key, a.currentTime);
    this.arrivals = this.arrivalsNow();
    const spots = new Map<string, Spot>();
    let active: string | null = null;
    for (const el of this.items()) {
      const key = this.opts.key(el);
      if (!key) continue;
      spots.set(key, this.spot(el));
      if (this.opts.active && el.matches(this.opts.active)) active = key;
    }
    this.state = { spots, active };
  }

  /** Animates from what `read()` saw to what is there now. */
  play(): void {
    const first = !this.drawn;
    this.drawn = true;
    if (calm() || !this.host.isConnected) return;
    const x = this.opts.axis === "x";
    const before = this.state;
    // A redraw threw the gliding highlight out with everything else: it goes back in and carries on.
    if (this.inkEl && !this.inkEl.isConnected && this.inkAnim?.playState === "running") this.host.prepend(this.inkEl);
    const seen = new Set<string>();
    let active: HTMLElement | null = null;
    let activeKey: string | null = null;
    const shift = (el: HTMLElement, by: number, across = 0): void => {
      if (Math.abs(by) < 0.5 && Math.abs(across) < 0.5) return;
      play(el, [{ transform: x ? `translate(${by}px, ${across}px)` : `translate(${across}px, ${by}px)` }, { transform: "none" }], { duration: DUR.std, easing: EASE.move });
    };
    for (const el of this.items()) {
      const key = this.opts.key(el);
      if (!key) continue;
      seen.add(key);
      if (this.opts.active && el.matches(this.opts.active)) {
        active = el;
        activeKey = key;
      }
      const now = this.spot(el);
      const was = before.spots.get(key);
      const dropped = this.opts.from?.(key);
      if (dropped) {
        // It was let go somewhere else on the page: it travels from there.
        shift(el, x ? dropped.x - now.box.x : dropped.y - now.box.y, x ? dropped.y - now.box.y : dropped.x - now.box.x);
      } else if (was) {
        // From where it was drawn, which mid-move is not where layout had it.
        const drift = this.opts.place ? was.at - now.at : x ? was.box.x - now.box.x : was.box.y - now.box.y;
        shift(el, drift);
      } else if (!first) {
        el.dataset.new = "";
        unmarkLater(el);
      }
    }
    this.carryOn(this.arrivals);
    this.arrivals = new Map();
    if (this.opts.exits && !first) {
      for (const [key, was] of before.spots) {
        if (seen.has(key) || was.el.isConnected) continue;
        this.ghost(was);
      }
    }
    if (this.opts.active) this.slideInk(before, active, activeKey);
    if (this.loops.size > 0) {
      for (const [key, a] of this.loopsNow()) {
        const t = this.loops.get(key);
        if (t !== undefined) a.currentTime = t;
      }
    }
  }

  /** A copy of an item that has gone, left where it was just long enough to fade. */
  private ghost(was: Spot): void {
    const copy = was.el.cloneNode(true) as HTMLElement;
    const x = this.opts.axis === "x";
    // A picture of the item, not the item: nothing may find it by what it was.
    for (const name of copy.getAttributeNames()) if (name !== "class" && name !== "style") copy.removeAttribute(name);
    copy.classList.add("ghost");
    Object.assign(copy.style, { position: "absolute", margin: "0", [x ? "left" : "top"]: `${was.at}px`, [x ? "top" : "left"]: `${was.cross}px`, [x ? "width" : "height"]: `${was.size}px`, [x ? "height" : "width"]: `${was.thick}px` });
    this.host.append(copy);
    leave(copy);
  }

  private slideInk(before: ListState, active: HTMLElement | null, key: string | null): void {
    const from = before.active !== null && before.active !== key ? before.spots.get(before.active) : undefined;
    if (!active || !key || !from) {
      // Redrawn mid-glide: the new copy of the selected item keeps waiting for the highlight to arrive.
      if (active && this.inkAnim?.playState === "running" && before.active === key) active.classList.add("inked");
      return;
    }
    const to = this.spot(active);
    this.inkAnim?.cancel();
    this.inkEl?.remove();
    const ink = document.createElement("i");
    ink.className = this.opts.ink ?? "ink";
    ink.setAttribute("aria-hidden", "true");
    const x = this.opts.axis === "x";
    Object.assign(ink.style, { position: "absolute", [x ? "left" : "top"]: `${to.at}px`, [x ? "top" : "left"]: `${to.cross}px`, [x ? "width" : "height"]: `${to.size}px`, [x ? "height" : "width"]: `${to.thick}px` });
    this.host.prepend(ink);
    this.inkEl = ink;
    active.classList.add("inked");
    const anim = glide(ink, from.box, boxOf(ink), { duration: DUR.spring, easing: EASE.spring });
    this.inkAnim = anim;
    const done = (): void => {
      if (this.inkAnim !== anim) return;
      ink.remove();
      this.inkEl = null;
      this.inkAnim = null;
      for (const el of this.host.querySelectorAll(".inked")) el.classList.remove("inked");
    };
    if (anim) anim.finished.then(done, done);
    else done();
  }
}

/**
 * For lists drawn by code that knows nothing about motion: wraps the element's own `replaceChildren`
 * so every redraw is read before and played after. The list needs `position: relative` for the
 * highlight and the fading copies to sit in.
 */
export function smoothList(host: HTMLElement, opts: ListOptions): ListMotion {
  const list = new ListMotion(host, opts);
  const redraw = host.replaceChildren.bind(host);
  host.replaceChildren = (...nodes: (Node | string)[]): void => {
    if (calm() || !host.isConnected) {
      redraw(...nodes);
      return;
    }
    if (opts.when?.() === false) {
      list.plainly(() => redraw(...nodes));
      return;
    }
    if (list.unchanged(nodes as Node[])) {
      list.quietly(() => redraw(...nodes));
      return;
    }
    list.read();
    redraw(...nodes);
    list.play();
  };
  return list;
}

// ---- parts of a redrawn block ------------------------------------------------------------------

/**
 * An entrance hangs on a mark that says "this has just arrived" (`[data-new]`, or a class). The mark
 * comes off once the entrance is over: an animation starts again whenever its element is shown
 * again (a tab brought back to the front), and what arrived a minute ago must not arrive twice.
 */
function unmarkLater(el: HTMLElement, cls?: string): void {
  requestAnimationFrame(() => {
    const over = (): void => {
      if (cls) el.classList.remove(cls);
      delete el.dataset.new;
      for (const part of el.querySelectorAll<HTMLElement>("[data-new]")) delete part.dataset.new;
    };
    const entrances = el.isConnected ? el.getAnimations({ subtree: true }).filter((a) => !endless(a)) : [];
    if (entrances.length === 0) over();
    else void Promise.allSettled(entrances.map((a) => a.finished)).then(over);
  });
}

/** Lets something new make its entrance (whatever CSS gives the class), once. */
export function arrive(el: HTMLElement, cls = "fresh"): void {
  if (calm()) return;
  el.classList.add(cls);
  unmarkLater(el, cls);
}

const partKey = (el: Element): string => `${el.tagName}.${el.classList[0] ?? ""}`;

/** Marks what `next` has that `prev` did not, so only the new parts make an entrance. */
function markNew(prev: Element, next: Element, into: string | undefined): void {
  const old = [...prev.children];
  let from = 0;
  for (const child of next.children) {
    const key = partKey(child);
    let at = -1;
    for (let i = from; i < old.length; i++) {
      if (partKey(old[i]!) === key) {
        at = i;
        break;
      }
    }
    if (at < 0) (child as HTMLElement).dataset.new = "";
    else {
      from = at + 1;
      if (into && child.matches(into)) markNew(old[at]!, child, undefined);
    }
  }
}

const loopKey = (a: Animation): string | null => {
  const effect = a.effect as KeyframeEffect | null;
  const target = effect?.target;
  if (!target || !endless(a)) return null;
  return `${target.className}|${effect.pseudoElement ?? ""}|${a instanceof CSSAnimation ? a.animationName : ""}`;
};

/**
 * Puts `next` where `prev` was: a block (one turn of a chat) that is redrawn whole every time part
 * of it changes. Only the parts that are new arrive; what loops (the working dot, a spinner) carries
 * on from where it was instead of starting over. `into` names the parts that are lists themselves
 * (the rows of tool calls), whose own new items arrive one by one.
 */
export function swap(prev: HTMLElement, next: HTMLElement, into?: string): void {
  if (!prev.isConnected) {
    prev.replaceWith(next);
    return;
  }
  // A block that is only drawn near the screen (content-visibility) is a short placeholder until its
  // first frame. The new one is given the room the old one took, or a long reply would shrink to
  // nothing for a frame and a thread that was following the end would be left at the top.
  const room = prev.offsetHeight;
  if (room > 0) next.style.containIntrinsicBlockSize = `auto ${room}px`;
  if (calm()) {
    prev.replaceWith(next);
    return;
  }
  markNew(prev, next, into);
  const times = new Map<string, number>();
  for (const a of prev.getAnimations({ subtree: true })) {
    const key = loopKey(a);
    if (key && typeof a.currentTime === "number") times.set(key, a.currentTime);
  }
  prev.replaceWith(next);
  unmarkLater(next);
  if (times.size === 0) return;
  for (const a of next.getAnimations({ subtree: true })) {
    const key = loopKey(a);
    const t = key ? times.get(key) : undefined;
    if (t !== undefined) a.currentTime = t;
  }
}

// ---- the whole window at once -----------------------------------------------------------------------

/** Makes a change that repaints everything (the theme) as a short cross-fade instead of a flash. */
export function crossfade(change: () => void): void {
  const root = document.documentElement;
  // Every colour changes together, as one picture: nothing eases to its new colour on its own behind the fade.
  const together = (): void => {
    root.dataset.switching = "";
    change();
    requestAnimationFrame(() => requestAnimationFrame(() => delete root.dataset.switching));
  };
  const doc = document as Document & { startViewTransition?: (fn: () => void) => unknown };
  if (reduced() || !doc.startViewTransition || document.hidden) {
    together();
    return;
  }
  // The browser makes the change when it next draws. A window that is not being drawn (covered, or on a
  // machine with no screen) may not get there: the change itself must never wait on the fade.
  let made = false;
  const once = (): void => {
    if (made) return;
    made = true;
    together();
  };
  try {
    doc.startViewTransition(once);
  } catch {
    once();
  }
  window.setTimeout(once, 150 * patience);
}

/** Animates an element's height from what it was to what it is now, for a box whose contents were just replaced. */
export function settleHeight(el: HTMLElement, before: number): void {
  if (calm()) return;
  const after = el.offsetHeight;
  if (Math.abs(after - before) < 1) return;
  for (const a of el.getAnimations()) if (a.id === MOVE_ID) a.cancel();
  play(el, [{ height: `${before}px` }, { height: `${after}px` }], { duration: DUR.snap });
}
