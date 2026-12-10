/**
 * Scheduled tasks, from the service down: what is stored, when a run fires, what a run is, and how the
 * scheduler behaves when the world is unkind (the app was closed, the clock moved, the folder is gone,
 * the CLI is missing, the file was edited by hand).
 *
 * Time is a clock the test moves, so nothing here waits for a minute to pass. Runs are real ones
 * against the fake CLI wherever a run is what is being tested, and stand-ins where only the
 * scheduling is.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { newChat } from "../../src/core/chat";
import type { RunRequest } from "../../src/host/app";
import { GRACE, HEARTBEAT, LIMITS, MAX_PARALLEL, MAX_TASKS, Scheduler, START_DELAY, type Clock, type ScheduleApi, type ScheduleNotice, type TaskRun, type TaskView } from "../../src/host/services/schedule";
import { alive, FakeLog, makeProject, remove, script, tmp, waitFor } from "../fixtures/harness";
import { TestHost } from "../fixtures/host";
import { fc } from "../fixtures/prop";

const log = new FakeLog();
const flag = FakeLog.flag;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Thursday 10 December 2026, 08:00 UTC. */
const START = Date.UTC(2026, 11, 10, 8, 0);
const at = (text: string): number => Date.parse(`${text}:00Z`);

/** A clock that only moves when it is told to. */
class FakeClock implements Clock {
  private timers: { id: number; at: number; fn: () => void }[] = [];
  private seq = 0;
  constructor(public t = START) {}

  now = (): number => this.t;
  set = (fn: () => void, ms: number): unknown => {
    const id = ++this.seq;
    this.timers.push({ id, at: this.t + Math.max(0, ms), fn });
    return id;
  };
  clear = (handle: unknown): void => {
    this.timers = this.timers.filter((x) => x.id !== handle);
  };

  private run(until: number, stamp: (due: number) => number): void {
    for (let guard = 0; ; guard++) {
      if (guard > 200_000) throw new Error("the timers never settle");
      const next = this.timers.filter((x) => x.at <= until).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!next) return;
      this.timers = this.timers.filter((x) => x !== next);
      this.t = stamp(next.at);
      next.fn();
    }
  }

  /** Time passes: each timer runs at its own moment, in order. */
  advance(ms: number): void {
    const end = this.t + ms;
    this.run(end, (due) => Math.max(this.t, due));
    this.t = end;
  }

  advanceTo(when: number): void {
    this.advance(when - this.t);
  }

  /** The computer slept: when it wakes it is much later, and every timer that was waiting finds itself late. */
  sleep(ms: number): void {
    this.t += ms;
    this.run(this.t, () => this.t);
  }

  /** Somebody set the clock. No time passed, so timers still have as long to wait as they had. */
  setClock(to: number): void {
    const shift = to - this.t;
    for (const x of this.timers) x.at += shift;
    this.t = to;
  }

  get waiting(): number {
    return this.timers.length;
  }
}

interface Rig {
  host: TestHost;
  clock: FakeClock;
  scheduler: Scheduler;
  api: ScheduleApi;
  project: string;
  /** Set when the rig was asked for stand-in runs from the very start (`stub: true`). */
  stub?: Stub;
}

const rigs: Rig[] = [];

/** A host with a scheduler on a fake clock and one project CodeCork knows. `open: false` leaves it on the home screen. */
async function rig(opts: { dataDir?: string; clock?: FakeClock; project?: string; open?: boolean; settings?: Record<string, unknown>; stub?: boolean } = {}): Promise<Rig> {
  const host = await TestHost.start({ dataDir: opts.dataDir, settings: opts.settings });
  const clock = opts.clock ?? new FakeClock();
  const scheduler = new Scheduler(host.app, clock);
  const api = scheduler.api();
  host.app.register("schedule", api as never);
  const project = opts.project ?? makeProject();
  if (!host.app.store.project(project)) await host.open(project);
  if (opts.open === false) await host.call("closeProject");
  const made: Rig = { host, clock, scheduler, api, project };
  // Before the first look at the clock, so that a run caught up at launch is a stand-in too.
  if (opts.stub) made.stub = stub(made);
  scheduler.start();
  clock.advance(START_DELAY);
  rigs.push(made);
  return made;
}

afterEach(async () => {
  await Promise.all(rigs.splice(0).map((r) => r.host.stop()));
});
afterAll(async () => {
  await log.gone();
});

const base = (r: Rig, over: Record<string, unknown> = {}): Record<string, unknown> => ({
  name: "Nightly check",
  project: r.project,
  prompt: script([{ say: "all good" }]),
  schedule: { kind: "daily", time: "09:00" },
  zone: "UTC",
  permission: "full",
  ...over,
});

function make(r: Rig, over: Record<string, unknown> = {}): TaskView {
  const res = r.api.save(base(r, over));
  if ("error" in res) throw new Error(res.error);
  return res.task;
}

const notices = (r: Rig): ScheduleNotice[] => r.host.pushes("schedule", "notify") as ScheduleNotice[];
const states = (r: Rig, task: string): string[] => r.api.history(task).map((x) => x.state);
const settled = (r: Rig, task: string, state: string, nth = 0): Promise<TaskRun> =>
  waitFor(() => {
    const run = r.api.history(task)[nth];
    return run?.state === state ? run : undefined;
  }, `run #${nth} of ${task} to be ${state} (it is ${r.api.history(task)[nth]?.state})`);

interface Stub {
  started: { dir: string; req: RunRequest; chat: string }[];
  stopped: string[];
  /** Ends a run as the engine would report it. */
  end(chat: string, state?: "done" | "failed" | "stopped", detail?: string): void;
}

/** Replaces real runs with ones the test ends by hand: for tests about scheduling, not about what a run does. */
function stub(r: Rig): Stub {
  const out: Stub = {
    started: [],
    stopped: [],
    end(which, state = "done", detail) {
      // "stub3" is the third run that started; anything else is a chat's id.
      const run = /^stub\d+$/.test(which) ? all[Number(which.slice(4)) - 1]! : all.find((s) => s.chat === which)!;
      const stored = r.host.app.store.chatsFor(run.dir).get(run.chat);
      const item = stored?.items.find((i) => i.kind === "agent");
      if (item?.kind === "agent") Object.assign(item, { state, detail });
      r.host.app.hooks.emit("turn-end", run.dir, run.chat);
    },
  };
  /** Every run that ever started, in order: tests empty `started` as they go. */
  const all: Stub["started"] = [];
  let n = 0;
  r.host.app.startRun = async (dir, req) => {
    const chat = req.chat ?? `stub${n + 1}`;
    n++;
    r.host.app.store.chatsFor(dir).add({ ...newChat(chat), items: [{ kind: "user", id: `u${n}`, text: req.text }, { kind: "agent", id: `t${n}`, blocks: [], state: "running" }], usage: { context: 0, window: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0.25, turns: 1 } });
    out.started.push({ dir, req, chat });
    all.push({ dir, req, chat });
    return { chat };
  };
  r.host.app.stopRun = (_dir, chat) => {
    out.stopped.push(chat);
    out.end(chat, "stopped");
  };
  return out;
}

