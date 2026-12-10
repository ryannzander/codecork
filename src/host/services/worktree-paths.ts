/**
 * Telling whether two paths are the same folder, for the worktrees service.
 *
 * The service holds paths from three sources that spell the same folder differently: the one the user opened,
 * the ones it made itself, and the ones git prints. On Windows git prints `C:/Users/someone/...` where the
 * user's own path may read `C:\Users\SOMEON~1\...` (an old-style short name) or differ in capitals; on a Mac
 * `/var/...` and `/private/var/...` are one folder. Comparing the strings gets this wrong, so everything here
 * goes through the name the system itself gives the folder.
 *
 * The platform's path rules and the way real paths are looked up are passed in, so the Windows and Mac cases
 * are checked by tests on any machine.
 */
import * as fs from "node:fs";
import * as path from "node:path";

export interface Places {
  /**
   * The folder's own name on this system: links followed, short names written out, capitals as on the disk.
   * For a folder that does not exist (one that was deleted, or is about to be made), the nearest folder above
   * it that does exist is looked up and the rest is kept as written.
   */
  canon(p: string): string;
  /** True when both name the same folder. */
  same(a: string, b: string): boolean;
  /** True when `child` is `parent` or anywhere under it. */
  inside(parent: string, child: string): boolean;
  /** Forgets what was looked up: folders get made, deleted and relinked. */
  forget(): void;
}

export interface PlaceRules {
  /** `path.win32` or `path.posix`. */
  path: path.PlatformPath;
  /** Looks a path up on the disk; throws when nothing is there. */
  realpath(p: string): string;
  /** File names that differ only in capitals are one file. */
  foldCase: boolean;
}

/** One spelling for names the system treats as one: composed accents, and lowercase where capitals do not count. */
export function foldName(name: string, foldCase: boolean): string {
  const composed = name.normalize("NFC");
  return foldCase ? composed.toLowerCase() : composed;
}

export function placesFor(rules: PlaceRules): Places {
  const p = rules.path;
  const seen = new Map<string, string>();

  const canon = (input: string): string => {
    const full = p.resolve(input);
    const hit = seen.get(full);
    if (hit !== undefined) return hit;
    let head = full;
    const rest: string[] = [];
    let found = full;
    for (;;) {
      try {
        const real = rules.realpath(head);
        found = rest.length ? p.join(real, ...rest.reverse()) : real;
        break;
      } catch {
        const up = p.dirname(head);
        // Nothing of it exists, not even the drive: the path as written is all there is.
        if (up === head) break;
        rest.push(p.basename(head));
        head = up;
      }
    }
    // Looked-up or not, one form: the platform's separators, no trailing slash.
    found = p.resolve(found);
    seen.set(full, found);
    return found;
  };

  const key = (input: string): string => foldName(canon(input), rules.foldCase);

  return {
    canon,
    same: (a, b) => key(a) === key(b),
    inside: (parent, child) => {
      const rel = p.relative(key(parent), key(child));
      return !rel || (!rel.startsWith("..") && !p.isAbsolute(rel));
    },
    forget: () => seen.clear(),
  };
}

/** The rules of the machine the app is running on. Capitals are taken not to count on Windows and on a Mac, as everywhere else in the app. */
export const places: Places = placesFor({
  path,
  realpath: (p) => fs.realpathSync.native(p),
  foldCase: process.platform === "win32" || process.platform === "darwin",
});

/**
 * The top of a working tree, spelled the way the project's folder is.
 *
 * Git says where the top is, in its own spelling. The project's folder is `prefix` below it (git's word for
 * "apps/web/"; empty at the top), so the same folder is reached by walking up from the project, which keeps the
 * user's spelling. Git's answer is only used as written when walking up lands somewhere else (the project's
 * folder is a link into the repository).
 */
export function topInSpellingOf(where: Pick<Places, "same" | "canon">, p: path.PlatformPath, project: string, prefix: string, gitTop: string): string {
  const depth = prefix.split("/").filter(Boolean).length;
  const walked = p.resolve(project, ...Array<string>(depth).fill(".."));
  return where.same(walked, gitTop) ? walked : where.canon(gitTop);
}

/** What `fs` reports when a folder cannot be touched because something still has it open. Windows says so in three ways. */
const HELD = new Set(["EBUSY", "ENOTEMPTY", "EPERM", "EACCES"]);

/**
 * Runs something that moves or deletes a folder, again for a short while when the folder is still held.
 *
 * On Windows a folder cannot be moved or deleted while any process has it as its working folder, and a process
 * that was just told to stop (an agent, a terminal, a dev server) keeps it for a moment longer; a virus scanner
 * reading a file does the same. On other systems only "busy" and "not empty" are passing states: "not allowed"
 * there means just that, and is not waited on.
 */
export async function whenLetGo<T>(fn: () => Promise<T>, opts: { platform?: NodeJS.Platform; waits?: number[]; sleep?: (ms: number) => Promise<void> } = {}): Promise<T> {
  const platform = opts.platform ?? process.platform;
  // About three seconds in all: long enough for a stopped process to be gone, short enough to wait for.
  const waits = opts.waits ?? [50, 100, 200, 400, 800, 1500];
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code ?? "";
      const passing = HELD.has(code) && (platform === "win32" || code === "EBUSY" || code === "ENOTEMPTY");
      if (!passing || attempt >= waits.length) throw err;
      await sleep(waits[attempt]!);
    }
  }
}

// ---- branch names where capitals do not count ------------------------------------------------

export type CaseClash =
  /** The same branch under another spelling. */
  | { kind: "same"; existing: string }
  /** A folder of branches ("feature/") spelled differently: `write` is the name as it would really be stored. */
  | { kind: "folder"; existing: string; write: string };

/**
 * What a new branch name runs into where file names ignore capitals (git keeps each branch as a file, so there
 * `Fix` and `fix` are one branch, and `Feature/x` lands in an existing `feature/` folder under that spelling).
 * Null when the name is free, or exists exactly as written.
 */
export function caseClash(name: string, existing: readonly string[]): CaseClash | null {
  const fold = (s: string): string => foldName(s, true);
  if (existing.includes(name)) return null;
  const twin = existing.find((b) => fold(b) === fold(name));
  if (twin) return { kind: "same", existing: twin };
  const mine = name.split("/");
  for (const b of existing) {
    const theirs = b.split("/");
    // The folders both names share, capitals aside: those exist on the disk under the other branch's spelling.
    let shared = 0;
    let differs = false;
    while (shared < mine.length - 1 && shared < theirs.length - 1 && fold(mine[shared]!) === fold(theirs[shared]!)) {
      if (mine[shared] !== theirs[shared]) differs = true;
      shared++;
    }
    if (differs) return { kind: "folder", existing: b, write: [...theirs.slice(0, shared), ...mine.slice(shared)].join("/") };
  }
  return null;
}
