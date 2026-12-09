/**
 * The loop: an overlay message comes in, Claude decides the edit, the editor
 * port applies it, the overlay hears how it went. No VS Code imports here.
 */
import * as path from "node:path";
import { ClaudePool, type Kind } from "./claude/pool";
import type { AssistantBlock, ClaudeMessage, ClaudeOptions, ClaudeProcess, ContentBlock } from "./claude/process";
import { QUICK_SYSTEM, parseQuickReply, quickPrompt, type QuickFile } from "./claude/quick";
import { StaleEditError, type EditorPort } from "./editor";
import { applySpan, classOnly, lineOf, locate, minimal, reindent } from "./edits";
import { McpServer, SERVER_NAME, TOOLS, type ToolResult } from "./mcp";
import { syntaxError } from "./parse";
import type { ElementInfo, HostMessage, Modifier, OverlayMessage, TaskMode, TaskState } from "./protocol";
import { elementAt, excerpt, tagLine } from "./snippet";
import { parseStamp } from "../stamp/transform";

export interface Settings {
  claudeCommand: string;
  quickModel: string;
  fullModel: string;
  quickCrop: boolean;
  modifier: Modifier;
  subscriptionOnly: boolean;
  /** Extra lines for the system prompts, e.g. the project's Tailwind theme. */
  projectContext?: string;
}

export interface TaskHost {
  editor: EditorPort;
  /** Broadcast to every connected overlay. */
  send(msg: HostMessage): void;
  log(line: string): void;
  settings(): Settings;
  /** Directory for temp files handed to the CLI. */
  scratch: string;
  /** The preview loaded or navigated. */
  page?(url: string, stamped: boolean): void;
}

type TaskMessage = Extract<OverlayMessage, { type: "task" }>;

interface AppliedEdit {
  file: string;
  start: number;
  removed: string;
  inserted: string;
}

interface Task {
  id: string;
  prompt: string;
  mode: TaskMode;
  startedAt: number;
  edits: AppliedEdit[];
  created: string[];
  /** Text of each file before this task first touched it. */
  baseline: Map<string, string>;
  proc?: ClaudeProcess;
  state: TaskState;
}

type EditOutcome = { ok: true; file: string; line: number; saved: boolean; syntax?: string; changed: boolean } | { ok: false; message: string };

const FULL_SYSTEM = `You are running inside CodeCork, a visual editor in VS Code. The user circled part of their running Next.js (App Router, Tailwind CSS) app in a live preview and typed a change. Nobody is at the keyboard to answer questions: decide and act.

How to work here:
- Change files only with the mcp__${SERVER_NAME}__edit and mcp__${SERVER_NAME}__create_file tools. Each edit is typed into the user's editor with a visible cursor, and the preview hot-reloads when the file is saved.
- A file is saved only when it parses. Make each edit leave its file syntactically valid. If an edit reports that the file was not saved, fix it with your next edit.
- Find the code with Read, Grep and Glob before editing. The stamps in the request (file:line:col) point at the exact JSX.
- Keep the change as small as the request allows and match the project's existing patterns and Tailwind usage.
- You cannot run commands or install packages. If the change needs one, make the code change and say which command to run.
- Finish with one short sentence saying what you changed.`;

const QUICK_TIMEOUT = 30_000;
const FULL_TIMEOUT = 10 * 60_000;
const MAX_QUICK_FILES = 3;

export class TaskManager {
  private readonly mcp = new McpServer();
  private pool!: ClaudePool;
  private readonly active = new Map<string, Task>();
  private readonly finished: Task[] = [];
  private readonly fileLocks = new Map<string, Promise<unknown>>();
  private disposed = false;

  constructor(private readonly host: TaskHost) {}

  async start(): Promise<void> {
    await this.mcp.start();
    this.pool = new ClaudePool((kind) => this.processOptions(kind), this.host.log);
    this.pool.warm();
  }

  dispose(): void {
    this.disposed = true;
    this.pool?.dispose();
    void this.mcp.stop();
  }

  /** Call after settings change so new processes pick them up. */
  refresh(): void {
    this.pool.refresh();
    this.pool.warm();
  }

