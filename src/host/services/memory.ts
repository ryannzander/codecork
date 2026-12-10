/**
 * The notes Claude reads at the start of every session: the project's CLAUDE.md and CLAUDE.local.md, the user's
 * own ~/.claude/CLAUDE.md, and the notes the CLI keeps by itself for this project (when it has made any).
 *
 * These files steer the agent and can hold private things, so the window never names a path: it asks for one of a
 * few fixed ids, and this file decides where each lives. Nothing else on the disk can be read or written from here.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { App, Service } from "../app";

export type MemoryKind = "project" | "local" | "user" | "auto";

export interface MemoryFile {
  /** "project", "local", "user", or "auto:<name>.md". */
  id: string;
  kind: MemoryKind;
  title: string;
  /** Where it lives, as a person would write it: "CLAUDE.md", "~/.claude/CLAUDE.md". */
  where: string;
  /** Who it is for, in a few words. */
  about: string;
  exists: boolean;
  size: number;
}

export interface MemoryText {
  id: string;
  text: string;
  /** 0 when the file is not there yet. */
  mtime: number;
  exists: boolean;
}

export interface MemoryWritten {
  mtime: number;
  /** The file changed on disk since the `mtime` that was passed; nothing was written. */
  conflict?: boolean;
}

export interface MemoryApi {
  list(): Promise<MemoryFile[]>;
  read(id: string): Promise<MemoryText>;
  /** Pass the `mtime` last read to refuse overwriting a file that changed on disk meanwhile (the agent may be writing it). */
  write(id: string, text: string, expect?: number): Promise<MemoryWritten>;
  /** Adds one line to the project's memory, the way "# use pnpm here" does in the message box. */
  remember(note: string): Promise<{ id: string; where: string }>;
}

export interface MemoryOptions {
  /** Where the CLI keeps the user's files. Default: $CLAUDE_CONFIG_DIR, or ~/.claude. */
  configDir?: string;
}

/** Memory files are notes; anything larger is not one. */
const MAX_BYTES = 512 * 1024;
const MAX_NOTE = 2000;
const MAX_AUTO = 60;
const AUTO_NAME = /^[A-Za-z0-9][\w .-]{0,120}\.md$/;

/** An error whose message is already fit to show. */
class Plain extends Error {}

const codeOf = (err: unknown): string => (err as NodeJS.ErrnoException | null)?.code ?? "";

