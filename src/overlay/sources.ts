/**
 * Where an element was written, read from what the page's framework leaves behind in a dev build.
 *
 * CodeCork's own stamps (`data-src`) only exist where it runs the dev server of a project it can stamp. Everywhere
 * else the frameworks themselves often know: React keeps the JSX location on its fibers (or, from React 19, a
 * stack that a source map turns back into one), Svelte and Astro mark each element, Vue and Angular know the
 * component. Nothing here is trusted by the host: it checks every file against the project.
 *
 * All of it runs only when something is selected. The page pays nothing while idle.
 */
import type { SourceHint } from "../core/protocol";

/**
 * A CodeCork stamp: `relative/file.ext:line:col`. Lazy image loaders also use `data-src`, for addresses.
 * A file at the top of the project (`index.html:1:1`) looks like an address with a scheme up to its first
 * colon; what follows tells them apart.
 */
const STAMP = /^(?![a-z][a-z0-9+.-]*:(?!\d+:\d+$)|\/\/)[^\s:?#][^:?#]*:\d+:\d+$/i;

export function isStamp(value: string | null | undefined): value is string {
  return !!value && value.length < 600 && STAMP.test(value);
}

const MAX_NAMES = 6;
/** Two characters at least: a one-letter name is a minifier's, and says nothing. */
const NAME = /^[A-Za-z_$][\w$.]{1,59}$/;

type Bag = Record<string, unknown>;
const bag = (v: unknown): Bag | null => (v && (typeof v === "object" || typeof v === "function") ? (v as Bag) : null);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 && v.length < 600 ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 1e7 ? Math.floor(v) : undefined);

function pushName(names: string[], name: unknown): void {
  if (typeof name === "string" && NAME.test(name) && !names.includes(name) && names.length < MAX_NAMES) names.push(name);
}

/** `file:line:col` (a trailing `:tag` or similar is ignored). The file may itself contain colons (a drive letter). */
function split(value: string | null): { file: string; line?: number; col?: number } | null {
  if (!value) return null;
  const m = /^(.+?):(\d+)(?::(\d+))?(?::[^:]*)?$/.exec(value);
  return m ? { file: m[1]!, line: Number(m[2]), col: m[3] ? Number(m[3]) : undefined } : null;
}

// ---- attributes that inspectors and compilers add -------------------------------------

/** Attributes holding `file:line:col`, and who writes them. */
const LOCATION_ATTRS: [string, string][] = [
  ["data-v-inspector", "vue"],
  ["data-qwik-inspector", "qwik"],
  ["data-source-loc", "solid"],
  ["data-insp-path", "inspector"],
  ["data-locator", "inspector"],
];

const ASTRO_FILE = "data-astro-source-file";
const ASTRO_LOC = "data-astro-source-loc";
/** Astro's marks that were taken off an element after the page loaded. */
const taken = new WeakMap<Element, { file?: string; loc?: string }>();

/**
 * Astro's own dev toolbar takes its marks off every element a moment after the page has loaded, and keeps them
 * to itself. So they are noted as they go. The observer hears about those two attributes and nothing else, so
 * a page that is not Astro's never wakes it.
 */
export function keepAstroMarks(root: Node = document): void {
  if (typeof MutationObserver === "undefined") return;
  new MutationObserver((records) => {
    for (const r of records) {
      const el = r.target as Element;
      if (!r.attributeName || r.oldValue === null || r.oldValue.length > 600 || el.hasAttribute(r.attributeName)) continue;
      const kept = taken.get(el) ?? {};
      if (r.attributeName === ASTRO_FILE) kept.file = r.oldValue;
      else kept.loc = r.oldValue;
      taken.set(el, kept);
    }
  }).observe(root, { subtree: true, attributes: true, attributeOldValue: true, attributeFilter: [ASTRO_FILE, ASTRO_LOC] });
}

function fromAstro(el: Element, out: SourceHint[]): void {
  let n: Element | null = el;
  for (let hops = 0; n && hops < 40; hops++, n = n.parentElement) {
    const kept = taken.get(n);
    const file = n.getAttribute(ASTRO_FILE) ?? kept?.file;
    if (!file) continue;
    const loc = split(`x:${n.getAttribute(ASTRO_LOC) ?? kept?.loc ?? ""}`);
    out.push({ by: "astro", file, line: loc?.line, col: loc?.col, outer: n !== el || undefined });
    return;
  }
}

