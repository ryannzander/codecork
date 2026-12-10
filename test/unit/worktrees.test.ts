/** The parts of the worktrees service that need no repository: names, folder names, and reading git's list. */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { DevServer } from "../../src/core/devServer";
import { caseClash, foldName, places, placesFor, topInSpellingOf, whenLetGo } from "../../src/host/services/worktree-paths";
import { branchSlug, envCandidates, parseWorktreeList, suggestBranch, validBranch } from "../../src/host/services/worktrees";
import { fc } from "../fixtures/prop";
import { tmp } from "../fixtures/harness";

describe("branch names from the window", () => {
  it("accepts what git accepts and people type", () => {
    for (const platform of ["linux", "darwin", "win32"] as const) {
      for (const name of ["fix-login", "feature/dark-mode", "v1.2_3", "fonctionnalité/été", "日本語", "a".repeat(120), "user/Bug#42", "x@y", "a'b$c`d;e&f", "console", "nul-device", "com", "v1.0/rc"]) expect(validBranch(name, platform), `${name} on ${platform}`).toBe(name);
      expect(validBranch("  padded  ", platform)).toBe("padded");
    }
  });

  it("on Windows also refuses what Windows cannot name a file, and says so", () => {
    // Git keeps a branch as a file: these are fine to git and impossible to store there.
    const notThere = ["a".repeat(121), "a".repeat(200), 'say-"hi"', "a|b", "a<b", "a>b", "nul", "NUL", "con", "aux", "prn", "com1", "LPT9", "notes/aux", "aux/notes", "nul.txt", "feature/con.md", "trailing./dot"];
    for (const name of notThere) {
      expect(() => validBranch(name, "win32"), name).toThrow(/^Windows cannot keep a branch under that name\./);
      expect(validBranch(name, "linux"), name).toBe(name);
      expect(validBranch(name, "darwin"), name).toBe(name);
    }
    // What is wrong everywhere gets the general answer there too.
    for (const name of ["a b", "-x", "a..b", "a.", "HEAD", "a".repeat(201)]) expect(() => validBranch(name, "win32"), name).toThrow(/^That is not a valid branch name/);
  });

  it("refuses anything git would misread, in words", () => {
    const bad = [
      "",
      "   ",
      "-x",
      "--upload-pack=evil",
      "a b",
      "a\tb",
      "a\nb",
      "a\0b",
      "a..b",
      "a~1",
      "a^",
      "a:b",
      "a?b",
      "a*b",
      "a[b",
      "a\\b",
      "/a",
      "a/",
      "a//b",
      "a.",
      "a.lock",
      "a.lock/b",
      "@",
      "a@{1}",
      ".hidden",
      "a/.b",
      "HEAD",
      "refs/heads/x",
      "a".repeat(201),
      "é".repeat(101),
      "\x7f",
    ];
    for (const name of bad) expect(() => validBranch(name), JSON.stringify(name)).toThrow(/branch name/i);
    for (const notText of [undefined, null, 7, {}, [], true]) expect(() => validBranch(notText), String(notText)).toThrow("No branch name given");
  });

  it("never lets through a name that starts with a dash or holds a control character", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 60 }), (text) => {
        let name: string;
        try {
          name = validBranch(text);
        } catch {
          return;
        }
        expect(name.startsWith("-")).toBe(false);
        // eslint-disable-next-line no-control-regex
        expect(/[\0-\x20\x7f]/.test(name)).toBe(false);
        expect(name.length).toBeGreaterThan(0);
      }),
      { numRuns: 500 },
    );
  });
});

describe("the folder a branch's worktree lives in", () => {
  it("keeps plain names and fingerprints the rest", () => {
    expect(branchSlug("fix-login")).toBe("fix-login");
    expect(branchSlug("v1.2_3")).toBe("v1.2_3");
    expect(branchSlug("feature/dark-mode")).toMatch(/^feature-dark-mode-[0-9a-f]{8}$/);
    expect(branchSlug("Fix-Login")).toMatch(/^Fix-Login-[0-9a-f]{8}$/);
    expect(branchSlug("fonctionnalité/été")).toMatch(/^fonctionnalit-t-[0-9a-f]{8}$/);
    expect(branchSlug("日本語")).toMatch(/^branch-[0-9a-f]{8}$/);
    expect(branchSlug("nul")).toMatch(/^nul-[0-9a-f]{8}$/);
    expect(branchSlug("a".repeat(200)).length).toBeLessThanOrEqual(48 + 9);
  });

  it("is one safe path segment whatever the name, the same every time, and different for different names", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 300 }), fc.string({ maxLength: 300 }), (a, b) => {
        const slug = branchSlug(a);
        expect(slug).toMatch(/^[A-Za-z0-9_][A-Za-z0-9._-]*$/);
        expect(slug.length).toBeLessThanOrEqual(60);
        expect(slug).not.toMatch(/\.$/);
        expect(branchSlug(a)).toBe(slug);
        // Also where file names ignore case.
        if (a !== b) expect(branchSlug(b).toLowerCase()).not.toBe(slug.toLowerCase());
      }),
      { numRuns: 500 },
    );
    expect(branchSlug("Feat").toLowerCase()).not.toBe(branchSlug("feat").toLowerCase());
    expect(branchSlug("a/b").toLowerCase()).not.toBe(branchSlug("a-b").toLowerCase());
  });
});

