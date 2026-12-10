/**
 * A chat as a whole Claude Code session: the "/" list in the message box, clearing and summarising the context,
 * helpers (subagents) and skills in the thread, the memory view, and the list of what the session offers.
 * The fake CLI plays a session with two project commands, a skill, a plugin, three helpers and four MCP servers.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { expect, script, test, type AppPage } from "./harness";

const slash = (app: AppPage) => app.page.locator(".popover.slash-pop .menu.slash");
const row = (app: AppPage, name: string) => slash(app).locator(`.item[data-name="${name}"]`);
const names = (app: AppPage) => slash(app).locator(".item").evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.name ?? ""));
const messagesTo = (app: AppPage, needle: string) => app.server.fake().filter((r) => r.event === "user" && r.text?.includes(needle));
/** How many messages the worker's CLI processes have been sent so far (the log is shared by the tests of a worker). */
const sentCount = (app: AppPage) => app.server.fake().filter((r) => r.event === "user").length;

test.describe("slash commands", () => {
  test("typing / lists CodeCork's commands, the project's own and the session's, without the terminal-only ones", async ({ app }) => {
    const chat = await app.chatId();
    const box = app.composer(chat);
    await box.pressSequentially("/");
    await expect(slash(app)).toBeVisible();
    await expect(row(app, "greet")).toBeVisible();
    const all = await names(app);
    // CodeCork's own come first, then what the project wrote, then the rest.
    expect(all.slice(0, 8)).toEqual(["clear", "compact", "model", "memory", "mcp", "config", "rename", "export"]);
    expect(all).toEqual(expect.arrayContaining(["greet", "shout", "context", "review", "tools:deploy"]));
    expect(all.indexOf("greet")).toBeLessThan(all.indexOf("review"));
    // Listed once, and nothing that needs a terminal.
    expect(all.filter((n) => n === "clear")).toHaveLength(1);
    expect(all).not.toContain("doctor");
    await expect(row(app, "greet").locator(".label")).toHaveText("/greet <name>");
    await expect(row(app, "greet").locator(".detail")).toHaveText("Greets someone by name");
    await expect(row(app, "greet").locator(".tag")).toHaveText("project");
    // The list is a listbox the message box points into.
    await expect(slash(app)).toHaveAttribute("role", "listbox");
    await expect(box).toHaveAttribute("aria-activedescendant", "slash-0");
    await expect(slash(app).locator('.item[aria-selected="true"]')).toHaveCount(1);
    await expect(box).toBeFocused();

    // Typing narrows it; what starts with the letters comes first.
    await box.pressSequentially("co");
    expect((await names(app)).slice(0, 3)).toEqual(["config", "compact", "context"]);
    await box.press("ArrowDown");
    await expect(row(app, "compact")).toHaveClass(/\bon\b/);
    await box.press("ArrowUp");
    await box.press("ArrowUp");
    await expect(slash(app).locator(".item").last()).toHaveClass(/\bon\b/);

    // Escape puts it away and leaves the text; it stays away until the text changes.
    await box.press("Escape");
    await expect(slash(app)).toHaveCount(0);
    await expect(box).toHaveValue("/co");
    await box.pressSequentially("n");
    await expect(slash(app)).toBeVisible();
    expect(await names(app)).toEqual(["config", "context"]);
    // Past the name it is an ordinary message being typed.
    await box.pressSequentially("text");
    await expect(row(app, "context")).toBeVisible();
    await box.pressSequentially(" ");
    await expect(slash(app)).toHaveCount(0);
    await box.fill("");
    await expect(slash(app)).toHaveCount(0);
    // A slash later in a message is only a slash.
    await box.pressSequentially("look in src/");
    await expect(slash(app)).toHaveCount(0);
  });

  test("the project's commands and skills are sent to Claude Code as typed", async ({ app }) => {
    const chat = await app.chatId();
    const pane = app.chat(chat);
    const box = app.composer(chat);
    // Tab finishes the name and waits for what follows it.
    await box.pressSequentially("/gr");
    await expect(row(app, "greet")).toHaveClass(/\bon\b/);
    await box.press("Tab");
    await expect(box).toHaveValue("/greet ");
    await expect(slash(app)).toHaveCount(0);
    await box.pressSequentially("Ada");
    await box.press("Enter");
    await app.idle(chat);
    await expect(pane.locator(".user").last()).toHaveText("/greet Ada");
    await expect(pane.locator(".agent").last()).toContainText("GREETING-FOR Ada");
    // Exactly what was typed went to the CLI: no note around it, so the CLI sees its command.
    expect(messagesTo(app, "/greet").pop()?.text).toBe("/greet Ada");

    // Enter on a command that needs nothing more sends it at once.
    await box.pressSequentially("/sho");
    await expect(row(app, "shout")).toHaveClass(/\bon\b/);
    await expect(row(app, "shout").locator(".tag")).toHaveText("skill · project");
    await box.press("Enter");
    await app.idle(chat, 2);
    await expect(pane.locator(".user").last()).toHaveText("/shout");
    await expect(pane.locator(".agent").last()).toContainText("SHOUT-SKILL-USED");
    await expect(box).toHaveValue("");

    // A click does what Enter does; a command that needs a name is filled in for the name to be typed.
    await box.pressSequentially("/");
    await row(app, "greet").click();
    await expect(box).toHaveValue("/greet ");
    await expect(box).toBeFocused();
    await box.fill("");
    await box.pressSequentially("/con");
    await row(app, "context").click();
    await app.idle(chat, 3);
    await expect(pane.locator(".agent").last()).toContainText("Context: 12k of 200k tokens used.");
  });

  test("/model, /memory, /mcp, /config and /rename do the CodeCork thing instead of going to the CLI", async ({ app }) => {
    const chat = await app.chatId();
    const box = app.composer(chat);
    const sentBefore = sentCount(app);
    await box.pressSequentially("/mod");
    await expect(row(app, "model")).toHaveClass(/\bon\b/);
    await box.press("Enter");
    await expect(app.page.locator(".model-menu")).toBeVisible();
    await expect(box).toHaveValue("");
    await app.page.keyboard.press("Escape");
    await expect(app.page.locator(".model-menu")).toHaveCount(0);

    await box.pressSequentially("/memory");
    await box.press("Enter");
    await expect(app.tab("memory")).toHaveClass(/active/);
    await expect(app.pane("memory").locator(".memory-file")).toHaveCount(3);

    // Typed in full and sent without the list: still caught.
    await app.composer(chat).click();
    await box.fill("/mcp");
    await box.press("Escape");
    await box.press("Enter");
    await expect(app.tab("session")).toHaveClass(/active/);
    await expect(app.pane("session").locator(".caps-row.server")).not.toHaveCount(0);

    await app.composer(chat).click();
    await box.fill("/rename Checkout work");
    await box.press("Enter");
    await expect(app.tab(`chat:${chat}`).locator(".tab-title")).toHaveText("Checkout work");

    await box.pressSequentially("/config");
    await box.press("Enter");
    await expect(app.page.locator(".settings")).toBeVisible();
    await app.page.keyboard.press("Escape");

    // None of these reached the CLI, and none is in the thread.
    expect(sentCount(app)).toBe(sentBefore);
    await expect(app.chat(chat).locator(".user")).toHaveCount(0);
    await app.layout();
  });
});

