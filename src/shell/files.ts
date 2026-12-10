/**
 * The Files view in the sidebar: the project as a tree. Folders are listed
 * when they are opened and only the rows on screen are in the page, so a
 * project with twenty thousand files costs the same as one with twenty.
 */
import type { Entry, FilesApi, FilesChanged } from "../host/services/files";
import { register } from "./commands";
import { baseName, debounce, dirName, frame, fuzzy, h, iconBtn } from "./dom";
import { icons } from "./icons";
import * as tree from "./layout/tree";
import { confirm, menu, toast, type MenuItem } from "./menu";
import { smoothList } from "./motion";
import { split } from "./panes";
import { registerRailView, showRailView } from "./rail";
import { app, connection, on, service } from "./rpc";
import { mod, projectChanged, projectKey, save, saved, state } from "./store";
import { diffBase, dock, openFile } from "./workspace";

const files = service<FilesApi>("files");
const ROW = 26;
const OVERSCAN = 8;
const MAX_MATCHES = 300;
const MAX_REMEMBERED = 400;

interface Row {
  path: string;
  name: string;
  dir: boolean;
  depth: number;
  ignored?: boolean;
  link?: boolean;
  /** The blank row an inline "new file" box sits on. */
  blank?: boolean;
  /** Shown beside the name when filtering: the folder the file is in. */
  detail?: string;
}

interface Edit {
  mode: "file" | "folder" | "rename";
  /** The folder the new entry goes in, or the renamed entry's folder. */
  parent: string;
  /** The entry being renamed. */
  target?: Row;
}

// ---- what the view knows ------------------------------------------------------------

/** Listings of the folders on screen, by folder ("" is the project itself). */
const listings = new Map<string, Entry[]>();
let expanded = new Set<string>();
let rows: Row[] = [];
let index = new Map<string, number>();
let cursor: string | null = null;
/** The file in the focused tab. */
let active: string | null = null;
let filter = "";
let everything: { at: number; list: string[] } | null = null;
let edit: Edit | null = null;
let epoch = 0;
let built = false;
let failed = "";
let loadedOnce = false;
let typed = "";
let typedAt = 0;
let lastRefresh = 0;
const gitFiles = new Map<string, string>();
const gitDirs = new Set<string>();

// ---- elements -------------------------------------------------------------------------

const filterInput = h("input", { type: "text", placeholder: "Filter files", "aria-label": "Filter files", spellcheck: "false" });
const clearBtn = h("button", { type: "button", class: "files-clear", title: "Clear the filter", "aria-label": "Clear the filter", html: icons.x, hidden: true, onclick: () => setFilter("", true) });
const slab = h("div", { class: "ftree-slab" });
const editInput = h("input", { type: "text", spellcheck: "false", autocomplete: "off" });
const editIcon = h("i", { class: "ic" });
const editBox = h("div", { class: "fedit", hidden: true }, editIcon, editInput);
const editError = h("div", { class: "fedit-error", role: "alert", hidden: true });
const inner = h("div", { class: "ftree-inner" }, slab, editBox, editError);
const list = h("div", { class: "ftree", role: "tree", tabindex: "0", "aria-label": "Project files" }, inner);
const blank = h("div", { class: "files-blank", hidden: true });
// Rows glide when a folder opens or closes (the tree got longer or shorter), not while scrolling or filtering.
let treeHeight = "";
smoothList(slab, {
  key: (row) => row.title || null,
  place: (row) => Number(row.dataset.i) * ROW,
  when: () => {
    const was = treeHeight;
    treeHeight = inner.style.height;
    return !filter && was !== "" && was !== treeHeight;
  },
});
const root = h(
  "div",
  { class: "files" },
  h(
    "div",
    { class: "files-head" },
    h("label", { class: "files-filter" }, h("i", { html: icons.search }), filterInput, clearBtn),
    iconBtn(icons.filePlus, "New file", () => startEdit("file")),
    iconBtn(icons.folderPlus, "New folder", () => startEdit("folder")),
    iconBtn(icons.collapse, "Collapse all folders", () => collapseAll()),
  ),
  list,
  blank,
);

// ---- loading --------------------------------------------------------------------------

const remember = debounce(() => {
  if (state.project) save(projectKey("files.expanded"), [...expanded].slice(0, MAX_REMEMBERED));
}, 300);

