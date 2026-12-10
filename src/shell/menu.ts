/** Popovers and menus: anchored to what opened them, closed by Escape, a click elsewhere, or losing the window. */
import { h } from "./dom";
import { icons } from "./icons";
import { boxOf, glide, leave, reduced } from "./motion";

export interface MenuItem {
  label?: string;
  /** Second line, in grey. */
  detail?: string;
  icon?: string;
  /** Right-aligned, e.g. a shortcut. */
  hint?: string;
  /** A small heading instead of an item. */
  cap?: string;
  sep?: boolean;
  checked?: boolean;
  danger?: boolean;
  disabled?: boolean;
  /** Keep the menu open after running (toggles). */
  keep?: boolean;
  run?: () => void;
}

export type Align = "left" | "right";

let closeCurrent: (() => void) | null = null;

export function closePopover(): void {
  closeCurrent?.();
}

export interface PopoverOptions {
  align?: Align;
  /** Prefer opening above the anchor (composer controls sit at the bottom). */
  above?: boolean;
  cls?: string;
  onClose?: () => void;
}

/** Shows `content` next to `anchor` (an element, or a point for context menus). Returns the close function. */
export function popover(anchor: HTMLElement | { x: number; y: number }, content: HTMLElement, opts: PopoverOptions = {}): () => void {
  closeCurrent?.();
  // One at a time: a menu that is still fading out gives way at once to the next, so two are never on top of each other.
  for (const old of document.querySelectorAll(".popover[data-leaving]")) old.remove();
  const el = h("div", { class: `popover ${opts.cls ?? ""}`.trim() }, content);
  document.body.append(el);
  const a = anchor instanceof HTMLElement ? anchor.getBoundingClientRect() : new DOMRect(anchor.x, anchor.y, 0, 0);
  const gap = anchor instanceof HTMLElement ? 6 : 0;
  const place = (): void => {
    // The laid-out size, which the opening animation's scaling does not touch.
    const m = { width: el.offsetWidth, height: el.offsetHeight };
    const left = opts.align === "right" ? a.right - m.width : a.left;
    const below = a.bottom + gap;
    const aboveTop = a.top - m.height - gap;
    const fitsBelow = below + m.height <= window.innerHeight - 8;
    const fitsAbove = aboveTop >= 8;
    const top = opts.above ? (fitsAbove || !fitsBelow ? Math.max(8, aboveTop) : below) : fitsBelow || !fitsAbove ? below : aboveTop;
    el.style.left = `${Math.round(Math.max(8, Math.min(left, window.innerWidth - m.width - 8)))}px`;
    el.style.top = `${Math.round(Math.max(8, Math.min(top, window.innerHeight - m.height - 8)))}px`;
    // It grows out of what opened it: from the anchor's corner, travelling away from it.
    el.style.transformOrigin = `${opts.align === "right" ? "right" : "left"} ${top < a.top ? "bottom" : "top"}`;
    el.style.setProperty("--from-y", top < a.top ? "6px" : "-6px");
  };
  place();
  // Content that grows after opening (a list that unfolds) is placed again, so it never runs off the window's edge.
  const grown = new ResizeObserver(place);
  grown.observe(el);
  const restore = document.activeElement as HTMLElement | null;

  const outside = (e: Event): void => {
    if (!el.contains(e.target as Node)) close();
  };
  const key = (e: KeyboardEvent): void => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
      restore?.focus?.();
    }
  };
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    // The keyboard was in here (an item was chosen): it goes back to where it came from, not to nowhere.
    const inside = el.contains(document.activeElement);
    grown.disconnect();
    leave(el);
    if (inside && restore?.isConnected) restore.focus?.();
    window.removeEventListener("pointerdown", outside, true);
    window.removeEventListener("keydown", key, true);
    window.removeEventListener("blur", close);
    window.removeEventListener("resize", close);
    if (closeCurrent === close) closeCurrent = null;
    opts.onClose?.();
  };
  closeCurrent = close;
  window.addEventListener("pointerdown", outside, true);
  window.addEventListener("keydown", key, true);
  window.addEventListener("blur", close);
  window.addEventListener("resize", close);
  return close;
}

