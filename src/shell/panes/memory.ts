/**
 * Memory: the notes Claude reads at the start of every chat. One list of the few files there are, one plain box to
 * edit the chosen one. Like settings, it saves as you type; there is no Save button to forget.
 */
import type { MemoryFile } from "../../host/services/memory";
import { debounce, h } from "../dom";
import { icons } from "../icons";
import { toast } from "../menu";
import type { PaneHandle, PaneView } from "../panes";
import { chatEvent } from "../rpc";
import { memory, sessionIcons } from "../session";
import { projectKey, save, saved, state } from "../store";
import { openFile } from "../workspace";

interface Buffer {
  text: string;
  /** What is on disk, as far as this window knows. */
  disk: string;
  mtime: number;
  exists: boolean;
  /** The file changed on disk while there were unsaved edits here. */
  conflict?: boolean;
  error?: string;
}

const PLACEHOLDER: Record<MemoryFile["kind"], string> = {
  project: "Nothing here yet.\n\nWrite what Claude should always know about this project: how to run it, what to leave alone, how you like things done.",
  local: "Nothing here yet.\n\nNotes for this project that are only yours: your own shortcuts, a local setup detail.",
  user: "Nothing here yet.\n\nWrite what Claude should know in every project: how you like to work, what to always or never do.",
  auto: "",
};

/** The open memory views, so closing a tab can wait for its last save. */
const open = new Set<MemoryView>();

class MemoryView implements PaneView {
  readonly el: HTMLElement;
  private files: MemoryFile[] = [];
  private readonly buffers = new Map<string, Buffer>();
  private current = saved<string>(projectKey("memory.file"), "project");
  private readonly list = h("div", { class: "memory-list", role: "tablist", "aria-label": "Memory files", "aria-orientation": "vertical" });
  private readonly title = h("div", { class: "memory-title" });
  private readonly where = h("div", { class: "memory-where" });
  private readonly status = h("div", { class: "memory-status", role: "status", "aria-live": "polite" });
  // Locked until the first file has been read (see lock()).
  private readonly text = h("textarea", { class: "memory-text", spellcheck: "false", "aria-label": "Memory file", readonly: "" });
  private readonly bar = h("div", { class: "memory-conflict", hidden: true });
  private readonly openBtn = h("button", { type: "button", class: "btn ghost", title: "Open this file in the editor", onclick: () => this.openInEditor() }, "Open as a file");
  private readonly offs: (() => void)[] = [];
  private saving = new Map<string, Promise<void>>();
  private disposed = false;
  private readonly later = debounce(() => void this.flush(), 700);

