/**
 * What the window knows about open file tabs without loading the editor itself:
 * which ones hold unsaved text (asked before a tab closes), where each file was
 * scrolled to, and the handful of things a tab's menu can do.
 */
import { h } from "../dom";
import { toast } from "../menu";
import { app, service } from "../rpc";
import { save, saved, state } from "../store";
import { openDiff, openFile } from "../workspace";

export interface OpenBuffer {
  /** Text the user typed that is not on disk yet. */
  dirty(): boolean;
  /** Writes it out. False when it could not be saved (the reason has been shown). */
  save(force?: boolean): Promise<boolean>;
  /** The user chose to throw the unsaved text away. */
  discard(): void;
  /** Saving quietly would overwrite something (the file changed or vanished on disk). */
  blocked(): boolean;
  /** Decline the next close without asking: the file was removed while it held unsaved text, and the tab stays to say so. */
  keepOnce: boolean;
}

/** Open code panes, by project-relative file. */
export const buffers = new Map<string, OpenBuffer>();

/** A place in a file: the selection, and the start of the line showing at the top. */
export interface Place {
  anchor: number;
  head: number;
  top: number;
  /** How far that line is scrolled past the top edge, in pixels. */
  offset?: number;
}

const MAX_PLACES = 300;
const isPlace = (p: unknown): p is Place => !!p && typeof p === "object" && ["anchor", "head", "top"].every((k) => Number.isInteger((p as Record<string, unknown>)[k]) && ((p as Record<string, number>)[k] ?? -1) >= 0);

/** Where each file was last looked at, so a tab that is reopened (now, or after a restart) returns to the same place. */
export const positions = new Map<string, Place>(
  Object.entries(saved<Record<string, unknown>>("code.places", {}))
    .filter((e): e is [string, Place] => isPlace(e[1]))
    .slice(-MAX_PLACES),
);
export const positionKey = (file: string): string => `${state.project?.path ?? ""}\n${file}`;

/** Notes where a file is being looked at. The most recently visited few hundred are kept. */
export function rememberPlace(file: string, place: Place): void {
  const key = positionKey(file);
  const before = positions.get(key);
  if (before && before.anchor === place.anchor && before.head === place.head && before.top === place.top && (before.offset ?? 0) === (place.offset ?? 0)) return;
  positions.delete(key);
  positions.set(key, place);
  for (const old of positions.keys()) {
    if (positions.size <= MAX_PLACES) break;
    positions.delete(old);
  }
  save("code.places", Object.fromEntries(positions));
}

/** A question with a few answers. Resolves to the picked answer's id, or null when dismissed. */
export function choose(title: string, detail: string, answers: { id: string; label: string; kind?: "primary" | "danger" }[]): Promise<string | null> {
  return new Promise((resolve) => {
    const restore = document.activeElement as HTMLElement | null;
    const done = (value: string | null): void => {
      backdrop.remove();
      restore?.focus?.();
      resolve(value);
    };
    const buttons = answers.map((a) => h("button", { type: "button", class: `btn${a.kind ? ` ${a.kind}` : ""}`, onclick: () => done(a.id) }, a.label));
    const box = h(
      "div",
      { class: "dialog small", role: "alertdialog", "aria-modal": "true", "aria-label": title },
      h("div", { class: "dialog-title" }, title),
      h("div", { class: "dialog-text" }, detail),
      h("div", { class: "dialog-foot" }, ...buttons),
    );
    const backdrop = h("div", { class: "backdrop", onpointerdown: (e: PointerEvent) => e.target === backdrop && done(null) }, box);
    box.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Escape") done(null);
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
        buttons[(at + (e.key === "ArrowRight" ? 1 : buttons.length - 1)) % buttons.length]?.focus();
      }
    });
    document.body.append(backdrop);
    (buttons.find((b) => b.classList.contains("primary")) ?? buttons[0])?.focus();
  });
}

/** Asked by the dock before a file tab closes. */
export async function canClose(file: string): Promise<boolean> {
  const b = buffers.get(file);
  if (!b || !b.dirty()) return true;
  if (b.keepOnce) {
    b.keepOnce = false;
    return false;
  }
  // With autosave on there is nothing to ask: the text is a moment away from being saved anyway.
  if (state.settings.autosave && !b.blocked() && (await b.save())) return true;
  if (!buffers.has(file)) return true;
  const name = file.slice(file.lastIndexOf("/") + 1);
  const pick = await choose(`Save changes to ${name}?`, "This tab has changes that are not saved yet.", [
    { id: "cancel", label: "Cancel" },
    { id: "discard", label: "Discard" },
    { id: "save", label: "Save", kind: "primary" },
  ]);
  if (pick === "save") return b.save(true);
  if (pick === "discard") {
    b.discard();
    return true;
  }
  return false;
}

/** The file's full path as this machine writes it. */
export function absolutePath(file: string): string {
  const root = state.project?.path ?? "";
  const sep = state.platform === "win" ? "\\" : "/";
  if (!file) return root;
  return `${root.replace(/[\\/]+$/, "")}${sep}${file.split("/").join(sep)}`;
}

export function copyText(text: string, said: string): void {
  navigator.clipboard.writeText(text).then(
    () => toast(said),
    () => toast("The clipboard is not available here", { bad: true }),
  );
}

/** Shows what changed in a file since the last commit, if the project keeps history. */
export async function openChanges(file: string): Promise<void> {
  let before: string | null = null;
  try {
    before = await service<{ original(file: string): string | null }>("git").original(file);
  } catch {
    before = null;
  }
  if (typeof before !== "string") {
    toast("There is no earlier version of this file to compare with");
    return;
  }
  openDiff(file, before);
}

/** What a file tab's right-click menu can do. Kept here so the menu itself costs the window nothing at startup. */
export function tabAction(action: string, file: string): void {
  if (action === "copyPath") copyText(absolutePath(file), "Path copied");
  else if (action === "copyRelative") copyText(file, "Path copied");
  else if (action === "reveal") void app.reveal(file);
  else if (action === "changes") void openChanges(file);
  else if (action === "open") openFile(file);
  else if (action === "tree") void import("../files").then((m) => m.revealInTree(file));
}
