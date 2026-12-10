/**
 * Scheduled tasks in the window: getting to the view, making a task with the form (which checks the
 * schedule as it is typed), running one and opening the chat it made, the count of results nobody
 * has looked at, and the sheet the view becomes on the home screen.
 *
 * When a run fires is not tested here: that is the host's business and is tested there with a clock
 * that can be moved. Here every run is started with "Run now".
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { Locator } from "@playwright/test";
import { expect, makeProject, script, test, tmp, until, type AppPage, type AppServer } from "./harness";

interface Task {
  id: string;
  name: string;
  enabled: boolean;
  schedule: { kind: string; expr?: string; days?: number[]; time?: string };
  permission: string;
  next: number | null;
  running?: { state: string };
  last?: { state: string; chat?: string };
}

const tasks = async (server: AppServer): Promise<Task[]> => (await server.rpc<{ tasks: Task[] }>("schedule", "list")).tasks;

/** Tasks outlive a test on the shared server unless they are removed. */
async function clear(server: AppServer): Promise<void> {
  for (const t of await tasks(server)) await server.rpc("schedule", "remove", t.id);
  await server.rpc("schedule", "seen");
}

/** A task that will not come due while a test runs: midnight on the first of January. */
async function make(server: AppServer, over: Record<string, unknown> = {}): Promise<Task> {
  const res = await server.rpc<{ ok?: true; task: Task; error?: string }>("schedule", "save", {
    name: "Nightly check",
    project: server.project,
    prompt: script([{ say: "scheduled-marker all good" }]),
    schedule: { kind: "cron", expr: "0 0 1 1 *" },
    permission: "full",
    ...over,
  });
  if (res.error) throw new Error(res.error);
  return res.task;
}

const view = (app: AppPage) => app.pane("schedule").locator(".sched");
const card = (app: AppPage, name: string) => app.page.locator(".sched-task", { has: app.page.locator(".sched-name", { hasText: new RegExp(`^${name}$`) }) });
/** The form's project choice. Found by its own label: "project" is a word in other labels too. */
const projectField = (root: Locator) => root.locator(".sched-field", { has: root.page().locator(".sched-label", { hasText: /^Project$/ }) }).locator("select");
const footButton = (app: AppPage) => app.page.locator(".rail .sched-foot");
const badge = (app: AppPage) => app.page.locator(".rail .sched-badge");

async function openView(app: AppPage): Promise<void> {
  await footButton(app).click();
  await expect(view(app).locator(".sched-head h2")).toHaveText("Scheduled");
}

test.beforeEach(async ({ server }) => {
  await clear(server);
});
test.afterEach(async ({ server }) => {
  await clear(server);
});

test.describe("the Scheduled view", () => {
  test("opens from the sidebar and from the command palette, and says that tasks need the app running", async ({ app }) => {
    await expect(footButton(app)).toHaveAttribute("aria-label", "Scheduled tasks");
    await expect(badge(app)).toBeHidden();
    await openView(app);
    await expect(view(app).locator(".sched-note")).toContainText("Tasks run only while CodeCork is running.");
    await expect(view(app).locator(".sched-empty-title")).toHaveText("Nothing scheduled yet");
    // It is a tab like any other: the layout is sound, and it closes.
    await app.layout();
    await expect(app.tab("schedule")).toContainText("Scheduled");
    await app.tab("schedule").locator(".tab-x").click();
    await expect(app.pane("schedule")).toHaveCount(0);

    await app.run("Scheduled tasks");
    await expect(view(app).locator(".sched-head h2")).toHaveText("Scheduled");
    // The same button again does not open a second one.
    await footButton(app).click();
    expect((await app.snap()).groups.flatMap((g) => g.tabs.map((t) => t.pane)).filter((p) => p === "schedule")).toHaveLength(1);

    // "New scheduled task" goes straight to the form, keyboard in the name.
    await app.run("New scheduled task");
    await expect(view(app).locator(".sched-head h2")).toHaveText("New task");
    await expect(view(app).getByRole("textbox", { name: "Name", exact: true })).toBeFocused();
  });

  test("follows the theme", async ({ app, server }) => {
    await openView(app);
    const colours = (): Promise<string[]> => view(app).evaluate((el) => [getComputedStyle(el).backgroundColor, getComputedStyle(el.querySelector(".sched-head h2")!).color]);
    const dark = await colours();
    await server.rpc("app", "settings", { theme: "light" });
    await expect.poll(colours).not.toEqual(dark);
    const light = await colours();
    expect(light[0]).not.toBe(dark[0]);
    expect(light[1]).not.toBe(dark[1]);
  });
});

