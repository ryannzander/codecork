/** Turns a dragged selection box (or a click) into the element(s) the user meant. */
import type { ElementInfo } from "../core/protocol";
import { CLICK_SLOP, circled, centroid, pathLength, type Candidate, type Point } from "./geometry";

const STAMPED = "[data-src],[data-src-use]";
const TEXT_CAP = 240;
const HTML_CAP = 1200;

export interface Selection {
  /** Smallest shared parent of everything circled. */
  target: Element;
  /** The circled elements themselves, when more than one. */
  parts: Element[];
}

export function select(path: Point[], isOverlay: (el: Element) => boolean): Selection | null {
  const at = (p: Point): Element | null => {
    for (const el of document.elementsFromPoint(p.x, p.y)) {
      if (!isOverlay(el) && el !== document.documentElement) return el;
    }
    return null;
  };

  if (path.length < 3 || pathLength(path) < CLICK_SLOP) {
    const el = at(path[0] ?? { x: 0, y: 0 });
    return el ? { target: el, parts: [] } : null;
  }

  const candidates = collect(isOverlay);
  const hits = circled(candidates, path);
  if (hits.length === 0) {
    // Boxed part of something bigger: take what sits under the middle of the box.
    const el = at(centroid(path));
    return el ? { target: el, parts: [] } : null;
  }
  if (hits.length === 1) return { target: hits[0]!, parts: [] };
  return { target: sharedParent(hits), parts: hits };
}

function collect(isOverlay: (el: Element) => boolean): Candidate<Element>[] {
  const out: Candidate<Element>[] = [];
  const index = new Map<Element, number>();
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const walk = (el: Element, parent: number): void => {
    if (isOverlay(el)) return;
    const r = el.getBoundingClientRect();
    let me = parent;
    // Off-screen elements cannot have been circled.
    if (r.width > 0 && r.height > 0 && r.right > 0 && r.bottom > 0 && r.left < vw && r.top < vh) {
      me = out.length;
      index.set(el, me);
      out.push({ item: el, rect: { x: r.left, y: r.top, w: r.width, h: r.height }, parent });
    }
    for (const child of el.children) walk(child, me);
  };
  if (document.body) walk(document.body, -1);
  return out;
}

export function sharedParent(els: Element[]): Element {
  let node: Element | null = els[0]!;
  while (node && !els.every((el) => node!.contains(el))) node = node.parentElement;
  return node ?? document.body;
}

/** `data-src` values of the element's own stamp and its enclosing ones, nearest first. */
export function ancestorStamps(el: Element, limit = 5): string[] {
  const out: string[] = [];
  for (let n: Element | null = el.parentElement; n && out.length < limit; n = n.parentElement) {
    for (const attr of ["data-src-use", "data-src"]) {
      const v = n.getAttribute(attr);
      if (v && !out.includes(v)) out.push(v);
    }
  }
  return out.slice(0, limit);
}

export function describe(el: Element): ElementInfo {
  // An unstamped element (third-party component) falls back to its nearest stamped parent.
  const stamped = el.matches(STAMPED) ? el : el.closest(STAMPED);
  const r = el.getBoundingClientRect();
  const html = el.outerHTML;
  return {
    src: stamped?.getAttribute("data-src") ?? undefined,
    use: stamped?.getAttribute("data-src-use") ?? undefined,
    inherited: stamped !== el || undefined,
    tag: el.tagName.toLowerCase(),
    classes: typeof el.className === "string" ? el.className : (el.getAttribute("class") ?? ""),
    text: (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, TEXT_CAP),
    html: html.length > HTML_CAP ? `${html.slice(0, HTML_CAP)}…` : html,
    rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
  };
}

/** Finds a previously selected element again after React replaced its node. */
export function refind(info: ElementInfo): Element | null {
  const attr = info.src ? "data-src" : info.use ? "data-src-use" : null;
  const value = info.src ?? info.use;
  if (!attr || !value) return null;
  const matches = document.querySelectorAll(`[${attr}="${CSS.escape(value)}"]`);
  let best: Element | null = null;
  let bestDist = Infinity;
  for (const el of matches) {
    const r = el.getBoundingClientRect();
    const d = Math.hypot(r.left - info.rect.x, r.top - info.rect.y);
    if (d < bestDist) {
      best = el;
      bestDist = d;
    }
  }
  return best;
}