/** The folders whose contents are on screen: the project, and every open folder whose parents are open too. */
function visibleDirs(): string[] {
  const out = [""];
  for (const dir of expanded) {
    let up = dirName(dir);
    let shown = true;
    while (up) {
      if (!expanded.has(up)) {
        shown = false;
        break;
      }
      up = dirName(up);
    }
    if (shown) out.push(dir);
  }
  return out;
}

const watch = debounce(() => {
  if (state.project) void files.watch(visibleDirs()).catch(() => undefined);
}, 250);

/** Lists the given folders (or everything on screen) again and redraws. */
async function refresh(dirs?: string[]): Promise<void> {
  if (!state.project) return;
  const mine = epoch;
  const shown = new Set(visibleDirs());
  const want = (dirs ?? [...shown]).filter((d) => shown.has(d));
  if (!want.length) return;
  if (!dirs) lastRefresh = Date.now();
  let got: Record<string, Entry[] | null>;
  try {
    got = await files.listMany(want, { ignored: true });
  } catch (err) {
    if (mine !== epoch) return;
    if (!loadedOnce) {
      failed = (err as Error).message;
      draw();
    }
    return;
  }
  if (mine !== epoch) return;
  failed = "";
  loadedOnce = true;
  for (const dir of want) {
    const entries = got[dir];
    if (entries) listings.set(dir, entries);
    else if (dir) {
      // The folder is gone (renamed, deleted, or a branch was switched).
      listings.delete(dir);
      expanded.delete(dir);
      remember();
    } else {
      failed = "The project folder could not be read";
    }
  }
  rebuild();
}

function reset(): void {
  epoch++;
  listings.clear();
  gitFiles.clear();
  gitDirs.clear();
  everything = null;
  edit = null;
  cursor = null;
  failed = "";
  loadedOnce = false;
  filter = "";
  filterInput.value = "";
  clearBtn.hidden = true;
  expanded = new Set(state.project ? saved<string[]>(projectKey("files.expanded"), []).filter((d) => typeof d === "string" && d) : []);
  rows = [];
  list.scrollTop = 0;
  syncActive(false);
  draw();
  if (!state.project) return;
  void refresh();
  askGit();
}

// ---- rows -----------------------------------------------------------------------------

function rebuild(): void {
  const out: Row[] = [];
  if (filter) {
    const scored: { file: string; score: number }[] = [];
    for (const file of everything?.list ?? []) {
      const score = fuzzy(filter, file);
      if (score >= 0) scored.push({ file, score });
    }
    scored.sort((a, b) => b.score - a.score || a.file.length - b.file.length);
    for (const { file } of scored.slice(0, MAX_MATCHES)) out.push({ path: file, name: baseName(file), dir: false, depth: 0, detail: dirName(file) });
  } else {
    const walk = (dir: string, depth: number): void => {
      if (edit && edit.mode !== "rename" && edit.parent === dir) out.push({ path: `${dir}/\n`, name: "", dir: edit.mode === "folder", depth, blank: true });
      for (const e of listings.get(dir) ?? []) {
        out.push({ path: e.path, name: e.name, dir: e.dir, depth, ignored: e.ignored, link: e.link });
        if (e.dir && expanded.has(e.path)) walk(e.path, depth + 1);
      }
    };
    walk("", 0);
  }
  rows = out;
  index = new Map(out.map((r, i) => [r.path, i]));
  if (cursor !== null && !index.has(cursor)) cursor = null;
  if (edit?.mode === "rename" && !index.has(edit.target!.path)) endEdit();
  watch();
  draw();
}

const draw = frame(() => {
  if (!built) return;
  // One of a few plain messages stands in for the tree when there is nothing to list.
  let note: (HTMLElement | string)[] | null = null;
  if (!state.project) note = [h("div", { class: "empty" }, "Open a project to see its files")];
  else if (failed) note = [h("div", { class: "empty" }, failed), h("button", { type: "button", class: "btn", onclick: () => void refresh() }, "Try again")];
  else if (!loadedOnce) note = [];
  else if (rows.length === 0 && filter) note = [h("div", { class: "empty" }, everything ? `Nothing matches "${filter}"` : "Looking…")];
  else if (rows.length === 0) note = [h("div", { class: "empty" }, "This folder is empty"), h("button", { type: "button", class: "btn", onclick: () => startEdit("file") }, "New file")];
  blank.hidden = !note;
  list.hidden = !!note;
  if (note) {
    blank.replaceChildren(...note);
    return;
  }
  inner.style.height = `${rows.length * ROW}px`;
  const top = list.scrollTop;
  const first = Math.max(0, Math.floor(top / ROW) - OVERSCAN);
  const last = Math.min(rows.length, Math.ceil((top + (list.clientHeight || 600)) / ROW) + OVERSCAN);
  slab.style.transform = `translateY(${first * ROW}px)`;
  const nodes: HTMLElement[] = [];
  for (let i = first; i < last; i++) nodes.push(rowEl(rows[i]!, i));
  slab.replaceChildren(...nodes);
  const at = cursor === null ? -1 : (index.get(cursor) ?? -1);
  if (at >= 0) list.setAttribute("aria-activedescendant", `frow-${at}`);
  else list.removeAttribute("aria-activedescendant");
  placeEdit();
});