  greeting(): HostMessage[] {
    const s = this.host.settings();
    return [{ type: "config", modifier: s.modifier, quickCrop: s.quickCrop }];
  }

  get busy(): number {
    return this.active.size;
  }

  onMessage(msg: OverlayMessage): void {
    switch (msg.type) {
      case "hello":
        this.pool.warm();
        this.host.page?.(msg.url, msg.stamped);
        break;
      case "prefetch":
        this.prefetch(msg.srcs);
        break;
      case "task":
        void this.run(msg);
        break;
      case "undo":
        void this.undoLast();
        break;
      case "cancel":
        break;
    }
  }

  // ---- prefetch -----------------------------------------------------------

  /** The user has circled something and is typing: load its files and make sure a process is booted. */
  private prefetch(srcs: string[]): void {
    this.pool.warm();
    for (const src of srcs) {
      const stamp = parseStamp(src);
      if (stamp) void this.host.editor.read(stamp.file).catch(() => undefined);
    }
  }

  // ---- task lifecycle -------------------------------------------------------

  private async run(msg: TaskMessage): Promise<void> {
    const task: Task = {
      id: msg.id,
      prompt: msg.prompt,
      mode: msg.mode,
      startedAt: Date.now(),
      edits: [],
      created: [],
      baseline: new Map(),
      state: "thinking",
    };
    this.active.set(task.id, task);
    this.setState(task, "thinking");
    this.host.log(`task ${task.id} ${task.mode}: "${task.prompt}" on ${msg.target.use ?? msg.target.src ?? `<${msg.target.tag}> (unstamped)`}`);

    // Something moves in the editor right away: jump to the code behind the circle.
    const focus = parseStamp(msg.target.use ?? msg.target.src ?? msg.ancestors[0] ?? "");
    if (focus) void this.pointAt(focus.file, focus.line, focus.col);

    try {
      if (task.mode === "quick") {
        const escalation = await this.runQuick(task, msg);
        if (escalation !== null) {
          this.host.log(`task ${task.id}: quick path handed over to full (${escalation})`);
          task.mode = "full";
          await this.runFull(task, msg);
        }
      } else {
        await this.runFull(task, msg);
      }
      this.host.log(`task ${task.id} done in ${Date.now() - task.startedAt} ms, ${task.edits.length} edit(s)`);
      this.setState(task, "done");
    } catch (err) {
      const message = (err as Error).message || String(err);
      this.host.log(`task ${task.id} failed: ${message}`);
      this.setState(task, "failed", message.slice(0, 140));
    } finally {
      task.proc?.kill();
      this.active.delete(task.id);
      if (task.edits.length || task.created.length) {
        this.finished.push(task);
        if (this.finished.length > 50) this.finished.shift();
      }
      this.host.editor.status(this.statusLine());
    }
  }

  private setState(task: Task, state: TaskState, detail?: string): void {
    task.state = state;
    this.host.send({ type: "status", id: task.id, state, detail });
    this.host.editor.status(this.statusLine(state === "editing" ? detail : undefined));
  }

  private statusLine(editing?: string): string | null {
    if (editing) return `Claude · editing ${editing}`;
    const n = this.active.size;
    if (n === 0) return null;
    return n === 1 ? "Claude · thinking" : `Claude · ${n} tasks`;
  }

  private async pointAt(file: string, line: number, col: number): Promise<void> {
    try {
      const text = await this.host.editor.read(file);
      const el = elementAt(file, text, line, col);
      await this.host.editor.reveal(file, line);
      await this.host.editor.highlight(file, el?.startLine ?? line, Math.min(el?.endLine ?? line, line + 30));
    } catch {
      // The stamp may be stale; the task itself will report a real problem.
    }
  }

  // ---- quick path -----------------------------------------------------------

