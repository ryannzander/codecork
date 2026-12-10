/**
 * Scheduled tasks: a prompt written once that CodeCork sends by itself, on a schedule, in a project.
 * Each run is an ordinary chat in that project, so it can be opened, read and continued.
 *
 * What this file promises:
 * - Tasks only run while CodeCork is running. A run whose time passed while it was closed or the
 *   computer slept is either made up for once when it is back ("catch up") or written off; either
 *   way the history says so. Never once per missed time.
 * - A task never has two runs going. A time that comes while the last run is still working is
 *   skipped, and the history says so.
 * - A run cannot go on for ever: each has a time limit, and one that is waiting for a yes nobody
 *   gives is stopped by it too.
 * - The stored file is checked when it is loaded. A hand-edited or damaged one costs the entries
 *   that make no sense, never the app.
 *
 * Time comes from a clock that is handed in, so the tests can move it; nothing here waits on a
 * real timer to find out what time it is.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { cleanSchedule, describeSchedule, localText, nextRun, toCron, validZone, wallAt, type Schedule } from "../../core/cron";
import { EFFORTS, PERMISSIONS, type Effort, type Permission } from "../../core/models";
import type { App, Service } from "../app";
import { JsonFile } from "../disk";
import { id as newId, samePath } from "../store";

// ---- what the shell sees --------------------------------------------------------------

export interface ScheduledTask {
  id: string;
  name: string;
  /** The project's folder. */
  project: string;
  prompt: string;
  schedule: Schedule;
  /** The time zone the schedule is read in, e.g. "Europe/Berlin". Unset: this computer's, wherever it is. */
  zone?: string;
  /** Unset: whatever new chats use when the run starts. */
  model?: string;
  effort?: Effort;
  /** What a run may do with nobody watching. "ask" and "auto" can leave it waiting for a yes. */
  permission: Permission;
  enabled: boolean;
  /** Run once when CodeCork is back, if a time was missed while it was closed or asleep. */
  catchUp: boolean;
  /** A run still going after this many minutes is stopped. */
  limitMinutes: number;
  /** Where a run works. Only the project's own folder for now. */
  runIn: "project";
  createdAt: number;
  updatedAt: number;
  /** Every time up to this moment has been dealt with: run, skipped, or written off. */
  cursor: number;
}

/**
 * queued: waiting for a free slot.  running / waiting: going; "waiting" is waiting for a yes or no.
 * done / failed / stopped: how its turn ended.  timeout: stopped at its time limit.
 * skipped: its time came while the last run was still going.  missed: its time passed while CodeCork was
 * not running.  interrupted: CodeCork closed under it.
 */
export type RunState = "queued" | "running" | "waiting" | "done" | "failed" | "stopped" | "timeout" | "skipped" | "missed" | "interrupted";

export interface TaskRun {
  id: string;
  task: string;
  /** When it started, or when it was skipped or written off. */
  at: number;
  /** When it was over. */
  end?: number;
  /** The time on the schedule it belongs to. */
  due?: number;
  trigger: "schedule" | "catch-up" | "manual";
  state: RunState;
  /** One line a person can act on. */
  detail?: string;
  project: string;
  /** The chat it produced. */
  chat?: string;
  ms?: number;
  /** In dollars, as the CLI reported it. */
  cost?: number;
  /** How many times had passed, when more than one was missed at once. */
  missed?: number;
}

export interface TaskView extends ScheduledTask {
  projectName: string;
  /** The schedule in words. */
  summary: string;
  /** The cron expression it stands for; null for a single run. */
  cron: string | null;
  /** The next run, or null when there is none (off, or a single run that is over). */
  next: number | null;
  /** The run that is going now. */
  running?: TaskRun;
  /** The newest run that is over. */
  last?: TaskRun;
  /** Why it cannot run as things stand. */
  problem?: string;
}

export interface ScheduleList {
  tasks: TaskView[];
  /** Results nobody has looked at yet. */
  unseen: number;
  /** This computer's time zone. */
  zone: string;
  now: number;
}

export interface ScheduleNotice {
  kind: "done" | "failed" | "timeout" | "waiting";
  title: string;
  body: string;
  task: string;
  run: string;
  project: string;
  chat?: string;
}