function rowEl(row: Row, i: number): HTMLElement {
  if (row.blank) return h("div", { class: "frow blank", "data-i": i });
  const open = row.dir && expanded.has(row.path);
  const status = row.dir ? (gitDirs.has(row.path) ? "mod" : "") : (gitFiles.get(row.path) ?? "");
  const cls = ["frow"];
  if (row.dir) cls.push("dir");
  if (open) cls.push("open");
  if (row.path === active) cls.push("active");
  if (row.path === cursor) cls.push("cursor");
  if (row.ignored) cls.push("ignored");
  if (status) cls.push(`git-${status}`);
  return h(
    "div",
    {
      class: cls.join(" "),
      id: `frow-${i}`,
      role: "treeitem",
      "data-i": i,
      "aria-level": row.depth + 1,
      "aria-selected": String(row.path === cursor),
      "aria-expanded": row.dir ? String(open) : undefined,
      title: row.path,
      style: `padding-left:${6 + row.depth * 12}px`,
    },
    h("i", { class: "tw", html: row.dir ? icons.chevron : "" }),
    h("i", { class: "ic", html: row.dir ? icons.folder : icons.file }),
    h("span", { class: "name" }, row.name),
    row.detail ? h("span", { class: "detail" }, row.detail) : null,
    !row.dir && status ? h("span", { class: "mark", title: GIT_SAID[status] }, GIT_LETTER[status] ?? "") : null,
  );
}

function rowAt(e: Event): Row | undefined {
  const el = (e.target as HTMLElement).closest<HTMLElement>(".frow");
  return el ? rows[Number(el.dataset.i)] : undefined;
}

function scrollTo(path: string): void {
  const i = index.get(path);
  if (i === undefined) return;
  const top = i * ROW;
  const height = list.clientHeight;
  if (top < list.scrollTop) list.scrollTop = top;
  else if (top + ROW > list.scrollTop + height) list.scrollTop = top + ROW - height;
}

function setCursor(path: string | null, show = true): void {
  cursor = path;
  if (path !== null && show) scrollTo(path);
  draw();
}

// ---- opening and folding ----------------------------------------------------------------

const isCode = (pane: string): boolean => split(pane).kind === "file" || split(pane).kind === "diff";

/** Opens a file next to the code that is already showing, instead of as another tab. */
function openBeside(file: string): void {
  const pane = `file:${file}`;
  const home = tree.groups(dock.layout).find((g) => g.tabs.some(isCode));
  if (dock.has(pane) || !home) openFile(file);
  else dock.open(pane, { group: home.id, zone: "right", share: 0.5 });
}

function toggle(dir: string, open = !expanded.has(dir)): void {
  if (open === expanded.has(dir)) return;
  if (open) {
    expanded.add(dir);
    // Folders that were open inside it come back open, so their listings are fetched too.
    const need = visibleDirs().filter((d) => (d === dir || d.startsWith(`${dir}/`)) && !listings.has(d));
    if (need.length) void refresh(need);
  } else {
    expanded.delete(dir);
    for (const d of [...listings.keys()]) if (d === dir || d.startsWith(`${dir}/`)) listings.delete(d);
    if (cursor?.startsWith(`${dir}/`)) cursor = dir;
  }
  remember();
  rebuild();
}

function collapseAll(): void {
  expanded.clear();
  for (const d of [...listings.keys()]) if (d) listings.delete(d);
  remember();
  rebuild();
  list.scrollTop = 0;
}

