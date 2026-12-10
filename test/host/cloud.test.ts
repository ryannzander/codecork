/**
 * The cloud service against a stand-in for the Claude Code CLI (test/fixtures/cloud/fake-claude), which
 * answers the way the real one was seen to: a terminal is required to create a session, sign-in and
 * trust questions come first, and the session is named in the three lines printed at the end.
 */
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { App } from "../../src/host/app";
import { cloudService, parseCreated, parseRemote, plainText, Screen, type CloudApi, type CloudOptions, type CloudSession, type StartResult } from "../../src/host/services/cloud";
import { projectKey, Store } from "../../src/host/store";
import { alive, sleep, tmp, waitFor } from "../fixtures/harness";

// On Windows the service insists on a real claude.exe, which a script cannot stand in for: those suites are skipped there.
const WINDOWS = process.platform === "win32";
const FAKE_CLOUD = path.resolve(__dirname, "../fixtures/cloud/fake-claude");

interface LogLine {
  pid: number;
  args: string[];
  cwd: string;
  tty: boolean;
  bundle: string | null;
  apiKey: boolean;
  event?: string;
  task?: string;
  message?: string;
  id?: string;
}

interface Rig {
  api: CloudApi;
  app: App;
  root: string;
  dataDir: string;
  pushes: { service: string; name: string; data: unknown }[];
  opened: string[];
  hooks: EventEmitter;
  log(): LogLine[];
  /** Switches the "open project", as the app does. */
  open(dir: string): void;
  busy: { n: number };
  stateSent: { n: number };
}

const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });

type Remote = "github" | "gitlab" | "none";

/** A repository with one commit, and (for "github") a branch that tracks a pushed copy of itself. */
function makeRepo(remote: Remote = "github"): string {
  const dir = tmp("codecork-cloud-proj-");
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "dev@example.com");
  git(dir, "config", "user.name", "Dev");
  git(dir, "config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(dir, "README.md"), "# demo\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "Start");
  if (remote !== "none") {
    git(dir, "remote", "add", "origin", remote === "github" ? "https://someone:secret-token@github.com/acme/demo.git" : "git@gitlab.com:acme/demo.git");
    // As after a push: the remote's branch is known here and this branch follows it.
    git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(dir, "branch", "-q", "--set-upstream-to=origin/main");
  }
  return dir;
}

// The test repositories' remote is an address nobody answers at: git must not go looking there.
const QUICK: CloudOptions = { startTimeout: 8000, sendTimeout: 5000, teleportTimeout: 8000, probeTimeout: 8000, quiet: 40, linger: 150, noteBranches: false };

function rig(opts: { root?: string; dataDir?: string; claude?: string; options?: CloudOptions; platform?: boolean } = {}): Rig {
  const dataDir = opts.dataDir ?? tmp("codecork-cloud-data-");
  const logFile = path.join(tmp("codecork-cloud-log-"), "log.jsonl");
  process.env.FAKE_CLOUD_LOG = logFile;
  let root = opts.root ?? makeRepo();
  const pushes: Rig["pushes"] = [];
  const opened: string[] = [];
  const hooks = new EventEmitter();
  const busy = { n: 0 };
  const stateSent = { n: 0 };
  const app = {
    opts: { dataDir, platform: opts.platform === false ? undefined : { openExternal: (url: string) => void opened.push(url) } },
    settings: { get: () => ({ claudePath: opts.claude ?? FAKE_CLOUD }) },
    store: new Store(dataDir),
    hooks,
    root: () => root,
    session: () => ({ tasks: { busy: busy.n } }),
    push: (service: string, name: string, data: unknown) => void pushes.push({ service, name, data }),
    pushState: () => void stateSent.n++,
    log: () => undefined,
  } as unknown as App;
  const api = cloudService(app, { ...QUICK, ...opts.options }) as unknown as CloudApi;
  return {
    api,
    app,
    get root() {
      return root;
    },
    dataDir,
    pushes,
    opened,
    hooks,
    busy,
    stateSent,
    open: (dir) => void (root = dir),
    log: () =>
      fs.existsSync(logFile)
        ? fs
            .readFileSync(logFile, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l) as LogLine)
        : [],
  };
}

const ok = (r: StartResult): CloudSession => {
  if ("error" in r) throw new Error(`start failed: ${r.error.code} ${r.error.message}`);
  return r.session;
};
const problem = (r: { error: { code: string; message: string; fix?: string } } | object): { code: string; message: string; fix?: string } => {
  if (!("error" in r)) throw new Error("expected an error");
  return r.error;
};
const check = (s: { checks: { id: string; level: string; title: string; fix?: string }[] }, id: string) => s.checks.find((c) => c.id === id);

