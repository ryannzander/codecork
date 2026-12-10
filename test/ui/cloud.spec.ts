/**
 * Cloud sessions in the window: the list, starting one from the composer, the session as a live chat tab,
 * steering it, bringing its branch back, and what the window says when it finishes unseen.
 *
 * The CLI is test/fixtures/cloud/fake-claude. With FAKE_CLOUD_HOME it plays a CLI that can list and stream
 * cloud sessions (an assumption about a future CLI); the last test runs without it, where the fake answers
 * as Claude Code 2.1.341 does. Each test runs its own server: the pretend cloud is a folder per test.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { expect, makeProject, REPO, test, tmp, until, type AppPage, type AppServer } from "./harness";
import type { Locator } from "@playwright/test";

const FAKE_CLOUD = path.join(REPO, "test/fixtures/cloud/fake-claude");

function git(dir: string, ...args: string[]): string {
  const r = spawnSync("git", ["-c", "user.email=test@codecork.test", "-c", "user.name=Test", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...args], { cwd: dir, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed in ${dir}: ${r.stderr}`);
  return r.stdout;
}

/** The demo project with a remote next to it (a folder, so nothing leaves this machine). */
function projectWithRemote(): { dir: string; bare: string } {
  const dir = makeProject();
  const bare = tmp("codecork-ui-remote-");
  git(bare, "init", "-q", "--bare");
  git(dir, "remote", "add", "origin", bare);
  git(dir, "push", "-q", "-u", "origin", "HEAD:main");
  return { dir, bare };
}

/** What the cloud agent would do: commit on a branch and push it, from a clone of its own. */
function pushWork(bare: string, branch: string): void {
  const clone = tmp("codecork-ui-agent-");
  git(clone, "clone", "-q", "-b", "main", bare, ".");
  git(clone, "switch", "-q", "-c", branch);
  fs.appendFileSync(path.join(clone, "README.md"), "A line from the cloud.\n");
  fs.writeFileSync(path.join(clone, "login.html"), "<form></form>\n");
  git(clone, "add", "-A");
  git(clone, "commit", "-q", "-m", "Add login");
  git(clone, "push", "-q", "origin", branch);
}

let n = 0;
/** A session that exists in the pretend cloud without having been started here. */
function elsewhere(world: string, s: { title: string; steps: object[]; repo?: string; ago?: number; prompt?: string }): string {
  const id = `session_01${String(++n).padStart(4, "0")}${"B".repeat(18)}`;
  fs.mkdirSync(path.join(world, "sessions"), { recursive: true });
  fs.writeFileSync(path.join(world, "sessions", `${id}.json`), JSON.stringify({ id, title: s.title, prompt: s.prompt ?? s.title, repo: s.repo ?? "acme/other", base: "main", steps: s.steps, createdAt: Date.now() - (s.ago ?? 0) }));
  return id;
}

interface Cloud {
  app: AppPage;
  server: AppServer;
  world: string;
  dir: string;
  bare: string;
  mode(text: string): void;
  log(): { event?: string; message?: unknown; id?: string }[];
  view: Locator;
  row(title: string): Locator;
  showList(): Promise<void>;
  refresh(): Promise<void>;
  /** The cloud session tab that is open, by its session id. */
  sessionId(): Promise<string>;
}

type Launch = (opts?: { project?: string; env?: Record<string, string>; data?: string }) => Promise<{ server: AppServer; app: AppPage }>;

async function cloudApp(launch: Launch, opts: { world?: boolean } = {}): Promise<Cloud> {
  const world = tmp("codecork-ui-cloud-");
  const modeFile = path.join(tmp("codecork-ui-cloud-mode-"), "mode");
  const logFile = path.join(tmp("codecork-ui-cloud-log-"), "log.jsonl");
  const { dir, bare } = projectWithRemote();
  const { server, app } = await launch({ project: dir, env: { FAKE_CLOUD_MODE_FILE: modeFile, FAKE_CLOUD_LOG: logFile, ...(opts.world === false ? {} : { FAKE_CLOUD_HOME: world }) } });
  await server.rpc("app", "settings", { claudePath: FAKE_CLOUD });
  const view = app.page.locator(".rail .cloud");
  return {
    app,
    server,
    world,
    dir,
    bare,
    mode: (text) => fs.writeFileSync(modeFile, text),
    log: () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []),
    view,
    row: (title) => view.locator(".cl-entry", { has: app.page.locator(".cl-title", { hasText: title }) }),
    showList: async () => {
      await app.page.locator('.rail-switch button[title="Cloud"]').click();
      await expect(view).toBeVisible();
    },
    refresh: async () => {
      await view.locator('button[title="Refresh"]').click();
    },
    sessionId: async () =>
      until(async () => {
        const s = await app.snap();
        return s.groups.flatMap((g) => g.tabs.map((t) => t.pane)).find((p) => p.startsWith("cloud:"))?.slice("cloud:".length);
      }, "a cloud session tab"),
  };
}

