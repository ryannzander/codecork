/**
 * Cloud sessions while they run: the account's list, a session shown as a chat that fills in live, messages
 * and answers going back, the branch coming home, and nothing left running when nobody looks.
 *
 * The CLI here is test/fixtures/cloud/fake-claude with a pretend cloud behind it (FAKE_CLOUD_HOME). That
 * part of the fake is an assumption about a CLI that can list and stream cloud sessions; the suite at the
 * end runs against the fake's copy of what Claude Code 2.1.341 really answers (it can do neither).
 */
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { applyEvent, newChat, type AgentItem, type Chat, type ChatEvent } from "../../src/core/chat";
import type { App, RemoteChats } from "../../src/host/app";
import { cloudService, type CloudApi, type CloudOptions, type CloudOverview, type CloudSession, type StartResult } from "../../src/host/services/cloud";
import { Store } from "../../src/host/store";
import { alive, sleep, tmp, waitFor } from "../fixtures/harness";

const WINDOWS = process.platform === "win32";
const FAKE_CLOUD = path.resolve(__dirname, "../fixtures/cloud/fake-claude");

const git = (cwd: string, ...args: string[]): string => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });

/** A repository with one commit whose remote is an address on GitHub that is never contacted. */
function makeRepo(): string {
  const dir = tmp("codecork-live-proj-");
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "dev@example.com");
  git(dir, "config", "user.name", "Dev");
  git(dir, "config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(dir, "README.md"), "# demo\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "Start");
  git(dir, "remote", "add", "origin", "https://github.com/acme/demo.git");
  git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(dir, "branch", "-q", "--set-upstream-to=origin/main");
  return dir;
}

/** The same, with a real remote next to it that already holds the branch a session "pushed". */
function makeRepoWithRemote(): { dir: string; bare: string } {
  const bare = tmp("codecork-live-remote-");
  git(bare, "init", "-q", "--bare", "-b", "main");
  const dir = tmp("codecork-live-proj-");
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "dev@example.com");
  git(dir, "config", "user.name", "Dev");
  git(dir, "config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(dir, "README.md"), "# demo\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "Start");
  git(dir, "remote", "add", "origin", bare);
  git(dir, "push", "-q", "-u", "origin", "main");
  git(dir, "switch", "-q", "-c", "claude/old-work");
  git(dir, "push", "-q", "origin", "claude/old-work");
  git(dir, "switch", "-q", "main");
  git(dir, "branch", "-q", "-D", "claude/old-work");
  return { dir, bare };
}

/** What the cloud agent would do: commit on a branch and push it, from a clone of its own. */
function pushWork(bare: string, branch: string): void {
  const clone = tmp("codecork-live-agent-");
  git(clone, "clone", "-q", bare, ".");
  git(clone, "config", "user.email", "agent@example.com");
  git(clone, "config", "user.name", "Agent");
  git(clone, "config", "commit.gpgsign", "false");
  git(clone, "switch", "-q", "-c", branch);
  fs.appendFileSync(path.join(clone, "README.md"), "A line from the cloud.\n");
  fs.writeFileSync(path.join(clone, "login.html"), "<form></form>\n");
  git(clone, "add", "-A");
  git(clone, "commit", "-q", "-m", "Add login");
  git(clone, "push", "-q", "origin", branch);
}

interface LogLine {
  pid: number;
  args: string[];
  event?: string;
  id?: string;
  message?: unknown;
  why?: string;
}

interface Rig {
  api: CloudApi;
  remote: RemoteChats;
  app: App;
  root: string;
  dataDir: string;
  world: string;
  pushes: { service: string; name: string; data: Record<string, unknown> }[];
  events: ChatEvent[];
  hooks: EventEmitter;
  log(): LogLine[];
  count(event: string): number;
  /** As the app does when its windows come and go. */
  windows(n: number): void;
  mode(text: string): void;
  dispose(): void;
}

const QUICK: CloudOptions = {
  startTimeout: 8000,
  sendTimeout: 5000,
  teleportTimeout: 8000,
  probeTimeout: 8000,
  quiet: 40,
  linger: 150,
  noteBranches: false,
  live: { pollActive: 80, pollIdle: 250, pollBackground: 120, pollMax: 1500, lease: 700, settle: 30, retry: 60, maxRetry: 300 },
};

let n = 0;
const sessionId = (): string => `session_01${String(++n).padStart(4, "0")}${"A".repeat(18)}`;

/** A session that exists in the pretend cloud without having been started here (the web, a phone). */
function elsewhere(world: string, s: { id?: string; title?: string; prompt?: string; repo?: string; base?: string; steps?: object[]; archived?: boolean; ago?: number }): string {
  const id = s.id ?? sessionId();
  fs.mkdirSync(path.join(world, "sessions"), { recursive: true });
  fs.writeFileSync(path.join(world, "sessions", `${id}.json`), JSON.stringify({ id, title: s.title ?? "From elsewhere", prompt: s.prompt ?? "Do the thing", repo: s.repo ?? "acme/demo", base: s.base ?? "main", steps: s.steps, archived: s.archived, createdAt: Date.now() - (s.ago ?? 0) }));
  return id;
}

