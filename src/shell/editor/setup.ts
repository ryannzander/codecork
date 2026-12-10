/**
 * The CodeMirror setup the code pane and the diff pane share: the look (drawn
 * from the app's CSS variables, so switching theme needs no reload), the
 * editing behaviour, the find bar, and languages fetched the first time a file
 * of that kind is opened.
 */
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { bracketMatching, foldGutter, foldKeymap, HighlightStyle, indentOnInput, indentUnit, syntaxHighlighting } from "@codemirror/language";
import {
  closeSearchPanel,
  findNext,
  findPrevious,
  getSearchQuery,
  highlightSelectionMatches,
  replaceAll,
  replaceNext,
  search,
  searchKeymap,
  SearchQuery,
  selectMatches,
  setSearchQuery,
} from "@codemirror/search";
import { EditorState, RangeSetBuilder, StateEffect, StateField, type Extension } from "@codemirror/state";
import {
  crosshairCursor,
  Decoration,
  type DecorationSet,
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  type Panel,
  rectangularSelection,
  runScopeHandlers,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import { h } from "../dom";
import { icons } from "../icons";

// ---- look -----------------------------------------------------------------------

const mix = (color: string, pct: number): string => `color-mix(in srgb, var(${color}) ${pct}%, transparent)`;

export const theme = EditorView.theme({
  "&": { height: "100%", color: "var(--text)", backgroundColor: "transparent", fontSize: "var(--code-size)" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--mono)", lineHeight: "1.6", overflow: "auto" },
  ".cm-content": { padding: "4px 0 96px", caretColor: "var(--text)" },
  ".cm-line": { padding: "0 16px 0 6px" },
  ".cm-gutters": { backgroundColor: "var(--bg)", color: "var(--text-4)", border: "none", userSelect: "none" },
  ".cm-lineNumbers .cm-gutterElement": { padding: "0 4px 0 14px", minWidth: "38px", fontVariantNumeric: "tabular-nums" },
  ".cm-activeLineGutter": { backgroundColor: "transparent", color: "var(--text-2)" },
  ".cm-activeLine": { backgroundColor: mix("--text", 4) },
  ".cm-selectionBackground": { backgroundColor: mix("--text", 10) },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": { backgroundColor: mix("--accent", 30) },
  ".cm-content ::selection": { backgroundColor: "transparent" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--text)", borderLeftWidth: "1.5px" },
  ".cm-selectionMatch": { backgroundColor: mix("--text", 11), borderRadius: "2px" },
  "&.cm-focused .cm-matchingBracket, .cm-matchingBracket": { backgroundColor: mix("--text", 13), outline: `1px solid ${mix("--text", 22)}`, borderRadius: "2px" },
  "&.cm-focused .cm-nonmatchingBracket, .cm-nonmatchingBracket": { backgroundColor: mix("--red", 22) },
  ".cm-foldGutter .cm-gutterElement": { width: "16px", padding: "0", cursor: "pointer", color: "var(--text-4)", display: "flex", alignItems: "center", justifyContent: "center" },
  ".cm-foldGutter .cm-gutterElement:hover": { color: "var(--text)" },
  ".cm-fold-mark": { display: "block", opacity: "0", transition: "opacity .12s" },
  ".cm-fold-mark.closed": { opacity: "1", transform: "rotate(-90deg)" },
  ".cm-gutters:hover .cm-fold-mark": { opacity: "1" },
  ".cm-fold-mark svg": { width: "12px", height: "12px" },
  ".cm-foldPlaceholder": { backgroundColor: "var(--surface-2)", border: "none", color: "var(--text-3)", borderRadius: "4px", padding: "0 6px", margin: "0 4px" },
  ".cm-specialChar": { color: "var(--red)" },
  ".cm-searchMatch": { backgroundColor: mix("--amber", 28), borderRadius: "2px" },
  ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: mix("--accent", 55) },
  ".cm-flash": { animation: "code-flash 1.6s ease-out" },
  ".cm-guides": {
    backgroundImage: "repeating-linear-gradient(to right, var(--syn-guide) 0, var(--syn-guide) 1px, transparent 1px, transparent calc(var(--unit, 2) * 1ch))",
    backgroundSize: "calc(var(--g) * 1ch) 100%",
    backgroundRepeat: "no-repeat",
    backgroundPosition: "6px 0",
  },

  ".cm-tooltip": { backgroundColor: "var(--pop)", border: "1px solid var(--border-2)", borderRadius: "9px", boxShadow: "var(--shadow)", color: "var(--text)", overflow: "hidden" },
  ".cm-tooltip.cm-tooltip-autocomplete > ul": { fontFamily: "var(--mono)", fontSize: "12px", maxHeight: "232px", padding: "4px", minWidth: "220px" },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li": { padding: "2px 8px", borderRadius: "5px", lineHeight: "1.7", color: "var(--text-2)" },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]": { backgroundColor: "var(--surface-3)", color: "var(--text)" },
  ".cm-completionIcon": { display: "none" },
  ".cm-completionDetail": { color: "var(--text-3)", fontStyle: "normal", marginLeft: "12px" },
  ".cm-completionMatchedText": { textDecoration: "none", color: "var(--accent)" },
  ".cm-tooltip.cm-completionInfo": { padding: "6px 10px", fontFamily: "var(--font)", fontSize: "12px", color: "var(--text-2)", maxWidth: "320px" },

  ".cm-panels": { backgroundColor: "transparent", color: "var(--text)", zIndex: "3" },
  ".cm-panels.cm-panels-top": { border: "none", position: "absolute", top: "8px", right: "18px", left: "auto" },
  ".cm-panel": { backgroundColor: "var(--pop)", border: "1px solid var(--border-2)", borderRadius: "10px", boxShadow: "var(--shadow)", fontFamily: "var(--font)", fontSize: "12.5px" },
  ".cm-find": { padding: "5px", display: "flex", flexDirection: "column", gap: "4px", width: "min(400px, calc(100vw - 60px))" },
  ".cm-find-row": { display: "flex", alignItems: "center", gap: "2px" },
  ".cm-find-field": {
    flex: "1",
    minWidth: "0",
    display: "flex",
    alignItems: "center",
    height: "26px",
    borderRadius: "6px",
    backgroundColor: "var(--surface)",
    border: "1px solid var(--border-2)",
    padding: "0 2px 0 8px",
    gap: "2px",
  },
  ".cm-find-field:focus-within": { borderColor: "color-mix(in srgb, var(--accent) 60%, var(--border-2))" },
  ".cm-find-field.bad": { borderColor: "var(--red)" },
  ".cm-find input": { all: "unset", flex: "1", minWidth: "0", height: "24px", font: "12.5px var(--font)", color: "var(--text)" },
  ".cm-find input::placeholder": { color: "var(--text-3)" },
  ".cm-find-count": { color: "var(--text-3)", fontSize: "11.5px", padding: "0 6px", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" },
  ".cm-find button": { height: "22px", minWidth: "22px", display: "grid", placeItems: "center", borderRadius: "5px", color: "var(--text-3)", flex: "none", font: "11.5px var(--font)" },
  ".cm-find button:hover": { backgroundColor: "var(--surface-3)", color: "var(--text)" },
  ".cm-find button.on": { backgroundColor: mix("--accent", 22), color: "var(--text)" },
  ".cm-find button.word": { padding: "0 8px", color: "var(--text-2)" },
  ".cm-find button svg": { width: "14px", height: "14px" },
  ".cm-find .turn": { transform: "rotate(-90deg)", transition: "transform .12s" },
  ".cm-find .turn.open": { transform: "none" },
  ".cm-find .flip svg": { transform: "rotate(180deg)" },
  ".cm-dialog": { padding: "6px 30px 6px 10px", display: "flex", alignItems: "center", gap: "8px", color: "var(--text-2)" },
  ".cm-dialog label": { display: "flex", alignItems: "center", gap: "8px" },
  ".cm-dialog input": { all: "unset", width: "90px", height: "24px", padding: "0 8px", borderRadius: "6px", backgroundColor: "var(--surface)", border: "1px solid var(--border-2)", color: "var(--text)" },
  ".cm-dialog button": { height: "24px", padding: "0 10px", borderRadius: "6px", backgroundColor: "var(--surface-3)", color: "var(--text)" },
  ".cm-dialog .cm-dialog-close": { position: "absolute", top: "6px", right: "6px", width: "24px", padding: "0", backgroundColor: "transparent", color: "var(--text-3)", fontSize: "15px", textAlign: "center" },
});

/** Syntax colours live in code.css as variables, one set per theme. */
export const highlighting = syntaxHighlighting(
  HighlightStyle.define([
    { tag: [t.keyword, t.modifier, t.operatorKeyword, t.self], color: "var(--syn-keyword)" },
    { tag: [t.string, t.special(t.string), t.regexp, t.escape, t.character], color: "var(--syn-string)" },
    { tag: [t.number, t.bool, t.null, t.atom, t.unit, t.color, t.constant(t.variableName)], color: "var(--syn-number)" },
    { tag: [t.comment, t.meta, t.processingInstruction, t.documentMeta], color: "var(--syn-comment)" },
    { tag: [t.function(t.variableName), t.function(t.propertyName), t.macroName], color: "var(--syn-function)" },
    { tag: [t.typeName, t.className, t.namespace, t.standard(t.variableName)], color: "var(--syn-type)" },
    { tag: [t.propertyName, t.attributeName], color: "var(--syn-property)" },
    { tag: [t.tagName, t.labelName], color: "var(--syn-tag)" },
    { tag: [t.operator, t.punctuation, t.angleBracket, t.derefOperator], color: "var(--syn-punct)" },
    { tag: [t.heading, t.strong], fontWeight: "600", color: "var(--text)" },
    { tag: t.emphasis, fontStyle: "italic" },
    { tag: t.strikethrough, textDecoration: "line-through" },
    { tag: [t.link, t.url], color: "var(--syn-function)" },
    { tag: t.monospace, color: "var(--syn-string)" },
    { tag: [t.quote, t.contentSeparator], color: "var(--syn-comment)" },
    { tag: t.invalid, color: "var(--red)" },
  ]),
);

// ---- lines that were just changed -----------------------------------------------

/** Tints a range of lines for a moment (1-based, inclusive). An empty range clears the tint. */
export const flashLines = StateEffect.define<{ from: number; to: number } | null>();
const flashMark = Decoration.line({ class: "cm-flash" });

const flashField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, tr) {
    value = value.map(tr.changes);
    for (const e of tr.effects) {
      if (!e.is(flashLines)) continue;
      if (!e.value) return Decoration.none;
      const doc = tr.state.doc;
      const from = Math.max(1, Math.min(doc.lines, e.value.from));
      const to = Math.max(from, Math.min(doc.lines, e.value.to));
      const b = new RangeSetBuilder<Decoration>();
      for (let n = from; n <= to; n++) b.add(doc.line(n).from, doc.line(n).from, flashMark);
      value = b.finish();
    }
    return value;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/** Flashes lines and clears the mark when the animation is over, so the same lines can flash again. */
export function flash(view: EditorView, from: number, to: number): void {
  view.dispatch({ effects: flashLines.of({ from, to }) });
  window.setTimeout(() => {
    // The pane may have been closed meanwhile; a destroyed view has no parent.
    if (view.dom.isConnected) view.dispatch({ effects: flashLines.of(null) });
  }, 1700);
}

// ---- indent guides ----------------------------------------------------------------

const guideCache: Decoration[] = [];
const guide = (cols: number): Decoration => (guideCache[cols] ??= Decoration.line({ attributes: { class: "cm-guides", style: `--g:${cols}` } }));

/** Thin vertical lines at each indent level, drawn as a background on the lines in view only. */
function indentGuides(unit: number): Extension {
  const build = (view: EditorView): DecorationSet => {
    const b = new RangeSetBuilder<Decoration>();
    const doc = view.state.doc;
    const tab = view.state.tabSize;
    const widthOf = (text: string): number => {
      let cols = 0;
      for (let i = 0; i < text.length; i++) {
        const c = text.charCodeAt(i);
        if (c === 32) cols++;
        else if (c === 9) cols += tab - (cols % tab);
        else return cols;
      }
      return -1;
    };
    for (const { from, to } of view.visibleRanges) {
      let last = 0;
      for (let pos = from; pos <= to; ) {
        const line = doc.lineAt(pos);
        let cols = line.length > 2000 ? 0 : widthOf(line.text);
        if (cols < 0) {
          // A blank line carries the guides of the code around it: look a little ahead for the next line with text.
          let next = 0;
          for (let n = line.number + 1; n <= Math.min(doc.lines, line.number + 30); n++) {
            const w = widthOf(doc.line(n).text);
            if (w >= 0) {
              next = w;
              break;
            }
          }
          cols = Math.min(Math.max(last, next), Math.max(last, next) === 0 ? 0 : Math.max(Math.min(last, next), next));
        } else last = cols;
        const levels = Math.min(40, Math.floor(cols / unit));
        if (levels > 0) b.add(line.from, line.from, guide(levels * unit));
        pos = line.to + 1;
      }
    }
    return b.finish();
  };
  return [
    EditorView.editorAttributes.of({ style: `--unit:${unit}` }),
    ViewPlugin.fromClass(
      class {
        decorations: DecorationSet;
        constructor(view: EditorView) {
          this.decorations = build(view);
        }
        update(u: ViewUpdate): void {
          if (u.docChanged || u.viewportChanged) this.decorations = build(u.view);
        }
      },
      { decorations: (v) => v.decorations },
    ),
  ];
}

/** How a file indents: with tabs, or with how many spaces. */
export function sniffIndent(text: string): { unit: string; width: number } {
  let tabs = 0;
  const counts = new Map<number, number>();
  let prev = 0;
  let seen = 0;
  for (let at = 0; at < text.length && seen < 400; ) {
    let end = text.indexOf("\n", at);
    if (end < 0) end = text.length;
    let i = at;
    while (i < end && text.charCodeAt(i) === 32) i++;
    const c = text.charCodeAt(i);
    if (i === at && c === 9) {
      tabs++;
      seen++;
    } else if (i < end && c !== 13) {
      const n = i - at;
      // The step between one line and the next says more than the indent itself (which may be an alignment).
      const step = Math.abs(n - prev);
      if (step > 0 && step <= 8) counts.set(step, (counts.get(step) ?? 0) + 1);
      prev = n;
      if (n) seen++;
    }
    at = end + 1;
  }
  let width = 2;
  let best = 0;
  for (const [n, k] of counts) {
    if (k > best) {
      best = k;
      width = n;
    }
  }
  if (tabs > best) return { unit: "\t", width: 4 };
  return { unit: " ".repeat(width), width };
}

// ---- find and replace ---------------------------------------------------------------

const MAX_COUNT = 999;

/** A compact find bar in the app's own look, in place of CodeMirror's form. */
function findPanel(view: EditorView): Panel {
  let query = getSearchQuery(view.state);
  let counting = 0;
  const input = h("input", { type: "text", placeholder: "Find", "aria-label": "Find", spellcheck: "false", "main-field": "true" });
  const replace = h("input", { type: "text", placeholder: "Replace", "aria-label": "Replace", spellcheck: "false" });
  const count = h("span", { class: "cm-find-count", "aria-live": "polite" });
  const field = h("div", { class: "cm-find-field" }, input, count);
  const flag = (label: string, title: string, key: "caseSensitive" | "wholeWord" | "regexp"): HTMLButtonElement => {
    const btn = h(
      "button",
      {
        type: "button",
        title,
        "aria-label": title,
        "aria-pressed": "false",
        onclick: () => {
          commit({ [key]: !query[key] });
          input.focus();
        },
      },
      label,
    );
    btn.dataset.key = key;
    return btn;
  };
  const flags = [flag("Aa", "Match case", "caseSensitive"), flag("ab", "Whole word", "wholeWord"), flag(".*", "Regular expression", "regexp")];
  const iconButton = (icon: string, title: string, run: () => void, cls = ""): HTMLButtonElement => h("button", { type: "button", class: cls, title, "aria-label": title, html: icon, onclick: run });
  const turn = iconButton(icons.chevron, "Show replace", () => setReplace(replaceRow.hidden), "turn");
  const replaceRow = h(
    "div",
    { class: "cm-find-row", hidden: true },
    h("span", { style: "width:24px;flex:none" }),
    h("div", { class: "cm-find-field" }, replace),
    h("button", { type: "button", class: "word", title: "Replace this match", onclick: () => replaceNext(view) }, "Replace"),
    h("button", { type: "button", class: "word", title: "Replace every match", onclick: () => replaceAll(view) }, "All"),
  );
  const dom = h(
    "div",
    { class: "cm-find" },
    h(
      "div",
      { class: "cm-find-row" },
      view.state.readOnly ? null : turn,
      field,
      ...flags,
      iconButton(icons.chevron, "Previous match (Shift+Enter)", () => findPrevious(view), "flip"),
      iconButton(icons.chevron, "Next match (Enter)", () => findNext(view)),
      iconButton(icons.x, "Close (Esc)", () => closeSearchPanel(view)),
    ),
    replaceRow,
  );

  function setReplace(open: boolean): void {
    replaceRow.hidden = !open;
    turn.classList.toggle("open", open);
    turn.title = open ? "Hide replace" : "Show replace";
    if (open) replace.focus();
  }

  function commit(patch: Partial<{ search: string; replace: string; caseSensitive: boolean; wholeWord: boolean; regexp: boolean }> = {}): void {
    const next = new SearchQuery({
      search: input.value,
      replace: replace.value,
      caseSensitive: query.caseSensitive,
      wholeWord: query.wholeWord,
      regexp: query.regexp,
      ...patch,
    });
    if (next.eq(query)) return;
    query = next;
    view.dispatch({ effects: setSearchQuery.of(next) });
  }

  function show(): void {
    if (input.value !== query.search) input.value = query.search;
    if (replace.value !== query.replace) replace.value = query.replace;
    for (const btn of flags) {
      const on = query[btn.dataset.key as "caseSensitive" | "wholeWord" | "regexp"];
      btn.classList.toggle("on", on);
      btn.setAttribute("aria-pressed", String(on));
    }
    field.classList.toggle("bad", !!query.search && !query.valid);
    // Counting walks the document; once per frame is plenty while typing.
    cancelAnimationFrame(counting);
    counting = requestAnimationFrame(tally);
  }

  function tally(): void {
    if (!query.search) {
      count.textContent = "";
      return;
    }
    if (!query.valid) {
      count.textContent = "Not a valid pattern";
      return;
    }
    const sel = view.state.selection.main;
    let total = 0;
    let at = 0;
    const cursor = query.getCursor(view.state);
    for (let m = cursor.next(); !m.done && total <= MAX_COUNT; m = cursor.next()) {
      total++;
      if (m.value.from === sel.from && m.value.to === sel.to) at = total;
    }
    count.textContent = total === 0 ? "No results" : total > MAX_COUNT ? `${MAX_COUNT}+` : at ? `${at} of ${total}` : String(total);
  }

  input.addEventListener("input", () => commit());
  replace.addEventListener("input", () => commit());
  dom.addEventListener("keydown", (e) => {
    if (runScopeHandlers(view, e, "search-panel")) {
      e.preventDefault();
      return;
    }
    if (e.key !== "Enter") return;
    e.preventDefault();
    if (e.target === input) (e.shiftKey ? findPrevious : findNext)(view);
    else if (e.target === replace) (e.metaKey || e.ctrlKey ? replaceAll : replaceNext)(view);
    else if (e.altKey) selectMatches(view);
  });
  show();

  return {
    dom,
    top: true,
    mount: () => input.select(),
    update(u) {
      for (const tr of u.transactions) for (const e of tr.effects) if (e.is(setSearchQuery)) query = e.value;
      if (u.docChanged || u.selectionSet || u.transactions.some((tr) => tr.effects.some((e) => e.is(setSearchQuery)))) show();
    },
    destroy: () => cancelAnimationFrame(counting),
  };
}

// ---- behaviour -----------------------------------------------------------------------

const foldMark = (open: boolean): HTMLElement => h("span", { class: `cm-fold-mark${open ? "" : " closed"}`, title: open ? "Fold" : "Unfold", html: icons.chevron });

export interface SetupOptions {
  /** A view to read, not to type in (the diff). */
  readOnly?: boolean;
  /** The file's own text, to match its indentation. */
  sample?: string;
  /** Skip the extras that cost time on very large files. */
  lean?: boolean;
}

/** Everything an editor needs except its language, its text and what the pane adds on top. */
export function setup(opts: SetupOptions = {}): Extension[] {
  const indent = sniffIndent(opts.sample ?? "");
  const out: Extension[] = [
    lineNumbers(),
    highlightSpecialChars(),
    foldGutter({ markerDOM: foldMark }),
    drawSelection(),
    EditorState.allowMultipleSelections.of(true),
    EditorState.tabSize.of(indent.unit === "\t" ? 4 : Math.max(2, indent.width)),
    indentUnit.of(indent.unit),
    highlighting,
    highlightSelectionMatches({ minSelectionLength: 2 }),
    search({ top: true, createPanel: findPanel }),
    flashField,
    theme,
    keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...searchKeymap, ...historyKeymap, ...foldKeymap, ...completionKeymap, indentWithTab]),
  ];
  if (!opts.lean) out.push(bracketMatching(), indentGuides(indent.width));
  if (opts.readOnly) out.push(EditorState.readOnly.of(true), EditorView.editable.of(false), EditorView.contentAttributes.of({ tabindex: "0" }));
  else out.push(highlightActiveLine(), highlightActiveLineGutter(), history(), dropCursor(), indentOnInput(), closeBrackets(), autocompletion(), rectangularSelection(), crosshairCursor());
  return out;
}

