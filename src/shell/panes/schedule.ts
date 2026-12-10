/**
 * Scheduled tasks: the list, the editor, and one task's history. The same view is a tab while a
 * project is open and a sheet on the home screen.
 *
 * The schedule is checked here as it is typed, with the very code the host runs it by, so what the
 * form says ("Every day at 09:00, next run tomorrow at 09:00") is what will happen.
 */
import { cleanSchedule, describeSchedule, describeWhen, EVERY_HOURS, EVERY_MINUTES, localText, nextRun, toCron, validZone, type Schedule } from "../../core/cron";
import { EFFORT_LABEL, EFFORTS, modelInfo, type Permission } from "../../core/models";
import type { RunState, ScheduleList, TaskRun, TaskView } from "../../host/services/schedule";
import { elapsed, h, iconBtn } from "../dom";
import { icons } from "../icons";
import { confirm, toast } from "../menu";
import type { PaneHandle, PaneView } from "../panes";
import { app, connection, on } from "../rpc";
import { onWanted, openRunChat, schedule, takeWanted, type Wanted } from "../scheduled";
import { changed, state } from "../store";

// ---- words ------------------------------------------------------------------------------

const STATE: Record<RunState, { label: string; tone: "ok" | "busy" | "wait" | "bad" | "off" }> = {
  queued: { label: "Waiting to start", tone: "busy" },
  running: { label: "Running", tone: "busy" },
  waiting: { label: "Needs your OK", tone: "wait" },
  done: { label: "Finished", tone: "ok" },
  failed: { label: "Failed", tone: "bad" },
  stopped: { label: "Stopped", tone: "off" },
  timeout: { label: "Ran out of time", tone: "bad" },
  skipped: { label: "Skipped", tone: "off" },
  missed: { label: "Missed", tone: "off" },
  interrupted: { label: "Cut off", tone: "bad" },
};

/** What a run may do with nobody watching, in the order of how much it can do alone. */
const UNATTENDED: { value: Permission; label: string; detail: string }[] = [
  { value: "plan", label: "Read-only", detail: "Reads and reports. Changes nothing and never waits for you." },
  { value: "ask", label: "Ask me", detail: "Edits files, but waits for your OK before it runs commands, other than harmless ones that only read. You get a notification. If nobody answers, the run ends at its time limit." },
  { value: "auto", label: "Ask about risky commands", detail: "Edits files and runs commands. Waits for your OK only before commands that look destructive." },
  { value: "full", label: "Full access in this project", detail: "Edits files and runs any command without asking, so it never waits. Use it in projects you can restore." },
];

const KINDS: { value: Schedule["kind"]; label: string }[] = [
  { value: "minutes", label: "Every few minutes" },
  { value: "hours", label: "Every few hours" },
  { value: "daily", label: "Every day" },
  { value: "weekdays", label: "Weekdays (Monday to Friday)" },
  { value: "weekly", label: "Weekly" },
  { value: "monthly", label: "Monthly" },
  { value: "once", label: "Once" },
  { value: "cron", label: "Custom (cron)" },
];

const WEEK: [number, string, string][] = [
  [1, "Mon", "Monday"],
  [2, "Tue", "Tuesday"],
  [3, "Wed", "Wednesday"],
  [4, "Thu", "Thursday"],
  [5, "Fri", "Friday"],
  [6, "Sat", "Saturday"],
  [0, "Sun", "Sunday"],
];

const money = (cost: number): string => (cost < 0.01 ? "under $0.01" : `$${cost.toFixed(2)}`);
const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** One line about a run: how it ended, when, how long it took, what it cost. */
function runLine(run: TaskRun, now: number): string {
  const parts = [`${STATE[run.state].label} ${describeWhen(run.at, now)}`];
  if (run.trigger === "manual") parts.push("started by hand");
  if (run.trigger === "catch-up") parts.push(run.missed ? `caught up after ${run.missed > 20 ? "more than 20" : run.missed} missed times` : "caught up after a missed time");
  if (run.state === "missed" && run.missed) parts.push(`${run.missed > 20 ? "more than 20" : run.missed} times`);
  if (run.ms !== undefined && run.ms >= 1000) parts.push(elapsed(run.ms));
  if (run.cost !== undefined) parts.push(money(run.cost));
  return parts.join(" · ");
}