function rig(opts: { root?: string; dataDir?: string; world?: string | false; options?: CloudOptions } = {}): Rig {
  const dataDir = opts.dataDir ?? tmp("codecork-live-data-");
  const logFile = path.join(tmp("codecork-live-log-"), "log.jsonl");
  const modeFile = path.join(tmp("codecork-live-mode-"), "mode");
  const world = opts.world === false ? "" : (opts.world ?? tmp("codecork-live-world-"));
  process.env.FAKE_CLOUD_LOG = logFile;
  process.env.FAKE_CLOUD_MODE_FILE = modeFile;
  if (world) process.env.FAKE_CLOUD_HOME = world;
  else delete process.env.FAKE_CLOUD_HOME;
  const root = opts.root ?? makeRepo();
  const pushes: Rig["pushes"] = [];
  const events: ChatEvent[] = [];
  const hooks = new EventEmitter();
  let windows = 1;
  const app = {
    opts: { dataDir, platform: { openExternal: () => undefined } },
    settings: { get: () => ({ claudePath: FAKE_CLOUD }) },
    store: new Store(dataDir),
    hooks,
    root: () => root,
    session: () => ({ tasks: { busy: 0 } }),
    push: (service: string, name: string, data: Record<string, unknown>) => void pushes.push({ service, name, data }),
    pushState: () => undefined,
    postEvent: (_root: string, e: ChatEvent) => void events.push(e),
    log: () => undefined,
    get windows() {
      return windows;
    },
    remote: undefined as RemoteChats | undefined,
  };
  const api = cloudService(app as unknown as App, { ...QUICK, ...opts.options, live: { ...QUICK.live, ...opts.options?.live } }) as unknown as CloudApi;
  const log = (): LogLine[] =>
    fs.existsSync(logFile)
      ? fs
          .readFileSync(logFile, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l) as LogLine)
      : [];
  let disposed = false;
  return {
    api,
    remote: app.remote!,
    app: app as unknown as App,
    root,
    dataDir,
    world,
    pushes,
    events,
    hooks,
    log,
    count: (event) => log().filter((l) => l.event === event).length,
    windows: (count) => {
      windows = count;
      hooks.emit("windows", count);
    },
    mode: (text) => fs.writeFileSync(modeFile, text),
    dispose: () => {
      if (disposed) return;
      disposed = true;
      hooks.emit("dispose");
    },
  };
}

const rigs: Rig[] = [];
const make = (...a: Parameters<typeof rig>): Rig => {
  const r = rig(...a);
  rigs.push(r);
  return r;
};

const ok = (r: StartResult): CloudSession => {
  if ("error" in r) throw new Error(`start failed: ${r.error.code} ${r.error.message}`);
  return r.session;
};
const fine = <T>(r: T): Exclude<T, { error: unknown }> => {
  if (r && typeof r === "object" && "error" in r) throw new Error(`failed: ${JSON.stringify(r.error)}`);
  return r as Exclude<T, { error: unknown }>;
};
const problem = (r: unknown): { code: string; message: string; fix?: string } => {
  if (!r || typeof r !== "object" || !("error" in r)) throw new Error("expected an error");
  return (r as { error: { code: string; message: string; fix?: string } }).error;
};

const chatOf = (r: Rig, id: string): Chat => r.remote.chat(`cloud-${id}`) as Chat;
const turns = (chat: Chat): AgentItem[] => chat.items.filter((i): i is AgentItem => i.kind === "agent");
const texts = (chat: Chat): string[] => turns(chat).flatMap((t) => t.blocks.flatMap((b) => (b.type === "text" ? [b.text] : [])));
const said = (chat: Chat | undefined, text: string): boolean => !!chat && texts(chat).some((t) => t.includes(text));
const mine = async (r: Rig, id: string, fresh = false): Promise<CloudSession> => (await r.api.overview(fresh)).sessions.find((s) => s.id === id)!;
const settled = (r: Rig, id: string, phase: string): Promise<CloudSession> => waitFor(async () => {
  const s = await mine(r, id);
  return s?.phase === phase ? s : undefined;
}, `the session to be ${phase}`);
const notes = (r: Rig, id: string): string[] => r.pushes.filter((p) => p.service === "cloud" && p.name === "notify" && p.data.id === id).map((p) => String(p.data.kind));
/** Waits until the session's news has been told `count` times: that comes a moment after the state itself, once a burst of messages has settled. */
const announced = (r: Rig, id: string, count: number): Promise<boolean> => waitFor(() => notes(r, id).length >= count, `notification ${count}`);
/** The CLI processes that are streaming a session right now. */
const streaming = (r: Rig): number[] => {
  const ended = new Set(r.log().filter((l) => l.event === "attach-end").map((l) => l.pid));
  return r.log().filter((l) => l.event === "attach" && !ended.has(l.pid) && alive(l.pid)).map((l) => l.pid);
};

beforeEach(() => {
  delete process.env.FAKE_CLOUD_MODE;
});

afterEach(() => {
  for (const r of rigs.splice(0)) r.dispose();
  delete process.env.FAKE_CLOUD_HOME;
  delete process.env.FAKE_CLOUD_MODE_FILE;
  delete process.env.FAKE_CLOUD_LOG;
});