  /** Returns null when done, or a reason to escalate to the full path. */
  private async runQuick(task: Task, msg: TaskMessage): Promise<string | null> {
    const { files, focusLines } = await this.gather(msg);
    if (files.length === 0) return "no source location for the circled element";

    const { proc } = this.pool.take("quick");
    task.proc = proc;
    const content: ContentBlock[] = [{ type: "text", text: quickPrompt({ prompt: msg.prompt, target: msg.target, parts: msg.parts, files, url: msg.url }) }];
    const image = imageBlock(msg);
    if (image && this.host.settings().quickCrop) content.push(image);

    let text = await this.ask(proc, content, QUICK_TIMEOUT);
    this.host.log(`task ${task.id}: reply after ${Date.now() - task.startedAt} ms`);

    for (let attempt = 0; ; attempt++) {
      const reply = parseQuickReply(text);
      if (reply.kind === "escalate") return reply.reason;
      let problem: string | null = reply.kind === "invalid" ? reply.reason : null;
      if (reply.kind === "edits") {
        const shown = new Set(files.map((f) => f.path));
        for (const edit of reply.edits) {
          if (!shown.has(normalize(edit.path))) {
            problem = `${edit.path} was not one of the files shown`;
            break;
          }
          const out = await this.replace(task, edit.path, edit.old, edit.new, { nearLine: focusLines.get(normalize(edit.path)), requireValid: true });
          if (!out.ok) {
            problem = out.message;
            break;
          }
        }
      }
      if (problem === null) return null;
      if (attempt >= 1) return `could not apply the quick edit: ${problem}`;
      this.host.log(`task ${task.id}: retrying quick edit (${problem})`);
      text = await this.ask(proc, [{ type: "text", text: `That could not be applied: ${problem}. Reply again with corrected <edit> blocks only.` }], QUICK_TIMEOUT);
    }
  }

  /** Reads the code behind the circled element(s) for the quick prompt. */
  private async gather(msg: TaskMessage): Promise<{ files: QuickFile[]; focusLines: Map<string, number> }> {
    const wanted: { stamp: string; role: (line: number, tag: string) => string }[] = [];
    const add = (el: ElementInfo, what: string): void => {
      if (el.use) wanted.push({ stamp: el.use, role: (l, t) => `uses the component that renders ${what} (line ${l}: ${t})` });
      if (el.src) wanted.push({ stamp: el.src, role: (l, t) => `${el.use ? "defines the component behind" : el.inherited ? "contains" : "renders"} ${what} (line ${l}: ${t})` });
    };
    add(msg.target, "the circled element");
    for (const part of msg.parts) add(part, "a circled element");
    if (wanted.length === 0 && msg.ancestors[0]) {
      wanted.push({ stamp: msg.ancestors[0], role: (l, t) => `contains the circled element (line ${l}: ${t})` });
    }

    const files: QuickFile[] = [];
    const focusLines = new Map<string, number>();
    for (const w of wanted) {
      const stamp = parseStamp(w.stamp);
      if (!stamp || focusLines.has(stamp.file)) continue;
      if (files.length >= MAX_QUICK_FILES) break;
      let text: string;
      try {
        text = await this.host.editor.read(stamp.file);
      } catch {
        continue;
      }
      const el = elementAt(stamp.file, text, stamp.line, stamp.col);
      const ex = excerpt(text, el ?? { startLine: stamp.line, endLine: stamp.line });
      focusLines.set(stamp.file, stamp.line);
      files.push({ path: stamp.file, code: ex.code, fromLine: ex.fromLine, toLine: ex.toLine, totalLines: ex.totalLines, role: w.role(stamp.line, tagLine(text, stamp.line).slice(0, 80)) });
    }
    return { files, focusLines };
  }