// ---- what a run is ----------------------------------------------------------------------

describe("a scheduled run", () => {
  it("fires at its time and is an ordinary chat in the project, with the task's model, effort and permission", async () => {
    const r = await rig();
    const task = make(r, { prompt: script([{ say: "nightly-marker {model} {effort}" }]), model: "haiku", effort: "low", permission: "plan" });
    expect(task.next).toBe(at("2026-12-10T09:00"));
    expect(task.summary).toBe("Every day at 09:00");
    expect(task.cron).toBe("0 9 * * *");

    r.clock.advanceTo(at("2026-12-10T08:59"));
    expect(r.api.history(task.id)).toEqual([]);
    r.clock.advanceTo(at("2026-12-10T09:00"));
    const run = await settled(r, task.id, "done");
    expect(run).toMatchObject({ trigger: "schedule", due: at("2026-12-10T09:00"), at: at("2026-12-10T09:00"), project: r.project });
    expect(run.cost).toBeCloseTo(0.01);
    expect(run.missed).toBeUndefined();

    // The chat it produced: named after the task and the time, holding the prompt and the reply, set as the task says.
    const chat = r.host.chat(run.chat!);
    expect(chat.title).toBe("Nightly check · 10 Dec 09:00");
    expect(chat).toMatchObject({ model: "haiku", effort: "low", permission: "plan" });
    expect(chat.items.map((i) => i.kind)).toEqual(["user", "agent"]);
    expect(chat.items[0]).toMatchObject({ kind: "user", text: task.prompt });
    expect(r.host.last(run.chat!)).toMatchObject({ state: "done" });
    expect(JSON.stringify(r.host.last(run.chat!)!.blocks)).toContain("nightly-marker haiku low");
    expect(r.host.state().chats.map((c) => c.title)).toContain("Nightly check · 10 Dec 09:00");

    // The CLI was started as any chat with those settings would be, in the project, and told nobody is watching.
    const proc = log.procOf("nightly-marker");
    expect(proc?.cwd).toBe(r.project);
    expect(flag(proc, "--model")).toBe("haiku");
    expect(flag(proc, "--effort")).toBe("low");
    // "Plan only": the tools that run commands or write files are taken away.
    expect(flag(proc, "--disallowedTools")).toContain("Bash");
    expect(flag(proc, "--disallowedTools")).toContain("Write");
    const heard = log.users().find((u) => u.text?.includes("nightly-marker"))!.text!;
    expect(heard).toMatch(/sent by the scheduled task "Nightly check"/);
    expect(heard).toMatch(/Nobody may be at the keyboard/);
    expect(heard).toMatch(/This run is read-only/);

    // One notification, and one unseen result until it is looked at.
    expect(notices(r)).toEqual([{ kind: "done", title: "Nightly check", body: "Finished", task: task.id, run: run.id, project: r.project, chat: run.chat }]);
    expect(r.api.list().unseen).toBe(1);
    r.api.seen();
    expect(r.api.list().unseen).toBe(0);

    // The task moves on to tomorrow.
    const again = r.api.list().tasks[0]!;
    expect(again.next).toBe(at("2026-12-11T09:00"));
    expect(again.last).toMatchObject({ id: run.id, state: "done" });
    expect(again.running).toBeUndefined();

    // And the chat can be picked up like any other: the next message continues the same session.
    await r.host.send("FAKE:chat-plain follow-up-marker", { chat: run.chat });
    await r.host.idle(run.chat!);
    const next = log.procOf("follow-up-marker");
    expect(next?.pid === proc?.pid || flag(next, "--resume") === chat.session).toBe(true);
    expect(next?.cwd).toBe(r.project);
    expect(r.host.chat(run.chat!).items.length).toBe(4);
    // Continuing by hand is not another run.
    expect(states(r, task.id)).toEqual(["done"]);
  });

  it("runs in a project that is not the open one, and lets go of it afterwards", async () => {
    const r = await rig({ open: false });
    const sessions = (): number => (r.host.app as unknown as { sessions: Map<string, unknown> }).sessions.size;
    expect(r.host.state().project).toBeNull();
    await waitFor(() => sessions() === 0, "the closed project to be let go");
    const task = make(r, { prompt: script([{ say: "background-marker" }, { tool: "create_file", args: { path: "notes/run.md", text: "# ran\n" } }]) });
    r.clock.advanceTo(at("2026-12-10T09:00"));
    const run = await settled(r, task.id, "done");
    // Still on the home screen: nothing in the window moved.
    expect(r.host.state().project).toBeNull();
    expect(r.host.messages.filter((m) => m.type === "event")).toEqual([]);
    expect(fs.readFileSync(path.join(r.project, "notes/run.md"), "utf8")).toBe("# ran\n");
    expect(log.procOf("background-marker")?.cwd).toBe(r.project);
    // The project is not kept running for a run that is over.
    await waitFor(() => sessions() === 0, "the background project to be let go");
    // Opening the project later finds the chat.
    await r.host.open(r.project);
    expect(r.host.chat(run.chat!).items.length).toBe(2);
    expect(r.host.state().chats.some((c) => c.id === run.chat)).toBe(true);
  });

  it("with full access nothing asks; read-only refuses without waiting", async () => {
    const r = await rig();
    const full = make(r, { name: "Full", prompt: script([{ bash: "rm -rf build", id: "f1" }, { say: "{log}" }]), permission: "full" });
    const plan = make(r, { name: "Plan", prompt: script([{ bash: "npm test", id: "p1" }, { tool: "edit", args: { path: "app/page.tsx", old_text: "One", new_text: "Uno" } }, { say: "{log}" }]), permission: "plan" });
    r.clock.advanceTo(at("2026-12-10T09:00"));
    const a = await settled(r, full.id, "done");
    const b = await settled(r, plan.id, "done");
    expect(JSON.stringify(r.host.last(a.chat!)!.blocks)).toContain("Bash:allow");
    const said = JSON.stringify(r.host.last(b.chat!)!.blocks);
    expect(said).toContain("Bash:deny");
    expect(said).toContain("Plan only: no files may change");
    expect(fs.readFileSync(path.join(r.project, "app/page.tsx"), "utf8")).toContain("One");
    // Neither ever waited for anyone.
    expect(notices(r).map((n) => n.kind)).toEqual(["done", "done"]);
  });

  it("with \"ask\" it waits for a yes, says so, and carries on when it gets one", async () => {
    const r = await rig();
    const task = make(r, { prompt: script([{ bash: "npm test", id: "b1" }, { say: "{log}" }]), permission: "ask" });
    r.clock.advanceTo(at("2026-12-10T09:00"));
    const waiting = await settled(r, task.id, "waiting");
    expect(notices(r)).toEqual([expect.objectContaining({ kind: "waiting", title: "Nightly check", body: "Needs your OK: npm test", chat: waiting.chat })]);
    const view = r.api.list();
    expect(view.tasks[0]!.running).toMatchObject({ state: "waiting" });
    // Waiting counts as something to look at, however often the list has been seen.
    expect(view.unseen).toBe(1);
    r.api.seen();
    expect(r.api.list().unseen).toBe(1);
    // Looking at it must not start a storm of "something changed".
    const pushes = r.host.pushes("schedule", "changed").length;
    r.api.seen();
    r.api.seen();
    expect(r.host.pushes("schedule", "changed").length).toBe(pushes);

    await r.host.call("answer", waiting.chat!, "b1", true);
    const done = await settled(r, task.id, "done");
    expect(JSON.stringify(r.host.last(done.chat!)!.blocks)).toContain("Bash:allow");
    expect(notices(r).map((n) => n.kind)).toEqual(["waiting", "done"]);
  });

  it("a run that waits for a yes nobody gives is stopped at its time limit", async () => {
    const r = await rig();
    const task = make(r, { prompt: script([{ bash: "npm test", id: "b1" }, { say: "{log}" }]), permission: "ask", limitMinutes: 5 });
    r.clock.advanceTo(at("2026-12-10T09:00"));
    const waiting = await settled(r, task.id, "waiting");
    r.clock.advance(4 * MINUTE + 59_000);
    expect(states(r, task.id)).toEqual(["waiting"]);
    r.clock.advance(1000);
    const run = await settled(r, task.id, "timeout");
    expect(run).toMatchObject({ detail: "Stopped at its limit of 5 minutes", ms: 5 * MINUTE, chat: waiting.chat });
    expect(r.host.last(run.chat!)).toMatchObject({ state: "stopped" });
    // The question is closed with the turn; nothing is left asking.
    expect(JSON.stringify(r.host.last(run.chat!)!.blocks)).toContain(`"state":"denied"`);
    expect(notices(r).map((n) => [n.kind, n.body])).toEqual([
      ["waiting", "Needs your OK: npm test"],
      ["timeout", "Stopped at its limit of 5 minutes"],
    ]);
    expect(r.api.list().tasks[0]!.running).toBeUndefined();
  });

  it("a run that never finishes is stopped at its time limit, and its process with it", async () => {
    const r = await rig();
    const task = make(r, { prompt: `${script([{ say: "runaway-marker" }, { hang: true }])}`, limitMinutes: 1 });
    r.clock.advanceTo(at("2026-12-10T09:00"));
    await waitFor(() => log.procOf("runaway-marker"), "the run to reach the CLI");
    await settled(r, task.id, "running");
    r.clock.advance(MINUTE);
    const run = await settled(r, task.id, "timeout");
    expect(run.detail).toBe("Stopped at its limit of 1 minute");
    const pid = log.procOf("runaway-marker")!.pid;
    await waitFor(() => !alive(pid), "the runaway process to exit");
  });

  it("says so when the CLI is missing", async () => {
    const r = await rig({ settings: { claudePath: path.join(tmp(), "no-such-claude") } });
    const task = make(r);
    r.clock.advanceTo(at("2026-12-10T09:00"));
    const run = await settled(r, task.id, "failed");
    expect(run.detail).toMatch(/Claude Code CLI not found/);
    expect(notices(r)).toEqual([expect.objectContaining({ kind: "failed", body: expect.stringMatching(/CLI not found/) })]);
    // The same failure the next day is in the history, but is not announced again.
    r.clock.advanceTo(at("2026-12-11T09:00"));
    await waitFor(() => states(r, task.id).length === 2 && states(r, task.id)[0] === "failed", "the second failure");
    expect(notices(r).length).toBe(1);
  });

  it("a failing turn is a failed run with the reason", async () => {
    const r = await rig();
    const task = make(r, { prompt: script([{ say: "trying" }, { error: "the model fell over" }]) });
    r.clock.advanceTo(at("2026-12-10T09:00"));
    const run = await settled(r, task.id, "failed");
    expect(run.detail).toBe("the model fell over");
    expect(r.api.list().tasks[0]!.last).toMatchObject({ state: "failed" });
  });
});