export interface ScheduleApi {
  list(): ScheduleList;
  /** A task's runs, newest first. */
  history(task: string): TaskRun[];
  /** Creates a task, or changes the one with the given `id`. */
  save(input: unknown): { ok: true; task: TaskView } | { error: string };
  remove(task: string): void;
  setEnabled(task: string, on: boolean): { ok: true } | { error: string };
  duplicate(task: string): { ok: true; task: TaskView } | { error: string };
  runNow(task: string): { ok: true } | { error: string };
  /** Stops the task's run that is going. */
  stop(task: string): void;
  /** The results have been looked at. */
  seen(): void;
}

// ---- time -------------------------------------------------------------------------------

/** Where the time comes from. The app uses the system's; tests hand in one they can move. */
export interface Clock {
  now(): number;
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  set: (fn, ms) => {
    const t = setTimeout(fn, ms);
    // Waiting for the next run must not keep a quitting app alive.
    t.unref?.();
    return t;
  },
  clear: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** A run this much late is still "on time": timers are not exact and a busy machine wakes slowly. Later than this, the app was away. */
export const GRACE = 2 * MINUTE;
/** The scheduler looks at the clock at least this often, which is how it notices a sleep or a changed clock. */
export const HEARTBEAT = 30_000;
/** How long after launch the first look happens, so runs that were missed do not compete with the app starting. */
export const START_DELAY = 3000;
/** Runs going at once, over all tasks. The rest wait their turn: each one is a Claude process. */
export const MAX_PARALLEL = 2;
export const MAX_TASKS = 500;
const HISTORY = 50;
const MAX_PROMPT = 20_000;
export const LIMITS = { min: 1, max: 12 * 60, default: 30 };
/** Counting further than this is only ever reported as "more than". */
const MISSED_CAP = 20;
/** How long a stopped run gets to report that it has stopped before it is booked as over anyway. */
const STOP_WAIT = 15_000;

// ---- checking what is stored and what is sent -------------------------------------------

const str = (v: unknown, max: number): string | null => (typeof v === "string" && v.length <= max ? v : null);
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * The parts of a task a person sets, from whatever was sent. `error` is fit to show.
 * `stored` is for what is read back from the file: a zone this computer no longer knows falls back to
 * local time there, because losing the whole task over it would be worse.
 */
function cleanFields(raw: unknown, stored = false): { ok: true; fields: Pick<ScheduledTask, "name" | "project" | "prompt" | "schedule" | "zone" | "model" | "effort" | "permission" | "enabled" | "catchUp" | "limitMinutes" | "runIn"> } | { ok: false; error: string } {
  const bad = (error: string): { ok: false; error: string } => ({ ok: false, error });
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return bad("That is not a task.");
  const r = raw as Record<string, unknown>;
  const name = (str(r.name, 400) ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
  if (!name) return bad("Give the task a name.");
  const project = str(r.project, 4096)?.trim();
  if (!project) return bad("Choose a project.");
  const prompt = (str(r.prompt, 1_000_000) ?? "").trim().slice(0, MAX_PROMPT).replace(/[\uD800-\uDBFF]$/, "");
  if (!prompt) return bad("Write what the task should do.");
  const schedule = cleanSchedule(r.schedule);
  if (!schedule.ok) return bad(schedule.error);
  if (!stored && r.zone !== undefined && r.zone !== null && r.zone !== "" && !validZone(r.zone)) return bad("That time zone is not known.");
  const model = str(r.model, 80)?.trim() || undefined;
  const limit = num(r.limitMinutes) ? Math.min(LIMITS.max, Math.max(LIMITS.min, Math.round(r.limitMinutes))) : LIMITS.default;
  return {
    ok: true,
    fields: {
      name,
      project,
      prompt,
      schedule: schedule.schedule,
      zone: validZone(r.zone) ? r.zone : undefined,
      model,
      effort: EFFORTS.includes(r.effort as Effort) ? (r.effort as Effort) : undefined,
      permission: PERMISSIONS.includes(r.permission as Permission) ? (r.permission as Permission) : "ask",
      enabled: r.enabled !== false,
      catchUp: r.catchUp !== false,
      limitMinutes: limit,
      runIn: "project",
    },
  };
}

/** A task as it was stored, or null when it makes no sense. */
function storedTask(raw: unknown, now: number): ScheduledTask | null {
  const clean = cleanFields(raw, true);
  if (!clean.ok) return null;
  const r = raw as Record<string, unknown>;
  const id = str(r.id, 64);
  if (!id || !/^[\w-]+$/.test(id) || !path.isAbsolute(clean.fields.project)) return null;
  return {
    id,
    ...clean.fields,
    createdAt: num(r.createdAt) ? r.createdAt : now,
    updatedAt: num(r.updatedAt) ? r.updatedAt : now,
    // A cursor that is missing or in the future would mean "nothing was missed" or "never run": start from now.
    cursor: num(r.cursor) && r.cursor <= now ? r.cursor : now,
  };
}

const RUN_STATES: RunState[] = ["queued", "running", "waiting", "done", "failed", "stopped", "timeout", "skipped", "missed", "interrupted"];
const GOING: RunState[] = ["queued", "running", "waiting"];

function storedRun(raw: unknown, task: string): TaskRun | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = str(r.id, 64);
  if (!id || !num(r.at) || !RUN_STATES.includes(r.state as RunState)) return null;
  const run: TaskRun = { id, task, at: r.at, trigger: r.trigger === "manual" || r.trigger === "catch-up" ? r.trigger : "schedule", state: r.state as RunState, project: str(r.project, 4096) ?? "" };
  if (num(r.end)) run.end = r.end;
  if (num(r.due)) run.due = r.due;
  if (num(r.ms)) run.ms = r.ms;
  if (num(r.cost)) run.cost = r.cost;
  if (num(r.missed)) run.missed = r.missed;
  const detail = str(r.detail, 600);
  if (detail) run.detail = detail;
  const chat = str(r.chat, 64);
  if (chat) run.chat = chat;
  return run;
}

interface Stored {
  version: 1;
  tasks: ScheduledTask[];
  runs: Record<string, TaskRun[]>;
  /** Results that ended before this have been looked at. */
  seenAt: number;
}

interface Going {
  run: TaskRun;
  /** Set once the time limit has stopped it, so its end is booked as that. */
  timedOut?: boolean;
  /** Set when the person stopped it. */
  stopped?: boolean;
  /** Set once its chat exists and its turn has been sent: only then is there anything to stop. */
  sent?: boolean;
  /** Set once it has been booked as over. */
  over?: boolean;
  timer?: unknown;
}

// ---- the scheduler --------------------------------------------------------------------

export class Scheduler {
  private readonly file: JsonFile<Record<string, unknown>>;
  private readonly data: Stored;
  /** Runs that have started, by run id. */
  private readonly going = new Map<string, Going>();
  /** Runs waiting for a free slot, oldest first. */
  private readonly queue: TaskRun[] = [];
  private readonly nexts = new Map<string, { cursor: number; offset: number; next: number | null }>();
  private timer: unknown;
  private started = false;
  private over = false;