test.describe("clearing and summarising", () => {
  test("/clear starts a fresh session in the same chat, with a line where it happened", async ({ app, server }) => {
    const chat = await app.chatId();
    const pane = app.chat(chat);
    const box = app.composer(chat);
    const ring = pane.locator(".composer .ring");
    await app.send(script([{ usage: { input_tokens: 48_000, cache_creation_input_tokens: 20_000, cache_read_input_tokens: 70_000, output_tokens: 2_000 } }, { window: 200_000 }, { say: "before-the-clear {session}" }], "first-probe"));
    await app.idle(chat);
    await expect(ring).toHaveAttribute("aria-label", /70%/);
    const before = (await pane.locator(".agent").last().innerText()).match(/before-the-clear (\S+)/)![1]!;

    await box.pressSequentially("/cl");
    await expect(row(app, "clear")).toHaveClass(/\bon\b/);
    await box.press("Enter");
    const mark = pane.locator(".mark.cleared");
    await expect(mark).toHaveCount(1);
    await expect(mark).toHaveText("Context cleared");
    await expect(mark).toHaveAttribute("role", "separator");
    // The messages are still there to read; the ring is back to empty.
    await expect(pane.locator(".agent").first()).toContainText("before-the-clear");
    await expect(ring).toHaveAttribute("aria-label", /\(0%\)/);
    // Clearing twice draws one line.
    await box.fill("/clear");
    await box.press("Escape");
    await box.press("Enter");
    await app.page.waitForTimeout(300);
    await expect(mark).toHaveCount(1);

    // The next message goes to a new process that remembers nothing.
    await app.send(script([{ say: "after-the-clear {session} resumed={resumed}" }], "second-probe"));
    await app.idle(chat, 3);
    const after = await pane.locator(".agent").last().innerText();
    expect(after).toContain("resumed=false");
    expect(after.match(/after-the-clear (\S+)/)![1]).not.toBe(before);
    const sent = messagesTo(app, "second-probe").pop()!;
    expect(sent.text).not.toContain("before-the-clear");
    expect(sent.pid).not.toBe(messagesTo(app, "first-probe").pop()!.pid);
    expect(server.fakeFor("second-probe")?.args).not.toContain("--resume");

    // The line is part of the chat: it is there after a reload.
    await app.reload();
    await expect(app.chat(chat).locator(".mark.cleared")).toHaveCount(1);
    await expect(app.chat(chat).locator(".user")).toHaveCount(2);
    expect(app.unexpected()).toEqual([]);
  });

  test("/compact shows the summary being made and what it saved; a failure says so", async ({ app }) => {
    const chat = await app.chatId();
    const pane = app.chat(chat);
    const box = app.composer(chat);
    await app.send("FAKE:chat-plain hello");
    await app.idle(chat);

    await box.pressSequentially("/comp");
    await expect(row(app, "compact")).toHaveClass(/\bon\b/);
    await box.press("Enter");
    const done = pane.locator(".mark.compacted");
    await expect(done).toHaveCount(1);
    await expect(done.locator(".mark-text > span").first()).toHaveText("Conversation summarised");
    await expect(done.locator(".mark-detail")).toHaveText(/40k.*9k/);
    await expect(pane.locator(".mark.compacting")).toHaveCount(0);
    await app.idle(chat, 2);
    // The same session goes on, smaller.
    expect(messagesTo(app, "/compact").pop()?.pid).toBe(messagesTo(app, "hello").pop()?.pid);
    await expect(pane.locator(".composer .ring")).toHaveAttribute("aria-label", /9k of/);

    await app.send("/compact fail");
    await expect(pane.locator(".mark.failed")).toHaveCount(1);
    await expect(pane.locator(".mark.failed")).toContainText("Could not summarise the conversation");
    await app.idle(chat, 3);

    // The CLI also summarises by itself when the window fills up, in the middle of a turn.
    await app.send(script([{ say: "Working on it." }, { compact: { trigger: "auto", pre: 190000, post: 30000 } }, { say: "Carrying on." }], "auto-probe"));
    await app.idle(chat, 4);
    const auto = pane.locator(".agent").last().locator(".mark.compacted");
    await expect(auto.locator(".mark-text > span").first()).toHaveText("Summarised to make room");
    await expect(pane.locator(".agent").last()).toContainText("Carrying on.");
  });

  test("the summary line is shown while it is being made", async ({ app }) => {
    const chat = await app.chatId();
    const pane = app.chat(chat);
    await app.send(script([{ msg: { type: "system", subtype: "status", status: "compacting" } }, { sleep: 1500 }, { msg: { type: "system", subtype: "status", status: null, compact_result: "success" } }, { msg: { type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: 50000, post_tokens: 8000 } } }]));
    await expect(pane.locator(".mark.compacting")).toHaveText("Summarising the conversation…");
    await expect(pane.locator(".mark.compacted")).toHaveCount(1, { timeout: 10_000 });
    await expect(pane.locator(".mark.compacting")).toHaveCount(0);
    await app.idle(chat);
  });
});

