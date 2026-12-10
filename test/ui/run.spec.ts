/**
 * The preview of a project of any kind, as a person meets it: the first look at a command before it runs, the
 * Run settings, the calm state for a project with nothing to show, and a plain folder of pages that previews
 * by itself and can be edited by pointing at it.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { expect, makeProject, script, test, until, type AppPage } from "./harness";

/** A web server for a Run setting to start. */
const SERVER = `
const http = require("http");
const server = http.createServer((req, res) => { res.writeHead(200, { "content-type": "text/html" }); res.end("<html><head></head><body><h1>custom " + (process.env.GREETING ?? "") + "</h1></body></html>"); });
server.listen(Number(process.argv[2]), "127.0.0.1", () => console.log("listening on http://localhost:" + server.address().port));
`;
const PKG = `{\n  "name": "demo",\n  "private": true,\n  "scripts": {\n    "dev": "serve-the-demo"\n  },\n  "dependencies": {\n    "left-pad": "1.3.0"\n  }\n}\n`;
const IGNORE = "node_modules\n.npm-log\n.dev-pid\n";

const preview = (app: AppPage) => app.pane("preview");
const framed = (app: AppPage) => preview(app).frameLocator("iframe");
const ran = (dir: string): boolean => fs.existsSync(path.join(dir, ".npm-log"));