  constructor(
    private readonly app: App,
    private readonly clock: Clock = systemClock,
  ) {
    this.file = new JsonFile<Record<string, unknown>>(path.join(app.opts.dataDir, "schedule.json"), {}, 300);
    this.data = this.load(this.file.value);
    this.file.value = this.data as unknown as Record<string, unknown>;
    app.hooks.on("turn-end", (dir: string, chat: string) => this.onTurnEnd(dir, chat));
    app.hooks.on("turn-ask", (dir: string, chat: string) => this.onAsk(dir, chat));
    app.hooks.on("dispose", () => this.dispose());
  }

  private load(raw: Record<string, unknown>): Stored {
    const now = this.clock.now();
    const tasks: ScheduledTask[] = [];
    const seen = new Set<string>();
    for (const entry of Array.isArray(raw.tasks) ? raw.tasks.slice(0, MAX_TASKS * 2) : []) {
      const task = storedTask(entry, now);
      if (!task || seen.has(task.id) || tasks.length >= MAX_TASKS) continue;
      seen.add(task.id);
      tasks.push(task);
    }
    const dropped = (Array.isArray(raw.tasks) ? raw.tasks.length : 0) - tasks.length;
    if (dropped > 0) this.app.log(`schedule: ${dropped} stored task(s) made no sense and were left out`);
    // No prototype: the keys are ids read from a file, and one named "constructor" must be just a key.
    const runs = Object.create(null) as Record<string, TaskRun[]>;
    const stored = raw.runs && typeof raw.runs === "object" && !Array.isArray(raw.runs) ? (raw.runs as Record<string, unknown>) : {};
    for (const task of tasks) {
      const own = Object.prototype.hasOwnProperty.call(stored, task.id) ? stored[task.id] : undefined;
      const list = Array.isArray(own) ? (own as unknown[]) : [];
      const kept = list.map((r) => storedRun(r, task.id)).filter((r): r is TaskRun => !!r).slice(-HISTORY);
      for (const run of kept) {
        // Nothing is going when the app has only just started: whatever was, was cut off.
        if (!GOING.includes(run.state)) continue;
        run.state = "interrupted";
        run.detail = "CodeCork closed while this was running";
        run.end ??= run.at;
      }
      if (kept.length) runs[task.id] = kept;
    }
    return { version: 1, tasks, runs, seenAt: num(raw.seenAt) && raw.seenAt <= now ? raw.seenAt : 0 };
  }

