/**
 * The project's files, for the tree, the code pane, quick open and @-mentions.
 * Paths are project-relative with forward slashes. Nothing here reaches outside
 * the project folder: not with "..", not with an absolute path, not through a link.
 */
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import type { App, Service } from "../app";
import { samePath } from "../store";

/** Folders quick open and search never walk into. The tree shows them greyed when asked to. */
const SKIP = new Set(["node_modules", ".git", ".next", ".turbo", ".vercel", "dist", "build", "out", "coverage", ".cache", ".DS_Store", ".idea", ".vscode"]);
/** Never listed anywhere: nothing in them is the user's to edit by hand. */
const HIDDEN = new Set([".git", ".DS_Store"]);
const MAX_FILES = 20_000;
/** The largest file the editor is handed. Larger ones get a calm note instead. */
const MAX_READ = 4 * 1024 * 1024;
const MAX_WRITE = 16 * 1024 * 1024;
const MAX_HITS = 200;
const MAX_PATH = 4096;
const MAX_WATCHED = 256;
const MAX_LIST_MANY = 512;
const TEXT_EXT = /\.(tsx?|jsx?|mjs|cjs|json|css|scss|less|html?|mdx?|txt|ya?ml|toml|env|sh|py|rb|go|rs|java|kt|swift|c|h|cpp|hpp|sql|graphql|prisma|svg|xml|lock|gitignore|editorconfig)$/i;
/** What a write leaves beside the file for a moment before renaming it into place. */
const TEMP = /^\..*\.tmp$/;
const WINDOWS = process.platform === "win32";

export interface Entry {
  name: string;
  path: string;
  dir: boolean;
  /** A build or dependency folder (node_modules, .next, dist…). Only listed when asked for. */
  ignored?: boolean;
  /** A link to somewhere else in the project. */
  link?: boolean;
}

export interface FileContent {
  file: string;
  text: string;
  /** Too large or not text: `text` is empty and the pane says so. */
  binary?: boolean;
  /** Set together with `binary` when size is the reason. */
  tooLarge?: boolean;
  size: number;
  mtime: number;
}

export interface FileStat {
  mtime: number;
  size: number;
  dir: boolean;
}

export interface WriteOptions {
  /** The `mtime` the caller last saw. When the file has changed since, nothing is written and the result says `conflict`. */
  mtime?: number;
  /** The project the caller believes is open. A write meant for another project must never land in this one. */
  root?: string;
}

export interface WriteResult {
  mtime: number;
  /** The file changed on disk (or vanished) since the `mtime` that was passed; it was left alone. `mtime` is the one on disk, 0 when the file is gone. */
  conflict?: boolean;
}

export interface ListOptions {
  /** Also list build and dependency folders, marked `ignored`. */
  ignored?: boolean;
}

export interface Hit {
  file: string;
  line: number;
  text: string;
}

/** Pushed as `files`/`changed`: folders whose listing changed, and files whose content (or existence) did. */
export interface FilesChanged {
  dirs: string[];
  files: string[];
}

export interface FilesApi {
  list(dir?: string, opts?: ListOptions): Promise<Entry[]>;
  /** Several folders in one round trip; a folder that cannot be read comes back as null. */
  listMany(dirs: string[], opts?: ListOptions): Promise<Record<string, Entry[] | null>>;
  /** Every file in the project, for quick open. Cached until something changes it. */
  all(): Promise<string[]>;
  read(file: string): Promise<FileContent>;
  /** Null when there is nothing at that path. */
  stat(file: string): Promise<FileStat | null>;
  /** Pass the `mtime` last read (alone, or in options) to refuse overwriting a file that changed on disk meanwhile. */
  write(file: string, text: string, expect?: number | WriteOptions): Promise<WriteResult>;
  create(file: string, dir?: boolean): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(file: string): Promise<void>;
  grep(query: string): Promise<Hit[]>;
  /** The folders the window is showing. Changes inside them are pushed as `files`/`changed`. */
  watch(dirs: string[]): Promise<void>;
}

function norm(p: string): string {
  return p.split(path.sep).join("/");
}