export const isDark = (): boolean => document.documentElement.dataset.theme !== "light";

// ---- languages -----------------------------------------------------------------------

type Loader = () => Promise<Extension>;

const js = (opts: { jsx?: boolean; typescript?: boolean }): Loader => () => import("@codemirror/lang-javascript").then((m) => m.javascript(opts));
const css: Loader = () => import("@codemirror/lang-css").then((m) => m.css());
const html: Loader = () => import("@codemirror/lang-html").then((m) => m.html());
const json: Loader = () => import("@codemirror/lang-json").then((m) => m.json());
const markdown: Loader = () => import("@codemirror/lang-markdown").then((m) => m.markdown());

const BY_EXT: Record<string, [string, Loader]> = {
  ts: ["ts", js({ typescript: true })],
  mts: ["ts", js({ typescript: true })],
  cts: ["ts", js({ typescript: true })],
  tsx: ["tsx", js({ typescript: true, jsx: true })],
  js: ["jsx", js({ jsx: true })],
  jsx: ["jsx", js({ jsx: true })],
  mjs: ["js", js({})],
  cjs: ["js", js({})],
  css: ["css", css],
  scss: ["css", css],
  less: ["css", css],
  html: ["html", html],
  htm: ["html", html],
  svg: ["html", html],
  xml: ["html", html],
  json: ["json", json],
  jsonc: ["json", json],
  webmanifest: ["json", json],
  md: ["md", markdown],
  mdx: ["md", markdown],
  markdown: ["md", markdown],
};