function fromAttributes(el: Element, out: SourceHint[]): void {
  const near = (attr: string): Element | null => (el.hasAttribute(attr) ? el : el.closest(`[${attr}]`));
  // Astro's dev build marks every element of a .astro file.
  fromAstro(el, out);
  for (const [attr, by] of LOCATION_ATTRS) {
    const at = near(attr);
    const loc = at ? split(at.getAttribute(attr)) : null;
    if (loc) out.push({ by, ...loc, outer: at !== el || undefined });
  }
  // react-dev-inspector and its relatives spread the location over three attributes.
  const rdi = near("data-inspector-relative-path");
  if (rdi) out.push({ by: "inspector", file: rdi.getAttribute("data-inspector-relative-path") ?? undefined, line: num(Number(rdi.getAttribute("data-inspector-line"))), col: num(Number(rdi.getAttribute("data-inspector-column"))), outer: rdi !== el || undefined });
  const tagger = near("data-component-path");
  if (tagger) out.push({ by: "inspector", file: tagger.getAttribute("data-component-path") ?? undefined, line: num(Number(tagger.getAttribute("data-component-line"))), outer: tagger !== el || undefined });
}

// ---- Svelte -------------------------------------------------------------------------------

function fromSvelte(el: Element, out: SourceHint[]): void {
  let n: Element | null = el;
  for (let hops = 0; n && hops < 8; hops++, n = n.parentElement) {
    const loc = bag(bag((n as unknown as Bag).__svelte_meta)?.loc);
    const file = str(loc?.file);
    if (!file) continue;
    // Svelte counts columns from 0. Lines too up to Svelte 4 (which also gives `char`); from 1 since Svelte 5.
    const col = num(loc!.column);
    const line = num(loc!.line);
    out.push({ by: "svelte", file, line: line === undefined ? undefined : line + ("char" in loc! ? 1 : 0), col: col === undefined ? undefined : col + 1, outer: n !== el || undefined });
    return;
  }
}

// ---- React and Preact -----------------------------------------------------------------------

function fiberOf(el: Element): Bag | null {
  for (const key in el) {
    if (key.startsWith("__reactFiber$") || key.startsWith("__reactInternalInstance$")) return bag((el as unknown as Bag)[key]);
  }
  return null;
}

function componentName(type: unknown): string | undefined {
  const t = bag(type);
  if (!t) return undefined;
  const direct = str(t.displayName) ?? str(t.name);
  if (direct) return direct;
  // forwardRef and memo wrap the function.
  return componentName(t.render) ?? componentName(t.type);
}

/** Frames of React itself and of the bundler's runtime: the frame after them is where the JSX was written. */
const NOT_USER_CODE = /node_modules|react-stack-top-frame|react_stack_bottom_frame|[/\\](react|react-dom|scheduler)[./\\-]|jsx-dev-runtime|jsx-runtime|(^|[\s.])(jsxDEV|jsxs?|createElement|cloneElement)(\s|@|$)|<anonymous>|^\s*Error/;
const FRAME = /(?:\(|@|at\s+)((?:https?|file|webpack-internal|webpack|turbopack|rsc):\/\/[^\s)]+?):(\d+):(\d+)\)?\s*$/;

/** The first frame of a JSX element's creation stack that is the user's own code. */
export function userFrame(stack: unknown): { url: string; line: number; col: number } | null {
  const raw = typeof stack === "string" ? stack : bag(stack)?.stack;
  if (typeof raw !== "string") return null;
  for (const line of raw.slice(0, 6000).split("\n").slice(0, 12)) {
    if (NOT_USER_CODE.test(line)) continue;
    const m = FRAME.exec(line);
    if (m) return { url: m[1]!, line: Number(m[2]), col: Number(m[3]) };
  }
  return null;
}