const rigs: Rig[] = [];
const make = (...a: Parameters<typeof rig>): Rig => {
  const r = rig(...a);
  rigs.push(r);
  return r;
};

beforeEach(() => {
  delete process.env.FAKE_CLOUD_MODE;
  delete process.env.FAKE_CLOUD_MODE_FILE;
  delete process.env.CCR_FORCE_BUNDLE;
});

afterEach(() => {
  for (const r of rigs.splice(0)) r.hooks.emit("dispose");
  delete process.env.FAKE_CLOUD_MODE;
  delete process.env.ANTHROPIC_API_KEY;
});

describe("reading what the CLI prints", () => {
  it("turns terminal output into plain lines", () => {
    const raw = "\x1b7\x1b[r\x1b8\x1b[?25h\x1b[38;5;211mError: Unable to get organization UUID\x1b[39m\r\r\n\x1b[?25h\x1b(B\x0f\x1b[0m";
    expect(plainText(raw)).toBe("Error: Unable to get organization UUID");
    expect(plainText("Created\x1b[1Ccloud\x1b[1Csession:\x1b[3Cfix it\x1b[2;1HView:\x1b[1Cx")).toBe("Created cloud session:   fix it\nView: x");
    expect(plainText("a\x1b]8;;https://x.test\x07link\x1b]8;;\x07b")).toBe("alinkb");
    // The real trust question, byte for byte: every word is placed by column.
    const dialog = "\x1b[2G\x1b[38;5;153m\u276f\x1b[4GNo,\x1b[8Gexit\x1b[39m\r\r\n\x1b[4GYes,\x1b[9GI\x1b[11Gtrust\x1b[17Gthis\x1b[22Gfolder\r\r\n\r\r\n\x1b[2G\x1b[38;5;246menter\x1b[8Gto\x1b[11Gconfirm\x1b[39m\r\r\n\x1b[1C\x1b[4A\x1b[>0q\x1b[?u\x1b]7501;?\x07\x1b[c\x1b[1D\x1b[4B";
    expect(plainText(dialog)).toContain("Yes, I trust this folder");
    const screen = new Screen();
    screen.write(dialog);
    expect(screen.lines().slice(0, 2)).toEqual([" \u276f No, exit", "   Yes, I trust this folder"]);
  });

  it("finds the new session in the lines the CLI ends with", () => {
    const made = parseCreated("Created cloud session: Fix the login bug\nView: https://claude.ai/code/session_01ABCdef234?from=cli&m=0\nResume with: claude --teleport session_01ABCdef234");
    expect(made).toEqual({ id: "session_01ABCdef234", url: "https://claude.ai/code/session_01ABCdef234", title: "Fix the login bug", note: undefined, open: undefined });
    // A link at the very end of what has been printed may not be all of it yet.
    expect(parseCreated("View: https://claude.ai/code/session_01ABC")?.open).toBe(true);
    expect(parseCreated("View: https://claude.ai/code/session_01ABC\n\n")?.open).toBe(true);
    expect(parseCreated("View: https://claude.ai/code/session_01ABCdef234?from=cli")?.open).toBeUndefined();
    expect(parseCreated("Resume with: claude --teleport cse_9xYz12345")).toMatchObject({ id: "cse_9xYz12345", url: "https://claude.ai/code/cse_9xYz12345" });
    expect(parseCreated("Branch wip is not on GitHub, so it starts from main.\nView: https://claude.ai/code/session_01ABCdef234")?.note).toBe("Branch wip is not on GitHub, so it starts from main.");
    // Only Anthropic's own pages are linked, whatever the text names.
    expect(parseCreated("View: https://evil.example/code/session_01ABCdef234")?.url).toBe("https://claude.ai/code/session_01ABCdef234");
    expect(parseCreated("View: https://staging.claude.ai/code/session_01ABCdef234")?.url).toBe("https://staging.claude.ai/code/session_01ABCdef234");
    expect(parseCreated("nothing of the kind session_ nope")).toBeUndefined();
    expect(parseCreated("my folder is called session_notes and that is all")).toBeUndefined();
  });

  it("reads host and repository from every usual remote spelling, without credentials", () => {
    expect(parseRemote("https://github.com/acme/demo.git")).toEqual({ host: "github.com", repo: "acme/demo" });
    expect(parseRemote("https://user:ghp_secret@github.com/acme/demo")).toEqual({ host: "github.com", repo: "acme/demo" });
    expect(parseRemote("git@github.com:acme/demo.git\n")).toEqual({ host: "github.com", repo: "acme/demo" });
    expect(parseRemote("ssh://git@gitlab.example.com:2222/group/sub/demo.git")).toEqual({ host: "gitlab.example.com", repo: "group/sub/demo" });
    expect(parseRemote("/srv/git/demo.git")).toBeUndefined();
    expect(parseRemote("")).toBeUndefined();
  });

  it("keeps track of what is on screen, even when a sequence is split across chunks", () => {
    const s = new Screen(40, 6);
    s.write("\x1b[2J\x1b[H one\r\n ❯ No, exit\r\n   Yes, I trust this folder");
    expect(s.lines().slice(0, 3)).toEqual([" one", " ❯ No, exit", "   Yes, I trust this folder"]);
    s.write("\x1b[2;1H\x1b");
    s.write("[K   No, exit\x1b[3;2H❯");
    expect(s.lines().slice(1, 3)).toEqual(["   No, exit", " ❯ Yes, I trust this folder"]);
    for (let i = 0; i < 10; i++) s.write(`\r\nline ${i}`);
    expect(s.lines()[5]).toBe("line 9");
  });
});