  /** Sends one user turn and resolves with the assistant's text. */
  private ask(proc: ClaudeProcess, content: ContentBlock[], timeout: number): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const done = (fn: () => void): void => {
        clearTimeout(timer);
        proc.off("message", onMessage);
        proc.off("exit", onExit);
        fn();
      };
      const onMessage = (m: ClaudeMessage): void => {
        if (m.type === "assistant") {
          const text = textOf(m.message?.content);
          // The CLI emits each finished content block; the text block is the whole answer.
          if (text) done(() => resolve(text));
        } else if (m.type === "result") {
          done(() => (m.is_error ? reject(new Error(claudeError(String(m.result ?? m.subtype ?? "error")))) : resolve(String(m.result ?? ""))));
        }
      };
      const onExit = (_code: number | null, stderr: string): void => done(() => reject(new Error(claudeError(stderr))));
      const timer = setTimeout(() => done(() => reject(new Error("Claude did not answer in time"))), timeout);
      proc.on("message", onMessage);
      proc.on("exit", onExit);
      try {
        proc.send(content);
      } catch (err) {
        done(() => reject(err as Error));
      }
    });
  }

  // ---- full path ------------------------------------------------------------

  private async runFull(task: Task, msg: TaskMessage): Promise<void> {
    task.proc?.kill();
    const { proc, tag: session } = this.pool.take("full");
    task.proc = proc;
    this.mcp.bind(session, (name, args) => this.tool(task, name, args));

    const lines = [`Change requested: ${msg.prompt}`, "", `Page: ${msg.url}`, `Circled element: ${fullDescribe(msg.target)}`];
    if (msg.parts.length) {
      lines.push("Circled elements inside it:");
      for (const p of msg.parts) lines.push(`- ${fullDescribe(p)}`);
    }
    if (msg.ancestors.length) lines.push(`Enclosing elements, nearest first: ${msg.ancestors.join(", ")}`);
    lines.push("", "Markup of the circled element as rendered:", msg.target.html);
    const content: ContentBlock[] = [{ type: "text", text: lines.join("\n") }];
    const image = imageBlock(msg);
    if (image) content.push({ type: "text", text: "Screenshot of the circled element:" }, image);

    try {
      await new Promise<void>((resolve, reject) => {
        const done = (fn: () => void): void => {
          clearTimeout(timer);
          proc.off("message", onMessage);
          proc.off("exit", onExit);
          fn();
        };
        const onMessage = (m: ClaudeMessage): void => {
          if (m.type !== "result") return;
          if (m.is_error) done(() => reject(new Error(claudeError(String(m.result ?? m.subtype ?? "error")))));
          else {
            this.host.log(`task ${task.id}: ${String(m.result ?? "").slice(0, 300)}`);
            done(resolve);
          }
        };
        const onExit = (_code: number | null, stderr: string): void => done(() => reject(new Error(claudeError(stderr))));
        const timer = setTimeout(() => done(() => reject(new Error("the task ran out of time"))), FULL_TIMEOUT);
        proc.on("message", onMessage);
        proc.on("exit", onExit);
        proc.send(content);
      });
    } finally {
      this.mcp.close(session);
    }
    const broken = [...task.baseline.keys()].filter((f) => task.edits.some((e) => e.file === f));
    for (const file of broken) {
      const err = await this.host.editor.read(file).then((t) => syntaxError(file, t), () => null);
      if (err) throw new Error(`${path.basename(file)} was left unsaved: ${err}`);
    }
  }

  private async tool(task: Task, name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const editor = this.host.editor;
    const file = typeof args.path === "string" ? this.resolve(args.path) : null;
    if (!file) return { text: "`path` must be a file inside the project.", isError: true };
    switch (name) {
      case "open_file":
        if (!(await editor.exists(file))) return { text: `${file} does not exist.`, isError: true };
        await editor.reveal(file, int(args.line) ?? 1);
        return { text: `Opened ${file}.` };
      case "highlight": {
        const start = int(args.start_line) ?? 1;
        await editor.reveal(file, start);
        await editor.highlight(file, start, int(args.end_line) ?? start);
        return { text: `Highlighted ${file}:${start}.` };
      }
      case "edit": {
        this.setState(task, "editing", path.basename(file));
        const out = await this.replace(task, file, String(args.old_text ?? ""), String(args.new_text ?? ""), { nearLine: int(args.near_line), requireValid: false });
        if (!out.ok) return { text: out.message, isError: true };
        if (!out.changed) return { text: `${file} already reads that way; nothing changed.` };
        return {
          text: out.saved
            ? `Edited ${file} at line ${out.line} and saved.`
            : `Edited ${file} at line ${out.line}, but it was NOT saved because the file no longer parses: ${out.syntax}. Fix it with another edit.`,
        };
      }
      case "create_file": {
        if (await editor.exists(file)) return { text: `${file} already exists. Use edit to change it.`, isError: true };
        const text = String(args.text ?? "");
        const err = syntaxError(file, text);
        if (err) return { text: `Not created: the contents do not parse (${err}).`, isError: true };
        this.setState(task, "editing", path.basename(file));
        await editor.create(file, text);
        task.created.push(file);
        return { text: `Created ${file}.` };
      }
      case "show_diff": {
        const before = task.baseline.get(file);
        if (before === undefined) return { text: `No changes to ${file} in this task.` };
        await editor.showDiff(file, before);
        return { text: `Showing the diff for ${file}.` };
      }
    }
    return { text: `Unknown tool: ${name}`, isError: true };
  }

  // ---- applying edits -------------------------------------------------------

  /** Replaces `old` with `replacement` in `file` as one minimal, undoable edit. */
  private replace(task: Task, rawFile: string, old: string, replacement: string, opts: { nearLine?: number; requireValid: boolean }): Promise<EditOutcome> {
    const file = this.resolve(rawFile);
    if (!file) return Promise.resolve({ ok: false, message: `${rawFile} is outside the project` });
    return this.locked(file, async () => {
      for (let attempt = 0; ; attempt++) {
        let text: string;
        try {
          text = await this.host.editor.read(file);
        } catch {
          return { ok: false, message: `${file} does not exist` };
        }
        // Models write \n; keep a CRLF file CRLF.
        if (text.includes("\r\n")) {
          old = old.replace(/\r?\n/g, "\r\n");
          replacement = replacement.replace(/\r?\n/g, "\r\n");
        }
        const found = locate(text, old, opts.nearLine);
        if (!found.ok) {
          return {
            ok: false,
            message:
              found.reason === "ambiguous"
                ? `old text matches ${found.count} places in ${file}; include more surrounding text`
                : `old text was not found in ${file}; copy it exactly from the file`,
          };
        }
        const exact = text.slice(found.start, found.end) === old;
        const span = minimal(text, found.start, found.end, exact ? replacement : reindent(text, found.start, old, replacement));
        const line = lineOf(text, span.start);
        if (span.start === span.end && span.text === "") return { ok: true, file, line, saved: true, changed: false };

        const after = applySpan(text, span);
        const syntax = syntaxError(file, after) ?? undefined;
        if (syntax && opts.requireValid) return { ok: false, message: `the result would not parse (${syntax})` };

        if (!syntax) {
          const classes = classOnly(file, text, span);
          if (classes) this.host.send({ type: "classes", src: `${file}:${classes.at}`, className: classes.className });
        }
        if (task.state !== "editing") this.setState(task, "editing", path.basename(file));
        try {
          await this.host.editor.apply(file, span, { expect: text.slice(span.start, span.end), save: !syntax, animate: true, label: "Claude" });
        } catch (err) {
          if (err instanceof StaleEditError && attempt === 0) continue;
          return { ok: false, message: (err as Error).message };
        }
        if (!task.baseline.has(file)) task.baseline.set(file, text);
        task.edits.push({ file, start: span.start, removed: text.slice(span.start, span.end), inserted: span.text });
        return { ok: true, file, line, saved: !syntax, syntax, changed: true };
      }
    });
  }

  /** Edits to one file run one at a time: each is computed against the text the previous one left. */
  private locked<T>(file: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.fileLocks.get(file) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.fileLocks.set(file, next.catch(() => undefined));
    return next;
  }

  /** Project-relative, forward-slashed path, or null when it escapes the root. */
  private resolve(file: string): string | null {
    const root = this.host.editor.root;
    const abs = path.resolve(root, file);
    const rel = path.relative(root, abs);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
    return rel.split(path.sep).join("/");
  }

  // ---- undo -----------------------------------------------------------------

  /** Reverts every edit of the most recent finished task. */
  async undoLast(): Promise<boolean> {
    const task = this.finished.pop();
    if (!task) {
      this.host.send({ type: "toast", text: "Nothing to undo" });
      return false;
    }
    let reverted = 0;
    for (const edit of [...task.edits].reverse()) {
      const ok = await this.locked(edit.file, async () => {
        const text = await this.host.editor.read(edit.file).catch(() => null);
        if (text === null) return false;
        let start = edit.start;
        if (text.slice(start, start + edit.inserted.length) !== edit.inserted) {
          // The file moved on; find what we typed if it is still there exactly once.
          const found = edit.inserted ? locate(text, edit.inserted) : { ok: false as const };
          if (!found.ok) return false;
          start = found.start;
        }
        const span = { start, end: start + edit.inserted.length, text: edit.removed };
        const save = syntaxError(edit.file, applySpan(text, span)) === null;
        try {
          await this.host.editor.apply(edit.file, span, { expect: edit.inserted, save, animate: false });
          return true;
        } catch {
          return false;
        }
      });
      if (ok) reverted++;
    }
    for (const file of task.created) await this.host.editor.remove(file).catch(() => undefined);
    const total = task.edits.length + task.created.length;
    const all = reverted + task.created.length === total;
    this.host.log(`undo task ${task.id}: reverted ${reverted}/${task.edits.length} edit(s)`);
    this.host.send({ type: "toast", text: all ? `Undid: ${task.prompt.slice(0, 60)}` : `Undid ${reverted} of ${task.edits.length} edits (the rest had changed)` });
    return reverted > 0 || task.created.length > 0;
  }

  // ---- processes --------------------------------------------------------------

  private processOptions(kind: Kind): { options: ClaudeOptions; tag: string } {
    const s = this.host.settings();
    const base = {
      command: s.claudeCommand,
      cwd: this.host.editor.root,
      scratch: this.host.scratch,
      subscriptionOnly: s.subscriptionOnly,
    };
    const context = s.projectContext ? `\n\nProject notes:\n${s.projectContext}` : "";
    if (kind === "quick") {
      return {
        tag: "",
        options: { ...base, model: s.quickModel, systemPrompt: QUICK_SYSTEM + context, tools: "", settingSources: "", effort: "low" },
      };
    }
    const session = this.mcp.open();
    return {
      tag: session.id,
      options: {
        ...base,
        model: s.fullModel,
        appendSystemPrompt: FULL_SYSTEM + context,
        tools: "Read,Grep,Glob",
        allowedTools: ["Read", "Grep", "Glob", ...TOOLS.map((t) => `mcp__${SERVER_NAME}__${t.name}`)],
        mcp: { [SERVER_NAME]: { type: "http", url: session.url } },
        // Project settings bring the repo's CLAUDE.md; user-level hooks and plugins stay out.
        settingSources: "project",
      },
    };
  }
}

