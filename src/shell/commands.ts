/**
 * Everything the app can do, by name. The command palette lists these, the
 * keyboard runs them, and menus call them, so there is one place for each.
 */
import { comboOf } from "../core/keys";
import { isMac } from "./store";

export { comboOf };

export interface Command {
  id: string;
  title: string;
  /** Groups commands in the palette: "Window", "Chat", "Preview"… */
  group?: string;
  /** Shortcuts like "mod+k" or "ctrl+tab"; `mod` is Cmd on a Mac and Ctrl elsewhere. */
  keys?: string[];
  /** Hidden and inert while this returns false. */
  when?: () => boolean;
  /** Works while typing in a text field. Shortcuts with a modifier always do. */
  inInput?: boolean;
  run: () => void | Promise<void>;
}

const commands = new Map<string, Command>();
/** combo -> command ids, in registration order. */
const bindings = new Map<string, string[]>();

export function register(...list: Command[]): void {
  for (const c of list) {
    commands.set(c.id, c);
    for (const key of c.keys ?? []) {
      const combo = normalize(key);
      const ids = bindings.get(combo) ?? [];
      if (!ids.includes(c.id)) ids.push(c.id);
      bindings.set(combo, ids);
    }
  }
}

export function run(id: string): void {
  const c = commands.get(id);
  if (!c || (c.when && !c.when())) return;
  try {
    const out = c.run();
    if (out instanceof Promise) out.catch((err: Error) => console.error(`command ${id} failed`, err));
  } catch (err) {
    console.error(`command ${id} failed`, err);
  }
}

export function all(): Command[] {
  return [...commands.values()].filter((c) => !c.when || c.when());
}

export function get(id: string): Command | undefined {
  return commands.get(id);
}

const ORDER = ["ctrl", "meta", "alt", "shift"];

/** "Mod+Shift+P" -> "meta+shift+p" on a Mac, "ctrl+shift+p" elsewhere. */
export function normalize(key: string, mac = isMac()): string {
  const parts = key.toLowerCase().split("+").map((p) => p.trim()).filter(Boolean);
  const mods = new Set<string>();
  let main = "";
  for (const p of parts) {
    if (p === "mod") mods.add(mac ? "meta" : "ctrl");
    else if (p === "cmd" || p === "meta" || p === "win") mods.add("meta");
    else if (p === "ctrl" || p === "control") mods.add("ctrl");
    else if (p === "alt" || p === "option" || p === "opt") mods.add("alt");
    else if (p === "shift") mods.add("shift");
    else main = p;
  }
  return [...ORDER.filter((m) => mods.has(m)), main].join("+");
}

const SYMBOL: Record<string, string> = { left: "←", right: "→", up: "↑", down: "↓", enter: "↵", escape: "Esc", backspace: "⌫", tab: "Tab", space: "Space", "\\": "\\", pageup: "PageUp", pagedown: "PageDown", delete: "Del" };

/** A shortcut as people read it: "⌘⇧P" on a Mac, "Ctrl+Shift+P" elsewhere. */
export function pretty(key: string, mac = isMac()): string {
  const parts = normalize(key, mac).split("+");
  const main = parts.pop() ?? "";
  const label = SYMBOL[main] ?? (main.length === 1 ? main.toUpperCase() : main.charAt(0).toUpperCase() + main.slice(1));
  if (mac) {
    const sym: Record<string, string> = { ctrl: "⌃", meta: "⌘", alt: "⌥", shift: "⇧" };
    return parts.map((p) => sym[p]).join("") + label;
  }
  const word: Record<string, string> = { ctrl: "Ctrl", meta: "Win", alt: "Alt", shift: "Shift" };
  return [...parts.map((p) => word[p]), label].join("+");
}

/** The first shortcut of a command, for menus and tooltips; "" when it has none. */
export function hint(id: string): string {
  const key = commands.get(id)?.keys?.[0];
  return key ? pretty(key) : "";
}

function typing(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || !el.tagName) return false;
  return el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable;
}

/**
 * A dialog that wants an answer is open (settings, a question, the palette). Its keys are its own:
 * a shortcut must not close a tab or open a terminal behind it.
 */
function dialogOpen(): boolean {
  // One that is fading away after being closed no longer counts: the next shortcut is not swallowed.
  return typeof document !== "undefined" && !!document.querySelector(".backdrop:not([data-leaving])");
}

/** Hands a key event to the command bound to it. Returns true when one ran. */
export function dispatch(e: KeyboardEvent): boolean {
  if (e.isComposing || e.key === "Process") return false;
  if (dialogOpen()) return false;
  const combo = comboOf(e);
  const ids = bindings.get(combo);
  if (!ids) return false;
  const plain = !e.ctrlKey && !e.metaKey && !e.altKey;
  for (const id of ids) {
    const c = commands.get(id);
    if (!c || (c.when && !c.when())) continue;
    if (plain && typing(e.target) && !c.inInput) continue;
    e.preventDefault();
    e.stopPropagation();
    run(id);
    return true;
  }
  return false;
}

/**
 * Commands a shortcut pressed inside the preview may run: the ones that only rearrange the window.
 * The page in the preview can fake the message that carries such a shortcut, so nothing that approves,
 * sends, saves, opens a folder or starts the microphone may be on this list.
 */
const FROM_PREVIEW = /^(?:window\.|layout\.|view\.|app\.(?:palette|commands|quickOpen|settings|fullscreen)$|chat\.(?:new|newSide|focus)$|files\.show$|theme\.toggle$)/;

/** Shortcuts that include Ctrl, Cmd or Alt and are safe to take from the preview: the ones it hands back to the window. */
export function chords(): string[] {
  return [...bindings.entries()].filter(([combo, ids]) => /^(ctrl|meta|alt)\+/.test(combo) && ids.some((id) => FROM_PREVIEW.test(id))).map(([combo]) => combo);
}

/** Runs what is bound to a shortcut that was pressed inside the preview, if it is one the preview may ask for. */
export function runCombo(combo: string): boolean {
  if (!/^(ctrl|meta|alt)\+/.test(combo) || dialogOpen()) return false;
  for (const id of bindings.get(combo) ?? []) {
    const c = commands.get(id);
    if (!c || !FROM_PREVIEW.test(id) || (c.when && !c.when())) continue;
    run(id);
    return true;
  }
  return false;
}

export function install(): void {
  window.addEventListener("keydown", (e) => void dispatch(e), true);
}