/** A location in the code the browser runs. A source map turns it into one in the code that was written. */
interface Generated {
  hint: SourceHint;
  url: string;
  line: number;
  col: number;
}

function fromReact(el: Element, out: SourceHint[], later: Generated[]): void {
  let fiber: Bag | null = null;
  let outer = false;
  for (let n: Element | null = el, hops = 0; n && hops < 6 && !fiber; hops++, n = n.parentElement) {
    fiber = fiberOf(n);
    outer = n !== el;
  }
  if (!fiber) return;
  const located = (f: Bag, usage: boolean, names?: string[]): boolean => {
    // Up to React 18 the dev transform records where each JSX element is written.
    const src = bag(f._debugSource);
    const file = str(src?.fileName);
    if (file) {
      out.push({ by: "react", file, line: num(src!.lineNumber), col: num(src!.columnNumber), usage: usage || undefined, outer: (!usage && outer) || undefined, names });
      return true;
    }
    // From React 19.1 there is a stack captured where the element was created instead. It points into the code
    // as served, so it still has to go through the source map.
    const frame = userFrame(f._debugStack);
    if (frame) {
      const hint: SourceHint = { by: "react", usage: usage || undefined, outer: (!usage && outer) || undefined, names };
      out.push(hint);
      later.push({ hint, ...frame });
      return true;
    }
    return false;
  };
  const names: string[] = [];
  const owners: Bag[] = [];
  for (let o = bag(fiber._debugOwner), hops = 0; o && hops < 12; hops++, o = bag(o._debugOwner) ?? bag(o.owner)) {
    owners.push(o);
    // A fiber has `type`; a server component's record has `name`.
    pushName(names, componentName(o.type) ?? str(o.name));
  }
  const own = located(fiber, false, names.length ? names : undefined);
  // Where the nearest component is used: what "this one card" means when the card is shared.
  const usage = owners[0] ? located(owners[0], true, names.length ? [names[0]!] : undefined) : false;
  if (!own && !usage && names.length) out.push({ by: "react", names, outer: true });
}

/** Preact keeps its tree on the container, not on each element: find the element's node by walking it, within a budget. */
function fromPreact(el: Element, out: SourceHint[]): void {
  let root: Bag | null = null;
  for (let n: Node | null = el; n; n = n.parentNode) {
    const vnode = bag((n as unknown as Bag).__k);
    if (vnode && !Array.isArray(vnode) && "__e" in vnode) root = vnode;
  }
  if (!root) return;
  let budget = 4000;
  const names: string[] = [];
  const find = (vnode: Bag | null, chain: string[]): Bag | null => {
    if (!vnode || budget-- <= 0) return null;
    const mine = typeof vnode.type === "function" ? [componentName(vnode.type) ?? "", ...chain] : chain;
    if (vnode.__e === el && typeof vnode.type === "string") {
      for (const name of mine) pushName(names, name);
      return vnode;
    }
    const kids = Array.isArray(vnode.__k) ? (vnode.__k as unknown[]) : [];
    for (const kid of kids) {
      const hit = find(bag(kid), mine);
      if (hit) return hit;
    }
    return null;
  };
  const vnode = find(root, []);
  if (!vnode) return;
  const src = bag(vnode.__source);
  const file = str(src?.fileName);
  if (file) out.push({ by: "preact", file, line: num(src!.lineNumber), col: num(src!.columnNumber), names: names.length ? names : undefined });
  else if (names.length) out.push({ by: "preact", names, outer: true });
}

// ---- Vue ----------------------------------------------------------------------------------

function fromVue(el: Element, out: SourceHint[]): void {
  // Vue 3 puts the owning component on every element it creates in a dev build.
  let inst: Bag | null = null;
  for (let n: Element | null = el, hops = 0; n && hops < 8 && !inst; hops++, n = n.parentElement) inst = bag((n as unknown as Bag).__vueParentComponent);
  if (inst) {
    const names: string[] = [];
    let file: string | undefined;
    for (let i: Bag | null = inst, hops = 0; i && hops < 12; hops++, i = bag(i.parent)) {
      const type = bag(i.type);
      file ??= str(type?.__file);
      pushName(names, str(type?.__name) ?? str(type?.name));
    }
    if (file || names.length) out.push({ by: "vue", file, names: names.length ? names : undefined, outer: true });
    return;
  }
  // Vue 2 marks only each component's root element.
  for (let n: Element | null = el, hops = 0; n && hops < 12; hops++, n = n.parentElement) {
    const options = bag(bag((n as unknown as Bag).__vue__)?.$options);
    if (!options) continue;
    const names: string[] = [];
    pushName(names, str(options.name) ?? str(options._componentTag));
    const file = str(options.__file);
    if (file || names.length) out.push({ by: "vue", file, names: names.length ? names : undefined, outer: true });
    return;
  }
}

