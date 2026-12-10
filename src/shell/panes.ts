/**
 * What can live in a tab. A pane's id is its kind, optionally followed by a
 * colon and an argument: "preview", "chat:abc123", "file:app/page.tsx".
 */
import type { MenuItem } from "./menu";

export type Badge = "busy" | "attention" | "dirty" | null;

/** What a pane hands the dock: its element and a few optional hooks. */
export interface PaneView {
  el: HTMLElement;
  /** Put the keyboard where the user expects it (the composer, the editor, the terminal). */
  focus?(): void;
  /** The pane became the visible tab, or its size changed. */
  shown?(): void;
  hidden?(): void;
  /** The pane was closed. Release everything. */
  dispose?(): void;
}

/** What the dock hands a pane. */
export interface PaneHandle {
  readonly id: string;
  readonly arg: string;
  setTitle(title: string): void;
  setBadge(badge: Badge): void;
  close(): void;
  /** True while this pane is the visible tab of its group. */
  visible(): boolean;
}

export interface PaneKind {
  kind: string;
  /** The tab's label until the pane sets its own. */
  title(arg: string): string;
  icon: string | ((arg: string) => string);
  create(arg: string, pane: PaneHandle): PaneView;
  /** Extra entries for the tab's right-click menu. */
  menu?(arg: string): MenuItem[];
  /** Asked before closing; return false to keep the pane open. */
  canClose?(arg: string): boolean | Promise<boolean>;
}

const kinds = new Map<string, PaneKind>();

export function registerPane(kind: PaneKind): void {
  kinds.set(kind.kind, kind);
}

export function split(id: string): { kind: string; arg: string } {
  const i = id.indexOf(":");
  return i < 0 ? { kind: id, arg: "" } : { kind: id.slice(0, i), arg: id.slice(i + 1) };
}

export function kindOf(id: string): PaneKind | undefined {
  return kinds.get(split(id).kind);
}

export function iconOf(id: string): string {
  const { kind, arg } = split(id);
  const k = kinds.get(kind);
  return !k ? "" : typeof k.icon === "function" ? k.icon(arg) : k.icon;
}

/** A pane whose code is fetched the first time one is opened, so the editor and the terminal cost nothing at startup. */
export function lazyPane(base: Omit<PaneKind, "create">, load: () => Promise<{ create(arg: string, pane: PaneHandle): PaneView }>): PaneKind {
  return {
    ...base,
    create(arg, pane) {
      const el = document.createElement("div");
      el.className = "pane-lazy";
      el.innerHTML = `<div class="pane-loading"><div class="spin"></div></div>`;
      let view: PaneView | null = null;
      let disposed = false;
      let wantFocus = false;
      let visible = false;
      void load().then(
        (mod) => {
          if (disposed) return;
          view = mod.create(arg, pane);
          el.replaceChildren(view.el);
          if (visible) view.shown?.();
          if (wantFocus) view.focus?.();
        },
        (err: Error) => {
          el.innerHTML = "";
          const note = document.createElement("div");
          note.className = "pane-missing";
          note.textContent = `This tab could not load: ${err.message}`;
          el.append(note);
        },
      );
      return {
        el,
        focus: () => {
          wantFocus = true;
          view?.focus?.();
        },
        shown: () => {
          visible = true;
          view?.shown?.();
        },
        hidden: () => {
          visible = false;
          wantFocus = false;
          view?.hidden?.();
        },
        dispose: () => {
          disposed = true;
          view?.dispose?.();
        },
      };
    },
  };
}
