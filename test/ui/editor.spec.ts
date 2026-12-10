/** The file viewer keeps your place: hiding a file behind another tab, closing it, or switching layouts does not send it back to the top. */
import * as fs from "node:fs";
import * as path from "node:path";
import { expect, makeProject, test, DEMO_FILES, type AppPage } from "./harness";

const LONG = Array.from({ length: 400 }, (_, i) => `export const line${i + 1} = ${i + 1};`).join("\n") + "\n";

async function openFile(app: AppPage, name: string): Promise<void> {
  await app.press("mod+p");
  await app.page.keyboard.type(name);
  // The list of files arrives a moment after the typing.
  await expect(app.page.getByText(name, { exact: true }).last()).toBeVisible();
  await app.page.keyboard.press("Enter");
}

const scroller = (app: AppPage, file: string) => app.pane(`file:${file}`).locator(".cm-scroller");
const top = (app: AppPage, file: string): Promise<number> => scroller(app, file).evaluate((el) => Math.round(el.scrollTop));
/** The first whole line showing at the top of the viewer. */
const firstLine = (app: AppPage, file: string): Promise<string> =>
  app.pane(`file:${file}`).evaluate((pane) => {
    const box = pane.querySelector(".cm-scroller")!.getBoundingClientRect();
    const line = [...pane.querySelectorAll(".cm-line")].find((l) => l.getBoundingClientRect().top >= box.top - 1);
    return line?.textContent ?? "";
  });

test.describe("the file viewer keeps your place", () => {
  test("behind another tab, after closing and reopening, and across a layout change", async ({ launch }) => {
    const project = makeProject("demo", { ...DEMO_FILES, "lib/long.ts": LONG, "lib/other.ts": LONG.replace(/line/g, "other") });
    const { app } = await launch({ project });
    const page = app.page;

    await openFile(app, "long.ts");
    await expect(app.tab("file:lib/long.ts")).toBeVisible();
    await expect(scroller(app, "lib/long.ts")).toBeVisible();
    await scroller(app, "lib/long.ts").evaluate((el) => el.scrollTo(0, 4000));
    await expect.poll(() => top(app, "lib/long.ts")).toBeGreaterThan(3500);
    const where = await firstLine(app, "lib/long.ts");
    expect(where).toMatch(/^export const line\d+/);

    // Another file in front of it, then back.
    await openFile(app, "other.ts");
    await expect(scroller(app, "lib/other.ts")).toBeVisible();
    await app.tab("file:lib/long.ts").click();
    await expect(scroller(app, "lib/long.ts")).toBeVisible();
    await expect.poll(() => firstLine(app, "lib/long.ts")).toBe(where);

    // The same after it has sat hidden while the other file was scrolled and the window did other things.
    await app.tab("file:lib/other.ts").click();
    await scroller(app, "lib/other.ts").evaluate((el) => el.scrollTo(0, 1500));
    await app.press("mod+j");
    // The terminal arrives a moment after its shortcut and takes the keyboard when it does: let it, then go back.
    await expect(app.page.locator('.dock .tab[data-pane^="term:"]')).toHaveCount(1);
    await app.tab("file:lib/long.ts").click();
    await expect.poll(() => firstLine(app, "lib/long.ts")).toBe(where);

    // Closed while it is in front, and opened again.
    await app.press("mod+w");
    await expect(app.tab("file:lib/long.ts")).toHaveCount(0);
    await openFile(app, "long.ts");
    await expect(scroller(app, "lib/long.ts")).toBeVisible();
    await expect.poll(() => firstLine(app, "lib/long.ts")).toBe(where);

    // Closed while it is hidden behind the other file, and opened again.
    await app.tab("file:lib/other.ts").click();
    await expect(scroller(app, "lib/other.ts")).toBeVisible();
    await app.tab("file:lib/long.ts").locator(".tab-x").click();
    await expect(app.tab("file:lib/long.ts")).toHaveCount(0);
    await openFile(app, "long.ts");
    await expect(scroller(app, "lib/long.ts")).toBeVisible();
    await expect.poll(() => firstLine(app, "lib/long.ts")).toBe(where);

    // A reload of the window: the tab comes back where it was. (As in the layout tests, the pause lets the last
    // change be saved: a reload sooner than a person can manage races the request that carries it.)
    await app.page.waitForTimeout(300);
    await app.reload();
    await app.tab("file:lib/long.ts").click();
    await expect(scroller(app, "lib/long.ts")).toBeVisible();
    await expect.poll(() => firstLine(app, "lib/long.ts")).toBe(where);
    expect(fs.existsSync(path.join(project, "lib/long.ts"))).toBe(true);
    void page;
  });
});