// ---- the form's contents ----------------------------------------------------------------

interface Draft {
  id?: string;
  name: string;
  project: string;
  prompt: string;
  kind: Schedule["kind"];
  everyMinutes: number;
  everyHours: number;
  minute: number;
  time: string;
  days: number[];
  day: number;
  at: string;
  expr: string;
  /** "" is this computer's time. */
  zone: string;
  /** "" is whatever new chats use. */
  model: string;
  effort: string;
  permission: Permission;
  catchUp: boolean;
  limitMinutes: number;
  enabled: boolean;
}

function draftOf(task: TaskView | undefined, now: number): Draft {
  const s = task?.schedule;
  return {
    id: task?.id,
    name: task?.name ?? "",
    project: task?.project ?? state.project?.path ?? state.projects[0]?.path ?? "",
    prompt: task?.prompt ?? "",
    kind: s?.kind ?? "daily",
    everyMinutes: s?.kind === "minutes" ? s.every : 15,
    everyHours: s?.kind === "hours" ? s.every : 1,
    minute: s?.kind === "hours" ? s.minute : 0,
    time: s && "time" in s ? s.time : "09:00",
    days: s?.kind === "weekly" ? s.days : [1],
    day: s?.kind === "monthly" ? s.day : 1,
    // Tomorrow morning, for a single run: a time that has not passed yet.
    at: s?.kind === "once" ? s.at : `${localText(now + 24 * 3600_000).slice(0, 10)}T09:00`,
    expr: s?.kind === "cron" ? s.expr : (s && toCron(s)) || "0 9 * * 1-5",
    zone: task?.zone ?? "",
    model: task?.model ?? "",
    effort: task?.effort ?? "",
    // A new task starts with what new chats use; "Auto" and "Full access" are a choice made on purpose.
    permission: task?.permission ?? state.settings.permission,
    catchUp: task?.catchUp ?? true,
    limitMinutes: task?.limitMinutes ?? 30,
    enabled: task?.enabled ?? true,
  };
}

function scheduleOf(d: Draft): unknown {
  switch (d.kind) {
    case "minutes":
      return { kind: "minutes", every: d.everyMinutes };
    case "hours":
      return { kind: "hours", every: d.everyHours, minute: d.minute };
    case "daily":
    case "weekdays":
      return { kind: d.kind, time: d.time };
    case "weekly":
      return { kind: "weekly", days: d.days, time: d.time };
    case "monthly":
      return { kind: "monthly", day: d.day, time: d.time };
    case "once":
      return { kind: "once", at: d.at };
    case "cron":
      return { kind: "cron", expr: d.expr };
  }
}

function zones(): string[] {
  try {
    const all = (Intl as unknown as { supportedValuesOf?(key: string): string[] }).supportedValuesOf?.("timeZone") ?? [];
    return ["UTC", ...all.filter((z) => z !== "UTC")];
  } catch {
    return ["UTC"];
  }
}

function modelOptions(current: string): [string, string][] {
  const all: [string, string][] = [["", "The same as new chats"], ["haiku", "Haiku (latest)"], ["sonnet", "Sonnet (latest)"], ["opus", "Opus (latest)"], ...state.models.map((m): [string, string] => [m.id, m.older ? `${m.name} (older)` : m.name])];
  return all.some(([id]) => id === current) ? all : [[current, modelInfo(current).name], ...all];
}

// ---- the view -----------------------------------------------------------------------------

type Page = { kind: "list" } | { kind: "edit"; draft: Draft; clean: string } | { kind: "history"; task: string; runs: TaskRun[] | null };

export interface ViewHost {
  pane?: PaneHandle;
  /** Closes the sheet the view sits in, when it is not a tab. */
  close?(): void;
}

class ScheduleView implements PaneView {
  readonly el = h("div", { class: "sched", tabindex: "-1" });
  private list: ScheduleList | null = null;
  private page: Page = { kind: "list" };
  private readonly offs: (() => void)[] = [];
  private visible = false;
  private disposed = false;
  private wantFocus = false;
  private timer: number | undefined;
  /** Counts fetches, so a slow answer does not overwrite a newer one. */
  private fetches = 0;
  private wanted: Wanted | null = takeWanted();

