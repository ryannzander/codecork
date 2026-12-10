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
}

interface Frame {
  el: HTMLElement;
  tabs: HTMLElement;
  /** What the tab strip was last drawn from. */
  sig?: string;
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
  private animateTimer: number | undefined;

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
    this.layoutValue = next;
    this.el.classList.toggle("animate", opts.animate);
    clearTimeout(this.animateTimer);
    if (opts.animate) this.animateTimer = window.setTimeout(() => this.el.classList.remove("animate"), 220);
    this.render();
    if (opts.focus) this.focusActive();
    this.changed.emit(next);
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
    const all = tree.groups(l);
    const live = new Set(all.map((g) => g.id));
    this.el.classList.toggle("maxed", l.max !== null);
    this.el.classList.toggle("empty", all.length === 0);

    for (const [id, frame] of this.frames) {
      if (live.has(id)) continue;
      frame.el.remove();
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
        const el = h("div", { class: "group enter", "data-group": g.id }, tabs);
        frame = { el, tabs };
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
        requestAnimationFrame(() => el.classList.remove("enter"));
      }
      place(frame.el, rects.get(g.id)!);
      frame.el.classList.toggle("focused", l.focus === g.id);
      frame.el.classList.toggle("gone", l.max !== null && l.max !== g.id);
      frame.el.classList.toggle("edge-left", (rects.get(g.id)?.x ?? 0) < 1e-6);
      frame.el.classList.toggle("edge-top", (rects.get(g.id)?.y ?? 0) < 1e-6);
      frame.el.classList.toggle("edge-right", (rects.get(g.id)?.x ?? 0) + (rects.get(g.id)?.w ?? 0) > 1 - 1e-6);
    }

    // Panes: make the visible ones, place them, drop the closed ones.
    const present = new Set(tree.panes(l));
    for (const [pane, m] of this.mounted) {
      if (present.has(pane)) continue;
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
      const rect = rects.get(g.id)!;
      const hiddenGroup = l.max !== null && l.max !== g.id;
      for (const pane of g.tabs) {
        const active = g.active === pane && !hiddenGroup;
        // A tab that has never been looked at costs nothing until it is.
        if (!active && !this.mounted.has(pane)) continue;
        const m = this.mount(pane);
        // Told while it can still be seen: a pane that keeps its place (an editor's scroll position) reads it now or never.
        if (!active && m.shown) {
          m.shown = false;
          m.view?.hidden?.();
        }
        place(m.wrap, rect);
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
      frame.tabs.replaceChildren(...nodes, h("div", { class: "tab-fill" }), multi ? actions : "");
      frame.tabs.querySelector<HTMLElement>(".tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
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

    const onMove = (ev: PointerEvent): void => {
      if (!dragging) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < DRAG_SLOP) return;
        dragging = true;
        ghost = h("div", { class: "tab-ghost" }, h("i", { html: iconOf(pane) }), h("span", {}, this.titleOf(pane)));
        document.body.append(ghost);
        this.el.classList.add("dragging");
        document.body.classList.add("dragging-tab");
      }
      ghost!.style.transform = `translate(${ev.clientX + 12}px, ${ev.clientY + 14}px)`;
      target = this.dropTarget(ev.clientX, ev.clientY, pane);
      this.showHint(target);
    };
    const finish = (commit: boolean): void => {
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("pointercancel", onCancel, true);
      window.removeEventListener("keydown", onKey, true);
      ghost?.remove();
      this.hint.hidden = true;
      this.el.classList.remove("dragging");
      document.body.classList.remove("dragging-tab");
      if (dragging && commit && target) {
        this.apply(tree.move(this.layoutValue, pane, target.group, target.zone, target.index), { animate: true, focus: true });
      }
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

  /** What dropping at a point would do: which group, and whether as a tab or as a split on one side. */
  private dropTarget(x: number, y: number, pane: string): { group: string; zone: Zone; index?: number } | null {
    const l = this.layoutValue;
    for (const g of tree.groups(l)) {
      const frame = this.frames.get(g.id);
      if (!frame || frame.el.classList.contains("gone")) continue;
      const r = frame.el.getBoundingClientRect();
      if (x < r.left || x > r.right || y < r.top || y > r.bottom) continue;
      if (y - r.top <= TAB_H) {
        // Over the tab strip: drop between tabs.
        const tabs = [...frame.tabs.querySelectorAll<HTMLElement>(".tab")];
        let index = tabs.length;
        for (let i = 0; i < tabs.length; i++) {
          const t = tabs[i]!.getBoundingClientRect();
          if (x < t.left + t.width / 2) {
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
      const tabs = [...frame.tabs.querySelectorAll<HTMLElement>(".tab")];
      const at = tabs[target.index]?.getBoundingClientRect().left ?? tabs[tabs.length - 1]?.getBoundingClientRect().right ?? r.left;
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
