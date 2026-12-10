/**
 * Worktrees in the window: starting a chat in one, the sidebar's groups, switching between them while their
 * agents run, and finishing (merge, pull request, remove). Real git in temp folders, the fake CLI as the agent.
 * Every test starts a server of its own: worktrees outlive a test's window, and the shared server must not keep them.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Locator } from "@playwright/test";
import { DEMO_FILES, expect, makeProject, script, test, tmp, type AppPage, type AppServer } from "./harness";

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** The demo project with an identity of its own, so commits and merges made by the app work on any machine. */
function repo(name = "demo", files: Record<string, string> = DEMO_FILES): string {
  const dir = makeProject(name, files);
  git(dir, "config", "user.name", "Test Person");
  git(dir, "config", "user.email", "test@codecork.test");
  git(dir, "config", "commit.gpgsign", "false");
  return dir;
}

function write(dir: string, file: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
}

function commit(dir: string, file: string, text: string, message: string): void {
  write(dir, file, text);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", message);
}

interface Made {
  path: string;
  chat?: string;
  warnings: string[];
}
const create = (server: AppServer, branch: string, extra: Record<string, unknown> = {}): Promise<Made> => server.rpc<Made>("worktrees", "create", { branch, ...extra });

const group = (app: AppPage, name: string): Locator => app.page.locator(".rail .wt", { has: app.page.locator(".wt-row .name", { hasText: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) }) });
const head = (app: AppPage, name: string): Locator => group(app, name).locator(".wt-row");
const title = (app: AppPage): Locator => app.page.locator(".titlebar .project");
const toast = (app: AppPage): Locator => app.page.locator(".toasts .toast");

/** Opens a group's menu the way a mouse does and picks an item. */
async function choose(app: AppPage, name: string, item: string | RegExp): Promise<void> {
  await head(app, name).hover();
  await head(app, name).locator(".act").click();
  await app.page.getByRole("menuitem", { name: item }).click();
}