  /** Begins looking at the clock. Missed runs are dealt with a moment after launch, not during it. */
  start(): void {
    if (this.started || this.over) return;
    this.started = true;
    this.timer = this.clock.set(() => this.tick(), START_DELAY);
  }

  /** The app is closing: nothing more starts, and what was going is booked as cut off. */
  dispose(): void {
    if (this.over) return;
    this.over = true;
    this.clock.clear(this.timer);
    const now = this.clock.now();
    for (const g of this.going.values()) {
      this.clock.clear(g.timer);
      Object.assign(g.run, { state: "interrupted", detail: "CodeCork was closed while this was running", end: now });
    }
    for (const run of this.queue) Object.assign(run, { state: "interrupted", detail: "CodeCork was closed before this could start", end: now });
    this.going.clear();
    this.queue.length = 0;
    this.file.write();
  }

  // ---- reading ----------------------------------------------------------------------

  /** Tasks that are switched on. The desktop app stays alive for these. */
  enabledCount(): number {
    return this.data.tasks.filter((t) => t.enabled).length;
  }

  private task(id: unknown): ScheduledTask | undefined {
    return typeof id === "string" ? this.data.tasks.find((t) => t.id === id) : undefined;
  }

  private runsOf(task: string): TaskRun[] {
    return this.data.runs[task] ?? [];
  }

  private busy(task: string): TaskRun | undefined {
    return [...this.going.values()].find((g) => g.run.task === task)?.run ?? this.queue.find((r) => r.task === task);
  }

  /** The task's next time after everything already dealt with, or null. Asked for on every look at the clock, so it is remembered. */
  private nextOf(task: ScheduledTask): number | null {
    const offset = task.zone ? 0 : new Date(this.clock.now()).getTimezoneOffset();
    const known = this.nexts.get(task.id);
    // The computer's own zone can change under a running app (a flight, a setting): then the answer is stale.
    if (known && known.cursor === task.cursor && known.offset === offset) return known.next;
    let next: number | null = null;
    try {
      next = nextRun(task.schedule, task.cursor, task.zone);
    } catch (err) {
      this.app.log(`schedule: could not work out the next run of ${task.id}: ${(err as Error).message}`);
    }
    this.nexts.set(task.id, { cursor: task.cursor, offset, next });
    return next;
  }

  private problemOf(task: ScheduledTask): string | undefined {
    if (!this.app.store.project(task.project)) return "This project is no longer in CodeCork. Open its folder again and the task can run.";
    try {
      if (fs.statSync(task.project).isDirectory()) return undefined;
    } catch {
      /* gone */
    }
    return "The project's folder is missing.";
  }