describe.skipIf(WINDOWS)("the account's sessions", () => {
  it("lists what the account has: this repository's sessions are kept, the others only shown", async () => {
    const r = make();
    const here = elsewhere(r.world, { title: "Add login", steps: [{ wait: 60_000 }], ago: 5000 });
    const other = elsewhere(r.world, { title: "Another repo", repo: "acme/other", steps: [{ end: true }], ago: 9000 });
    elsewhere(r.world, { title: "Old one", archived: true, steps: [{ end: true }] });

    const o = await r.api.overview();
    expect(o.listing).toBe("live");
    expect(o.problem).toBeUndefined();
    expect(o.sessions.map((s) => s.title)).toEqual(["Add login", "Another repo"]);
    expect(o.sessions[0]).toMatchObject({ id: here, state: "cloud", phase: "working", repo: "acme/demo", branch: "main", url: `https://claude.ai/code/${here}` });
    expect(o.sessions[0]!.listed).toBeUndefined();
    expect(o.sessions[1]).toMatchObject({ id: other, phase: "done", repo: "acme/other", listed: true });
    // Nothing of the bookkeeping reaches the window.
    expect(o.sessions[0]).not.toHaveProperty("mirror");
    expect(o.sessions[0]).not.toHaveProperty("heads");
    expect((await r.api.list()).map((s) => s.id)).toEqual([here]);
    // Finding a session that was already finished or busy is not news.
    expect(r.pushes.filter((p) => p.name === "notify")).toEqual([]);
    expect(o.attention).toBe(0);
  });

  it("says when a session finishes or needs an answer, once, and until it was looked at", async () => {
    const r = make();
    const id = elsewhere(r.world, { title: "Short job", steps: [{ wait: 350 }, { say: "Done." }, { end: true }] });
    const asking = elsewhere(r.world, { title: "Needs you", steps: [{ wait: 350 }, { question: "Which one?", options: ["A", "B"] }, { end: true }] });
    const foreign = elsewhere(r.world, { title: "Not ours", repo: "acme/other", steps: [{ wait: 350 }, { end: true }] });
    expect((await mine(r, id)).phase).toBe("working");

    // Nobody is looking at the list, but something is running: it is still asked about, slowly.
    await waitFor(() => notes(r, id).length > 0 && notes(r, asking).length > 0, "both notifications");
    expect(notes(r, id)).toEqual(["done"]);
    expect(notes(r, asking)).toEqual(["waiting"]);
    expect(notes(r, foreign)).toEqual([]);
    expect(r.pushes.find((p) => p.name === "notify" && p.data.id === id)!.data).toEqual({ root: r.root, id, title: "Short job", kind: "done" });

    const o = await r.api.overview();
    expect(o.attention).toBe(2);
    expect(o.sessions.find((s) => s.id === id)).toMatchObject({ phase: "done", unread: true });
    r.api.seen(id);
    r.api.seen(asking);
    expect((await r.api.overview()).attention).toBe(0);
    await sleep(400);
    expect(notes(r, id)).toEqual(["done"]);
    expect(notes(r, asking)).toEqual(["waiting"]);
  });

  it("asks only while someone would see the answer, and not at all once the window is gone", async () => {
    const r = make();
    elsewhere(r.world, { steps: [{ end: true }], ago: 1000 });
    await r.api.overview();
    expect(r.count("agents")).toBe(1);
    // Nothing is running and the view is not on screen: no reason to ask again.
    await sleep(500);
    expect(r.count("agents")).toBe(1);

    // The view shows: asked now and then, for as long as it keeps saying so.
    r.api.focus(true);
    await waitFor(() => r.count("agents") >= 2, "a poll while the view shows");
    const renew = setInterval(() => r.api.focus(true), 150);
    await waitFor(() => r.count("agents") >= 4, "more polls while it stays");
    clearInterval(renew);
    // It stopped saying so (the tab was closed without a word): the polling runs out on its own.
    await sleep(1200);
    const after = r.count("agents");
    await sleep(700);
    expect(r.count("agents")).toBe(after);

    // A busy session keeps it going in the background, until the last window closes.
    elsewhere(r.world, { steps: [{ wait: 60_000 }] });
    await r.api.overview(true);
    const busy = r.count("agents");
    await waitFor(() => r.count("agents") >= busy + 2, "background polls for the busy session");
    r.windows(0);
    await sleep(300);
    const gone = r.count("agents");
    await sleep(600);
    expect(r.count("agents")).toBe(gone);
    r.windows(1);
    await waitFor(() => r.count("agents") > gone, "polling to pick up again with a window");
  });

  it("says why the cloud could not be asked, and recovers", async () => {
    const r = make();
    elsewhere(r.world, { steps: [{ end: true }] });
    r.mode("signed-out");
    expect((await r.api.overview()).problem).toMatchObject({ reason: "signin" });
    r.mode("offline");
    const off = await r.api.overview(true);
    expect(off.problem).toMatchObject({ reason: "offline", message: "The cloud could not be reached." });
    r.mode("");
    const back = await r.api.overview(true);
    expect(back.problem).toBeUndefined();
    expect(back.sessions).toHaveLength(1);
  });

  it("backs off while the cloud keeps failing", async () => {
    const r = make({ options: { live: { pollIdle: 60, pollMax: 5000 } } });
    elsewhere(r.world, { steps: [{ end: true }] });
    await r.api.overview();
    r.mode("offline");
    const renew = setInterval(() => r.api.focus(true), 100);
    r.api.focus(true);
    const from = r.count("agents");
    await sleep(1500);
    clearInterval(renew);
    // 60, 120, 240, 480, 960 ms apart: five more in a second and a half, not twenty-five.
    const asked = r.count("agents") - from;
    expect(asked).toBeGreaterThanOrEqual(2);
    expect(asked).toBeLessThanOrEqual(6);
  });

  it("keeps a session off the list once it was taken off, and takes it back when it is opened", async () => {
    const r = make();
    const id = elsewhere(r.world, { title: "Add login", steps: [{ end: true }] });
    const other = elsewhere(r.world, { title: "Another repo", repo: "acme/other", steps: [{ end: true }] });
    await r.api.overview();
    await r.api.forget(id);
    expect((await r.api.overview(true)).sessions.map((s) => s.id)).toEqual([other]);
    expect(await r.api.list()).toEqual([]);

    // Opening one that is only listed makes it this project's.
    const w = fine(await r.api.watch(other));
    expect(w.chat).toBe(`cloud-${other}`);
    expect((await r.api.list()).map((s) => s.id)).toEqual([other]);
    expect(problem(await r.api.watch("session_01NOPE00000000000000")).code).toBe("missing");
    expect(problem(await r.api.watch(7 as unknown as string)).code).toBe("missing");
  });
});