describe("a branch name suggested from a message", () => {
  it("takes the first words that say something", () => {
    expect(suggestBranch("Fix the login button on the home page, please")).toBe("fix-login-button-home-page");
    expect(suggestBranch("Add dark mode")).toBe("add-dark-mode");
    expect(suggestBranch("Ajoute une fonctionnalité d'été")).toBe("ajoute-une-fonctionnalite-d-ete");
    expect(suggestBranch("   ")).toBe("work");
    expect(suggestBranch("!!!")).toBe("work");
    expect(suggestBranch("日本語")).toBe("work");
    expect(suggestBranch("the a an")).toBe("work");
    expect(suggestBranch(undefined as unknown as string)).toBe("work");
  });

  it("is always a valid branch name of a sensible length", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 600 }), (text) => {
        const name = suggestBranch(text);
        expect(name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
        expect(name.length).toBeLessThanOrEqual(40);
        for (const platform of ["linux", "darwin", "win32"] as const) expect(validBranch(name, platform)).toBe(name);
      }),
      { numRuns: 500 },
    );
    // Words Windows keeps for itself are not suggested as they are.
    for (const word of ["con", "nul", "aux", "prn", "com1", "lpt2"]) {
      expect(suggestBranch(word)).toBe(`${word}-work`);
      expect(validBranch(suggestBranch(word), "win32")).toBe(`${word}-work`);
    }
  });
});

describe("git's list of worktrees", () => {
  it("is read with NUL separators", () => {
    const out = ["worktree /repo", "HEAD 42492f1e6d8eccb48500f59bf405cef4aa244033", "branch refs/heads/main", "", "worktree /wt/odd name\nwith a line break", "HEAD 852aa580704df9b13b55f6c0b3679cc574b3dfc5", "detached", "locked being moved", "", "worktree /wt/gone", "HEAD 852aa580704df9b13b55f6c0b3679cc574b3dfc5", "branch refs/heads/feature/x", "prunable gitdir file points to non-existent location", "", ""].join("\0");
    expect(parseWorktreeList(out)).toEqual([
      { top: "/repo", head: "42492f1", branch: "main", detached: false, bare: false, locked: false, prunable: false },
      { top: "/wt/odd name\nwith a line break", head: "852aa58", branch: null, detached: true, bare: false, locked: true, prunable: false },
      { top: "/wt/gone", head: "852aa58", branch: "feature/x", detached: false, bare: false, locked: false, prunable: true },
    ]);
  });

  it("is read without them too, as an older git prints it", () => {
    const out = "worktree /repo\nbare\n\nworktree /wt/a b\nHEAD 852aa580704df9b13b55f6c0b3679cc574b3dfc5\nbranch refs/heads/a\n\n";
    expect(parseWorktreeList(out)).toEqual([
      { top: "/repo", head: null, branch: null, detached: false, bare: true, locked: false, prunable: false },
      { top: "/wt/a b", head: "852aa58", branch: "a", detached: false, bare: false, locked: false, prunable: false },
    ]);
    expect(parseWorktreeList("")).toEqual([]);
    expect(parseWorktreeList("garbage\n\nmore")).toEqual([]);
  });
});

describe("settings files a new worktree would lack", () => {
  it("finds .env files near the top, and nothing else", async () => {
    const root = tmp();
    const write = (rel: string): void => {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), "X=1\n");
    };
    for (const rel of [".env", ".env.local", ".env.production.local", "apps/web/.env", "apps/web/src/.env", "a/b/c/.env", "node_modules/x/.env", ".git/.env", ".hidden/.env", "env", ".envrc", ".environment", "notes.env"]) write(rel);
    fs.mkdirSync(path.join(root, ".env.d"));
    if (process.platform !== "win32") fs.symlinkSync("/etc/hosts", path.join(root, ".env.linked"));
    // Three levels down and no further: apps/web/src is one too deep.
    expect(await envCandidates(root)).toEqual([".env", ".env.local", ".env.production.local", "apps/web/.env"]);
    expect(await envCandidates(path.join(root, "missing"))).toEqual([]);
  });
});

