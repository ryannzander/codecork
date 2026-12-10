/**
 * The message box and what sits in it: drafts, earlier messages, @-mentions of files, attached images,
 * the model and effort picker, the permission modes (with plan mode's "Build it"), and the context ring.
 * What the CLI was really started with is read from the fake CLI's log.
 */
import { AppServer, expect, script, test, type AppPage } from "./harness";

/** A 1×1 PNG. */
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

const modelChip = (app: AppPage, chat: string) => app.chat(chat).locator(".composer .chip:not(.perm)");
const permChip = (app: AppPage, chat: string) => app.chat(chat).locator(".composer .chip.perm");

async function pickModel(app: AppPage, chat: string, name: string, effort?: string): Promise<void> {
  await modelChip(app, chat).click();
  const menu = app.page.locator(".model-menu");
  await expect(menu).toBeVisible();
  const row = menu.locator(".item", { has: app.page.locator(".label", { hasText: new RegExp(`^${name.replace(".", "\\.")}(retiring)?$`) }) });
  if ((await row.count()) === 0) await menu.locator(".older-toggle").click();
  await row.click();
  await expect(row).toHaveClass(/\bon\b/);
  if (effort) {
    await menu.locator(".seg button", { hasText: new RegExp(`^${effort}$`) }).click();
    await expect(menu.locator(".seg button.on")).toHaveText(effort);
  }
  await app.page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
}

