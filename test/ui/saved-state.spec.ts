import { expect, makeProject, test, DEMO_FILES, type AppPage } from "./harness";

async function openFile(app: AppPage, name: string): Promise<void> {
  await app.press("mod+p");
  await app.page.keyboard.type(name);
  await expect(app.page.getByText(name, { exact: true }).last()).toBeVisible();
  await app.page.keyboard.press("Enter");
  // The editor takes the keyboard when it has loaded: wait for it, or it takes it from the next search.
  await expect(app.pane(`file:lib/${name}`).locator(".cm-scroller")).toBeVisible();
  await expect(app.tab(`file:lib/${name}`)).toHaveClass(/active/);
}

test.describe("saved window state", () => {
  // Saves are spaced out: the first goes at once and the next waits a moment. A reload asks the
  // server for the saved state before the old page is hidden, so the waiting one has to go first.
  test("a change made a moment before a reload is still there after it", async ({ launch }) => {
    const project = makeProject("demo", { ...DEMO_FILES, "lib/one.ts": "export const one = 1;\n", "lib/two.ts": "export const two = 2;\n", "lib/three.ts": "export const three = 3;\n" });
    const { app, server } = await launch({ project });
    await openFile(app, "one.ts");
    await openFile(app, "two.ts");
    await openFile(app, "three.ts");
    await expect.poll(async () => JSON.stringify(await server.boot_())).toContain("file:lib/three.ts");

    // Two changes in the same tick: the second one has to wait its turn. Neither what was saved
    // before them nor the first of them has the second file in front.
    await app.page.evaluate(() => {
      const press = (pane: string): void => {
        const tab = document.querySelector<HTMLElement>(`.dock .tab[data-pane="${pane}"]`)!;
        const box = tab.getBoundingClientRect();
        const at = { bubbles: true, cancelable: true, button: 0, pointerId: 1, clientX: box.left + 20, clientY: box.top + 10 };
        tab.dispatchEvent(new PointerEvent("pointerdown", at));
        tab.dispatchEvent(new PointerEvent("pointerup", at));
      };
      press("file:lib/one.ts");
      press("file:lib/two.ts");
    });
    await expect(app.tab("file:lib/two.ts")).toHaveClass(/active/);
    await app.reload();
    await expect(app.tab("file:lib/two.ts")).toHaveClass(/active/);
    await expect(app.tab("file:lib/one.ts")).not.toHaveClass(/active/);
  });
});