test.describe("making a task", () => {
  test("the form builds a schedule in plain choices, checks a cron expression as it is typed, and says when the next run is", async ({ app, server }) => {
    await openView(app);
    await view(app).getByRole("button", { name: "New task" }).click();
    const form = view(app).locator(".sched-form");
    const preview = form.locator(".sched-preview");
    const how = form.getByLabel("How often");

    // Starts as "every day at nine", in words, with the cron expression it stands for.
    await expect(preview).toContainText("Every day at 09:00. Next run");
    await expect(preview.locator("code")).toHaveText("0 9 * * *");

    await how.selectOption("minutes");
    await form.getByLabel("How many minutes apart").selectOption("15");
    await expect(preview).toContainText(/Every 15 minutes\. Next run in (\d+ minutes?, at \d\d:\d\d|less than a minute)\./);
    await expect(preview.locator("code")).toHaveText("*/15 * * * *");

    await how.selectOption("weekly");
    await form.getByRole("button", { name: "Wednesday" }).click();
    await expect(form.getByRole("button", { name: "Wednesday" })).toHaveAttribute("aria-pressed", "true");
    await expect(preview).toContainText("Every Monday and Wednesday at 09:00. Next run");
    await expect(preview.locator("code")).toHaveText("0 9 * * 1,3");
    // No day at all is said to be wrong, not silently saved.
    await form.getByRole("button", { name: "Monday" }).click();
    await form.getByRole("button", { name: "Wednesday" }).click();
    await expect(preview).toHaveText("Choose at least one day of the week.");
    await expect(preview).toHaveClass(/\bbad\b/);
    await form.getByRole("button", { name: "Friday" }).click();
    await expect(preview.locator("code")).toHaveText("0 9 * * 5");

    await how.selectOption("monthly");
    await form.getByLabel("Day of the month").fill("31");
    await expect(preview).toContainText("On the 31st of each month at 09:00 (months without that day are skipped).");

    await how.selectOption("once");
    await form.getByLabel("Date and time").fill("2020-01-01T08:00");
    await expect(preview).toContainText("That time has already passed.");
    await expect(preview).toHaveClass(/\bbad\b/);

    // Custom: the field starts from what the last friendly choice meant, and is checked on every key.
    await how.selectOption("monthly");
    await how.selectOption("cron");
    const cron = form.getByLabel("Cron expression");
    await expect(cron).toHaveValue("0 9 31 * *");
    await cron.fill("61 * * * *");
    await expect(preview).toHaveText("The minute must be 0 to 59, not 61.");
    await expect(cron).toHaveAttribute("aria-invalid", "true");
    await cron.fill("*/15 9-17 * * mon-fri");
    await expect(cron).toHaveAttribute("aria-invalid", "false");
    await expect(preview).toContainText("Every 15 minutes, during the hours 09 to 17 on weekdays. Next run");
    await cron.fill("0 0 30 2 *");
    await expect(preview).toHaveText("That date never comes (for example 31 February).");
    await cron.fill("30 7 * * 1-5");
    await expect(preview).toContainText("At 07:30 on weekdays. Next run");

    // Every choice about what an unattended run may do says what it means.
    await expect(form.locator(".sched-choice")).toHaveText([/Read-only.*Changes nothing and never waits/, /Ask me.*waits for your OK before it runs any command.*ends at its time limit/, /Ask about risky commands.*only before commands that look destructive/, /Full access in this project.*without asking, so it never waits/]);
    await expect(form.getByRole("radio", { name: /Ask me/ })).toBeChecked();
    await form.getByRole("radio", { name: /Read-only/ }).check();
    await expect(form.getByLabel("Run in")).toHaveValue("project");

    // What is missing is said in words, by the host that will run it.
    await form.getByRole("button", { name: "Create task" }).click();
    await expect(form.locator(".sched-error")).toHaveText("Give the task a name.");
    await form.getByRole("textbox", { name: "Name", exact: true }).fill("Morning look");
    await form.getByRole("button", { name: "Create task" }).click();
    await expect(form.locator(".sched-error")).toHaveText("Write what the task should do.");
    await form.getByLabel("What to do").fill("Look at the tests and report.");
    await form.getByLabel("Time limit in minutes").fill("45");
    await form.getByRole("button", { name: "Create task" }).click();

    // Back on the list, with the task on it and stored by the host as the form said.
    await expect(card(app, "Morning look")).toHaveCount(1);
    await expect(card(app, "Morning look").locator(".sched-when")).toContainText(/At 07:30 on weekdays · Next run /);
    await expect(card(app, "Morning look").locator(".sched-last")).toHaveText("Has not run yet");
    await expect(app.page.locator(".toast", { hasText: /Task created\. First run / })).toBeVisible();
    const stored = (await tasks(server)).find((t) => t.name === "Morning look")!;
    expect(stored).toMatchObject({ enabled: true, schedule: { kind: "cron", expr: "30 7 * * 1-5" }, permission: "plan", limitMinutes: 45, catchUp: true, runIn: "project", prompt: "Look at the tests and report." });
    expect(stored.next).toBeGreaterThan(Date.now());
  });

  test("editing keeps what was there; leaving a changed form asks first; all of it works from the keyboard", async ({ app, server }) => {
    await make(server, { schedule: { kind: "weekly", days: [1, 3], time: "18:30" }, zone: "Europe/Berlin", permission: "auto" });
    await app.run("Scheduled tasks");
    await expect(card(app, "Nightly check").locator(".sched-when")).toContainText("Every Monday and Wednesday at 18:30");
    await expect(card(app, "Nightly check").locator(".sched-when")).toContainText("(Europe/Berlin time)");

    await view(app).getByRole("button", { name: "Edit Nightly check" }).focus();
    await app.page.keyboard.press("Enter");
    const form = view(app).locator(".sched-form");
    await expect(view(app).locator(".sched-head h2")).toHaveText("Edit task");
    await expect(form.getByRole("textbox", { name: "Name", exact: true })).toBeFocused();
    await expect(form.getByRole("textbox", { name: "Name", exact: true })).toHaveValue("Nightly check");
    await expect(form.getByLabel("How often")).toHaveValue("weekly");
    await expect(form.getByRole("button", { name: "Monday" })).toHaveAttribute("aria-pressed", "true");
    await expect(form.getByRole("button", { name: "Tuesday" })).toHaveAttribute("aria-pressed", "false");
    await expect(form.getByLabel("Time of day")).toHaveValue("18:30");
    await expect(form.getByLabel("Time zone")).toHaveValue("Europe/Berlin");
    await expect(form.getByRole("radio", { name: /Ask about risky commands/ })).toBeChecked();

    // Untouched, Escape just goes back.
    await app.page.keyboard.press("Escape");
    await expect(view(app).locator(".sched-head h2")).toHaveText("Scheduled");

    // Changed, it asks; "Cancel" keeps the form and what was typed.
    await view(app).getByRole("button", { name: "Edit Nightly check" }).click();
    await form.getByRole("textbox", { name: "Name", exact: true }).fill("Evening check");
    await app.page.keyboard.press("Escape");
    const question = app.page.getByRole("alertdialog", { name: "Discard your changes?" });
    await expect(question).toBeVisible();
    await question.getByRole("button", { name: "Cancel" }).click();
    await expect(form.getByRole("textbox", { name: "Name", exact: true })).toHaveValue("Evening check");
    // Enter in the name saves, as in any form.
    await form.getByRole("textbox", { name: "Name", exact: true }).press("Enter");
    await expect(card(app, "Evening check")).toHaveCount(1);
    await expect(app.page.locator(".toast", { hasText: "Task saved" })).toBeVisible();
    expect((await tasks(server)).map((t) => t.name)).toEqual(["Evening check"]);
  });
});