test.describe("message box", () => {
  test("each chat keeps its own unsent text, across tabs and a reload", async ({ app }) => {
    const first = await app.send("FAKE:chat-plain hi");
    await app.idle(first);
    await app.composer(first).fill("draft for the first chat");
    await app.press("mod+shift+n");
    await expect.poll(async () => (await app.snap()).groups.filter((g) => g.active.startsWith("chat:")).length).toBe(2);
    const second = await app.chatId();
    await expect(app.composer(second)).toHaveValue("");
    await app.composer(second).fill("draft for the second");
    await expect(app.composer(first)).toHaveValue("draft for the first chat");
    await app.page.waitForTimeout(700);
    await app.reload();
    await expect(app.composer(first)).toHaveValue("draft for the first chat");
    await expect(app.composer(second)).toHaveValue("draft for the second");
    // Sending clears the draft for good.
    await app.composer(second).press("Enter");
    await app.idle(second);
    await app.page.waitForTimeout(300);
    await app.reload();
    await expect(app.composer(second)).toHaveValue("");
    await expect(app.composer(first)).toHaveValue("draft for the first chat");
  });

  test("a draft typed a moment before the window closes is not lost", async ({ app }) => {
    const chat = await app.chatId();
    await app.composer(chat).fill("typed and gone at once");
    // No waiting: the window goes away straight after the last key.
    await app.reload();
    await expect(app.composer(chat)).toHaveValue("typed and gone at once");
  });

  test("the up and down arrows walk through earlier messages from an empty box", async ({ app }) => {
    const chat = await app.chatId();
    const box = app.composer(chat);
    for (const text of ["FAKE:chat-plain first", "FAKE:chat-plain second", "FAKE:chat-plain third"]) {
      await app.send(text);
      await expect(app.chat(chat).locator(".user").last()).toHaveText(text);
    }
    await app.idle(chat, 3);
    await box.press("ArrowUp");
    await expect(box).toHaveValue("FAKE:chat-plain third");
    // One press per message, in both directions.
    await box.press("ArrowUp");
    await expect(box).toHaveValue("FAKE:chat-plain second");
    await box.press("ArrowUp");
    await expect(box).toHaveValue("FAKE:chat-plain first");
    await box.press("ArrowUp");
    await expect(box).toHaveValue("FAKE:chat-plain first");
    await box.press("ArrowDown");
    await expect(box).toHaveValue("FAKE:chat-plain second");
    await box.press("ArrowDown");
    await expect(box).toHaveValue("FAKE:chat-plain third");
    await box.press("ArrowDown");
    await expect(box).toHaveValue("");
    await box.press("ArrowDown");
    await expect(box).toHaveValue("");
    // A recalled message can be sent again as it is.
    await box.press("ArrowUp");
    await expect(app.chat(chat).locator(".send")).toBeEnabled();
    await box.press("ArrowDown");
    // With something typed the arrows are just arrows.
    await box.fill("my own text");
    await box.press("ArrowUp");
    await expect(box).toHaveValue("my own text");
    // Nothing above was sent by walking around.
    await expect(app.chat(chat).locator(".user")).toHaveCount(3);
  });

  test("@ lists the project's files, the keyboard picks one, and the agent is told which file is meant", async ({ app, server }) => {
    const chat = await app.chatId();
    const box = app.composer(chat);
    await box.pressSequentially("look at @");
    const list = app.page.locator(".menu.mention");
    await expect(list).toBeVisible();
    expect(await list.locator(".item").count()).toBeGreaterThan(3);
    await box.pressSequentially("form");
    await expect(list.locator(".item").first().locator(".label")).toHaveText("format.ts");
    await expect(list.locator(".item.on")).toHaveCount(1);
    await box.press("Enter");
    await expect(list).toHaveCount(0);
    await expect(box).toHaveValue("look at @lib/format.ts ");
    await expect(box).toBeFocused();
    // Enter picked the file; it did not send the message.
    await expect(app.chat(chat).locator(".user")).toHaveCount(0);

    // Arrow keys move through the list, Escape puts it away without touching the text, a click picks too.
    await box.pressSequentially("and @car");
    await expect(list.locator(".item").first().locator(".label")).toHaveText("card.tsx");
    await box.press("ArrowDown");
    await box.press("ArrowUp");
    await expect(list.locator(".item").first()).toHaveClass(/\bon\b/);
    await box.press("Escape");
    await expect(list).toHaveCount(0);
    await expect(box).toHaveValue("look at @lib/format.ts and @car");
    await box.pressSequentially("d");
    await expect(list).toBeVisible();
    await list.locator(".item").first().click();
    await expect(box).toHaveValue("look at @lib/format.ts and @components/card.tsx ");
    await expect(box).toBeFocused();

    await box.pressSequentially(script([{ say: "{input}" }]), { delay: 0 });
    await box.press("Enter");
    await app.idle(chat);
    const got = server.fake().filter((r) => r.event === "user").pop()?.text ?? "";
    expect(got).toContain("lib/format.ts");
    expect(got).toContain("components/card.tsx");
    expect(got).toMatch(/pointed at these files: lib\/format\.ts, components\/card\.tsx/);
  });

  test("an @ that matches nothing shows no list and gets in nobody's way", async ({ app }) => {
    const chat = await app.chatId();
    const box = app.composer(chat);
    await box.pressSequentially("mail me @qqqqzzzz");
    await expect(app.page.locator(".menu.mention")).toHaveCount(0);
    await box.pressSequentially(" FAKE:chat-plain");
    await box.press("Enter");
    await app.idle(chat);
    await expect(app.chat(chat).locator(".user")).toContainText("@qqqqzzzz");
  });

  test("images can be attached, removed and sent; pasted ones too", async ({ app, server }) => {
    const chat = await app.chatId();
    const pane = app.chat(chat);
    const input = pane.locator(".composer input[type=file]");
    await input.setInputFiles([
      { name: "one.png", mimeType: "image/png", buffer: PNG },
      { name: "two.png", mimeType: "image/png", buffer: PNG },
      { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("not an image") },
    ]);
    const thumbs = pane.locator(".thumbs .thumb");
    await expect(thumbs).toHaveCount(2);
    // An image alone is enough to send.
    await expect(pane.locator(".send")).toBeEnabled();
    await thumbs.first().hover();
    await thumbs.first().locator("button").click();
    await expect(thumbs).toHaveCount(1);
    // The keyboard can remove one too, and lands back in the message.
    await input.setInputFiles([{ name: "three.png", mimeType: "image/png", buffer: PNG }]);
    await expect(thumbs).toHaveCount(2);
    await thumbs.last().locator("button").focus();
    await expect(thumbs.last().locator("button")).toHaveCSS("opacity", "1");
    await app.page.keyboard.press("Enter");
    await expect(thumbs).toHaveCount(1);
    await expect(app.composer(chat)).toBeFocused();

    // Paste an image from the clipboard into the box.
    await app.composer(chat).focus();
    await app.page.evaluate((b64) => {
      const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
      const data = new DataTransfer();
      data.items.add(new File([bytes], "pasted.png", { type: "image/png" }));
      document.activeElement!.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
    }, PNG.toString("base64"));
    await expect(thumbs).toHaveCount(2);
    // Pasting plain text is still just text.
    await app.composer(chat).fill("FAKE:chat-plain what is in these?");
    await app.composer(chat).press("Enter");
    await expect(thumbs).toHaveCount(0);
    await expect(pane.locator(".user .imgs")).toHaveText("2 images");
    await app.idle(chat);
    const got = server.fake().filter((r) => r.event === "user").pop();
    expect(got?.images).toBe(2);
  });

  test("too many or too large images are refused with a reason", async ({ app }) => {
    const chat = await app.chatId();
    const pane = app.chat(chat);
    const input = pane.locator(".composer input[type=file]");
    await input.setInputFiles(Array.from({ length: 8 }, (_v, i) => ({ name: `p${i}.png`, mimeType: "image/png", buffer: PNG })));
    await expect(pane.locator(".thumbs .thumb")).toHaveCount(6);
    await expect(app.page.locator(".toast.bad", { hasText: "Up to 6 images" })).toBeVisible();
    await pane.locator(".thumbs .thumb").first().hover();
    await pane.locator(".thumbs .thumb button").first().click();
    await input.setInputFiles([{ name: "huge.png", mimeType: "image/png", buffer: Buffer.alloc(5_200_000, 1) }]);
    await expect(app.page.locator(".toast.bad", { hasText: "huge.png is too large" })).toBeVisible();
    await expect(pane.locator(".thumbs .thumb")).toHaveCount(5);
  });
});