// ---- Angular ------------------------------------------------------------------------------

function fromAngular(el: Element, out: SourceHint[]): void {
  // Angular's dev build puts its debugging helpers on `window.ng`.
  const ng = bag((window as unknown as Bag).ng);
  if (!ng || typeof ng.getOwningComponent !== "function") return;
  const names: string[] = [];
  const nameOf = (instance: unknown): void => pushName(names, str(bag(bag(instance)?.constructor)?.name)?.replace(/^_+/, ""));
  try {
    // The component whose template holds the element, then the components around that one.
    let at: unknown = (ng.getOwningComponent as (e: unknown) => unknown)(el);
    if (typeof ng.getComponent === "function") {
      const self = (ng.getComponent as (e: unknown) => unknown)(el);
      if (self && self !== at) nameOf(self);
    }
    for (let hops = 0; at && hops < MAX_NAMES; hops++) {
      nameOf(at);
      at = (ng.getOwningComponent as (e: unknown) => unknown)(at);
    }
  } catch {
    /* not an element Angular made */
  }
  if (names.length) out.push({ by: "angular", names, outer: true });
}

// ---- all of them ----------------------------------------------------------------------------

export interface Found {
  hints: SourceHint[];
  /** Resolves once the hints that needed a source map have their real locations (or were dropped). */
  settled: Promise<void>;
}

/** Everything the page can say about where `el` was written. Never throws: a page can make any of this misbehave. */
export function findSource(el: Element): Found {
  const hints: SourceHint[] = [];
  const later: Generated[] = [];
  const attempt = (fn: () => void): void => {
    try {
      fn();
    } catch {
      /* a getter that throws, a proxy, a frozen object: that framework simply says nothing */
    }
  };
  attempt(() => fromAttributes(el, hints));
  attempt(() => fromSvelte(el, hints));
  attempt(() => fromReact(el, hints, later));
  if (!hints.some((h) => h.by === "react")) attempt(() => fromPreact(el, hints));
  attempt(() => fromVue(el, hints));
  attempt(() => fromAngular(el, hints));
  const settled = later.length
    ? Promise.all(
        later.map(async (g) => {
          const at = await original(g.url, g.line, g.col).catch(() => null);
          if (at) Object.assign(g.hint, { file: at.file, line: at.line, col: at.col });
        }),
      ).then(() => {
        // A stack that could not be mapped says nothing about the source; keep only what it knows by name.
        for (let i = hints.length - 1; i >= 0; i--) if (!hints[i]!.file && !hints[i]!.names?.length) hints.splice(i, 1);
      })
    : Promise.resolve();
  return { hints: hints.slice(0, 8), settled };
}

// ---- source maps ----------------------------------------------------------------------------

interface RawMap {
  sources?: (string | null)[];
  sourceRoot?: string;
  mappings?: string;
  sections?: { offset: { line: number; column: number }; map?: RawMap }[];
}

const MAX_SCRIPT = 12_000_000;
const maps = new Map<string, Promise<RawMap | null>>();

