/**
 * A project file in an editor. Saves go through the host; edits the agent makes
 * arrive as pushes and are folded into the buffer (or held back behind a small
 * bar when the buffer has unsaved text of its own).
 */
import { openSearchPanel } from "@codemirror/search";
import { Annotation, Compartment, EditorSelection, EditorState, Prec, Text, Transaction, type Extension } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import type { FileContent, FilesApi, FilesChanged } from "../../host/services/files";
import { baseName, dirName, focusAsked, h, iconBtn } from "../dom";
import { flash, isDark, languageNow, loadLanguage, setup } from "../editor/setup";
import { absolutePath, buffers, copyText, openChanges, positionKey, positions, rememberPlace, type OpenBuffer, type Place } from "../editor/tabs";
import { revealInTree } from "../files";
import { icons } from "../icons";
import { ask, menu, toast } from "../menu";
import type { PaneHandle, PaneView } from "../panes";
import { app, connection, on, service } from "../rpc";
import { changed, mod, save, saved, state } from "../store";
import { fileReveal, pendingReveal } from "../workspace";

const files = service<FilesApi>("files");
const AUTOSAVE_MS = 600;
/** Above this the extras that walk the text (bracket matching, indent guides, colouring) are left out. */
const LEAN_SIZE = 3_000_000;
const LONG_LINE = 20_000;

/** Minified bundles and data dumps: one enormous line is what makes an editor crawl. */
function hasLongLine(text: string): boolean {
  for (let at = 0; at < text.length; ) {
    const end = text.indexOf("\n", at);
    if ((end < 0 ? text.length : end) - at > LONG_LINE) return true;
    if (end < 0) break;
    at = end + 1;
  }
  return false;
}

/** Marks a change that came from disk, so it is not mistaken for typing. */
const fromDisk = Annotation.define<boolean>();

/** Word wrap is one choice for every code tab; open tabs follow it at once. */
const wrapListeners = new Set<() => void>();
const wrapOn = (): boolean => saved("code.wrap", false);
function toggleWrap(): void {
  save("code.wrap", !wrapOn());
  for (const fn of wrapListeners) fn();
}