function activate(row: Row, how: "open" | "beside" | "peek"): void {
  if (row.blank) return;
  if (row.dir) toggle(row.path);
  else if (how === "beside") openBeside(row.path);
  else openFile(row.path, undefined, { keepFocus: how === "peek" });
}

/** Opens every folder above a path and puts the cursor on it. */
async function expandTo(path: string, focus: boolean): Promise<void> {
  const mine = epoch;
  if (filter) setFilter("", false);
  const need: string[] = [];
  for (let up = dirName(path); up; up = dirName(up)) {
    if (!expanded.has(up)) {
      expanded.add(up);
      remember();
    }
    if (!listings.has(up)) need.push(up);
  }
  if (!listings.has("")) need.push("");
  if (need.length) await refresh(need);
  else rebuild();
  if (mine !== epoch) return;
  if (index.has(path)) {
    cursor = path;
    // Rows are laid out on the next frame; scrolling needs the list's height to be current.
    requestAnimationFrame(() => {
      scrollTo(path);
      draw();
    });
  }
  if (focus) list.focus({ preventScroll: true });
}

/** Shows the Files view with the given file or folder selected. */
export async function revealInTree(path: string): Promise<void> {
  if (!state.project) return;
  showRailView("files");
  await expandTo(path, true);
  if (!index.has(path)) toast(`${path} is not in the project any more`);
}

/** Follows the focused tab: its file is marked, and brought into view when the Files view is showing. */
function syncActive(reveal: boolean): void {
  const pane = tree.activePane(dock.layout);
  const next = pane && isCode(pane) ? split(pane).arg : null;
  if (next === active) return;
  active = next;
  if (next && reveal && built && root.isConnected && !filter && !edit && document.activeElement !== list) void expandTo(next, false);
  else draw();
}

// ---- filtering --------------------------------------------------------------------------

function setFilter(text: string, focusList: boolean): void {
  filter = text.trim();
  if (filterInput.value.trim() !== filter) filterInput.value = filter;
  clearBtn.hidden = !filter;
  if (edit) endEdit();
  cursor = null;
  list.scrollTop = 0;
  if (filter && state.project && (!everything || Date.now() - everything.at > 5000)) {
    const mine = epoch;
    void files.all().then(
      (all) => {
        if (mine !== epoch) return;
        everything = { at: Date.now(), list: all };
        if (filter) {
          rebuild();
          cursor = rows[0]?.path ?? null;
        }
      },
      (err: Error) => toast(`Could not list the project's files: ${err.message}`, { bad: true }),
    );
  }
  rebuild();
  if (filter) cursor = rows[0]?.path ?? null;
  if (focusList) list.focus({ preventScroll: true });
}

// ---- creating, renaming, deleting ---------------------------------------------------------

/** Why a typed name cannot be used, or "" when it can. */
function nameProblem(value: string): string {
  if (!edit) return "";
  const name = value.trim();
  if (!name) return "";
  if (name.includes("\\")) return "Use / between folders, not \\";
  const parts = name.split("/");
  if (edit.mode === "rename" && parts.length > 1) return "A name cannot contain /";
  if (parts.some((p) => !p.trim())) return "A name is missing between the slashes";
  if (parts.some((p) => p === "." || p === "..")) return `"${parts.find((p) => p === "." || p === "..")}" is not a name`;
  if (parts.some((p) => p !== p.trim())) return "A name cannot start or end with a space";
  if (parts.some((p) => p.length > 200)) return "That name is too long";
  if (edit.mode === "rename" && name === edit.target!.name) return "";
  const taken = (listings.get(edit.parent) ?? []).some((e) => e.name === parts[0] && (parts.length === 1 || !e.dir));
  if (taken) return parts.length === 1 ? `"${name}" already exists here` : `"${parts[0]}" is a file, not a folder`;
  return "";
}

function placeEdit(): void {
  if (!edit) {
    editBox.hidden = true;
    editError.hidden = true;
    return;
  }
  const key = edit.mode === "rename" ? edit.target!.path : `${edit.parent}/\n`;
  const i = index.get(key);
  if (i === undefined) return;
  const depth = rows[i]!.depth;
  editBox.style.top = `${i * ROW}px`;
  editBox.style.paddingLeft = `${6 + depth * 12 + 16}px`;
  editBox.hidden = false;
  editError.style.top = `${(i + 1) * ROW}px`;
  editError.style.left = `${6 + depth * 12 + 16 + 22}px`;
}

