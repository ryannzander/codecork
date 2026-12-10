/**
 * Talking to the agent: sending, streaming, what a turn shows (markdown, the plan, tool rows, questions
 * about commands), stopping, queueing, failing and trying again, undoing. The CLI is the fake one, told
 * step by step what to do by the message itself.
 */
import fs from "node:fs";
import path from "node:path";
import { alive, AppServer, expect, script, test, until, type AppPage } from "./harness";

const toastWith = (app: AppPage, text: string | RegExp) => app.page.locator(".toast", { hasText: text });

test.describe("chat", () => {
  test("an empty chat offers starting points, and picking one fills the message box", async ({ app }) => {
    const chat = await app.chatId();
    const pane = app.chat(chat);
    await expect(pane.locator(".empty-thread .big")).toHaveText("What should we build?");
    const starter = pane.locator(".starter").first();
    const text = (await starter.textContent()) ?? "";
    expect(text.length).toBeGreaterThan(5);
    await starter.click();
    await expect(app.composer(chat)).toHaveValue(text);
    await expect(app.composer(chat)).toBeFocused();
    // Nothing was sent.
    await expect(pane.locator(".user")).toHaveCount(0);
  });

  test("Enter sends, the reply streams in and is drawn as markdown", async ({ app, server }) => {
    const chat = await app.chatId();
    const pane = app.chat(chat);
    const reply = "# Heading\n\nSome **bold**, some *soft* and `inline`.\n\n- one\n- two\n\n```js\nconst a = 1;\n```\n\n[a link](https://example.com/x)";
    await app.send(script([{ delta: "# Head" }, { sleep: 250 }, { stream: reply }], "draw this"));
    // The message appears at once and the box is ready for the next one.
    await expect(pane.locator(".user")).toContainText("draw this");
    await expect(app.composer(chat)).toHaveValue("");
    await expect(app.composer(chat)).toBeFocused();
    // While it streams the turn is marked as running and the text so far is on screen.
    await expect(pane.locator(".agent.running")).toHaveCount(1);
    await expect(pane.locator(".agent.running .md")).toContainText("Head");
    await app.idle(chat);
    const md = pane.locator(".agent.done .md");
    // Headings in a reply are kept small: a chat is not a document.
    await expect(md.locator("h4")).toHaveText("Heading");
    await expect(md.locator("strong")).toHaveText("bold");
    await expect(md.locator("em")).toHaveText("soft");
    await expect(md.locator("p code")).toHaveText("inline");
    await expect(md.locator("li")).toHaveText(["one", "two"]);
    await expect(md.locator("pre code")).toHaveText("const a = 1;");
    await expect(md.locator("a")).toHaveAttribute("href", "https://example.com/x");
    await expect(pane.locator(".md.streaming")).toHaveCount(0);
    // The chat got its name from the first message, in the tab and in the sidebar.
    await expect(app.tab(`chat:${chat}`).locator(".tab-title")).not.toHaveText("New chat");
    await expect(app.page.locator(".rail .list.chats .row .name").first()).not.toHaveText("New chat");
    expect(server.fake().filter((r) => r.event === "user" && r.text?.includes("draw this")).length).toBe(1);
  });

  test("the send button sends, Shift+Enter makes a new line, and an empty message is not sent", async ({ app }) => {
    const chat = await app.chatId();
    const pane = app.chat(chat);
    const box = app.composer(chat);
    await box.press("Enter");
    // With nothing to send the button is off.
    await expect(pane.locator(".send")).toBeDisabled();
    await expect(pane.locator(".user")).toHaveCount(0);
    await box.fill("   ");
    await box.press("Enter");
    await expect(pane.locator(".user")).toHaveCount(0);
    await box.fill("FAKE:chat-plain line one");
    await box.press("Shift+Enter");
    await app.page.keyboard.type("line two");
    await expect(box).toHaveValue("FAKE:chat-plain line one\nline two");
    await pane.locator(".send").click();
    await expect(pane.locator(".user")).toHaveText("FAKE:chat-plain line one\nline two");
    await app.idle(chat);
    await expect(pane.locator(".agent .md")).toHaveText("Hello. turn=1");
  });

  test("the plan shows as a checklist that fills in as the work goes on", async ({ app }) => {
    const chat = await app.chatId();
    const pane = app.chat(chat);
    await app.send(
      script([
        { plan: [{ text: "Read the page", status: "done" }, { text: "Change the title", status: "active" }, { text: "Check it", status: "pending" }] },
        { sleep: 400 },
        { plan: [{ text: "Read the page", status: "done" }, { text: "Change the title", status: "done" }, { text: "Check it", status: "done" }] },
        { say: "All three done." },
      ]),
    );
    const todo = pane.locator(".todo");
    await expect(todo.locator(".todo-head .count")).toHaveText("1/3");
    await expect(todo.locator(".todo-item")).toHaveText(["Read the page", "Change the title", "Check it"]);
    await expect(todo.locator(".todo-item.done")).toHaveCount(1);
    await expect(todo.locator(".todo-item.active")).toHaveText("Change the title");
    await app.idle(chat);
    // One checklist, updated in place: not a second copy.
    await expect(pane.locator(".todo")).toHaveCount(1);
    await expect(todo.locator(".todo-head .count")).toHaveText("3/3");
    await expect(todo.locator(".todo-item.done")).toHaveCount(3);
  });

  test("file changes show as rows that open the file; a turn that changed files can be undone", async ({ app, server }) => {
    const chat = await app.chatId();
    const pane = app.chat(chat);
    const page = path.join(server.project, "app/page.tsx");
    const before = fs.readFileSync(page, "utf8");
    await app.send("FAKE:chat-build please");
    await app.idle(chat);
    await expect(pane.locator(".agent .md").first()).toHaveText("Building it.");
    const rows = pane.locator(".tools .tool");
    await expect(rows.filter({ hasText: "page.tsx" }).first()).toBeVisible();
    // Two edits of one file read as one row with the lines added and removed.
    const edit = pane.locator(".tools .tool.link", { hasText: "page.tsx" }).filter({ has: app.page.locator(".add") });
    await expect(edit).toHaveCount(1);
    await expect(edit.locator(".add")).toHaveText("+2");
    await expect(edit.locator(".del")).toHaveText("−2");
    expect(fs.readFileSync(page, "utf8")).toContain("Uno");
    expect(fs.readFileSync(page, "utf8")).toContain("Dos");
    // The agent opened the file it worked on, without taking the keyboard from the message box.
    await expect(app.tab("file:app/page.tsx")).toBeVisible();
    await expect(app.composer(chat)).toBeFocused();

    // A row is a button: it goes to the file.
    await app.press("mod+alt+2");
    await expect(app.tab("file:app/page.tsx")).toHaveCount(0);
    await edit.click();
    await expect(app.tab("file:app/page.tsx")).toBeVisible();

    const undo = pane.locator(".agent .foot button", { hasText: "Undo" });
    await expect(undo).toBeVisible();
    await undo.click();
    await expect(pane.locator(".agent .foot", { hasText: "Undone" })).toBeVisible();
    await expect(pane.locator(".agent .foot button", { hasText: "Undo" })).toHaveCount(0);
    await until(() => fs.readFileSync(page, "utf8") === before, "the file to be put back");
  });

  test("a command's output folds under its row, and a failed command is open and marked", async ({ app, server }) => {
    await server.rpc("app", "settings", { permission: "full" });
    const chat = await app.chatId();
    const pane = app.chat(chat);
    await app.send(script([{ bash: "echo hello", output: "hello\nworld" }, { bash: "npm test", output: "1 failing", fails: true }, { say: "Ran both." }]));
    await app.idle(chat);
    // Nothing asked: full access.
    await expect(pane.locator(".ask")).toHaveCount(0);
    const runs = pane.locator("details.tool.run");
    await expect(runs).toHaveCount(2);
    await expect(runs.nth(0).locator("summary")).toContainText("echo hello");
    await expect(runs.nth(0).locator(".out")).toBeHidden();
    await runs.nth(0).locator("summary").click();
    await expect(runs.nth(0).locator(".out")).toHaveText("hello\nworld");
    await expect(runs.nth(1)).toHaveClass(/err/);
    await expect(runs.nth(1).locator(".out")).toBeVisible();
    await expect(runs.nth(1).locator(".out")).toHaveText("1 failing");
    // What was opened stays open when the turn redraws.
    await app.send(script([{ say: "again" }]));
    await app.idle(chat, 2);
    await expect(runs.nth(0).locator(".out")).toBeVisible();
  });

  test("a command waits for an answer: Allow runs it", async ({ app, server }) => {
    const chat = await app.chatId();
    const pane = app.chat(chat);
    await app.send(script([{ bash: "npm test", output: "12 passing" }, { say: "Tests ran. {log}" }]));
    const ask = pane.locator(".ask");
    await expect(ask).toHaveClass(/pending/);
    await expect(ask.locator(".ask-detail")).toContainText("npm test");
    await expect(ask.locator(".ask-actions button")).toHaveText(["Allow", /^Always allow/, "Deny"]);
    // The turn is waiting, not thinking; the tab and the sidebar say so.
    await expect(pane.locator(".thinking")).toHaveCount(0);
    await expect(app.tab(`chat:${chat}`)).toHaveClass(/attention/);
    await expect(app.page.locator(".rail .list.chats .row .dot.wait")).toHaveCount(1);
    expect((await server.state()).chats[0]!.waiting).toBe(true);

    await ask.locator("button", { hasText: /^Allow$/ }).click();
    await app.idle(chat);
    await expect(ask).toHaveClass(/allowed/);
    await expect(ask.locator(".ask-state")).toHaveText("Allowed");
    await expect(ask.locator(".ask-actions")).toHaveCount(0);
    await expect(pane.locator("details.tool.run .out")).toHaveText("12 passing");
    await expect(pane.locator(".agent .md").last()).toContainText("Bash:allow");
    await expect(app.tab(`chat:${chat}`)).not.toHaveClass(/attention/);
  });

  test("Deny refuses the command and the agent is told", async ({ app }) => {
    const chat = await app.chatId();
    const pane = app.chat(chat);
    await app.send(script([{ bash: "rm -rf build", output: "gone" }, { say: "Result: {log}" }]));
    const ask = pane.locator(".ask");
    await expect(ask).toHaveClass(/pending/);
    await ask.locator("button", { hasText: "Deny" }).click();
    await app.idle(chat);
    await expect(ask).toHaveClass(/denied/);
    await expect(ask.locator(".ask-state")).toHaveText("Denied");
    await expect(pane.locator(".agent .md").last()).toContainText("Bash:deny");
    await expect(pane.locator(".agent .md").last()).not.toContainText("gone");
  });

  test("Always allow adds a rule, the rule shows in Settings, and the same command stops asking", async ({ app, server }) => {
    const chat = await app.chatId();
    const pane = app.chat(chat);
    await app.send(script([{ bash: "npm test", output: "ok 1" }, { say: "one" }]));
    const always = pane.locator(".ask .ask-actions button", { hasText: "Always allow" });
    await expect(always).toBeVisible();
    const rule = (await always.locator("code").textContent()) ?? "";
    expect(rule.length).toBeGreaterThan(0);
    await always.click();
    await app.idle(chat);
    expect((await server.state()).rules).toEqual([rule]);

    await app.send(script([{ bash: "npm test", output: "ok 2" }, { say: "two" }]));
    await app.idle(chat, 2);
    await expect(pane.locator(".ask")).toHaveCount(1);
    await expect(pane.locator("details.tool.run")).toHaveCount(2);

    // Settings lists the rule and can take it back.
    await app.press("mod+,");
    const settings = app.page.locator(".dialog.settings");
    await expect(settings.locator(".rules .rule code")).toHaveText([rule]);
    await settings.locator(".rules .rule button").click();
    await expect(settings.locator(".rules .rule")).toHaveCount(0);
    expect((await server.state()).rules).toEqual([]);
    await app.page.keyboard.press("Escape");
    await expect(settings).toHaveCount(0);

    await app.send(script([{ bash: "npm test", output: "ok 3" }, { say: "three" }]));
    await expect(pane.locator(".ask.pending")).toHaveCount(1);
    await pane.locator(".ask.pending button", { hasText: /^Allow$/ }).click();
    await app.idle(chat, 3);
  });

  test("a question can be answered from the keyboard: mod+shift+y allows, mod+shift+u denies", async ({ app }) => {
    const chat = await app.chatId();
    const pane = app.chat(chat);
    await app.send(script([{ bash: "ls", output: "a b" }, { bash: "whoami", output: "me" }, { say: "{log}" }]));
    await expect(pane.locator(".ask.pending")).toHaveCount(1);
    await app.press("mod+shift+y");
    await expect(pane.locator(".ask.allowed")).toHaveCount(1);
    await expect(pane.locator(".ask.pending")).toHaveCount(1);
    await app.press("mod+shift+u");
    await app.idle(chat);
    await expect(pane.locator(".ask.denied")).toHaveCount(1);
    await expect(pane.locator(".agent .md").last()).toContainText("Bash:allow");
    await expect(pane.locator(".agent .md").last()).toContainText("Bash:deny");
  });

  test("a running turn can be stopped with the button, and tried again", async ({ app, server }) => {
    const chat = await app.chatId();
    const pane = app.chat(chat);
    await app.send("FAKE:chat-hang wait for me");
    await expect(pane.locator(".agent.running .md")).toHaveText("Starting.");
    await expect(pane.locator(".thinking")).toBeVisible();
    // With nothing typed the send button is the stop button.
    const send = pane.locator(".send");
    await expect(send).toHaveAttribute("aria-label", /stop/i);
    await send.click();
    await expect(pane.locator(".agent.stopped")).toHaveCount(1);
    await expect(pane.locator(".agent.stopped .note")).toHaveText("Stopped.");
    await expect(pane.locator(".thinking")).toHaveCount(0);
    // The CLI that was working is gone.
    const worker = server.fake().find((r) => r.event === "user" && r.text?.includes("wait for me"))!.pid;
    await until(() => !alive(worker), "the stopped CLI to exit");

    await pane.locator(".agent.stopped .foot button", { hasText: "Try again" }).click();
    await expect(pane.locator(".agent.running")).toHaveCount(1);
    await expect(pane.locator(".user")).toHaveCount(2);
    await expect(pane.locator(".user").last()).toHaveText("FAKE:chat-hang wait for me");
    // Escape in the empty message box stops too.
    await app.composer(chat).focus();
    await app.page.keyboard.press("Escape");
    await expect(pane.locator(".agent.stopped")).toHaveCount(2);
    await expect(pane.locator(".agent.running")).toHaveCount(0);
  });

  test("a message sent while a turn runs waits in the queue, can be taken out, and runs next", async ({ app }) => {
    const chat = await app.chatId();
    const pane = app.chat(chat);
    await app.send(script([{ sleep: 1200 }, { say: "first done" }], "first"));
    await expect(pane.locator(".agent.running")).toHaveCount(1);
    await app.send("FAKE:chat-plain second");
    await app.send("FAKE:chat-plain third, never mind");
    const queued = pane.locator(".queue .queued");
    await expect(queued).toHaveCount(2);
    await expect(queued.nth(0)).toContainText("second");
    // Only the running message is in the thread so far.
    await expect(pane.locator(".user")).toHaveCount(1);
    await queued.nth(1).locator("button").click();
    await expect(queued).toHaveCount(1);
    await app.idle(chat, 2);
    await expect(pane.locator(".queue")).toBeHidden();
    await expect(pane.locator(".user")).toHaveText([/first/, "FAKE:chat-plain second"]);
    await expect(pane.locator(".agent .md")).toHaveText(["first done", /Hello\. turn=\d/]);
  });

  test("a failed turn says what went wrong in words and offers to try again", async ({ app, server }) => {
    const chat = await app.chatId();
    const pane = app.chat(chat);
    await app.send(script([{ say: "Working on it." }, { error: "The model is overloaded" }], "please fail"));
    await app.idle(chat);
    const failed = pane.locator(".agent.failed");
    await expect(failed).toHaveCount(1);
    await expect(failed.locator(".note.bad")).toContainText(/\w+ \w+/);
    await expect(failed.locator(".note.bad")).not.toContainText(/undefined|\[object|at \w+ \(/);
    const again = failed.locator(".foot button", { hasText: "Try again" });
    await again.click();
    await expect(pane.locator(".user")).toHaveCount(2);
    await app.idle(chat, 2);
    await expect(pane.locator(".agent.failed")).toHaveCount(2);
    expect(server.fake().filter((r) => r.event === "user" && r.text?.includes("please fail")).length).toBe(2);
    // The chat still works afterwards.
    await app.send("FAKE:chat-plain still there?");
    await app.idle(chat, 3);
    await expect(pane.locator(".agent.done .md")).toHaveText(/Hello\. turn=\d/);
  });

  test("the CLI dying mid-turn fails the turn in plain words, and the next message starts a fresh one", async ({ app, server }) => {
    const chat = await app.chatId();
    const pane = app.chat(chat);
    await app.send(script([{ say: "About to go." }, { stderr: "Segmentation fault\n" }, { exit: 7 }], "die"));
    await app.idle(chat);
    await expect(pane.locator(".agent.failed .note.bad")).toContainText(/\w+ \w+/);
    await expect(pane.locator(".agent.failed .note.bad")).not.toContainText(/undefined|\[object/);
    // (The fake CLI reads the newest script in what it is given, and a fresh CLI is given the story so far.)
    await app.send(script([{ say: "Back, as {pid}." }], "back?"));
    await app.idle(chat, 2);
    await expect(pane.locator(".agent.done .md")).toContainText("Back, as");
    expect(new Set(server.fake().filter((r) => r.event === "start").map((r) => r.pid)).size).toBeGreaterThanOrEqual(2);
  });

  test("being signed out of the CLI is explained, with a way to try again", async ({ app }) => {
    const chat = await app.chatId();
    const pane = app.chat(chat);
    await app.send(script([{ stderr: "Invalid API key · Please run /login\n" }, { exit: 1 }], "hello"));
    await app.idle(chat);
    const note = pane.locator(".agent.failed .note.bad");
    await expect(note).toContainText(/sign|log ?in/i);
    await expect(pane.locator(".agent.failed .foot button", { hasText: "Try again" })).toBeVisible();
  });

  test("copy a reply, copy a code block", async ({ app }) => {
    const chat = await app.chatId();
    const pane = app.chat(chat);
    const reply = "Here is the code:\n\n```ts\nexport const x = 1;\n```";
    await app.send(script([{ say: reply }]));
    await app.idle(chat);
    await pane.locator(".agent .foot button[aria-label='Copy reply']").click();
    await expect(toastWith(app, "Copied")).toBeVisible();
    expect(await app.page.evaluate(() => navigator.clipboard.readText())).toBe(reply);
    await pane.locator(".agent .md pre").hover();
    await pane.locator(".agent .md .copy-code").click();
    await expect.poll(() => app.page.evaluate(() => navigator.clipboard.readText())).toBe("export const x = 1;");
  });

  test("a file named in a reply is a link to that file and line", async ({ app }) => {
    const chat = await app.chatId();
    const pane = app.chat(chat);
    await app.send(script([{ say: "Look at `lib/format.ts:2` and at `not a file`." }]));
    await app.idle(chat);
    await pane.locator(".agent .md code", { hasText: "not a file" }).click();
    await expect(app.page.locator(".dock .tab[data-pane^='file:']")).toHaveCount(0);
    await pane.locator(".agent .md code", { hasText: "lib/format.ts:2" }).click();
    await expect(app.tab("file:lib/format.ts")).toBeVisible();
  });

  test("a web link in a reply never navigates the window away", async ({ app }) => {
    const chat = await app.chatId();
    const pane = app.chat(chat);
    await app.send(script([{ say: "See [the docs](https://example.com/docs)." }]));
    await app.idle(chat);
    const url = app.page.url();
    // Whatever opens must not really go out to the internet from a test.
    await app.page.context().route(/example\.com/, (r) => r.fulfill({ contentType: "text/html", body: "<title>docs</title>" }));
    // In the browser build the link is handed to the host to open; the app itself must stay put.
    const popup = app.page.waitForEvent("popup", { timeout: 1500 }).catch(() => null);
    await pane.locator(".agent .md a").click();
    await (await popup)?.close();
    expect(app.page.url()).toBe(url);
    await expect(pane.locator(".agent .md")).toBeVisible();
  });

  test("two chats side by side work at the same time, each with its own CLI", async ({ app, server }) => {
    const first = await app.chatId();
    await app.send(script([{ sleep: 900 }, { say: "left done {pid}" }], "left"));
    await expect(app.chat(first).locator(".agent.running")).toHaveCount(1);
    await app.press("mod+shift+n");
    await expect.poll(async () => (await app.snap()).groups.filter((g) => g.active.startsWith("chat:")).length).toBe(2);
    const second = await app.chatId();
    expect(second).not.toBe(first);
    await app.send(script([{ sleep: 500 }, { say: "right done {pid}" }], "right"), second);
    // Both are running at once.
    await expect(app.chat(first).locator(".agent.running")).toHaveCount(1);
    await expect(app.chat(second).locator(".agent.running")).toHaveCount(1);
    await expect(app.page.locator(".rail .list.chats .row .dot")).toHaveCount(2);
    await app.idle(second);
    await app.idle(first);
    const left = (await app.chat(first).locator(".agent .md").textContent()) ?? "";
    const right = (await app.chat(second).locator(".agent .md").textContent()) ?? "";
    expect(left).toMatch(/^left done \d+$/);
    expect(right).toMatch(/^right done \d+$/);
    expect(left.split(" ").pop()).not.toBe(right.split(" ").pop());
    await expect(app.chat(first).locator(".user")).toHaveCount(1);
    await expect(app.chat(second).locator(".user")).toHaveCount(1);
    expect(AppServer.flag(server.fakeFor("left"), "--model")).toBe("claude-sonnet-5-5");
  });

  test("a reply that arrives while its chat is hidden marks the tab until it is looked at", async ({ app }) => {
    const first = await app.send(script([{ sleep: 700 }, { say: "done in the background" }], "bg"));
    await app.press("mod+shift+n");
    await expect.poll(async () => (await app.snap()).groups.filter((g) => g.active.startsWith("chat:")).length).toBe(2);
    const second = await app.chatId();
    // Put the second chat in front of the first, in the same pane.
    await app.press("mod+alt+shift+left");
    await expect(app.pane(`chat:${first}`)).toBeHidden();
    await expect(app.tab(`chat:${first}`)).toHaveClass(/busy/);
    await expect(app.tab(`chat:${first}`)).toHaveClass(/attention/, { timeout: 8000 });
    await app.tab(`chat:${first}`).click();
    await expect(app.tab(`chat:${first}`)).not.toHaveClass(/attention|busy/);
    await expect(app.chat(first).locator(".agent.done .md")).toHaveText("done in the background");
    expect(second).not.toBe(first);
  });
});