test.describe("helpers and skills", () => {
  test("helpers run side by side, each in its own card with its steps, and say how they ended", async ({ app }) => {
    const chat = await app.chatId();
    const pane = app.chat(chat);
    await app.send(
      script([
        { say: "I will split this up." },
        {
          together: [
            { agent: { type: "Explore", description: "Find the title", steps: [{ use: { id: "h1", name: "Read", input: { file_path: "app/page.tsx" } } }, { result: { id: "h1", content: "ok" } }, { say: "The title is in app/page.tsx." }, { sleep: 900 }], report: "Found it." } },
            { agent: { type: "counter", description: "Count the files", steps: [{ sleep: 900 }, { use: { id: "h2", name: "Glob", input: { pattern: "**/*.tsx" } } }, { result: { id: "h2", content: "4 files" } }], fails: true, report: "Ran out of time." } },
          ],
        },
        { say: "Both are back." },
      ]),
    );
    // While they work: two cards next to each other, open, each with a spinner.
    const cards = pane.locator(".helpers > .helper");
    await expect(cards).toHaveCount(2);
    await expect(pane.locator(".helper.running")).toHaveCount(2);
    await expect(cards.nth(0).locator(".helper-name")).toHaveText("Explore");
    await expect(cards.nth(0).locator(".helper-label")).toHaveText("Find the title");
    await expect(cards.nth(1).locator(".helper-name")).toHaveText("counter");
    await expect(cards.nth(0).locator("details")).toHaveAttribute("open", "");
    await expect(cards.nth(0).locator(".helper-body")).toContainText("The title is in app/page.tsx.");
    const [a, b] = await Promise.all([cards.nth(0).boundingBox(), cards.nth(1).boundingBox()]);
    expect(Math.abs(a!.y - b!.y)).toBeLessThan(2);
    expect(b!.x).toBeGreaterThan(a!.x + a!.width - 1);

    await app.idle(chat);
    await expect(cards.nth(0)).toHaveClass(/\bdone\b/);
    await expect(cards.nth(1)).toHaveClass(/\bfailed\b/);
    await expect(cards.nth(1).locator(".helper-state")).toHaveText("Failed");
    await expect(cards.nth(0).locator(".helper-meta")).toContainText("2 steps");
    // Finished cards fold away; a click opens one again, with its steps inside.
    await expect(cards.nth(0).locator("details")).not.toHaveAttribute("open", "");
    await cards.nth(0).locator("summary").click();
    await expect(cards.nth(0).locator(".helper-body .tool")).toHaveCount(1);
    await expect(cards.nth(0).locator(".helper-body")).toContainText("page.tsx");
    // The fold is a real disclosure: the keyboard works it too.
    await cards.nth(1).locator("summary").focus();
    await app.page.keyboard.press("Enter");
    await expect(cards.nth(1).locator("details")).toHaveAttribute("open", "");
    await expect(cards.nth(1).locator(".helper-body")).toContainText("Ran out of time.");
    await expect(pane.locator(".agent").last()).toContainText("Both are back.");
    // What a helper said is not mixed into the main reply.
    await expect(pane.locator(".agent").last().locator(":scope > .md")).not.toContainText(["The title is in app/page.tsx."]);

    // After a reload the cards are still there, folded, in the state they ended in.
    await app.reload();
    const again = app.chat(chat).locator(".helpers > .helper");
    await expect(again).toHaveCount(2);
    await expect(again.nth(0)).toHaveClass(/\bdone\b/);
    await expect(again.nth(1)).toHaveClass(/\bfailed\b/);
  });

  test("a helper sent to the background keeps working after the reply, and its card follows it", async ({ app }) => {
    const chat = await app.chatId();
    const pane = app.chat(chat);
    await app.send(script([{ agent: { type: "counter", description: "Count everything", background: true, late: true, report: "12 files in all." } }, { say: "It is counting; ask me anything meanwhile." }]));
    await app.idle(chat);
    // The reply is finished and the message box is free, but the helper is still at it.
    const card = pane.locator(".helper");
    await expect(card).toHaveClass(/\brunning\b/);
    await expect(pane.locator(".composer .send")).not.toHaveClass(/stop/);
    // The next turn brings the news; it lands on the card in the earlier turn.
    await app.send(script([{ say: "Here is something else." }]));
    await app.idle(chat, 2);
    await expect(card).toHaveCount(1);
    await expect(card).toHaveClass(/\bdone\b/);
    await card.locator("summary").click();
    await expect(card.locator(".helper-report")).toHaveText("12 files in all.");
    await expect(pane.locator(".agent").first().locator(".helper")).toHaveCount(1);
  });

  test("a helper's question reaches the person, and says who is asking", async ({ app }) => {
    const chat = await app.chatId();
    const pane = app.chat(chat);
    await app.send(script([{ agent: { type: "counter", description: "Count the files", steps: [{ bash: "ls | wc -l", output: "8" }], report: "8 files." } }, { say: "log {log}" }]));
    const ask = pane.locator(".ask.pending");
    await expect(ask).toHaveCount(1);
    await expect(ask.locator(".ask-from")).toHaveText("counter asks: ");
    await expect(ask).toContainText("ls | wc -l");
    await expect(pane.locator(".helper.running")).toHaveCount(1);
    await ask.locator("button", { hasText: /^Allow$/ }).click();
    await app.idle(chat);
    await expect(pane.locator(".helper.done")).toHaveCount(1);
    await expect(pane.locator(".agent").last()).toContainText("counter> Bash:allow");
  });

  test("a tool from one of the person's MCP servers is asked about, and can be allowed for good", async ({ app, server }) => {
    const chat = await app.chatId();
    const pane = app.chat(chat);
    const step = { ask: { tool_name: "mcp__notes__add", input: { text: "remember the milk" } } };
    await app.send(script([step, { say: "log {log}" }]));
    const ask = pane.locator(".ask.pending");
    await expect(ask).toHaveCount(1);
    await expect(ask).toContainText("notes");
    await ask.locator("button", { hasText: "Always allow this tool" }).click();
    await app.idle(chat);
    await expect(pane.locator(".agent").last()).toContainText("mcp__notes__add:allow");
    expect((await server.state()).rules).toContain("tool:mcp__notes__add");
    // The second time nobody is asked.
    await app.send(script([step, { say: "again {log}" }]));
    await app.idle(chat, 2);
    await expect(pane.locator(".ask")).toHaveCount(1);
    await expect(pane.locator(".agent").last()).toContainText("mcp__notes__add:allow");
  });

  test("a skill shows as one tidy row", async ({ app }) => {
    const chat = await app.chatId();
    const pane = app.chat(chat);
    await app.send(script([{ skill: "shout", args: "hello" }, { say: "HELLO" }]));
    await app.idle(chat);
    const rowEl = pane.locator(".agent").last().locator(".tool").first();
    await expect(rowEl).toContainText("Used skill");
    await expect(rowEl).toContainText("shout");
    // Not the raw call, and not the text the CLI feeds the skill in with.
    await expect(pane.locator(".agent").last()).not.toContainText("Base directory for this skill");
    await expect(pane.locator(".agent").last()).not.toContainText('"skill"');
  });

  test("the CLI's own Edit and Write show as changes that can be looked at and undone", async ({ app, server }) => {
    const chat = await app.chatId();
    const pane = app.chat(chat);
    await pane.locator(".composer .chip.perm").click();
    await app.page.locator(".menu .item", { hasText: "Full access" }).click();
    await app.send(script([{ edit: { path: "app/page.tsx", old: "One", new: "Uno" } }, { write: { path: "notes/new.txt", text: "made by Write\n" } }, { say: "Changed two files." }]));
    await app.idle(chat);
    expect(fs.readFileSync(path.join(server.project, "app/page.tsx"), "utf8")).toContain("<p>Uno</p>");
    const turn = pane.locator(".agent").last();
    await expect(turn.locator(".tool.link .verb")).toHaveText(["Edited", "Created"]);
    await expect(turn).toContainText("page.tsx");
    await expect(turn).toContainText("new.txt");
    // Undo puts both back.
    await turn.locator("button", { hasText: /^Undo$/ }).click();
    await expect.poll(() => fs.readFileSync(path.join(server.project, "app/page.tsx"), "utf8")).toContain("<p>One</p>");
    await expect.poll(() => fs.existsSync(path.join(server.project, "notes/new.txt"))).toBe(false);
  });
});

