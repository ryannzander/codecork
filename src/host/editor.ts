/**
 * The app's EditorPort: edits go straight to disk, and the code pane hears
 * about each one so it can show the file and tint what changed.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { StaleEditError, type ApplyOptions, type EditorPort } from "../core/editor";
import { applySpan, lineOf, type Span } from "../core/edits";

export type EditorEmit = (name: string, data: unknown) => void;

export class AppEditor implements EditorPort {
  /** Text that failed the syntax gate and has not been written, per file. */
  private readonly dirty = new Map<string, string>();

  constructor(
    readonly root: string,
    private readonly emit: EditorEmit,
  ) {}

  /** Absolute path for a project-relative file; null when it would leave the project. */
  abs(file: string): string | null {
    const full = path.resolve(this.root, file);
    const rel = path.relative(this.root, full);
    return rel.startsWith("..") || path.isAbsolute(rel) ? null : full;
  }

  private must(file: string): string {
    const full = this.abs(file);
    if (!full) throw new Error(`${file} is outside the project`);
    return full;
  }

  async read(file: string): Promise<string> {
    return this.dirty.get(file) ?? (await fs.readFile(this.must(file), "utf8"));
  }

  async exists(file: string): Promise<boolean> {
    const full = this.abs(file);
    if (!full) return false;
    return fs.stat(full).then((s) => s.isFile(), () => false);
  }

  /** The user saved the file themselves: whatever the agent left unsaved is gone. */
  saved(file: string): void {
    this.dirty.delete(file);
  }

  async reveal(file: string, line: number): Promise<void> {
    this.emit("reveal", { file, line });
  }

  async present(file: string, line: number): Promise<void> {
    this.emit("present", { file, line });
  }

  async highlight(file: string, startLine: number, endLine: number): Promise<void> {
    this.emit("highlight", { file, start: startLine, end: endLine });
  }

  async apply(file: string, span: Span, opts: ApplyOptions): Promise<void> {
    const text = await this.read(file);
    if (text.slice(span.start, span.end) !== opts.expect) throw new StaleEditError(file);
    const next = applySpan(text, span);
    if (opts.save) {
      this.dirty.delete(file);
      await fs.writeFile(this.must(file), next);
    } else {
      this.dirty.set(file, next);
    }
    const line = lineOf(next, span.start);
    const lines = span.text.split("\n").length;
    this.emit("changed", { file, line, lines, label: opts.label, text: opts.save ? undefined : next });
  }

  async create(file: string, text: string): Promise<void> {
    const full = this.must(file);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, text, { flag: "wx" });
    this.emit("changed", { file, line: 1, lines: text.split("\n").length, created: true });
  }

  async remove(file: string): Promise<void> {
    this.dirty.delete(file);
    await fs.rm(this.must(file), { force: true });
    this.emit("removed", { file });
  }

  async showDiff(file: string, before: string): Promise<void> {
    this.emit("diff", { file, before });
  }

  status(text: string | null): void {
    this.emit("status", { text });
  }
}