function startEdit(mode: Edit["mode"], row?: Row): void {
  if (!state.project) return;
  if (filter) setFilter("", false);
  endEdit();
  if (mode === "rename") {
    if (!row || row.blank) return;
    edit = { mode, parent: dirName(row.path), target: row };
    editInput.value = row.name;
  } else {
    // Inside the folder under the cursor, or beside the file under it.
    const at = row ?? (cursor !== null ? rows[index.get(cursor) ?? -1] : undefined);
    const parent = at ? (at.dir ? at.path : dirName(at.path)) : "";
    edit = { mode, parent };
    editInput.value = "";
    if (parent && !expanded.has(parent)) toggle(parent, true);
  }
  editInput.placeholder = mode === "file" ? "File name" : mode === "folder" ? "Folder name" : "";
  editInput.setAttribute("aria-label", mode === "rename" ? `New name for ${row!.name}` : mode === "file" ? "Name of the new file" : "Name of the new folder");
  editIcon.innerHTML = (mode === "rename" ? row!.dir : mode === "folder") ? icons.folder : icons.file;
  editError.hidden = true;
  rebuild();
  const key = mode === "rename" ? row!.path : `${edit.parent}/\n`;
  requestAnimationFrame(() => {
    scrollTo(key);
    placeEdit();
    editInput.focus({ preventScroll: true });
    // Renaming "card.test.tsx" usually means changing "card.test": leave the extension out of the selection.
    const dot = mode === "rename" && !row!.dir ? row!.name.lastIndexOf(".") : -1;
    editInput.setSelectionRange(0, dot > 0 ? dot : editInput.value.length);
  });
}

function endEdit(): void {
  if (!edit) return;
  const wasCreate = edit.mode !== "rename";
  edit = null;
  editBox.hidden = true;
  editError.hidden = true;
  if (wasCreate) rebuild();
  else draw();
}

function showEditError(text: string): void {
  editError.textContent = text;
  editError.hidden = !text;
  editBox.classList.toggle("bad", !!text);
}

let committing = false;
async function commitEdit(): Promise<void> {
  if (!edit || committing) return;
  const e = edit;
  const name = editInput.value.trim();
  if (!name || (e.mode === "rename" && name === e.target!.name)) {
    endEdit();
    list.focus({ preventScroll: true });
    return;
  }
  const problem = nameProblem(name);
  if (problem) {
    showEditError(problem);
    return;
  }
  committing = true;
  const path = e.parent ? `${e.parent}/${name}` : name;
  try {
    if (e.mode === "rename") await renameEntry(e.target!, path);
    else {
      await files.create(path, e.mode === "folder");
      // "a/b/c.ts" made folders on the way: show them open.
      for (let up = dirName(path); up && up !== e.parent; up = dirName(up)) expanded.add(up);
      if (e.mode === "folder") expanded.add(path);
      remember();
    }
    edit = null;
    editBox.hidden = true;
    editError.hidden = true;
    everything = null;
    await refresh();
    setCursor(path);
    if (e.mode === "file") openFile(path);
    else list.focus({ preventScroll: true });
  } catch (err) {
    showEditError((err as Error).message);
    editInput.focus();
  } finally {
    committing = false;
  }
}

const under = (path: string, parent: string): boolean => path === parent || path.startsWith(`${parent}/`);

/** The open file tabs that show `path` or something inside it. */
function tabsUnder(path: string): string[] {
  return tree.panes(dock.layout).filter((p) => isCode(p) && under(split(p).arg, path));
}

async function renameEntry(row: Row, to: string): Promise<void> {
  const tabs = tabsUnder(row.path);
  if (tabs.length) {
    // Unsaved text is written out first, so it travels with the file instead of being left behind under the old name.
    const { buffers } = await import("./editor/tabs");
    for (const pane of tabs) {
      const b = buffers.get(split(pane).arg);
      if (b?.dirty() && !(await b.save(true))) throw new Error("Save or discard the changes in the open tab first");
    }
  }
  await files.rename(row.path, to);
  for (const dir of [...expanded]) {
    if (!under(dir, row.path)) continue;
    expanded.delete(dir);
    expanded.add(to + dir.slice(row.path.length));
  }
  remember();
  // Open tabs follow the file to its new name.
  for (const pane of tabs) {
    const { kind, arg } = split(pane);
    const moved = to + arg.slice(row.path.length);
    // A comparison keeps the text it was comparing against.
    const base = diffBase.get(arg);
    if (kind === "diff" && base !== undefined) diffBase.set(moved, base);
    dock.update((l) => tree.replace(l, pane, `${kind}:${moved}`), { animate: false });
  }
}