describe.skipIf(WINDOWS)("status", () => {
  it("is ready when the CLI is signed in and the branch is on GitHub", async () => {
    const r = make();
    const s = await r.api.status();
    expect(s.ready).toBe(true);
    expect(s.version).toBe("2.1.341");
    expect(s.branch).toBe("main");
    expect(s.repo).toBe("acme/demo");
    expect(s.checks.map((c) => [c.id, c.level])).toEqual([
      ["cli", "ok"],
      ["account", "ok"],
      ["remote", "ok"],
      ["branch", "ok"],
    ]);
    // The token in the remote's address stays where it is.
    expect(JSON.stringify(s)).not.toContain("secret-token");
  });

  it("warns about work the cloud would not see", async () => {
    const root = makeRepo();
    fs.writeFileSync(path.join(root, "README.md"), "# changed\n");
    fs.writeFileSync(path.join(root, "new.txt"), "new\n");
    const r = make({ root });
    let s = await r.api.status();
    expect(s.ready).toBe(true);
    expect(check(s, "changes")).toMatchObject({ level: "warn", title: "2 uncommitted changes will stay on this computer" });

    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "More");
    s = await r.api.status();
    expect(check(s, "branch")).toMatchObject({ level: "warn", title: "1 commit is not pushed" });
    expect(check(s, "branch")?.fix).toContain("git push");
    expect(check(s, "changes")).toBeUndefined();

    git(root, "checkout", "-q", "-b", "feature/login");
    s = await r.api.status();
    expect(check(s, "branch")).toMatchObject({ level: "warn", title: "Branch feature/login is not on GitHub" });
    expect(check(s, "branch")?.fix).toContain("git push -u origin feature/login");
  });

  it("explains a missing or foreign remote instead of blocking: the repository is uploaded", async () => {
    const none = make({ root: makeRepo("none") });
    let s = await none.api.status();
    expect(s.ready).toBe(true);
    expect(check(s, "remote")).toMatchObject({ level: "warn" });
    expect(check(s, "remote")?.title).toContain("No GitHub remote");
    expect(s.repo).toBeUndefined();

    const root = makeRepo("gitlab");
    fs.writeFileSync(path.join(root, "untracked.txt"), "x");
    s = await make({ root }).api.status();
    expect(check(s, "remote")?.title).toContain("gitlab.com, not GitHub");
    expect(check(s, "changes")?.title).toContain("1 new file is not tracked");
  });

  it("blocks when the folder is not a repository, or has no commit", async () => {
    const plain = tmp("codecork-cloud-plain-");
    let s = await make({ root: plain }).api.status();
    expect(s.ready).toBe(false);
    expect(check(s, "repo")).toMatchObject({ level: "block", title: "This folder is not a git repository" });

    const empty = tmp("codecork-cloud-empty-");
    git(empty, "init", "-q");
    s = await make({ root: empty }).api.status();
    expect(check(s, "repo")).toMatchObject({ level: "block", title: "This repository has no commits yet" });
  });

  it("blocks when the CLI is signed out, or signed in with something that is not a claude.ai account", async () => {
    process.env.FAKE_CLOUD_MODE = "signed-out";
    let s = await make().api.status();
    expect(s.ready).toBe(false);
    expect(check(s, "account")).toMatchObject({ level: "block", title: "Claude Code is not signed in" });
    expect(check(s, "account")?.fix).toContain("/login");

    process.env.FAKE_CLOUD_MODE = "api-key";
    s = await make().api.status();
    expect(check(s, "account")?.level).toBe("block");
    expect(check(s, "account")?.title).toContain("API key");
  });

  it("only warns when the CLI cannot say who is signed in", async () => {
    process.env.FAKE_CLOUD_MODE = "no-auth-command";
    const s = await make().api.status();
    expect(s.ready).toBe(true);
    expect(check(s, "account")?.level).toBe("warn");
  });

  it("says which version it has and what is needed when the CLI is too old", async () => {
    process.env.FAKE_CLOUD_MODE = "old";
    const s = await make().api.status();
    expect(s.ready).toBe(false);
    expect(check(s, "cli")).toMatchObject({ level: "block", title: "Claude Code 1.0.20 is too old for cloud sessions." });
    expect(check(s, "cli")?.fix).toContain("claude update");
    expect(check(s, "cli")?.fix).toContain("2.1.341");
    expect(check(s, "account")).toBeUndefined();
  });

  it("says so when the CLI is not installed", async () => {
    const s = await make({ claude: path.join(tmp(), "no-such-claude") }).api.status();
    expect(s.ready).toBe(false);
    expect(check(s, "cli")?.title).toContain("was not found");
  });

  it("notices a change made since the last look when asked afresh", async () => {
    const r = make();
    expect((await r.api.status()).ready).toBe(true);
    process.env.FAKE_CLOUD_MODE = "signed-out";
    expect((await r.api.status()).ready).toBe(true);
    expect((await r.api.status(true)).ready).toBe(false);
  });
});