  private view(task: ScheduledTask): TaskView {
    const runs = this.runsOf(task.id);
    // The one that ended last, not the one that began last: a time skipped while a long run was going must not hide how that run ended.
    let last: TaskRun | undefined;
    for (const run of runs) if (!GOING.includes(run.state) && (!last || (run.end ?? run.at) >= (last.end ?? last.at))) last = run;
    return {
      ...task,
      projectName: path.basename(task.project),
      summary: describeSchedule(task.schedule, task.zone),
      cron: toCron(task.schedule),
      next: task.enabled ? this.nextOf(task) : null,
      running: this.busy(task.id),
      last,
      problem: this.problemOf(task),
    };
  }

  private unseen(): number {
    let n = 0;
    for (const runs of Object.values(this.data.runs)) {
      for (const run of runs) {
        if (run.state === "waiting") n++;
        else if ((run.end ?? 0) > this.data.seenAt && ["done", "failed", "timeout", "missed", "interrupted"].includes(run.state)) n++;
      }
    }
    return n;
  }

  // ---- changing ---------------------------------------------------------------------

  private changed(): void {
    this.file.save();
    if (!this.over) this.app.push("schedule", "changed", { unseen: this.unseen() });
  }

  private addRun(run: TaskRun): void {
    const list = (this.data.runs[run.task] ??= []);
    list.push(run);
    // The oldest go first, but never one that is still going.
    while (list.length > HISTORY) {
      const at = list.findIndex((r) => !GOING.includes(r.state));
      if (at < 0) break;
      list.splice(at, 1);
    }
  }

  private save(input: unknown): { ok: true; task: TaskView } | { error: string } {
    const clean = cleanFields(input);
    if (!clean.ok) return { error: clean.error };
    const fields = clean.fields;
    // Only a project CodeCork already knows: opening a folder for the first time is asked about, and a task must not slip past that.
    const known = this.app.store.project(fields.project);
    if (!known) return { error: "Choose a project that is open in CodeCork." };
    fields.project = known.path;
    const now = this.clock.now();
    if (fields.enabled && nextRun(fields.schedule, now, fields.zone) === null) return { error: fields.schedule.kind === "once" ? "That time has already passed." : "This schedule never runs." };
    const id = (input as { id?: unknown }).id;
    const existing = this.task(id);
    if (id !== undefined && id !== null && !existing) return { error: "That task no longer exists." };
    let task: ScheduledTask;
    if (existing) {
      // A new schedule starts counting from now: it has no past to catch up on.
      const moved = JSON.stringify([existing.schedule, existing.zone]) !== JSON.stringify([fields.schedule, fields.zone]) || (!existing.enabled && fields.enabled);
      Object.assign(existing, fields, { updatedAt: now, cursor: moved ? now : existing.cursor });
      this.nexts.delete(existing.id);
      if (!fields.zone) delete existing.zone;
      if (!fields.model) delete existing.model;
      if (!fields.effort) delete existing.effort;
      task = existing;
    } else {
      if (this.data.tasks.length >= MAX_TASKS) return { error: `There are already ${MAX_TASKS} tasks. Delete some first.` };
      task = { id: newId(), ...fields, createdAt: now, updatedAt: now, cursor: now };
      this.data.tasks.push(task);
    }
    this.changed();
    this.arm();
    return { ok: true, task: this.view(task) };
  }

  private remove(id: unknown): void {
    const task = this.task(id);
    if (!task) return;
    this.stop(task.id);
    this.data.tasks = this.data.tasks.filter((t) => t !== task);
    // What is still going finishes into nothing: its chat stays in the project.
    for (const [key, g] of this.going) {
      if (g.run.task !== task.id) continue;
      this.clock.clear(g.timer);
      this.going.delete(key);
    }
    delete this.data.runs[task.id];
    this.nexts.delete(task.id);
    this.changed();
    this.arm();
    this.pump();
  }

  private setEnabled(id: unknown, on: unknown): { ok: true } | { error: string } {
    const task = this.task(id);
    if (!task) return { error: "That task no longer exists." };
    const enabled = on === true;
    if (task.enabled === enabled) return { ok: true };
    const now = this.clock.now();
    if (enabled && nextRun(task.schedule, now, task.zone) === null) return { error: task.schedule.kind === "once" ? "Its time has already passed. Give it a new one first." : "This schedule never runs." };
    task.enabled = enabled;
    task.updatedAt = now;
    // Switched back on, it looks forward only.
    if (enabled) task.cursor = now;
    this.nexts.delete(task.id);
    this.changed();
    this.arm();
    return { ok: true };
  }

