/**
 * What changed in a file: the text it had before against what is on disk now,
 * kept current while the agent keeps working. Each change can be put back the
 * way it was; nothing else here can be typed into.
 */
import { getChunks, getOriginalDoc, goToNextChunk, goToPreviousChunk, MergeView, unifiedMergeView } from "@codemirror/merge";
import { Annotation, Compartment, EditorState, type Extension, type Text } from "@codemirror/state";
import { EditorView, type ViewUpdate } from "@codemirror/view";
import type { FilesApi, FilesChanged } from "../../host/services/files";
import { baseName, dirName, focusAsked, h, iconBtn } from "../dom";
import { isDark, languageNow, loadLanguage, setup } from "../editor/setup";
import { icons } from "../icons";
import { toast } from "../menu";
import type { PaneHandle, PaneView } from "../panes";
import { connection, on, service } from "../rpc";
import { changed, save, saved, state } from "../store";
import { diffBase, openFile } from "../workspace";

const files = service<FilesApi>("files");
const git = service<{ original(file: string): string | null }>("git");
const fromDisk = Annotation.define<boolean>();
const mix = (color: string, pct: number): string => `color-mix(in srgb, var(${color}) ${pct}%, transparent)`;

/** Also the look of a pull request's file comparison (panes/prdiff.ts). */
export const diffTheme = EditorView.theme({
  "&.cm-merge-b .cm-changedLine, .cm-inlineChangedLine": { backgroundColor: mix("--green", 11) },
  "&.cm-merge-a .cm-changedLine, .cm-deletedChunk": { backgroundColor: mix("--red", 10) },
  "&.cm-merge-b .cm-changedText": { background: mix("--green", 26), borderRadius: "2px" },
  "&.cm-merge-a .cm-changedText, .cm-deletedChunk .cm-deletedText": { background: mix("--red", 26), borderRadius: "2px" },
  "&.cm-merge-b .cm-deletedText": { background: mix("--red", 26) },
  ".cm-deletedChunk": { padding: "0 16px 0 6px", position: "relative", fontFamily: "var(--mono)" },
  ".cm-deletedChunk .cm-deletedLine": { color: "var(--text-2)" },
  ".cm-deletedChunk .cm-chunkButtons": { position: "absolute", insetInlineEnd: "10px", top: "0", zIndex: "1", display: "flex", opacity: "0", transition: "opacity .12s" },
  ".cm-deletedChunk:hover .cm-chunkButtons, .cm-chunkButtons:focus-within": { opacity: "1" },
  ".cm-deletedChunk button.revert, .cm-merge-revert button": {
    display: "inline-flex",
    alignItems: "center",
    gap: "4px",
    height: "20px",
    padding: "0 7px 0 5px",
    margin: "0",
    borderRadius: "5px",
    backgroundColor: "var(--pop)",
    border: "1px solid var(--border-2)",
    color: "var(--text-2)",
    font: "11.5px var(--font)",
    cursor: "pointer",
  },
  ".cm-deletedChunk button.revert:hover, .cm-merge-revert button:hover": { color: "var(--text)", backgroundColor: "var(--surface-3)" },
  ".cm-deletedChunk button.revert svg, .cm-merge-revert button svg": { width: "12px", height: "12px" },
  ".cm-changeGutter": { width: "3px", paddingLeft: "0" },
  ".cm-changedLineGutter": { backgroundColor: "var(--green)" },
  ".cm-deletedLineGutter": { backgroundColor: "var(--red)" },
  "&.cm-merge-a .cm-changedLineGutter": { backgroundColor: "var(--red)" },
  ".cm-collapsedLines": {
    padding: "3px 16px",
    margin: "2px 0",
    cursor: "pointer",
    color: "var(--text-3)",
    background: "var(--surface)",
    fontFamily: "var(--font)",
    fontSize: "11.5px",
    textAlign: "center",
  },
  ".cm-collapsedLines:hover": { color: "var(--text)", background: "var(--surface-2)" },
  ".cm-collapsedLines:before, .cm-collapsedLines:after": { content: '""', margin: "0" },
  ".cm-content": { paddingBottom: "40px" },
});