async function deleteEntry(row: Row): Promise<void> {
  if (row.blank) return;
  const tabs = tabsUnder(row.path);
  const ok = await confirm(
    `Delete ${row.name}?`,
    row.dir ? `The folder "${row.path}" and everything in it will be deleted for good. This cannot be undone.` : `"${row.path}" will be deleted for good. This cannot be undone.`,
  );
  if (!ok) return;
  try {
    const open = tabs.length ? (await import("./editor/tabs")).buffers : null;
    await files.remove(row.path);
    if (open) {
      // Their text went away with the file: closing must neither ask about it nor write it back.
      for (const pane of tabs) open.get(split(pane).arg)?.discard();
      dock.update((l) => tree.closeWhere(l, (p) => tabs.includes(p)), { animate: false });
    }
    for (const dir of [...expanded]) if (under(dir, row.path)) expanded.delete(dir);
    remember();
    everything = null;
    const i = index.get(row.path) ?? -1;
    await refresh();
    setCursor(rows[Math.min(i, rows.length - 1)]?.path ?? null);
    list.focus({ preventScroll: true });
  } catch (err) {
    toast(`Could not delete ${row.name}: ${(err as Error).message}`, { bad: true });
  }
}

async function copy(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast("Path copied");
  } catch {
    toast("The clipboard is not available here", { bad: true });
  }
}

function absolute(path: string): string {
  const base = (state.project?.path ?? "").replace(/[\\/]+$/, "");
  const sep = state.platform === "win" ? "\\" : "/";
  return path ? `${base}${sep}${path.split("/").join(sep)}` : base;
}

function rowMenu(row: Row | undefined, at: { x: number; y: number }): void {
  if (!state.project) return;
  if (row?.blank) row = undefined;
  if (row) setCursor(row.path, false);
  const items: MenuItem[] = [];
  if (row && !row.dir) {
    items.push({ label: "Open", icon: icons.file, run: () => openFile(row.path) }, { label: "Open to the side", icon: icons.splitRight, hint: `${mod()}Click`, run: () => openBeside(row.path) }, { sep: true });
  }
  items.push({ label: "New file…", icon: icons.filePlus, run: () => startEdit("file", row) }, { label: "New folder…", icon: icons.folderPlus, run: () => startEdit("folder", row) }, { sep: true });
  items.push(
    { label: "Copy path", icon: icons.copy, run: () => void copy(absolute(row?.path ?? "")) },
    { label: "Copy relative path", icon: icons.copy, disabled: !row, run: () => void copy(row?.path ?? "") },
    { label: "Reveal in file manager", icon: icons.external, disabled: !state.desktop, run: () => void app.reveal(row?.path ?? "") },
  );
  if (row) {
    items.push({ sep: true }, { label: "Rename…", icon: icons.pencil, hint: "F2", run: () => startEdit("rename", row) }, { label: "Delete", icon: icons.trash, danger: true, hint: "Del", run: () => void deleteEntry(row) });
  } else {
    items.push({ sep: true }, { label: "Refresh", icon: icons.reload, run: () => void refresh() }, { label: "Collapse all folders", icon: icons.collapse, run: collapseAll });
  }
  menu(at, items);
}

// ---- source control tints -------------------------------------------------------------------

const GIT_LETTER: Record<string, string> = { mod: "M", new: "U", add: "A", gone: "D", bad: "!" };
const GIT_SAID: Record<string, string> = { mod: "Changed", new: "New, not committed yet", add: "Added", gone: "Deleted", bad: "Has a conflict" };

function gitKind(status: string): string {
  const s = status.trim().toLowerCase();
  if (!s || s.startsWith("ignored") || s === "!!") return "";
  if (s === "uu" || s === "aa" || s === "dd" || s.includes("conflict") || s.startsWith("unmerged")) return "bad";
  if (s.startsWith("?") || s.startsWith("untracked") || s === "u") return "new";
  if (s.startsWith("a") || s.startsWith("new")) return "add";
  if (s.startsWith("d") || s.startsWith("removed")) return "gone";
  return "mod";
}