// ---- when a run fires -------------------------------------------------------------------

describe("the schedule", () => {
  it("\"Run now\" runs at once, leaves the schedule alone, and will not start a second run", async () => {
    const r = await rig();
    const s = stub(r);
    const task = make(r);
    expect(r.api.runNow(task.id)).toEqual({ ok: true });
    expect(r.api.runNow(task.id)).toEqual({ error: "This task is already running." });
    expect(r.api.list().tasks[0]).toMatchObject({ running: { trigger: "manual", state: "running" }, next: at("2026-12-10T09:00") });
    s.end("stub1");
    expect(r.api.history(task.id)[0]).toMatchObject({ trigger: "manual", state: "done", cost: 0.25 });
    expect(s.started.length).toBe(1);
    expect(s.started[0]!.req).toMatchObject({ title: "Nightly check · 10 Dec 08:00", text: task.prompt, permission: "full", timeout: (LIMITS.default + 1) * MINUTE });
    expect(r.api.runNow("nope")).toEqual({ error: "That task no longer exists." });
  });

  it("a time that comes while the last run is still going is skipped, and says so", async () => {
    const r = await rig();
    const s = stub(r);
    const task = make(r, { schedule: { kind: "minutes", every: 15 }, limitMinutes: 120 });
    r.clock.advanceTo(at("2026-12-10T08:15"));
    expect(states(r, task.id)).toEqual(["running"]);
    r.clock.advanceTo(at("2026-12-10T08:50"));
    // Two more times came and went: neither started anything.
    expect(r.api.history(task.id).map((x) => [x.state, x.due, x.detail])).toEqual([
      ["skipped", at("2026-12-10T08:45"), "The run before it was still going"],
      ["skipped", at("2026-12-10T08:30"), "The run before it was still going"],
      ["running", at("2026-12-10T08:15"), undefined],
    ]);
    expect(s.started.length).toBe(1);
    s.end("stub1");
    // The list shows how the long run ended, not the times skipped while it ran.
    expect(r.api.list().tasks[0]!.last).toMatchObject({ state: "done", due: at("2026-12-10T08:15") });
    r.clock.advanceTo(at("2026-12-10T09:00"));
    expect(s.started.length).toBe(2);
    expect(states(r, task.id)).toEqual(["running", "skipped", "skipped", "done"]);
    // Skipped times are history, not news.
    expect(notices(r).map((n) => n.kind)).toEqual(["done"]);
  });

  it("the computer slept through several times: with \"catch up\" it runs once, saying how many it stands for", async () => {
    const r = await rig();
    const s = stub(r);
    const task = make(r, { schedule: { kind: "hours", every: 1, minute: 0 }, catchUp: true });
    r.clock.advanceTo(at("2026-12-10T08:30"));
    r.clock.sleep(5 * HOUR);
    expect(r.clock.now()).toBe(at("2026-12-10T13:30"));
    expect(s.started.length).toBe(1);
    expect(r.api.history(task.id)).toEqual([expect.objectContaining({ state: "running", trigger: "catch-up", due: at("2026-12-10T09:00"), missed: 5, at: at("2026-12-10T13:30") })]);
    s.end("stub1");
    // Back on the schedule, with no second catch-up.
    expect(r.api.list().tasks[0]!.next).toBe(at("2026-12-10T14:00"));
    r.clock.advanceTo(at("2026-12-10T14:00"));
    expect(r.api.history(task.id).map((x) => x.trigger)).toEqual(["schedule", "catch-up"]);
    expect(s.started.length).toBe(2);
  });

  it("without \"catch up\" the missed times are written off in one line, and nothing runs", async () => {
    const r = await rig();
    const s = stub(r);
    const task = make(r, { schedule: { kind: "hours", every: 1, minute: 0 }, catchUp: false });
    r.clock.sleep(3 * DAY);
    expect(s.started).toEqual([]);
    expect(r.api.history(task.id)).toEqual([expect.objectContaining({ state: "missed", detail: "CodeCork was not running", due: at("2026-12-10T09:00"), missed: 21 })]);
    expect(r.api.list().unseen).toBe(1);
    expect(notices(r)).toEqual([]);
    r.clock.advance(HOUR);
    expect(states(r, task.id)).toEqual(["running", "missed"]);
  });

  it("a short nap is not a missed run", async () => {
    const r = await rig();
    const s = stub(r);
    const task = make(r, { catchUp: false });
    r.clock.advanceTo(at("2026-12-10T08:59"));
    r.clock.sleep(MINUTE + GRACE);
    expect(r.api.history(task.id)).toEqual([expect.objectContaining({ state: "running", trigger: "schedule", due: at("2026-12-10T09:00") })]);
    s.end("stub1");
    // One second more than the grace, and it is.
    const t2 = make(r, { name: "Other", catchUp: false, schedule: { kind: "daily", time: "10:00" } });
    r.clock.advanceTo(at("2026-12-10T09:59"));
    r.clock.sleep(MINUTE + GRACE + 1000);
    expect(states(r, t2.id)).toEqual(["missed"]);
  });

  it("the app was closed over a run's time: on the next launch it catches up once, or records the miss", async () => {
    const dataDir = tmp("codecork-data-");
    const project = makeProject();
    const first = await rig({ dataDir, project });
    const keen = make(first, { name: "Keen", catchUp: true });
    const relaxed = make(first, { name: "Relaxed", catchUp: false });
    const off = make(first, { name: "Off", enabled: false });
    await first.host.stop();

    // Three days later.
    const r = await rig({ dataDir, project, clock: new FakeClock(START + 3 * DAY), stub: true });
    const s = r.stub!;
    expect(r.api.list().tasks.map((t) => t.name)).toEqual(["Keen", "Relaxed", "Off"]);
    expect(s.started.map((x) => x.req.title)).toEqual(["Keen · 13 Dec 08:00"]);
    expect(r.api.history(keen.id)).toEqual([expect.objectContaining({ state: "running", trigger: "catch-up", missed: 3, due: at("2026-12-10T09:00") })]);
    expect(r.api.history(relaxed.id)).toEqual([expect.objectContaining({ state: "missed", missed: 3 })]);
    expect(r.api.history(off.id)).toEqual([]);
    s.end("stub1");
    r.clock.advance(HOUR);
    expect(s.started.length).toBe(3);
  });

  it("the launch itself is left alone: missed runs wait a moment", async () => {
    const dataDir = tmp("codecork-data-");
    const project = makeProject();
    const first = await rig({ dataDir, project });
    make(first);
    await first.host.stop();
    const host = await TestHost.start({ dataDir });
    const clock = new FakeClock(START + DAY);
    const scheduler = new Scheduler(host.app, clock);
    rigs.push({ host, clock, scheduler, api: scheduler.api(), project });
    const started: string[] = [];
    host.app.startRun = async (_dir, req) => {
      started.push(req.title);
      return { chat: "x" };
    };
    scheduler.start();
    clock.advance(START_DELAY - 1);
    expect(started).toEqual([]);
    clock.advance(1);
    expect(started.length).toBe(1);
  });

  it("a single run happens once and then switches itself off", async () => {
    const r = await rig();
    const s = stub(r);
    const task = make(r, { schedule: { kind: "once", at: "2026-12-11T08:00" } });
    expect(task).toMatchObject({ next: at("2026-12-11T08:00"), cron: null, summary: "Once, on Fri 11 Dec 2026 at 08:00" });
    r.clock.advanceTo(at("2026-12-11T08:00"));
    expect(s.started.length).toBe(1);
    expect(r.api.list().tasks[0]).toMatchObject({ enabled: false, next: null });
    s.end("stub1");
    r.clock.advance(30 * DAY);
    expect(s.started.length).toBe(1);
    // Its time is gone: it cannot be switched back on as it is, and a time in the past cannot be saved switched on.
    expect(r.api.setEnabled(task.id, true)).toEqual({ error: "Its time has already passed. Give it a new one first." });
    expect(r.api.save(base(r, { schedule: { kind: "once", at: "2026-12-01T08:00" } }))).toEqual({ error: "That time has already passed." });
    // A new time brings it back.
    expect(r.api.save({ ...base(r), id: task.id, schedule: { kind: "once", at: "2027-02-01T08:00" } })).toMatchObject({ ok: true, task: { enabled: true, next: at("2027-02-01T08:00") } });
  });

  it("a single run missed while the app was closed is caught up or written off, once", async () => {
    const dataDir = tmp("codecork-data-");
    const project = makeProject();
    const first = await rig({ dataDir, project });
    const keen = make(first, { name: "Keen", schedule: { kind: "once", at: "2026-12-10T12:00" } });
    const relaxed = make(first, { name: "Relaxed", schedule: { kind: "once", at: "2026-12-10T12:00" }, catchUp: false });
    await first.host.stop();
    const r = await rig({ dataDir, project, clock: new FakeClock(START + DAY), stub: true });
    const s = r.stub!;
    r.clock.advance(MINUTE);
    expect(s.started.length).toBe(1);
    expect(states(r, keen.id)).toEqual(["running"]);
    expect(r.api.history(keen.id)[0]).toMatchObject({ trigger: "catch-up", due: at("2026-12-10T12:00") });
    expect(states(r, relaxed.id)).toEqual(["missed"]);
    expect(r.api.list().tasks.map((t) => t.enabled)).toEqual([false, false]);
  });

  it("switching a task off and on, or changing its schedule, never reaches back for old times", async () => {
    const r = await rig();
    const s = stub(r);
    const task = make(r, { schedule: { kind: "hours", every: 1, minute: 0 } });
    expect(r.api.setEnabled(task.id, false)).toEqual({ ok: true });
    expect(r.api.list().tasks[0]!.next).toBeNull();
    r.clock.advance(6 * HOUR + 30 * MINUTE);
    expect(s.started).toEqual([]);
    expect(r.api.setEnabled(task.id, true)).toEqual({ ok: true });
    r.clock.advance(0);
    expect(s.started).toEqual([]);
    expect(r.api.list().tasks[0]!.next).toBe(at("2026-12-10T15:00"));
    // A new schedule counts from now too.
    r.api.save({ ...base(r), id: task.id, schedule: { kind: "daily", time: "09:00" } });
    expect(r.api.list().tasks[0]!.next).toBe(at("2026-12-11T09:00"));
    // Changing only the words keeps the schedule's place.
    r.clock.advanceTo(at("2026-12-11T08:00"));
    r.api.save({ ...base(r), id: task.id, name: "Renamed" });
    expect(r.api.list().tasks[0]).toMatchObject({ name: "Renamed", next: at("2026-12-11T09:00") });
    expect(r.api.history(task.id)).toEqual([]);
  });

  it("the clock being set back a little does not run a time twice; set back a long way, the schedule starts over", async () => {
    const r = await rig();
    const s = stub(r);
    const task = make(r);
    r.clock.advanceTo(at("2026-12-10T09:00"));
    s.end("stub1");
    expect(s.started.length).toBe(1);
    // Back to 08:30: nine o'clock comes round again, and has already had its run.
    r.clock.setClock(at("2026-12-10T08:30"));
    r.clock.advance(2 * HOUR);
    expect(s.started.length).toBe(1);
    expect(r.api.list().tasks[0]!.next).toBe(at("2026-12-11T09:00"));
    // A year ahead by mistake, then put right: one catch-up, and then the schedule works from the real date.
    r.clock.setClock(at("2027-12-10T10:30"));
    r.clock.advance(HEARTBEAT);
    expect(s.started.length).toBe(2);
    s.end("stub2");
    r.clock.setClock(at("2026-12-10T10:31"));
    r.clock.advance(HEARTBEAT);
    expect(r.api.list().tasks[0]!.next).toBe(at("2026-12-11T09:00"));
    r.clock.advanceTo(at("2026-12-11T09:00"));
    expect(s.started.length).toBe(3);
    expect(states(r, task.id)).toEqual(["running", "done", "done"]);
  });

  it("a daily task runs exactly once on each side of a daylight-saving change", async () => {
    const r = await rig({ clock: new FakeClock(at("2026-03-06T12:00")) });
    const s = stub(r);
    // 02:30 in New York does not exist on 8 March 2026, and 01:30 comes twice on 1 November.
    const task = make(r, { schedule: { kind: "daily", time: "02:30" }, zone: "America/New_York" });
    /** Lets time pass in small steps, ending each run as it starts. Returns when the runs started, to the minute. */
    const step = (until: number): string[] => {
      while (r.clock.now() < until) {
        r.clock.advance(10 * MINUTE);
        for (const run of s.started.splice(0)) s.end(run.chat);
      }
      return r.api
        .history(task.id)
        .map((x) => `${x.state} ${new Date(x.at).toISOString().slice(0, 16)}`)
        .reverse();
    };
    // The day before: 02:30 at five hours behind. The day itself: the moment the clocks jump. The day after: four hours behind.
    expect(step(at("2026-03-10T00:00"))).toEqual(["done 2026-03-07T07:30", "done 2026-03-08T07:00", "done 2026-03-09T06:30"]);
    r.clock.setClock(at("2026-10-31T00:00"));
    r.api.remove(task.id);
    const autumn = make(r, { schedule: { kind: "daily", time: "01:30" }, zone: "America/New_York" });
    const fall = (until: number): string[] => {
      while (r.clock.now() < until) {
        r.clock.advance(10 * MINUTE);
        for (const run of s.started.splice(0)) s.end(run.chat);
      }
      return r.api
        .history(autumn.id)
        .map((x) => `${x.state} ${new Date(x.at).toISOString().slice(0, 16)}`)
        .reverse();
    };
    // On 1 November 01:30 comes at 05:30 and again at 06:30 UTC: only the first counts.
    expect(fall(at("2026-11-03T00:00"))).toEqual(["done 2026-10-31T05:30", "done 2026-11-01T05:30", "done 2026-11-02T06:30"]);
  });
});