describe.skipIf(WINDOWS)("a session as a chat", () => {
  it("fills in as the agent works and ends with the branch and pull request it made", async () => {
    const r = make();
    const s = ok(await r.api.start({ prompt: "Add a login page FAKE:pr" }));
    expect(s).toMatchObject({ state: "cloud", repo: "acme/demo", branch: "main" });
    const w = fine(await r.api.watch(s.id));
    expect(w.chat).toBe(`cloud-${s.id}`);
    expect(r.remote.owns(w.chat)).toBe(true);
    expect(r.remote.owns("c1")).toBe(false);
    // The task is in the thread before the cloud has said a word.
    expect(chatOf(r, s.id).items[0]).toMatchObject({ kind: "user", text: "Add a login page FAKE:pr" });
    expect(chatOf(r, s.id).cloud).toEqual({ url: s.url });

    await settled(r, s.id, "done");
    await announced(r, s.id, 1);
    const done = await mine(r, s.id);
    const chat = chatOf(r, s.id);
    expect(chat.items.map((i) => i.kind)).toEqual(["user", "agent"]);
    const turn = turns(chat)[0]!;
    expect(turn.state).toBe("done");
    expect(turn.blocks.map((b) => (b.type === "tool" ? `${b.kind}:${b.label}` : b.type === "text" ? b.text : b.type))).toEqual(["Making the change.", "edit:README.md", "run:git push -u origin claude/add-login-x1", "I opened a pull request: https://github.com/acme/demo/pull/7"]);
    expect(done.work).toEqual({ branch: "claude/add-login-x1", pr: "https://github.com/acme/demo/pull/7" });
    expect(done.stream).toBe("live");
    expect(done.unread).toBe(true);
    expect(notes(r, s.id)).toEqual(["done"]);
    expect((await r.api.overview()).streams).toBe(true);

    // The window got exactly the events that built the saved chat.
    const rebuilt = newChat(chat.id);
    rebuilt.items.push(chat.items[0]!);
    for (const e of r.events) applyEvent(rebuilt, e);
    expect(rebuilt.items).toEqual(chat.items);
  });

  it("types the agent's text out while it is being written", async () => {
    const r = make();
    // The pretend cloud only types text out for a stream that is already open, so the writing starts well after
    // the window began watching: on a busy machine, attaching alone can take a few hundred milliseconds.
    const id = elsewhere(r.world, { prompt: "Go", steps: [{ wait: 1500 }, { stream: "Looking at the project first." }, { wait: 60_000 }] });
    await r.api.overview();
    fine(await r.api.watch(id));
    // Still looking, as an open tab is: the stream is kept past its first lease.
    const looking = setInterval(() => void r.api.watch(id), 200);
    try {
      await waitFor(() => said(chatOf(r, id), "Looking at the project first."), "the paragraph");
    } finally {
      clearInterval(looking);
    }
    expect(r.events.filter((e) => e.type === "delta").map((e) => (e.type === "delta" ? e.text : "")).join("")).toBe("Looking at the project first.");
    expect(turns(chatOf(r, id))[0]!.blocks).toEqual([{ type: "text", text: "Looking at the project first." }]);
  });

  it("shows a session from elsewhere from its beginning, and adds nothing when it is opened again", async () => {
    const r = make();
    const id = elsewhere(r.world, { prompt: "Fix the build", steps: [{ say: "One." }, { use: "Bash", input: { command: "make" }, result: "built" }, { say: "Two." }, { end: true }], ago: 60_000 });
    await r.api.overview();
    fine(await r.api.watch(id));
    await waitFor(() => turns(chatOf(r, id))[0]?.state === "done", "the replay");
    const first = JSON.stringify(chatOf(r, id).items);
    expect(chatOf(r, id).items[0]).toMatchObject({ kind: "user", text: "Fix the build" });
    expect(texts(chatOf(r, id))).toEqual(["One.", "Two."]);
    // History is not news.
    expect(notes(r, id)).toEqual([]);

    r.api.unwatch(id);
    await waitFor(() => streaming(r).length === 0, "the stream to close");
    const sent = r.events.length;
    fine(await r.api.watch(id));
    await waitFor(() => r.count("attach") === 2 && streaming(r).length === 1, "the second stream");
    await sleep(300);
    expect(JSON.stringify(chatOf(r, id).items)).toBe(first);
    expect(r.events.length).toBe(sent);
  });

  it("holds the stream only while the tab keeps asking for it", async () => {
    const r = make();
    const id = elsewhere(r.world, { steps: [{ say: "Hello." }, { wait: 60_000 }] });
    await r.api.overview();
    fine(await r.api.watch(id));
    await waitFor(() => streaming(r).length === 1, "the stream");
    const [pid] = streaming(r);
    // Renewed: it stays, well past one lease.
    for (let i = 0; i < 8; i++) {
      await sleep(200);
      fine(await r.api.watch(id));
    }
    expect(alive(pid!)).toBe(true);
    expect(r.count("attach")).toBe(1);
    // Not renewed (the window reloaded, the tab crashed): it is let go.
    await waitFor(() => !alive(pid!), "the stream to be let go", 4000);
    expect((await mine(r, id)).stream).toBeUndefined();
  });

  it("stops every stream when the last window closes, when another project opens, and when the app quits", async () => {
    const r = make();
    const a = elsewhere(r.world, { steps: [{ say: "A." }, { wait: 60_000 }] });
    const b = elsewhere(r.world, { steps: [{ say: "B." }, { wait: 60_000 }] });
    await r.api.overview();
    fine(await r.api.watch(a));
    fine(await r.api.watch(b));
    await waitFor(() => streaming(r).length === 2, "both streams");
    const first = streaming(r);
    r.windows(0);
    await waitFor(() => first.every((pid) => !alive(pid)), "the streams to stop with the window");

    r.windows(1);
    fine(await r.api.watch(a));
    await waitFor(() => streaming(r).length === 1, "a stream again");
    const second = streaming(r);
    r.hooks.emit("project");
    await waitFor(() => second.every((pid) => !alive(pid)), "the stream to stop with the project");

    fine(await r.api.watch(b));
    await waitFor(() => streaming(r).length === 1, "a stream once more");
    const third = streaming(r);
    r.dispose();
    await waitFor(() => third.every((pid) => !alive(pid)), "the stream to stop with the app");
    const polls = r.count("agents");
    await sleep(400);
    expect(r.count("agents")).toBe(polls);
    expect(r.count("attach")).toBe(4);
  });

  it("picks up after the network drops, without losing or repeating anything", async () => {
    const r = make();
    const id = elsewhere(r.world, { prompt: "Count", steps: [{ wait: 100 }, { say: "one" }, { wait: 500 }, { say: "two" }, { wait: 500 }, { say: "three" }, { end: true }] });
    await r.api.overview();
    fine(await r.api.watch(id));
    await waitFor(() => said(chatOf(r, id), "one"), "the first line");
    r.mode("offline");
    const dropped = await waitFor(async () => {
      const s = await mine(r, id);
      return s.stream === "retrying" ? s : undefined;
    }, "the stream to notice the drop");
    expect(dropped.streamDetail).toBe("The cloud could not be reached.");
    // "two" is said while nobody is connected.
    await sleep(600);
    expect(texts(chatOf(r, id))).toEqual(["one"]);
    const renew = setInterval(() => void r.api.watch(id), 150);
    r.mode("");
    await waitFor(() => turns(chatOf(r, id))[0]?.state === "done", "the rest to arrive");
    clearInterval(renew);
    expect(texts(chatOf(r, id))).toEqual(["one", "two", "three"]);
    expect(chatOf(r, id).items.map((i) => i.kind)).toEqual(["user", "agent"]);
    expect((await mine(r, id)).stream).toBe("live");
    expect(r.count("attach")).toBeGreaterThanOrEqual(3);
  });

  it("carries on in the same turn after the app was restarted", async () => {
    const world = tmp("codecork-live-world-");
    const a = make({ world });
    const id = elsewhere(world, { prompt: "Count", steps: [{ wait: 100 }, { say: "one" }, { use: "Bash", input: { command: "sleep 1" }, result: "slept", takes: 700 }, { say: "two" }, { end: true }] });
    await a.api.overview();
    fine(await a.api.watch(id));
    await waitFor(() => said(chatOf(a, id), "one") && turns(chatOf(a, id))[0]!.blocks.length === 2, "the first line and the tool");
    await sleep(60);
    a.dispose();
    await waitFor(() => streaming(a).length === 0, "the stream to stop");

    const b = make({ world, root: a.root, dataDir: a.dataDir });
    expect((await b.api.list()).map((s) => s.id)).toEqual([id]);
    fine(await b.api.watch(id));
    // What was saved is there at once, and the turn that was running is running again, not cut off.
    expect(texts(chatOf(b, id))).toEqual(["one"]);
    expect(turns(chatOf(b, id))[0]!.state).toBe("running");
    await waitFor(() => turns(chatOf(b, id))[0]?.state === "done", "the turn to finish");
    const chat = chatOf(b, id);
    expect(chat.items.map((i) => i.kind)).toEqual(["user", "agent"]);
    expect(turns(chat)[0]!.blocks.map((x) => (x.type === "text" ? x.text : x.type === "tool" ? `${x.label}=${x.output}` : x.type))).toEqual(["one", "sleep 1=slept", "two"]);
    // It was working when the app went away, so its finishing is news now.
    await settled(b, id, "done");
    await announced(b, id, 1);
    expect(notes(b, id)).toEqual(["done"]);
  });
});