describe("a dev server whose folder goes away", () => {
  it("reports a failed start instead of taking the app down", async () => {
    // What happens when a worktree is deleted in a terminal just as its preview starts.
    const root = tmp();
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ scripts: { dev: "node -e 0" } }));
    fs.mkdirSync(path.join(root, "node_modules"));
    const lines: string[] = [];
    const dev = new DevServer({ root, log: (l) => lines.push(l), bootTimeout: 5000 });
    // The start has looked at the folder and is waiting for a port: now the folder goes.
    const started = dev.start();
    fs.rmSync(root, { recursive: true, force: true });
    await started;
    expect(dev.state).toBe("failed");
    expect(dev.detail).toBe("The dev server could not be started. Its folder may be gone.");
    expect(lines.join("\n")).toContain("dev: could not start");
    await dev.stop();
  });
});

// ---- one folder, several spellings ------------------------------------------------------------

/**
 * A disk as Windows shows it: folders have a long name and sometimes an old-style short one, capitals do not
 * count, and either slash will do. `real` answers as the system does, with the long names as they are written.
 */
function windowsDisk(folders: string[], short: Record<string, string>): (p: string) => string {
  const w = path.win32;
  const known = new Map(folders.map((f) => [f.toLowerCase(), f]));
  return (input) => {
    const parts = w.resolve(input).split("\\");
    let at = parts[0]!.toUpperCase();
    for (const part of parts.slice(1)) {
      const long = short[part.toUpperCase()] ?? part;
      const next = known.get(`${at}\\${long}`.toLowerCase());
      if (!next) throw Object.assign(new Error(`ENOENT: ${input}`), { code: "ENOENT" });
      at = next;
    }
    return at;
  };
}

