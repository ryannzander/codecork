/** EditorPort on top of VS Code: real buffers, one undo step per edit, the cursor replay. */
import * as path from "node:path";
import * as vscode from "vscode";
import { StaleEditError, type ApplyOptions, type EditorPort } from "../core/editor";
import type { Span } from "../core/edits";
import { syntaxError } from "../core/parse";
import type { ClaudeCursor } from "./cursor";

export const BEFORE_SCHEME = "codecork-before";

export class VsCodeEditor implements EditorPort, vscode.TextDocumentContentProvider, vscode.Disposable {
  /** Files Claude has edited this session; an undo in one of them is saved so the preview follows. */
  private readonly touched = new Set<string>();
  private readonly before = new Map<string, string>();
  private readonly changed = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.changed.event;
  private readonly subs: vscode.Disposable[] = [];
  private applying = 0;

  constructor(
    readonly root: string,
    private readonly cursor: ClaudeCursor,
    private readonly statusItem: vscode.StatusBarItem,
    /** Column of the preview panel, so files open beside it and not on top of it. */
    private readonly previewColumn: () => vscode.ViewColumn | undefined,
  ) {
    this.subs.push(
      vscode.workspace.registerTextDocumentContentProvider(BEFORE_SCHEME, this),
      vscode.workspace.onDidChangeTextDocument((e) => this.onUserUndo(e)),
    );
  }

  private uri(file: string): vscode.Uri {
    return vscode.Uri.file(path.join(this.root, file));
  }

  private open(file: string): Thenable<vscode.TextDocument> {
    return vscode.workspace.openTextDocument(this.uri(file));
  }

  async read(file: string): Promise<string> {
    return (await this.open(file)).getText();
  }

  async exists(file: string): Promise<boolean> {
    return vscode.workspace.fs.stat(this.uri(file)).then(() => true, () => false);
  }

  /** Shows the document without taking focus from wherever the user is (usually the preview). */
  private async show(doc: vscode.TextDocument): Promise<vscode.TextEditor> {
    const visible = vscode.window.visibleTextEditors.find((e) => e.document === doc);
    if (visible) return visible;
    const preview = this.previewColumn();
    const column =
      vscode.window.visibleTextEditors.find((e) => e.viewColumn !== undefined && e.viewColumn !== preview)?.viewColumn ??
      (preview === vscode.ViewColumn.One ? vscode.ViewColumn.Two : vscode.ViewColumn.One);
    return vscode.window.showTextDocument(doc, { viewColumn: column, preserveFocus: true, preview: false });
  }

  async reveal(file: string, line: number): Promise<void> {
    const doc = await this.open(file);
    const editor = await this.show(doc);
    const pos = new vscode.Position(Math.max(0, Math.min(doc.lineCount - 1, line - 1)), 0);
    // Centre the line when it is off screen; leave the view alone when it is not.
    if (!editor.visibleRanges.some((v) => v.contains(pos))) this.cursor.follow(editor, new vscode.Range(pos, pos));
  }

  async highlight(file: string, startLine: number, endLine: number): Promise<void> {
    const doc = await this.open(file);
    await this.show(doc);
    this.cursor.highlight(doc, startLine, endLine);
  }

  async apply(file: string, span: Span, opts: ApplyOptions): Promise<void> {
    const doc = await this.open(file);
    const range = new vscode.Range(doc.positionAt(span.start), doc.positionAt(span.end));
    if (doc.getText(range) !== opts.expect) throw new StaleEditError(file);

    // A WorkspaceEdit is one undo step and leaves the user's own selection alone.
    const edit = new vscode.WorkspaceEdit();
    edit.replace(doc.uri, range, span.text);
    this.applying++;
    try {
      if (!(await vscode.workspace.applyEdit(edit))) throw new StaleEditError(file);
    } finally {
      this.applying--;
    }
    this.touched.add(doc.uri.toString());

    if (opts.animate) {
      await this.show(doc);
      this.cursor.play(doc, span.start, span.text.length);
    }
    if (opts.save) await doc.save();
  }

  async create(file: string, text: string): Promise<void> {
    const uri = this.uri(file);
    await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(uri.fsPath)));
    await vscode.workspace.fs.writeFile(uri, Buffer.from(text, "utf8"));
    const doc = await vscode.workspace.openTextDocument(uri);
    await this.show(doc);
    this.cursor.play(doc, 0, Math.min(text.length, 4000));
    this.touched.add(uri.toString());
  }

  async remove(file: string): Promise<void> {
    await vscode.workspace.fs.delete(this.uri(file), { useTrash: false });
  }

  async showDiff(file: string, before: string): Promise<void> {
    const uri = this.uri(file);
    const left = uri.with({ scheme: BEFORE_SCHEME });
    this.before.set(left.toString(), before);
    this.changed.fire(left);
    await vscode.commands.executeCommand("vscode.diff", left, uri, `${path.basename(file)} (before ↔ Claude)`, { preview: true, preserveFocus: true });
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.before.get(uri.toString()) ?? "";
  }

  status(text: string | null): void {
    if (text) {
      this.statusItem.text = `$(sparkle) ${text}`;
      this.statusItem.show();
    } else {
      this.statusItem.hide();
    }
  }

  /**
   * Cmd/Ctrl+Z in the editor reverts Claude's edit in the buffer only. Save it
   * (when it parses) so the preview reverts too: one undo, fully undone.
   */
  private onUserUndo(e: vscode.TextDocumentChangeEvent): void {
    if (this.applying > 0 || e.contentChanges.length === 0) return;
    if (e.reason !== vscode.TextDocumentChangeReason.Undo && e.reason !== vscode.TextDocumentChangeReason.Redo) return;
    const doc = e.document;
    if (!this.touched.has(doc.uri.toString()) || !doc.isDirty) return;
    if (syntaxError(doc.uri.fsPath, doc.getText()) === null) void doc.save();
  }

  dispose(): void {
    for (const s of this.subs) s.dispose();
    this.changed.dispose();
  }
}