/** A list of actions. Arrow keys move, Enter runs, typing a letter jumps. */
export function menu(anchor: HTMLElement | { x: number; y: number }, items: MenuItem[], opts: PopoverOptions = {}): () => void {
  const list = h("div", { class: "menu", role: "menu", tabindex: "-1" });
  const buttons: HTMLButtonElement[] = [];
  let close = (): void => undefined;
  for (const item of items) {
    if (item.sep) list.append(h("div", { class: "sep" }));
    else if (item.cap) list.append(h("div", { class: "cap" }, item.cap));
    else {
      const btn = h(
        "button",
        {
          class: `item${item.danger ? " danger" : ""}${item.detail ? " tall" : ""}`,
          role: "menuitem",
          type: "button",
          disabled: item.disabled,
          onclick: () => {
            if (!item.keep) close();
            item.run?.();
          },
        },
        item.icon ? h("i", { class: "ic", html: item.icon }) : null,
        h("span", { class: "text" }, h("span", { class: "label" }, item.label ?? ""), item.detail ? h("span", { class: "detail" }, item.detail) : null),
        item.hint ? h("kbd", {}, item.hint) : null,
        item.checked ? h("i", { class: "tick", html: icons.check }) : null,
      );
      buttons.push(btn);
      list.append(btn);
    }
  }
  list.addEventListener("keydown", (e) => {
    const live = buttons.filter((b) => !b.disabled);
    const at = live.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = e.key === "ArrowDown" ? (at + 1) % live.length : (at - 1 + live.length) % live.length;
      live[next]?.focus();
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      live[e.key === "Home" ? 0 : live.length - 1]?.focus();
    } else if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const hit = live.find((b, i) => i > at && b.textContent?.trim().toLowerCase().startsWith(e.key.toLowerCase())) ?? live.find((b) => b.textContent?.trim().toLowerCase().startsWith(e.key.toLowerCase()));
      hit?.focus();
    }
  });
  list.addEventListener("pointermove", (e) => {
    const btn = (e.target as HTMLElement).closest("button.item") as HTMLButtonElement | null;
    if (btn && !btn.disabled && document.activeElement !== btn) btn.focus({ preventScroll: true });
  });
  close = popover(anchor, list, opts);
  // Focus the checked item, or the menu itself so the arrow keys work straight away.
  const start = buttons.find((b) => b.querySelector(".tick")) ?? null;
  (start ?? list).focus({ preventScroll: true });
  return close;
}

/** Tab and Shift+Tab go round inside a dialog instead of wandering off into the window behind it. */
export function keepTabInside(box: HTMLElement, e: KeyboardEvent): void {
  if (e.key !== "Tab") return;
  const stops = [...box.querySelectorAll<HTMLElement>("button, input, select, textarea, a[href], [tabindex]")].filter((x) => !x.hasAttribute("disabled") && x.tabIndex >= 0 && x.getClientRects().length > 0);
  if (stops.length === 0) return;
  const first = stops[0]!;
  const last = stops[stops.length - 1]!;
  const at = document.activeElement;
  if (e.shiftKey && (at === first || !box.contains(at))) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && (at === last || !box.contains(at))) {
    e.preventDefault();
    first.focus();
  }
}