const loaded = new Map<string, Extension>();
const loading = new Map<string, Promise<Extension | null>>();

function kindOf(file: string): [string, Loader] | undefined {
  const name = file.slice(file.lastIndexOf("/") + 1).toLowerCase();
  const dot = name.lastIndexOf(".");
  return BY_EXT[dot >= 0 ? name.slice(dot + 1) : ""];
}

/** The language for a file if its code is already here: `null` for plain text, `undefined` when it still has to be fetched. */
export function languageNow(file: string): Extension | null | undefined {
  const kind = kindOf(file);
  if (!kind) return null;
  return loaded.get(kind[0]);
}

/** Fetches the language for a file. Resolves to null for plain text, or when the code could not be fetched (the file still opens, uncoloured). */
export function loadLanguage(file: string): Promise<Extension | null> {
  const kind = kindOf(file);
  if (!kind) return Promise.resolve(null);
  const have = loaded.get(kind[0]);
  if (have) return Promise.resolve(have);
  let run = loading.get(kind[0]);
  if (!run) {
    run = kind[1]().then(
      (ext) => {
        loaded.set(kind[0], ext);
        return ext;
      },
      () => null,
    );
    void run.finally(() => loading.delete(kind[0]));
    loading.set(kind[0], run);
  }
  return run;
}
