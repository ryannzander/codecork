/** The project's files, for the tree, the code pane, quick open and @-mentions. Paths are project-relative with forward slashes. */
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import type { App, Service } from "../app";

const SKIP = new Set(["node_modules", ".git", ".next", ".turbo", ".vercel", "dist", "build", "out", "coverage", ".cache", ".DS_Store", ".idea", ".vscode"]);
const MAX_FILES = 20_000;
const MAX_READ = 2 * 1024 * 1024;
const MAX_HITS = 200;
const TEXT_EXT = /\.(tsx?|jsx?|mjs|cjs|json|css|scss|less|html?|mdx?|txt|ya?ml|toml|env|sh|py|rb|go|rs|java|kt|swift|c|h|cpp|hpp|sql|graphql|prisma|svg|xml|lock|gitignore|editorconfig)$/i;

export interface Entry {
  name: string;
  path: string;
  dir: boolean;
}

export interface FileContent {
  file: string;
  text: string;
  /** Too large or not text: `text` is empty and the pane says so. */
  binary?: boolean;
  mtime: number;
}

export interface Hit {
  file: string;
  line: number;
  text: string;
}

export interface FilesApi {
  list(dir?: string): Promise<Entry[]>;
  /** Every file in the project, for quick open. Cached until something changes it. */
  all(): Promise<string[]>;
  read(file: string): Promise<FileContent>;
  write(file: string, text: string): Promise<{ mtime: number }>;
  create(file: string, dir?: boolean): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(file: string): Promise<void>;
  grep(query: string): Promise<Hit[]>;
}

function norm(p: string): string {
  return p.split(path.sep).join("/");
}

export function filesService(app: App): Service {
  let cache: { root: string; at: number; files: string[] } | undefined;

  const resolve = (file: unknown): string => {
    if (typeof file !== "string") throw new Error("No file given");
    const root = app.root();
    const full = path.resolve(root, file);
    const rel = path.relative(root, full);
    if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error("That path is outside the project");
    return full;
  };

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
        if (SKIP.has(e.name)) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) stack.push(full);
        else if (e.isFile()) out.push(norm(path.relative(root, full)));
      }
    }
    return out.sort();
  };

  const api: FilesApi = {
    async list(dir = "") {
      const full = resolve(dir);
      const entries = await fsp.readdir(full, { withFileTypes: true });
      return entries
        .filter((e) => !SKIP.has(e.name) && (e.isDirectory() || e.isFile()))
        .map((e) => ({ name: e.name, path: norm(path.join(dir, e.name)), dir: e.isDirectory() }))
        .sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));
    },

    async all() {
      const root = app.root();
      if (cache && cache.root === root && Date.now() - cache.at < 5000) return cache.files;
      const files = await walk(root);
      cache = { root, at: Date.now(), files };
      return files;
    },

    async read(file) {
      const full = resolve(file);
      const stat = await fsp.stat(full);
      if (!stat.isFile()) throw new Error("That is not a file");
      if (stat.size > MAX_READ) return { file, text: "", binary: true, mtime: stat.mtimeMs };
      const session = app.session();
      // What the agent left unsaved (an edit that did not parse) is what the editor should show.
      const text = session ? await session.editor.read(norm(path.relative(session.root, full))) : await fsp.readFile(full, "utf8");
      if (text.includes("\u0000")) return { file, text: "", binary: true, mtime: stat.mtimeMs };
      return { file, text, mtime: stat.mtimeMs };
    },

    async write(file, text) {
      if (typeof text !== "string") throw new Error("No text given");
      const full = resolve(file);
      await fsp.mkdir(path.dirname(full), { recursive: true });
      await fsp.writeFile(full, text);
      app.session()?.editor.saved(norm(path.relative(app.root(), full)));
      cache = undefined;
      return { mtime: (await fsp.stat(full)).mtimeMs };
    },

    async create(file, dir = false) {
      const full = resolve(file);
      if (fs.existsSync(full)) throw new Error("Something with that name already exists");
      if (dir) await fsp.mkdir(full, { recursive: true });
      else {
        await fsp.mkdir(path.dirname(full), { recursive: true });
        await fsp.writeFile(full, "", { flag: "wx" });
      }
      cache = undefined;
    },

    async rename(from, to) {
      const a = resolve(from);
      const b = resolve(to);
      if (fs.existsSync(b)) throw new Error("Something with that name already exists");
      await fsp.mkdir(path.dirname(b), { recursive: true });
      await fsp.rename(a, b);
      cache = undefined;
    },

    async remove(file) {
      const full = resolve(file);
      if (full === app.root()) throw new Error("That is the project itself");
      await fsp.rm(full, { recursive: true, force: true });
      cache = undefined;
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
  };
  return api as unknown as Service;
}