/** A short message at the bottom of the window. */
export function toast(text: string, opts: { action?: string; run?: () => void; bad?: boolean; ms?: number } = {}): void {
  let host = document.querySelector<HTMLElement>(".toasts");
  if (!host) {
    host = h("div", { class: "toasts", role: "status", "aria-live": "polite" });
    document.body.append(host);
  }
  const el = h("div", { class: `toast${opts.bad ? " bad" : ""}` }, h("span", {}, text));
  const remove = (): void => leave(el);
  if (opts.action && opts.run) {
    el.append(
      h("button", { type: "button", onclick: () => { remove(); opts.run!(); } }, opts.action),
    );
  }
  // The ones already showing make room by sliding up, not by jumping.
  const others = reduced() ? [] : ([...host.children] as HTMLElement[]).filter((t) => t.dataset.leaving === undefined);
  const before = others.map(boxOf);
  host.append(el);
  while (host.childElementCount > 3) host.firstElementChild?.remove();
  others.forEach((t, i) => t.isConnected && glide(t, before[i]!, boxOf(t), { scale: false }));
  setTimeout(remove, opts.ms ?? (opts.action ? 7000 : 3200));
}

export interface PromptOptions {
  title: string;
  value?: string;
  placeholder?: string;
  ok?: string;
  /** Returns a message to show instead of accepting, or null when the value is fine. */
  check?: (value: string) => string | null;
}

/** Asks for one line of text. Resolves to null when dismissed. */
export function ask(opts: PromptOptions): Promise<string | null> {
  return new Promise((resolve) => {
    const input = h("input", { type: "text", value: opts.value ?? "", placeholder: opts.placeholder ?? "", spellcheck: "false", "aria-label": opts.title });
    const error = h("div", { class: "error", role: "alert" });
    const restore = document.activeElement as HTMLElement | null;
    const done = (value: string | null): void => {
      leave(backdrop);
      if (restore?.isConnected) restore.focus?.();
      resolve(value);
    };
    const submit = (): void => {
      const value = input.value.trim();
      const problem = value ? (opts.check?.(value) ?? null) : "Type something first";
      if (problem) {
        error.textContent = problem;
        return;
      }
      done(value);
    };
    const box = h(
      "div",
      { class: "dialog small", role: "dialog", "aria-modal": "true", "aria-label": opts.title },
      h("div", { class: "dialog-title" }, opts.title),
      input,
      error,
      h("div", { class: "dialog-foot" }, h("button", { type: "button", class: "btn", onclick: () => done(null) }, "Cancel"), h("button", { type: "button", class: "btn primary", onclick: submit }, opts.ok ?? "OK")),
    );
    const backdrop = h("div", { class: "backdrop", onpointerdown: (e: PointerEvent) => e.target === backdrop && done(null) }, box);
    box.addEventListener("keydown", (e) => {
      e.stopPropagation();
      // Swallow the key: whatever gets the focus next must not receive it as typing.
      if (e.key === "Enter" || e.key === "Escape") e.preventDefault();
      if (e.key === "Enter") submit();
      if (e.key === "Escape") done(null);
      keepTabInside(box, e);
    });
    document.body.append(backdrop);
    input.focus();
    input.select();
  });
}

/** Asks a yes/no question about something that cannot be undone. */
export function confirm(title: string, detail: string, ok = "Delete", tone: "danger" | "primary" = "danger"): Promise<boolean> {
  return new Promise((resolve) => {
    const restore = document.activeElement as HTMLElement | null;
    const done = (value: boolean): void => {
      leave(backdrop);
      if (restore?.isConnected) restore.focus?.();
      resolve(value);
    };
    const yes = h("button", { type: "button", class: `btn ${tone}`, onclick: () => done(true) }, ok);
    const no = h("button", { type: "button", class: "btn", onclick: () => done(false) }, "Cancel");
    const box = h(
      "div",
      { class: "dialog small", role: "alertdialog", "aria-modal": "true", "aria-label": title },
      h("div", { class: "dialog-title" }, title),
      h("div", { class: "dialog-text" }, detail),
      h("div", { class: "dialog-foot" }, no, yes),
    );
    const backdrop = h("div", { class: "backdrop", onpointerdown: (e: PointerEvent) => e.target === backdrop && done(false) }, box);
    box.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Escape") done(false);
      keepTabInside(box, e);
    });
    document.body.append(backdrop);
    // A question that can arrive while someone is typing must not be answered yes by the Enter meant for their message.
    (tone === "primary" ? no : yes).focus();
  });
}