describe.skipIf(WINDOWS)("steering a session", () => {
  it("sends a follow-up through the open stream and shows the answer under it", async () => {
    const r = make();
    const s = ok(await r.api.start({ prompt: "Warm up FAKE:idle" }));
    const { chat } = fine(await r.api.watch(s.id));
    await settled(r, s.id, "done");
    await announced(r, s.id, 1);
    expect(await r.remote.send(chat, "Also add tests", [])).toEqual({ chat });
    // Shown at once, with the agent "thinking" under it.
    expect(chatOf(r, s.id).items.at(-2)).toMatchObject({ kind: "user", text: "Also add tests" });
    expect(turns(chatOf(r, s.id)).at(-1)!.state).toBe("running");
    await waitFor(() => said(chatOf(r, s.id), "Got it: Also add tests") && turns(chatOf(r, s.id)).at(-1)!.state === "done", "the answer");
    const c = chatOf(r, s.id);
    expect(c.items.filter((i) => i.kind === "user").map((i) => (i.kind === "user" ? i.text : ""))).toEqual(["Warm up FAKE:idle", "Also add tests"]);
    expect(c.items.map((i) => i.kind)).toEqual(["user", "agent", "user", "agent"]);
    expect(r.log().some((l) => l.event === "attach-in" && (l.message as { type?: string }).type === "user")).toBe(true);
    // No one-shot send was needed.
    expect(r.count("follow-up")).toBe(0);
    await announced(r, s.id, 2);
    expect(notes(r, s.id)).toEqual(["done", "done"]);
  });

  it("refuses what a cloud session cannot take, in words", async () => {
    const r = make();
    const s = ok(await r.api.start({ prompt: "Warm up FAKE:idle" }));
    const { chat } = fine(await r.api.watch(s.id));
    expect(await r.remote.send(chat, "look", ["data:image/png;base64,AAAA"])).toEqual({ error: "Pictures cannot be sent to a cloud session from here. Open it in the browser to send them." });
    expect(await r.remote.send(chat, "   ", [])).toMatchObject({ error: expect.stringContaining("Write a message first.") });
    expect(await r.remote.send("cloud-session_01NOPE00000000000000", "hi", [])).toEqual({ error: "That cloud session is not on this project's list any more." });
    expect(await r.remote.send("cloud-../../x", "hi", [])).toMatchObject({ error: expect.any(String) });
    expect(r.remote.chat("cloud-session_01NOPE00000000000000")).toBeUndefined();
  });

  it("answers a permission question, yes or no", async () => {
    for (const allow of [true, false]) {
      const r = make();
      const s = ok(await r.api.start({ prompt: "Clean up FAKE:permission" }));
      const { chat } = fine(await r.api.watch(s.id));
      const card = await waitFor(() => turns(chatOf(r, s.id))[0]?.blocks.find((b) => b.type === "ask"), "the question's card");
      const waiting = await settled(r, s.id, "waiting");
      expect(waiting.question).toBeUndefined();
      expect(card).toMatchObject({ type: "ask", title: "Run a command", detail: "rm -rf build", state: "pending" });
      await announced(r, s.id, 1);
      expect(notes(r, s.id)).toEqual(["waiting"]);

      r.remote.answer(chat, (card as { id: string }).id, allow);
      await settled(r, s.id, "done");
      expect(turns(chatOf(r, s.id))[0]!.blocks.find((b) => b.type === "ask")).toMatchObject({ state: allow ? "allowed" : "denied" });
      expect(said(chatOf(r, s.id), allow ? "Cleaned up (allowed)." : "Cleaned up (denied).")).toBe(true);
      await announced(r, s.id, 2);
      expect(notes(r, s.id)).toEqual(["waiting", "done"]);
      // Answering twice, or answering something that is not a question of this chat, does nothing.
      r.remote.answer(chat, (card as { id: string }).id, true);
      r.remote.answer(chat, "nope", true);
      r.remote.answer(chat, 5 as unknown as string, true);
      r.dispose();
    }
  });

  it("answers a question in words, by its number or by typing", async () => {
    const r = make();
    const s = ok(await r.api.start({ prompt: "Build it FAKE:question" }));
    const { chat } = fine(await r.api.watch(s.id));
    const asked = (id: string): Promise<CloudSession> => waitFor(async () => {
      const x = await mine(r, id);
      return x.question ? x : undefined;
    }, "the question");
    const waiting = await asked(s.id);
    expect(waiting.phase).toBe("waiting");
    expect(waiting.question).toEqual({ text: "Which database should I use?", options: ["Postgres", "SQLite"] });
    expect(said(chatOf(r, s.id), "**Which database should I use?**\n1. Postgres\n2. SQLite")).toBe(true);
    expect(fine(await r.api.reply(s.id, "2"))).toEqual({ ok: true });
    await settled(r, s.id, "done");
    expect(said(chatOf(r, s.id), "Thanks, going with SQLite.")).toBe(true);
    expect((await mine(r, s.id)).question).toBeUndefined();
    expect(chatOf(r, s.id).items.filter((i) => i.kind === "user").map((i) => (i.kind === "user" ? i.text : ""))).toEqual(["Build it FAKE:question", "SQLite"]);

    // The composer works for it too: what is typed while a question waits is its answer.
    const t = ok(await r.api.start({ prompt: "Build another FAKE:question" }));
    const second = fine(await r.api.watch(t.id));
    await asked(t.id);
    expect(await r.remote.send(second.chat, "MariaDB", [])).toEqual({ chat: second.chat });
    await settled(r, t.id, "done");
    expect(said(chatOf(r, t.id), "Thanks, going with MariaDB.")).toBe(true);
    expect(chat).not.toBe(second.chat);
  });

  it("stops the running turn", async () => {
    const r = make();
    const id = elsewhere(r.world, { prompt: "Long job", steps: [{ wait: 80 }, { say: "Working on it." }, { wait: 60_000 }, { say: "Never said." }] });
    await r.api.overview();
    const { chat } = fine(await r.api.watch(id));
    await waitFor(() => said(chatOf(r, id), "Working on it."), "the first line");
    r.remote.stop(chat);
    await waitFor(() => turns(chatOf(r, id))[0]?.state === "stopped", "the turn to stop");
    expect((await settled(r, id, "stopped")).phase).toBe("stopped");
    expect(r.log().some((l) => l.event === "attach-in" && (l.message as { request?: { subtype?: string } }).request?.subtype === "interrupt")).toBe(true);
    // Stopping is not the session finishing on its own: nothing to announce.
    expect(notes(r, id)).toEqual([]);
    // It takes a new message afterwards.
    expect(await r.remote.send(chat, "Try again", [])).toEqual({ chat });
    await waitFor(() => said(chatOf(r, id), "Got it: Try again"), "the next answer");
  });

  it("says so when a stop or an answer cannot be delivered", async () => {
    const r = make();
    const id = elsewhere(r.world, { steps: [{ say: "Hi." }, { wait: 60_000 }] });
    await r.api.overview();
    // Not open: there is nothing to carry the stop.
    expect(problem(await r.api.stop(id)).message).toBe("This session cannot be stopped from here right now.");
    expect(problem(await r.api.stop("session_01NOPE00000000000000")).code).toBe("missing");
    const { chat } = fine(await r.api.watch(id));
    await waitFor(() => said(chatOf(r, id), "Hi."), "the stream");
    r.mode("offline");
    await waitFor(async () => (await mine(r, id)).stream === "retrying", "the drop");
    r.remote.stop(chat);
    expect(r.pushes.filter((p) => p.name === "say").at(-1)!.data).toMatchObject({ id, message: "This session cannot be stopped from here right now.", fix: "It is reconnecting: try again in a moment." });
  });
});