/** The source map of a script the page loaded: inline, or beside it. Same origin only. */
function mapOf(url: string): Promise<RawMap | null> {
  let hit = maps.get(url);
  if (!hit) {
    hit = (async (): Promise<RawMap | null> => {
      const at = new URL(url, location.href);
      if (at.origin !== location.origin) return null;
      const code = await (await fetch(at.href, { credentials: "same-origin" })).text();
      if (code.length > MAX_SCRIPT) return null;
      // The last one counts: a bundle can quote others inside its code.
      const mark = code.lastIndexOf("sourceMappingURL=");
      const ref = mark < 0 ? "" : (/^\S+/.exec(code.slice(mark + 17))?.[0] ?? "");
      if (!ref) return null;
      if (ref.startsWith("data:")) {
        const comma = ref.indexOf(",");
        const body = ref.slice(comma + 1);
        const text = /;base64/i.test(ref.slice(0, comma)) ? new TextDecoder().decode(Uint8Array.from(atob(body), (c) => c.charCodeAt(0))) : decodeURIComponent(body);
        return JSON.parse(text) as RawMap;
      }
      const mapUrl = new URL(ref, at.href);
      if (mapUrl.origin !== location.origin) return null;
      return (await (await fetch(mapUrl.href, { credentials: "same-origin" })).json()) as RawMap;
    })().catch(() => null);
    if (maps.size > 40) maps.clear();
    maps.set(url, hit);
  }
  return hit;
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/**
 * Looks one position up in a source map's `mappings`: the segment at or just before `col` on `line` (both from 0).
 * Returns the source index and the original line and column (from 0), or null when that line maps to nothing.
 */
export function lookup(mappings: string, line: number, col: number): { source: number; line: number; col: number } | null {
  let at = 0;
  // Lines are separated by ";": skip to ours, keeping the running totals the segments are relative to.
  let source = 0;
  let srcLine = 0;
  let srcCol = 0;
  let genLine = 0;
  let genCol = 0;
  let best: { source: number; line: number; col: number } | null = null;
  const fields: number[] = [];
  while (at <= mappings.length) {
    const c = mappings[at];
    if (c === undefined || c === ";" || c === ",") {
      if (fields.length >= 4) {
        genCol += fields[0]!;
        source += fields[1]!;
        srcLine += fields[2]!;
        srcCol += fields[3]!;
        if (genLine === line) {
          if (genCol <= col || !best) best = { source, line: srcLine, col: srcCol };
          if (genCol > col) return best;
        }
      } else if (fields.length >= 1) genCol += fields[0]!;
      fields.length = 0;
      if (c === ";" || c === undefined) {
        if (genLine === line) return best;
        genLine++;
        genCol = 0;
      }
      at++;
      continue;
    }
    // One base64 VLQ number.
    let value = 0;
    let shift = 0;
    for (;;) {
      const digit = B64.indexOf(mappings[at++] ?? "");
      if (digit < 0) return null;
      value += (digit & 31) << shift;
      if (!(digit & 32)) break;
      shift += 5;
    }
    fields.push(value & 1 ? -(value >>> 1) : value >>> 1);
  }
  return best;
}

/** Where a position in served code was written, as the source map names it. `line` and `col` count from 1. */
export async function original(url: string, line: number, col: number): Promise<{ file: string; line: number; col: number } | null> {
  let map = await mapOf(url);
  if (!map) return null;
  let l = line - 1;
  let c = col - 1;
  if (map.sections) {
    // A map in sections: the last one that starts at or before the position.
    let pick: (typeof map.sections)[number] | undefined;
    for (const s of map.sections) {
      if (s.offset.line < l || (s.offset.line === l && s.offset.column <= c)) pick = s;
      else break;
    }
    if (!pick?.map) return null;
    if (pick.offset.line === l) c -= pick.offset.column;
    l -= pick.offset.line;
    map = pick.map;
  }
  const hit = map.mappings ? lookup(map.mappings, l, c) : null;
  const source = hit ? map.sources?.[hit.source] : null;
  if (!hit || !source) return null;
  const root = map.sourceRoot ? map.sourceRoot.replace(/\/?$/, "/") : "";
  // A path relative to the script: the host resolves what the page calls its sources against the project.
  const file = /^([a-z][a-z0-9+.-]*:|\/)/i.test(source) ? source : root + source;
  const full = !/^([a-z][a-z0-9+.-]*:|\/)/i.test(file) && /^https?:/.test(url) ? new URL(file, url).pathname : file;
  return { file: full.slice(0, 590), line: hit.line + 1, col: hit.col + 1 };
}