/** Takes whatever the source-control service says changed. Anything not shaped as expected is ignored. */
function setGit(status: unknown): void {
  const entries = (status as { files?: unknown } | null)?.files;
  if (!Array.isArray(entries)) return;
  gitFiles.clear();
  gitDirs.clear();
  for (const f of entries as { path?: unknown; status?: unknown }[]) {
    if (!f || typeof f.path !== "string" || typeof f.status !== "string") continue;
    const kind = gitKind(f.status);
    if (!kind) continue;
    const path = f.path.replace(/\\/g, "/").replace(/\/$/, "");
    gitFiles.set(path, kind);
    for (let up = dirName(path); up; up = dirName(up)) gitDirs.add(up);
  }
  draw();
}

function askGit(): void {
  const mine = epoch;
  void service<{ status(): unknown }>("git")
    .status()
    .then(
      (s) => mine === epoch && setGit(s),
      () => undefined,
    );
}

// ---- keys ---------------------------------------------------------------------------------

function move(delta: number): void {
  if (!rows.length) return;
  const at = cursor === null ? -1 : (index.get(cursor) ?? -1);
  let next = Math.max(0, Math.min(rows.length - 1, at < 0 ? (delta > 0 ? 0 : rows.length - 1) : at + delta));
  if (rows[next]?.blank) next = Math.min(rows.length - 1, next + (delta > 0 ? 1 : -1));
  setCursor(rows[next]!.path);
}

function onKey(e: KeyboardEvent): void {
  if (e.target === editInput) return;
  const row = cursor !== null ? rows[index.get(cursor) ?? -1] : undefined;
  const page = Math.max(1, Math.floor(list.clientHeight / ROW) - 1);
  const command = e.metaKey || e.ctrlKey;
  // A space in the middle of typing a name is part of the name, not "open this".
  const typing = !!typed && Date.now() - typedAt < 700;
  let handled = true;
  if (e.key === "ArrowDown") move(1);
  else if (e.key === "ArrowUp") move(-1);
  else if (e.key === "PageDown") move(page);
  else if (e.key === "PageUp") move(-page);
  else if (e.key === "Home") move(-rows.length);
  else if (e.key === "End") move(rows.length);
  else if (e.key === "ArrowRight" && row?.dir) {
    if (!expanded.has(row.path)) toggle(row.path, true);
    else move(1);
  } else if (e.key === "ArrowLeft" && row) {
    if (row.dir && expanded.has(row.path)) toggle(row.path, false);
    else if (dirName(row.path)) setCursor(dirName(row.path));
  } else if (e.key === "Enter" && row) activate(row, command ? "beside" : "open");
  else if (e.key === " " && row && !typing) activate(row, "peek");
  else if (e.key === "F2" && row) startEdit("rename", row);
  else if ((e.key === "Delete" || (e.key === "Backspace" && command)) && row) void deleteEntry(row);
  else if (e.key === "Escape" && filter) setFilter("", true);
  else if ((e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) && row) {
    const i = index.get(row.path) ?? 0;
    const box = list.getBoundingClientRect();
    rowMenu(row, { x: box.left + 40, y: box.top + (i + 1) * ROW - list.scrollTop });
  } else if (e.key.length === 1 && !command && !e.altKey && (e.key !== " " || typing)) {
    // Typing jumps to the next entry whose name starts with what was typed.
    const now = Date.now();
    typed = typing ? typed + e.key : e.key;
    typedAt = now;
    const want = typed.toLowerCase();
    const from = (cursor !== null ? (index.get(cursor) ?? -1) : -1) + (typed.length === 1 ? 1 : 0);
    for (let n = 0; n < rows.length; n++) {
      const r = rows[(from + n + rows.length) % rows.length]!;
      if (!r.blank && r.name.toLowerCase().startsWith(want)) {
        setCursor(r.path);
        break;
      }
    }
  } else handled = false;
  if (handled) {
    e.preventDefault();
    e.stopPropagation();
  }
}

// ---- wiring -----------------------------------------------------------------------------------

