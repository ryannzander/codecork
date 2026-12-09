/**
 * Everything the overlay draws lives in one closed shadow root on a
 * fixed-position host, so the page's layout and styles are never touched.
 */
import type { Rect, TaskState } from "../core/protocol";
import { placePopup, type Point } from "./geometry";

const ACCENT = "#d97757";

const CSS_TEXT = `
:host { all: initial; position: fixed; inset: 0; z-index: 2147483647; pointer-events: none;
  font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; }
.catch { position: fixed; inset: 0; pointer-events: none; }
.catch.armed { pointer-events: auto; cursor: crosshair; }
svg { position: fixed; inset: 0; width: 100%; height: 100%; overflow: visible; }
path { fill: ${ACCENT}22; stroke: ${ACCENT}; stroke-width: 2.5; stroke-linecap: round; stroke-linejoin: round;
  transition: opacity .25s; }
path.fade { opacity: 0; }
.popup { position: fixed; width: 320px; box-sizing: border-box; pointer-events: auto; background: #1b1b1f; color: #f4f3ee;
  border: 1px solid ${ACCENT}; border-radius: 10px; padding: 8px 10px 6px;
  box-shadow: 0 10px 30px rgba(0,0,0,.35), 0 0 0 3px ${ACCENT}33; }
textarea { all: unset; display: block; width: 100%; box-sizing: border-box; color: inherit; font: inherit; font-size: 14px;
  resize: none; overflow: hidden; white-space: pre-wrap; word-break: break-word; min-height: 20px; max-height: 120px; }
textarea::placeholder { color: #8b8a85; }
.hint { margin-top: 6px; font-size: 11px; color: #8b8a85; display: flex; gap: 10px; white-space: nowrap; overflow: hidden; }
.hint b { color: #c9c7c0; font-weight: 500; }
.ring { position: fixed; box-sizing: border-box; border: 2px solid ${ACCENT}; border-radius: 6px;
  animation: pulse 1.1s ease-in-out infinite; }
.pill { position: fixed; pointer-events: auto; display: inline-flex; align-items: center; gap: 6px; max-width: 320px;
  background: ${ACCENT}; color: #fff; border-radius: 999px; padding: 2px 9px 2px 7px; font-size: 11px; font-weight: 600;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; box-shadow: 0 2px 8px rgba(0,0,0,.25); }
.pill i { width: 6px; height: 6px; border-radius: 50%; background: #fff; flex: none; animation: pulse .8s ease-in-out infinite; }
.done .ring { border-color: #2f9e62; animation: none; }
.done .pill { background: #2f9e62; }
.failed .ring { border-color: #d64545; animation: none; }
.failed .pill { background: #d64545; cursor: pointer; }
.done .pill i, .failed .pill i { animation: none; }
.badge { transition: opacity .4s; }
.badge.out { opacity: 0; }
.toast { position: fixed; left: 50%; bottom: 20px; transform: translateX(-50%); background: #1b1b1f; color: #f4f3ee;
  border-radius: 999px; padding: 6px 14px; font-size: 12px; box-shadow: 0 6px 20px rgba(0,0,0,.3); transition: opacity .3s; }
@keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: .35; } }
@media (prefers-reduced-motion: reduce) { .ring, .pill i { animation: none; } }
`;

const LABELS: Record<TaskState, string> = {
  thinking: "Claude · thinking",
  editing: "Claude · editing",
  done: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
};

export interface PopupResult {
  prompt: string;
  full: boolean;
}

interface Badge {
  root: HTMLDivElement;
  ring: HTMLDivElement;
  pill: HTMLDivElement;
  label: HTMLSpanElement;
  rect: () => Rect | null;
}

export class OverlayUi {
  readonly host: HTMLElement;
  private readonly root: ShadowRoot;
  private readonly catcher: HTMLDivElement;
  private readonly path: SVGPathElement;
  private popup: HTMLDivElement | null = null;
  private closePopup: (() => void) | null = null;
  private readonly badges = new Map<string, Badge>();
  private frame = 0;

  constructor() {
    this.host = document.createElement("codecork-overlay");
    this.host.setAttribute("aria-hidden", "true");
    this.root = this.host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = CSS_TEXT;
    this.catcher = document.createElement("div");
    this.catcher.className = "catch";
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    this.path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    svg.append(this.path);
    this.root.append(style, this.catcher, svg);
    // On <html>, not <body>: React owns body's children and would flag a stranger there.
    document.documentElement.append(this.host);
  }

  contains(el: EventTarget | null): boolean {
    return el === this.host;
  }

  get popupOpen(): boolean {
    return this.popup !== null;
  }

  /** While armed the page gets no pointer events and shows a crosshair. */
  arm(on: boolean): void {
    this.catcher.classList.toggle("armed", on);
  }

  drawPath(points: Point[], closed: boolean): void {
    this.path.classList.remove("fade");
    if (points.length === 0) {
      this.path.setAttribute("d", "");
      return;
    }
    let d = `M${points[0]!.x} ${points[0]!.y}`;
    for (let i = 1; i < points.length; i++) d += `L${points[i]!.x} ${points[i]!.y}`;
    this.path.setAttribute("d", closed ? `${d}Z` : d);
  }

  clearPath(): void {
    this.path.classList.add("fade");
    setTimeout(() => {
      if (this.path.classList.contains("fade")) this.path.setAttribute("d", "");
    }, 260);
  }