test.describe("running a task", () => {
  test("Run now makes a chat in the project; the result links to it; the sidebar counts results until they are looked at", async ({ app, server }) => {
    const task = await make(server);
    await openView(app);
    const row = card(app, "Nightly check");
    await expect(row.locator(".sched-when")).toContainText(/At 00:00 on the 1st in January · Next run .+ at 00:00/);
    await row.getByRole("button", { name: "Run now" }).click();
    await expect(row.locator(".sched-last")).toContainText(/Finished today at \d\d:\d\d · started by hand/, { timeout: 15_000 });
    await expect(row.locator(".sched-last .sched-dot")).toHaveClass(/\bok\b/);
    await expect(app.page.locator(".toast", { hasText: "Nightly check finished" })).toBeVisible();
    // It was looked at as it happened: nothing to count.
    await expect(badge(app)).toBeHidden();

    // The run is an ordinary chat, named after the task and the time.
    const chat = (await tasks(server))[0]!.last!.chat!;
    await expect(app.page.locator(".rail .list.chats .row .name", { hasText: /^Nightly check · \d+ \w+ \d\d:\d\d$/ })).toHaveCount(1);
    await row.getByRole("button", { name: "Open chat" }).click();
    await expect(app.pane(`chat:${chat}`)).toContainText("scheduled-marker all good");
    await expect(app.pane(`chat:${chat}`).locator(".composer textarea")).toBeFocused();
    // The CLI was told nobody is watching.
    const heard = server.fake().find((r) => r.event === "user" && r.text?.includes("scheduled-marker"))!.text!;
    expect(heard).toMatch(/sent by the scheduled task "Nightly check"/);

    // With the view closed, a result is counted on the button until the view is opened.
    await app.tab("schedule").locator(".tab-x").click();
    await expect(app.pane("schedule")).toHaveCount(0);
    await server.rpc("schedule", "runNow", task.id);
    await expect(badge(app)).toHaveText("1", { timeout: 15_000 });
    await expect(footButton(app)).toHaveAttribute("aria-label", "Scheduled tasks, 1 new result");
    await openView(app);
    await expect(badge(app)).toBeHidden();

    // The history has both, newest first, each with its chat.
    await view(app).getByRole("button", { name: "History of Nightly check" }).click();
    await expect(view(app).locator(".sched-head h2")).toHaveText("History of Nightly check");
    await expect(view(app).locator(".sched-run")).toHaveCount(2);
    await expect(view(app).locator(".sched-run").first()).toContainText(/Finished today at \d\d:\d\d · started by hand/);
    await expect(view(app).locator(".sched-run .sched-link")).toHaveText(["Open chat", "Open chat"]);
    await view(app).getByRole("button", { name: "Back to the list" }).click();
    await expect(view(app).locator(".sched-head h2")).toHaveText("Scheduled");
  });

  test("a run that needs an answer says so, and stays counted until it has one", async ({ app, server }) => {
    const task = await make(server, { prompt: script([{ bash: "npm test", output: "12 passing" }, { say: "{log}" }]), permission: "ask" });
    await openView(app);
    const row = card(app, "Nightly check");
    await row.getByRole("button", { name: "Run now" }).click();
    await expect(row.locator(".sched-last")).toContainText("Needs your OK", { timeout: 15_000 });
    await expect(row.locator(".sched-last .sched-dot")).toHaveClass(/\bwait\b/);
    await expect(app.page.locator(".toast", { hasText: "Nightly check needs your OK" })).toBeVisible();
    // Looking at the list does not make the question go away.
    await expect(badge(app)).toHaveText("1");
    // While it is going the button stops it rather than starting a second run.
    await expect(row.getByRole("button", { name: "Stop" })).toBeVisible();
    await expect(row.getByRole("button", { name: "Run now" })).toHaveCount(0);

    expect((await tasks(server))[0]!.running!.state).toBe("waiting");
    await row.getByRole("button", { name: "Answer" }).click();
    const id = (await server.rpc<{ chat?: string }[]>("schedule", "history", task.id))[0]!.chat!;
    const ask = app.chat(id).locator(".ask");
    await expect(ask.locator(".ask-detail")).toContainText("npm test");
    await ask.locator("button", { hasText: /^Allow$/ }).click();
    await expect(row.locator(".sched-last")).toContainText(/Finished today/, { timeout: 15_000 });
    await expect(badge(app)).toBeHidden();
  });

  test("a failed run says why, in the list and in the history", async ({ app, server }) => {
    await make(server, { prompt: script([{ say: "trying" }, { error: "the model fell over" }]) });
    await openView(app);
    const row = card(app, "Nightly check");
    await row.getByRole("button", { name: "Run now" }).click();
    await expect(row.locator(".sched-last")).toContainText(/Failed today at \d\d:\d\d.*the model fell over/, { timeout: 15_000 });
    await expect(row.locator(".sched-last .sched-dot")).toHaveClass(/\bbad\b/);
    await expect(app.page.locator(".toast.bad", { hasText: "Nightly check failed: the model fell over" })).toBeVisible();
    await view(app).getByRole("button", { name: "History of Nightly check" }).click();
    await expect(view(app).locator(".sched-run").first()).toContainText("the model fell over");
  });
});

