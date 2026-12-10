/** The parts of the worktrees service that need no repository: names, folder names, and reading git's list. */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { DevServer } from "../../src/core/devServer";
import { branchSlug, envCandidates, parseWorktreeList, suggestBranch, validBranch } from "../../src/host/services/worktrees";
import { fc } from "../fixtures/prop";
import { tmp } from "../fixtures/harness";

describe("branch names from the window", () => {
  it("accepts what git accepts and people type", () => {
    for (const name of ["fix-login", "feature/dark-mode", "v1.2_3", "fonctionnalité/été", "日本語", "a".repeat(200), "user/Bug#42", "x@y"]) expect(validBranch(name), name).toBe(name);
    expect(validBranch("  padded  ")).toBe("padded");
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
        expect(validBranch(name)).toBe(name);
      }),
      { numRuns: 500 },
    );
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