  /** Opens the prompt beside `sel` with focus in it. Resolves null on Esc or an outside click. */
  ask(sel: Rect): Promise<PopupResult | null> {
    this.closePopup?.();
    return new Promise((resolve) => {
      const popup = document.createElement("div");
      popup.className = "popup";
      const input = document.createElement("textarea");
      input.rows = 1;
      input.placeholder = "What should change?";
      input.spellcheck = false;
      const hint = document.createElement("div");
      hint.className = "hint";
      const mac = /Mac|iPhone|iPad/.test(navigator.platform);
      hint.innerHTML = `<span><b>↵</b> quick</span><span><b>${mac ? "⌘" : "Ctrl"}↵</b> full task</span><span><b>esc</b> cancel</span>`;
      popup.append(input, hint);
      this.root.append(popup);
      this.popup = popup;

      const position = (): void => {
        const at = placePopup(sel, { w: popup.offsetWidth, h: popup.offsetHeight }, { w: window.innerWidth, h: window.innerHeight });
        popup.style.left = `${at.x}px`;
        popup.style.top = `${at.y}px`;
      };
      position();
      input.focus({ preventScroll: true });

      const finish = (result: PopupResult | null): void => {
        if (this.popup !== popup) return;
        this.popup = null;
        this.closePopup = null;
        window.removeEventListener("pointerdown", outside, true);
        popup.remove();
        resolve(result);
      };
      const outside = (e: PointerEvent): void => {
        if (!e.composedPath().includes(popup)) finish(null);
      };
      this.closePopup = () => finish(null);
      window.addEventListener("pointerdown", outside, true);

      input.addEventListener("input", () => {
        input.style.height = "auto";
        input.style.height = `${input.scrollHeight}px`;
        position();
      });
      input.addEventListener("keydown", (e) => {
        // The page must not see keys typed into the popup.
        e.stopPropagation();
        if (e.key === "Escape") {
          e.preventDefault();
          finish(null);
        } else if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
          e.preventDefault();
          const prompt = input.value.trim();
          if (prompt) finish({ prompt, full: e.metaKey || e.ctrlKey });
        }
      });
      for (const type of ["keyup", "keypress"] as const) input.addEventListener(type, (e) => e.stopPropagation());
    });
  }

  cancelAsk(): void {
    this.closePopup?.();
  }

  /** Marks an element as having a change in flight. `rect` is re-read every frame. */
  badge(id: string, rect: () => Rect | null): void {
    const root = document.createElement("div");
    root.className = "badge";
    const ring = document.createElement("div");
    ring.className = "ring";
    const pill = document.createElement("div");
    pill.className = "pill";
    const dot = document.createElement("i");
    const label = document.createElement("span");
    label.textContent = LABELS.thinking;
    pill.append(dot, label);
    root.append(ring, pill);
    this.root.append(root);
    const badge: Badge = { root, ring, pill, label, rect };
    this.badges.set(id, badge);
    this.layout(badge);
    this.tick();
  }

  setState(id: string, state: TaskState, detail?: string): void {
    const badge = this.badges.get(id);
    if (!badge) return;
    badge.root.classList.remove("done", "failed");
    badge.label.textContent = detail && state !== "done" ? `${LABELS[state]} · ${detail}` : LABELS[state];
    if (state === "done" || state === "cancelled") {
      if (state === "done") badge.root.classList.add("done");
      this.dismiss(id, state === "done" ? 900 : 0);
    } else if (state === "failed") {
      badge.root.classList.add("failed");
      badge.pill.title = detail ?? "";
      badge.pill.addEventListener("click", () => this.dismiss(id, 0));
      this.dismiss(id, 8000);
    }
  }

  toast(text: string): void {
    const el = document.createElement("div");
    el.className = "toast";
    el.textContent = text;
    this.root.append(el);
    setTimeout(() => (el.style.opacity = "0"), 1400);
    setTimeout(() => el.remove(), 1800);
  }

  private dismiss(id: string, after: number): void {
    const badge = this.badges.get(id);
    if (!badge) return;
    setTimeout(() => {
      badge.root.classList.add("out");
      setTimeout(() => {
        badge.root.remove();
        if (this.badges.get(id) === badge) this.badges.delete(id);
      }, 400);
    }, after);
  }

  private layout(badge: Badge): void {
    const r = badge.rect();
    if (!r) {
      badge.ring.style.display = "none";
      badge.pill.style.left = "12px";
      badge.pill.style.top = "12px";
      return;
    }
    badge.ring.style.display = "";
    badge.ring.style.left = `${r.x - 3}px`;
    badge.ring.style.top = `${r.y - 3}px`;
    badge.ring.style.width = `${r.w + 6}px`;
    badge.ring.style.height = `${r.h + 6}px`;
    badge.pill.style.left = `${Math.max(4, r.x - 3)}px`;
    badge.pill.style.top = `${r.y - 26 < 4 ? r.y + r.h + 6 : r.y - 26}px`;
  }

  private tick(): void {
    if (this.frame) return;
    const step = (): void => {
      this.frame = 0;
      if (this.badges.size === 0) return;
      for (const badge of this.badges.values()) this.layout(badge);
      this.frame = requestAnimationFrame(step);
    };
    this.frame = requestAnimationFrame(step);
  }
}