  private duplicate(id: unknown): { ok: true; task: TaskView } | { error: string } {
    const task = this.task(id);
    if (!task) return { error: "That task no longer exists." };
    if (this.data.tasks.length >= MAX_TASKS) return { error: `There are already ${MAX_TASKS} tasks. Delete some first.` };
    const now = this.clock.now();
    // Off to begin with: a copy that fired alongside the original would do everything twice.
    const copy: ScheduledTask = { ...structuredClone(task), id: newId(), name: `${task.name.replace(/ \(copy\)$/, "")} (copy)`.slice(0, 80), enabled: false, createdAt: now, updatedAt: now, cursor: now };
    this.data.tasks.push(copy);
    this.changed();
    return { ok: true, task: this.view(copy) };
  }

  private stop(id: unknown): void {
    const task = this.task(id);
    if (!task) return;
    const at = this.queue.findIndex((r) => r.task === task.id);
    if (at >= 0) {
      const [run] = this.queue.splice(at, 1);
      Object.assign(run!, { state: "stopped", end: this.clock.now() });
      this.changed();
    }
    for (const g of this.going.values()) {
      if (g.run.task !== task.id || g.stopped) continue;
      g.stopped = true;
      this.halt(g);
    }
  }

  // ---- the clock --------------------------------------------------------------------

  /** Sets the one timer: for the next run, or the next routine look, whichever is sooner. */
  private arm(): void {
    if (!this.started || this.over) return;
    this.clock.clear(this.timer);
    this.timer = undefined;
    let next = Infinity;
    let any = false;
    for (const task of this.data.tasks) {
      if (!task.enabled) continue;
      any = true;
      const at = this.nextOf(task);
      if (at !== null && at < next) next = at;
    }
    if (!any) return;
    const wait = Math.min(Math.max(0, next - this.clock.now()), HEARTBEAT);
    this.timer = this.clock.set(() => this.tick(), wait);
  }

  /** Looks at the clock and deals with every task whose time has come. */
  tick(): void {
    if (this.over) return;
    const now = this.clock.now();
    let changed = false;
    for (const task of this.data.tasks) {
      if (!task.enabled) continue;
      // The clock was put back a long way: waiting for it to pass the old cursor could take years.
      if (task.cursor > now + DAY) {
        task.cursor = now;
        changed = true;
      }
      const due = this.nextOf(task);
      if (due === null) {
        // A single run whose time is behind it has nothing left to do.
        task.enabled = false;
        changed = true;
        continue;
      }
      if (due > now) continue;
      changed = true;
      const late = now - due > GRACE;
      let missed = 1;
      if (late) for (let t = nextRun(task.schedule, due, task.zone); t !== null && t <= now && missed <= MISSED_CAP; t = nextRun(task.schedule, t, task.zone)) missed++;
      // Everything up to now is dealt with in one go: a hundred missed times are still one decision.
      task.cursor = now;
      if (task.schedule.kind === "once") task.enabled = false;
      if (!late) this.fire(task, "schedule", due);
      else if (task.catchUp) this.fire(task, "catch-up", due, missed);
      else this.addRun({ id: newId(), task: task.id, at: now, end: now, due, trigger: "schedule", state: "missed", detail: "CodeCork was not running", project: task.project, missed: missed > 1 ? missed : undefined });
    }
    if (changed) this.changed();
    this.arm();
  }

  /** Books a run for the task: it starts now if a slot is free, waits otherwise, and is skipped if the last one is still going. */
  private fire(task: ScheduledTask, trigger: TaskRun["trigger"], due?: number, missed = 1): TaskRun {
    const now = this.clock.now();
    const busy = this.busy(task.id);
    if (busy) {
      const run: TaskRun = { id: newId(), task: task.id, at: now, end: now, due, trigger, state: "skipped", detail: "The run before it was still going", project: task.project };
      this.addRun(run);
      return run;
    }
    const run: TaskRun = { id: newId(), task: task.id, at: now, due, trigger, state: "queued", project: task.project, missed: missed > 1 ? missed : undefined };
    this.addRun(run);
    this.queue.push(run);
    this.pump();
    return run;
  }