  constructor(private readonly host: ViewHost) {
    this.offs.push(
      on("schedule", "changed", () => void this.refresh()),
      onWanted((w) => this.go(w)),
      changed.on((prev) => {
        // The switches at the top mirror settings that can change elsewhere.
        if (this.page.kind === "list" && (prev.settings.launchAtLogin !== state.settings.launchAtLogin || prev.settings.keepRunning !== state.settings.keepRunning || prev.projects.length !== state.projects.length)) this.render();
      }),
      connection.on((up) => {
        if (up) void this.refresh();
      }),
    );
    this.el.addEventListener("keydown", (e) => {
      // Escape leaves the form or the history, not the whole view.
      if (e.key !== "Escape" || this.page.kind === "list" || e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      void this.back();
    });
    this.render();
    void this.refresh();
  }

  // ---- data -------------------------------------------------------------------------------

  private async refresh(): Promise<void> {
    const mine = ++this.fetches;
    try {
      const list = await schedule.list();
      if (this.disposed || mine !== this.fetches) return;
      this.list = list;
    } catch {
      return;
    }
    const page = this.page;
    if (page.kind === "history") {
      const runs = await schedule.history(page.task).catch(() => null);
      if (this.disposed || this.page !== page) return;
      if (runs) page.runs = runs;
    }
    if (this.wanted) {
      const w = this.wanted;
      this.wanted = null;
      this.go(w);
    } else if (this.page.kind !== "edit") this.render();
    this.badge();
    if (this.visible) this.markSeen();
  }

  private markSeen(): void {
    if (this.list && this.list.unseen > 0 && !document.hidden) void schedule.seen().catch(() => undefined);
  }

  private badge(): void {
    const tasks = this.list?.tasks ?? [];
    this.host.pane?.setBadge(tasks.some((t) => t.running?.state === "waiting") ? "attention" : tasks.some((t) => t.running) ? "busy" : null);
  }

  private task(id: string | undefined): TaskView | undefined {
    return this.list?.tasks.find((t) => t.id === id);
  }

  /** Shows what was asked for from outside: a notification, a command. */
  private go(w: Wanted): void {
    if (w.page === "new") this.edit(undefined);
    else if (w.task && w.page === "history") this.history(w.task);
    else if (w.task && w.page === "edit") this.edit(this.task(w.task));
    else if (this.page.kind !== "edit") this.show({ kind: "list" });
  }

  private show(page: Page): void {
    this.page = page;
    this.render();
    // The keyboard follows the page: its first control, or the view itself when there is none.
    if (this.visible || this.wantFocus) this.focus();
  }

  private async back(): Promise<void> {
    const page = this.page;
    if (page.kind === "edit" && JSON.stringify(page.draft) !== page.clean && !(await confirm("Discard your changes?", "What you typed in this form will be lost.", "Discard"))) return;
    if (this.page === page) this.show({ kind: "list" });
  }

  // ---- pane hooks -------------------------------------------------------------------------

  focus(): void {
    this.wantFocus = true;
    const first = this.page.kind === "edit" ? this.el.querySelector<HTMLElement>("[data-first]") : this.el.querySelector<HTMLElement>(".sched-head button");
    (first ?? this.el).focus({ preventScroll: true });
  }

  shown(): void {
    this.visible = true;
    this.markSeen();
    // "In 12 minutes" becomes "in 11 minutes" without anything else happening.
    this.timer ??= window.setInterval(() => {
      if (!document.hidden && this.page.kind === "list") this.render();
    }, 30_000);
  }

  hidden(): void {
    this.visible = false;
    this.wantFocus = false;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  dispose(): void {
    this.disposed = true;
    this.hidden();
    for (const off of this.offs) off();
  }

  // ---- drawing ----------------------------------------------------------------------------

  private render(): void {
    if (this.page.kind === "edit") {
      this.el.replaceChildren(this.editor(this.page));
      return;
    }
    // Redrawing must not take the keyboard away from the button it is on.
    const active = this.el.contains(document.activeElement) ? (document.activeElement as HTMLElement) : null;
    const key = active?.dataset.key;
    const scroll = this.el.querySelector(".sched-scroll")?.scrollTop ?? 0;
    this.el.replaceChildren(this.page.kind === "history" ? this.historyPage(this.page) : this.listPage());
    const again = this.el.querySelector<HTMLElement>(".sched-scroll");
    if (again) again.scrollTop = scroll;
    if (key) this.el.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
    else if (active) this.el.focus({ preventScroll: true });
  }

  private note(): HTMLElement {
    const rows: HTMLElement[] = [];
    const toggle = (key: "launchAtLogin" | "keepRunning", label: string, detail: string): HTMLElement => {
      const input = h("input", { type: "checkbox", class: "switch", "data-key": `set-${key}` });
      input.checked = state.settings[key];
      input.addEventListener("change", () => void app.settings({ [key]: input.checked }));
      return h("label", { class: "sched-set" }, h("span", { class: "sched-set-text" }, h("span", {}, label), h("span", { class: "sched-dim" }, detail)), input);
    };
    let text = "Tasks run only while CodeCork is running. A time that passes while it is closed or the computer is asleep is caught up or skipped, as each task says.";
    if (state.desktop) {
      rows.push(toggle("launchAtLogin", "Open CodeCork when I log in", "So tasks can run without you starting it."));
      if (state.platform === "linux") text += " On Linux, closing the window quits CodeCork: minimise it to keep tasks running.";
      else
        rows.push(
          toggle(
            "keepRunning",
            "Keep running when I close the window",
            state.platform === "mac" ? "While a task is switched on, CodeCork stays in the Dock. Quit it to stop the tasks." : "While a task is switched on, CodeCork stays in the notification area. Right-click its icon there to quit.",
          ),
        );
    }
    return h("div", { class: "sched-note" }, h("p", {}, text), ...rows);
  }

  private listPage(): HTMLElement {
    const list = this.list;
    const now = Date.now();
    const head = h(
      "div",
      { class: "sched-head" },
      h("h2", {}, "Scheduled"),
      h("button", { type: "button", class: "btn primary", "data-key": "new", onclick: () => this.edit(undefined) }, h("i", { html: icons.plus }), "New task"),
    );
    let body: HTMLElement;
    if (!list) body = h("div", { class: "pane-loading" }, h("div", { class: "spin" }));
    else if (!list.tasks.length)
      body = h(
        "div",
        { class: "sched-empty" },
        h("div", { class: "sched-empty-title" }, "Nothing scheduled yet"),
        h("p", {}, "Write a prompt once and CodeCork sends it on a schedule: a nightly check of the tests, a weekly tidy-up, a summary of what changed every morning. Each run is a chat you can open and continue."),
      );
    else body = h("div", { class: "sched-list", role: "list" }, ...list.tasks.map((t) => this.card(t, now)));
    return h("div", { class: "sched-page" }, head, h("div", { class: "sched-scroll" }, this.note(), body));
  }

  private card(t: TaskView, now: number): HTMLElement {
    const toggle = h("input", { type: "checkbox", class: "switch", "aria-label": `${t.name}: switched ${t.enabled ? "on" : "off"}`, title: t.enabled ? "Switched on" : "Switched off", "data-key": `on-${t.id}` });
    toggle.checked = t.enabled;
    toggle.addEventListener("change", () => {
      void schedule.setEnabled(t.id, toggle.checked).then((r) => {
        if ("error" in r) {
          toggle.checked = !toggle.checked;
          toast(r.error, { bad: true });
        }
      });
    });
    const going = t.running;
    const next = !t.enabled ? "Switched off" : t.next === null ? "No more runs" : `Next run ${describeWhen(t.next, now, t.zone)}${t.zone ? ` (${t.zone} time)` : ""}`;
    const last = going ?? t.last;
    const lastLine = last
      ? h(
          "div",
          { class: "sched-last" },
          h("i", { class: `sched-dot ${STATE[last.state].tone}` }),
          h("span", { class: "sched-last-text", title: last.detail ?? "" }, going ? `${STATE[going.state].label}${going.state === "queued" ? "" : ` since ${describeWhen(going.at, now).replace(/^today at /, "")}`}` : runLine(last, now), last.detail && !going ? h("span", { class: "sched-dim" }, ` · ${last.detail}`) : null),
          last.chat ? h("button", { type: "button", class: "sched-link", "data-key": `chat-${t.id}`, onclick: () => void openRunChat(last.project, last.chat!) }, going?.state === "waiting" ? "Answer" : "Open chat") : null,
        )
      : h("div", { class: "sched-last" }, h("span", { class: "sched-dim" }, "Has not run yet"));
    return h(
      "article",
      { class: `sched-task${t.enabled ? "" : " off"}`, role: "listitem", "data-task": t.id, "aria-label": t.name },
      h(
        "div",
        { class: "sched-main" },
        h("div", { class: "sched-title" }, h("span", { class: "sched-name" }, t.name), h("span", { class: "sched-project", title: t.project }, t.projectName)),
        h("div", { class: "sched-when" }, h("span", {}, t.summary), h("span", { class: "sched-dim" }, ` · ${next}`)),
        lastLine,
        t.problem ? h("div", { class: "sched-problem", role: "note" }, h("i", { html: icons.warn }), h("span", {}, t.problem)) : null,
      ),
      h(
        "div",
        { class: "sched-acts" },
        toggle,
        going
          ? h("button", { type: "button", class: "btn", "data-key": `run-${t.id}`, onclick: () => void schedule.stop(t.id) }, "Stop")
          : h(
              "button",
              {
                type: "button",
                class: "btn",
                "data-key": `run-${t.id}`,
                onclick: () =>
                  void schedule.runNow(t.id).then((r) => {
                    if ("error" in r) toast(r.error, { bad: true });
                  }),
              },
              "Run now",
            ),
        this.act(icons.pencil, `Edit ${t.name}`, `edit-${t.id}`, () => this.edit(t)),
        this.act(icons.list, `History of ${t.name}`, `hist-${t.id}`, () => this.history(t.id)),
        this.act(icons.copy, `Duplicate ${t.name}`, `dup-${t.id}`, () => void this.duplicate(t)),
        this.act(icons.trash, `Delete ${t.name}`, `del-${t.id}`, () => void this.remove(t)),
      ),
    );
  }

  private act(icon: string, title: string, key: string, run: () => void): HTMLElement {
    const btn = iconBtn(icon, title, run);
    btn.dataset.key = key;
    return btn;
  }

  private async duplicate(t: TaskView): Promise<void> {
    const r = await schedule.duplicate(t.id);
    if ("error" in r) toast(r.error, { bad: true });
    else toast("Copied. The copy is switched off until you switch it on.");
  }

  private async remove(t: TaskView): Promise<void> {
    if (!(await confirm("Delete this task?", `"${t.name}" will no longer run, and its history will be gone. The chats its runs made stay in the project.`))) return;
    await schedule.remove(t.id);
    toast("Task deleted");
  }

  // ---- history ------------------------------------------------------------------------------

  private history(id: string): void {
    const page: Page = { kind: "history", task: id, runs: null };
    this.show(page);
    void schedule.history(id).then(
      (runs) => {
        if (this.page !== page) return;
        page.runs = runs;
        this.render();
      },
      () => undefined,
    );
  }

  private historyPage(page: Extract<Page, { kind: "history" }>): HTMLElement {
    const t = this.task(page.task);
    const now = Date.now();
    const head = h("div", { class: "sched-head" }, this.act(icons.back, "Back to the list", "back", () => void this.back()), h("h2", {}, t ? `History of ${t.name}` : "History"));
    let body: HTMLElement;
    if (!page.runs) body = h("div", { class: "pane-loading" }, h("div", { class: "spin" }));
    else if (!page.runs.length) body = h("div", { class: "sched-empty" }, h("div", { class: "sched-empty-title" }, "No runs yet"), h("p", {}, t?.enabled && t.next !== null ? `The first one is ${describeWhen(t.next, now, t.zone)}.` : "Switch the task on, or use Run now."));
    else
      body = h(
        "div",
        { class: "sched-runs", role: "list" },
        ...page.runs.map((run) =>
          h(
            "div",
            { class: "sched-run", role: "listitem" },
            h("i", { class: `sched-dot ${STATE[run.state].tone}` }),
            h("div", { class: "sched-run-text" }, h("div", {}, cap(runLine(run, now))), run.detail ? h("div", { class: "sched-dim" }, run.detail) : null),
            run.chat ? h("button", { type: "button", class: "sched-link", "data-key": `chat-${run.id}`, onclick: () => void openRunChat(run.project, run.chat!) }, run.state === "waiting" ? "Answer" : "Open chat") : null,
          ),
        ),
      );
    return h("div", { class: "sched-page" }, head, h("div", { class: "sched-scroll" }, body, page.runs?.length ? h("p", { class: "sched-dim sched-foot-note" }, "The newest 50 runs are kept.") : null));
  }

  // ---- the editor ---------------------------------------------------------------------------

  private edit(task: TaskView | undefined): void {
    const draft = draftOf(task, Date.now());
    this.show({ kind: "edit", draft, clean: JSON.stringify(draft) });
  }

  private editor(page: Extract<Page, { kind: "edit" }>): HTMLElement {
    const d = page.draft;
    const field = (label: string, control: HTMLElement, detail?: string | HTMLElement): HTMLElement =>
      h("label", { class: "sched-field" }, h("span", { class: "sched-label" }, label), control, detail ? (typeof detail === "string" ? h("span", { class: "sched-dim" }, detail) : detail) : null);
    const select = (value: string, options: [string, string][], set: (v: string) => void, attrs: Record<string, string> = {}): HTMLSelectElement => {
      const el = h("select", attrs, ...options.map(([v, label]) => h("option", { value: v }, label)));
      el.value = value;
      el.addEventListener("change", () => {
        set(el.value);
        update();
      });
      return el;
    };
    const time = (): HTMLInputElement => {
      const el = h("input", { type: "time", value: d.time, required: true, "aria-label": "Time of day" });
      el.addEventListener("input", () => {
        d.time = el.value;
        update();
      });
      return el;
    };

    const name = h("input", { type: "text", value: d.name, maxlength: "80", placeholder: "Nightly test run", spellcheck: "false", "data-first": true });
    name.addEventListener("input", () => (d.name = name.value));
    const known = state.projects.map((p): [string, string] => [p.path, p.name]);
    if (d.project && !known.some(([p]) => p === d.project)) known.unshift([d.project, `${d.project.split(/[\\/]/).pop() ?? d.project} (no longer in CodeCork)`]);
    const project = known.length ? select(d.project, known, (v) => (d.project = v)) : h("select", { disabled: true }, h("option", {}, "Open a project first"));
    const prompt = h("textarea", { rows: "6", maxlength: "20000", placeholder: "Run the tests. If any fail, find out why and fix what is clearly a bug. End with a short report." });
    prompt.value = d.prompt;
    prompt.addEventListener("input", () => (d.prompt = prompt.value));

    // ---- when -----
    const detail = h("div", { class: "sched-when-detail" });
    const preview = h("div", { class: "sched-preview", role: "status", "aria-live": "polite" });
    const cronInput = h("input", { type: "text", value: d.expr, spellcheck: "false", autocomplete: "off", class: "sched-cron", "aria-label": "Cron expression", placeholder: "minute hour day month weekday" });
    cronInput.addEventListener("input", () => {
      d.expr = cronInput.value;
      update();
    });
    const drawDetail = (): void => {
      const parts: (HTMLElement | string)[] = [];
      if (d.kind === "minutes") parts.push("Every", select(String(d.everyMinutes), EVERY_MINUTES.map((n) => [String(n), String(n)]), (v) => (d.everyMinutes = Number(v)), { "aria-label": "How many minutes apart" }), "minutes");
      else if (d.kind === "hours") {
        const minute = h("input", { type: "number", min: "0", max: "59", value: String(d.minute), "aria-label": "Minutes past the hour" });
        minute.addEventListener("input", () => {
          d.minute = Math.min(59, Math.max(0, Math.round(Number(minute.value) || 0)));
          update();
        });
        parts.push("Every", select(String(d.everyHours), EVERY_HOURS.map((n) => [String(n), String(n)]), (v) => (d.everyHours = Number(v)), { "aria-label": "How many hours apart" }), "hours, at", minute, "minutes past");
      } else if (d.kind === "daily" || d.kind === "weekdays") parts.push("At", time());
      else if (d.kind === "weekly") {
        const days = h(
          "div",
          { class: "sched-days", role: "group", "aria-label": "Days of the week" },
          ...WEEK.map(([n, short, long]) => {
            const btn = h("button", { type: "button", class: d.days.includes(n) ? "on" : "", "aria-pressed": String(d.days.includes(n)), "aria-label": long, title: long }, short);
            btn.addEventListener("click", () => {
              d.days = d.days.includes(n) ? d.days.filter((x) => x !== n) : [...d.days, n].sort((a, b) => a - b);
              btn.classList.toggle("on", d.days.includes(n));
              btn.setAttribute("aria-pressed", String(d.days.includes(n)));
              update();
            });
            return btn;
          }),
        );
        parts.push("On", days, "at", time());
      } else if (d.kind === "monthly") {
        const day = h("input", { type: "number", min: "1", max: "31", value: String(d.day), "aria-label": "Day of the month" });
        day.addEventListener("input", () => {
          d.day = Math.round(Number(day.value) || 0);
          update();
        });
        parts.push("On day", day, "at", time());
      } else if (d.kind === "once") {
        const at = h("input", { type: "datetime-local", value: d.at, "aria-label": "Date and time" });
        at.addEventListener("input", () => {
          d.at = at.value.slice(0, 16);
          update();
        });
        parts.push("On", at);
      } else parts.push(cronInput);
      detail.replaceChildren(...parts.map((p) => (typeof p === "string" ? h("span", {}, p) : p)));
    };
    const kind = select(d.kind, KINDS.map((k) => [k.value, k.label]), (v) => {
      // Going to "Custom" from a friendly form starts from what that form meant.
      if (v === "cron" && d.kind !== "cron") {
        const now = cleanSchedule(scheduleOf(d));
        const expr = now.ok ? toCron(now.schedule) : null;
        if (expr) cronInput.value = d.expr = expr;
      }
      d.kind = v as Schedule["kind"];
      drawDetail();
    }, { "aria-label": "How often" });
    const zoneOptions: [string, string][] = [["", `This computer's time${this.list ? ` (${this.list.zone})` : ""}`], ...zones().map((z): [string, string] => [z, z.replace(/_/g, " ")])];
    if (d.zone && !zoneOptions.some(([z]) => z === d.zone)) zoneOptions.push([d.zone, d.zone]);
    const zone = select(d.zone, zoneOptions, (v) => (d.zone = v));

    const save = h("button", { type: "submit", class: "btn primary" }, d.id ? "Save" : "Create task");
    const error = h("div", { class: "sched-error", role: "alert" });
    /** Checks the schedule as it stands and says, in words, what it will do. */
    const update = (): void => {
      const zoneName = d.zone && validZone(d.zone) ? d.zone : undefined;
      const check = cleanSchedule(scheduleOf(d));
      cronInput.setAttribute("aria-invalid", String(d.kind === "cron" && !check.ok));
      preview.classList.toggle("bad", !check.ok);
      if (!check.ok) {
        preview.textContent = check.error;
        return;
      }
      const s = check.schedule;
      const now = Date.now();
      const next = nextRun(s, now, zoneName);
      const cron = s.kind === "cron" ? null : toCron(s);
      const words = describeSchedule(s, zoneName);
      const after = next === null ? (s.kind === "once" ? "That time has already passed." : "This never comes round.") : `Next run ${describeWhen(next, now, zoneName)}${zoneName ? ` (${zoneName} time)` : ""}.`;
      preview.classList.toggle("bad", next === null);
      preview.replaceChildren(h("span", {}, `${words}. ${after}`), ...(cron ? [h("code", { title: "The same schedule as a cron expression" }, cron)] : []));
    };

    // ---- how -----
    const model = select(d.model, modelOptions(d.model), (v) => (d.model = v));
    const effort = select(d.effort, [["", "The same as new chats"], ...EFFORTS.map((e): [string, string] => [e, EFFORT_LABEL[e]])], (v) => (d.effort = v));
    const policy = h(
      "fieldset",
      { class: "sched-policy" },
      h("legend", { class: "sched-label" }, "With nobody watching, it may"),
      ...UNATTENDED.map((p) => {
        const radio = h("input", { type: "radio", name: "sched-permission", value: p.value });
        radio.checked = d.permission === p.value;
        radio.addEventListener("change", () => (d.permission = p.value));
        return h("label", { class: "sched-choice" }, radio, h("span", {}, h("span", { class: "sched-choice-label" }, p.label), h("span", { class: "sched-dim" }, p.detail)));
      }),
    );
    const catchUp = h("input", { type: "checkbox", class: "switch" });
    catchUp.checked = d.catchUp;
    catchUp.addEventListener("change", () => (d.catchUp = catchUp.checked));
    const limit = h("input", { type: "number", min: "1", max: "720", value: String(d.limitMinutes), "aria-label": "Time limit in minutes" });
    limit.addEventListener("input", () => (d.limitMinutes = Number(limit.value) || 0));
    // One choice today. A second one ("a new worktree") has a place to go.
    const runIn = h("select", {}, h("option", { value: "project" }, "The project's folder"));

    const form = h(
      "form",
      { class: "sched-form", novalidate: true },
      field("Name", name),
      field("Project", project, "The run is a new chat in this project."),
      field("What to do", prompt, "Sent as written each time. Nobody may be there to answer, so say what a good result is."),
      h("div", { class: "sched-field" }, h("span", { class: "sched-label" }, "When"), h("div", { class: "sched-when-row" }, kind, detail), preview),
      field("Time zone", zone, "Daylight-saving changes never skip a run or run one twice."),
      policy,
      h("label", { class: "sched-set" }, h("span", { class: "sched-set-text" }, h("span", {}, "Catch up on a missed run"), h("span", { class: "sched-dim" }, "If CodeCork was closed or the computer asleep at the time, run once when it is back. Otherwise the time is skipped. Either way it is in the history.")), catchUp),
      h("div", { class: "sched-pair" }, field("Model", model), field("Effort", effort)),
      h("div", { class: "sched-pair" }, field("Stop a run after (minutes)", limit, "A run still going then is stopped, also one waiting for your OK."), field("Run in", runIn)),
      error,
      h("div", { class: "sched-form-foot" }, h("button", { type: "button", class: "btn", onclick: () => void this.back() }, "Cancel"), save),
    );
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      error.textContent = "";
      save.disabled = true;
      void schedule
        .save({ id: d.id, name: d.name, project: d.project, prompt: d.prompt, schedule: scheduleOf(d), zone: d.zone || undefined, model: d.model || undefined, effort: d.effort || undefined, permission: d.permission, catchUp: d.catchUp, limitMinutes: d.limitMinutes, enabled: d.enabled, runIn: runIn.value })
        .then(
          (r) => {
            save.disabled = false;
            if ("error" in r) {
              error.textContent = r.error;
              return;
            }
            toast(d.id ? "Task saved" : `Task created. ${r.task.next === null ? "" : `First run ${describeWhen(r.task.next, Date.now(), r.task.zone)}.`}`.trim());
            if (this.page === page) this.show({ kind: "list" });
            void this.refresh();
          },
          (err: Error) => {
            save.disabled = false;
            error.textContent = err.message;
          },
        );
    });
    drawDetail();
    update();
    const head = h("div", { class: "sched-head" }, this.act(icons.back, "Back to the list", "back", () => void this.back()), h("h2", {}, d.id ? "Edit task" : "New task"));
    return h("div", { class: "sched-page" }, head, h("div", { class: "sched-scroll" }, form));
  }
}

export function createView(host: ViewHost = {}): PaneView {
  return new ScheduleView(host);
}

/** The tab: `lazyPane` calls this the first time one is opened. */
export function create(_arg: string, pane: PaneHandle): PaneView {
  return createView({ pane });
}