test.describe("memory", () => {
  test("a message that starts with # can be added to the project's memory instead of being sent", async ({ app, server }) => {
    const chat = await app.chatId();
    const box = app.composer(chat);
    const file = path.join(server.project, "CLAUDE.md");
    expect(fs.existsSync(file)).toBe(false);
    const sentBefore = sentCount(app);
    await box.pressSequentially("# Always use pnpm, never npm");
    const offer = app.page.locator(".popover.slash-pop .item");
    await expect(offer).toHaveCount(1);
    await expect(offer.locator(".label")).toHaveText("Add to project memory");
    await box.press("Enter");
    await expect(box).toHaveValue("");
    await expect.poll(() => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "")).toBe("- Always use pnpm, never npm\n");
    await expect(app.page.locator(".toast")).toContainText("Added to CLAUDE.md");
    expect(sentCount(app)).toBe(sentBefore);

    // A second note goes under the first.
    await box.pressSequentially("#Tests live in test/");
    await offer.click();
    await expect.poll(() => fs.readFileSync(file, "utf8")).toBe("- Always use pnpm, never npm\n- Tests live in test/\n");

    // Escape declines the offer: Enter then sends the line as an ordinary message.
    await box.pressSequentially("# FAKE:chat-plain just a heading");
    await expect(offer).toHaveCount(1);
    await box.press("Escape");
    await expect(offer).toHaveCount(0);
    await box.press("Enter");
    await app.idle(chat);
    await expect(app.chat(chat).locator(".user")).toHaveText("# FAKE:chat-plain just a heading");
    expect(fs.readFileSync(file, "utf8")).toBe("- Always use pnpm, never npm\n- Tests live in test/\n");
    // Markdown headings and longer texts are never offered.
    await box.pressSequentially("## A heading");
    await expect(offer).toHaveCount(0);
  });

  test("the memory view lists the files, saves as you type and keeps each file's text apart", async ({ app, server }) => {
    fs.writeFileSync(path.join(server.project, "CLAUDE.md"), "# Demo\n\nUse tabs.\n");
    // The home folder is the worker's own and outlives a test.
    fs.rmSync(path.join(server.home, ".claude", "CLAUDE.md"), { force: true });
    await app.run("Open memory");
    const view = app.pane("memory");
    await expect(app.tab("memory")).toHaveClass(/active/);
    const files = view.locator(".memory-file");
    await expect(files).toHaveCount(3);
    await expect(files.locator(".label")).toHaveText(["Project", "Project, only you", "All your projects"]);
    await expect(files.nth(0)).toHaveAttribute("aria-selected", "true");
    await expect(files.nth(1).locator(".detail")).toHaveText("Not created yet");
    const text = view.locator(".memory-text");
    await expect(text).toHaveValue("# Demo\n\nUse tabs.\n");
    await expect(view.locator(".memory-title")).toHaveText("Project memory");
    await expect(view.locator(".memory-where")).toHaveText("CLAUDE.md");
    await expect(view.locator(".memory-status")).toHaveText("Saved");

    // Typing saves by itself, a moment later.
    await text.click();
    await app.page.keyboard.press("Control+End");
    await text.pressSequentially("Run the tests before saying done.\n");
    await expect(view.locator(".memory-status")).toHaveText("Saved");
    expect(fs.readFileSync(path.join(server.project, "CLAUDE.md"), "utf8")).toBe("# Demo\n\nUse tabs.\nRun the tests before saying done.\n");

    // The file that is only yours: created on the first words.
    await files.nth(1).click();
    await expect(view.locator(".memory-title")).toHaveText("Project, only you memory");
    await expect(text).toHaveValue("");
    await expect(view.locator(".memory-status")).toHaveText("Not created yet");
    await text.pressSequentially("My port is 4010.");
    await expect(view.locator(".memory-status")).toHaveText("Saved");
    expect(fs.readFileSync(path.join(server.project, "CLAUDE.local.md"), "utf8")).toBe("My port is 4010.");

    // What was chosen and written is there after a reload.
    await app.reload();
    await expect(files.nth(1)).toHaveAttribute("aria-selected", "true");
    await expect(text).toHaveValue("My port is 4010.");

    // The one for every project lives in the home folder's .claude (the test's own home, not the real one).
    await files.nth(2).click();
    await expect(view.locator(".memory-status")).toHaveText("Not created yet");
    await expect(text).toHaveValue("");
    await text.pressSequentially("Short answers.");
    await app.press("mod+s");
    await expect(view.locator(".memory-status")).toHaveText("Saved");
    expect(fs.readFileSync(path.join(server.home, ".claude", "CLAUDE.md"), "utf8")).toBe("Short answers.");

    // The list is a set of tabs: arrows move through it, and each file kept its own text.
    await files.nth(2).focus();
    await app.page.keyboard.press("ArrowUp");
    await expect(files.nth(1)).toHaveAttribute("aria-selected", "true");
    await expect(text).toHaveValue("My port is 4010.");
    await app.page.keyboard.press("Home");
    await expect(text).toHaveValue("# Demo\n\nUse tabs.\nRun the tests before saying done.\n");
    await expect(files.nth(0)).toBeFocused();
    await app.layout();
  });

  test("a file that changed on disk under unsaved typing is not overwritten without asking", async ({ app, server }) => {
    const file = path.join(server.project, "CLAUDE.md");
    fs.writeFileSync(file, "first\n");
    await app.run("Open memory");
    const view = app.pane("memory");
    const text = view.locator(".memory-text");
    await expect(text).toHaveValue("first\n");
    await text.click();
    await app.page.keyboard.press("Control+End");
    await text.pressSequentially("mine");
    // Something else writes the file before the save goes out.
    fs.writeFileSync(file, "theirs\n");
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
    const bar = view.locator(".memory-conflict");
    await expect(bar).toBeVisible();
    await expect(bar).toContainText("changed on disk");
    expect(fs.readFileSync(file, "utf8")).toBe("theirs\n");
    await bar.locator("button", { hasText: "Keep mine" }).click();
    await expect(bar).toBeHidden();
    await expect(view.locator(".memory-status")).toHaveText("Saved");
    expect(fs.readFileSync(file, "utf8")).toBe("first\nmine");

    // The other answer takes what is on disk.
    await text.pressSequentially(" again");
    fs.writeFileSync(file, "theirs, twice\n");
    fs.utimesSync(file, new Date(), new Date(Date.now() + 10_000));
    await expect(bar).toBeVisible();
    await bar.locator("button", { hasText: "Use the one on disk" }).click();
    await expect(text).toHaveValue("theirs, twice\n");
    await expect(bar).toBeHidden();
    expect(fs.readFileSync(file, "utf8")).toBe("theirs, twice\n");
  });

  test("closing the memory tab right after typing still saves", async ({ app, server }) => {
    await app.run("Open memory");
    const text = app.pane("memory").locator(".memory-text");
    await expect(app.pane("memory").locator(".memory-status")).toHaveText("Not created yet");
    await text.click();
    await text.pressSequentially("typed and closed");
    await app.tab("memory").locator(".tab-x").click();
    await expect(app.tab("memory")).toHaveCount(0);
    await expect.poll(() => (fs.existsSync(path.join(server.project, "CLAUDE.md")) ? fs.readFileSync(path.join(server.project, "CLAUDE.md"), "utf8") : "")).toBe("typed and closed");
  });
});