describe.skipIf(WINDOWS)("bringing the work back", () => {
  it("compares the session's branch with where it started and checks it out", async () => {
    const { dir, bare } = makeRepoWithRemote();
    pushWork(bare, "claude/add-login-x1");
    const r = make({ root: dir, options: { noteBranches: true } });
    const s = ok(await r.api.start({ prompt: "Add a login page FAKE:pr" }));
    // Nothing is known about its branch until it says so.
    expect(problem(await r.api.changes(s.id)).code).toBe("missing");
    expect(problem(await r.api.checkout(s.id)).code).toBe("missing");
    fine(await r.api.watch(s.id));
    await settled(r, s.id, "done");

    const changes = fine(await r.api.changes(s.id));
    expect(changes).toEqual({ branch: "claude/add-login-x1", base: "origin/main", commits: 1, files: [{ file: "README.md", added: 1, removed: 0 }, { file: "login.html", added: 1, removed: 0 }] });
    const diff = fine(await r.api.diff(s.id, "README.md"));
    expect(diff).toContain("+A line from the cloud.");
    expect(diff).not.toContain("login.html");
    expect(problem(await r.api.diff(s.id, "")).code).toBe("invalid");
    expect(problem(await r.api.diff(s.id, { path: "x" } as unknown as string)).code).toBe("invalid");
    // A name that looks like an option is still only a path.
    expect(fine(await r.api.diff(s.id, "--output=/tmp/x"))).toBe("");
    // Comparing touched nothing in the folder.
    expect(git(dir, "status", "--porcelain").trim()).toBe("");
    expect(git(dir, "branch", "--show-current").trim()).toBe("main");

    // Unsaved work in tracked files is never switched away from.
    fs.appendFileSync(path.join(dir, "README.md"), "mine\n");
    expect(problem(await r.api.checkout(s.id))).toMatchObject({ code: "dirty", message: "1 file has uncommitted changes." });
    expect(git(dir, "branch", "--show-current").trim()).toBe("main");
    git(dir, "checkout", "-q", "--", "README.md");

    expect(fine(await r.api.checkout(s.id))).toEqual({ ok: true, branch: "claude/add-login-x1" });
    expect(git(dir, "branch", "--show-current").trim()).toBe("claude/add-login-x1");
    expect(fs.existsSync(path.join(dir, "login.html"))).toBe(true);
    expect(git(dir, "rev-parse", "--abbrev-ref", "@{upstream}").trim()).toBe("origin/claude/add-login-x1");

    // The session pushes more; opening it again moves the local branch forward.
    const again = tmp("codecork-live-agent-");
    git(again, "clone", "-q", "-b", "claude/add-login-x1", bare, ".");
    git(again, "config", "user.email", "agent@example.com");
    git(again, "config", "user.name", "Agent");
    fs.writeFileSync(path.join(again, "more.txt"), "more\n");
    git(again, "add", "-A");
    git(again, "commit", "-q", "-m", "More");
    git(again, "push", "-q", "origin", "claude/add-login-x1");
    git(dir, "switch", "-q", "main");
    expect(fine(await r.api.checkout(s.id))).toEqual({ ok: true, branch: "claude/add-login-x1" });
    expect(fs.existsSync(path.join(dir, "more.txt"))).toBe(true);
  });

  it("finds the branch of a session that never said which one it pushed", async () => {
    const { dir, bare } = makeRepoWithRemote();
    const r = make({ root: dir, options: { noteBranches: true } });
    const s = ok(await r.api.start({ prompt: "Quiet work FAKE:idle" }));
    // The branches that were there when it started are remembered, so they are not offered as its work.
    await waitFor(() => {
      try {
        return JSON.stringify(JSON.parse(fs.readFileSync(path.join(r.dataDir, "cloud", fs.readdirSync(path.join(r.dataDir, "cloud")).find((f) => f.endsWith(".json") && !f.endsWith(".chats.json"))!), "utf8"))).includes("claude/old-work");
      } catch {
        return false;
      }
    }, "the remote's branches to be noted");
    expect(fine(await r.api.candidates(s.id))).toEqual([]);
    pushWork(bare, "claude/quiet-work-9z");
    expect(fine(await r.api.candidates(s.id))).toEqual(["claude/quiet-work-9z"]);

    for (const bad of ["--upload-pack=touch /tmp/x", "-x", "a..b", "", "x".repeat(300), 5, null]) expect(problem(await r.api.setBranch(s.id, bad as string)).code).toBe("invalid");
    expect(fine(await r.api.setBranch(s.id, "claude/quiet-work-9z"))).toEqual({ ok: true });
    expect((await mine(r, s.id)).work).toEqual({ branch: "claude/quiet-work-9z" });
    expect(fine(await r.api.changes(s.id)).files.map((f) => f.file)).toEqual(["README.md", "login.html"]);
  });

  it("says plainly when the branch is not on the remote or the remote cannot be reached", async () => {
    const { dir } = makeRepoWithRemote();
    const r = make({ root: dir });
    const s = ok(await r.api.start({ prompt: "Quiet work FAKE:idle" }));
    fine(await r.api.setBranch(s.id, "claude/never-pushed"));
    expect(problem(await r.api.changes(s.id))).toMatchObject({ code: "missing", message: "That branch is not on the remote (yet)." });
    git(dir, "remote", "set-url", "origin", "https://user:s3cret@127.0.0.1:1/acme/demo.git");
    const p = problem(await r.api.checkout(s.id));
    expect(p.code).toBe("offline");
    expect(JSON.stringify(p)).not.toContain("s3cret");
  });
});