  private pump(): void {
    while (!this.over && this.going.size < MAX_PARALLEL && this.queue.length) void this.begin(this.queue.shift()!);
  }

  private async begin(run: TaskRun): Promise<void> {
    const task = this.task(run.task);
    if (!task) return;
    const g: Going = { run };
    this.going.set(run.id, g);
    const now = this.clock.now();
    run.at = now;
    run.state = "running";
    const problem = this.problemOf(task);
    if (problem) {
      this.finish(g, "failed", problem);
      return;
    }
    const limit = task.limitMinutes * MINUTE;
    g.timer = this.clock.set(() => this.timeUp(g), limit);
    this.changed();
    const w = wallAt(now, task.zone);
    const stamp = `${w.day} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][w.month - 1]} ${localText(now, task.zone).slice(11)}`;
    const notes = [
      `This message was written earlier and has just been sent by the scheduled task "${task.name}". Nobody may be at the keyboard: do not ask questions, make sensible choices, and end with a short report of what you found and what you did.`,
      task.permission === "plan" ? "This run is read-only. A report of what you found is what is wanted; where the task asks for changes, say what you would change." : "",
      "The dev server may not be running during this run.",
    ];
    // The chat's id is chosen here, before anything is waited for, so that its end is recognised however early it comes.
    run.chat = newId();
    try {
      const { chat } = await this.app.startRun(task.project, {
        chat: run.chat,
        title: `${task.name.slice(0, 60)} · ${stamp}`,
        text: task.prompt,
        model: task.model,
        effort: task.effort,
        permission: task.permission,
        context: notes.filter(Boolean).join("\n"),
        // The engine's own limit sits just behind this one, so the stop is always booked here.
        timeout: limit + MINUTE,
      });
      g.sent = true;
      if (g.over) return;
      run.chat = chat;
      // Its task was deleted, or it was stopped or ran out of time, while the project was starting.
      if (!this.going.has(run.id)) this.app.stopRun(run.project, chat);
      else if (g.timedOut || g.stopped) this.halt(g);
      else this.changed();
    } catch (err) {
      // Nothing was started, so there is no chat to point at.
      delete run.chat;
      if (this.going.has(run.id)) this.finish(g, "failed", ((err as Error).message || "The run could not start").slice(0, 300));
    }
  }

  private timeUp(g: Going): void {
    if (!this.going.has(g.run.id)) return;
    g.timedOut = true;
    this.halt(g);
  }

  /** Stops a run that is going. Its end is booked when the engine reports it, or shortly after if it never does. */
  private halt(g: Going): void {
    const run = g.run;
    // Not sent yet: `begin` stops it the moment it has been.
    if (!g.sent || !run.chat) return;
    this.clock.clear(g.timer);
    g.timer = this.clock.set(() => {
      if (this.going.has(run.id)) this.finish(g, g.timedOut ? "timeout" : "stopped");
    }, STOP_WAIT);
    this.app.stopRun(run.project, run.chat);
  }

  private find(dir: string, chat: string): Going | undefined {
    for (const g of this.going.values()) if (g.run.chat === chat && samePath(g.run.project, dir)) return g;
    return undefined;
  }

  private onAsk(dir: string, chatId: string): void {
    if (this.over) return;
    const g = this.find(dir, chatId);
    if (!g) return;
    const chat = this.app.store.chatsFor(g.run.project).get(chatId);
    const pending = chat?.items.flatMap((i) => (i.kind === "agent" && i.state === "running" ? i.blocks : [])).find((b) => b.type === "ask" && b.state === "pending");
    const state: RunState = pending ? "waiting" : "running";
    if (g.run.state === state) return;
    g.run.state = state;
    this.changed();
    if (pending?.type === "ask") this.notify(g.run, "waiting", `Needs your OK: ${pending.detail.slice(0, 140)}`);
  }