function within(root: string, full: string): boolean {
  if (path.parse(root).root.toLowerCase() !== path.parse(full).root.toLowerCase()) return false;
  const rel = path.relative(root, full);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** The folder name the CLI gives a project under ~/.claude/projects: its path with everything but letters and digits turned into dashes. */
export function projectSlug(root: string): string {
  return path.resolve(root).replace(/[^a-zA-Z0-9]/g, "-");
}

interface Place {
  id: string;
  kind: MemoryKind;
  title: string;
  where: string;
  about: string;
  /** The file itself. */
  full: string;
  /** The folder the file must really be in, links followed; null when a link may lead anywhere. */
  fence: string | null;
}

export function memoryService(app: App, opts: MemoryOptions = {}): Service {
  const configDir = (): string => path.resolve(opts.configDir ?? (process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude")));
  const autoDir = (root: string): string => path.join(configDir(), "projects", projectSlug(root), "memory");
  const tilde = (full: string): string => {
    const home = os.homedir();
    return within(home, full) ? `~/${path.relative(home, full).split(path.sep).join("/")}` : full;
  };

  const exists = (file: string): Promise<boolean> => fs.lstat(file).then(() => true, () => false);

  /** The three files with fixed places. The project's may also live in `.claude/`, where some teams keep it. */
  const fixed = async (root: string): Promise<Place[]> => {
    const top = path.join(root, "CLAUDE.md");
    const nested = path.join(root, ".claude", "CLAUDE.md");
    const project = !(await exists(top)) && (await exists(nested)) ? nested : top;
    const user = path.join(configDir(), "CLAUDE.md");
    return [
      { id: "project", kind: "project", title: "Project", where: path.relative(root, project).split(path.sep).join("/"), about: "For everyone who works on this project. Usually kept in git.", full: project, fence: root },
      { id: "local", kind: "local", title: "Project, only you", where: "CLAUDE.local.md", about: "Your own notes for this project. Keep it out of git.", full: path.join(root, "CLAUDE.local.md"), fence: root },
      // The user's own file is often a link into a dotfiles folder; whoever can make that link already owns the account.
      { id: "user", kind: "user", title: "All your projects", where: tilde(user), about: "Your own notes, read in every project.", full: user, fence: null },
    ];
  };

  const autoPlace = (root: string, name: string): Place => {
    const dir = autoDir(root);
    return { id: `auto:${name}`, kind: "auto", title: name === "MEMORY.md" ? "Claude's own notes" : name.replace(/\.md$/, ""), where: tilde(path.join(dir, name)), about: "Kept by Claude for this project as it works.", full: path.join(dir, name), fence: dir };
  };

  const place = async (id: unknown): Promise<Place> => {
    const root = app.root();
    if (typeof id !== "string" || id.length > 200) throw new Plain("No such memory file");
    if (id.startsWith("auto:")) {
      const name = id.slice(5);
      if (!AUTO_NAME.test(name)) throw new Plain("No such memory file");
      return autoPlace(root, name);
    }
    const found = (await fixed(root)).find((p) => p.id === id);
    if (!found) throw new Plain("No such memory file");
    return found;
  };

  /**
   * Where a read or write would really land. A project can arrive from anywhere with its CLAUDE.md made a link to,
   * say, a key file in the home folder: that must be neither shown nor written.
   */
  const real = async (p: Place): Promise<string> => {
    if (!p.fence) return fs.realpath(p.full).catch(() => p.full);
    const outside = new Plain(`${p.where} is a link to somewhere else, so CodeCork leaves it alone`);
    // The CLI's notes folder is made by the agent, so the folder itself must not be a link either: its place is worked out from the config folder.
    const fence = p.kind === "auto" ? path.join(await fs.realpath(configDir()).catch(() => configDir()), path.relative(configDir(), p.fence)) : await fs.realpath(p.fence).catch(() => p.fence!);
    let probe = p.full;
    for (;;) {
      try {
        const at = await fs.realpath(probe);
        if (!within(fence, at)) throw outside;
        // What is missing below `probe` is made of plain names, so it lands under the real folder.
        return path.join(at, path.relative(probe, p.full));
      } catch (err) {
        if (err === outside) throw err;
        if (codeOf(err) !== "ENOENT" && codeOf(err) !== "ENOTDIR") throw new Plain(`Could not open ${p.where}`);
        if (await fs.lstat(probe).then((s) => s.isSymbolicLink(), () => false)) throw outside;
        if (probe === p.fence) return p.full;
        probe = path.dirname(probe);
      }
    }
  };

  const stat = async (file: string): Promise<{ size: number; mtime: number } | null> => {
    try {
      const s = await fs.stat(file);
      return s.isFile() ? { size: s.size, mtime: s.mtimeMs } : null;
    } catch {
      return null;
    }
  };

  const describe = async (p: Place): Promise<MemoryFile | null> => {
    let target: string;
    try {
      target = await real(p);
    } catch {
      // A link out of bounds is not offered at all.
      return null;
    }
    const s = await stat(target);
    return { id: p.id, kind: p.kind, title: p.title, where: p.where, about: p.about, exists: !!s, size: s?.size ?? 0 };
  };

  const writeAtomic = async (target: string, text: string): Promise<void> => {
    await fs.mkdir(path.dirname(target), { recursive: true });
    const tmp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${Date.now().toString(36)}.tmp`);
    try {
      await fs.writeFile(tmp, text, { flag: "wx" });
      await fs.rename(tmp, target);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
      if (["EPERM", "EBUSY", "EACCES"].includes(codeOf(err))) {
        await fs.writeFile(target, text);
        return;
      }
      throw new Plain(codeOf(err) === "ENOSPC" ? "The disk is full" : "Could not save the memory file");
    }
  };

  const save = async (p: Place, text: string, expect?: number): Promise<MemoryWritten> => {
    if (Buffer.byteLength(text) > MAX_BYTES) throw new Plain("That is too long for a memory file");
    const target = await real(p);
    const before = await stat(target);
    if (typeof expect === "number" && Math.abs((before?.mtime ?? 0) - expect) > 1) return { mtime: before?.mtime ?? 0, conflict: true };
    // The CLI's own notes folder is the CLI's to make: a file is only changed there, never started.
    if (p.kind === "auto" && !before) throw new Plain("That memory file is not there any more");
    await writeAtomic(target, text);
    // The file tree and the git view show project files; they should not wait to notice.
    if (p.kind === "project" || p.kind === "local") app.hooks.emit("edited", app.root(), p.where);
    return { mtime: (await stat(target))?.mtime ?? 0 };
  };

  const api: MemoryApi = {
    list: async () => {
      const root = app.root();
      const out: MemoryFile[] = [];
      for (const p of await fixed(root)) {
        const file = await describe(p);
        if (file) out.push(file);
      }
      // The CLI's own notes are listed only when it has written some: CodeCork does not invent the folder.
      let names: string[] = [];
      try {
        const dir = autoDir(root);
        if (!(await fs.lstat(dir)).isSymbolicLink()) names = (await fs.readdir(dir)).filter((n) => AUTO_NAME.test(n));
      } catch {
        /* no such folder: this CLI keeps none, or has not yet */
      }
      // The index first, then the rest by name.
      names.sort((a, b) => (a === "MEMORY.md" ? -1 : b === "MEMORY.md" ? 1 : a.localeCompare(b)));
      for (const name of names.slice(0, MAX_AUTO)) {
        const file = await describe(autoPlace(root, name));
        if (file?.exists) out.push(file);
      }
      return out;
    },
    read: async (id) => {
      const p = await place(id);
      const target = await real(p);
      const s = await stat(target);
      if (!s) return { id: p.id, text: "", mtime: 0, exists: false };
      if (s.size > MAX_BYTES) throw new Plain(`${p.where} is too large to edit here`);
      let text: string;
      try {
        text = await fs.readFile(target, "utf8");
      } catch {
        throw new Plain(`Could not read ${p.where}`);
      }
      return { id: p.id, text, mtime: s.mtime, exists: true };
    },
    write: async (id, text, expect) => {
      const p = await place(id);
      if (typeof text !== "string") throw new Plain("Nothing to save");
      return save(p, text, typeof expect === "number" && Number.isFinite(expect) ? expect : undefined);
    },
    remember: async (note) => {
      if (typeof note !== "string") throw new Plain("Nothing to remember");
      // One line: a note is a list entry, and a line break would let it start a heading or a block of its own.
      const line = note.replace(/\s+/g, " ").trim().slice(0, MAX_NOTE);
      if (!line) throw new Plain("Nothing to remember");
      const p = await place("project");
      const target = await real(p);
      const s = await stat(target);
      let text = "";
      if (s) {
        if (s.size > MAX_BYTES) throw new Plain(`${p.where} is too large to add to here`);
        text = await fs.readFile(target, "utf8").catch(() => {
          throw new Plain(`Could not read ${p.where}`);
        });
      }
      const gap = text === "" || text.endsWith("\n") ? "" : "\n";
      await save(p, `${text}${gap}- ${line}\n`);
      return { id: p.id, where: p.where };
    },
  };
  return api as unknown as Service;
}