const lineCount = (doc: Text, from: number, to: number): number => (from === to ? 0 : doc.lineAt(Math.min(doc.length, to - 1)).number - doc.lineAt(from).number + 1);

export function create(file: string, pane: PaneHandle): PaneView {
  const root = state.project?.path ?? "";
  const name = baseName(file);
  const offs: (() => void)[] = [];

  let disposed = false;
  let sideBySide = saved("diff.sideBySide", false);
  /** The text being compared against, or null when there is none. */
  let before: string | null = null;
  let after = "";
  let mtime = 0;
  /** Why there is nothing to compare, when there is not. */
  let problem = "";
  let ready = false;
  let unified: EditorView | null = null;
  let merge: MergeView | null = null;
  let loading = false;
  let loadAgain = false;
  let wantFocus: (() => boolean) | false = false;

  const darkness = new Compartment();
  const language = new Compartment();

  // ---- the frame --------------------------------------------------------------------

  const added = h("span", { class: "add" });
  const removed = h("span", { class: "del" });
  const counts = h("span", { class: "diff-counts", "aria-live": "polite" }, added, removed);
  const prevBtn = iconBtn(icons.chevron, "Previous change", () => step(-1), "flip");
  const nextBtn = iconBtn(icons.chevron, "Next change", () => step(1));
  const sideBtn = iconBtn(icons.splitRight, "Side by side", () => setSide(!sideBySide));
  const head = h(
    "div",
    { class: "code-head diff-head" },
    h("span", { class: "diff-name" }, name),
    h("span", { class: "diff-dir" }, dirName(file)),
    counts,
    h("span", { class: "grow" }),
    prevBtn,
    nextBtn,
    sideBtn,
    h("button", { type: "button", class: "btn slim", title: "Open this file in the editor", onclick: () => openFile(file) }, "Open file"),
  );
  const body = h("div", { class: "code-body diff-body" });
  const el = h("div", { class: "code diff" }, head, body);

  function showNote(title: string, detail: string): void {
    destroyViews();
    body.replaceChildren(h("div", { class: "code-note" }, h("div", { class: "big" }, title), h("div", { class: "small" }, detail), h("code", { class: "path" }, file)));
    counts.hidden = true;
    prevBtn.hidden = nextBtn.hidden = sideBtn.hidden = true;
  }

  function destroyViews(): void {
    unified?.destroy();
    merge?.destroy();
    unified = null;
    merge = null;
  }

  /** The editor that shows the file as it is now, in either arrangement. */
  const current = (): EditorView | null => unified ?? merge?.b ?? null;

  function showCounts(view: EditorView): void {
    const info = getChunks(view.state);
    if (!info) return;
    const a = merge ? merge.a.state.doc : getOriginalDoc(view.state);
    const b = view.state.doc;
    let plus = 0;
    let minus = 0;
    for (const c of info.chunks) {
      minus += lineCount(a, c.fromA, c.toA);
      plus += lineCount(b, c.fromB, c.toB);
    }
    added.textContent = `+${plus}`;
    removed.textContent = `−${minus}`;
    counts.title = `${plus} ${plus === 1 ? "line" : "lines"} added, ${minus} removed`;
    counts.hidden = false;
    prevBtn.disabled = nextBtn.disabled = info.chunks.length === 0;
  }

  // ---- building the comparison --------------------------------------------------------

  function shared(doc: string): Extension[] {
    return [setup({ readOnly: true, sample: doc }), language.of(languageNow(file) ?? []), darkness.of(EditorView.darkTheme.of(isDark())), diffTheme];
  }

  const watch = EditorView.updateListener.of((u: ViewUpdate) => {
    showCounts(u.view);
    // Putting a change back is the one edit this pane makes; it goes straight to disk.
    if (u.docChanged && u.transactions.some((tr) => tr.docChanged && !tr.annotation(fromDisk))) void persist(u.state.doc.toString());
  });

  function revertButton(run: (e: MouseEvent) => void): HTMLElement {
    const btn = h("button", { type: "button", class: "revert", title: "Put this change back the way it was", "aria-label": "Revert this change", html: icons.undo });
    btn.append("Revert");
    btn.addEventListener("mousedown", run);
    // The mouse handler is CodeMirror's; the keyboard gets the same action.
    btn.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") run(e as unknown as MouseEvent);
    });
    return btn;
  }

  function render(keepLine?: number): void {
    destroyViews();
    body.replaceChildren();
    if (before === null) {
      showNote(problem || "No earlier version to compare with", "CodeCork has nothing older than what is on disk for this file.");
      return;
    }
    if (before.replace(/\r\n?/g, "\n") === after.replace(/\r\n?/g, "\n")) {
      showNote("No changes", "This file is the same as its earlier version.");
      return;
    }
    counts.hidden = false;
    prevBtn.hidden = nextBtn.hidden = sideBtn.hidden = false;
    sideBtn.classList.toggle("on", sideBySide);
    sideBtn.setAttribute("aria-pressed", String(sideBySide));
    const collapseUnchanged = { margin: 3, minSize: 6 };
    if (sideBySide) {
      merge = new MergeView({
        a: { doc: before, extensions: shared(before) },
        b: { doc: after, extensions: [shared(after), watch] },
        parent: body,
        revertControls: "a-to-b",
        renderRevertControl: () => {
          const btn = h("button", { type: "button", title: "Put this change back the way it was", "aria-label": "Revert this change", html: icons.undo });
          return btn;
        },
        collapseUnchanged,
        gutter: true,
        highlightChanges: true,
      });
    } else {
      unified = new EditorView({
        parent: body,
        state: EditorState.create({
          doc: after,
          extensions: [
            shared(after),
            unifiedMergeView({
              original: before,
              collapseUnchanged,
              gutter: true,
              highlightChanges: true,
              mergeControls: (type, action) => (type === "reject" ? revertButton(action) : h("span", { hidden: true })),
            }),
            watch,
          ],
        }),
      });
    }
    const view = current()!;
    showCounts(view);
    if (keepLine) {
      const pos = view.state.doc.line(Math.max(1, Math.min(view.state.doc.lines, keepLine))).from;
      view.dispatch({ effects: EditorView.scrollIntoView(pos, { y: "start" }) });
    }
    if (languageNow(file) === undefined) {
      void loadLanguage(file).then((ext) => {
        if (!ext || disposed) return;
        for (const v of [unified, merge?.a, merge?.b]) v?.dispatch({ effects: language.reconfigure(ext) });
      });
    }
    if (wantFocus && wantFocus()) view.focus();
    wantFocus = false;
  }

  function topLine(): number | undefined {
    const view = current();
    if (!view) return undefined;
    const scrolled = merge ? merge.dom.scrollTop : view.scrollDOM.scrollTop;
    return view.state.doc.lineAt(view.lineBlockAtHeight(scrolled).from).number;
  }

  function setSide(next: boolean): void {
    if (next === sideBySide) return;
    sideBySide = next;
    save("diff.sideBySide", next);
    if (ready) render(topLine());
  }

  function step(dir: 1 | -1): void {
    const view = current();
    if (!view) return;
    (dir > 0 ? goToNextChunk : goToPreviousChunk)({ state: view.state, dispatch: (tr) => view.dispatch(tr, { scrollIntoView: true }) });
    view.focus();
  }

  // ---- disk --------------------------------------------------------------------------

  async function persist(text: string): Promise<void> {
    const eol = after.includes("\r\n") ? "\r\n" : "\n";
    const out = eol === "\n" ? text : text.replace(/\n/g, eol);
    try {
      const r = await files.write(file, out, { root, mtime });
      if (r.conflict) {
        toast(`${name} changed on disk, so the change was not put back`, { bad: true });
        void load();
        return;
      }
      mtime = r.mtime;
      after = out;
      if (before !== null && before.replace(/\r\n?/g, "\n") === text) render();
    } catch (err) {
      toast(`Could not save ${name}: ${(err as Error).message}`, { bad: true });
      void load();
    }
  }

  /** Reads the file as it is now and brings the comparison up to date. */
  async function load(): Promise<void> {
    if (loading) {
      loadAgain = true;
      return;
    }
    loading = true;
    try {
      if (!ready) {
        before = diffBase.get(file) ?? null;
        if (before === null) {
          // Nothing was handed over (the window was reloaded): ask the project's history instead.
          const original = await git.original(file).catch(() => null);
          if (typeof original === "string") before = original;
        }
        if (languageNow(file) === undefined) await Promise.race([loadLanguage(file), new Promise((r) => setTimeout(r, 350))]);
      }
      let text = "";
      let stamp = 0;
      problem = "";
      try {
        const content = await files.read(file);
        if (content.binary) {
          before = null;
          problem = content.tooLarge ? "This file is too large to compare here" : "This file is not text";
        }
        text = content.text;
        stamp = content.mtime;
      } catch (err) {
        // A file that is gone compares as empty: everything in it was removed.
        const there = await files.stat(file).catch(() => undefined);
        if (there !== null) {
          before = null;
          problem = `This file could not be read: ${(err as Error).message}`;
        }
      }
      if (disposed) return;
      const first = !ready;
      ready = true;
      mtime = stamp;
      const view = current();
      const same = text.replace(/\r\n?/g, "\n");
      if (first || !view || before === null || same === (before ?? "").replace(/\r\n?/g, "\n")) {
        after = text;
        render(first ? undefined : topLine());
        return;
      }
      after = text;
      const cur = view.state.doc.toString();
      if (cur === same) return;
      let start = 0;
      const max = Math.min(cur.length, same.length);
      while (start < max && cur.charCodeAt(start) === same.charCodeAt(start)) start++;
      let endCur = cur.length;
      let endNext = same.length;
      while (endCur > start && endNext > start && cur.charCodeAt(endCur - 1) === same.charCodeAt(endNext - 1)) {
        endCur--;
        endNext--;
      }
      view.dispatch({ changes: { from: start, to: endCur, insert: same.slice(start, endNext) }, annotations: fromDisk.of(true) });
    } finally {
      loading = false;
      if (loadAgain && !disposed) {
        loadAgain = false;
        void load();
      }
    }
  }

  offs.push(
    on<{ file: string }>("editor", "changed", (d) => {
      if (d.file === file) void load();
    }),
    on<{ file: string }>("editor", "removed", (d) => {
      if (d.file === file) void load();
    }),
    on<{ file: string; before: string }>("editor", "diff", (d) => {
      // The agent asked for this comparison again, perhaps against a newer starting point.
      if (d.file !== file || d.before === before) return;
      before = d.before;
      if (ready) render();
    }),
    on<FilesChanged>("files", "changed", (d) => {
      if (!d.files.includes(file)) return;
      void files.stat(file).then(
        (s) => {
          if (!disposed && (s?.mtime ?? 0) !== mtime) void load();
        },
        () => undefined,
      );
    }),
    connection.on((up) => {
      if (up && ready) void load();
    }),
    changed.on((prev) => {
      if (prev.settings.theme !== state.settings.theme) {
        queueMicrotask(() => {
          for (const v of [unified, merge?.a, merge?.b]) v?.dispatch({ effects: darkness.reconfigure(EditorView.darkTheme.of(isDark())) });
        });
      }
      if (prev.settings.fontSize !== state.settings.fontSize) for (const v of [unified, merge?.a, merge?.b]) v?.requestMeasure();
    }),
  );

  void load();

  return {
    el,
    focus() {
      // Opening the same comparison again may bring a new starting text with it.
      const handed = diffBase.get(file);
      if (ready && handed !== undefined && handed !== before) {
        before = handed;
        render();
      }
      const view = current();
      if (view) view.focus();
      else wantFocus = focusAsked();
    },
    shown() {
      for (const v of [unified, merge?.a, merge?.b]) v?.requestMeasure();
    },
    hidden() {
      wantFocus = false;
    },
    dispose() {
      disposed = true;
      for (const off of offs) off();
      destroyViews();
      diffBase.delete(file);
    },
  };
}