function build(): { el: HTMLElement; shown(): void } {
  built = true;
  list.addEventListener("scroll", () => draw(), { passive: true });
  list.addEventListener("keydown", onKey);
  list.addEventListener("click", (e) => {
    const row = rowAt(e);
    if (!row) return;
    setCursor(row.path, false);
    activate(row, e.metaKey || e.ctrlKey ? "beside" : "open");
  });
  list.addEventListener("auxclick", (e) => {
    const row = rowAt(e);
    if (e.button !== 1 || !row || row.dir) return;
    e.preventDefault();
    openBeside(row.path);
  });
  // A middle click must not start the browser's scroll-anywhere mode.
  list.addEventListener("mousedown", (e) => e.button === 1 && e.preventDefault());
  list.addEventListener("contextmenu", (e) => {
    if (e.target === editInput) return;
    e.preventDefault();
    rowMenu(rowAt(e), { x: e.clientX, y: e.clientY });
  });
  blank.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    rowMenu(undefined, { x: e.clientX, y: e.clientY });
  });

  filterInput.addEventListener("input", () => setFilter(filterInput.value, false));
  filterInput.addEventListener("keydown", (e) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      move(e.key === "ArrowDown" ? 1 : -1);
    } else if (e.key === "Enter") {
      const row = cursor !== null ? rows[index.get(cursor) ?? -1] : rows[0];
      if (row) activate(row, e.metaKey || e.ctrlKey ? "beside" : "open");
    } else if (e.key === "Escape" && filterInput.value) {
      e.preventDefault();
      e.stopPropagation();
      setFilter("", false);
    }
  });

  editInput.addEventListener("input", () => showEditError(nameProblem(editInput.value)));
  editInput.addEventListener("keydown", (e) => {
    e.stopPropagation();
    if (e.key === "Enter") {
      e.preventDefault();
      void commitEdit();
    } else if (e.key === "Escape") {
      e.preventDefault();
      endEdit();
      list.focus({ preventScroll: true });
    }
  });
  editInput.addEventListener("blur", () => {
    // Clicking away keeps a good name and drops a bad one; either way the box does not linger.
    if (!edit || committing) return;
    if (editInput.value.trim() && !nameProblem(editInput.value)) void commitEdit();
    else endEdit();
  });

  dock.changed.on(() => syncActive(true));
  projectChanged.on(reset);
  on<{ file: string; created?: boolean }>("editor", "changed", ({ file, created }) => {
    const dir = dirName(file);
    const known = listings.get(dir);
    if (created) everything = null;
    if (created || (known && !known.some((e) => e.path === file))) void refresh([dir]);
  });
  on<{ file: string }>("editor", "removed", ({ file }) => {
    everything = null;
    void refresh([dirName(file)]);
  });
  on<FilesChanged>("files", "changed", ({ dirs }) => {
    if (!dirs.length) return;
    everything = null;
    void refresh(dirs);
    if (filter) setFilter(filter, false);
  });
  on("git", "status", setGit);
  connection.on((up) => {
    // Pushes are lost while the line is down, and the host may have been restarted: start over from what is on disk.
    if (up && loadedOnce) {
      void refresh();
      watch();
    }
  });
  // Files change behind the window's back (another editor, a terminal elsewhere): catch up when it is looked at again.
  window.addEventListener("focus", () => {
    if (root.isConnected && state.project && Date.now() - lastRefresh > 3000) void refresh();
  });
  new ResizeObserver(() => draw()).observe(list);

  reset();
  return {
    el: root,
    shown() {
      syncActive(true);
      draw();
    },
  };
}

/** Adds the Files view to the sidebar. The tree itself is built the first time it is shown. */
export function registerFilesView(): void {
  registerRailView({ id: "files", title: "Files", icon: icons.files, create: build });
  const activeFile = (): string | null => {
    const pane = tree.activePane(dock.layout);
    return pane && split(pane).kind === "file" ? split(pane).arg : null;
  };
  register(
    { id: "files.show", title: "Show the files", group: "View", keys: ["mod+shift+e"], when: () => !!state.project, run: () => { showRailView("files"); requestAnimationFrame(() => list.focus({ preventScroll: true })); } },
    { id: "files.reveal", title: "Show this file in the files list", group: "Files", when: () => !!activeFile(), run: () => void revealInTree(activeFile()!) },
    {
      id: "file.save",
      title: "Save",
      group: "Files",
      keys: ["mod+s"],
      when: () => !!activeFile(),
      run: async () => {
        const { buffers } = await import("./editor/tabs");
        await buffers.get(activeFile() ?? "")?.save(true);
      },
    },
    { id: "files.new", title: "New file", group: "Files", when: () => !!state.project, run: () => { showRailView("files"); startEdit("file"); } },
  );
}