describe("telling whether two paths are the same folder", () => {
  const temp = "C:\\Users\\runneradmin\\AppData\\Local\\Temp";
  const disk = windowsDisk(
    ["C:\\Users", "C:\\Users\\runneradmin", "C:\\Users\\runneradmin\\AppData", "C:\\Users\\runneradmin\\AppData\\Local", temp, `${temp}\\repo`, `${temp}\\repo\\apps`, `${temp}\\repo\\apps\\web`, `${temp}\\trees`, `${temp}\\trees\\repo-1a2b`, `${temp}\\trees\\repo-1a2b\\fix-login`],
    { "RUNNER~1": "runneradmin" },
  );
  const win = placesFor({ path: path.win32, realpath: disk, foldCase: true });

  it("on Windows: a short name, the other slash and other capitals are the same folder", () => {
    const mine = "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\trees\\repo-1a2b\\fix-login";
    const gits = "C:/Users/runneradmin/AppData/Local/Temp/trees/repo-1a2b/fix-login";
    expect(win.canon(mine)).toBe(`${temp}\\trees\\repo-1a2b\\fix-login`);
    expect(win.canon(gits)).toBe(`${temp}\\trees\\repo-1a2b\\fix-login`);
    expect(win.same(mine, gits)).toBe(true);
    expect(win.same("c:\\users\\runneradmin\\appdata\\local\\temp\\REPO", "C:/Users/RUNNER~1/AppData/Local/Temp/repo/")).toBe(true);
    expect(win.same(mine, "C:/Users/runneradmin/AppData/Local/Temp/trees/repo-1a2b/fix-logout")).toBe(false);
    expect(win.same(`${temp}\\repo`, `${temp}\\trees`)).toBe(false);
    expect(win.same(mine, "D:/Users/runneradmin/AppData/Local/Temp/trees/repo-1a2b/fix-login")).toBe(false);
  });

  it("on Windows: a folder that is gone is still matched, through the folder above it that is there", () => {
    const mine = "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\trees\\repo-1a2b\\deleted\\deeper";
    const gits = "C:/Users/runneradmin/AppData/Local/Temp/trees/repo-1a2b/deleted/deeper";
    expect(win.canon(mine)).toBe(`${temp}\\trees\\repo-1a2b\\deleted\\deeper`);
    expect(win.same(mine, gits)).toBe(true);
    expect(win.same(mine, "C:/Users/runneradmin/AppData/Local/Temp/trees/repo-1a2b/deleted")).toBe(false);
    // Nothing of it exists, not even the drive: the path as written, tidied.
    expect(win.canon("Q:/no/such/place/")).toBe("Q:\\no\\such\\place");
    expect(win.same("Q:/no/such/place", "q:\\NO\\such\\place")).toBe(true);
  });

  it("on Windows: inside means inside under any spelling", () => {
    const repo = "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\repo";
    const gitsRepo = "C:/Users/runneradmin/AppData/Local/Temp/repo";
    expect(win.inside(gitsRepo, `${repo}\\trees\\x\\y`)).toBe(true);
    expect(win.inside(repo, `${gitsRepo}/apps/web`)).toBe(true);
    expect(win.inside(repo, gitsRepo)).toBe(true);
    expect(win.inside(gitsRepo, "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\trees\\repo-1a2b")).toBe(false);
    expect(win.inside(gitsRepo, "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\repo-2")).toBe(false);
    expect(win.inside(`${repo}\\apps`, gitsRepo)).toBe(false);
    expect(win.inside(gitsRepo, "D:\\elsewhere")).toBe(false);
  });

  it("on Windows: the top of the repository is spelled the way the project's folder is", () => {
    const project = "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\repo\\apps\\web";
    const gitTop = "C:/Users/runneradmin/AppData/Local/Temp/repo";
    expect(topInSpellingOf(win, path.win32, project, "apps/web/", gitTop)).toBe("C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\repo");
    expect(topInSpellingOf(win, path.win32, "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\repo", "", gitTop)).toBe("C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\repo");
    // Walking up from the project lands somewhere else (it is a link into the repository): git's answer, as the system names it.
    expect(topInSpellingOf(win, path.win32, `${temp}\\trees\\repo-1a2b`, "apps/web/", gitTop)).toBe(`${temp}\\repo`);
  });

  it("on a Mac: /var and /private/var are one folder, and capitals do not count", () => {
    const realpath = (p: string): string => {
      const full = path.posix.resolve(p).replace(/^\/var\//, "/private/var/");
      if (!/^\/private\/var\/folders\/t(\/repo(\/apps)?)?$/i.test(full) && full !== "/private/var/folders" && full !== "/private/var" && full !== "/private" && full !== "/") throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      // The system answers with the capitals on the disk.
      return full.replace(/\/repo/i, "/Repo");
    };
    const mac = placesFor({ path: path.posix, realpath, foldCase: true });
    expect(mac.canon("/var/folders/t/repo")).toBe("/private/var/folders/t/Repo");
    expect(mac.same("/var/folders/t/repo", "/private/var/folders/t/Repo")).toBe(true);
    expect(mac.same("/var/folders/t/REPO/gone/x", "/private/var/folders/t/repo/gone/x")).toBe(true);
    expect(mac.inside("/private/var/folders/t/Repo", "/var/folders/t/repo/trees/a")).toBe(true);
    expect(mac.inside("/private/var/folders/t/Repo", "/var/folders/t/repo-trees/a")).toBe(false);
    expect(topInSpellingOf(mac, path.posix, "/var/folders/t/repo/apps", "apps/", "/private/var/folders/t/Repo")).toBe("/var/folders/t/repo");
    // Accents typed as one character or as a letter and a mark are the same name.
    expect(mac.same("/var/folders/t/repo/\u00e9t\u00e9", "/var/folders/t/repo/e\u0301te\u0301")).toBe(true);
    // Where capitals count, they count.
    const strict = placesFor({ path: path.posix, realpath: (p) => path.posix.resolve(p), foldCase: false });
    expect(strict.same("/srv/Repo", "/srv/repo")).toBe(false);
    expect(strict.same("/srv/repo/", "/srv/./repo")).toBe(true);
    expect(strict.inside("/srv/repo", "/srv/Repo/x")).toBe(false);
  });

  it("remembers what it looked up until told to forget", () => {
    let there = false;
    let asked = 0;
    const where = placesFor({
      path: path.posix,
      realpath: (p) => {
        asked++;
        if (p === "/link" && there) return "/real";
        if (p === "/" || p === "/real") return p;
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
      foldCase: false,
    });
    expect(where.same("/link", "/real")).toBe(false);
    const before = asked;
    expect(where.same("/link", "/real")).toBe(false);
    expect(asked).toBe(before);
    there = true;
    expect(where.same("/link", "/real")).toBe(false);
    where.forget();
    expect(where.same("/link", "/real")).toBe(true);
  });

  it("on this machine: a link and what it points at are one folder, also once the folder is gone", () => {
    const real = tmp("codecork-places-");
    fs.mkdirSync(path.join(real, "inner"));
    const link = path.join(tmp("codecork-places-"), "alias");
    fs.symlinkSync(real, link, "junction");
    places.forget();
    expect(places.same(link, real)).toBe(true);
    expect(places.same(path.join(link, "inner"), path.join(real, "inner"))).toBe(true);
    expect(places.same(path.join(link, "not-there", "x"), path.join(real, "not-there", "x"))).toBe(true);
    expect(places.inside(real, path.join(link, "inner", "deeper"))).toBe(true);
    expect(places.inside(path.join(real, "inner"), link)).toBe(false);
    expect(places.canon(path.join(link, "inner"))).toBe(fs.realpathSync.native(path.join(real, "inner")));
    expect(places.same(real, `${real}-other`)).toBe(false);
  });
});

describe("waiting for a folder to be let go", () => {
  const failing = (codes: string[]): { fn: () => Promise<string>; calls: () => number } => {
    let n = 0;
    return {
      fn: async () => {
        const code = codes[n++];
        if (code) throw Object.assign(new Error(code), { code });
        return "done";
      },
      calls: () => n,
    };
  };

  it("tries again for a short while, with growing waits, and then stops", async () => {
    const slept: number[] = [];
    const sleep = async (ms: number): Promise<void> => void slept.push(ms);
    const twice = failing(["EBUSY", "ENOTEMPTY"]);
    expect(await whenLetGo(twice.fn, { platform: "linux", sleep })).toBe("done");
    expect(twice.calls()).toBe(3);
    expect(slept).toEqual([50, 100]);

    slept.length = 0;
    const never = failing(Array<string>(50).fill("EBUSY"));
    await expect(whenLetGo(never.fn, { platform: "win32", sleep })).rejects.toThrow("EBUSY");
    expect(never.calls()).toBe(7);
    expect(slept).toEqual([50, 100, 200, 400, 800, 1500]);
    // Never long enough to look like a hang.
    expect(slept.reduce((a, b) => a + b, 0)).toBeLessThan(4000);
  });

  it("waits on 'not allowed' only on Windows, where that is how a folder in use is reported", async () => {
    const sleep = async (): Promise<void> => undefined;
    for (const code of ["EPERM", "EACCES"]) {
      const win = failing([code, code]);
      expect(await whenLetGo(win.fn, { platform: "win32", sleep })).toBe("done");
      expect(win.calls()).toBe(3);
      const elsewhere = failing([code, code]);
      await expect(whenLetGo(elsewhere.fn, { platform: "linux", sleep })).rejects.toThrow(code);
      expect(elsewhere.calls()).toBe(1);
    }
    // Anything else is an answer, not a wait.
    const gone = failing(["ENOENT"]);
    await expect(whenLetGo(gone.fn, { platform: "win32", sleep })).rejects.toThrow("ENOENT");
    expect(gone.calls()).toBe(1);
  });
});

describe("branch names where capitals do not count", () => {
  it("finds the same branch under other capitals", () => {
    expect(caseClash("Feature/Dark-Mode", ["main", "feature/dark-mode"])).toEqual({ kind: "same", existing: "feature/dark-mode" });
    expect(caseClash("fix-login", ["Fix-Login"])).toEqual({ kind: "same", existing: "Fix-Login" });
    // One character or a letter and a mark: the same name on a Mac's disk.
    expect(caseClash("\u00e9t\u00e9", ["e\u0301te\u0301"])).toEqual({ kind: "same", existing: "e\u0301te\u0301" });
  });

  it("finds a folder of branches spelled differently, and says how the name would really be kept", () => {
    expect(caseClash("feature/new", ["Feature/old"])).toEqual({ kind: "folder", existing: "Feature/old", write: "Feature/new" });
    expect(caseClash("team/Web/fix", ["Team/web/one"])).toEqual({ kind: "folder", existing: "Team/web/one", write: "Team/web/fix" });
    expect(caseClash("team/api/fix", ["Team/web/one"])).toEqual({ kind: "folder", existing: "Team/web/one", write: "Team/api/fix" });
  });

  it("leaves alone a name that is free, or exists exactly as written", () => {
    expect(caseClash("feature/dark-mode", ["main", "feature/dark-mode", "Feature/Dark-Mode"])).toBeNull();
    expect(caseClash("feature/new", ["feature/old", "main"])).toBeNull();
    expect(caseClash("Feature", ["feature/old"])).toBeNull();
    expect(caseClash("fix", [])).toBeNull();
    expect(caseClash("a/b", ["A"])).toBeNull();
  });

  it("folds names only where it is told capitals do not count", () => {
    expect(foldName("Fix-Login", true)).toBe("fix-login");
    expect(foldName("Fix-Login", false)).toBe("Fix-Login");
    expect(foldName("e\u0301", false)).toBe("\u00e9");
  });
});