const textOf = (doc: Text, eol: string): string => doc.sliceString(0, undefined, eol);
const toDoc = (text: string): Text => Text.of(text.split(/\r\n?|\n/));
const megabytes = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`;

export function create(file: string, pane: PaneHandle): PaneView {
  /** The project this tab belongs to. A save must never land in whichever project happens to be open later. */
  const root = state.project?.path ?? "";
  const name = baseName(file);
  const offs: (() => void)[] = [];

  let view: EditorView | null = null;
  let disposed = false;
  let discarded = false;
  let wantFocus: (() => boolean) | false = false;
  let loadSeq = 0;

  /** What is on disk, as far as this tab knows. */
  let savedDoc: Text = Text.empty;
  let mtime = 0;
  let eol = "\n";
  let dirty = false;
  /** Disk text that arrived while the buffer had unsaved text. */
  let conflict: { text: string; mtime: number } | null = null;
  let gone = false;
  let saving: Promise<boolean> | null = null;
  /** A save was refused because the file's timestamp had moved; try again once the disk has been looked at. */
  let resave: boolean | null = null;
  let saveProblem = "";
  let autosave: number | undefined;
  let lastTyped = 0;
  let syncing = false;
  let syncAgain: { line?: number; lines?: number } | null | undefined;
  let pendingLine = pendingReveal.get(file);
  let pendingFlash: [number, number] | null = null;
  let snapshot: ReturnType<EditorView["scrollSnapshot"]> | null = null;
  /** Where the file was being read the last time it was on screen. A hidden editor has no scroll position to ask for. */
  let lastPlace: Place | null = null;
  let placeTimer: ReturnType<typeof setTimeout> | undefined;
  /** The place now, if the editor is on screen; otherwise the last one seen. */
  const place = (): Place | null => {
    if (view && view.scrollDOM.clientHeight > 0) {
      const sel = view.state.selection.main;
      const at = view.scrollDOM.scrollTop;
      const line = view.lineBlockAtHeight(at);
      lastPlace = { anchor: sel.anchor, head: sel.head, top: line.from, offset: Math.max(0, Math.round(at - line.top)) };
    }
    return lastPlace;
  };
  const notePlace = (): void => {
    const p = place();
    if (p) rememberPlace(file, p);
  };
  /** Scrolling and moving the cursor are remembered shortly after they stop, so a window closed in a hurry still knows. */
  const notePlaceSoon = (): void => {
    clearTimeout(placeTimer);
    placeTimer = setTimeout(notePlace, 250);
  };
  pendingReveal.delete(file);

  const language = new Compartment();
  const wrapping = new Compartment();
  const darkness = new Compartment();

  // ---- the frame --------------------------------------------------------------------

  const crumbs = h("nav", { class: "crumbs", "aria-label": "Path" });
  const parts = file.split("/");
  parts.forEach((part, i) => {
    const path = parts.slice(0, i + 1).join("/");
    if (i) crumbs.append(h("i", { class: "crumb-sep", html: icons.forward }));
    crumbs.append(
      h("button", { type: "button", class: `crumb${i === parts.length - 1 ? " last" : ""}`, title: `Show ${path} in the files list`, onclick: () => void revealInTree(path) }, part),
    );
  });
  const note = h("button", { type: "button", class: "code-state", hidden: true, onclick: () => void saveNow(false) });
  const where = h("button", { type: "button", class: "code-pos", title: `Go to line  ${mod()}G`, hidden: true, onclick: () => void gotoLine() });
  const moreBtn = iconBtn(icons.more, "More", () => showMenu());
  const head = h("div", { class: "code-head" }, crumbs, note, where, iconBtn(icons.copy, "Copy path", () => copyText(absolutePath(file), "Path copied")), moreBtn);
  const bar = h("div", { class: "code-bar", role: "alert", hidden: true });
  const body = h("div", { class: "code-body" });
  const el = h("div", { class: "code" }, head, body, bar);

  function showMenu(): void {
    menu(
      moreBtn,
      [
        { label: "Find…", hint: `${mod()}F`, disabled: !view, run: () => view && openSearchPanel(view) },
        { label: "Go to line…", hint: `${mod()}G`, disabled: !view, run: () => void gotoLine() },
        { label: "Wrap long lines", checked: wrapOn(), hint: "Alt+Z", run: toggleWrap },
        { sep: true },
        { label: "Save", hint: `${mod()}S`, disabled: !view || !dirty, run: () => void saveNow(true) },
        { label: "Show changes", run: () => void openChanges(file) },
        { sep: true },
        { label: "Show in the files list", run: () => void revealInTree(file) },
        { label: "Copy relative path", run: () => copyText(file, "Path copied") },
        { label: "Reveal in file manager", disabled: !state.desktop, run: () => void app.reveal(file) },
      ],
      { align: "right" },
    );
  }

  /** A calm message in place of the editor: the file is missing, too large, or not text. */
  function showNote(title: string, detail: string, actions: { label: string; run: () => void }[] = []): void {
    view?.destroy();
    view = null;
    where.hidden = true;
    body.replaceChildren(
      h(
        "div",
        { class: "code-note" },
        h("div", { class: "big" }, title),
        h("div", { class: "small" }, detail),
        h("code", { class: "path" }, file),
        actions.length ? h("div", { class: "row-actions" }, ...actions.map((a) => h("button", { type: "button", class: "btn", onclick: a.run }, a.label))) : null,
      ),
    );
    setDirty(false);
  }

  function showBar(text: string, actions: { label: string; title: string; primary?: boolean; run: () => void }[]): void {
    bar.replaceChildren(
      h("i", { html: icons.warn }),
      h("span", {}, text),
      ...actions.map((a) => h("button", { type: "button", class: `btn${a.primary ? " primary" : ""}`, title: a.title, onclick: a.run }, a.label)),
    );
    bar.hidden = false;
  }

  function hideBar(): void {
    bar.hidden = true;
    bar.replaceChildren();
  }

  // ---- state shown around the editor ---------------------------------------------------

  function setDirty(next: boolean): void {
    if (next === dirty) return;
    dirty = next;
    pane.setBadge(dirty ? "dirty" : null);
  }

  function refreshDirty(): void {
    setDirty(!!view && !view.state.doc.eq(savedDoc));
  }

  function showProblem(text: string): void {
    saveProblem = text;
    note.hidden = !text;
    note.textContent = text ? "Not saved" : "";
    note.title = text ? `${text}. Click to try again.` : "";
  }

  function showWhere(): void {
    if (!view) return;
    const sel = view.state.selection;
    const head = sel.main.head;
    const line = view.state.doc.lineAt(head);
    const picked = sel.ranges.reduce((n, r) => n + (r.to - r.from), 0);
    where.textContent = `Ln ${line.number}, Col ${head - line.from + 1}${sel.ranges.length > 1 ? `  ·  ${sel.ranges.length} cursors` : picked ? `  ·  ${picked} selected` : ""}`;
    where.hidden = false;
  }

  function setGone(next: boolean): void {
    if (gone === next) return;
    gone = next;
    pane.setTitle(gone ? `${name} (deleted)` : name);
    el.classList.toggle("gone", gone);
    if (!gone) {
      if (!conflict) hideBar();
      return;
    }
    showBar("This file was deleted.", [
      { label: "Restore it", title: "Write this text back to disk", primary: true, run: () => void saveNow(true) },
      { label: "Close tab", title: "Close this tab and drop the text", run: () => { discarded = true; pane.close(); } },
    ]);
  }

  // ---- loading -------------------------------------------------------------------------

  async function load(): Promise<void> {
    const seq = ++loadSeq;
    const spin = window.setTimeout(() => {
      if (seq === loadSeq && !view && !body.firstChild) body.append(h("div", { class: "pane-loading" }, h("div", { class: "spin" })));
    }, 200);
    let content: FileContent;
    try {
      // The language is fetched alongside the text; a slow fetch must not hold the text back for long.
      const lang = languageNow(file) === undefined ? Promise.race([loadLanguage(file), new Promise((r) => setTimeout(r, 350))]) : null;
      [content] = await Promise.all([files.read(file), lang]);
    } catch (err) {
      clearTimeout(spin);
      if (disposed || seq !== loadSeq) return;
      const there = await files.stat(file).catch(() => undefined);
      if (disposed || seq !== loadSeq) return;
      if (there === null) showNote("This file is not here", "It may have been moved, renamed or deleted.");
      else showNote("This file could not be opened", (err as Error).message, [{ label: "Try again", run: () => void load() }]);
      return;
    }
    clearTimeout(spin);
    if (disposed || seq !== loadSeq) return;
    const outside = state.desktop ? [{ label: "Reveal in file manager", run: () => void app.reveal(file) }] : [];
    if (content.tooLarge) showNote("This file is too large to open here", `It is ${megabytes(content.size)}. Open it in another program to look inside.`, outside);
    else if (content.binary) showNote("This file is not text", "CodeCork shows and edits text files.", outside);
    else mount(content);
  }

  function mount(content: FileContent): void {
    view?.destroy();
    eol = content.text.includes("\r\n") ? "\r\n" : "\n";
    mtime = content.mtime;
    conflict = null;
    hideBar();
    setGone(false);
    const lean = content.text.length > LEAN_SIZE || hasLongLine(content.text);
    const lang = lean ? null : languageNow(file);
    const extensions: Extension[] = [
      setup({ sample: content.text, lean }),
      language.of(lang ?? []),
      wrapping.of(wrapOn() ? EditorView.lineWrapping : []),
      darkness.of(EditorView.darkTheme.of(isDark())),
      // Ahead of the stock keys, where Mod-G would mean "find next" and open the find bar instead.
      Prec.high(
        keymap.of([
          { key: "Mod-s", scope: "editor search-panel", run: () => (void saveNow(true), true) },
          { key: "Mod-g", run: () => (void gotoLine(), true) },
          { key: "Alt-z", run: () => (toggleWrap(), true) },
        ]),
      ),
      EditorView.contentAttributes.of({ "aria-label": `${name}, editor` }),
      EditorView.updateListener.of((u) => {
        if (u.docChanged) {
          refreshDirty();
          if (u.transactions.some((tr) => tr.docChanged && !tr.annotation(fromDisk))) {
            lastTyped = Date.now();
            scheduleAutosave();
          }
        }
        if (u.docChanged || u.selectionSet) showWhere();
        if (u.selectionSet) notePlaceSoon();
      }),
      EditorView.domEventHandlers({ scroll: () => void notePlaceSoon() }),
    ];
    const state0 = EditorState.create({ doc: content.text, extensions });
    savedDoc = state0.doc;
    body.replaceChildren();
    view = new EditorView({ state: state0, parent: body });
    setDirty(false);
    showProblem("");

    const known = positions.get(positionKey(file));
    if (pendingLine) {
      reveal(pendingLine, pendingFlash ?? undefined);
      pendingLine = undefined;
      pendingFlash = null;
    } else if (known && known.head <= state0.doc.length && known.anchor <= state0.doc.length) {
      view.dispatch({ selection: { anchor: known.anchor, head: known.head }, effects: EditorView.scrollIntoView(Math.min(known.top, state0.doc.length), { y: "start", yMargin: 0 }) });
      // The line is brought to the top edge when the editor next lays itself out; after that, put back the part of
      // it that was scrolled out of sight, so the page sits exactly where it was left.
      const offset = Math.min(Math.max(0, known.offset ?? 0), 400);
      const v = view;
      const pos = Math.min(known.top, state0.doc.length);
      if (offset) {
        requestAnimationFrame(() => {
          if (view === v && v.scrollDOM.clientHeight > 0) v.scrollDOM.scrollTop = v.lineBlockAt(pos).top + offset;
        });
      }
    }
    showWhere();
    if (wantFocus && wantFocus()) view.focus();
    wantFocus = false;
    // The colours arrive a moment after the text the very first time a kind of file is opened.
    if (lang === undefined && !lean) {
      const v = view;
      void loadLanguage(file).then((ext) => {
        if (ext && view === v) v.dispatch({ effects: language.reconfigure(ext) });
      });
    }
  }

  // ---- moving around -------------------------------------------------------------------

  function reveal(line: number, range?: [number, number]): void {
    if (!view) {
      pendingLine = line;
      pendingFlash = range ?? null;
      return;
    }
    const doc = view.state.doc;
    const at = doc.line(Math.max(1, Math.min(doc.lines, Math.round(line) || 1)));
    // Someone typing here keeps their cursor; the lines still light up.
    const busy = view.hasFocus && Date.now() - lastTyped < 3000;
    snapshot = null;
    if (!busy) view.dispatch({ selection: range ? undefined : EditorSelection.cursor(at.from), effects: EditorView.scrollIntoView(at.from, { y: "center" }) });
    if (range) {
      if (pane.visible()) flash(view, range[0], range[1]);
      else pendingFlash = range;
    }
  }

  async function gotoLine(): Promise<void> {
    if (!view) return;
    const v = view;
    const total = v.state.doc.lines;
    const answer = await ask({
      title: "Go to line",
      placeholder: `1 – ${total}, or line:column`,
      ok: "Go",
      check: (value) => (/^\d+(:\d+)?$/.test(value) ? null : "Type a line number, like 42 or 42:8"),
    });
    if (!answer) return;
    // The dialog closes on the key going down; taking focus back in the same breath would hand the editor that Enter as a new line.
    await new Promise((resolve) => setTimeout(resolve));
    if (view !== v) return;
    const [l, c] = answer.split(":").map(Number);
    const line = v.state.doc.line(Math.max(1, Math.min(v.state.doc.lines, l ?? 1)));
    const pos = Math.min(line.to, line.from + Math.max(0, (c ?? 1) - 1));
    v.dispatch({ selection: EditorSelection.cursor(pos), effects: EditorView.scrollIntoView(pos, { y: "center" }) });
    v.focus();
  }

  // ---- saving --------------------------------------------------------------------------

  function scheduleAutosave(): void {
    clearTimeout(autosave);
    if (!state.settings.autosave || conflict || gone) return;
    autosave = window.setTimeout(() => void saveNow(false), AUTOSAVE_MS);
  }

  /** Writes the buffer out. `force` is the user asking (Save, Restore): it may write over what is on disk. */
  function saveNow(force: boolean): Promise<boolean> {
    clearTimeout(autosave);
    if (!view) return Promise.resolve(true);
    // One write at a time; whatever was typed meanwhile goes out right after.
    if (saving) return saving.then(() => (disposed ? !dirty : saveNow(force)));
    if (!dirty && !(force && gone)) return Promise.resolve(true);
    if (!force && (conflict || gone)) return Promise.resolve(false);
    const doc = view.state.doc;
    const run = (async (): Promise<boolean> => {
      try {
        // After "Keep mine" or "Restore it" the user has chosen this text over the disk's.
        const sure = force && (gone || !!conflict);
        const r = await files.write(file, textOf(doc, eol), sure ? { root } : { root, mtime });
        if (r.conflict) {
          if (r.mtime === 0) setGone(true);
          else {
            resave = force;
            void sync();
          }
          return false;
        }
        mtime = r.mtime;
        savedDoc = doc;
        if (conflict) {
          conflict = null;
          hideBar();
        }
        setGone(false);
        showProblem("");
        if (!disposed) refreshDirty();
        return true;
      } catch (err) {
        const why = (err as Error).message;
        // An autosave that keeps failing says so once, not every time a key is pressed.
        if (force || why !== saveProblem) toast(`Could not save ${name}: ${why}`, { bad: true });
        showProblem(why);
        return false;
      }
    })();
    saving = run;
    void run.finally(() => {
      saving = null;
    });
    return run;
  }

  // ---- what happens on disk ------------------------------------------------------------

  /** Swaps in new text as one small change, so the cursor, the scroll position and folds stay where they are. */
  function replaceText(next: string, undoable: boolean): { from: number; to: number } | null {
    if (!view) return null;
    const doc = view.state.doc;
    const cur = doc.toString();
    const target = next.replace(/\r\n?/g, "\n");
    if (cur === target) return null;
    let start = 0;
    const max = Math.min(cur.length, target.length);
    while (start < max && cur.charCodeAt(start) === target.charCodeAt(start)) start++;
    let endCur = cur.length;
    let endNext = target.length;
    while (endCur > start && endNext > start && cur.charCodeAt(endCur - 1) === target.charCodeAt(endNext - 1)) {
      endCur--;
      endNext--;
    }
    view.dispatch({
      changes: { from: start, to: endCur, insert: target.slice(start, endNext) },
      annotations: [fromDisk.of(true), Transaction.addToHistory.of(undoable)],
    });
    const after = view.state.doc;
    return { from: after.lineAt(start).number, to: after.lineAt(Math.min(after.length, endNext)).number };
  }

  function showConflict(): void {
    showBar("This file changed on disk.", [
      { label: "Keep mine", title: "Keep what is in this tab; saving will replace the file on disk", run: keepMine },
      { label: "Load theirs", title: "Replace what is in this tab with the file on disk", primary: true, run: loadTheirs },
    ]);
  }

  function keepMine(): void {
    if (!conflict) return;
    // From here on the disk's text is the baseline this tab differs from.
    savedDoc = toDoc(conflict.text);
    mtime = conflict.mtime;
    conflict = null;
    hideBar();
    refreshDirty();
    scheduleAutosave();
    view?.focus();
  }

  function loadTheirs(): void {
    if (!conflict || !view) return;
    const theirs = conflict;
    conflict = null;
    hideBar();
    // Undo brings the discarded text back, in case that was a mistake.
    replaceText(theirs.text, true);
    if (theirs.text.includes("\r\n")) eol = "\r\n";
    savedDoc = view.state.doc;
    mtime = theirs.mtime;
    refreshDirty();
    view.focus();
  }

  /** Reads the file again and folds it in: quietly when this tab has nothing unsaved, behind a bar when it does. */
  async function sync(hint?: { line?: number; lines?: number }): Promise<void> {
    if (disposed) return;
    if (syncing) {
      syncAgain = hint ?? syncAgain ?? null;
      return;
    }
    syncing = true;
    try {
      if (saving) await saving.catch(() => false);
      let content: FileContent;
      try {
        content = await files.read(file);
      } catch {
        const there = await files.stat(file).catch(() => undefined);
        if (disposed) return;
        if (there === null) {
          if (view) setGone(true);
          else showNote("This file is not here", "It may have been moved, renamed or deleted.");
        }
        return;
      }
      if (disposed) return;
      if (!view) {
        // The tab was showing a note (missing, not text); the file may be openable now.
        if (!content.binary) mount(content);
        return;
      }
      if (content.binary) return;
      setGone(false);
      const disk = content.text.replace(/\r\n?/g, "\n");
      if (disk === savedDoc.toString()) {
        // Nothing new for this tab; only the timestamp moved (its own save, or a touch).
        mtime = content.mtime;
        if (conflict) {
          conflict = null;
          hideBar();
        }
        return;
      }
      if (dirty && disk !== view.state.doc.toString()) {
        conflict = { text: content.text, mtime: content.mtime };
        clearTimeout(autosave);
        showConflict();
        return;
      }
      const span = replaceText(content.text, false);
      savedDoc = view.state.doc;
      mtime = content.mtime;
      conflict = null;
      hideBar();
      refreshDirty();
      if (span) {
        const from = hint?.line ?? span.from;
        const to = hint?.line ? hint.line + Math.max(1, hint.lines ?? 1) - 1 : span.to;
        if (pane.visible()) flash(view, from, to);
        else pendingFlash = [from, to];
      }
    } finally {
      syncing = false;
      // Only the timestamp had moved: the save that was turned away can go ahead now.
      const retry = resave;
      resave = null;
      if (retry !== null && dirty && !conflict && !gone && !disposed) void saveNow(retry);
      if (syncAgain !== undefined) {
        const again = syncAgain;
        syncAgain = undefined;
        void sync(again ?? undefined);
      }
    }
  }

  /** Something in this file's folder changed: look at the timestamp before reading the whole file again. */
  async function check(): Promise<void> {
    if (disposed || syncing) return;
    if (saving) await saving.catch(() => false);
    const there = await files.stat(file).catch(() => undefined);
    if (disposed || there === undefined) return;
    if (there === null) {
      if (view && !gone) setGone(true);
      return;
    }
    if (!view || gone || there.mtime !== mtime) void sync();
  }

  offs.push(
    on<{ file: string; line?: number; lines?: number }>("editor", "changed", (d) => {
      if (d.file === file) void sync({ line: d.line, lines: d.lines });
    }),
    on<{ file: string }>("editor", "removed", (d) => {
      if (d.file !== file) return;
      // The window closes tabs of removed files. One with unsaved text stays, and says what happened.
      if (dirty) {
        buffer.keepOnce = true;
        setGone(true);
      }
    }),
    on<FilesChanged>("files", "changed", (d) => {
      if (d.files.includes(file) || (d.files.length === 0 && d.dirs.includes(dirName(file)))) void check();
    }),
    fileReveal.on((r) => {
      if (r.file !== file) return;
      pendingReveal.delete(file);
      reveal(r.line, r.flash);
    }),
    connection.on((up) => {
      // Pushes sent while the line was down are gone: look for ourselves.
      if (up) void check();
    }),
    changed.on((prev) => {
      if (!view) return;
      if (prev.settings.fontSize !== state.settings.fontSize) view.requestMeasure();
      if (prev.settings.theme !== state.settings.theme) queueMicrotask(() => view?.dispatch({ effects: darkness.reconfigure(EditorView.darkTheme.of(isDark())) }));
      if (!prev.settings.autosave && state.settings.autosave && dirty) scheduleAutosave();
    }),
  );
  const onWrap = (): void => view?.dispatch({ effects: wrapping.reconfigure(wrapOn() ? EditorView.lineWrapping : []) });
  wrapListeners.add(onWrap);
  offs.push(() => wrapListeners.delete(onWrap));

  // ---- the tab -------------------------------------------------------------------------

  const buffer: OpenBuffer = {
    dirty: () => dirty,
    save: (force) => saveNow(!!force),
    discard: () => {
      discarded = true;
    },
    blocked: () => !!conflict || gone,
    keepOnce: false,
  };
  buffers.set(file, buffer);

  void load();

  return {
    el,
    focus() {
      if (view) view.focus();
      else wantFocus = focusAsked();
    },
    shown() {
      if (!view) return;
      view.requestMeasure();
      if (snapshot) {
        view.dispatch({ effects: snapshot });
        snapshot = null;
      }
      if (pendingFlash) {
        flash(view, pendingFlash[0], pendingFlash[1]);
        pendingFlash = null;
      }
    },
    hidden() {
      wantFocus = false;
      // Called while the editor is still on screen: once it is hidden there is no scroll position left to read.
      if (view && view.scrollDOM.clientHeight > 0) {
        notePlace();
        snapshot = view.scrollSnapshot();
      }
    },
    dispose() {
      disposed = true;
      clearTimeout(autosave);
      for (const off of offs) off();
      if (buffers.get(file) === buffer) buffers.delete(file);
      if (view) {
        clearTimeout(placeTimer);
        notePlace();
        // A tab closed without being asked (the project was switched, a layout was applied) must not take typed text with it.
        if (dirty && !discarded && !conflict && !gone) {
          const text = textOf(view.state.doc, eol);
          void files.write(file, text, { root, mtime }).then(
            (r) => r.conflict && toast(`${name} changed on disk, so what you typed was not saved`, { bad: true }),
            (err: Error) => toast(`Could not save ${name}: ${err.message}`, { bad: true }),
          );
        }
        view.destroy();
        view = null;
      }
    },
  };
}