test.describe("looking after tasks", () => {
  test("the switch, duplicate and delete (which asks first)", async ({ app, server }) => {
    await make(server);
    await openView(app);
    const row = card(app, "Nightly check");
    const toggle = row.getByRole("checkbox");
    await expect(toggle).toBeChecked();

    // Off: no next run. The keyboard works the switch.
    await toggle.focus();
    await app.page.keyboard.press("Space");
    await expect(row.locator(".sched-when")).toContainText("Switched off");
    await expect(row).toHaveClass(/\boff\b/);
    await expect.poll(async () => (await tasks(server))[0]!.enabled).toBe(false);
    await expect(row.getByRole("checkbox")).toBeFocused();
    await app.page.keyboard.press("Space");
    await expect(row.locator(".sched-when")).toContainText("Next run");
    await expect.poll(async () => (await tasks(server))[0]!.enabled).toBe(true);

    // A copy starts switched off, so nothing runs twice by surprise.
    await view(app).getByRole("button", { name: "Duplicate Nightly check" }).click();
    const copy = card(app, "Nightly check \\(copy\\)");
    await expect(copy).toHaveCount(1);
    await expect(copy.getByRole("checkbox")).not.toBeChecked();
    await expect(app.page.locator(".toast", { hasText: "The copy is switched off" })).toBeVisible();

    // Delete asks, and "Cancel" means no.
    await view(app).getByRole("button", { name: "Delete Nightly check (copy)" }).click();
    const question = app.page.getByRole("alertdialog", { name: "Delete this task?" });
    await expect(question).toContainText("The chats its runs made stay in the project.");
    await question.getByRole("button", { name: "Cancel" }).click();
    await expect(copy).toHaveCount(1);
    await view(app).getByRole("button", { name: "Delete Nightly check (copy)" }).click();
    await question.getByRole("button", { name: "Delete" }).click();
    await expect(copy).toHaveCount(0);
    expect((await tasks(server)).map((t) => t.name)).toEqual(["Nightly check"]);
  });

  test("a task whose project CodeCork no longer has says so instead of running", async ({ launch }) => {
    // A task left in the stored file by a project that has since been removed from CodeCork.
    const gone = makeProject("elsewhere");
    const data = tmp("codecork-ui-data-");
    const task = { id: "lost1", name: "Lost", project: gone, prompt: script([{ say: "must not run" }]), schedule: { kind: "cron", expr: "0 0 1 1 *" }, permission: "full", enabled: true, catchUp: false, limitMinutes: 5, createdAt: 1, updatedAt: 1, cursor: Date.now() };
    fs.writeFileSync(path.join(data, "schedule.json"), JSON.stringify({ version: 1, tasks: [task], runs: {}, seenAt: 0 }));
    const { app, server } = await launch({ data });
    await openView(app);
    // The task stays, and says what to do.
    const row = card(app, "Lost");
    await expect(row.locator(".sched-problem")).toContainText("This project is no longer in CodeCork. Open its folder again and the task can run.");
    await row.getByRole("button", { name: "Run now" }).click();
    await expect(app.page.locator(".toast.bad", { hasText: "This project is no longer in CodeCork." })).toBeVisible();
    expect((await tasks(server))[0]!.last).toBeUndefined();
    expect(server.fake().some((r) => r.text?.includes("must not run"))).toBe(false);
    // The form still names the folder it was for.
    await view(app).getByRole("button", { name: "Edit Lost" }).click();
    await expect(projectField(view(app)).locator("option:checked")).toHaveText("elsewhere (no longer in CodeCork)");
  });
});

