/** Small DOM helpers. The shell is plain elements: no framework, nothing to hydrate. */

export type Child = Node | string | null | undefined | false;
export type Attrs = Record<string, string | number | boolean | ((e: never) => void) | undefined | null>;

/** Creates an element. `class`, `html` and `on*` keys are special; `false`, `null` and `undefined` values are skipped. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const key in attrs) {
    const value = attrs[key];
    if (value === undefined || value === null || value === false) continue;
    if (typeof value === "function") el.addEventListener(key.slice(2), value as EventListener);
    else if (key === "class") el.className = String(value);
    else if (key === "html") el.innerHTML = String(value);
    else el.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of children) if (child !== null && child !== undefined && child !== false) el.append(child);
  return el;
}

const FOCUSABLE = "button, input, textarea, select, a[href], [tabindex]";

/**
 * Replaces a list's rows without taking the keyboard away from the one it is on. Rows carry `data-key`; the
 * row that had focus gets it back (the same control within it), and a row that is gone gives focus up.
 */
export function swapKeeping(list: HTMLElement, ...children: Child[]): void {
  const active = document.activeElement;
  const row = active instanceof HTMLElement && list.contains(active) ? active.closest<HTMLElement>("[data-key]") : null;
  const key = row && list.contains(row) ? row.dataset.key : undefined;
  const at = row && active !== row ? [...row.querySelectorAll(FOCUSABLE)].indexOf(active as HTMLElement) : -1;
  list.replaceChildren(...children.filter((c): c is Node | string => c !== null && c !== undefined && c !== false));
  if (key === undefined) return;
  const next = [...list.querySelectorAll<HTMLElement>("[data-key]")].find((el) => el.dataset.key === key);
  if (!next) return;
  const target = at < 0 ? next : (next.querySelectorAll<HTMLElement>(FOCUSABLE)[at] ?? next);
  target.focus({ preventScroll: true });
}

/**
 * For a pane that is asked to take the keyboard before it has loaded. Call it when asked; the function it gives
 * back says, once the pane is ready, whether the keyboard is still where it was (or nowhere). If the person has
 * moved on to something else in the meantime, what loads late must not pull them back.
 */
export function focusAsked(): () => boolean {
  const from = document.activeElement;
  return () => {
    const now = document.activeElement;
    return !now || now === document.body || now === from;
  };
}

export function iconBtn(icon: string, title: string, onclick: (e: MouseEvent) => void, cls = ""): HTMLButtonElement {
  return h("button", { class: `icon-btn ${cls}`.trim(), type: "button", title, "aria-label": title, html: icon, onclick });
}

export const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));

export const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Runs `fn` at most once per animation frame, with the latest arguments. */
export function frame<A extends unknown[]>(fn: (...args: A) => void): (...args: A) => void {
  let pending: A | null = null;
  return (...args: A) => {
    const scheduled = pending !== null;
    pending = args;
    if (scheduled) return;
    requestAnimationFrame(() => {
      const a = pending!;
      pending = null;
      fn(...a);
    });
  };
}

export function debounce<A extends unknown[]>(fn: (...args: A) => void, ms: number): ((...args: A) => void) & { flush(): void; cancel(): void } {
  let timer: number | undefined;
  let last: A | undefined;
  const run = (): void => {
    timer = undefined;
    // Cleared first, so a call made from inside `fn` is kept for the next round.
    const args = last;
    last = undefined;
    if (args) fn(...args);
  };
  const wrapped = (...args: A): void => {
    last = args;
    clearTimeout(timer);
    timer = window.setTimeout(run, ms);
  };
  wrapped.flush = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      run();
    }
  };
  wrapped.cancel = (): void => {
    clearTimeout(timer);
    timer = undefined;
    last = undefined;
  };
  return wrapped;
}

/** A tiny typed event emitter. `on` returns the unsubscribe. */
export class Emitter<T> {
  private readonly fns = new Set<(value: T) => void>();
  on(fn: (value: T) => void): () => void {
    this.fns.add(fn);
    return () => this.fns.delete(fn);
  }
  emit(value: T): void {
    for (const fn of [...this.fns]) fn(value);
  }
}

/** "3s", "2m 05s". */
export function elapsed(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${Math.max(1, s)}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}

/** "just now", "5m", "3h", "2d", then a date. */
export function ago(at: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 45) return "now";
  // Rounded down, so 59 and a half minutes is "59m" and never "60m".
  if (s < 3600) return `${Math.max(1, Math.floor(s / 60))}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 86400 * 14) return `${Math.floor(s / 86400)}d`;
  return new Date(at).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** 1234 -> "1.2k", 1200000 -> "1.2M". */
export function compact(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 999_500) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0).replace(/\.0$/, "")}k`;
  return `${(n / 1_000_000).toFixed(n < 10_000_000 ? 1 : 0).replace(/\.0$/, "")}M`;
}

export function baseName(file: string): string {
  const i = Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\"));
  return i >= 0 ? file.slice(i + 1) : file;
}

export function dirName(file: string): string {
  const i = file.lastIndexOf("/");
  return i >= 0 ? file.slice(0, i) : "";
}

/** Scores how well `query` matches `text` as a subsequence; -1 for no match, never below 0 for a match. Earlier, tighter, word-start matches win. */
export function fuzzy(query: string, text: string): number {
  if (!query) return 0;
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  let score = 0;
  let from = 0;
  let last = -2;
  for (let i = 0; i < q.length; i++) {
    const c = q[i]!;
    if (c === " ") continue;
    const at = t.indexOf(c, from);
    if (at < 0) return -1;
    const boundary = at === 0 || /[\s/._-]/.test(t[at - 1]!);
    score += at === last + 1 ? 6 : boundary ? 4 : 1;
    score -= Math.min(3, (at - from) * 0.1);
    last = at;
    from = at + 1;
  }
  // A match in the file name beats the same letters spread over the folders.
  const name = t.lastIndexOf("/") + 1;
  if (t.indexOf(q, name) >= 0) score += 12;
  // A weak match is still a match: callers drop everything below zero.
  return Math.max(0, score - t.length * 0.01);
}