test.describe("model and effort", () => {
  test("the picker lists the current models, hides the older ones until asked, and marks the one in use", async ({ app }) => {
    const chat = await app.chatId();
    await expect(modelChip(app, chat)).toHaveText("Sonnet 5.5 · Medium");
    await modelChip(app, chat).click();
    const menu = app.page.locator(".model-menu");
    await expect(menu.locator(".menu:not(.older) .item .label")).toHaveText(["Fable 5.2", "Opus 5.5", "Sonnet 5.5", "Haiku 5.5"]);
    await expect(menu.locator(".item.on .label")).toHaveText("Sonnet 5.5");
    await expect(menu.locator(".menu.older")).toHaveCount(0);
    const toggle = menu.locator(".older-toggle");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(menu.locator(".menu.older .item")).toHaveCount(10);
    await expect(menu.locator(".menu.older .item", { hasText: "Opus 4.5" }).locator("em")).toHaveText("retiring");
    await toggle.click();
    await expect(menu.locator(".menu.older")).toHaveCount(0);
    await app.page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
  });

  test("each model offers only the effort levels it accepts", async ({ app }) => {
    const chat = await app.chatId();
    await modelChip(app, chat).click();
    const menu = app.page.locator(".model-menu");
    const levels = menu.locator(".seg button");
    await expect(levels).toHaveText(["Low", "Medium", "High", "Extra high", "Max"]);
    await levels.filter({ hasText: "Extra high" }).click();
    await expect(modelChip(app, chat)).toHaveText("Sonnet 5.5 · Extra high");
    await menu.locator(".older-toggle").click();

    await menu.locator(".item", { hasText: "Opus 4.6" }).click();
    await expect(levels).toHaveText(["Low", "Medium", "High", "Max"]);
    // Extra high does not exist here: the nearest level below it is used, and shown.
    await expect(menu.locator(".seg button.on")).toHaveText("High");
    await expect(modelChip(app, chat)).toHaveText("Opus 4.6 · High");

    await menu.locator(".item", { hasText: "Opus 4.5" }).click();
    await expect(levels).toHaveText(["Low", "Medium", "High"]);

    await menu.locator(".item", { hasText: "Haiku 4.5" }).click();
    await expect(levels).toHaveCount(0);
    await expect(menu.locator(".effort-none")).toHaveText("Haiku 4.5 has no effort setting.");
    await expect(modelChip(app, chat)).toHaveText("Haiku 4.5");

    // With the older models unfolded everything is still inside the window, the effort levels included.
    const edge = await app.page.evaluate(() => {
      const r = document.querySelector(".popover")!.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, height: innerHeight };
    });
    expect(edge.top).toBeGreaterThanOrEqual(0);
    expect(edge.bottom).toBeLessThanOrEqual(edge.height);
    await expect(menu.locator(".effort")).toBeInViewport({ ratio: 1 });

    await menu.locator(".item", { hasText: "Fable 5.2" }).click();
    await expect(levels).toHaveCount(5);
    await expect(menu.locator(".effort-hint")).toHaveText(/\w+/);
    await app.page.keyboard.press("Escape");
  });

  test("the model and effort chosen in a chat are what the CLI is started with", async ({ app, server }) => {
    const chat = await app.chatId();
    await pickModel(app, chat, "Opus 5.5", "High");
    await expect(modelChip(app, chat)).toHaveText("Opus 5.5 · High");
    await app.send(script([{ say: "model={model} effort={effort}" }], "first-probe"));
    await app.idle(chat);
    await expect(app.chat(chat).locator(".agent .md")).toHaveText("model=claude-opus-5-5 effort=high");
    const started = server.fakeFor("first-probe");
    expect(AppServer.flag(started, "--model")).toBe("claude-opus-5-5");
    expect(AppServer.flag(started, "--effort")).toBe("high");

    // Changing it mid-chat applies from the next message, in the same conversation.
    await pickModel(app, chat, "Haiku 4.5");
    await app.send(script([{ say: "model={model} effort={effort} resumed={resumed}" }], "second-probe"));
    await app.idle(chat, 2);
    const next = server.fakeFor("second-probe");
    expect(AppServer.flag(next, "--model")).toBe("claude-haiku-4-5");
    // A model without effort levels is not given one.
    expect(next?.args).not.toContain("--effort");
    expect(next?.pid).not.toBe(started?.pid);
    await expect(app.chat(chat).locator(".agent .md").last()).toHaveText("model=claude-haiku-4-5 effort=undefined resumed=true");
  });

  test("the choice belongs to the chat, becomes the default for new chats, and survives a reload", async ({ app, server }) => {
    const first = await app.send("FAKE:chat-plain hello");
    await app.idle(first);
    await pickModel(app, first, "Fable 5.2", "Max");
    await app.press("mod+shift+n");
    await expect.poll(async () => (await app.snap()).groups.filter((g) => g.active.startsWith("chat:")).length).toBe(2);
    const second = await app.chatId();
    // A new chat starts from what was last chosen…
    await expect(modelChip(app, second)).toHaveText("Fable 5.2 · Max");
    // …and can go its own way without changing the first.
    await pickModel(app, second, "Haiku 5.5", "Low");
    await expect(modelChip(app, second)).toHaveText("Haiku 5.5 · Low");
    await expect(modelChip(app, first)).toHaveText("Fable 5.2 · Max");

    await app.send(script([{ say: "A {model} {effort}" }], "probe-a"), first);
    await app.send(script([{ say: "B {model} {effort}" }], "probe-b"), second);
    await app.idle(first, 2);
    await app.idle(second);
    expect(AppServer.flag(server.fakeFor("probe-a"), "--model")).toBe("claude-fable-5-2");
    expect(AppServer.flag(server.fakeFor("probe-a"), "--effort")).toBe("max");
    expect(AppServer.flag(server.fakeFor("probe-b"), "--model")).toBe("claude-haiku-5-5");
    expect(AppServer.flag(server.fakeFor("probe-b"), "--effort")).toBe("low");

    await app.page.waitForTimeout(250);
    await app.reload();
    await expect(modelChip(app, first)).toHaveText("Fable 5.2 · Max");
    await expect(modelChip(app, second)).toHaveText("Haiku 5.5 · Low");
    expect((await server.state()).settings.model).toBe("claude-haiku-5-5");
  });

  test("the picker works from the keyboard and gives the keyboard back", async ({ app }) => {
    const chat = await app.chatId();
    await modelChip(app, chat).focus();
    await app.page.keyboard.press("Enter");
    const menu = app.page.locator(".model-menu");
    await expect(menu).toBeVisible();
    // The model in use has the keyboard; arrows move, Enter chooses, and the list stays under the fingers.
    await expect(menu.locator(".item.on")).toBeFocused();
    await app.page.keyboard.press("ArrowUp");
    await app.page.keyboard.press("Enter");
    await expect(menu.locator(".item.on .label")).toHaveText("Opus 5.5");
    await expect(menu.locator(".item.on")).toBeFocused();
    await app.page.keyboard.press("End");
    await expect(menu.locator(".seg button").last()).toBeFocused();
    await app.page.keyboard.press("ArrowLeft");
    await app.page.keyboard.press("Enter");
    await expect(menu.locator(".seg button.on")).toHaveText("Extra high");
    await expect(menu.locator(".seg button.on")).toBeFocused();
    await app.page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(modelChip(app, chat)).toHaveText("Opus 5.5 · Extra high");
    await expect(modelChip(app, chat)).toBeFocused();
  });
});