  constructor(private readonly pane: PaneHandle) {
    this.el = h(
      "div",
      { class: "memory" },
      h(
        "div",
        { class: "memory-side" },
        h("div", { class: "memory-intro" }, h("b", {}, "Memory"), h("span", {}, "What Claude reads at the start of every chat.")),
        this.list,
        h("div", { class: "memory-tip" }, "Tip: start a message with # to add a line to the project's memory."),
      ),
      h("div", { class: "memory-main" }, h("div", { class: "memory-head" }, h("div", { class: "memory-names" }, this.title, this.where), this.status, this.openBtn), this.bar, this.text),
    );
    this.text.addEventListener("input", () => {
      const b = this.buffers.get(this.current);
      if (!b) return;
      b.text = this.text.value;
      delete b.error;
      this.drawStatus();
      this.drawList();
      this.later();
    });
    this.text.addEventListener("blur", () => this.later.flush());
    this.text.addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
        this.later.cancel();
        void this.flush();
      }
    });
    // The agent may have written to one of these during its turn.
    this.offs.push(chatEvent.on((e) => e.type === "end" && void this.refresh()));
    open.add(this);
    void this.refresh();
  }

  focus(): void {
    this.text.focus({ preventScroll: true });
  }

  shown(): void {
    void this.refresh();
  }

  dispose(): void {
    this.disposed = true;
    this.later.cancel();
    void this.flush();
    for (const off of this.offs) off();
    open.delete(this);
  }

  private dirty(id: string): boolean {
    const b = this.buffers.get(id);
    return !!b && b.text !== b.disk;
  }

  /** Reads the list again, and the files nobody is in the middle of editing. */
  private async refresh(): Promise<void> {
    let files: MemoryFile[];
    try {
      files = await memory.list();
    } catch (err) {
      if (!this.disposed) this.fail((err as Error).message);
      return;
    }
    if (this.disposed) return;
    this.files = files;
    if (!files.some((f) => f.id === this.current)) this.current = files[0]?.id ?? "project";
    this.drawList();
    await this.load(this.current);
  }

  private fail(message: string): void {
    this.title.textContent = "Memory";
    this.where.textContent = "";
    this.status.textContent = message;
    this.status.className = "memory-status bad";
    this.text.disabled = true;
  }

  /** Fetches a file unless there are edits here that have not been saved; shows it if it is the chosen one. */
  private async load(id: string): Promise<void> {
    const have = this.buffers.get(id);
    if (!have || !this.dirty(id)) {
      try {
        const r = await memory.read(id);
        if (this.disposed) return;
        // Typed into while the read was on its way: the typing wins, and saving will notice if the file moved on.
        if (!this.dirty(id)) this.buffers.set(id, { text: r.text, disk: r.text, mtime: r.mtime, exists: r.exists });
      } catch (err) {
        if (this.disposed) return;
        this.buffers.set(id, { text: "", disk: "", mtime: 0, exists: false, error: (err as Error).message });
      }
    }
    if (id === this.current) this.show();
  }

  /** `byKeys`: chosen with the arrow keys, so the keyboard stays in the list to go on to the next one. */
  private select(id: string, byKeys = false): void {
    if (id === this.current) return;
    this.later.flush();
    this.current = id;
    save(projectKey("memory.file"), id);
    this.drawList();
    // The box must never show one file while typing goes to another: what is known of the new one is shown at
    // once, and a file not read yet is shown empty and locked until it has been.
    if (this.buffers.has(id)) this.show();
    else this.lock();
    void this.load(id).then(() => !byKeys && this.text.focus({ preventScroll: true }));
  }

  /** Nothing can be typed until the file has been read: typing into a box that is about to be filled would be lost. */
  private lock(): void {
    this.text.readOnly = true;
    this.text.value = "";
    this.text.placeholder = "";
    this.status.className = "memory-status";
    this.status.textContent = "";
  }

  private show(): void {
    const file = this.files.find((f) => f.id === this.current);
    const b = this.buffers.get(this.current);
    if (!file || !b) return;
    this.title.textContent = file.kind === "auto" ? file.title : `${file.title} memory`;
    this.where.textContent = file.where;
    this.where.title = file.about;
    this.text.disabled = false;
    this.text.readOnly = false;
    // Never under the caret: the box is only refilled when it shows something else.
    if (this.text.value !== b.text) this.text.value = b.text;
    this.text.placeholder = PLACEHOLDER[file.kind];
    this.openBtn.hidden = !(file.kind === "project" || file.kind === "local") || !b.exists;
    this.drawStatus();
  }

  private drawStatus(): void {
    const b = this.buffers.get(this.current);
    if (!b) return;
    const saving = this.saving.has(this.current);
    this.status.className = `memory-status${b.error ? " bad" : ""}`;
    this.status.textContent = b.error ? b.error : b.conflict ? "" : saving ? "Saving…" : this.dirty(this.current) ? "Not saved yet" : b.exists ? "Saved" : "Not created yet";
    this.bar.hidden = !b.conflict;
    if (b.conflict && !this.bar.childElementCount) {
      this.bar.append(
        h("span", {}, "This file changed on disk while you were editing it."),
        h("button", { type: "button", class: "btn", onclick: () => void this.resolve(false) }, "Use the one on disk"),
        h("button", { type: "button", class: "btn primary", onclick: () => void this.resolve(true) }, "Keep mine"),
      );
    }
    this.pane.setBadge([...this.buffers.keys()].some((id) => this.dirty(id)) ? "dirty" : null);
  }

  private drawList(): void {
    const inside = this.list.contains(document.activeElement);
    this.list.replaceChildren(
      ...this.files.map((f) =>
        h(
          "button",
          {
            type: "button",
            role: "tab",
            class: `memory-file${f.id === this.current ? " on" : ""}`,
            "aria-selected": String(f.id === this.current),
            "data-id": f.id,
            tabindex: f.id === this.current ? "0" : "-1",
            title: f.about,
            onclick: () => this.select(f.id),
          },
          h("i", { class: "ic", html: f.kind === "auto" ? icons.sparkle : f.kind === "user" ? icons.home : sessionIcons.memory }),
          h("span", { class: "text" }, h("span", { class: "label" }, f.title), h("span", { class: "detail" }, f.exists || this.buffers.get(f.id)?.exists ? f.where : "Not created yet")),
          this.dirty(f.id) ? h("i", { class: "memory-dot", title: "Not saved yet" }) : null,
        ),
      ),
    );
    if (inside) this.list.querySelector<HTMLElement>(".memory-file.on")?.focus();
    if (!this.list.onkeydown) {
      // Up and down move through the files, as in any list of tabs.
      this.list.onkeydown = (e) => {
        if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
        e.preventDefault();
        const at = this.files.findIndex((f) => f.id === this.current);
        const next = e.key === "Home" ? 0 : e.key === "End" ? this.files.length - 1 : (at + (e.key === "ArrowDown" ? 1 : -1) + this.files.length) % this.files.length;
        const id = this.files[next]?.id;
        if (id) {
          this.select(id, true);
          this.list.querySelector<HTMLElement>(`[data-id="${CSS.escape(id)}"]`)?.focus();
        }
      };
    }
  }

  /** Writes every file that has unsaved edits. Resolves when they are all on disk (or have said why not). */
  flush(): Promise<void> {
    const jobs = [...this.buffers.keys()].filter((id) => this.dirty(id) && !this.buffers.get(id)!.conflict).map((id) => this.write(id));
    return Promise.all(jobs).then(() => undefined);
  }

  private write(id: string, force = false): Promise<void> {
    const running = this.saving.get(id);
    // One write per file at a time; what was typed meanwhile goes out when it is back.
    if (running) return running.then(() => (this.dirty(id) ? this.write(id, force) : undefined));
    const b = this.buffers.get(id)!;
    const text = b.text;
    const job = memory
      .write(id, text, force ? undefined : b.mtime)
      .then(
        (r) => {
          if (r.conflict) {
            b.conflict = true;
            return;
          }
          b.disk = text;
          b.mtime = r.mtime;
          b.exists = true;
          delete b.error;
          delete b.conflict;
          const file = this.files.find((f) => f.id === id);
          if (file) file.exists = true;
        },
        (err: Error) => {
          b.error = `Not saved: ${err.message}`;
        },
      )
      .finally(() => {
        this.saving.delete(id);
        if (this.disposed) {
          if (b.error) toast(b.error, { bad: true });
          return;
        }
        this.drawList();
        if (id === this.current) {
          this.bar.replaceChildren();
          this.show();
        }
      });
    this.saving.set(id, job);
    this.drawStatus();
    return job;
  }

  private async resolve(mine: boolean): Promise<void> {
    const id = this.current;
    const b = this.buffers.get(id);
    if (!b) return;
    delete b.conflict;
    this.bar.replaceChildren();
    if (mine) await this.write(id, true);
    else {
      // Drop the edits: the next load takes what is on disk.
      b.text = b.disk;
      await this.load(id);
    }
    this.text.focus({ preventScroll: true });
  }

  private openInEditor(): void {
    const file = this.files.find((f) => f.id === this.current);
    if (!file) return;
    void this.flush().then(() => openFile(file.where));
  }
}

/** Asked before a memory tab closes: its last edits are written first. */
export async function closing(): Promise<boolean> {
  await Promise.all([...open].map((v) => v.flush()));
  return true;
}

export function create(_arg: string, pane: PaneHandle): PaneView {
  if (!state.project) return { el: h("div", { class: "pane-missing" }, "Open a project to see its memory.") };
  return new MemoryView(pane);
}
