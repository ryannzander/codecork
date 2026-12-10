/**
 * Looking after chats: the sidebar list, renaming, deleting, copying out, branching, and how a very long
 * chat behaves (it opens fast, typing stays quick, and the thread follows new text unless the reader
 * has scrolled away).
 */
import fs from "node:fs";
import path from "node:path";
import { expect, script, test, type AppPage } from "./harness";

const rows = (app: AppPage) => app.page.locator(".rail .list.chats .row");
const row = (app: AppPage, title: string | RegExp) => rows(app).filter({ has: app.page.locator(".name", { hasText: title }) });
const chatsShowing = async (app: AppPage): Promise<string[]> => (await app.snap()).groups.flatMap((g) => g.tabs.map((t) => t.pane)).filter((p) => p.startsWith("chat:"));

/** A chat with one finished exchange; returns its id. */
async function talked(app: AppPage, text: string): Promise<string> {
  const id = await app.send(text);
  await app.idle(id);
  return id;
}

/** A reply that arrives a paragraph at a time, slowly enough to act while it is still coming. */
function slowly(word: string, paragraphs: number, every = 40): unknown[] {
  const parts = Array.from({ length: paragraphs }, (_v, i) => `${word} ${i} of a reply that keeps coming.\n\n`);
  return [...parts.flatMap((p) => [{ delta: p }, { sleep: every }]), { say: parts.join("") }];
}

/** Starts another chat with the shortcut and waits until it is the one on screen. */
async function another(app: AppPage): Promise<string> {
  const before = await app.chatId();
  await app.press("mod+n");
  await expect.poll(() => app.chatId()).not.toBe(before);
  return app.chatId();
}