test.describe("skills and tools", () => {
  test("the view lists servers with their state, plugins, skills, commands and helpers", async ({ app }) => {
    await app.run("Show skills, plugins and MCP servers");
    const view = app.pane("session");
    await expect(app.tab("session")).toHaveClass(/active/);
    const server = (name: string) => view.locator(`.caps-row.server[data-name="${name}"]`);
    await expect(server("notes")).toBeVisible();
    // CodeCork's own server is plumbing, not something the person set up.
    await expect(view.locator(".caps-row.server")).toHaveCount(3);
    await expect(server("notes").locator(".caps-status")).toHaveText("Connected");
    await expect(server("notes").locator(".detail").first()).toContainText("Yours, in every project");
    await expect(server("notes").locator(".detail").first()).toContainText("2 tools");
    await expect(server("plugin:tools:tracker").locator(".label > span").first()).toHaveText("tracker");
    await expect(server("plugin:tools:tracker").locator(".caps-status")).toHaveText("Needs sign-in");
    await expect(server("plugin:tools:tracker")).toContainText("Plugin: tools");
    await expect(server("broken").locator(".caps-status")).toHaveText("Could not connect");
    await expect(server("broken")).toContainText("Connection refused");
    await expect(server("broken")).toContainText("This project");

    const section = (title: string) => view.locator(`section[aria-label="${title}"]`);
    // A plugin is known by name from what it brought, before any chat has run.
    await expect(section("Plugins").locator(".caps-row")).toHaveText(/^tools/);
    await expect(section("Helpers").locator(".caps-row .label > span:first-child")).toHaveText(["general-purpose", "Explore", "counter"]);
    await expect(section("Commands").locator('.caps-row[data-name="greet"]')).toContainText("Greets someone by name");
    await expect(section("Commands").locator('.caps-row[data-name="greet"]')).toContainText("This project");
    // Nothing built in is listed: the list is what the person and their plugins added.
    await expect(view.locator('.caps-row[data-name="doctor"], .caps-row[data-name="review"]')).toHaveCount(0);
    await expect(view.locator(".caps-version")).toContainText("0.0.0-fake");

    // Which commands are skills, and the plugins in full, are known once a chat has had a turn; the open view follows.
    const chat = await app.chatId();
    await app.send("FAKE:chat-plain hi", chat);
    await app.idle(chat);
    await expect(section("Skills").locator(".caps-row")).toHaveCount(2);
    await expect(section("Plugins").locator(".caps-row")).toHaveText(/tools.*1\.2\.0/);
    await expect(section("Skills").locator('.caps-row[data-name="shout"]')).toContainText("Answers in capital letters");
    await expect(section("Commands").locator('.caps-row[data-name="shout"]')).toHaveCount(0);

    // The filter narrows every section, and says when nothing is left.
    const filter = view.locator(".caps-search");
    await filter.fill("track");
    await expect(view.locator(".caps-row")).toHaveCount(1);
    await expect(section("Plugins")).toHaveCount(0);
    await filter.fill("sign-in");
    await expect(view.locator(".caps-row")).toHaveCount(1);
    await filter.fill("zzz");
    await expect(view.locator(".caps-empty")).toContainText("Nothing matches");
    await filter.fill("");
    await expect(view.locator(".caps-row.server")).toHaveCount(3);

    // Checking again asks the CLI, and the view stays whole.
    await view.locator('button[aria-label="Check the servers again"], button[title="Check the servers again"]').first().click();
    await expect(view.locator(".caps-row.server")).toHaveCount(3);
    await view.locator(".caps-link", { hasText: "Open memory" }).click();
    await expect(app.tab("memory")).toHaveClass(/active/);
    await app.layout();
  });

  test("settings lead to memory and to the list, and neither is loaded before it is opened", async ({ app }) => {
    const loaded = (): Promise<string[]> => app.page.evaluate(() => performance.getEntriesByType("resource").map((r) => r.name.split("/").pop() ?? ""));
    expect((await loaded()).filter((n) => /^(memory|capabilities)-/.test(n))).toEqual([]);
    await app.run("Settings");
    const settings = app.page.locator(".settings");
    await expect(settings).toBeVisible();
    await settings.locator('[data-open="memory"]').click();
    await expect(settings).toHaveCount(0);
    await expect(app.tab("memory")).toHaveClass(/active/);
    // The tab is there at once; its code is a request that finishes a moment later.
    await expect.poll(async () => (await loaded()).filter((n) => /^memory-/.test(n)).length).toBe(1);
    expect((await loaded()).filter((n) => /^capabilities-/.test(n))).toEqual([]);
    await app.run("Settings");
    await settings.locator('[data-open="session"]').click();
    await expect(app.tab("session")).toHaveClass(/active/);
    // Both sit as tabs in one place, beside the chat.
    const s = await app.layout();
    const group = s.groups.find((g) => g.tabs.some((t) => t.pane === "memory"))!;
    expect(group.tabs.map((t) => t.pane)).toContain("session");
    expect(group.tabs.some((t) => t.pane.startsWith("chat:"))).toBe(false);
  });

  test("the new parts hold up in the light theme, with reduced motion, and without a mouse", async ({ app }) => {
    await app.page.emulateMedia({ reducedMotion: "reduce" });
    await app.server.rpc("app", "settings", { theme: "light" });
    await app.reload();
    const chat = await app.chatId();
    const pane = app.chat(chat);
    await app.send(script([{ agent: { type: "Explore", description: "Look around", steps: [{ sleep: 400 }], report: "Seen." } }, { say: "ok" }]));
    await expect(pane.locator(".helper.running")).toHaveCount(1);
    // Nothing spins or shimmers for someone who asked for stillness: what shows work going on only glows in place.
    const moving = await pane.locator(".helper.running").evaluate((el) =>
      el
        .getAnimations({ subtree: true })
        .filter((a) => a.playState === "running" && a.effect?.getTiming().iterations === Infinity)
        .map((a) => (a as CSSAnimation).animationName),
    );
    expect(moving.filter((name) => name !== "glow")).toEqual([]);
    await app.idle(chat);
    // Readable in light: the card's name is dark, on a page that is light.
    const colours = await pane.locator(".helper .helper-name").evaluate((el) => {
      // "rgb(20, 20, 20)" counts to 255; "color(srgb 0.1 0.1 0.1)" counts to 1.
      const lum = (c: string): number => {
        const [r, g, b] = (c.replace(/^color\(srgb/, "").match(/[\d.]+/g) ?? []).map(Number) as [number, number, number];
        return (0.2126 * r + 0.7152 * g + 0.0722 * b) / (c.startsWith("color(") ? 1 : 255);
      };
      return { text: lum(getComputedStyle(el).color), page: lum(getComputedStyle(document.body).backgroundColor), theme: document.documentElement.dataset.theme };
    });
    expect(colours.theme).toBe("light");
    expect(colours.page).toBeGreaterThan(0.85);
    expect(colours.text).toBeLessThan(0.4);

    // Keyboard only: the palette opens memory, the keyboard lands in the text, and it can be typed into.
    await app.run("Open memory");
    await expect(app.pane("memory").locator(".memory-text")).toBeFocused();
    await expect(app.pane("memory").locator(".memory-status")).toHaveText("Not created yet");
    await app.page.keyboard.type("kb");
    await expect(app.pane("memory").locator(".memory-status")).toHaveText("Saved");
    await app.run("Show skills, plugins and MCP servers");
    await expect(app.pane("session").locator(".caps-search")).toBeFocused();
  });
});