/** Starts a session from the box in the Cloud view and returns its tab. */
async function startFromList(c: Cloud, task: string): Promise<{ id: string; pane: Locator }> {
  await c.showList();
  await c.view.locator(".cl-input").fill(task);
  await c.view.locator(".cl-start").click();
  const id = await c.sessionId();
  return { id, pane: c.app.pane(`cloud:${id}`) };
}

test.describe("cloud sessions", () => {
  test("the Cloud view lists the account's sessions and says plainly when it cannot", async ({ launch }) => {
    const c = await cloudApp(launch);
    await c.showList();
    await expect(c.view.locator(".cl-empty")).toContainText("A cloud session runs Claude Code on Anthropic's servers");
    await expect(c.view.locator(".cl-foot")).toBeHidden();

    elsewhere(c.world, { title: "Fix the flaky test", steps: [{ wait: 600_000 }] });
    elsewhere(c.world, { title: "Write the changelog", steps: [{ say: "Done." }, { end: true }], ago: 3_600_000 });
    elsewhere(c.world, { title: "Pick a database", steps: [{ question: "Which one?", options: ["A", "B"] }], ago: 60_000 });
    await c.refresh();
    await expect(c.view.locator(".cl-entry")).toHaveCount(3);
    await expect(c.view.locator(".cl-sub")).toHaveText("Elsewhere on your account");
    await expect(c.row("Fix the flaky test").locator(".cl-chip")).toHaveText("Working");
    await expect(c.row("Write the changelog").locator(".cl-chip")).toHaveText("Done");
    await expect(c.row("Pick a database").locator(".cl-chip")).toHaveText("Needs you");
    await expect(c.row("Write the changelog").locator(".cl-when")).toHaveText("1h");
    await expect(c.row("Fix the flaky test").locator(".cl-branch")).toHaveText("acme/other");
    // Newest activity first.
    await expect(c.view.locator(".cl-title")).toHaveText(["Fix the flaky test", "Pick a database", "Write the changelog"]);
    // Every row is reachable and named for the keyboard.
    await expect(c.view.locator(".cl-list")).toHaveAttribute("role", "list");
    await c.row("Fix the flaky test").locator(".cl-main").focus();
    await expect(c.row("Fix the flaky test").locator('.cl-acts button[aria-label="More"]')).toBeVisible();

    c.mode("offline");
    await c.refresh();
    await expect(c.view.locator(".cl-problem")).toContainText("The cloud could not be reached");
    // What was known stays on screen.
    await expect(c.view.locator(".cl-entry")).toHaveCount(3);

    c.mode("signed-out");
    await c.refresh();
    await expect(c.view.locator(".cl-check.block")).toContainText("Claude Code is not signed in");
    await c.view.locator(".cl-input").fill("Something");
    await expect(c.view.locator(".cl-start")).toBeDisabled();

    c.mode("");
    await c.refresh();
    await expect(c.view.locator(".cl-check.block")).toHaveCount(0);
    await expect(c.view.locator(".cl-problem")).toHaveCount(0);
    await expect(c.view.locator(".cl-start")).toBeEnabled();
  });

  test("run in the cloud from the composer: says what is sent, then shows the session live and brings its work back", async ({ launch }) => {
    const c = await cloudApp(launch);
    const { app } = c;
    pushWork(c.bare, "claude/add-login-x1");
    // Something the cloud will not see.
    fs.writeFileSync(path.join(c.dir, "notes.txt"), "only here\n");
    const chat = await app.chatId();
    await app.composer(chat).fill("Add a login page FAKE:pr");
    await app.chat(chat).locator(".to-cloud").click();

    const dialog = app.page.locator(".dialog.cl-start-dialog");
    await expect(dialog.locator("textarea")).toHaveValue("Add a login page FAKE:pr");
    await expect(dialog.locator("textarea")).toBeFocused();
    await expect(dialog.locator(".cl-sent")).toContainText("What is sent");
    await expect(dialog.locator(".cl-sent")).toContainText("The task above");
    await expect(dialog.locator(".cl-sent")).toContainText("Not sent: this chat's earlier messages, and anything that is not committed and pushed");
    await expect(dialog.locator(".cl-check.warn", { hasText: "not tracked and will not be uploaded" })).toBeVisible();
    // Cancel keeps the message where it was typed.
    await app.page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(app.composer(chat)).toHaveValue("Add a login page FAKE:pr");

    await app.composer(chat).press("Control+Alt+Enter");
    await dialog.locator(".btn.primary").click();
    const id = await c.sessionId();
    const pane = app.pane(`cloud:${id}`);
    await expect(app.composer(chat)).toHaveValue("");
    await expect(app.tab(`cloud:${id}`)).toContainText("Add a login page");

    // The task, then the agent's work as it happens, then how it ended.
    await expect(pane.locator(".user")).toHaveText("Add a login page FAKE:pr");
    await expect(pane.locator(".agent .md").first()).toHaveText("Making the change.");
    await expect(pane.locator(".agent .tool .label")).toHaveText(["README.md", "git push -u origin claude/add-login-x1"]);
    await expect(pane.locator(".agent .md").last()).toContainText("I opened a pull request");
    await expect(pane.locator(".cp-head .cl-chip")).toHaveText("Done");
    await expect(pane.locator(".cp-head .cp-where")).toContainText("claude/add-login-x1");
    await expect(pane.locator(".cp-head .cp-btn", { hasText: "Pull request #7" })).toHaveAttribute("title", "https://github.com/acme/demo/pull/7");
    await expect(pane.locator(".cp-bar")).toBeHidden();
    // What belongs to a chat that runs on this computer is not offered here.
    await expect(pane.locator(".tray .chip")).toHaveCount(2);
    await expect(pane.locator(".tray .chip").first()).toBeHidden();
    await expect(pane.locator(".to-cloud")).toBeHidden();

    // View changes: the files against where it started, and a file's diff.
    await pane.locator(".cp-btn", { hasText: "View changes" }).click();
    const changes = app.page.locator(".dialog.cl-changes");
    await expect(changes.locator(".cl-changes-sub")).toContainText("claude/add-login-x1");
    await expect(changes.locator(".cl-changes-sub")).toContainText("against origin/main · 1 commit · 2 files");
    await expect(changes.locator(".cl-file .name")).toHaveText(["README.md", "login.html"]);
    await expect(changes.locator(".cl-diff .add", { hasText: "+A line from the cloud." })).toBeVisible();
    await changes.locator(".cl-file", { hasText: "login.html" }).click();
    await expect(changes.locator(".cl-diff .add", { hasText: "+<form></form>" })).toBeVisible();

    // Open locally: its branch, checked out here.
    await changes.locator(".btn.primary").click();
    // By role: the dialog just closed is still fading out, and a picture of its button is not a button.
    await app.page.getByRole("alertdialog").getByRole("button", { name: "Check out", exact: true }).click();
    await expect(app.page.locator(".toast", { hasText: "Now on claude/add-login-x1" })).toBeVisible();
    expect(git(c.dir, "branch", "--show-current").trim()).toBe("claude/add-login-x1");
    expect(fs.existsSync(path.join(c.dir, "login.html"))).toBe(true);
    // The untracked file was left alone.
    expect(fs.readFileSync(path.join(c.dir, "notes.txt"), "utf8")).toBe("only here\n");

    // It is on the list, with its state, and nothing is unread: it finished in front of the reader.
    await c.showList();
    await expect(c.row("Add a login page").locator(".cl-chip")).toHaveText("Done");
    await expect(c.row("Add a login page").locator(".cl-unread")).toHaveCount(0);
    await expect(app.page.locator('.rail-switch button[title="Cloud"] b')).toHaveCount(0);
  });

  test("steering: a question answered from the strip, a follow-up typed in the chat, a turn stopped", async ({ launch }) => {
    const c = await cloudApp(launch);
    const { app } = c;
    const { pane } = await startFromList(c, "Build the thing FAKE:question");
    await expect(pane.locator(".cp-head .cl-chip")).toHaveText("Needs you");
    await expect(pane.locator(".cp-bar .cp-q")).toHaveText("Which database should I use?");
    await expect(pane.locator(".cp-bar .cp-opts .btn")).toHaveText(["Postgres", "SQLite"]);
    await expect(app.tab(await c.sessionId().then((id) => `cloud:${id}`))).toHaveClass(/attention|busy/);
    await pane.locator(".cp-bar .cp-opts .btn", { hasText: "SQLite" }).click();
    await expect(pane.locator(".user")).toHaveText(["Build the thing FAKE:question", "SQLite"]);
    await expect(pane.locator(".agent .md").last()).toHaveText("Thanks, going with SQLite.");
    await expect(pane.locator(".cp-head .cl-chip")).toHaveText("Done");
    await expect(pane.locator(".cp-bar")).toBeHidden();

    // A follow-up from the ordinary composer goes to the cloud and its answer appears under it.
    const box = pane.locator(".composer textarea");
    await box.fill("Also add tests");
    await box.press("Enter");
    await expect(pane.locator(".user").last()).toHaveText("Also add tests");
    await expect(pane.locator(".agent .md").last()).toHaveText("Got it: Also add tests");
    await expect(pane.locator(".user")).toHaveCount(3);

    // A long turn, stopped with the composer's own stop button.
    await box.fill(`Run for a long time FAKE:steps ${JSON.stringify([{ wait: 100 }, { say: "Starting the long job." }, { wait: 600_000 }])}`);
    await box.press("Enter");
    await expect(pane.locator(".agent .md").last()).toHaveText("Starting the long job.");
    await expect(pane.locator(".cp-head .cl-chip")).toHaveText("Working");
    await pane.locator(".composer .send").click();
    await expect(pane.locator(".agent").last()).toHaveClass(/stopped/);
    await expect(pane.locator(".cp-head .cl-chip")).toHaveText("Stopped");
    expect(c.log().some((l) => l.event === "attach-in" && (l.message as { request?: { subtype?: string } }).request?.subtype === "interrupt")).toBe(true);
  });

  test("a permission question is answered with the chat's own card", async ({ launch }) => {
    const c = await cloudApp(launch);
    const { pane } = await startFromList(c, "Clean up FAKE:permission");
    const card = pane.locator(".ask");
    await expect(card.locator(".ask-detail")).toHaveText("rm -rf build");
    await expect(pane.locator(".cp-head .cl-chip")).toHaveText("Needs you");
    await card.locator(".btn", { hasText: "Deny" }).click();
    await expect(card.locator(".ask-state")).toHaveText("Denied");
    await expect(pane.locator(".agent .md").last()).toHaveText("Cleaned up (denied).");
    await expect(pane.locator(".cp-head .cl-chip")).toHaveText("Done");
  });

  test("the tab picks up after the network drops, and after the app restarts", async ({ launch }) => {
    const c = await cloudApp(launch);
    const { app, server } = c;
    const steps = [{ wait: 200 }, { say: "one" }, { wait: 2500 }, { say: "two" }, { wait: 4000 }, { say: "three" }, { wait: 5000 }, { say: "four" }, { end: true }];
    const { id, pane } = await startFromList(c, `Count slowly FAKE:steps ${JSON.stringify(steps)}`);
    await expect(pane.locator(".agent .md")).toHaveText(["one"]);

    c.mode("offline");
    await expect(pane.locator(".cp-bar")).toContainText("Reconnecting…");
    await expect(pane.locator(".cp-bar")).toContainText("The cloud could not be reached.");
    c.mode("");
    await pane.locator(".cp-bar .btn", { hasText: "Try now" }).click();
    await expect(pane.locator(".cp-bar")).toBeHidden();
    await expect(pane.locator(".agent .md")).toHaveText(["one", "two"]);

    // The app goes away mid-turn and comes back: the tab is where it was and the turn carries on.
    await app.page.goto("about:blank");
    await server.stop();
    await server.restart();
    await server.rpc("app", "settings", { claudePath: FAKE_CLOUD });
    await app.open();
    await expect(app.tab(`cloud:${id}`)).toBeVisible();
    const again = app.pane(`cloud:${id}`);
    await expect(again.locator(".agent .md").first()).toHaveText("one");
    await expect(again.locator(".agent .md")).toHaveText(["one", "two", "three", "four"], { timeout: 20_000 });
    await expect(again.locator(".agent")).toHaveCount(1);
    await expect(again.locator(".user")).toHaveCount(1);
    await expect(again.locator(".cp-head .cl-chip")).toHaveText("Done");
  });

  test("a session that finishes while another tab is in front is announced and marked until looked at", async ({ launch }) => {
    const c = await cloudApp(launch);
    const { app } = c;
    const chat = await app.chatId();
    const { id, pane } = await startFromList(c, `Quick job FAKE:steps ${JSON.stringify([{ wait: 1500 }, { say: "All done." }, { end: true }])}`);
    await expect(pane.locator(".cp-head .cl-chip")).toHaveText("Working");
    // Look away: the other chat comes to the front, and the host stops streaming this one.
    await app.tab(`chat:${chat}`).click();
    await expect(pane).toBeHidden();
    await until(() => c.log().some((l) => l.event === "attach-end" && l.id === id), "the stream to be let go");

    // The list is on screen, so the host keeps asking how the session is.
    await expect(app.page.locator(".toast", { hasText: "Quick job" })).toContainText("finished in the cloud", { timeout: 15_000 });
    await expect(c.row("Quick job").locator(".cl-chip")).toHaveText("Done");
    await expect(c.row("Quick job").locator(".cl-unread")).toHaveCount(1);
    await expect(app.page.locator('.rail-switch button[title="Cloud"] b')).toHaveText("1");

    // Opening it from the toast shows what was missed, and it is no longer new.
    await app.page.locator(".toast", { hasText: "Quick job" }).locator("button").click();
    await expect(pane).toBeVisible();
    await expect(pane.locator(".agent .md")).toHaveText(["All done."]);
    await expect(c.row("Quick job").locator(".cl-unread")).toHaveCount(0);
    await expect(app.page.locator('.rail-switch button[title="Cloud"] b')).toHaveCount(0);
  });

  test("with today's Claude Code (no list, no stream): says so, and what still works does", async ({ launch }) => {
    const c = await cloudApp(launch, { world: false });
    const { app } = c;
    const { id, pane } = await startFromList(c, "Add a login page");
    await expect(pane.locator(".cp-bar")).toContainText("This version of Claude Code cannot stream a cloud session into CodeCork");
    await expect(pane.locator(".cp-bar .btn")).toHaveText(["Live view in a terminal", "Open in the browser", "Try again"]);
    // Nothing is claimed about how far it is.
    await expect(pane.locator(".cp-head .cl-chip")).toHaveText("In the cloud");
    await expect(pane.locator(".user")).toHaveText("Add a login page");
    await expect(c.row("Add a login page").locator(".cl-chip")).toHaveText("In the cloud");
    await expect(c.view.locator(".cl-foot")).toContainText("does not list your account's cloud sessions");

    // A message still reaches the session, the one-shot way.
    const box = pane.locator(".composer textarea");
    await box.fill("Also add tests");
    await box.press("Enter");
    await expect(pane.locator(".user")).toHaveText(["Add a login page", "Also add tests"]);
    await until(() => c.log().some((l) => l.event === "follow-up" && l.id === id && l.message === "Also add tests"), "the follow-up to be sent");

    // The terminal fallback types the CLI's own live view and leaves the Enter to the person.
    await pane.locator(".cp-bar .btn", { hasText: "Live view in a terminal" }).click();
    await expect(app.page.locator(".toast", { hasText: "Press Enter in the terminal" })).toBeVisible({ timeout: 15_000 });
    const terms = await c.server.rpc<{ sid: string; id: string }[]>("term", "list");
    expect(terms.length).toBe(1);
  });
});