  private onTurnEnd(dir: string, chatId: string): void {
    if (this.over) return;
    const g = this.find(dir, chatId);
    if (!g) return;
    const chat = this.app.store.chatsFor(g.run.project).get(chatId);
    // No chat any more: it was deleted while the run was going, which stopped it.
    let state: RunState = chat ? "done" : "stopped";
    let detail: string | undefined;
    for (let i = (chat?.items.length ?? 0) - 1; i >= 0; i--) {
      const item = chat!.items[i]!;
      if (item.kind !== "agent") continue;
      state = item.state === "failed" ? "failed" : item.state === "stopped" ? "stopped" : "done";
      detail = item.detail;
      break;
    }
    if (g.timedOut) this.finish(g, "timeout");
    else this.finish(g, state, state === "failed" ? detail : undefined, chat?.usage?.cost);
  }

  /** Books a run as over, tells whoever is listening, and lets the next one start. */
  private finish(g: Going, state: RunState, detail?: string, cost?: number): void {
    const run = g.run;
    g.over = true;
    this.clock.clear(g.timer);
    this.going.delete(run.id);
    const now = this.clock.now();
    const task = this.task(run.task);
    run.state = state;
    run.end = now;
    run.ms = Math.max(0, now - run.at);
    if (state === "timeout") run.detail = `Stopped at its limit of ${task?.limitMinutes ?? Math.round(run.ms / MINUTE)} minute${task?.limitMinutes === 1 ? "" : "s"}`;
    else if (detail) run.detail = detail.slice(0, 300);
    if (cost !== undefined && cost > 0) run.cost = cost;
    this.changed();
    if (state === "done") this.notify(run, "done", "Finished");
    else if (state === "failed") this.notify(run, "failed", run.detail ?? "Stopped with a problem");
    else if (state === "timeout") this.notify(run, "timeout", run.detail!);
    this.pump();
  }

  /** The same problem every five minutes is news once. */
  private notify(run: TaskRun, kind: ScheduleNotice["kind"], body: string): void {
    const task = this.task(run.task);
    if (!task || this.over) return;
    if (kind === "failed") {
      const runs = this.runsOf(run.task);
      const before = runs[runs.indexOf(run) - 1];
      if (before?.state === "failed" && before.detail === run.detail) return;
    }
    const notice: ScheduleNotice = { kind, title: task.name, body, task: task.id, run: run.id, project: run.project, chat: run.chat };
    this.app.push("schedule", "notify", notice);
  }

  // ---- the service ------------------------------------------------------------------

  api(): ScheduleApi {
    return {
      list: () => ({ tasks: this.data.tasks.map((t) => this.view(t)), unseen: this.unseen(), zone: Intl.DateTimeFormat().resolvedOptions().timeZone, now: this.clock.now() }),
      history: (task) => [...this.runsOf(this.task(task)?.id ?? "")].reverse(),
      save: (input) => this.save(input),
      remove: (task) => this.remove(task),
      setEnabled: (task, on) => this.setEnabled(task, on),
      duplicate: (task) => this.duplicate(task),
      runNow: (id) => {
        const task = this.task(id);
        if (!task) return { error: "That task no longer exists." };
        if (this.busy(task.id)) return { error: "This task is already running." };
        const problem = this.problemOf(task);
        if (problem) return { error: problem };
        this.fire(task, "manual");
        this.changed();
        return { ok: true };
      },
      stop: (task) => this.stop(task),
      seen: () => {
        const before = this.unseen();
        this.data.seenAt = this.clock.now();
        // A run that is waiting for an answer stays counted however often it is looked at: only a real change is news.
        if (this.unseen() !== before) this.changed();
        else this.file.save();
      },
    };
  }
}

const schedulers = new WeakMap<App, Scheduler>();

/** The scheduler of an app, once `scheduleService` has made it. The desktop app asks it whether anything is switched on. */
export function schedulerOf(app: App): Scheduler | undefined {
  return schedulers.get(app);
}

export function scheduleService(app: App, clock: Clock = systemClock): Service {
  const scheduler = new Scheduler(app, clock);
  schedulers.set(app, scheduler);
  scheduler.start();
  return scheduler.api() as unknown as Service;
}