describe.skipIf(WINDOWS)("with the CLI as it is today (2.1.341: no list of cloud sessions, no stream)", () => {
  it("shows the sessions started here, without claiming to know what they are doing", async () => {
    const r = make({ world: false });
    const s = ok(await r.api.start({ prompt: "Add a login page" }));
    const o: CloudOverview = await r.api.overview();
    expect(o.listing).toBe("local");
    expect(o.problem).toBeUndefined();
    expect(o.sessions.map((x) => x.id)).toEqual([s.id]);
    expect(o.sessions[0]!.phase).toBeUndefined();
    // Not asked about in the background: there is nothing to learn.
    const asked = r.count("agents");
    await sleep(500);
    expect(r.count("agents")).toBe(asked);
  });

  it("says the stream is not available, once, and still sends messages the one-shot way", async () => {
    const r = make({ world: false });
    const s = ok(await r.api.start({ prompt: "Add a login page" }));
    const { chat } = fine(await r.api.watch(s.id));
    const off = await waitFor(async () => {
      const x = await mine(r, s.id);
      return x.stream === "unsupported" ? x : undefined;
    }, "the CLI's refusal");
    expect(off.streamDetail).toBe("This version of Claude Code cannot show a cloud session's progress to other apps.");
    expect((await r.api.overview()).streams).toBe(false);
    expect(streaming(r)).toEqual([]);
    // The tab keeps renewing its watch; the CLI is not asked the same thing again and again.
    for (let i = 0; i < 5; i++) fine(await r.api.watch(s.id));
    await sleep(200);
    expect(r.count("attach")).toBe(1);

    expect(await r.remote.send(chat, "Also add tests", [])).toEqual({ chat });
    expect(r.log().filter((l) => l.event === "follow-up").map((l) => l.message)).toEqual(["Also add tests"]);
    expect(chatOf(r, s.id).items.map((i) => (i.kind === "user" ? i.text : i.kind))).toEqual(["Add a login page", "Also add tests"]);
    expect(await r.remote.send(chat, "x FAKE:archived", [])).toMatchObject({ error: expect.stringContaining("archived") });

    const stop = problem(await r.api.stop(s.id));
    expect(stop.fix).toBe("Stop it from its live view in the terminal, or in the browser.");

    // "Try again" does ask again (the CLI may have been updated meanwhile).
    r.api.reconnect(s.id);
    await waitFor(() => r.count("attach") === 2, "a second try");
  });
});