function textOf(blocks: AssistantBlock[] | undefined): string {
  return (blocks ?? []).map((b) => (b.type === "text" ? b.text : "")).join("");
}

function imageBlock(msg: TaskMessage): ContentBlock | null {
  const m = /^data:(image\/\w+);base64,(.+)$/.exec(msg.crop?.dataUrl ?? "");
  return m ? { type: "image", source: { type: "base64", media_type: m[1]!, data: m[2]! } } : null;
}

function fullDescribe(el: ElementInfo): string {
  const bits = [`<${el.tag}>`];
  if (el.text) bits.push(`text "${el.text.slice(0, 160)}"`);
  if (el.src) bits.push(`${el.inherited ? "inside the JSX at" : "JSX at"} ${el.src}`);
  if (el.use) bits.push(`component used at ${el.use}`);
  if (!el.src && !el.use) bits.push("no source stamp (find it by its text and classes)");
  return bits.join(", ");
}

function normalize(file: string): string {
  return file.replace(/\\/g, "/").replace(/^\.\//, "");
}

function int(v: unknown): number | undefined {
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? Math.max(1, Math.floor(n)) : undefined;
}

/** Turns CLI failures into something a person can act on. */
function claudeError(raw: string): string {
  const text = raw.trim();
  if (/ENOENT|not found|not recognized/i.test(text)) return "Claude Code CLI not found. Install it and run `claude` once to log in.";
  if (/log ?in|authenticat|unauthorized|401|OAuth/i.test(text)) return "Claude Code is not logged in. Run `claude` in a terminal and use /login.";
  if (/rate.?limit|usage limit|429/i.test(text)) return "Claude usage limit reached. Try again later.";
  return text.split("\n").pop()?.slice(0, 200) || "Claude stopped unexpectedly";
}