test.describe("a new chat in a worktree", () => {
  test("names the branch from the message, runs the chat in a folder of its own, and the whole workspace follows", async ({ launch }) => {
    const root = repo();
    const { app, server } = await launch({ project: root });
    const page = app.page;

    // One folder: the sidebar is as it always was.
    await expect(page.locator(".rail .wt")).toHaveCount(0);
    await expect(page.locator(".rail .chat-groups.grouped")).toHaveCount(0);

    await page.getByRole("button", { name: "New chat in a worktree" }).click();
    const dialog = page.getByRole("dialog", { name: "New chat in a worktree" });
    await expect(dialog).toBeVisible();
    const message = dialog.getByRole("textbox", { name: "First message" });
    const branch = dialog.getByRole("textbox", { name: "Branch name" });
    await expect(message).toBeFocused();

    await message.fill("Please make the heading blue");
    await expect(branch).toHaveValue("make-heading-blue");
    await expect(dialog.locator("#wt-branch-hint")).toContainText("Folder:");
    await expect(dialog.locator("#wt-branch-hint")).toContainText("make-heading-blue");

    // A name that cannot be a branch is refused in words, before anything is made.
    await branch.fill("not a branch");
    await expect(dialog.locator("#wt-branch-hint")).toHaveText("That is not a valid branch name. Use letters, numbers, dashes and slashes, like fix/login.");
    await expect(dialog.getByRole("button", { name: "Create worktree" })).toBeDisabled();
    // The project's own branch is taken.
    await branch.fill("main");
    await expect(dialog.locator("#wt-branch-hint")).toHaveText("main is the branch the project itself is on");
    // A name typed by hand is kept when the message changes.
    await branch.fill("blue-heading");
    await expect(dialog.locator("#wt-branch-hint")).toContainText("blue-heading");
    await message.fill(script([{ tool: "edit", args: { path: "app/page.tsx", old_text: "One", new_text: "Uno" } }, { say: "It is blue now" }], "Make the heading blue"));
    await expect(branch).toHaveValue("blue-heading");
    await dialog.getByRole("button", { name: "Create worktree" }).click();
    await expect(dialog).toHaveCount(0);

    // It is in front: the title, the groups, the chat, and the files all belong to the worktree.
    await expect(title(app)).toHaveText("demo · blue-heading");
    await expect(page.locator(".rail .wt")).toHaveCount(2);
    await expect(head(app, "blue-heading")).toHaveAttribute("aria-current", "true");
    await expect(head(app, "main")).not.toHaveAttribute("aria-current", "true");
    const state = await server.state();
    const dir = state.project!.path;
    expect(dir).toBe(path.join(server.data, "worktrees", path.basename(path.dirname(dir)), "blue-heading"));
    expect(path.relative(root, dir).startsWith("..")).toBe(true);
    const chat = await app.chatId();
    await app.idle(chat);
    await expect(app.chat(chat)).toContainText("It is blue now");
    expect(fs.readFileSync(path.join(dir, "app/page.tsx"), "utf8")).toContain("Uno");
    expect(fs.readFileSync(path.join(root, "app/page.tsx"), "utf8")).not.toContain("Uno");
    expect(server.fakeFor("Make the heading blue")?.cwd).toBe(dir);

    // Its chat hangs under its branch, with the count of what changed; the project's folder shows no chats of its own.
    await expect(group(app, "blue-heading").locator(".list.chats .row")).toHaveCount(1);
    await expect(head(app, "blue-heading").locator(".wt-count")).toHaveText("1");
    await expect(group(app, "main").locator(".row")).toHaveCount(1);

    // The changes view is the worktree's.
    await app.press("mod+shift+g");
    await expect(page.locator(".rail .changes")).toContainText("page.tsx");
    await expect(page.locator(".rail .changes")).toContainText("blue-heading");

    // Back to the project with one click: its own files, its own (empty) changes.
    await page.getByRole("tab", { name: "Chats" }).click();
    await head(app, "main").click();
    await expect(title(app)).toHaveText("demo");
    await expect(head(app, "main")).toHaveAttribute("aria-current", "true");
    await expect(group(app, "blue-heading").locator(".wt-body .row .name")).not.toHaveText("");
    // Picking the worktree's chat from here goes there and shows that chat.
    await group(app, "blue-heading").locator(".wt-body .row").first().click();
    await expect(title(app)).toHaveText("demo · blue-heading");
    await expect(app.chat(chat)).toContainText("It is blue now");
    expect(await app.chatId()).toBe(chat);
  });

  test("the shortcut opens it, Escape closes it, and settings files are copied only when ticked", async ({ launch }) => {
    const root = repo();
    write(root, ".env", "SECRET=1\n");
    write(root, ".env.local", "LOCAL=1\n");
    fs.appendFileSync(path.join(root, ".gitignore"), ".env*\n");
    git(root, "commit", "-qam", "Ignore env files");
    write(root, "scratch.txt", "not committed\n");
    const { app, server } = await launch({ project: root });
    const page = app.page;
    const dialog = page.getByRole("dialog", { name: "New chat in a worktree" });

    await app.press("mod+alt+n");
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    // Nothing was made.
    expect(git(root, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);

    await app.run("New chat in a worktree");
    await expect(dialog).toBeVisible();
    // What stays behind is said, and what could be copied is listed, unticked.
    await expect(dialog).toContainText("1 uncommitted change stays where it is. The worktree starts from the last commit.");
    const env = dialog.getByRole("group", { name: "Settings files that are not in git" });
    await expect(env.getByRole("checkbox")).toHaveCount(2);
    for (const box of await env.getByRole("checkbox").all()) await expect(box).not.toBeChecked();
    await env.getByLabel(".env.local").check();
    await dialog.getByRole("textbox", { name: "Branch name" }).fill("with-env");
    await dialog.getByRole("textbox", { name: "Branch name" }).press("Enter");
    await expect(dialog).toHaveCount(0);
    await expect(title(app)).toHaveText("demo · with-env");
    const dir = (await server.state()).project!.path;
    expect(fs.existsSync(path.join(dir, ".env.local"))).toBe(true);
    expect(fs.existsSync(path.join(dir, ".env"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "scratch.txt"))).toBe(false);
    // No message was given: the worktree opens with an empty chat ready to type into.
    await expect(app.composer(await app.chatId())).toBeVisible();

    // An existing branch can be used as it is; where it starts is then not a choice.
    git(root, "branch", "already-here");
    await app.press("mod+alt+n");
    await dialog.getByRole("textbox", { name: "Branch name" }).fill("already-here");
    await expect(dialog.locator("#wt-branch-hint")).toContainText("This branch exists already and will be used as it is.");
    await expect(dialog.getByRole("combobox", { name: "Start from" })).toBeDisabled();
    await dialog.getByRole("button", { name: "Create worktree" }).click();
    await expect(title(app)).toHaveText("demo · already-here");
    await expect(page.locator(".rail .wt")).toHaveCount(3);
  });

  test("a folder that is not a repository says what is needed and offers to set git up", async ({ launch }) => {
    const plain = path.join(tmp("codecork-ui-plain-"), "plain");
    write(plain, "package.json", `{ "name": "plain", "private": true, "scripts": { "dev": "serve-the-demo" } }\n`);
    write(plain, "notes.txt", "hello\n");
    const identity = { GIT_AUTHOR_NAME: "Test Person", GIT_AUTHOR_EMAIL: "test@codecork.test", GIT_COMMITTER_NAME: "Test Person", GIT_COMMITTER_EMAIL: "test@codecork.test" };
    const { app } = await launch({ project: plain, env: identity });
    const page = app.page;

    await page.getByRole("button", { name: "New chat in a worktree" }).click();
    const needs = page.getByRole("dialog", { name: "Worktrees need a git repository" });
    await expect(needs).toContainText("this folder is not a repository yet");
    await expect(needs.getByRole("button", { name: "Set up git here" })).toBeFocused();
    expect(fs.existsSync(path.join(plain, ".git"))).toBe(false);
    await needs.getByRole("button", { name: "Set up git here" }).click();

    // Git is set up with the files as they were, and the dialog that was asked for opens.
    const dialog = page.getByRole("dialog", { name: "New chat in a worktree" });
    await expect(dialog).toBeVisible();
    expect(git(plain, "log", "--format=%s").trim()).toBe("Initial commit");
    expect(fs.readFileSync(path.join(plain, "notes.txt"), "utf8")).toBe("hello\n");
    await dialog.getByRole("textbox", { name: "Branch name" }).fill("first");
    await dialog.getByRole("button", { name: "Create worktree" }).click();
    await expect(title(app)).toHaveText("plain · first");
  });
});

test.describe("several worktrees at once", () => {
  test("each shows what its agent is doing, switching stops nothing, and a question waits to be answered", async ({ launch }) => {
    const root = repo();
    const { app, server } = await launch({ project: root });
    const page = app.page;

    // One that keeps working, one that stops at a question, and one that finishes only after the window has
    // moved on (the project is brought back to the front in the same breath as it is started).
    const runner = await create(server, "runner", { message: script([{ say: "on it" }, { hang: true }], "running one") });
    const asks = await create(server, "asks", { message: script([{ bash: "echo hello" }, { say: "asked and done" }], "asking one") });
    const slow = await create(server, "slow", { message: script([{ sleep: 1500 }, { tool: "create_file", args: { path: "slow.txt", text: "s\n" } }, { say: "slow done" }], "slow one") });
    await server.rpc("app", "openProject", root);
    await expect(title(app)).toHaveText("demo");
    await expect(page.locator(".rail .wt")).toHaveCount(4);

    // Three agents in three folders, seen from a fourth.
    await expect(head(app, "runner").locator(".dot:not(.wait):not(.done)")).toHaveCount(1);
    await expect(head(app, "runner")).toHaveAttribute("aria-label", /working/);
    await expect(head(app, "asks").locator(".dot.wait")).toHaveCount(1);
    await expect(head(app, "asks")).toHaveAttribute("aria-label", /needs you/);
    // The slow one finishes behind our back: it says so until it is looked at, and counts what it changed.
    await expect(head(app, "slow").locator(".dot.done")).toHaveCount(1, { timeout: 15_000 });
    await expect(head(app, "slow")).toHaveAttribute("aria-label", /finished/);
    await expect(head(app, "slow").locator(".wt-count")).toHaveText("1");
    expect(fs.existsSync(path.join(slow.path, "slow.txt"))).toBe(true);
    expect(fs.existsSync(path.join(root, "slow.txt"))).toBe(false);

    // The one that needs an answer is one click away, and answering it there lets it finish.
    await group(app, "asks").locator(".wt-body .row").first().click();
    await expect(title(app)).toHaveText("demo · asks");
    const ask = app.chat(asks.chat!).locator(".ask");
    await expect(ask).toBeVisible();
    await ask.locator("button", { hasText: /^Allow$/ }).click();
    await app.idle(asks.chat!);
    await expect(app.chat(asks.chat!)).toContainText("asked and done");
    await expect(head(app, "asks").locator(".dot")).toHaveCount(0);

    // Looking at the finished one clears its mark.
    await head(app, "slow").click();
    await expect(title(app)).toHaveText("demo · slow");
    await expect(app.chat(slow.chat!)).toContainText("slow done");
    await expect(head(app, "slow").locator(".dot")).toHaveCount(0);
    // All the while the first one never stopped working.
    await expect(head(app, "runner").locator(".dot:not(.wait):not(.done)")).toHaveCount(1);
    // Each ran in its own folder.
    expect(server.fakeFor("running one")?.cwd).toBe(runner.path);
    expect(server.fakeFor("slow one")?.cwd).toBe(slow.path);
    expect(server.fakeFor("asking one")?.cwd).toBe(asks.path);
  });

  test("after a restart every worktree is back under its project, and nothing was started", async ({ launch, window }) => {
    const root = repo();
    const { app, server } = await launch({ project: root });
    const made: Made[] = [];
    for (const name of ["one", "two", "three"]) made.push(await create(server, name, { message: script([{ say: `${name} said` }], `${name} asked`) }));
    await expect.poll(() => server.fake().filter((r) => r.event === "user" && r.text?.includes("asked")).length).toBe(3);
    await server.rpc("app", "openProject", made[2]!.path);
    await app.idle(made[2]!.chat!);
    await expect(app.page.locator(".rail .wt")).toHaveCount(4);

    await app.page.close();
    const before = server.fake().filter((r) => r.event === "user").length;
    await server.stop();
    await server.restart();
    // The page is born knowing them: they are in what it is served with, not fetched afterwards.
    const born = (await server.boot_()).state as unknown as { worktrees?: { items: { branch: string | null }[] } };
    expect(born.worktrees?.items.map((i) => i.branch)).toEqual(["main", "one", "two", "three"]);
    const again = await window(server);
    // The test server is started on the project's folder; the worktrees are listed under it.
    await expect(again.page.locator(".titlebar .project")).toHaveText("demo");
    await expect(again.page.locator(".rail .wt")).toHaveCount(4);
    for (const name of ["main", "one", "two", "three"]) await expect(head(again, name)).toBeVisible();
    await expect(group(again, "one").locator(".wt-body .row .name")).toContainText("one asked");
    await expect(again.page.locator(".rail .wt .dot")).toHaveCount(0);
    expect((await server.state()).projects.map((p) => p.path)).toEqual([root]);
    // Going to one finds its chat as it was left, and still nothing has been sent to any agent.
    await head(again, "three").click();
    await expect(again.page.locator(".titlebar .project")).toHaveText("demo · three");
    await expect(again.chat(made[2]!.chat!)).toContainText("three said");
    expect(server.fake().filter((r) => r.event === "user").length).toBe(before);
  });
});

test.describe("finishing a worktree", () => {
  test("merge shows what goes in, commits what is not committed yet, and can tidy up afterwards", async ({ launch }) => {
    const root = repo();
    const { app, server } = await launch({ project: root });
    const page = app.page;
    const made = await create(server, "feature");
    commit(made.path, "feature.txt", "f\n", "Add the feature file");
    write(made.path, "loose.txt", "not committed yet\n");
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(head(app, "feature").locator(".wt-count")).toHaveText("1");

    await choose(app, "feature", "Merge into main…");
    const dialog = page.getByRole("dialog", { name: "Merge feature" });
    await expect(dialog).toContainText("1 commit · 1 file");
    await expect(dialog.getByRole("list", { name: "What will be merged" })).toContainText("Add the feature file");
    await expect(dialog.getByRole("list", { name: "What will be merged" })).toContainText("feature.txt");
    await expect(dialog.getByRole("combobox", { name: "Merge into" })).toHaveValue("main");
    // What is not committed is offered, with a message that can be changed.
    await expect(dialog).toContainText("Commit 1 uncommitted file first, so it is part of the merge");
    await dialog.getByRole("textbox", { name: "Commit message" }).fill("Add the loose file");
    await dialog.getByLabel("Remove the worktree and its branch afterwards").check();
    await dialog.getByRole("button", { name: "Commit and merge" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(toast(app)).toContainText("Merged 2 commits from feature into main and removed the worktree");

    // The project has the work, the worktree and its branch are gone, and the sidebar is one folder again.
    await expect(title(app)).toHaveText("demo");
    await expect(page.locator(".rail .wt")).toHaveCount(0);
    expect(fs.readFileSync(path.join(root, "feature.txt"), "utf8")).toBe("f\n");
    expect(fs.readFileSync(path.join(root, "loose.txt"), "utf8")).toBe("not committed yet\n");
    expect(git(root, "log", "--format=%s", "-2").trim().split("\n")).toEqual(["Add the loose file", "Add the feature file"]);
    expect(git(root, "branch", "--list", "feature").trim()).toBe("");
    expect(fs.existsSync(made.path)).toBe(false);
    expect((await server.state()).project?.path).toBe(root);
  });

  test("conflicts are named before anything changes, and the worktree's agent can be asked to resolve them", async ({ launch }) => {
    const root = repo();
    const { app, server } = await launch({ project: root });
    const page = app.page;
    const made = await create(server, "clash", { message: script([{ say: "ready" }], "start here") });
    await app.idle(made.chat!);
    commit(made.path, "README.md", "# Demo\n\nThe branch's words.\n", "Branch words");
    commit(root, "README.md", "# Demo\n\nThe project's words.\n", "Project words");
    const mainHead = git(root, "rev-parse", "HEAD");
    await head(app, "main").click();
    await expect(title(app)).toHaveText("demo");

    await choose(app, "clash", "Merge into main…");
    const dialog = page.getByRole("dialog", { name: "Merge clash" });
    await expect(dialog.getByRole("alert").first()).toContainText("Git cannot combine this file by itself");
    await expect(dialog.getByRole("alert").first()).toContainText("README.md");
    await expect(dialog.getByRole("alert").first()).toContainText("Nothing has been changed");
    await expect(dialog.getByRole("button", { name: "Merge", exact: true })).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "Ask the agent to resolve" })).toBeFocused();
    expect(git(root, "rev-parse", "HEAD")).toBe(mainHead);
    expect(git(root, "status", "--porcelain").trim()).toBe("");

    await dialog.getByRole("button", { name: "Ask the agent to resolve" }).click();
    await expect(dialog).toHaveCount(0);
    // The conflict is in the worktree, its chat was asked, and the project's folder was never touched.
    await expect(title(app)).toHaveText("demo · clash");
    await expect(app.chat(made.chat!)).toContainText("git stopped on conflicts in");
    await expect(app.chat(made.chat!)).toContainText("README.md");
    await expect(toast(app).last()).toContainText("The agent is resolving 1 conflict in clash");
    expect(fs.readFileSync(path.join(made.path, "README.md"), "utf8")).toContain("<<<<<<<");
    expect(git(root, "rev-parse", "HEAD")).toBe(mainHead);
    expect(server.fakeFor("git stopped on conflicts")?.cwd).toBe(made.path);

    // Once they are fixed and committed there, the same merge goes through.
    await app.idle(made.chat!, 2);
    write(made.path, "README.md", "# Demo\n\nBoth.\n");
    git(made.path, "add", "-A");
    git(made.path, "commit", "-q", "--no-edit");
    await app.run("Worktree: Merge this branch…");
    await expect(dialog).toContainText("2 commits");
    await dialog.getByRole("button", { name: "Merge", exact: true }).click();
    await expect(toast(app).last()).toContainText("into main");
    expect(fs.readFileSync(path.join(root, "README.md"), "utf8")).toBe("# Demo\n\nBoth.\n");
  });

  test("create pull request pushes the branch; removing says what would be lost and waits for a yes", async ({ launch }) => {
    const root = repo();
    const bare = tmp("codecork-ui-remote-");
    git(bare, "init", "-q", "--bare", "-b", "main");
    git(root, "remote", "add", "origin", bare);
    git(root, "push", "-q", "-u", "origin", "main");
    const { app, server } = await launch({ project: root });
    const page = app.page;
    const made = await create(server, "to-push");
    commit(made.path, "pushed.txt", "p\n", "Something to push");

    // Not GitHub: the branch is pushed and the window says where to go from there.
    await choose(app, "to-push", "Create pull request");
    await expect(toast(app).last()).toContainText("to-push is pushed to origin. Open a pull request into main where the repository is hosted.");
    expect(git(bare, "rev-parse", "refs/heads/to-push")).toBe(git(made.path, "rev-parse", "HEAD"));

    // Keeping the branch with nothing uncommitted loses nothing, so it only asks once, plainly.
    await choose(app, "to-push", "Keep branch, remove worktree…");
    const keep = page.getByRole("alertdialog", { name: "Remove the worktree of to-push?" });
    await expect(keep).toContainText("The branch to-push and its commits stay");
    await expect(keep.getByRole("alert")).toHaveCount(1);
    await expect(keep.locator(".wt-note-box")).toHaveCount(0);
    await keep.getByRole("button", { name: "Remove", exact: true }).click();
    await expect(toast(app).last()).toContainText("Worktree removed. The branch to-push is kept.");
    await expect(page.locator(".rail .wt")).toHaveCount(0);
    await expect(title(app)).toHaveText("demo");
    expect(fs.existsSync(made.path)).toBe(false);
    expect(git(root, "branch", "--list", "to-push").trim()).toBe("to-push");

    // Discarding one with work that exists nowhere else: the losses are listed and Cancel has the keyboard.
    const risky = await create(server, "risky");
    commit(risky.path, "only-here.txt", "x\n", "Only here");
    write(risky.path, "wip.txt", "wip\n");
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await choose(app, "risky", "Discard…");
    const discard = page.getByRole("alertdialog", { name: "Discard risky?" });
    await expect(discard.locator(".wt-note-box")).toContainText("This will be lost for good:");
    await expect(discard.locator(".wt-note-box")).toContainText("1 uncommitted file: wip.txt");
    await expect(discard.locator(".wt-note-box")).toContainText("1 commit that is on risky only");
    await expect(discard.getByRole("button", { name: "Cancel" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(discard).toHaveCount(0);
    expect(fs.existsSync(path.join(risky.path, "wip.txt"))).toBe(true);

    await choose(app, "risky", "Discard…");
    await discard.getByRole("button", { name: "Discard anyway" }).click();
    await expect(toast(app).last()).toContainText("Discarded risky");
    await expect(page.locator(".rail .wt")).toHaveCount(0);
    expect(fs.existsSync(risky.path)).toBe(false);
    expect(git(root, "branch", "--list", "risky").trim()).toBe("");
  });
});

test.describe("worktrees made or lost outside the app", () => {
  test("one made in a terminal is listed and asks before it is opened; one whose folder is gone can be put back or dropped", async ({ launch }) => {
    // No dev script here: a preview that is installing into a folder keeps refilling it while the test deletes it.
    // What a dev server does when its folder goes is the unit test's to check.
    const root = repo("demo", { ...DEMO_FILES, "package.json": `{\n  "name": "demo",\n  "private": true\n}\n` });
    const { app, server } = await launch({ project: root });
    const page = app.page;
    const outside = path.join(tmp("codecork-ui-outside-"), "by-hand");
    git(root, "worktree", "add", "-q", "-b", "by-hand", outside);
    const made = await create(server, "will-vanish", { message: script([{ say: "kept" }], "remember me") });
    await app.idle(made.chat!);
    commit(made.path, "kept.txt", "k\n", "Keep this");
    await head(app, "main").click();
    await expect(title(app)).toHaveText("demo");

    // Coming back to the window is when it looks again.
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(head(app, "by-hand")).toBeVisible();
    await head(app, "by-hand").click();
    const question = page.getByRole("alertdialog", { name: "Open this folder?" });
    await expect(question).toContainText("by-hand");
    await question.getByRole("button", { name: "Open", exact: true }).click();
    await expect(title(app)).toHaveText("demo · by-hand");
    await expect(head(app, "by-hand")).toHaveAttribute("aria-current", "true");
    expect((await server.state()).projects.map((p) => p.path)).toEqual([root]);

    // The folder of the one in front disappears: back to the project, with a word about why.
    await head(app, "will-vanish").click();
    await expect(title(app)).toHaveText("demo · will-vanish");
    fs.rmSync(made.path, { recursive: true, force: true });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(title(app)).toHaveText("demo");
    await expect(toast(app).last()).toContainText("The folder of will-vanish is gone");
    await expect(group(app, "will-vanish")).toHaveClass(/missing/);
    await expect(head(app, "will-vanish")).toHaveAttribute("aria-label", /folder missing/);

    // From the keyboard: the row's menu, and the folder put back from the branch.
    await head(app, "will-vanish").focus();
    await page.keyboard.press("Shift+F10");
    await page.getByRole("menuitem", { name: /Put the folder back/ }).click();
    await expect(toast(app).last()).toContainText("will-vanish is back, as of its last commit");
    await expect(group(app, "will-vanish")).not.toHaveClass(/missing/);
    expect(fs.readFileSync(path.join(made.path, "kept.txt"), "utf8")).toBe("k\n");
    await expect(group(app, "will-vanish").locator(".wt-body .row .name")).toContainText("remember me");

    // Gone again, and this time dropped from the list: the branch stays.
    fs.rmSync(made.path, { recursive: true, force: true });
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(group(app, "will-vanish")).toHaveClass(/missing/);
    await head(app, "will-vanish").click();
    await page.getByRole("menuitem", { name: /Remove from the list/ }).click();
    await expect(group(app, "will-vanish")).toHaveCount(0);
    expect(git(root, "branch", "--list", "will-vanish").trim()).toBe("will-vanish");
    expect(git(root, "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(2);
  });
});

test.describe("how it looks and reads", () => {
  test("the groups and dialogs fit a narrow window and the light theme, and every control has a name", async ({ launch }) => {
    const root = repo();
    const { app, server } = await launch({ project: root, viewport: { width: 900, height: 620 } });
    const page = app.page;
    await server.rpc("app", "settings", { theme: "light" });
    await create(server, "feature/with-a-very-long-branch-name-that-goes-on-and-on-and-on");
    await create(server, "short");
    await expect(page.locator(".rail .wt")).toHaveCount(3);

    // Nothing in the sidebar is wider than the sidebar.
    const overflow = await page.evaluate(() => {
      const rail = document.querySelector(".rail")!.getBoundingClientRect();
      return [...document.querySelectorAll(".rail .wt, .rail .wt-row")].filter((el) => el.getBoundingClientRect().right > rail.right + 0.5).length;
    });
    expect(overflow).toBe(0);
    // Every row and button in the groups says what it is.
    const unnamed = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>(".rail .wt button")].filter((b) => !(b.getAttribute("aria-label") || b.textContent || "").trim()).length);
    expect(unnamed).toBe(0);

    await app.press("mod+alt+n");
    const dialog = page.getByRole("dialog", { name: "New chat in a worktree" });
    await expect(dialog).toBeVisible();
    const box = (await dialog.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(900);
    expect(box.y + box.height).toBeLessThanOrEqual(620);
    // Tab stays inside the dialog.
    for (let i = 0; i < 8; i++) {
      await page.keyboard.press("Tab");
      expect(await page.evaluate(() => !!document.activeElement?.closest(".wt-dialog"))).toBe(true);
    }
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  });
});