test.describe("permission modes", () => {
  test("the menu lists the four modes with what each means, and marks the one in use", async ({ app }) => {
    const chat = await app.chatId();
    await expect(permChip(app, chat)).toHaveText("Ask first");
    await permChip(app, chat).click();
    const items = app.page.locator(".menu .item");
    await expect(items.locator(".label")).toHaveText(["Ask first", "Auto", "Full access", "Plan only"]);
    for (let i = 0; i < 4; i++) await expect(items.nth(i).locator(".detail")).toHaveText(/\w+ \w+/);
    await expect(app.page.locator(".menu .item .tick")).toHaveCount(1);
    await expect(items.filter({ has: app.page.locator(".tick") }).locator(".label")).toHaveText("Ask first");
    // Arrow keys and Enter choose; then typing goes on where it was.
    await app.page.keyboard.press("ArrowDown");
    await app.page.keyboard.press("Enter");
    await expect(app.page.locator(".menu")).toHaveCount(0);
    await expect(permChip(app, chat)).toHaveText("Auto");
    await expect(permChip(app, chat)).toHaveClass(/perm-auto/);
    await expect(app.composer(chat)).toBeFocused();
  });

  test("ask first asks about every command, auto only about risky ones, full access about none", async ({ app, server }) => {
    const chat = await app.chatId();
    const pane = app.chat(chat);
    const choose = async (label: string): Promise<void> => {
      await permChip(app, chat).click();
      await app.page.locator(".menu .item", { has: app.page.locator(".label", { hasText: new RegExp(`^${label}$`) }) }).click();
      await expect(permChip(app, chat)).toHaveText(label);
    };

    await choose("Auto");
    await app.send(script([{ bash: "ls -la", output: "files" }, { say: "listed {log}" }], "auto-safe"));
    await app.idle(chat);
    await expect(pane.locator(".ask")).toHaveCount(0);
    await expect(pane.locator(".agent .md").last()).toContainText("Bash:allow");

    await app.send(script([{ bash: "rm -rf /", output: "oops" }, { say: "after {log}" }], "auto-risky"));
    await expect(pane.locator(".ask.pending")).toHaveCount(1);
    await expect(pane.locator(".ask.pending .ask-detail")).toContainText("rm -rf /");
    await pane.locator(".ask.pending button", { hasText: "Deny" }).click();
    await app.idle(chat, 2);
    await expect(pane.locator(".agent .md").last()).toContainText("Bash:deny");

    await choose("Full access");
    await expect(permChip(app, chat)).toHaveClass(/perm-full/);
    await app.send(script([{ bash: "ls", output: "x" }, { say: "full {log}" }], "full-probe"));
    await app.idle(chat, 3);
    await expect(pane.locator(".ask")).toHaveCount(1);
    expect(AppServer.flag(server.fakeFor("full-probe"), "--allowedTools") ?? server.fakeFor("full-probe")?.args?.join(" ")).toContain("Bash");

    await choose("Ask first");
    await app.send(script([{ bash: "ls", output: "x" }, { say: "ask {log}" }], "ask-probe"));
    await expect(pane.locator(".ask.pending")).toHaveCount(1);
    await pane.locator(".ask.pending button", { hasText: /^Allow$/ }).click();
    await app.idle(chat, 4);
    expect((await server.state()).settings.permission).toBe("ask");
  });

  test("plan only proposes, then Build it switches to building and goes ahead", async ({ app, server }) => {
    const chat = await app.chatId();
    const pane = app.chat(chat);
    await permChip(app, chat).click();
    await app.page.locator(".menu .item", { hasText: "Plan only" }).click();
    await expect(permChip(app, chat)).toHaveClass(/perm-plan/);
    await app.send(script([{ say: "1. Read the page\n2. Change the title" }], "plan-probe"));
    await app.idle(chat);
    // The CLI was started without the tools that change things, and was told to plan only.
    const planner = server.fakeFor("plan-probe");
    expect(AppServer.flag(planner, "--disallowedTools")).toContain("Bash");
    const sent = server.fake().filter((r) => r.event === "user" && r.text?.includes("plan-probe")).pop()?.text ?? "";
    expect(sent).toMatch(/plan only/i);
    // What the person typed is shown as they typed it, without that note.
    await expect(pane.locator(".user")).not.toContainText(/plan only for this message/i);

    const cta = pane.locator(".plan-cta");
    await expect(cta).toBeVisible();
    await expect(cta.locator("button")).toHaveText(["Build it", "Build on auto"]);
    await cta.locator("button", { hasText: "Build it" }).click();
    await expect(pane.locator(".user").last()).toHaveText("Go ahead and build this plan.");
    await expect(permChip(app, chat)).toHaveText("Ask first");
    await expect(cta).toHaveCount(0);
    await app.idle(chat, 2);
    const builder = server.fake().filter((r) => r.event === "user" && r.text?.includes("Go ahead and build this plan.")).pop();
    const builderStart = server.fake().find((r) => r.event === "start" && r.pid === builder?.pid);
    expect(AppServer.flag(builderStart, "--disallowedTools")).not.toContain("Bash");
    expect(builder?.pid).not.toBe(planner?.pid);
    // Building is no longer planning: no second offer.
    await expect(pane.locator(".plan-cta")).toHaveCount(0);
  });
});

