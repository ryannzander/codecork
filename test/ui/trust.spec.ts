/** A folder that has never been opened here is asked about before anything in it runs; and the chat list works without a mouse. */
import { expect, makeProject, test } from "./harness";

test.describe("a folder never opened before", () => {
  test("waits for a yes: Cancel leaves everything as it was, Open opens it, and it is not asked about again", async ({ launch }) => {
    const { app, server } = await launch();
    const page = app.page;
    const other = makeProject("stranger");
    const pick = async (): Promise<void> => {
      await app.press("mod+o");
      const dialog = page.getByRole("dialog", { name: "Open a folder" });
      await dialog.locator("input").fill(other);
      await dialog.getByRole("button", { name: "Open this folder" }).click();
    };
    const question = page.getByRole("alertdialog", { name: "Open this folder?" });

    await pick();
    await expect(question).toBeVisible();
    await expect(question).toContainText("stranger");
    await expect(question).toContainText("Only open folders you trust");
    expect((await server.state()).project?.path).toBe(server.project);
    // An Enter that was meant for something else answers no.
    await expect(question.getByRole("button", { name: "Cancel" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(question).toHaveCount(0);
    await expect(page.locator(".titlebar .project")).toHaveText("demo");
    expect((await server.state()).projects.map((p) => p.path)).not.toContain(other);

    // Escape is a no as well.
    await pick();
    await expect(question).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(question).toHaveCount(0);
    expect((await server.state()).project?.path).toBe(server.project);

    await pick();
    await question.getByRole("button", { name: "Open", exact: true }).click();
    await expect(page.locator(".titlebar .project")).toHaveText("stranger");
    expect((await server.state()).project?.path).toBe(other);

    // Known now: going back and forth asks nothing.
    await server.rpc("app", "openProject", server.project);
    await expect(page.locator(".titlebar .project")).toHaveText("demo");
    expect(await server.rpc("app", "openProject", other)).toEqual({ ok: true });
    await expect(page.locator(".titlebar .project")).toHaveText("stranger");
    await expect(question).toHaveCount(0);
  });
});

test.describe("the folder picker", () => {
  test("a path typed straight away is not replaced when the first listing arrives", async ({ app }) => {
    const page = app.page;
    const typed = "/somewhere/typed/at/once";
    for (let i = 0; i < 8; i++) {
      await app.press("mod+o");
      const input = page.getByRole("dialog", { name: "Open a folder" }).locator("input");
      // No waiting for the listing: the point is to be ahead of it.
      // In one step, as a keystroke is: Playwright's fill selects and then inserts, and a listing that lands
      // between the two would be typed after.
      await input.evaluate((el: HTMLInputElement, text) => {
        el.value = text;
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }, typed);
      await expect(page.locator(".folder-list .row, .folder-list .empty").first()).toBeVisible();
      await expect(input).toHaveValue(typed);
      await page.keyboard.press("Escape");
      await expect(input).toHaveCount(0);
    }
  });
});

test.describe("the chat list without a mouse", () => {
  test("a row keeps the keyboard when the list is redrawn under it", async ({ app }) => {
    const page = app.page;
    const chat = await app.send("stay with me");
    await app.idle(chat);
    const row = page.locator(".rail .row", { hasText: "stay with me" });
    await row.focus();
    // Something else changes the list: here another window renames the chat.
    await app.server.rpc("app", "renameChat", chat, "still with me");
    const renamed = page.locator(".rail .row", { hasText: "still with me" });
    await expect(renamed).toBeVisible();
    await expect(renamed).toBeFocused();
    await page.keyboard.press("F2");
    await expect(page.getByRole("dialog", { name: "Rename chat" })).toBeVisible();
  });

  test("F2 renames the chat in the row, Shift+F10 opens its menu, Delete asks before deleting", async ({ app }) => {
    const page = app.page;
    const chat = await app.send("hello there");
    await app.idle(chat);
    const row = page.locator(".rail .row", { hasText: "hello there" });
    await row.focus();

    await page.keyboard.press("F2");
    const rename = page.getByRole("dialog", { name: "Rename chat" });
    await rename.locator("input").fill("A better name");
    await page.keyboard.press("Enter");
    const renamed = page.locator(".rail .row", { hasText: "A better name" });
    await expect(renamed).toBeVisible();

    await renamed.focus();
    await page.keyboard.press("Shift+F10");
    await expect(page.getByRole("menuitem", { name: "Copy as Markdown" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menuitem", { name: "Copy as Markdown" })).toHaveCount(0);

    await renamed.focus();
    await page.keyboard.press("Delete");
    const sure = page.getByRole("alertdialog", { name: "Delete this chat?" });
    await expect(sure).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(renamed).toBeVisible();
    await renamed.focus();
    await page.keyboard.press("Delete");
    await sure.getByRole("button", { name: "Delete" }).click();
    await expect(renamed).toHaveCount(0);
  });
});