function within(root: string, full: string): boolean {
  // Windows compares paths with leading slashes trimmed, so a network path spelled like the project folder would pass for it.
  if (path.parse(root).root.toLowerCase() !== path.parse(full).root.toLowerCase()) return false;
  const rel = path.relative(root, full);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

const codeOf = (err: unknown): string => (err as NodeJS.ErrnoException | null)?.code ?? "";

/** An error whose message is already fit to show. */
class Plain extends Error {}

/** Says what went wrong in words, without Node's codes and absolute paths. */
function explain(err: unknown, what: string): Error {
  if (err instanceof Plain) return err;
  const said: Record<string, string> = {
    ENOENT: `${what} is not there any more`,
    EACCES: `CodeCork is not allowed to change ${what}`,
    EPERM: `CodeCork is not allowed to change ${what}`,
    EROFS: "This folder is read-only",
    EISDIR: `${what} is a folder, not a file`,
    ENOTDIR: `Part of the path to ${what} is a file, not a folder`,
    ENOTEMPTY: "That folder is not empty",
    EEXIST: "Something with that name already exists",
    ENOSPC: "The disk is full",
    ENAMETOOLONG: "That name is too long",
    EBUSY: `${what} is in use by another program`,
    EMFILE: "Too many files are open; try again in a moment",
    EXDEV: "That would move it to another disk, which is not supported here",
    ELOOP: `${what} is a link that points at itself`,
  };
  const known = said[codeOf(err)];
  if (known) return new Plain(known);
  if (err instanceof Error && !codeOf(err)) return err;
  return new Plain(`Could not finish that with ${what}`);
}

/** Why a new name cannot be used, or null when it is fine. */
function badName(name: string): string | null {
  if (!name) return "A name cannot be empty";
  if (name === "." || name === "..") return `"${name}" is not a name`;
  if (Buffer.byteLength(name) > 255) return "That name is too long";
  for (let i = 0; i < name.length; i++) if (name.charCodeAt(i) < 32) return "A name cannot contain control characters";
  if (name.includes("\\")) return "A name cannot contain a backslash";
  if (WINDOWS) {
    if (/[<>:"|?*]/.test(name)) return 'A name cannot contain < > : " | ? *';
    if (/[ .]$/.test(name)) return "A name cannot end with a space or a dot";
    if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(name)) return "Windows keeps that name for itself";
  }
  return null;
}

/**
 * Writes beside the target and renames over it, so a crash or a full disk
 * mid-write leaves the old file whole and a dev server never reads half a file.
 */
async function writeAtomic(target: string, text: string): Promise<void> {
  let mode: number | undefined;
  try {
    mode = (await fsp.stat(target)).mode & 0o7777;
  } catch {
    /* a new file takes the default mode */
  }
  const tmp = path.join(path.dirname(target), `.${path.basename(target).slice(0, 200)}.${process.pid}.${Date.now().toString(36)}.tmp`);
  try {
    await fsp.writeFile(tmp, text, { flag: "wx", mode: mode ?? 0o666 });
    // The umask may have narrowed it: an executable script stays executable.
    if (mode !== undefined) await fsp.chmod(tmp, mode);
    await fsp.rename(tmp, target);
  } catch (err) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    // Another program holds the file open (Windows), or the folder only allows changing files in place.
    if (["EPERM", "EBUSY", "EACCES"].includes(codeOf(err))) {
      await fsp.writeFile(target, text);
      return;
    }
    throw err;
  }
}

export function filesService(app: App): Service {
  let cache: { root: string; at: number; files: string[] } | undefined;
  let walking: { root: string; run: Promise<string[]> } | undefined;
  const realRoots = new Map<string, string>();

  // ---- where a path really is ---------------------------------------------------

  /** The project a call is for: the open one, or (for a last save as a project is being switched away from) one CodeCork knows. */
  const rootFor = (want?: unknown): string => {
    if (want === undefined || want === null) return app.root();
    if (typeof want !== "string" || !want) throw new Plain("That project is not open any more");
    let current: string | null = null;
    try {
      current = app.root();
    } catch {
      /* on the home screen */
    }
    if (current && samePath(current, want)) return current;
    const known = app.store.project(want);
    if (known && fs.existsSync(known.path)) return known.path;
    throw new Plain("That project is not open any more");
  };

  const realRoot = async (root: string): Promise<string> => {
    let real = realRoots.get(root);
    if (!real) {
      real = await fsp.realpath(root);
      realRoots.set(root, real);
    }
    return real;
  };

  /**
   * Turns a project-relative path into an absolute one, refusing anything that
   * would land outside the project. `leaf: "keep"` is for acting on a link
   * itself (rename, delete): only its folder has to be inside.
   */
  const locate = async (file: unknown, opts: { root?: unknown; leaf?: "follow" | "keep" } = {}): Promise<{ root: string; full: string; rel: string }> => {
    if (typeof file !== "string") throw new Plain("No file given");
    if (file.length > MAX_PATH || file.includes("\0")) throw new Plain("That is not a usable path");
    const root = rootFor(opts.root);
    const outside = new Plain("That path is outside the project");
    if (path.isAbsolute(file) || /^[a-zA-Z]:/.test(file) || file.startsWith("/") || file.startsWith("\\")) throw outside;
    const parts = file.split(WINDOWS ? /[\\/]+/ : /\/+/).filter((p) => p && p !== ".");
    if (parts.includes("..")) throw outside;
    const full = path.join(root, ...parts);
    if (!within(root, full)) throw outside;
    // Follow links the way the file system will, starting from the deepest part that exists.
    const real = await realRoot(root);
    let probe = opts.leaf === "keep" && parts.length ? path.dirname(full) : full;
    for (;;) {
      try {
        if (!within(real, await fsp.realpath(probe))) throw outside;
        break;
      } catch (err) {
        if (err === outside) throw err;
        if (codeOf(err) !== "ENOENT" && codeOf(err) !== "ENOTDIR") throw explain(err, parts[parts.length - 1] ?? "the project");
        // A link to nowhere would be followed by a write; a plain gap in the path is fine.
        const dangling = await fsp.lstat(probe).then((s) => s.isSymbolicLink(), () => false);
        if (dangling) throw outside;
        if (probe === root) break;
        probe = path.dirname(probe);
      }
    }
    return { root, full, rel: parts.join("/") };
  };

  // ---- telling the window ---------------------------------------------------------

  const pendingDirs = new Set<string>();
  const pendingFiles = new Set<string>();
  let pushTimer: NodeJS.Timeout | undefined;
  let pushRoot: string | null = null;

  /** Queues a `files`/`changed` push. Bursts (an install, a checkout) become one message. */
  const touched = (root: string, dir: string | null, file: string | null): void => {
    if (pushRoot !== root) {
      pendingDirs.clear();
      pendingFiles.clear();
      pushRoot = root;
    }
    if (dir !== null) pendingDirs.add(dir);
    if (file !== null) pendingFiles.add(file);
    pushTimer ??= setTimeout(() => {
      pushTimer = undefined;
      const data: FilesChanged = { dirs: [...pendingDirs], files: [...pendingFiles].slice(0, 500) };
      pendingDirs.clear();
      pendingFiles.clear();
      let current: string | null = null;
      try {
        current = app.root();
      } catch {
        /* closed meanwhile */
      }
      if (current === root && (data.dirs.length || data.files.length)) app.push("files", "changed", data);
    }, 120);
    pushTimer.unref?.();
  };

  /** After the service itself changed something: drop the file list, tell the engine's listeners and every window. */
  const changedByUs = (root: string, rel: string, listing: boolean): void => {
    if (listing) cache = undefined;
    app.hooks.emit("edited", root, rel);
    touched(root, listing ? path.posix.dirname(rel).replace(/^\.$/, "") : null, rel);
  };

  // ---- watching -------------------------------------------------------------------

  const watchers = new Map<string, fs.FSWatcher>();
  let watchRoot: string | null = null;
  /** Files this service wrote a moment ago: their rename-into-place is not a new listing. */
  const ownWrites = new Map<string, number>();

  const stopWatching = (): void => {
    for (const w of watchers.values()) w.close();
    watchers.clear();
    watchRoot = null;
  };

  const onEvent = (root: string, dir: string, event: string, name: string | null): void => {
    if (name && (TEMP.test(name) || HIDDEN.has(name))) return;
    const rel = name ? (dir ? `${dir}/${name}` : name) : null;
    let listing = event === "rename" || !name;
    if (rel && listing) {
      const at = ownWrites.get(rel);
      if (at && Date.now() - at < 1500) listing = false;
    }
    if (listing) cache = undefined;
    touched(root, listing ? dir : null, rel);
  };

  const watchDir = (root: string, dir: string, recursive: boolean): void => {
    const key = recursive ? "*" : dir;
    if (watchers.has(key)) return;
    let w: fs.FSWatcher;
    try {
      w = fs.watch(path.join(root, dir), { persistent: false, recursive }, (event, name) => {
        const file = name === null ? null : norm(String(name));
        if (!recursive) return onEvent(root, dir, event, file);
        if (!file) return onEvent(root, "", event, null);
        const parts = file.split("/");
        // An install touches thousands of files nobody is looking at.
        if (parts.some((p) => SKIP.has(p))) return;
        onEvent(root, parts.slice(0, -1).join("/"), event, parts[parts.length - 1]!);
      });
    } catch {
      // Out of watch handles, or the folder went away: the tree still refreshes on its own actions and on focus.
      return;
    }
    w.on("error", () => {
      w.close();
      if (watchers.get(key) === w) watchers.delete(key);
    });
    watchers.set(key, w);
  };

  app.hooks.on("project", () => {
    stopWatching();
    cache = undefined;
    ownWrites.clear();
  });
  app.hooks.on("edited", () => {
    cache = undefined;
  });
  app.hooks.on("dispose", () => {
    stopWatching();
    clearTimeout(pushTimer);
  });

  // ---- reading ---------------------------------------------------------------------

  const walk = async (root: string): Promise<string[]> => {
    const out: string[] = [];
    const stack = [root];
    while (stack.length && out.length < MAX_FILES) {
      const dir = stack.pop()!;
      let entries: fs.Dirent[];
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        if (SKIP.has(e.name) || TEMP.test(e.name)) continue;
        const full = path.join(dir, e.name);
        // Links are not followed: that is how a walk ends up outside the project, or going round forever.
        if (e.isDirectory()) stack.push(full);
        else if (e.isFile()) out.push(norm(path.relative(root, full)));
      }
    }
    return out.sort();
  };

  const listDir = async (dir: unknown, opts: ListOptions | undefined): Promise<Entry[]> => {
    const { root, full, rel } = await locate(dir ?? "");
    const real = await realRoot(root);
    const entries = await fsp.readdir(full, { withFileTypes: true });
    const out: Entry[] = [];
    for (const e of entries) {
      if (HIDDEN.has(e.name) || TEMP.test(e.name)) continue;
      const ignored = SKIP.has(e.name);
      if (ignored && !opts?.ignored) continue;
      let isDir = e.isDirectory();
      let link = false;
      if (e.isSymbolicLink()) {
        // Only links that stay inside the project are shown; the rest could not be opened anyway.
        try {
          const target = await fsp.realpath(path.join(full, e.name));
          if (!within(real, target)) continue;
          isDir = (await fsp.stat(target)).isDirectory();
          link = true;
        } catch {
          continue;
        }
      } else if (!isDir && !e.isFile()) continue;
      const entry: Entry = { name: e.name, path: rel ? `${rel}/${e.name}` : e.name, dir: isDir };
      if (ignored) entry.ignored = true;
      if (link) entry.link = true;
      out.push(entry);
    }
    return out.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }) || (a.name < b.name ? -1 : 1) : a.dir ? -1 : 1));
  };

  const api: FilesApi = {
    async list(dir = "", opts) {
      try {
        return await listDir(dir, opts);
      } catch (err) {
        throw explain(err, typeof dir === "string" && dir ? dir : "the project folder");
      }
    },

    async listMany(dirs, opts) {
      if (!Array.isArray(dirs)) throw new Plain("No folders given");
      const out: Record<string, Entry[] | null> = {};
      await Promise.all(
        dirs.slice(0, MAX_LIST_MANY).map(async (dir) => {
          if (typeof dir !== "string") return;
          out[dir] = await listDir(dir, opts).catch(() => null);
        }),
      );
      return out;
    },

    async all() {
      const root = app.root();
      if (cache && cache.root === root && Date.now() - cache.at < 5000) return cache.files;
      // Quick open, mentions and search often ask at the same moment: one walk serves them all.
      if (walking?.root !== root) {
        const run = walk(root).then((files) => {
          if (walking?.run === run) {
            walking = undefined;
            cache = { root, at: Date.now(), files };
          }
          return files;
        });
        walking = { root, run };
      }
      return walking.run;
    },

    async read(file) {
      const { root, full, rel } = await locate(file);
      try {
        const stat = await fsp.stat(full);
        if (!stat.isFile()) throw new Plain(stat.isDirectory() ? `${rel} is a folder, not a file` : `${rel} is not a file`);
        const base = { file: rel, size: stat.size, mtime: stat.mtimeMs };
        if (stat.size > MAX_READ) return { ...base, text: "", binary: true, tooLarge: true };
        const bytes = await fsp.readFile(full);
        if (bytes.subarray(0, 8192).includes(0)) return { ...base, text: "", binary: true };
        let text: string;
        try {
          // Text in another encoding would be mangled by a save; better not to open it as text at all.
          text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch {
          return { ...base, text: "", binary: true };
        }
        const session = app.session();
        // What the agent left unsaved (an edit that did not parse) is what the editor should show.
        if (session && session.root === root) text = await session.editor.read(rel).catch(() => text);
        if (text.includes("\0")) return { ...base, text: "", binary: true };
        return { ...base, text };
      } catch (err) {
        throw explain(err, rel);
      }
    },

    async stat(file) {
      const { full } = await locate(file);
      try {
        const s = await fsp.stat(full);
        return { mtime: s.mtimeMs, size: s.size, dir: s.isDirectory() };
      } catch (err) {
        if (codeOf(err) === "ENOENT" || codeOf(err) === "ENOTDIR") return null;
        throw explain(err, String(file));
      }
    },

    async write(file, text, expect) {
      if (typeof text !== "string") throw new Plain("No text given");
      if (text.length > MAX_WRITE) throw new Plain("That is too much text to save in one file");
      const opts: WriteOptions = typeof expect === "number" ? { mtime: expect } : expect && typeof expect === "object" ? expect : {};
      const { root, full, rel } = await locate(file, { root: opts.root });
      if (!rel) throw new Plain("That is the project folder, not a file");
      try {
        // A link is written through, so it stays a link.
        const target = await fsp.realpath(full).catch(() => full);
        const before = await fsp.stat(target).catch(() => null);
        if (before?.isDirectory()) throw new Plain(`${rel} is a folder, not a file`);
        if (typeof opts.mtime === "number" && (!before || before.mtimeMs !== opts.mtime)) return { mtime: before?.mtimeMs ?? 0, conflict: true };
        if (!before) await fsp.mkdir(path.dirname(target), { recursive: true });
        ownWrites.set(rel, Date.now());
        if (ownWrites.size > 200) for (const [k, at] of ownWrites) if (Date.now() - at > 5000) ownWrites.delete(k);
        await writeAtomic(target, text);
        const session = app.session();
        if (session && session.root === root) session.editor.saved(rel);
        const mtime = (await fsp.stat(target)).mtimeMs;
        changedByUs(root, rel, !before);
        return { mtime };
      } catch (err) {
        throw explain(err, rel);
      }
    },

    async create(file, dir = false) {
      const { root, full, rel } = await locate(file);
      if (!rel) throw new Plain("Give it a name");
      for (const part of rel.split("/")) {
        const bad = badName(part);
        if (bad) throw new Plain(bad);
      }
      try {
        if (await fsp.lstat(full).then(() => true, () => false)) throw new Plain("Something with that name already exists");
        if (dir) await fsp.mkdir(full, { recursive: true });
        else {
          await fsp.mkdir(path.dirname(full), { recursive: true });
          await fsp.writeFile(full, "", { flag: "wx" });
        }
        changedByUs(root, rel, true);
      } catch (err) {
        throw explain(err, rel);
      }
    },

    async rename(from, to) {
      const a = await locate(from, { leaf: "keep" });
      const b = await locate(to, { leaf: "keep" });
      if (!a.rel) throw new Plain("That is the project itself");
      if (!b.rel) throw new Plain("Give it a name");
      const bad = badName(path.basename(b.full));
      if (bad) throw new Plain(bad);
      if (a.full === b.full) return;
      if (within(a.full, b.full)) throw new Plain("A folder cannot be moved into itself");
      try {
        const source = await fsp.lstat(a.full);
        const taken = await fsp.lstat(b.full).catch(() => null);
        // Only the letter case differs on a disk that ignores case: that is the same entry, and renaming it is fine.
        const sameEntry = !!taken && taken.ino === source.ino && taken.dev === source.dev && a.full.toLowerCase() === b.full.toLowerCase();
        if (taken && !sameEntry) throw new Plain("Something with that name already exists");
        await fsp.mkdir(path.dirname(b.full), { recursive: true });
        await fsp.rename(a.full, b.full);
        const session = app.session();
        if (session && session.root === a.root) session.editor.saved(a.rel);
        changedByUs(a.root, a.rel, true);
        changedByUs(b.root, b.rel, true);
      } catch (err) {
        throw explain(err, a.rel);
      }
    },

    async remove(file) {
      const { root, full, rel } = await locate(file, { leaf: "keep" });
      if (!rel || full === root) throw new Plain("That is the project itself");
      try {
        // The desktop app sends it to the system trash; where there is none (or it refuses), it is removed outright.
        const trash = app.opts.platform?.trash;
        const trashed = trash
          ? await trash(full).then(
              () => true,
              () => false,
            )
          : false;
        if (!trashed) await fsp.rm(full, { recursive: true, force: true });
        const session = app.session();
        if (session && session.root === root) session.editor.saved(rel);
        changedByUs(root, rel, true);
      } catch (err) {
        throw explain(err, rel);
      }
    },

    async grep(query) {
      if (typeof query !== "string" || query.trim().length < 2) return [];
      const root = app.root();
      const needle = query.toLowerCase();
      const hits: Hit[] = [];
      for (const file of await api.all()) {
        if (hits.length >= MAX_HITS) break;
        if (!TEXT_EXT.test(file)) continue;
        let text: string;
        try {
          const full = path.join(root, file);
          if ((await fsp.stat(full)).size > 512 * 1024) continue;
          text = await fsp.readFile(full, "utf8");
        } catch {
          continue;
        }
        if (!text.toLowerCase().includes(needle)) continue;
        const lines = text.split("\n");
        for (let i = 0; i < lines.length && hits.length < MAX_HITS; i++) {
          if (lines[i]!.toLowerCase().includes(needle)) hits.push({ file, line: i + 1, text: lines[i]!.trim().slice(0, 200) });
        }
      }
      return hits;
    },

    async watch(dirs) {
      const root = app.root();
      if (watchRoot !== root) {
        stopWatching();
        watchRoot = root;
      }
      // macOS and Windows watch a whole tree with one handle. Elsewhere that costs a handle per folder, so only the folders on screen are watched.
      if (process.platform === "darwin" || WINDOWS) {
        watchDir(root, "", true);
        return;
      }
      const want = new Set<string>([""]);
      for (const dir of Array.isArray(dirs) ? dirs : []) {
        if (want.size >= MAX_WATCHED) break;
        if (typeof dir !== "string" || !dir) continue;
        const at = await locate(dir).catch(() => null);
        if (at && watchRoot === root) want.add(at.rel);
      }
      if (watchRoot !== root) return;
      for (const [dir, w] of watchers) {
        if (want.has(dir)) continue;
        w.close();
        watchers.delete(dir);
      }
      for (const dir of want) watchDir(root, dir, false);
    },
  };
  return api as unknown as Service;
}