/** Text against what is behind it, as a contrast ratio. Run in the page. */
function contrastOf(el: Element): number {
  const lum = (rgb: number[]): number => {
    const [r, g, b] = rgb.map((v) => {
      const c = v / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const parse = (s: string): number[] => (s.match(/[\d.]+/g) ?? []).map(Number);
  const fg = parse(getComputedStyle(el).color);
  let bg = [0, 0, 0, 0];
  for (let n: Element | null = el; n; n = n.parentElement) {
    const c = parse(getComputedStyle(n).backgroundColor);
    if (c.length >= 3 && (c[3] ?? 1) > 0.5) {
      bg = c;
      break;
    }
  }
  const [a, b] = [lum(fg), lum(bg)];
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}

test.describe("a command found in a folder", () => {
  test("is shown before it ever runs, runs with one press of Run, and is not asked about again", async ({ launch }) => {
    const { app, server } = await launch({ askRun: true, project: makeProject("found", { "package.json": PKG, ".gitignore": IGNORE }) });
    const card = preview(app).getByRole("group", { name: "Start the preview" });
    await expect(card).toBeVisible();
    await expect(card).toContainText("Start the preview?");
    await expect(card).toContainText("Nothing has run yet");
    // Exactly what would be started: the install, then the command.
    await expect(card.locator(".run-what")).toContainText("npm install");
    await expect(card.locator(".run-what")).toContainText("npm run dev");
    for (const name of ["No preview", "Change…", "Run"]) await expect(card.getByRole("button", { name, exact: true })).toBeVisible();
    expect((await server.state()).preview.state).toBe("off");
    // A chat works meanwhile, and still nothing of the project's has been started.
    const chat = await app.send(script([{ say: "hello there" }]));
    await app.idle(chat);
    expect(ran(server.project)).toBe(false);

    // By keyboard: Run is a button like any other.
    await card.getByRole("button", { name: "Run", exact: true }).focus();
    await app.page.keyboard.press("Enter");
    await expect(framed(app).locator("body")).toHaveText("dev", { timeout: 15_000 });
    await expect(card).toHaveCount(0);
    expect(ran(server.project)).toBe(true);

    // Known now: a new window, and a new run of the app, start it without a question.
    await app.page.goto("about:blank");
    await server.stop();
    fs.rmSync(path.join(server.project, ".npm-log"));
    await server.restart();
    await app.open();
    await expect(framed(app).locator("body")).toHaveText("dev", { timeout: 15_000 });
    await expect(preview(app).getByRole("group", { name: "Start the preview" })).toHaveCount(0);
  });

  test("can be changed first: a setting that cannot be used is refused in place, a typed one is saved and run", async ({ launch }) => {
    const project = makeProject("custom", { "package.json": PKG, "server.js": SERVER, ".gitignore": IGNORE });
    const { app } = await launch({ askRun: true, project });
    const page = app.page;
    const card = preview(app).getByRole("group", { name: "Start the preview" });
    const change = card.getByRole("button", { name: "Change…" });
    await change.click();
    const dialog = page.getByRole("dialog", { name: "Run settings" });
    await expect(dialog).toBeVisible();
    // It opens on what was found, with the keyboard in the first field.
    const command = dialog.getByLabel("Command", { exact: true });
    await expect(command).toHaveValue("npm run dev");
    await expect(command).toBeFocused();
    await expect(dialog.getByLabel("Install command")).toHaveValue("npm install");

    // An address somewhere else is refused, and says why, without closing anything or starting anything.
    await dialog.getByLabel("Address").fill("http://example.com:3000");
    await dialog.getByRole("button", { name: "Save and run" }).click();
    await expect(dialog.getByRole("alert")).toHaveText("Use an address on this computer, like http://localhost:3000");
    await dialog.getByLabel("Environment variables").fill("not a variable");
    await dialog.getByRole("button", { name: "Save and run" }).click();
    await expect(dialog.getByRole("alert")).toContainText("is not NAME=value");
    expect(ran(project)).toBe(false);

    // Tab stays inside the dialog; Escape closes it and hands the keyboard back.
    for (let i = 0; i < 14; i++) {
      await page.keyboard.press("Tab");
      expect(await page.evaluate(() => !!document.activeElement?.closest(".run-dialog"))).toBe(true);
    }
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(change).toBeFocused();
    await expect(card).toBeVisible();

    // A command of the user's own, with a variable. Enter in a field saves.
    await change.click();
    await dialog.getByLabel("Command", { exact: true }).fill("node server.js $PORT");
    await dialog.getByLabel("Install command").fill("");
    await dialog.getByLabel("Environment variables").fill("GREETING=typed by hand");
    await dialog.getByLabel("Command", { exact: true }).press("Enter");
    await expect(dialog).toHaveCount(0);
    await expect(framed(app).locator("h1")).toHaveText("custom typed by hand", { timeout: 15_000 });
    expect(ran(project)).toBe(false);

    // The same dialog is in the preview's menu from then on, and says what runs.
    await preview(app).getByRole("button", { name: "More" }).click();
    const item = page.getByRole("menuitem", { name: /Run settings/ });
    await expect(item).toContainText("node server.js $PORT");
    await item.click();
    await expect(dialog.getByLabel("Command", { exact: true })).toHaveValue("node server.js $PORT");
    await expect(dialog.getByLabel("Environment variables")).toHaveValue("GREETING=typed by hand");
    // "Fill in from what was found" brings the project's own command back into the fields, without saving.
    await dialog.getByLabel("Fill in from what was found in the project").selectOption({ index: 1 });
    await expect(dialog.getByLabel("Command", { exact: true })).toHaveValue("npm run dev");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(framed(app).locator("h1")).toHaveText("custom typed by hand");
  });

  test("with several apps in the project, the user picks which one the preview shows", async ({ launch }) => {
    const app1 = `{ "name": "web", "scripts": { "dev": "serve-web" } }`;
    const project = makeProject("mono", {
      "package.json": `{ "private": true, "workspaces": ["apps/*"] }`,
      "apps/web/package.json": app1,
      "apps/docs/package.json": app1.replace("web", "docs"),
      ".gitignore": IGNORE,
    });
    const { app, server } = await launch({ askRun: true, project });
    expect((await server.state()).project?.path).toBe(project);
    const card = preview(app).getByRole("group", { name: "Start the preview" });
    await expect(card).toContainText("Which app should the preview show?");
    const apps = card.getByRole("radio");
    await expect(apps).toHaveCount(2);
    const docs = card.getByRole("radio", { name: /apps\/docs/ });
    await docs.click();
    await expect(docs).toHaveAttribute("aria-checked", "true");
    await expect(card.locator(".run-what")).toContainText("apps/docs");
    await card.getByRole("button", { name: "Run", exact: true }).click();
    await expect(framed(app).locator("body")).toHaveText("dev", { timeout: 15_000 });
    expect(ran(path.join(project, "apps/docs"))).toBe(true);
    expect(ran(path.join(project, "apps/web"))).toBe(false);
  });
});

test.describe("a project with nothing to preview", () => {
  test("says so once, calmly, in both themes, and everything else works as usual", async ({ launch }) => {
    const project = makeProject("library", { "Cargo.toml": `[package]\nname = "tool"\nversion = "0.1.0"\n\n[lib]\npath = "src/lib.rs"\n`, "src/lib.rs": "pub fn add(a: i32, b: i32) -> i32 { a + b }\n" });
    const { app, server } = await launch({ askRun: true, project });
    const page = app.page;
    const card = preview(app).getByRole("group", { name: "No preview" });
    await expect(card).toContainText("No preview for this project");
    await expect(card).toContainText("Chat, files and the terminal work as usual.");
    const setUp = card.getByRole("button", { name: "Set a run command" });
    await expect(setUp).toBeVisible();

    // Nothing nags: no toast, no warning bar, no error bar, no badge on the tab, no problem reported.
    await expect(page.locator(".toast")).toHaveCount(0);
    for (const bar of [".warnbar", ".errorbar", ".tip"]) await expect(preview(app).locator(`${bar}:visible`)).toHaveCount(0);
    await expect(app.tab("preview").locator(".badge:visible")).toHaveCount(0);
    expect((await server.state()).problem).toBeUndefined();

    // Readable on dark and on light.
    for (const theme of ["dark", "light"]) {
      await server.rpc("app", "settings", { theme });
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      expect(await card.locator(".big").evaluate(contrastOf), `title on ${theme}`).toBeGreaterThan(4.5);
      expect(await card.locator(".small").first().evaluate(contrastOf), `text on ${theme}`).toBeGreaterThan(3);
      expect(await setUp.evaluate(contrastOf), `button on ${theme}`).toBeGreaterThan(3);
    }

    // The agent works here like anywhere else.
    const chat = await app.send(script([{ tool: "edit", args: { path: "src/lib.rs", old_text: "a + b", new_text: "a.wrapping_add(b)" } }, { say: "Changed the sum." }]));
    await app.idle(chat);
    await expect(app.chat(chat)).toContainText("Changed the sum.");
    expect(fs.readFileSync(path.join(project, "src/lib.rs"), "utf8")).toContain("wrapping_add");
    await expect(card).toBeVisible();
    await expect(page.locator(".toast.bad")).toHaveCount(0);

    // Saying "no preview" out loud is remembered; a command can still be set later.
    await setUp.click();
    const dialog = page.getByRole("dialog", { name: "Run settings" });
    await dialog.getByRole("tab", { name: "No preview" }).click();
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(card).toContainText("You turned the preview off here.");

    fs.writeFileSync(path.join(project, "server.js"), SERVER);
    await card.getByRole("button", { name: "Set a run command" }).click();
    await dialog.getByRole("tab", { name: "Command" }).click();
    await dialog.getByLabel("Command", { exact: true }).fill("node server.js $PORT");
    await dialog.getByRole("button", { name: "Save and run" }).click();
    await expect(framed(app).locator("h1")).toHaveText("custom", { timeout: 15_000 });
  });

  test("a command that cannot start says why in plain words, with the log and the settings one click away", async ({ launch }) => {
    const project = makeProject("broken", { "README.md": "# Broken\n" });
    const { app, server } = await launch({ askRun: true, project });
    const page = app.page;
    await preview(app).getByRole("button", { name: "Set a run command" }).click();
    const dialog = page.getByRole("dialog", { name: "Run settings" });
    await dialog.getByLabel("Command", { exact: true }).fill("codecork-no-such-program --port $PORT");
    await dialog.getByRole("button", { name: "Save and run" }).click();
    const veil = preview(app).locator(".veil");
    await expect(veil).toContainText("The preview could not start");
    await expect(veil).toContainText(/codecork-no-such-program.*not found/);
    await expect(veil.getByRole("button", { name: "Show the log" })).toBeVisible();
    await expect(veil.getByRole("button", { name: "Run settings…" })).toBeVisible();
    expect((await server.state()).preview.state).toBe("failed");
  });
});

test.describe("a folder of plain pages", () => {
  const HTML = `<!doctype html>\n<html>\n<head>\n  <link rel="stylesheet" href="style.css">\n</head>\n<body>\n  <h1 class="hero">Plain page</h1>\n  <p>One</p>\n</body>\n</html>\n`;

  test("previews by itself, follows the files as they change, and a selection in it edits the right line", async ({ launch }) => {
    const project = makeProject("plain", { "index.html": HTML, "style.css": "h1 { color: rgb(200, 0, 0); }\n" });
    const { app, server } = await launch({ askRun: true, project });
    const page = app.page;
    const h1 = framed(app).locator("h1");
    // No question first: serving files starts nothing of the project's.
    await expect(h1).toHaveText("Plain page", { timeout: 15_000 });
    await expect(preview(app).getByRole("group", { name: "Start the preview" })).toHaveCount(0);
    // Each element knows where it is written.
    await expect(h1).toHaveAttribute("data-src", "index.html:7:3");

    // A stylesheet change shows without the page starting over.
    const frame = await app.previewFrame();
    await frame.evaluate(() => ((window as unknown as { kept: number }).kept = 1));
    fs.writeFileSync(path.join(project, "style.css"), "h1 { color: rgb(0, 0, 200); }\n");
    await expect.poll(() => h1.evaluate((el) => getComputedStyle(el).color)).toBe("rgb(0, 0, 200)");
    expect(await frame.evaluate(() => (window as unknown as { kept?: number }).kept)).toBe(1);

    // Point at the heading and ask for a change: hold the key, click, type, Enter.
    const box = (await h1.boundingBox())!;
    await page.mouse.move(box.x + 30, box.y + box.height / 2);
    await page.keyboard.down("Alt");
    await page.mouse.down();
    await page.mouse.up();
    await page.keyboard.up("Alt");
    const prompt = script([{ say: `<edit path="index.html">\n<old>Plain page</old>\n<new>Better page</new>\n</edit>` }]);
    await page.keyboard.insertText(prompt);
    await page.keyboard.press("Enter");
    await until(() => fs.readFileSync(path.join(project, "index.html"), "utf8").includes(`<h1 class="hero">Better page</h1>`), "the page's source to change", 15_000);
    // The page reloads by itself and shows it.
    await expect(h1).toHaveText("Better page");
    // What the quick editor was sent names the file and line the stamp gave.
    const sent = server.fake().filter((r) => r.event === "user").map((r) => r.text ?? "").find((t) => t.includes("Circled element"));
    expect(sent).toContain("written at index.html:7:3");
    expect(sent).toContain(`<file path="index.html"`);
  });
});