describe.skipIf(WINDOWS)("start", () => {
  it("creates a session from a terminal and remembers it", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-ant-not-for-the-cli";
    const r = make();
    const result = await r.api.start({ prompt: "  Fix the login bug\nand add a test  " });
    const session = ok(result);
    expect(session.id).toMatch(/^session_01[A-Za-z0-9]{22}$/);
    expect(session).toMatchObject({ url: `https://claude.ai/code/${session.id}`, title: "Fix the login bug and add a test".slice(0, 50), state: "cloud", branch: "main", prompt: "Fix the login bug\nand add a test" });
    expect("error" in result ? "" : result.url).toBe(session.url);

    const create = r.log().find((l) => l.event === "create");
    expect(create).toMatchObject({ args: ["--cloud", "Fix the login bug\nand add a test"], tty: true, cwd: r.root, apiKey: false, bundle: null });
    expect(await r.api.list()).toEqual([session]);
    expect(r.pushes.filter((p) => p.service === "cloud" && p.name === "changed").length).toBeGreaterThanOrEqual(2);
    const saved = JSON.parse(fs.readFileSync(path.join(r.dataDir, "cloud", `${projectKey(r.root)}.json`), "utf8")) as { sessions: CloudSession[] };
    // On disk it also says the session was set to work; the window is only told that once something can tell when it stops.
    expect(saved.sessions).toEqual([{ ...session, phase: "working" }]);
  });

  it("shows the session as starting while the CLI works", async () => {
    const r = make();
    const pending = r.api.start({ prompt: "Slow one FAKE:slow" });
    const during = await r.api.list();
    expect(during).toHaveLength(1);
    expect(during[0]).toMatchObject({ state: "starting", title: "Slow one FAKE:slow", url: "" });
    const session = ok(await pending);
    expect(await r.api.list()).toEqual([session]);
  });

  it("reads the session from a full-screen repaint as well as from plain lines", async () => {
    const r = make();
    const painted = ok(await r.api.start({ prompt: "Paint it FAKE:tui" }));
    expect(painted.title).toBe("Paint it");
    expect(painted.url).toBe(`https://claude.ai/code/${painted.id}`);
    const bare = ok(await r.api.start({ prompt: "No link FAKE:nourl" }));
    expect(bare.url).toBe(`https://claude.ai/code/${bare.id}`);
  });

  it("waits for the whole link when it arrives in pieces", async () => {
    const r = make({ options: { quiet: 60 } });
    const session = ok(await r.api.start({ prompt: "In two halves FAKE:halves" }));
    expect(session.id).toBe(r.log().find((l) => l.event === "created")!.id);
    expect(session.id).toHaveLength("session_01".length + 22);
  });

  it("keeps what the CLI said about the branch", async () => {
    const session = ok(await make().api.start({ prompt: "Go FAKE:branch" }));
    expect(session.note).toContain("Branch feature/login is not on GitHub");
  });

  it("closes the terminal once the session exists, even if the CLI stays open", async () => {
    const r = make();
    ok(await r.api.start({ prompt: "Stay around FAKE:stay" }));
    const pid = r.log().find((l) => l.event === "created")!.pid;
    await waitFor(() => !alive(pid), "the CLI to be closed", 4000);
  });

  it("reads the session past a busy indicator that never stops repainting", async () => {
    const r = make({ options: { startTimeout: 5000 } });
    const started = Date.now();
    const session = ok(await r.api.start({ prompt: "Spin away FAKE:spin" }));
    expect(session.title).toBe("Spin away");
    expect(Date.now() - started).toBeLessThan(3000);
    const pid = r.log().find((l) => l.event === "created")!.pid;
    await waitFor(() => !alive(pid), "the CLI to be closed", 4000);
  });

  it("asks the CLI to upload the repository when the remote is not GitHub", async () => {
    const r = make({ root: makeRepo("gitlab") });
    ok(await r.api.start({ prompt: "From GitLab" }));
    expect(r.log().find((l) => l.event === "create")?.bundle).toBe("1");
    const none = make({ root: makeRepo("none") });
    ok(await none.api.start({ prompt: "No remote at all" }));
    expect(none.log().find((l) => l.event === "create")?.bundle).toBeNull();
  });

  it("passes a model on, and keeps a task that starts with a dash from being read as a flag", async () => {
    const r = make();
    ok(await r.api.start({ prompt: "--version is printed twice, fix it", model: "opus" }));
    expect(r.log().find((l) => l.event === "create")?.args).toEqual(["--cloud=--version is printed twice, fix it", "--model", "opus"]);
  });

  it("refuses what it cannot hand over", async () => {
    const r = make();
    expect(problem(await r.api.start({ prompt: "   \n " })).code).toBe("invalid");
    expect(problem(await r.api.start({ prompt: undefined as unknown as string })).code).toBe("invalid");
    expect(problem(await r.api.start(null as unknown as { prompt: string })).code).toBe("invalid");
    expect(problem(await r.api.start({ prompt: "x".repeat(20_001) })).message).toContain("too long");
    expect(problem(await r.api.start({ prompt: "carry on from https://claude.ai/code/session_01ABCdef234" })).message).toContain("session id or link");
    expect(problem(await r.api.start({ prompt: "ok", model: "opus; rm -rf /" })).code).toBe("invalid");
    expect(r.log().filter((l) => l.event === "create")).toEqual([]);
    expect(await r.api.list()).toEqual([]);
  });

  it("tells a signed-out user to sign in", async () => {
    process.env.FAKE_CLOUD_MODE = "signed-out";
    const r = make();
    const p = problem(await r.api.start({ prompt: "Anything" }));
    expect(p.code).toBe("signin");
    expect(p.fix).toContain("/login");
    expect(await r.api.list()).toEqual([]);

    process.env.FAKE_CLOUD_MODE = "api-key";
    expect(problem(await make().api.start({ prompt: "Anything" })).code).toBe("signin");
  });

  it("names the version when the CLI has no cloud flag", async () => {
    process.env.FAKE_CLOUD_MODE = "old";
    const r = make();
    const p = problem(await r.api.start({ prompt: "Anything" }));
    expect(p.code).toBe("cli-old");
    expect(p.message).toContain("1.0.20");
    expect(r.log().some((l) => l.event === "create")).toBe(false);
  });

  it("refuses a folder that is not a repository before the CLI is asked", async () => {
    const r = make({ root: tmp("codecork-cloud-plain-") });
    expect(problem(await r.api.start({ prompt: "Anything" })).code).toBe("repo");
    expect(r.log().some((l) => l.event === "create")).toBe(false);
  });

  it("does not invent a session from output that names none", async () => {
    const r = make();
    const p = problem(await r.api.start({ prompt: "Nonsense FAKE:garbage" }));
    expect(p.code).toBe("garbage");
    expect(p.fix).toContain("claude.ai/code");
    expect(await r.api.list()).toEqual([]);
  });

  it("passes on the CLI's own words when it fails", async () => {
    const p = problem(await make().api.start({ prompt: "Break FAKE:fail" }));
    expect(p.code).toBe("failed");
    expect(p.message).toContain("Unable to create cloud session");
  });

  it("gives up on a CLI that never answers, and stops it", async () => {
    const r = make({ options: { startTimeout: 700 } });
    const started = Date.now();
    const p = problem(await r.api.start({ prompt: "Wait forever FAKE:hang" }));
    expect(p.code).toBe("timeout");
    expect(p.fix).toContain("claude.ai/code");
    expect(Date.now() - started).toBeLessThan(4000);
    const pid = r.log().find((l) => l.event === "create")!.pid;
    await waitFor(() => !alive(pid), "the CLI to be stopped", 4000);
    expect(await r.api.list()).toEqual([]);
  });

  it("stops at the trust question unless the user agreed, then answers it with yes", async () => {
    process.env.FAKE_CLOUD_MODE = "untrusted";
    const r = make();
    const p = problem(await r.api.start({ prompt: "Needs trust" }));
    expect(p.code).toBe("trust");
    expect(await r.api.list()).toEqual([]);

    const session = ok(await r.api.start({ prompt: "Needs trust", trust: true }));
    expect(session.title).toBe("Needs trust");
    expect(r.log().filter((l) => l.event === "created")).toHaveLength(1);
  });

  it("recognises the CLI's first-run setup and says how to finish it", async () => {
    process.env.FAKE_CLOUD_MODE = "setup";
    const p = problem(await make().api.start({ prompt: "First time" }));
    expect(p.code).toBe("setup");
    expect(p.fix).toContain("`claude`");
  });

  it("says so when the CLI is not there", async () => {
    const p = problem(await make({ claude: path.join(tmp(), "no-such-claude") }).api.start({ prompt: "Anything" }));
    expect(p.code).toBe("cli-missing");
  });

  it("runs several starts side by side and loses none of them", async () => {
    const r = make();
    const results = await Promise.all(["One FAKE:slow", "Two", "Three FAKE:slow"].map((prompt) => r.api.start({ prompt })));
    const sessions = results.map(ok);
    expect(new Set(sessions.map((s) => s.id)).size).toBe(3);
    const listed = await r.api.list();
    expect(listed.map((s) => s.id).sort()).toEqual(sessions.map((s) => s.id).sort());
    expect(listed.every((s) => s.state === "cloud")).toBe(true);
    const saved = JSON.parse(fs.readFileSync(path.join(r.dataDir, "cloud", `${projectKey(r.root)}.json`), "utf8")) as { sessions: CloudSession[] };
    expect(saved.sessions).toHaveLength(3);
  });

  it("treats a second start of the same task as the first one", async () => {
    const r = make();
    const [a, b] = await Promise.all([r.api.start({ prompt: "Same task FAKE:slow" }), r.api.start({ prompt: "Same task FAKE:slow" })]);
    expect(ok(a).id).toBe(ok(b).id);
    expect(r.log().filter((l) => l.event === "create")).toHaveLength(1);
    expect(await r.api.list()).toHaveLength(1);
  });

  it("holds back when too many are starting at once", async () => {
    const r = make();
    const many = ["a", "b", "c", "d", "e"].map((x) => r.api.start({ prompt: `Task ${x} FAKE:slow` }));
    const results = await Promise.all(many);
    expect(results.filter((x) => "error" in x).map((x) => problem(x).code)).toEqual(["busy"]);
    expect(await r.api.list()).toHaveLength(4);
  });

  it("files a session under the project it was started from, even if another is opened meanwhile", async () => {
    const first = makeRepo();
    const second = makeRepo();
    const r = make({ root: first });
    const pending = r.api.start({ prompt: "For the first FAKE:slow" });
    r.open(second);
    expect(await r.api.list()).toEqual([]);
    const session = ok(await pending);
    expect(await r.api.list()).toEqual([]);
    r.open(first);
    expect(await r.api.list()).toEqual([session]);
  });
});

