/**
 * The app's EditorPort: edits go straight to disk, and the code pane hears
 * about each one so it can show the file and tint what changed.
 */
import { lstatSync, realpathSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { StaleEditError, type ApplyOptions, type EditorPort } from "../core/editor";
import { applySpan, lineOf, type Span } from "../core/edits";

export type EditorEmit = (name: string, data: unknown) => void;

function within(root: string, full: string): boolean {
  // Windows compares paths with leading slashes trimmed, so a network path spelled like the project folder would pass for it.
  if (path.parse(root).root.toLowerCase() !== path.parse(full).root.toLowerCase()) return false;
  const rel = path.relative(root, full);
  // A name may begin with two dots ("..notes"); only ".." as a whole step leads out.
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isLink(file: string): boolean {
  try {
    return lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

export class AppEditor implements EditorPort {
  /** Text that failed the syntax gate and has not been written, per file. */
  private readonly dirty = new Map<string, string>();

  constructor(
    readonly root: string,
    private readonly emit: EditorEmit,
  ) {}

  /** Absolute path for a project-relative file; null when it would leave the project. */
  abs(file: string): string | null {
    if (typeof file !== "string" || file.includes("\0")) return null;
    const full = path.resolve(this.root, file);
    return within(this.root, full) ? full : null;
  }

  /** The path for reading or writing: inside the project by name, and still inside once links are followed. */
  private must(file: string): string {
    const full = this.abs(file);
    if (!full || !this.staysInside(full)) throw new Error(`${file} is outside the project`);
    return full;
  }

  /** False when a link along the path leads out of the project. Checked from the deepest part that exists, as a write would follow it. */
  private staysInside(full: string): boolean {
    let root: string;
    try {
      root = realpathSync(this.root);
    } catch {
      // The project folder itself is gone: the read or write that follows will say so.
      return true;
    }
    let probe = full;
    for (;;) {
      try {
        return within(root, realpathSync(probe));
      } catch {
        // A link to nowhere would be followed by a write; a plain gap in the path is fine.
        if (isLink(probe)) return false;
        const parent = path.dirname(probe);
        if (parent === probe || probe === this.root) return true;
        probe = parent;
      }
    }
  }

  async read(file: string): Promise<string> {
    return this.dirty.get(file) ?? (await fs.readFile(this.must(file), "utf8"));
  }

  async exists(file: string): Promise<boolean> {
    const full = this.abs(file);
    if (!full || !this.staysInside(full)) return false;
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

  /** The CLI's own tools wrote the file: disk is the truth now, and the code pane hears about it like any other edit. */
  changed(file: string, line: number, lines: number, created?: boolean): void {
    if (!this.abs(file)) return;
    this.dirty.delete(file);
    this.emit("changed", { file, line, lines, label: "Claude", ...(created ? { created: true } : {}) });
  }
}
