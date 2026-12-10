/**
 * One changed file of a pull request, whole, before and after: the same
 * comparison viewer the Changes view uses, but read-only, because both sides
 * come from GitHub and neither is the file on disk.
 */
import { getChunks, goToNextChunk, goToPreviousChunk, MergeView, unifiedMergeView } from "@codemirror/merge";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { baseName, dirName, focusAsked, h, iconBtn } from "../dom";
import { isDark, languageNow, loadLanguage, setup } from "../editor/setup";
import { icons } from "../icons";
import type { PaneHandle, PaneView } from "../panes";
import { openPr, prs } from "../pr";
import { changed, save, saved, state } from "../store";
import { diffTheme } from "./diff";

export function create(arg: string, pane: PaneHandle): PaneView {
  const cut = arg.indexOf(":");
  const number = Number(arg.slice(0, cut));
  const file = arg.slice(cut + 1);
  let disposed = false;
  let sideBySide = saved("diff.sideBySide", false);
  let sides: { before: string | null; after: string | null } | null = null;
  let unified: EditorView | null = null;
  let merge: MergeView | null = null;
  let wantFocus: (() => boolean) | false = false;

  const darkness = new Compartment();
  const language = new Compartment();

  const prevBtn = iconBtn(icons.chevron, "Previous change", () => step(-1), "flip");
  const nextBtn = iconBtn(icons.chevron, "Next change", () => step(1));
  const sideBtn = iconBtn(icons.splitRight, "Side by side", () => setSide(!sideBySide));
  const head = h(
    "div",
    { class: "code-head diff-head" },
    h("span", { class: "diff-name" }, baseName(file)),
    h("span", { class: "diff-dir" }, dirName(file)),
    h("span", { class: "grow" }),
    prevBtn,
    nextBtn,
    sideBtn,
    h("button", { type: "button", class: "btn slim", title: "Back to the pull request", onclick: () => openPr(number) }, `#${number}`),
  );
  const body = h("div", { class: "code-body diff-body" });
  const el = h("div", { class: "code diff pr-filediff" }, head, body);
  pane.setTitle(`${baseName(file)} · #${number}`);

  const current = (): EditorView | null => unified ?? merge?.b ?? null;

  function destroyViews(): void {
    unified?.destroy();
    merge?.destroy();
    unified = null;
    merge = null;
  }

  function note(title: string, detail: string, retry = false): void {
    destroyViews();
    prevBtn.hidden = nextBtn.hidden = sideBtn.hidden = true;
    body.replaceChildren(
      h("div", { class: "code-note" }, h("div", { class: "big" }, title), h("div", { class: "small" }, detail), h("code", { class: "path" }, file), retry ? h("button", { type: "button", class: "btn", onclick: () => void load() }, "Try again") : null),
    );
  }

  const shared = (doc: string): Extension[] => [setup({ readOnly: true, sample: doc }), language.of(languageNow(file) ?? []), darkness.of(EditorView.darkTheme.of(isDark())), diffTheme];

  function render(): void {
    destroyViews();
    body.replaceChildren();
    if (!sides) return;
    const { before, after } = sides;
    if (before === null && after === null) {
      note("Nothing to compare as text", "This file is binary, too large, or could not be read from GitHub.");
      return;
    }
    const a = before ?? "";
    const b = after ?? "";
    if (a.replace(/\r\n?/g, "\n") === b.replace(/\r\n?/g, "\n")) {
      note("No changes to the text", "This file reads the same before and after (it may only have been renamed).");
      return;
    }
    prevBtn.hidden = nextBtn.hidden = sideBtn.hidden = false;
    sideBtn.classList.toggle("on", sideBySide);
    sideBtn.setAttribute("aria-pressed", String(sideBySide));
    const collapseUnchanged = { margin: 3, minSize: 6 };
    if (sideBySide) {
      merge = new MergeView({ a: { doc: a, extensions: shared(a) }, b: { doc: b, extensions: shared(b) }, parent: body, collapseUnchanged, gutter: true, highlightChanges: true });
    } else {
      unified = new EditorView({
        parent: body,
        // Nothing here can be put back: there is no file on disk behind either side.
        state: EditorState.create({ doc: b, extensions: [shared(b), unifiedMergeView({ original: a, collapseUnchanged, gutter: true, highlightChanges: true, mergeControls: false })] }),
      });
    }
    const view = current()!;
    const none = (getChunks(view.state)?.chunks.length ?? 0) === 0;
    prevBtn.disabled = nextBtn.disabled = none;
    if (languageNow(file) === undefined) {
      void loadLanguage(file).then((ext) => {
        if (!ext || disposed) return;
        for (const v of [unified, merge?.a, merge?.b]) v?.dispatch({ effects: language.reconfigure(ext) });
      });
    }
    if (wantFocus && wantFocus()) view.focus();
    wantFocus = false;
  }

  function setSide(next: boolean): void {
    if (next === sideBySide) return;
    sideBySide = next;
    save("diff.sideBySide", next);
    render();
  }

  function step(dir: 1 | -1): void {
    const view = current();
    if (!view) return;
    (dir > 0 ? goToNextChunk : goToPreviousChunk)({ state: view.state, dispatch: (tr) => view.dispatch(tr, { scrollIntoView: true }) });
    view.focus();
  }

  async function load(): Promise<void> {
    if (!Number.isSafeInteger(number) || number <= 0 || !file) {
      note("That is not a file of a pull request", "Open it again from the pull request.");
      return;
    }
    body.replaceChildren(h("div", { class: "pane-loading" }, h("div", { class: "spin" })));
    try {
      const next = await prs.sides(number, file);
      if (disposed) return;
      sides = next;
      render();
    } catch (err) {
      if (!disposed) note("This file could not be read from GitHub", (err as Error).message, true);
    }
  }

  const off = changed.on((prev) => {
    if (prev.settings.theme !== state.settings.theme) {
      queueMicrotask(() => {
        for (const v of [unified, merge?.a, merge?.b]) v?.dispatch({ effects: darkness.reconfigure(EditorView.darkTheme.of(isDark())) });
      });
    }
  });

  prevBtn.hidden = nextBtn.hidden = sideBtn.hidden = true;
  void load();

  return {
    el,
    focus() {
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
      off();
      destroyViews();
    },
  };
}