describe.skipIf(WINDOWS)("the list", () => {
  it("survives a restart", async () => {
    const root = makeRepo();
    const first = make({ root });
    const a = ok(await first.api.start({ prompt: "First task" }));
    await sleep(5);
    const b = ok(await first.api.start({ prompt: "Second task" }));
    first.hooks.emit("dispose");

    const second = make({ root, dataDir: first.dataDir });
    expect(await second.api.list()).toEqual([b, a]);
    // Another project in the same data folder has a list of its own.
    second.open(makeRepo());
    expect(await second.api.list()).toEqual([]);
  });

  it("starts empty when its file is damaged, and drops entries that make no sense", async () => {
    const root = makeRepo();
    const dataDir = tmp("codecork-cloud-data-");
    const file = path.join(dataDir, "cloud", `${projectKey(root)}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "{ not json");
    expect(await make({ root, dataDir }).api.list()).toEqual([]);

    const good = { id: "session_01ABCdef234", url: "https://claude.ai/code/session_01ABCdef234", title: "Kept", createdAt: 5, state: "starting" };
    fs.writeFileSync(file, JSON.stringify({ sessions: [good, { id: "../../etc/passwd", url: "javascript:alert(1)", title: "x", createdAt: 1 }, null, 7, { id: "session_01ABCdef235", url: "http://plain.example/x", title: "y", createdAt: 2 }] }));
    const elsewhere = { id: "session_01ABCdef236", url: "https://evil.example/code/session_01ABCdef236", title: "z", createdAt: 3 };
    fs.writeFileSync(file, JSON.stringify({ sessions: [...(JSON.parse(fs.readFileSync(file, "utf8")) as { sessions: unknown[] }).sessions, elsewhere] }));
    const listed = await make({ root, dataDir }).api.list();
    expect(listed).toEqual([{ ...good, state: "cloud" }]);
  });

  it("adds a session started elsewhere by link or id, once", async () => {
    const r = make();
    const byLink = await r.api.add(" https://claude.ai/code/session_01ABCdef234?from=cli&m=0 ", "  From   my phone ");
    expect(byLink).toMatchObject({ id: "session_01ABCdef234", url: "https://claude.ai/code/session_01ABCdef234", title: "From my phone", state: "cloud" });
    expect(await r.api.add("session_01ABCdef234")).toEqual(byLink);
    const byId = await r.api.add("cse_9xYz12345");
    expect(byId.title).toBe("Cloud session 9xYz1234");
    expect(await r.api.add("claude.ai/code/session_01ZZZdef999")).toMatchObject({ id: "session_01ZZZdef999" });
    expect(await r.api.list()).toHaveLength(3);
    expect((await r.api.add("https://evil.example/code/session_01EVILdef999")).url).toBe("https://claude.ai/code/session_01EVILdef999");
    await expect(r.api.add("https://example.com/not-a-session")).rejects.toThrow(/link/);
    await expect(r.api.add(42 as unknown as string)).rejects.toThrow(/link/);
  });

  it("opens a session in the browser, or hands the link back when the host cannot", async () => {
    const r = make();
    const s = ok(await r.api.start({ prompt: "Open me" }));
    expect(await r.api.open(s.id)).toEqual({ url: s.url, opened: true });
    expect(r.opened).toEqual([s.url]);
    await expect(r.api.open("session_01unknown000")).rejects.toThrow(/not on this project's list/);
    await expect(r.api.open("--help")).rejects.toThrow(/not a cloud session id/);

    const web = make({ platform: false });
    const t = ok(await web.api.start({ prompt: "Open me too" }));
    expect(await web.api.open(t.id)).toEqual({ url: t.url, opened: false });
  });

  it("forgets a session without touching the others", async () => {
    const r = make();
    const a = ok(await r.api.start({ prompt: "Keep" }));
    const b = ok(await r.api.start({ prompt: "Drop" }));
    const before = r.pushes.length;
    await r.api.forget(b.id);
    expect(await r.api.list()).toEqual([a]);
    expect(r.pushes.length).toBe(before + 1);
    await r.api.forget("session_01unknown000");
    expect(r.pushes.length).toBe(before + 1);
    r.hooks.emit("dispose");
    expect(await make({ root: r.root, dataDir: r.dataDir }).api.list()).toEqual([a]);
  });
});

describe.skipIf(WINDOWS)("follow-ups", () => {
  it("queues a message into the session, sent on stdin", async () => {
    const r = make();
    const s = ok(await r.api.start({ prompt: "Work" }));
    const text = "--also \"quote\" $(this) and `that`\nsecond line";
    expect(await r.api.send(s.id, text)).toEqual({ ok: true, url: s.url });
    const sent = r.log().find((l) => l.event === "follow-up");
    expect(sent).toMatchObject({ id: s.id, message: text, args: ["-p", "--cloud", s.id, "--output-format", "json"] });
  });

  it("marks a session archived or gone when the CLI says so", async () => {
    const r = make();
    const s = ok(await r.api.start({ prompt: "Work" }));
    expect(problem(await r.api.send(s.id, "hello FAKE:archived")).code).toBe("archived");
    expect((await r.api.list())[0]?.state).toBe("archived");
    expect(problem(await r.api.send(s.id, "hello FAKE:missing")).code).toBe("missing");
    expect((await r.api.list())[0]?.state).toBe("missing");
    // It answered after all (unarchived on the web): back to normal.
    expect(await r.api.send(s.id, "hello again")).toMatchObject({ ok: true });
    expect((await r.api.list())[0]?.state).toBe("cloud");
  });

  it("refuses an empty message, an unknown session, and reports a sign-in problem or a hang", async () => {
    const r = make({ options: { sendTimeout: 600 } });
    const s = ok(await r.api.start({ prompt: "Work" }));
    expect(problem(await r.api.send(s.id, "   ")).code).toBe("invalid");
    await expect(r.api.send("session_01unknown000", "hi")).rejects.toThrow(/list/);
    expect(problem(await r.api.send(s.id, "hi FAKE:hang")).code).toBe("timeout");
    process.env.FAKE_CLOUD_MODE = "signed-out";
    expect(problem(await r.api.send(s.id, "hi")).code).toBe("signin");
  });
});

describe.skipIf(WINDOWS)("teleport", () => {
  it("brings the session into a chat that resumes the local copy", async () => {
    const r = make();
    const s = ok(await r.api.start({ prompt: "Build the sign-in form" }));
    const result = await r.api.teleport(s.id);
    if ("error" in result) throw new Error(result.error.message);
    const chat = r.app.store.chatsFor(r.root).get(result.chat)!;
    expect(chat.title).toBe("Build the sign-in form");
    expect(chat.session).toMatch(/^[0-9a-f-]{36}$/);
    expect(chat.cloud).toEqual({ url: s.url });
    expect(chat.items).toHaveLength(2);
    expect(chat.items[0]).toMatchObject({ kind: "user", text: "Continue the cloud session “Build the sign-in form” on this computer." });
    expect(chat.items[1]).toMatchObject({ kind: "agent", state: "done" });
    expect(JSON.stringify(chat.items[1])).toContain("password reset page");
    expect(r.app.store.chatsFor(r.root).active).toBe(chat.id);
    expect(r.stateSent.n).toBeGreaterThan(0);

    const call = r.log().find((l) => l.event === "teleport")!;
    expect(call.args.slice(0, 2)).toEqual(["--teleport", s.id]);
    expect(call.args).toContain("-p");
    expect(call.args.slice(call.args.indexOf("--output-format"), call.args.indexOf("--output-format") + 2)).toEqual(["--output-format", "json"]);
    expect((await r.api.list())[0]).toMatchObject({ id: s.id, state: "local", chat: chat.id });

    // A second time shows the same chat instead of copying the session again.
    expect(await r.api.teleport(s.id)).toEqual({ chat: chat.id, existing: true });
    expect(r.log().filter((l) => l.event === "teleport")).toHaveLength(1);
  });

  it("refuses while files have uncommitted changes, or while Claude is working here", async () => {
    const r = make();
    const s = ok(await r.api.start({ prompt: "Work" }));
    fs.writeFileSync(path.join(r.root, "README.md"), "# edited\n");
    const dirty = problem(await r.api.teleport(s.id));
    expect(dirty.code).toBe("dirty");
    expect(dirty.fix).toContain("Commit or stash");
    git(r.root, "checkout", "-q", "--", "README.md");

    r.busy.n = 1;
    expect(problem(await r.api.teleport(s.id)).code).toBe("busy");
    expect(r.log().some((l) => l.event === "teleport")).toBe(false);
    expect((await r.api.list())[0]?.state).toBe("cloud");
  });

  it("reports what the CLI says when it cannot fetch the session", async () => {
    const r = make();
    const s = ok(await r.api.start({ prompt: "Work" }));
    process.env.FAKE_CLOUD_MODE = "teleport-fail";
    expect(problem(await r.api.teleport(s.id)).code).toBe("missing");
    expect((await r.api.list())[0]?.state).toBe("missing");
    expect(r.app.store.chatsFor(r.root).list()).toEqual([]);

    process.env.FAKE_CLOUD_MODE = "teleport-dirty";
    expect(problem(await r.api.teleport(s.id)).code).toBe("dirty");
    process.env.FAKE_CLOUD_MODE = "signed-out";
    expect(problem(await r.api.teleport(s.id)).code).toBe("signin");
  });

  it("gives up on a teleport that hangs", async () => {
    const r = make({ options: { teleportTimeout: 600 } });
    const s = ok(await r.api.start({ prompt: "Work" }));
    process.env.FAKE_CLOUD_MODE = "teleport-hang";
    expect(problem(await r.api.teleport(s.id)).code).toBe("timeout");
    // And the next one is not locked out by it.
    process.env.FAKE_CLOUD_MODE = "";
    expect("chat" in (await r.api.teleport(s.id))).toBe(true);
  });
});

describe.skipIf(WINDOWS)("shutting down", () => {
  it("stops a CLI that is still starting a session", async () => {
    const r = make();
    const pending = r.api.start({ prompt: "Never finishes FAKE:hang" });
    const line = await waitFor(() => r.log().find((l) => l.event === "create"), "the CLI to start");
    r.hooks.emit("dispose");
    await waitFor(() => !alive(line.pid), "the CLI to be stopped", 4000);
    expect("error" in (await pending)).toBe(true);
  });
});
