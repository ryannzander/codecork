/** EditorPort over plain files: the headless host and the tests use it in place of VS Code. */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { StaleEditError, type ApplyOptions, type EditorPort } from "./editor";
import { applySpan, type Span } from "./edits";

export class FsEditor implements EditorPort {
  /** Unsaved text per file, mirroring an editor buffer that failed the syntax gate. */
  private readonly dirty = new Map<string, string>();
  readonly events: string[] = [];

  constructor(
    readonly root: string,
    private readonly log: (line: string) => void = () => undefined,
  ) {}

  private abs(file: string): string {
    return path.join(this.root, file);
  }

  async read(file: string): Promise<string> {
    return this.dirty.get(file) ?? (await fs.readFile(this.abs(file), "utf8"));
  }

  async exists(file: string): Promise<boolean> {
    return fs.access(this.abs(file)).then(() => true, () => false);
  }

  async reveal(file: string, line: number): Promise<void> {
    this.note(`reveal ${file}:${line}`);
  }

  async present(file: string, line: number): Promise<void> {
    this.note(`present ${file}:${line}`);
  }

  async highlight(file: string, startLine: number, endLine: number): Promise<void> {
    this.note(`highlight ${file}:${startLine}-${endLine}`);
  }

  async apply(file: string, span: Span, opts: ApplyOptions): Promise<void> {
    const text = await this.read(file);
    if (text.slice(span.start, span.end) !== opts.expect) throw new StaleEditError(file);
    const next = applySpan(text, span);
    if (opts.save) {
      this.dirty.delete(file);
      await fs.writeFile(this.abs(file), next);
    } else {
      this.dirty.set(file, next);
    }
    this.note(`apply ${file} @${span.start} -${span.end - span.start} +${span.text.length}${opts.save ? " saved" : " UNSAVED"}`);
  }

  async create(file: string, text: string): Promise<void> {
    await fs.mkdir(path.dirname(this.abs(file)), { recursive: true });
    await fs.writeFile(this.abs(file), text, { flag: "wx" });
    this.note(`create ${file}`);
  }

  async remove(file: string): Promise<void> {
    await fs.rm(this.abs(file), { force: true });
    this.note(`remove ${file}`);
  }

  async showDiff(file: string): Promise<void> {
    this.note(`diff ${file}`);
  }

  status(text: string | null): void {
    if (text) this.note(`status ${text}`);
  }

  changed(file: string, line: number, lines: number, created?: boolean): void {
    this.dirty.delete(file);
    this.note(`${created ? "created" : "changed"} ${file}:${line} +${lines}`);
  }

  private note(line: string): void {
    this.events.push(line);
    this.log(line);
  }
}
