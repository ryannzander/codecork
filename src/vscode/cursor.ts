/**
 * Claude's cursor. The edit itself is already in the buffer as one undo step;
 * this replays it visually: the new text is hidden, then revealed chunk by
 * chunk behind a labelled caret. Nothing here changes the document, so undo,
 * saving and the user's own typing are never affected by the animation.
 */
import * as vscode from "vscode";

const ACCENT = "#d97757";
const FRAME_MS = 16;
/** No edit animates for longer than this; longer edits reveal more characters per frame. */
const MAX_MS = 1500;
const MIN_MS = 160;
const MS_PER_CHAR = 12;

interface Run {
  uri: string;
  timer: NodeJS.Timeout;
  finish: () => void;
}

export class ClaudeCursor implements vscode.Disposable {
  /** Text that has not been "typed" yet. Collapsed so the line grows as the caret moves. */
  private readonly hidden = vscode.window.createTextEditorDecorationType({
    opacity: "0",
    textDecoration: "none; display: none",
    rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
  });
  private readonly caret = vscode.window.createTextEditorDecorationType({
    before: {
      contentText: "",
      border: `1px solid ${ACCENT}`,
      margin: "0 -1px 0 -1px",
      textDecoration: "none; position: relative; z-index: 1",
    },
    after: {
      contentText: "Claude",
      color: "#ffffff",
      backgroundColor: ACCENT,
      fontWeight: "600",
      textDecoration:
        "none; position: absolute; transform: translateY(-100%); font-size: 10px; line-height: 14px; padding: 0 5px; border-radius: 3px 3px 3px 0; white-space: nowrap; pointer-events: none; z-index: 2",
    },
    rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
  });
  private readonly typed = vscode.window.createTextEditorDecorationType({
    backgroundColor: `${ACCENT}26`,
    rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
  });
  private readonly flash = vscode.window.createTextEditorDecorationType({
    backgroundColor: `${ACCENT}1f`,
    isWholeLine: true,
    overviewRulerColor: ACCENT,
    overviewRulerLane: vscode.OverviewRulerLane.Right,
  });
  private readonly runs = new Map<string, Run>();
  private readonly flashTimers = new Map<string, NodeJS.Timeout>();
  private lastUserScroll = 0;
  private lastOwnReveal = 0;
  private readonly subs: vscode.Disposable[] = [];

  constructor() {
    this.subs.push(
      vscode.window.onDidChangeTextEditorVisibleRanges(() => {
        // Our own reveals fire this too; anything else is the user scrolling.
        if (Date.now() - this.lastOwnReveal > 250) this.lastUserScroll = Date.now();
      }),
    );
  }

  /**
   * Scrolls to a range unless the user scrolled in the last two seconds.
   * `revealRange` also scrolls sideways, which matters on long JSX lines.
   */
  follow(editor: vscode.TextEditor, range: vscode.Range, force = false): void {
    if (!force && Date.now() - this.lastUserScroll < 2000) return;
    this.lastOwnReveal = Date.now();
    editor.revealRange(range, vscode.TextEditorRevealType.Default);
  }

  /** Tints whole lines for a moment: "this is what is about to change". */
  highlight(doc: vscode.TextDocument, startLine: number, endLine: number, ms = 1400): void {
    const key = doc.uri.toString();
    const range = new vscode.Range(clampLine(doc, startLine - 1), 0, clampLine(doc, endLine - 1), 0);
    for (const editor of editorsOf(doc)) editor.setDecorations(this.flash, [range]);
    clearTimeout(this.flashTimers.get(key));
    this.flashTimers.set(
      key,
      setTimeout(() => {
        for (const editor of editorsOf(doc)) editor.setDecorations(this.flash, []);
        this.flashTimers.delete(key);
      }, ms),
    );
  }

  /** Replays `length` characters inserted at `offset` as typing. */
  play(doc: vscode.TextDocument, offset: number, length: number): void {
    const key = doc.uri.toString();
    // A newer edit to the same file takes over: finish the old replay at once.
    this.runs.get(key)?.finish();
    this.clearFlash(doc);

    const version = doc.version;
    const started = Date.now();
    const duration = length === 0 ? 420 : Math.min(MAX_MS, Math.max(MIN_MS, length * MS_PER_CHAR));
    const at = (n: number): vscode.Position => doc.positionAt(offset + n);

    let followedAt = 0;
    const paint = (shown: number, done: boolean): void => {
      const editors = editorsOf(doc);
      const caretPos = at(shown);
      const follow = !done && Date.now() - followedAt > 90;
      if (follow) followedAt = Date.now();
      for (const editor of editors) {
        editor.setDecorations(this.hidden, done || shown >= length ? [] : [new vscode.Range(caretPos, at(length))]);
        editor.setDecorations(this.caret, done ? [] : [new vscode.Range(caretPos, caretPos)]);
        editor.setDecorations(this.typed, shown > 0 ? [new vscode.Range(at(0), caretPos)] : []);
        if (follow) this.follow(editor, new vscode.Range(caretPos, caretPos));
      }
    };

    const finish = (): void => {
      clearInterval(run.timer);
      if (this.runs.get(key) === run) this.runs.delete(key);
      const editors = editorsOf(doc);
      for (const editor of editors) {
        editor.setDecorations(this.hidden, []);
        editor.setDecorations(this.caret, []);
      }
      // Leave the "just typed" tint a little longer, then clear it.
      setTimeout(() => {
        if (!this.runs.has(key)) for (const editor of editorsOf(doc)) editor.setDecorations(this.typed, []);
      }, 700);
    };

    const run: Run = {
      uri: key,
      finish,
      timer: setInterval(() => {
        // The document moved on (user typed, another edit, undo): stop painting stale ranges.
        if (doc.version !== version) {
          finish();
          return;
        }
        const t = Math.min(1, (Date.now() - started) / duration);
        if (t >= 1) {
          paint(length, false);
          finish();
          return;
        }
        paint(Math.floor(length * t), false);
      }, FRAME_MS),
    };
    this.runs.set(key, run);
    paint(0, false);
  }

  private clearFlash(doc: vscode.TextDocument): void {
    const key = doc.uri.toString();
    clearTimeout(this.flashTimers.get(key));
    this.flashTimers.delete(key);
    for (const editor of editorsOf(doc)) editor.setDecorations(this.flash, []);
  }

  dispose(): void {
    for (const run of this.runs.values()) clearInterval(run.timer);
    for (const timer of this.flashTimers.values()) clearTimeout(timer);
    for (const d of [this.hidden, this.caret, this.typed, this.flash, ...this.subs]) d.dispose();
  }
}

function editorsOf(doc: vscode.TextDocument): vscode.TextEditor[] {
  return vscode.window.visibleTextEditors.filter((e) => e.document === doc);
}

function clampLine(doc: vscode.TextDocument, line: number): number {
  return Math.max(0, Math.min(doc.lineCount - 1, line));
}
