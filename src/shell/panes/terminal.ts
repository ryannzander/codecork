/** Placeholder until the real pane lands. */
import type { PaneHandle, PaneView } from "../panes";

export function create(arg: string, _pane: PaneHandle): PaneView {
  const el = document.createElement("div");
  el.className = "pane-missing";
  el.textContent = arg || "terminal";
  return { el };
}
