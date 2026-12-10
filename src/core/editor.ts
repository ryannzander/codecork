/** What the core needs from an editor. VS Code implements it; so does a plain-files port for tests. */
import type { Span } from "./edits";

export interface ApplyOptions {
  /** Text the span is expected to replace; the port refuses the edit when the buffer has moved on. */
  expect: string;
  /** Save after applying. False when the result does not parse. */
  save: boolean;
  /** Play the cursor animation over the inserted text. */
  animate: boolean;
  /** Shown beside the cursor and in the status bar. */
  label?: string;
}

export interface EditorPort {
  /** Absolute project root. */
  readonly root: string;
  /** Current text, including unsaved changes. Throws if the file does not exist. */
  read(file: string): Promise<string>;
  exists(file: string): Promise<boolean>;
  /** Open the file beside the preview and scroll to a line. Never steals keyboard focus. */
  reveal(file: string, line: number): Promise<void>;
  /** Bring a file up for the user because they should look at it: opens the code pane if it is closed. */
  present(file: string, line: number): Promise<void>;
  /** Tint lines for a moment. */
  highlight(file: string, startLine: number, endLine: number): Promise<void>;
  /** Replace one span as a single undo step. */
  apply(file: string, span: Span, opts: ApplyOptions): Promise<void>;
  create(file: string, text: string): Promise<void>;
  /** Delete a file this session created (undo of create). */
  remove(file: string): Promise<void>;
  /** Side-by-side diff between `before` and the current text. */
  showDiff(file: string, before: string): Promise<void>;
  /** One line in the status bar, or clear it. */
  status(text: string | null): void;
  /**
   * Someone else wrote the file on disk (the CLI's own Edit and Write tools do): what is on disk is now the truth,
   * so any unsaved text held for it is dropped, and the code pane shows the lines that changed.
   */
  changed?(file: string, line: number, lines: number, created?: boolean): void;
}

export class StaleEditError extends Error {
  constructor(file: string) {
    super(`${file} changed while the edit was being prepared`);
  }
}