// ---- when things are missing ------------------------------------------------------------

describe("when something is gone", () => {
  it("a project folder that no longer exists fails the run with the reason, once per reason", async () => {
    // On the home screen: Windows will not delete a folder the app still has open, and nobody can there either.
    const r = await rig({ open: false });
    await waitFor(() => (r.host.app as unknown as { sessions: Map<string, unknown> }).sessions.size === 0, "the closed project to be let go");
    const s = stub(r);
    const task = make(r, { schedule: { kind: "hours", every: 1, minute: 0 } });
    // Closing told the project's agents to stop; on Windows the folder cannot go until they have, a moment later.
    // (`fs.rmSync` does not wait for that whatever it is told about retries: it tries the folder itself first
    // and gives up when that is refused.)
    await remove(r.project);
    expect(r.api.list().tasks[0]!.problem).toBe("The project's folder is missing.");
    r.clock.advance(3 * HOUR);
    expect(s.started).toEqual([]);
    expect(r.api.history(task.id).map((x) => [x.state, x.detail])).toEqual(Array(3).fill(["failed", "The project's folder is missing."]));
    expect(notices(r).map((n) => n.body)).toEqual(["The project's folder is missing."]);
    expect(r.api.runNow(task.id)).toEqual({ error: "The project's folder is missing." });
    // It comes back: so does the task.
    fs.mkdirSync(r.project, { recursive: true });
    expect(r.api.list().tasks[0]!.problem).toBeUndefined();
    r.clock.advance(HOUR);
    expect(s.started.length).toBe(1);
  });

  it("a project removed from CodeCork does not get an agent run in it", async () => {
    const r = await rig();
    const s = stub(r);
    const task = make(r);
    await r.host.call("forgetProject", r.project);
    expect(r.api.list().tasks[0]!.problem).toMatch(/no longer in CodeCork/);
    r.clock.advanceTo(at("2026-12-10T09:00"));
    expect(s.started).toEqual([]);
    expect(r.api.history(task.id)[0]).toMatchObject({ state: "failed", detail: expect.stringMatching(/no longer in CodeCork/) });
    // A task cannot be made for a folder CodeCork has never opened, either.
    expect(r.api.save(base(r, { project: makeProject() }))).toEqual({ error: "Choose a project that is open in CodeCork." });
    expect(r.api.save(base(r, { project: "/" }))).toEqual({ error: "Choose a project that is open in CodeCork." });
  });

  it("deleting a task stops its run and forgets its history; the chat stays", async () => {
    const r = await rig();
    const task = make(r, { prompt: script([{ say: "doomed-marker" }, { hang: true }]) });
    r.api.runNow(task.id);
    const running = await settled(r, task.id, "running");
    await waitFor(() => running.chat && r.host.last(running.chat)?.blocks.length, "the run to say something");
    r.api.remove(task.id);
    expect(r.api.list().tasks).toEqual([]);
    expect(r.api.history(task.id)).toEqual([]);
    await r.host.idle(running.chat!);
    expect(r.host.last(running.chat!)).toMatchObject({ state: "stopped" });
    expect(notices(r)).toEqual([]);
  });

  it("stopping a run by hand books it as stopped, with no fuss", async () => {
    const r = await rig();
    const task = make(r, { prompt: script([{ say: "halted-marker" }, { hang: true }]) });
    r.api.runNow(task.id);
    await settled(r, task.id, "running");
    await waitFor(() => log.procOf("halted-marker"), "the run to reach the CLI");
    r.api.stop(task.id);
    const run = await settled(r, task.id, "stopped");
    expect(run.detail).toBeUndefined();
    expect(notices(r)).toEqual([]);
    expect(r.api.list().unseen).toBe(0);
  });

  it("deleting the chat of a run that is going ends the run", async () => {
    const r = await rig();
    const task = make(r, { prompt: script([{ say: "orphan-marker" }, { hang: true }]) });
    r.api.runNow(task.id);
    const running = await settled(r, task.id, "running");
    await waitFor(() => running.chat, "the run's chat");
    await r.host.call("deleteChat", running.chat!);
    await settled(r, task.id, "stopped");
    expect(r.api.list().tasks[0]!.running).toBeUndefined();
  });

  it("closing the app under a run records that, and the next launch does not think it is still going", async () => {
    const dataDir = tmp("codecork-data-");
    const project = makeProject();
    const first = await rig({ dataDir, project });
    const s = stub(first);
    const a = make(first, { name: "A" });
    const b = make(first, { name: "B" });
    const c = make(first, { name: "C" });
    for (const t of [a, b, c]) first.api.runNow(t.id);
    expect(s.started.length).toBe(MAX_PARALLEL);
    await first.host.stop();
    const stored = JSON.parse(fs.readFileSync(path.join(dataDir, "schedule.json"), "utf8")) as { runs: Record<string, TaskRun[]> };
    expect(stored.runs[a.id]![0]).toMatchObject({ state: "interrupted", detail: "CodeCork was closed while this was running" });
    expect(stored.runs[c.id]![0]).toMatchObject({ state: "interrupted", detail: "CodeCork was closed before this could start" });

    // A crash leaves "running" in the file; a launch reads that as cut off.
    stored.runs[b.id]![0]!.state = "running";
    delete stored.runs[b.id]![0]!.end;
    fs.writeFileSync(path.join(dataDir, "schedule.json"), JSON.stringify(stored));
    const r = await rig({ dataDir, project });
    expect(r.api.history(b.id)[0]).toMatchObject({ state: "interrupted", detail: "CodeCork closed while this was running" });
    expect(r.api.list().tasks.every((t) => !t.running)).toBe(true);
    expect(r.api.runNow(b.id)).toEqual({ ok: true });
  });
});