/** Opens the "more" menu of a chat's row in the sidebar and picks an entry. */
async function rowMenu(app: AppPage, title: string | RegExp, entry: string): Promise<void> {
  await row(app, title).click({ button: "right" });
  await app.page.locator(".menu .item", { has: app.page.locator(".label", { hasText: new RegExp(`^${entry.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) }) }).click();
}

test.describe("the chat list", () => {
  test("a chat is named after its first message and listed newest first", async ({ app }) => {
    await expect(rows(app)).toHaveCount(1);
    const first = await talked(app, "FAKE:chat-plain make the title bigger");
    await expect(row(app, /make the title bigger/)).toHaveCount(1);
    await expect(app.tab(`chat:${first}`)).toContainText("make the title bigger");
    const second = await another(app);
    expect(second).not.toBe(first);
    await talked(app, "FAKE:chat-plain second thing");
    await expect(rows(app).first().locator(".name")).toContainText("second thing");
    // The one on screen is marked; the other is just listed.
    await expect(row(app, /second thing/)).toHaveClass(/\bactive\b/);
    await expect(row(app, /make the title bigger/)).not.toHaveClass(/\b(active|open)\b/);
    // The row's own "more" button opens the same menu as a right click.
    await row(app, /second thing/).hover();
    await row(app, /second thing/).locator(".act").click();
    await expect(app.page.locator(".menu .item .label")).toHaveText(["Open beside the current chat", "Open in a new tab", "Rename…", "Copy as Markdown", "Branch into a new chat", "Delete"]);
    await app.page.keyboard.press("Escape");
    await expect(app.page.locator(".menu")).toHaveCount(0);
  });

  test("clicking a chat swaps it in; the menu and modifier clicks open it beside or as a tab", async ({ app }) => {
    const a = await talked(app, "FAKE:chat-plain alpha");
    await another(app);
    const b = await talked(app, "FAKE:chat-plain bravo");
    expect(await chatsShowing(app)).toEqual([`chat:${b}`]);

    await row(app, /alpha/).click();
    await expect.poll(() => chatsShowing(app)).toEqual([`chat:${a}`]);
    await expect(app.composer(a)).toBeFocused();
    await expect(app.chat(a).locator(".user")).toHaveText("FAKE:chat-plain alpha");
    await app.layout();

    // Ctrl-click: a tab next to it. Clicking a chat that is already open just goes to it.
    await row(app, /bravo/).click({ modifiers: ["Control"] });
    await expect.poll(() => chatsShowing(app)).toEqual([`chat:${a}`, `chat:${b}`]);
    let s = await app.layout();
    expect(s.groups.find((g) => g.tabs.some((t) => t.pane === `chat:${a}`))!.tabs.map((t) => t.pane)).toEqual([`chat:${a}`, `chat:${b}`]);
    await row(app, /alpha/).click();
    s = await app.layout();
    expect(s.groups.find((g) => g.focused)!.active).toBe(`chat:${a}`);
    expect((await chatsShowing(app)).length).toBe(2);

    // Close one, then open it beside with Alt-click.
    await app.tab(`chat:${b}`).locator(".tab-x").click();
    await expect.poll(() => chatsShowing(app)).toEqual([`chat:${a}`]);
    await row(app, /bravo/).click({ modifiers: ["Alt"] });
    await expect.poll(async () => (await app.snap()).groups.filter((g) => g.active.startsWith("chat:")).length).toBe(2);
    s = await app.layout();
    const ga = s.groups.find((g) => g.active === `chat:${a}`)!;
    const gb = s.groups.find((g) => g.active === `chat:${b}`)!;
    expect(gb.rect.x).toBeGreaterThan(ga.rect.x);
    expect(gb.focused).toBe(true);
    await expect(row(app, /bravo/)).toHaveClass(/\bactive\b/);
    await expect(row(app, /alpha/)).toHaveClass(/\bopen\b/);

    // Middle click on a third chat: a new tab.
    await another(app);
    const c = await talked(app, "FAKE:chat-plain charlie");
    await app.tab(`chat:${c}`).click({ button: "middle" });
    await expect.poll(async () => (await chatsShowing(app)).includes(`chat:${c}`)).toBe(false);
    await row(app, /charlie/).click({ button: "middle" });
    await expect.poll(async () => (await chatsShowing(app)).includes(`chat:${c}`)).toBe(true);
    await app.layout();
    await rowMenu(app, /charlie/, "Open in a new tab");
    await app.layout();
    expect((await chatsShowing(app)).filter((p) => p === `chat:${c}`).length).toBe(1);
  });

  test("renaming a chat changes its row and its tab, and sticks", async ({ app }) => {
    const id = await talked(app, "FAKE:chat-plain original name");
    await rowMenu(app, /original name/, "Rename…");
    const dialog = app.page.locator(".dialog");
    await expect(dialog).toBeVisible();
    const input = dialog.locator("input");
    await expect(input).toBeFocused();
    await expect(input).toHaveValue(/original name/);
    // Escape leaves the name alone.
    await app.page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(row(app, /original name/)).toHaveCount(1);

    await rowMenu(app, /original name/, "Rename…");
    await dialog.locator("input").fill("   Landing   page\tpolish  ");
    await app.page.keyboard.press("Enter");
    await expect(dialog).toHaveCount(0);
    await expect(row(app, /^Landing page polish$/)).toHaveCount(1);
    await expect(app.tab(`chat:${id}`)).toContainText("Landing page polish");
    // A blank name is not a name: the old one stays.
    await rowMenu(app, /Landing page polish/, "Rename…");
    await dialog.locator("input").fill("    ");
    await app.page.keyboard.press("Enter");
    await app.page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(row(app, /^Landing page polish$/)).toHaveCount(1);
    await app.page.waitForTimeout(900);
    await app.reload();
    await expect(row(app, /^Landing page polish$/)).toHaveCount(1);
    await expect(app.tab(`chat:${id}`)).toContainText("Landing page polish");
    // A later reply does not rename it back.
    await app.send("FAKE:chat-plain something else entirely", id);
    await app.idle(id, 2);
    await expect(row(app, /^Landing page polish$/)).toHaveCount(1);
  });

  test("deleting asks first, removes the chat for good, and always leaves a chat on screen", async ({ app, server }) => {
    const a = await talked(app, "FAKE:chat-plain keep me");
    await another(app);
    const b = await talked(app, "FAKE:chat-plain delete me");

    await rowMenu(app, /delete me/, "Delete");
    const dialog = app.page.locator(".dialog");
    await expect(dialog).toContainText("Delete this chat?");
    await expect(dialog).toContainText("delete me");
    // Cancel, and Escape, change nothing.
    await dialog.locator("button", { hasText: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
    await rowMenu(app, /delete me/, "Delete");
    await app.page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(rows(app)).toHaveCount(2);

    await rowMenu(app, /delete me/, "Delete");
    await dialog.locator("button.danger").click();
    await expect(row(app, /delete me/)).toHaveCount(0);
    await expect(row(app, /keep me/)).toHaveCount(1);
    // The deleted chat was the one on screen: a fresh chat took its place.
    const showing = await chatsShowing(app);
    expect(showing.length).toBe(1);
    expect(showing).not.toContain(`chat:${b}`);
    const s = await app.layout();
    expect(s.focus.inDock).toBe(true);
    expect((await server.state()).chats.map((c) => c.id)).not.toContain(b);

    await app.page.waitForTimeout(900);
    await app.reload();
    await expect(row(app, /delete me/)).toHaveCount(0);
    await expect(row(app, /keep me/)).toHaveCount(1);
    expect((await chatsShowing(app)).length).toBe(1);
    await row(app, /keep me/).click();
    await expect(app.chat(a).locator(".user")).toHaveText("FAKE:chat-plain keep me");
  });

  test("deleting a chat stops its running turn", async ({ app, server }) => {
    const id = await app.send(script([{ say: "Starting {pid}" }, { hang: true }], "hang-then-delete"));
    await expect(app.chat(id).locator(".agent.running")).toHaveCount(1);
    await expect(app.chat(id).locator(".agent .md")).toContainText("Starting");
    const pid = server.fakeFor("hang-then-delete")!.pid;
    await rowMenu(app, /hang-then-delete|FAKE/, "Delete");
    await app.page.locator(".dialog button.danger").click();
    await expect(app.page.locator(".dialog")).toHaveCount(0);
    await expect.poll(async () => (await server.state()).chats.some((c) => c.id === id)).toBe(false);
    await expect.poll(() => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    }).toBe(false);
    expect((await chatsShowing(app)).length).toBe(1);
    await app.layout();
  });

  test("a chat can be copied out as Markdown", async ({ app }) => {
    await talked(app, script([{ say: "## Done\n\nI changed `title.ts`." }], "export-me"));
    await rowMenu(app, /export-me|FAKE/, "Copy as Markdown");
    await expect(app.page.locator(".toast", { hasText: "Chat copied" })).toBeVisible();
    const md = await app.page.evaluate(() => navigator.clipboard.readText());
    expect(md).toContain("export-me");
    expect(md).toContain("## Done");
    expect(md).toContain("I changed `title.ts`.");
    // Who said what is marked.
    expect(md).toMatch(/You|User/);
  });

  test("branching copies the story so far into a new chat that goes its own way", async ({ app, server }) => {
    const from = await talked(app, script([{ say: "The answer is 42." }], "branch-origin"));
    await rowMenu(app, /branch-origin|FAKE/, "Rename…");
    await app.page.locator(".dialog input").fill("Deep thought");
    await app.page.keyboard.press("Enter");
    await expect(row(app, /^Deep thought$/)).toHaveCount(1);

    await rowMenu(app, /^Deep thought$/, "Branch into a new chat");
    await expect(row(app, /^Deep thought \(copy\)$/)).toHaveCount(1);
    await expect.poll(async () => (await chatsShowing(app)).length).toBe(1);
    const copy = (await chatsShowing(app))[0]!.slice(5);
    expect(copy).not.toBe(from);
    await expect(app.chat(copy).locator(".agent .md")).toHaveText("The answer is 42.");
    await expect(app.composer(copy)).toBeFocused();

    // The branch starts a process of its own and tells it what was said before.
    await app.send(script([{ say: "resumed={resumed}" }], "branch-follow"), copy);
    await app.idle(copy, 2);
    const sent = server.fake().filter((r) => r.event === "user" && r.text?.includes("branch-follow")).pop();
    expect(sent?.text).toContain("The answer is 42.");
    await expect(app.chat(copy).locator(".agent")).toHaveCount(2);

    // The original is untouched.
    await row(app, /^Deep thought$/).click();
    await expect(app.chat(from).locator(".agent")).toHaveCount(1);
    await expect(app.chat(from).locator(".user")).toHaveCount(1);
  });

  test("a reply can be branched from, keeping only what came before it", async ({ app }) => {
    const id = await talked(app, script([{ say: "First answer." }], "one"));
    await app.send(script([{ say: "Second answer." }], "two"), id);
    await app.idle(id, 2);
    await app.chat(id).locator(".agent").first().hover();
    await app.chat(id).locator(".agent").first().locator("button[title='Branch a new chat from here']").click();
    await expect(rows(app)).toHaveCount(2);
    await expect.poll(async () => (await app.snap()).groups.filter((g) => g.active.startsWith("chat:")).length).toBeGreaterThanOrEqual(1);
    const panes = await chatsShowing(app);
    const copy = panes.map((p) => p.slice(5)).find((p) => p !== id)!;
    expect(copy).toBeTruthy();
    await expect(app.chat(copy).locator(".agent .md")).toHaveText(["First answer."]);
    await expect(app.chat(copy).locator(".user")).toHaveCount(1);
    await expect(app.chat(id).locator(".agent")).toHaveCount(2);
    await app.layout();
  });
});

test.describe("the sidebar", () => {
  test("it hides and comes back with its shortcut, and stays that way after a reload", async ({ app }) => {
    const rail = app.page.locator(".rail");
    await expect(rail).toBeVisible();
    const wide = (await app.layout()).dock.w;
    await app.press("mod+b");
    await expect(rail).not.toBeInViewport();
    await expect.poll(async () => (await app.snap()).dock.w).toBeGreaterThan(wide + 100);
    await app.layout();
    await app.page.waitForTimeout(300);
    await app.reload();
    await expect(rail).not.toBeInViewport();
    await app.layout();
    await app.press("mod+b");
    await expect(rail).toBeInViewport();
    await expect.poll(async () => Math.round((await app.snap()).dock.w)).toBe(Math.round(wide));
    await app.layout();
  });

  test("its views switch with a click and the choice is kept", async ({ app }) => {
    const tabs = app.page.locator(".rail-switch [role=tab]");
    expect(await tabs.count()).toBeGreaterThanOrEqual(2);
    await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
    await expect(app.page.locator(".rail .list.chats")).toBeVisible();
    const names = await tabs.allTextContents();
    for (let i = 1; i < names.length; i++) {
      await tabs.nth(i).click();
      await expect(tabs.nth(i)).toHaveAttribute("aria-selected", "true");
      await expect(tabs.locator("[aria-selected=true]")).toHaveCount(0);
      await expect(app.page.locator(".rail-switch [aria-selected=true]")).toHaveCount(1);
      await expect(app.page.locator(".rail .list.chats")).toBeHidden();
    }
    await app.page.waitForTimeout(300);
    await app.reload();
    await expect(tabs.nth(names.length - 1)).toHaveAttribute("aria-selected", "true");
    await tabs.first().click();
    await expect(app.page.locator(".rail .list.chats")).toBeVisible();
  });

  test("New chat starts one, and reuses a chat that is still empty", async ({ app }) => {
    const fresh = app.page.locator(".rail .row.new");
    await expect(rows(app)).toHaveCount(1);
    await fresh.click();
    await fresh.click();
    await expect(rows(app)).toHaveCount(1);
    const first = await talked(app, "FAKE:chat-plain now it has something");
    await fresh.click();
    await expect(rows(app)).toHaveCount(2);
    const second = await app.chatId();
    expect(second).not.toBe(first);
    await expect(app.composer(second)).toBeFocused();
    await expect(app.chat(second).locator(".empty-thread")).toBeVisible();
    await fresh.click();
    await expect(rows(app)).toHaveCount(2);
  });

  test("the foot shows the default model and opens Settings", async ({ app }) => {
    await expect(app.page.locator(".rail-foot .foot-text")).toHaveText("Claude · Sonnet 5.5");
    await app.page.locator('.rail-foot button[title^="Settings"]').click();
    await expect(app.page.locator(".dialog.settings")).toBeVisible();
    await app.page.keyboard.press("Escape");
    await expect(app.page.locator(".dialog.settings")).toHaveCount(0);
  });
});

test.describe("a long chat", () => {
  test("a chat of 300 messages opens fast, types without lag, and can still be worked in", async ({ launch }, info) => {
    test.setTimeout(90_000);
    const { server, app } = await launch();
    const id = await talked(app, "FAKE:chat-plain seed");
    await app.page.waitForTimeout(1000);
    app.allow(/WebSocket connection to 'ws:\/\/127\.0\.0\.1:\d+\/(__codecork\/)?ws' failed/, "the host is down on purpose while its file is rewritten, and the page and the preview keep trying to reach it");
    await server.stop();
    // Write the history straight into the app's own file, as if the chat had gone on for weeks.
    const dir = path.join(server.data, "chats");
    const file = path.join(dir, fs.readdirSync(dir).find((f) => f.endsWith(".json"))!);
    const data = JSON.parse(fs.readFileSync(file, "utf8")) as { chats: { id: string; items: unknown[] }[] };
    const chat = data.chats.find((c) => c.id === id)!;
    const body = "Here is what I did:\n\n1. Opened `app/page.tsx`\n2. Changed the **title**\n\n```ts\nexport const answer = 42;\nconsole.log(answer);\n```\n\nA closing line with a [link](https://example.com) and some more words to wrap around.";
    const items: unknown[] = [];
    for (let i = 0; i < 150; i++) {
      items.push({ kind: "user", id: `u${i}`, text: `Message number ${i}: please change the thing in the place` });
      items.push({
        kind: "agent",
        id: `t${i}`,
        state: "done",
        ms: 1200,
        blocks: [
          { type: "tool", id: `tool${i}`, kind: "edit", label: "app/page.tsx", file: "app/page.tsx", added: 3, removed: 1 },
          { type: "text", text: `Reply ${i}. ${body}` },
        ],
      });
    }
    chat.items = items;
    fs.writeFileSync(file, JSON.stringify(data));
    await server.restart();
    await app.reload();

    const thread = app.chat(id).locator(".thread");
    await expect(app.chat(id).locator(".user")).toHaveCount(150);
    await expect(app.chat(id).locator(".agent")).toHaveCount(150);
    const ready = await app.readyMs();
    // It opens at the latest message.
    await expect(app.chat(id).locator(".agent").last()).toBeInViewport();
    await expect.poll(() => thread.evaluate((t) => Math.round(t.scrollHeight - t.scrollTop - t.clientHeight))).toBeLessThanOrEqual(2);

    // Typing: the time from a key to the frame that shows it.
    const box = app.composer(id);
    await box.click();
    const typing = await app.page.evaluate(async () => {
      const el = document.activeElement as HTMLTextAreaElement;
      const times: number[] = [];
      for (let i = 0; i < 30; i++) {
        const t0 = performance.now();
        el.setRangeText("x", el.value.length, el.value.length, "end");
        el.dispatchEvent(new InputEvent("input", { bubbles: true, data: "x", inputType: "insertText" }));
        await new Promise((r) => requestAnimationFrame(() => r(null)));
        times.push(performance.now() - t0);
      }
      times.sort((a, b) => a - b);
      return { median: times[15]!, worst: times[29]! };
    });
    await box.fill("");

    // Scrolling through all of it.
    const scroll = await thread.evaluate(async (t) => {
      const frames: number[] = [];
      const step = t.scrollHeight / 40;
      for (let i = 0; i < 40; i++) {
        const t0 = performance.now();
        t.scrollTop = t.scrollHeight - t.clientHeight - step * (i + 1);
        await new Promise((r) => requestAnimationFrame(() => r(null)));
        frames.push(performance.now() - t0);
      }
      frames.sort((a, b) => a - b);
      return { median: frames[20]!, worst: frames[39]! };
    });
    // Scrolled away from the end: the way back is offered.
    const jump = app.chat(id).locator(".jump");
    await expect(jump).toBeVisible();

    // A new message while reading old ones: sending it goes to the end and shows the reply.
    const t0 = Date.now();
    await app.send("FAKE:chat-plain one more", id);
    await expect(app.chat(id).locator(".user")).toHaveCount(151);
    await app.idle(id, 151);
    const turn = Date.now() - t0;
    await expect(app.chat(id).locator(".agent").last()).toBeInViewport();
    await expect(jump).toBeHidden();

    // Moving between tabs and back does not rebuild the thread from nothing.
    const flip = await (async () => {
      const start = Date.now();
      await app.press("mod+1");
      await app.press("alt+2");
      await app.press("alt+1");
      await expect(box).toBeFocused();
      return Date.now() - start;
    })();

    const line = `300-message chat: __READY_MS__ ${ready.toFixed(1)} ms; typing median ${typing.median.toFixed(1)} ms, worst ${typing.worst.toFixed(1)} ms; scroll frame median ${scroll.median.toFixed(1)} ms, worst ${scroll.worst.toFixed(1)} ms; a turn from Enter to done ${turn} ms; pane switching round trip ${flip} ms`;
    console.log(line);
    info.annotations.push({ type: "long chat", description: line });
    expect(ready).toBeLessThan(50);
    expect(typing.median).toBeLessThan(34);
    expect(typing.worst).toBeLessThan(120);
    expect(scroll.median).toBeLessThan(34);
    expect(turn).toBeLessThan(4000);
    await app.layout();
  });

  test("the thread follows new text, lets the reader scroll away, and offers the way back", async ({ app }) => {
    const lines = Array.from({ length: 60 }, (_v, i) => `Line ${i} of a long answer.`).join("\n\n");
    const id = await talked(app, script([{ say: lines }], "filler"));
    const thread = app.chat(id).locator(".thread");
    const gap = (): Promise<number> => thread.evaluate((t) => Math.round(t.scrollHeight - t.scrollTop - t.clientHeight));
    const jump = app.chat(id).locator(".jump");
    expect(await gap()).toBeLessThanOrEqual(2);
    await expect(jump).toBeHidden();

    // While a reply streams in, the end stays in view.
    await app.send(script(slowly("Paragraph", 25, 30), "streamer"), id);
    await expect(app.chat(id).locator(".agent.running")).toHaveCount(1);
    await expect.poll(gap).toBeLessThanOrEqual(2);
    await app.idle(id, 2);
    expect(await gap()).toBeLessThanOrEqual(2);

    // Scroll up with the wheel mid-stream: the thread stays where the reader put it.
    await app.send(script(slowly("Part", 40, 40), "second-stream"), id);
    await expect(app.chat(id).locator(".agent.running")).toHaveCount(1);
    await thread.hover();
    await app.page.mouse.wheel(0, -900);
    await expect(jump).toBeVisible();
    const at = await thread.evaluate((t) => t.scrollTop);
    await app.idle(id, 3);
    expect(Math.abs((await thread.evaluate((t) => t.scrollTop)) - at)).toBeLessThanOrEqual(2);
    expect(await gap()).toBeGreaterThan(200);
    await expect(jump).toBeVisible();

    // The button goes to the end and the thread follows again.
    await jump.click();
    await expect(jump).toBeHidden();
    await expect.poll(gap).toBeLessThanOrEqual(2);
    await app.send(script([{ say: "tail ".repeat(200) }], "third"), id);
    await app.idle(id, 4);
    await expect.poll(gap).toBeLessThanOrEqual(2);

    // Scrolling back down by hand also resumes following.
    await thread.hover();
    await app.page.mouse.wheel(0, -600);
    await expect(jump).toBeVisible();
    await app.page.mouse.wheel(0, 5000);
    await expect(jump).toBeHidden();
  });
});