test.describe("context ring", () => {
  test("the ring appears after the first reply and opens the numbers behind it", async ({ app }) => {
    const chat = await app.chatId();
    const pane = app.chat(chat);
    const ring = pane.locator(".composer .ring");
    await expect(ring).toBeHidden();
    await app.send(script([{ usage: { input_tokens: 48_000, cache_creation_input_tokens: 20_000, cache_read_input_tokens: 70_000, output_tokens: 2_000 } }, { window: 200_000 }, { cost: 0.42 }, { say: "a long answer" }]));
    await app.idle(chat);
    await expect(ring).toBeVisible();
    await expect(ring).toHaveAttribute("aria-label", /\d+%/);
    await ring.click();
    const usage = app.page.locator(".popover .usage");
    await expect(usage).toBeVisible();
    await expect(usage.locator(".usage-head b")).toHaveText("70%");
    await expect(usage.locator(".usage-sub")).toHaveText("140k of 200k tokens");
    await expect(usage.locator(".usage-row")).toHaveText(["Read from cache70k", "Written to cache20k", "New input48k", "Output2k"]);
    await expect(usage.locator(".usage-foot")).toHaveText("1 reply · about $0.42 at list prices");
    // Past 60% there is a word of advice, and the meter warms up.
    await expect(usage.locator(".usage-tip")).toBeVisible();
    await expect(usage.locator(".usage-meter i")).toHaveClass(/warm/);
    await app.page.keyboard.press("Escape");
    await expect(usage).toHaveCount(0);

    // A second reply adds up.
    await app.send(script([{ usage: { input_tokens: 1_000, cache_creation_input_tokens: 0, cache_read_input_tokens: 185_000, output_tokens: 500 } }, { window: 200_000 }, { cost: 0.5 }, { say: "more" }]));
    await app.idle(chat, 2);
    await ring.click();
    await expect(usage.locator(".usage-head b")).toHaveText("93%");
    await expect(usage.locator(".usage-meter i")).toHaveClass(/hot/);
    await expect(usage.locator(".usage-foot")).toContainText("2 replies");
    await app.page.keyboard.press("Escape");
  });

  test("a small chat shows a small number, and each chat has its own", async ({ app }) => {
    const first = await app.send(script([{ usage: { input_tokens: 100, cache_creation_input_tokens: 0, cache_read_input_tokens: 1_900, output_tokens: 10 } }, { window: 200_000 }, { say: "tiny" }]));
    await app.idle(first);
    await app.chat(first).locator(".composer .ring").click();
    await expect(app.page.locator(".usage .usage-head b")).toHaveText("1.0%");
    await expect(app.page.locator(".usage .usage-tip")).toHaveCount(0);
    await app.page.keyboard.press("Escape");
    await app.press("mod+shift+n");
    await expect.poll(async () => (await app.snap()).groups.filter((g) => g.active.startsWith("chat:")).length).toBe(2);
    const second = await app.chatId();
    await expect(app.chat(second).locator(".composer .ring")).toBeHidden();
    await expect(app.chat(first).locator(".composer .ring")).toBeVisible();
  });
});