// ---- what is stored ---------------------------------------------------------------------

describe("what is stored", () => {
  it("survives a restart exactly", async () => {
    const dataDir = tmp("codecork-data-");
    const project = makeProject();
    const first = await rig({ dataDir, project });
    const task = make(first, { name: "  Weekly   tidy  ", schedule: { kind: "weekly", days: [5, 1], time: "18:30" }, zone: "Europe/Berlin", model: "haiku", effort: "high", permission: "auto", catchUp: false, limitMinutes: 90, enabled: false });
    expect(task).toMatchObject({ name: "Weekly tidy", schedule: { kind: "weekly", days: [1, 5], time: "18:30" }, zone: "Europe/Berlin", model: "haiku", effort: "high", permission: "auto", catchUp: false, limitMinutes: 90, enabled: false, runIn: "project", projectName: path.basename(project), summary: "Every Monday and Friday at 18:30", cron: "30 18 * * 1,5", next: null });
    await first.host.stop();
    const r = await rig({ dataDir, project, clock: new FakeClock(START + MINUTE) });
    const { next: _n, ...same } = r.api.list().tasks[0]!;
    const { next: _m, ...before } = task;
    expect(same).toEqual(before);
  });

  it("a damaged or hand-edited file costs the entries that make no sense, never the app", async () => {
    const project = makeProject();
    const good = { id: "good1", name: "Good", project, prompt: "do it", schedule: { kind: "daily", time: "09:00" }, zone: "UTC", permission: "plan", enabled: true, catchUp: true, limitMinutes: 30, createdAt: 1, updatedAt: 2, cursor: START - HOUR };
    const cases: [string, string][] = [
      ["not json at all {{{", "nothing"],
      ["null", "nothing"],
      ["[1,2,3]", "nothing"],
      [JSON.stringify({ tasks: "yes", runs: 7, seenAt: "x" }), "nothing"],
      [
        JSON.stringify({
          tasks: [
            good,
            { ...good, id: "good1", name: "Same id again" },
            { ...good, id: "bad schedule", schedule: { kind: "cron", expr: "61 * * * *" } },
            { ...good, id: "b2", schedule: { kind: "cron", expr: "61 * * * *" } },
            { ...good, id: "b3", prompt: "" },
            { ...good, id: "b4", project: "relative/path" },
            { ...good, id: "b5", name: 7 },
            { ...good, id: "constructor", name: "Odd id", zone: "Mars/Olympus", permission: "root", effort: "extreme", limitMinutes: 1e9, cursor: START + 400 * DAY },
            null,
            "task",
            [],
          ],
          runs: {
            good1: [{ id: "r1", at: 5, state: "done", chat: "c1", cost: 0.5, ms: 10, end: 6 }, { id: "r2", at: 7, state: "running" }, { id: "r3", at: "then", state: "done" }, { id: "r4", at: 9, state: "exploded" }, null],
            constructor: [{ id: "r5", at: 5, state: "missed" }],
            ghost: [{ id: "r6", at: 5, state: "done" }],
            __proto__: [{ id: "r7", at: 5, state: "done" }],
          },
          seenAt: START + 400 * DAY,
        }),
        "two",
      ],
    ];
    for (const [text, expected] of cases) {
      const dataDir = tmp("codecork-data-");
      fs.writeFileSync(path.join(dataDir, "schedule.json"), text);
      const r = await rig({ dataDir, project });
      const s = stub(r);
      const list = r.api.list();
      if (expected === "nothing") {
        expect(list.tasks).toEqual([]);
      } else {
        expect(list.tasks.map((t) => t.id)).toEqual(["good1", "constructor"]);
        expect(list.tasks[0]).toMatchObject({ name: "Good", permission: "plan" });
        // What could be kept was kept, with safe values where the stored ones were not.
        expect(list.tasks[1]).toMatchObject({ name: "Odd id", permission: "ask", limitMinutes: LIMITS.max, cursor: r.clock.now() - START_DELAY });
        expect(list.tasks[1]!.zone).toBeUndefined();
        expect(list.tasks[1]!.effort).toBeUndefined();
        expect(r.api.history("good1").map((x) => [x.id, x.state])).toEqual([["r2", "interrupted"], ["r1", "done"]]);
        expect(r.api.history("constructor").map((x) => x.id)).toEqual(["r5"]);
        expect(r.api.history("ghost")).toEqual([]);
        expect(r.api.history("__proto__")).toEqual([]);
        expect(r.host.logs.join("\n")).toMatch(/schedule: \d+ stored task\(s\) made no sense/);
        // An hour-old cursor with catch-up on: the 09:00 it is not yet time for is not run, and nothing else is either.
        expect(s.started).toEqual([]);
      }
      // And it all still works.
      const made = make(r, { name: "After" });
      expect(r.api.runNow(made.id)).toEqual({ ok: true });
      s.end(s.started.at(-1)!.chat);
      expect(r.api.history(made.id)[0]).toMatchObject({ state: "done" });
      await r.host.stop();
      // What is written back is clean JSON holding only what was kept.
      const back = JSON.parse(fs.readFileSync(path.join(dataDir, "schedule.json"), "utf8")) as { tasks: { id: string }[]; seenAt: number };
      expect(back.tasks.length).toBe(expected === "nothing" ? 1 : 3);
      expect(back.seenAt).toBeLessThanOrEqual(r.clock.now());
    }
  });

  it("refuses a task that makes no sense, in words", async () => {
    const r = await rig();
    const why = (over: Record<string, unknown>): string => {
      const res = r.api.save(base(r, over));
      return "error" in res ? res.error : "saved";
    };
    expect(why({ name: "   " })).toBe("Give the task a name.");
    expect(why({ name: 5 })).toBe("Give the task a name.");
    expect(why({ project: "" })).toBe("Choose a project.");
    expect(why({ project: 7 })).toBe("Choose a project.");
    expect(why({ prompt: "  \n " })).toBe("Write what the task should do.");
    expect(why({ schedule: { kind: "cron", expr: "* * *" } })).toMatch(/5 parts/);
    expect(why({ schedule: { kind: "weekly", days: [], time: "09:00" } })).toMatch(/at least one day/);
    expect(why({ schedule: null })).toBe("A schedule is needed.");
    expect(why({ zone: "Mars/Olympus" })).toBe("That time zone is not known.");
    expect(why({ id: "no-such-task" })).toBe("That task no longer exists.");
    for (const junk of [null, undefined, 5, "task", [], [base(r)]]) expect(r.api.save(junk)).toEqual({ error: "That is not a task." });
    expect(r.api.list().tasks).toEqual([]);
    // What can be put right is: unknown choices fall back, numbers are kept in range, the name and prompt are trimmed.
    const res = r.api.save(base(r, { name: `  ${"n".repeat(200)}  `, prompt: `  ${"p".repeat(30_000)}`, permission: "root", effort: "extreme", model: "  ", limitMinutes: -5, runIn: "the moon", catchUp: "yes", zone: "", extra: { nested: true } }));
    expect(res).toMatchObject({ ok: true, task: { permission: "ask", limitMinutes: LIMITS.min, runIn: "project", catchUp: true, enabled: true } });
    if ("ok" in res) {
      expect(res.task.name.length).toBe(80);
      expect(res.task.prompt.length).toBe(20_000);
      expect(res.task).not.toHaveProperty("extra");
      expect(res.task.model).toBeUndefined();
      expect(res.task.effort).toBeUndefined();
      expect(res.task.zone).toBeUndefined();
    }
  });

  it("a copy starts switched off, and the history keeps only the newest runs", async () => {
    const r = await rig();
    const s = stub(r);
    const task = make(r, { schedule: { kind: "minutes", every: 1 } });
    const copy = r.api.duplicate(task.id);
    expect(copy).toMatchObject({ ok: true, task: { name: "Nightly check (copy)", enabled: false, next: null, prompt: task.prompt, schedule: task.schedule } });
    expect(r.api.duplicate((copy as { task: TaskView }).task.id)).toMatchObject({ task: { name: "Nightly check (copy)" } });
    expect(r.api.duplicate("nope")).toEqual({ error: "That task no longer exists." });
    // A long-running first run, then an hour of skipped minutes.
    r.clock.advance(MINUTE);
    r.clock.advance(70 * MINUTE);
    const history = r.api.history(task.id);
    expect(history.length).toBe(50);
    // The run that is still going is never the one dropped.
    expect(history.at(-1)).toMatchObject({ state: "running" });
    expect(history.slice(0, -1).every((x) => x.state === "skipped")).toBe(true);
    expect(s.started.length).toBe(1);
  });

  it("answers every call whatever it is handed, and still works afterwards", async () => {
    const r = await rig();
    const s = stub(r);
    const real = make(r);
    const ids = (): string[] => r.api.list().tasks.map((t) => t.id);
    const anyId = fc.oneof(fc.constant(null).map(() => ids()[0] ?? "none"), fc.constant(null).map(() => ids().at(-1) ?? "none"), fc.constantFrom("nope", "__proto__", "constructor", ""), fc.jsonValue());
    const schedule = fc.oneof(
      fc.jsonValue(),
      fc.constantFrom({ kind: "daily", time: "09:00" }, { kind: "minutes", every: 5 }, { kind: "once", at: "2030-01-01T00:00" }, { kind: "cron", expr: "*/5 * * * *" }, { kind: "cron", expr: "bad" }, { kind: "weekly", days: [1], time: "25:00" }),
    );
    const task = fc.oneof(
      fc.jsonValue(),
      fc.record({ id: anyId, name: fc.oneof(fc.string({ maxLength: 20 }), fc.jsonValue()), project: fc.oneof(fc.constantFrom(r.project, "/", "", "relative"), fc.jsonValue()), prompt: fc.oneof(fc.string({ maxLength: 30 }), fc.jsonValue()), schedule, zone: fc.oneof(fc.constantFrom("UTC", "Europe/Berlin", "Nowhere/Land", ""), fc.jsonValue()), model: fc.jsonValue(), effort: fc.jsonValue(), permission: fc.oneof(fc.constantFrom("ask", "auto", "full", "plan"), fc.jsonValue()), enabled: fc.jsonValue(), catchUp: fc.jsonValue(), limitMinutes: fc.jsonValue(), runIn: fc.jsonValue() }, { requiredKeys: [] }),
    );
    const call = fc.oneof(
      fc.tuple(fc.constant("list")),
      fc.tuple(fc.constant("seen")),
      fc.tuple(fc.constant("history"), anyId),
      fc.tuple(fc.constant("save"), task),
      fc.tuple(fc.constant("remove"), anyId),
      fc.tuple(fc.constant("setEnabled"), anyId, fc.jsonValue()),
      fc.tuple(fc.constant("duplicate"), anyId),
      fc.tuple(fc.constant("runNow"), anyId),
      fc.tuple(fc.constant("stop"), anyId),
      fc.tuple(fc.constant("tick")),
    );
    await fc.assert(
      fc.asyncProperty(fc.array(call, { minLength: 1, maxLength: 12 }), async (calls) => {
        for (const [method, ...args] of calls as [string, ...unknown[]][]) {
          if (method === "tick") {
            r.clock.advance(7 * MINUTE);
            for (const run of s.started.splice(0)) s.end(run.chat);
            continue;
          }
          // Through the app, as the window would call it. A refusal is an answer; a crash is not.
          const out = await r.host.raw("schedule", method, args);
          expect(() => JSON.stringify(out)).not.toThrow();
        }
        const list = r.api.list();
        expect(list.tasks.length).toBeLessThanOrEqual(MAX_TASKS);
        for (const t of list.tasks) {
          expect(typeof t.name === "string" && t.name.length > 0 && t.name.length <= 80).toBe(true);
          expect(t.project).toBe(r.project);
          expect(["ask", "auto", "full", "plan"]).toContain(t.permission);
          expect(t.limitMinutes >= LIMITS.min && t.limitMinutes <= LIMITS.max).toBe(true);
          expect(t.enabled ? t.next !== null : t.next === null).toBe(true);
        }
      }),
      { numRuns: 150 },
    );
    void real;
    // Still a working scheduler.
    for (const id of ids()) r.api.remove(id);
    const task2 = make(r, { name: "After the storm" });
    r.clock.advanceTo(Math.max(r.clock.now(), 0) + DAY);
    expect(r.api.history(task2.id)[0]).toMatchObject({ state: "running", trigger: "schedule" });
    expect(Object.getOwnPropertyNames(Object.prototype)).not.toContain("tasks");
  });
});

