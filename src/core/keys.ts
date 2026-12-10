/**
 * Turning a key press into a shortcut name like "ctrl+shift+p". Shared by the
 * app's window and the script inside the preview, which hands the app's
 * shortcuts back to the window when the previewed page has the keyboard.
 */
export interface KeyLike {
  code: string;
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

const CODES: Record<string, string> = {
  Backslash: "\\",
  BracketLeft: "[",
  BracketRight: "]",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Backquote: "`",
  Minus: "-",
  Equal: "=",
  Semicolon: ";",
  Quote: "'",
  Space: "space",
  Enter: "enter",
  NumpadEnter: "enter",
  Escape: "escape",
  Tab: "tab",
  Backspace: "backspace",
  Delete: "delete",
  ArrowLeft: "left",
  ArrowRight: "right",
  ArrowUp: "up",
  ArrowDown: "down",
};

/** The combo a key event stands for, read from the physical key so Option on a Mac does not turn letters into symbols. */
export function comboOf(e: KeyLike): string {
  let main = CODES[e.code] ?? "";
  if (!main) {
    if (/^Key[A-Z]$/.test(e.code)) main = e.code.slice(3).toLowerCase();
    else if (/^Digit\d$/.test(e.code)) main = e.code.slice(5);
    else if (/^F\d{1,2}$/.test(e.code)) main = e.code.toLowerCase();
    else main = e.key.length === 1 ? e.key.toLowerCase() : e.key.toLowerCase();
  }
  const mods = [e.ctrlKey && "ctrl", e.metaKey && "meta", e.altKey && "alt", e.shiftKey && "shift"].filter(Boolean) as string[];
  return [...mods, main].join("+");
}