test.describe("away from the project", () => {
  test("on the home screen the view is a sheet; Escape leaves the form, then the sheet; a run's chat brings the project back", async ({ app, server }) => {
    const task = await make(server);
    await server.rpc("schedule", "runNow", task.id);
    const chat = await until(async () => (await tasks(server))[0]!.last?.chat, "the run to finish", 15_000);
    // The home screen, up over the open project.
    await app.run("New project");
    await expect(app.page.locator(".home")).toBeVisible();

    // The run finished while nobody was looking: it is counted, here too.
    await expect(badge(app)).toHaveText("1");
    await footButton(app).click();
    const sheet = app.page.getByRole("dialog", { name: "Scheduled tasks" });
    await expect(sheet.locator(".sched-head h2")).toHaveText("Scheduled");
    await expect(app.pane("schedule")).toHaveCount(0);
    await expect(badge(app)).toBeHidden();
    await expect(sheet.locator(".sched-task .sched-last")).toContainText("Finished");

    // The form inside the sheet: Escape leaves the form first, then the sheet.
    await sheet.getByRole("button", { name: "New task" }).click();
    await expect(projectField(sheet)).toHaveValue(server.project);
    await app.page.keyboard.press("Escape");
    await expect(sheet.locator(".sched-head h2")).toHaveText("Scheduled");
    await app.page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    await expect(footButton(app)).toBeFocused();

    // The keyboard stays inside the sheet while it is up.
    await app.run("Scheduled tasks");
    await expect(sheet.getByRole("button", { name: "New task" })).toBeFocused();
    for (let i = 0; i < 12; i++) {
      await app.page.keyboard.press("Tab");
      expect(await sheet.evaluate((el) => el.contains(document.activeElement))).toBe(true);
    }

    // The chat of a run is in the project, under the home screen: opening it puts the home screen away.
    await sheet.getByRole("button", { name: "Open chat" }).click();
    await expect(sheet).toHaveCount(0);
    await expect(app.page.locator(".home")).toBeHidden();
    await expect(app.pane(`chat:${chat}`)).toContainText("scheduled-marker all good");
  });

  test("with the project closed, a run's chat opens the project it ran in", async ({ launch }) => {
    const { app, server } = await launch();
    const task = await make(server);
    await server.rpc("schedule", "runNow", task.id);
    const chat = await until(async () => (await tasks(server))[0]!.last?.chat, "the run to finish", 15_000);
    app.allow(/__codecork\/(overlay\.js|ws)/, "the previewed page's own connection is cut when its project is closed under it");
    await server.rpc("app", "closeProject");
    await expect(app.page.locator(".home")).toBeVisible();
    await expect.poll(async () => (await server.state()).project).toBeNull();

    await footButton(app).click();
    const sheet = app.page.getByRole("dialog", { name: "Scheduled tasks" });
    await expect(sheet.locator(".sched-task .sched-last")).toContainText("Finished");
    await sheet.getByRole("button", { name: "Open chat" }).click();
    await expect(sheet).toHaveCount(0);
    await expect(app.pane(`chat:${chat}`)).toContainText("scheduled-marker all good", { timeout: 15_000 });
    expect((await server.state()).project?.path).toBe(server.project);
  });

  test("with no project at all, the form says one is needed", async ({ launch }) => {
    const { app } = await launch({ project: false });
    await footButton(app).click();
    const sheet = app.page.getByRole("dialog", { name: "Scheduled tasks" });
    await sheet.getByRole("button", { name: "New task" }).click();
    await expect(projectField(sheet)).toBeDisabled();
    await expect(projectField(sheet)).toContainText("Open a project first");
    await sheet.getByRole("textbox", { name: "Name", exact: true }).fill("Too early");
    await sheet.getByLabel("What to do").fill("Anything.");
    await sheet.getByRole("button", { name: "Create task" }).click();
    await expect(sheet.locator(".sched-error")).toHaveText("Choose a project.");
  });
});