// ---- many tasks -------------------------------------------------------------------------

describe("hundreds of tasks", () => {
  it("all due at once: every one runs, a few at a time, and looking at the clock stays cheap", async () => {
    const r = await rig();
    const s = stub(r);
    const N = 300;
    for (let i = 0; i < N; i++) make(r, { name: `Task ${i}`, zone: i % 3 === 0 ? "America/New_York" : i % 3 === 1 ? "UTC" : undefined, schedule: i % 2 ? { kind: "hours", every: 1, minute: 0 } : { kind: "cron", expr: "0 * * * *" } });
    expect(r.api.save(base(r))).toMatchObject({ ok: true });
    for (let i = N + 1; i < MAX_TASKS; i++) make(r, { name: `Idle ${i}`, enabled: false });
    expect(r.api.save(base(r))).toEqual({ error: `There are already ${MAX_TASKS} tasks. Delete some first.` });
    expect(r.api.duplicate(r.api.list().tasks[0]!.id)).toEqual({ error: `There are already ${MAX_TASKS} tasks. Delete some first.` });

    // A routine look at the clock with nothing due.
    let started = performance.now();
    r.clock.advance(10 * HEARTBEAT);
    expect((performance.now() - started) / 10).toBeLessThan(50);
    expect(s.started).toEqual([]);

    // The hour comes: 300 are due, the nightly one is not.
    started = performance.now();
    r.clock.advanceTo(at("2026-12-10T09:00"));
    expect(performance.now() - started).toBeLessThan(2000);
    let most = 0;
    let done = 0;
    while (done < N + 1) {
      const going = s.started.length - done;
      most = Math.max(most, going);
      expect(going).toBeGreaterThan(0);
      s.end(s.started[done]!.chat);
      done++;
    }
    expect(most).toBe(MAX_PARALLEL);
    expect(s.started.length).toBe(N + 1);
    const list = r.api.list();
    expect(list.tasks.filter((t) => t.last?.state === "done").length).toBe(N + 1);
    expect(list.tasks.some((t) => t.running)).toBe(false);
    // No task ran twice.
    expect(new Set(s.started.map((x) => x.req.title)).size).toBe(N + 1);
    expect(notices(r).length).toBe(N + 1);

    started = performance.now();
    r.api.list();
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("with nothing switched on, the scheduler is not waiting for anything", async () => {
    const r = await rig();
    expect(r.clock.waiting).toBe(0);
    const task = make(r, { enabled: false });
    expect(r.clock.waiting).toBe(0);
    r.api.setEnabled(task.id, true);
    expect(r.clock.waiting).toBe(1);
    expect(r.scheduler.enabledCount()).toBe(1);
    r.api.remove(task.id);
    expect(r.clock.waiting).toBe(0);
    expect(r.scheduler.enabledCount()).toBe(0);
  });
});

beforeAll(() => {
  // Every run in this file is a chat with no dev server: the projects have no dev script.
  expect(JSON.parse(fs.readFileSync(path.join(makeProject(), "package.json"), "utf8"))).toEqual({});
});
