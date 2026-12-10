/** Turns a dragged selection box (or a click) into the element(s) the user meant. */
import type { ElementInfo } from "../core/protocol";
import { CLICK_SLOP, circled, centroid, pathLength, type Candidate, type Point } from "./geometry";
import { findSource, isStamp } from "./sources";

const TEXT_CAP = 240;
const HTML_CAP = 1200;
/** Attributes that help to find an element in code when nothing says where it was written. */
const TELLING = ["name", "href", "src", "alt", "title", "placeholder", "role", "type", "for", "aria-label", "data-testid", "data-test", "data-cy", "value", "action"];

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
      if (isStamp(v) && !out.includes(v)) out.push(v);
    }
  }
  return out.slice(0, limit);
}

/** The nearest element, from `el` outwards, that carries a CodeCork stamp. Other uses of `data-src` (lazy images) do not count. */
function stampedAt(el: Element): Element | null {
  for (let n: Element | null = el; n; n = n.parentElement) {
    if (isStamp(n.getAttribute("data-src")) || isStamp(n.getAttribute("data-src-use"))) return n;
  }
  return null;
}

/** True when the page carries CodeCork's own stamps at all. */
export function pageIsStamped(): boolean {
  let seen = 0;
  for (const el of document.querySelectorAll("[data-src]")) {
    if (isStamp(el.getAttribute("data-src"))) return true;
    if (++seen >= 50) break;
  }
  return false;
}

/** Where the element sits, outermost first: "main > section.hero > h1". */
function ancestry(el: Element): string {
  const parts: string[] = [];
  for (let n: Element | null = el; n && n !== document.body && n !== document.documentElement && parts.length < 6; n = n.parentElement) {
    const cls = (n.getAttribute("class") ?? "").split(/\s+/).filter(Boolean)[0];
    parts.unshift(`${n.tagName.toLowerCase()}${n.id ? `#${n.id}` : cls ? `.${cls}` : ""}`.slice(0, 60));
  }
  return parts.join(" > ");
}

function telling(el: Element): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const name of TELLING) {
    const value = el.getAttribute(name);
    if (value) out[name] = value.replace(/\s+/g, " ").slice(0, 160);
  }
  return Object.keys(out).length ? out : undefined;
}

/** What is still being worked out about a described element's source (a source map on its way). */
const pending = new WeakMap<ElementInfo, Promise<void>>();

/** Resolves once everything the page can say about where these elements were written is in them. */
export function settled(infos: ElementInfo[]): Promise<void> {
  return Promise.all(infos.map((i) => pending.get(i))).then(() => undefined);
}

export function describe(el: Element): ElementInfo {
  // An unstamped element (third-party component) falls back to its nearest stamped parent.
  const stamped = stampedAt(el);
  const r = el.getBoundingClientRect();
  const html = el.outerHTML;
  const stamp = (attr: string): string | undefined => {
    const v = stamped?.getAttribute(attr);
    return isStamp(v) ? v : undefined;
  };
  // Without a stamp on the element itself, ask the page's own framework where it was written.
  const found = stamped === el ? null : findSource(el);
  const info: ElementInfo = {
    found: found?.hints.length ? found.hints : undefined,
    id: el.id ? el.id.slice(0, 120) : undefined,
    attrs: telling(el),
    path: ancestry(el),
    src: stamp("data-src"),
    use: stamp("data-src-use"),
    inherited: (!!stamped && stamped !== el) || undefined,
    tag: el.tagName.toLowerCase(),
    classes: typeof el.className === "string" ? el.className : (el.getAttribute("class") ?? ""),
    text: (el.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, TEXT_CAP),
    html: html.length > HTML_CAP ? `${html.slice(0, HTML_CAP)}…` : html,
    rect: { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) },
  };
  if (found) pending.set(info, found.settled);
  return info;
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
