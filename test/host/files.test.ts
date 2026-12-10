/**
 * The two ways the host touches project files: the editor port the agent's
 * tools write through, and the `files` service behind the tree and the code pane.
 * The rule for both: nothing is read or written outside the open project.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { StaleEditError } from "../../src/core/editor";
import { AppEditor } from "../../src/host/editor";
import { makeProject, sleep, tmp, waitFor } from "../fixtures/harness";
import { TestHost } from "../fixtures/host";
import { fc } from "../fixtures/prop";

const read = (root: string, rel: string): string => fs.readFileSync(path.join(root, rel), "utf8");

/** A snapshot of a folder: every path in it with its content, link target or "dir". */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (at: string): void => {
    for (const e of fs.readdirSync(at, { withFileTypes: true })) {
      const full = path.join(at, e.name);
      const rel = path.relative(dir, full);
      if (e.isSymbolicLink()) out[rel] = `link:${fs.readlinkSync(full)}`;
      else if (e.isDirectory()) {
        out[rel] = "dir";
        walk(full);
      } else out[rel] = fs.readFileSync(full, "latin1");
    }
  };
  walk(dir);
  return out;
}

/** A project with links in it that lead out, the folder they lead to, and the folder holding both. */
function projectWithLinks(): { root: string; outside: string; parent: string } {
  const parent = tmp("codecork-links-");
  const outside = path.join(parent, "outside");
  fs.mkdirSync(path.join(outside, "dir"), { recursive: true });
  fs.writeFileSync(path.join(outside, "secret.txt"), "do not read\n");
  fs.writeFileSync(path.join(outside, "dir", "inner.txt"), "inner\n");
  const root = path.join(parent, "project");
  fs.cpSync(makeProject({ "src/a.ts": "export const a = 1;\n", "notes.md": "# Notes\n" }), root, { recursive: true });
  fs.symlinkSync(outside, path.join(root, "out-dir"));
  fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "out-file"));
  fs.symlinkSync(path.join(outside, "not-there-yet.txt"), path.join(root, "out-dangling"));
  fs.symlinkSync(path.join(root, "src"), path.join(root, "in-dir"));
  fs.symlinkSync(path.join(root, "notes.md"), path.join(root, "in-file"));
  return { root, outside, parent };
}

describe("AppEditor", () => {
  const make = (files: Record<string, string> = {}) => {
    const root = makeProject(files);
    const events: [string, unknown][] = [];
    return { root, events, editor: new AppEditor(root, (name, data) => events.push([name, data])) };
  };

  it("abs keeps paths inside the project and refuses the rest", () => {
    const { root, editor } = make();
    expect(editor.abs("app/page.tsx")).toBe(path.join(root, "app/page.tsx"));
    expect(editor.abs("./app/../app/page.tsx")).toBe(path.join(root, "app/page.tsx"));
    expect(editor.abs("")).toBe(root);
    // Names that only look like a way out.
    expect(editor.abs("..notes.md")).toBe(path.join(root, "..notes.md"));
    expect(editor.abs("a/...")).toBe(path.join(root, "a/..."));
    for (const out of ["..", "../x", "a/../../x", "/etc/passwd", path.join(root, "..", "x"), `${root}-sibling/x`, "a\u0000b"]) expect(editor.abs(out), out).toBeNull();
    expect(editor.abs(path.join(root, "app/page.tsx"))).toBe(path.join(root, "app/page.tsx"));
    fc.assert(
      fc.property(fc.array(fc.constantFrom("..", ".", "a", "b c", "", "/", "\\", "..x", "x..", "~", root), { maxLength: 8 }), fc.constantFrom("/", "//", "\\"), (parts, sep) => {
        const got = editor.abs(parts.join(sep));
        if (got !== null) expect(got === root || got.startsWith(root + path.sep)).toBe(true);
      }),
      { numRuns: 2000 },
    );
  });

  it("reads, creates, edits and removes files, telling the code pane each time", async () => {
    const { root, editor, events } = make({ "a.txt": "one\ntwo\nthree\n" });
    expect(await editor.read("a.txt")).toBe("one\ntwo\nthree\n");
    expect(await editor.exists("a.txt")).toBe(true);
    expect(await editor.exists("app")).toBe(false);
    expect(await editor.exists("nope.txt")).toBe(false);

    await editor.apply("a.txt", { start: 4, end: 7, text: "TWO\n2.5" }, { expect: "two", save: true, animate: false, label: "Edit" });
    expect(read(root, "a.txt")).toBe("one\nTWO\n2.5\nthree\n");
    expect(events.pop()).toEqual(["changed", { file: "a.txt", line: 2, lines: 2, label: "Edit", text: undefined }]);

    await editor.create("deep/er/new.txt", "x\ny");
    expect(read(root, "deep/er/new.txt")).toBe("x\ny");
    expect(events.pop()).toEqual(["changed", { file: "deep/er/new.txt", line: 1, lines: 2, created: true }]);
    // Creating over a file that is there would lose it.
    await expect(editor.create("a.txt", "gone")).rejects.toThrow();
    expect(read(root, "a.txt")).toContain("TWO");

    await editor.remove("deep/er/new.txt");
    expect(fs.existsSync(path.join(root, "deep/er/new.txt"))).toBe(false);
    expect(events.pop()).toEqual(["removed", { file: "deep/er/new.txt" }]);
    await editor.remove("never-there.txt");

    await editor.reveal("a.txt", 3);
    await editor.present("a.txt", 1);
    await editor.highlight("a.txt", 1, 2);
    await editor.showDiff("a.txt", "before");
    editor.status("Working");
    editor.status(null);
    expect(events.slice(-7)).toEqual([
      ["removed", { file: "never-there.txt" }],
      ["reveal", { file: "a.txt", line: 3 }],
      ["present", { file: "a.txt", line: 1 }],
      ["highlight", { file: "a.txt", start: 1, end: 2 }],
      ["diff", { file: "a.txt", before: "before" }],
      ["status", { text: "Working" }],
      ["status", { text: null }],
    ]);
  });

  it("refuses an edit made against text that has moved on", async () => {
    const { root, editor, events } = make({ "a.txt": "one two" });
    await expect(editor.apply("a.txt", { start: 0, end: 3, text: "1" }, { expect: "uno", save: true, animate: false })).rejects.toBeInstanceOf(StaleEditError);
    expect(read(root, "a.txt")).toBe("one two");
    expect(events).toEqual([]);
    await expect(editor.read("missing.txt")).rejects.toThrow();
    await expect(editor.apply("missing.txt", { start: 0, end: 0, text: "x" }, { expect: "", save: true, animate: false })).rejects.toThrow();
  });

  it("holds an unsaved edit in memory until it is saved over or the user saves the file", async () => {
    const { root, editor, events } = make({ "a.tsx": "const a = 1;" });
    await editor.apply("a.tsx", { start: 10, end: 11, text: "(" }, { expect: "1", save: false, animate: false });
    expect(read(root, "a.tsx")).toBe("const a = 1;");
    expect(await editor.read("a.tsx")).toBe("const a = (;");
    expect(events.pop()).toEqual(["changed", { file: "a.tsx", line: 1, lines: 1, label: undefined, text: "const a = (;" }]);
    // The next edit builds on the unsaved text, and saving writes all of it.
    await editor.apply("a.tsx", { start: 11, end: 11, text: "2)" }, { expect: "", save: true, animate: false });
    expect(read(root, "a.tsx")).toBe("const a = (2);");
    expect(await editor.read("a.tsx")).toBe("const a = (2);");

    await editor.apply("a.tsx", { start: 0, end: 5, text: "let" }, { expect: "const", save: false, animate: false });
    editor.saved("a.tsx");
    expect(await editor.read("a.tsx")).toBe("const a = (2);");
    await editor.apply("a.tsx", { start: 0, end: 5, text: "var" }, { expect: "const", save: false, animate: false });
    await editor.remove("a.tsx");
    await expect(editor.read("a.tsx")).rejects.toThrow();
  });

  it("does not read or write outside the project, by name or through a link", async () => {
    const { root, outside } = projectWithLinks();
    const editor = new AppEditor(root, () => undefined);
    const before = snapshot(outside);
    const span = { start: 0, end: 0, text: "x" };
    for (const file of ["../x.txt", "/etc/hostname", "out-file", "out-dir/secret.txt", "out-dir/new.txt", "out-dir/dir/inner.txt", "out-dangling", "in-dir/../../x"]) {
      await expect(editor.read(file), file).rejects.toThrow(/outside the project/);
      await expect(editor.apply(file, span, { expect: "", save: true, animate: false }), file).rejects.toThrow(/outside the project/);
      await expect(editor.create(file, "made"), file).rejects.toThrow(/outside the project/);
      await expect(editor.remove(file), file).rejects.toThrow(/outside the project/);
      expect(await editor.exists(file), file).toBe(false);
    }
    expect(snapshot(outside)).toEqual(before);
    // Links that stay inside work like the files they point at.
    expect(await editor.read("in-file")).toBe("# Notes\n");
    expect(await editor.read("in-dir/a.ts")).toBe("export const a = 1;\n");
    await editor.create("in-dir/b.ts", "b");
    expect(read(root, "src/b.ts")).toBe("b");
  });
});

describe("the files service", () => {
  let host: TestHost;
  let root: string;
  let outside: string;
  let parent: string;

  beforeAll(async () => {
    host = await TestHost.start();
    ({ root, outside, parent } = projectWithLinks());
    for (const [rel, text] of Object.entries({
      "src/b.tsx": "export const B = () => <b>Bold Needle</b>;\n",
      "src/deep/c.css": ".c { color: red }\n",
      "node_modules/pkg/index.js": "module.exports = 'needle';\n",
      ".git/config": "[core]\n",
      ".next/cache/x": "x",
      "dist/out.js": "needle",
      ".env": "KEY=needle\n",
      "Zeta.txt": "z",
      "alpha.txt": "a",
      "file10.txt": "",
      "file2.txt": "",
    })) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), text);
    }
    await host.open(root);
  });
  afterAll(() => host.stop());

  type Entry = { name: string; path: string; dir: boolean; ignored?: boolean; link?: boolean };

  it("lists a folder: folders first, names in natural order, without what is never the user's to edit", async () => {
    const top = await host.files<Entry[]>("list");
    expect(top.map((e) => e.name)).toEqual(["app", "in-dir", "src", ".env", "alpha.txt", "file2.txt", "file10.txt", "in-file", "notes.md", "package.json", "Zeta.txt"]);
    expect(top.find((e) => e.name === "in-dir")).toEqual({ name: "in-dir", path: "in-dir", dir: true, link: true });
    expect(top.find((e) => e.name === "in-file")).toEqual({ name: "in-file", path: "in-file", dir: false, link: true });
    expect(await host.files<Entry[]>("list", "src")).toEqual([
      { name: "deep", path: "src/deep", dir: true },
      { name: "a.ts", path: "src/a.ts", dir: false },
      { name: "b.tsx", path: "src/b.tsx", dir: false },
    ]);
    expect(await host.files("list", "./src/")).toEqual(await host.files("list", "src"));
    expect(await host.files("list", null)).toEqual(top);

    const all = await host.files<Entry[]>("list", "", { ignored: true });
    expect(all.filter((e) => e.ignored).map((e) => e.name).sort()).toEqual([".next", "dist", "node_modules"]);
    expect(all.map((e) => e.name)).not.toContain(".git");
    // Links that lead out are not shown at all.
    for (const name of ["out-dir", "out-file", "out-dangling"]) expect(all.map((e) => e.name)).not.toContain(name);
  });

  it("explains a folder it cannot list in plain words", async () => {
    await expect(host.files("list", "nope")).rejects.toThrow("nope is not there any more");
    await expect(host.files("list", "notes.md")).rejects.toThrow(/file, not a folder/);
    await expect(host.files("list", 5)).rejects.toThrow("No file given");
    await expect(host.files("list", "..")).rejects.toThrow("That path is outside the project");
    await expect(host.files("list", "out-dir")).rejects.toThrow("That path is outside the project");
  });

  it("lists several folders at once, with null for the ones it cannot read", async () => {
    const got = await host.files<Record<string, Entry[] | null>>("listMany", ["src", "nope", "", "../..", "out-dir", 7, null, "src/deep"]);
    expect(Object.keys(got).sort()).toEqual(["", "../..", "nope", "out-dir", "src", "src/deep"]);
    expect(got.src!.map((e) => e.name)).toEqual(["deep", "a.ts", "b.tsx"]);
    expect(got["src/deep"]!.map((e) => e.name)).toEqual(["c.css"]);
    expect(got.nope).toBeNull();
    expect(got["../.."]).toBeNull();
    expect(got["out-dir"]).toBeNull();
    await expect(host.files("listMany", "src")).rejects.toThrow("No folders given");
    await expect(host.files("listMany")).rejects.toThrow("No folders given");
    // A huge request is cut off, not served in full.
    const many = await host.files<Record<string, unknown>>("listMany", Array.from({ length: 2000 }, (_, i) => `d${i}`));
    expect(Object.keys(many).length).toBeLessThanOrEqual(512);
  });

  it("walks every file for quick open, skipping build folders and never following links", async () => {
    const files = await host.files<string[]>("all");
    expect(files).toEqual([".env", "Zeta.txt", "alpha.txt", "app/page.tsx", "file10.txt", "file2.txt", "notes.md", "package.json", "src/a.ts", "src/b.tsx", "src/deep/c.css"]);
    // Asked twice at once, it is one walk; and a change made through the service shows up straight away.
    const [a, b] = await Promise.all([host.files<string[]>("all"), host.files<string[]>("all")]);
    expect(a).toEqual(b);
    await host.files("create", "src/new.ts");
    expect(await host.files<string[]>("all")).toContain("src/new.ts");
    await host.files("remove", "src/new.ts");
    expect(await host.files<string[]>("all")).not.toContain("src/new.ts");
  });

  it("reads text, and says binary or too large for what an editor should not open", async () => {
    const got = await host.files<{ file: string; text: string; size: number; mtime: number; binary?: boolean }>("read", "src/a.ts");
    expect(got).toEqual({ file: "src/a.ts", text: "export const a = 1;\n", size: 20, mtime: fs.statSync(path.join(root, "src/a.ts")).mtimeMs });
    expect(await host.files("read", "./src//a.ts")).toEqual(got);
    expect((await host.files<{ text: string }>("read", "in-file")).text).toBe("# Notes\n");
    expect((await host.files<{ text: string }>("read", "in-dir/a.ts")).text).toBe("export const a = 1;\n");

    fs.writeFileSync(path.join(root, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 1, 2]));
    fs.writeFileSync(path.join(root, "latin1.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
    fs.writeFileSync(path.join(root, "late-nul.txt"), Buffer.concat([Buffer.alloc(9000, 0x61), Buffer.from([0])]));
    fs.writeFileSync(path.join(root, "empty.txt"), "");
    fs.writeFileSync(path.join(root, "utf8.txt"), "héllo ✓ 𝒳\r\n");
    fs.writeFileSync(path.join(root, "big.txt"), Buffer.alloc(4 * 1024 * 1024 + 1, 0x61));
    fs.writeFileSync(path.join(root, "max.txt"), Buffer.alloc(4 * 1024 * 1024, 0x61));
    expect(await host.files("read", "logo.png")).toMatchObject({ file: "logo.png", text: "", binary: true, size: 8 });
    expect(await host.files("read", "latin1.txt")).toMatchObject({ text: "", binary: true });
    expect(await host.files("read", "late-nul.txt")).toMatchObject({ text: "", binary: true });
    expect(await host.files("read", "empty.txt")).toMatchObject({ text: "", size: 0 });
    expect(await host.files("read", "empty.txt")).not.toHaveProperty("binary");
    expect(await host.files("read", "utf8.txt")).toMatchObject({ text: "héllo ✓ 𝒳\r\n" });
    expect(await host.files("read", "big.txt")).toMatchObject({ text: "", binary: true, tooLarge: true, size: 4 * 1024 * 1024 + 1 });
    expect((await host.files<{ text: string }>("read", "max.txt")).text).toHaveLength(4 * 1024 * 1024);
    for (const f of ["logo.png", "latin1.txt", "late-nul.txt", "empty.txt", "utf8.txt", "big.txt", "max.txt"]) fs.rmSync(path.join(root, f));

    await expect(host.files("read", "src")).rejects.toThrow("src is a folder, not a file");
    await expect(host.files("read", "nope.txt")).rejects.toThrow("nope.txt is not there any more");
    // Windows reports a path through a file as simply missing.
    await expect(host.files("read", "notes.md/x")).rejects.toThrow(process.platform === "win32" ? /file, not a folder|not there any more/ : /file, not a folder/);
    await expect(host.files("read")).rejects.toThrow("No file given");
    await expect(host.files("read", { file: "x" })).rejects.toThrow("No file given");
  });

  it("stat answers null for nothing there, and says what is", async () => {
    expect(await host.files("stat", "nope")).toBeNull();
    expect(await host.files("stat", "notes.md/under")).toBeNull();
    expect(await host.files("stat", "src")).toMatchObject({ dir: true });
    expect(await host.files("stat", "notes.md")).toEqual({ dir: false, size: 8, mtime: fs.statSync(path.join(root, "notes.md")).mtimeMs });
    await expect(host.files("stat", "../x")).rejects.toThrow("outside the project");
  });

  it("shows what the agent left unsaved, until the user saves the file", async () => {
    const editor = host.app.session()!.editor;
    await editor.apply("src/a.ts", { start: 17, end: 18, text: "(" }, { expect: "1", save: false, animate: false });
    expect((await host.files<{ text: string }>("read", "src/a.ts")).text).toBe("export const a = (;\n");
    await host.files("write", "src/a.ts", "export const a = 2;\n");
    expect((await host.files<{ text: string }>("read", "src/a.ts")).text).toBe("export const a = 2;\n");
    expect(await editor.read("src/a.ts")).toBe("export const a = 2;\n");
    await host.files("write", "src/a.ts", "export const a = 1;\n");
  });

  it("writes a file whole, through a temp file, keeping its mode and making folders as needed", async () => {
    const edited: string[] = [];
    const onEdit = (dir: string, file: string): void => void (dir === root && edited.push(file));
    host.app.hooks.on("edited", onEdit);
    // Let the push about earlier tests' writes go out first.
    await sleep(160);
    host.messages.length = 0;

    const first = await host.files<{ mtime: number; conflict?: boolean }>("write", "made/deep/x.txt", "hello");
    expect(read(root, "made/deep/x.txt")).toBe("hello");
    expect(first).toEqual({ mtime: fs.statSync(path.join(root, "made/deep/x.txt")).mtimeMs });
    fs.writeFileSync(path.join(root, "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
    await host.files("write", "run.sh", "#!/bin/sh\necho hi\n");
    // Windows has no executable bit to keep.
    if (process.platform !== "win32") expect(fs.statSync(path.join(root, "run.sh")).mode & 0o777).toBe(0o755);
    expect(fs.readdirSync(root).filter((n) => n.endsWith(".tmp"))).toEqual([]);
    expect(fs.readdirSync(path.join(root, "made/deep"))).toEqual(["x.txt"]);
    await host.files("write", "made/deep/x.txt", "");
    expect(read(root, "made/deep/x.txt")).toBe("");
    const text = "ünï ✓ \r\n\ttabs 𝒳\u2028";
    await host.files("write", "made/deep/x.txt", text);
    expect(read(root, "made/deep/x.txt")).toBe(text);

    host.app.hooks.off("edited", onEdit);
    expect(edited).toEqual(["made/deep/x.txt", "run.sh", "made/deep/x.txt", "made/deep/x.txt"]);
    // The window hears once, a moment later, about everything that changed.
    const changed = await waitFor(() => host.pushes("files", "changed")[0] as { dirs: string[]; files: string[] } | undefined, "the files/changed push");
    expect(changed.files.sort()).toEqual(["made/deep/x.txt", "run.sh"]);
    expect(changed.dirs).toEqual(["made/deep"]);
    fs.rmSync(path.join(root, "made"), { recursive: true });
    fs.rmSync(path.join(root, "run.sh"));
  });

  it("refuses to overwrite a file that changed since it was read", async () => {
    const { mtime } = await host.files<{ mtime: number }>("write", "c.txt", "v1");
    // File times move in steps of a few milliseconds: two writes inside one step look the same.
    await sleep(25);
    expect(await host.files("write", "c.txt", "v2", mtime)).not.toHaveProperty("conflict");
    // The window still holds the old mtime: someone else wrote in between.
    const stale = await host.files<{ mtime: number; conflict?: boolean }>("write", "c.txt", "v3", mtime);
    expect(stale).toEqual({ conflict: true, mtime: fs.statSync(path.join(root, "c.txt")).mtimeMs });
    expect(read(root, "c.txt")).toBe("v2");
    expect(await host.files("write", "c.txt", "v3", { mtime: stale.mtime })).not.toHaveProperty("conflict");
    fs.rmSync(path.join(root, "c.txt"));
    expect(await host.files("write", "c.txt", "v4", { mtime: stale.mtime })).toEqual({ conflict: true, mtime: 0 });
    expect(fs.existsSync(path.join(root, "c.txt"))).toBe(false);
  });

  it("refuses writes that make no sense, with words fit to show", async () => {
    await expect(host.files("write", "x.txt")).rejects.toThrow("No text given");
    await expect(host.files("write", "x.txt", 5)).rejects.toThrow("No text given");
    await expect(host.files("write", "x.txt", null)).rejects.toThrow("No text given");
    await expect(host.files("write", null, "x")).rejects.toThrow("No file given");
    await expect(host.files("write", "", "x")).rejects.toThrow("That is the project folder, not a file");
    await expect(host.files("write", ".", "x")).rejects.toThrow("That is the project folder, not a file");
    await expect(host.files("write", "src", "x")).rejects.toThrow("src is a folder, not a file");
    await expect(host.files("write", "notes.md/under.txt", "x")).rejects.toThrow(/file, not a folder|already exists/);
    await expect(host.files("write", "x.txt", "a".repeat(16 * 1024 * 1024 + 1))).rejects.toThrow("too much text");
    await expect(host.files("write", `${"d/".repeat(3000)}x.txt`, "x")).rejects.toThrow("not a usable path");
    await expect(host.files("write", "a\u0000b.txt", "x")).rejects.toThrow("not a usable path");
    expect(fs.existsSync(path.join(root, "x.txt"))).toBe(false);
  });

  it("writes through a link that stays inside, and never through one that leads out", async () => {
    const before = snapshot(outside);
    await host.files("write", "in-file", "# Changed\n");
    expect(read(root, "notes.md")).toBe("# Changed\n");
    expect(fs.lstatSync(path.join(root, "in-file")).isSymbolicLink()).toBe(true);
    await host.files("write", "in-dir/via-link.ts", "x");
    expect(read(root, "src/via-link.ts")).toBe("x");
    fs.rmSync(path.join(root, "src/via-link.ts"));
    await host.files("write", "notes.md", "# Notes\n");

    for (const file of ["out-file", "out-dir/secret.txt", "out-dir/new.txt", "out-dir/dir/deeper/new.txt", "out-dangling", "../escape.txt", "/tmp/escape.txt", "src/../../escape.txt", "\\escape.txt", "C:\\escape.txt"]) {
      await expect(host.files("write", file, "pwned"), file).rejects.toThrow("That path is outside the project");
      await expect(host.files("read", file), file).rejects.toThrow("That path is outside the project");
      await expect(host.files("create", file), file).rejects.toThrow("That path is outside the project");
      await expect(host.files("stat", file), file).rejects.toThrow("That path is outside the project");
    }
    expect(snapshot(outside)).toEqual(before);
    expect(fs.existsSync(path.join(root, "..", "escape.txt"))).toBe(false);
  });

  it("a save meant for another project lands there or nowhere", async () => {
    const other = makeProject({ "o.txt": "other" });
    // Not a project CodeCork knows: refused.
    await expect(host.files("write", "o.txt", "x", { root: other })).rejects.toThrow("That project is not open any more");
    host.app.store.touch(other);
    await host.files("write", "o.txt", "saved late", { root: other });
    expect(read(other, "o.txt")).toBe("saved late");
    expect(fs.existsSync(path.join(root, "o.txt"))).toBe(false);
    await host.files("write", "here.txt", "x", { root });
    expect(read(root, "here.txt")).toBe("x");
    fs.rmSync(path.join(root, "here.txt"));
    for (const bad of ["", 5, {}, "/nowhere/at/all"]) await expect(host.files("write", "o.txt", "x", { root: bad }), String(bad)).rejects.toThrow("That project is not open any more");
    host.app.store.forget(other);
  });

  it("creates files and folders, and refuses names that cannot be", async () => {
    await host.files("create", "new/dir/file.txt");
    expect(read(root, "new/dir/file.txt")).toBe("");
    await host.files("create", "new/folder", true);
    expect(fs.statSync(path.join(root, "new/folder")).isDirectory()).toBe(true);
    await expect(host.files("create", "new/dir/file.txt")).rejects.toThrow("Something with that name already exists");
    await expect(host.files("create", "new/folder", true)).rejects.toThrow("Something with that name already exists");
    await expect(host.files("create", "in-file")).rejects.toThrow("Something with that name already exists");
    await expect(host.files("create", "")).rejects.toThrow("Give it a name");
    await expect(host.files("create", "./")).rejects.toThrow("Give it a name");
    await expect(host.files("create", "a\tb.txt")).rejects.toThrow("control characters");
    await expect(host.files("create", "a\nb.txt")).rejects.toThrow("control characters");
    // On Windows a backslash is a folder separator like any other.
    if (process.platform !== "win32") await expect(host.files("create", "a\\b.txt")).rejects.toThrow("backslash");
    await expect(host.files("create", `${"n".repeat(256)}.txt`)).rejects.toThrow("too long");
    await expect(host.files("create", "notes.md/child.txt")).rejects.toThrow(/file, not a folder|already exists/);
    await expect(host.files("create", 42)).rejects.toThrow("No file given");
    fs.rmSync(path.join(root, "new"), { recursive: true });
  });

  it("renames and moves, without overwriting and without moving a folder into itself", async () => {
    await host.files("write", "r/one.txt", "1");
    await host.files("rename", "r/one.txt", "r/two.txt");
    expect(fs.readdirSync(path.join(root, "r"))).toEqual(["two.txt"]);
    await host.files("rename", "r/two.txt", "moved/far/three.txt");
    expect(read(root, "moved/far/three.txt")).toBe("1");
    await host.files("rename", "moved/far/three.txt", "moved/far/three.txt");
    await host.files("write", "r/keep.txt", "keep");
    await expect(host.files("rename", "moved/far/three.txt", "r/keep.txt")).rejects.toThrow("Something with that name already exists");
    expect(read(root, "r/keep.txt")).toBe("keep");
    await expect(host.files("rename", "moved", "moved/far/inside")).rejects.toThrow("A folder cannot be moved into itself");
    await expect(host.files("rename", "", "elsewhere")).rejects.toThrow("That is the project itself");
    await expect(host.files("rename", "r", "")).rejects.toThrow("Give it a name");
    await expect(host.files("rename", "nope.txt", "x.txt")).rejects.toThrow("nope.txt is not there any more");
    await expect(host.files("rename", "r/keep.txt", "r/bad\u0007name")).rejects.toThrow("control characters");
    await expect(host.files("rename", "r/keep.txt", "../stolen.txt")).rejects.toThrow("outside the project");
    await expect(host.files("rename", "r/keep.txt", "out-dir/stolen.txt")).rejects.toThrow("outside the project");
    await expect(host.files("rename", "../x", "r/x")).rejects.toThrow("outside the project");
    await expect(host.files("rename", "out-dir/secret.txt", "r/secret.txt")).rejects.toThrow("outside the project");
    await expect(host.files("rename", "r/keep.txt")).rejects.toThrow("No file given");
    // A link is renamed as a link; what it points at stays where it is.
    await host.files("rename", "out-file", "out-file-2");
    expect(fs.readlinkSync(path.join(root, "out-file-2"))).toBe(path.join(outside, "secret.txt"));
    expect(read(outside, "secret.txt")).toBe("do not read\n");
    await host.files("rename", "out-file-2", "out-file");
    fs.rmSync(path.join(root, "r"), { recursive: true });
    fs.rmSync(path.join(root, "moved"), { recursive: true });
  });

  it("removes files and whole folders, but never the project, and only the link when it is a link", async () => {
    await host.files("write", "gone/a/b.txt", "x");
    await host.files("write", "gone/c.txt", "x");
    await host.files("remove", "gone/c.txt");
    expect(fs.existsSync(path.join(root, "gone/c.txt"))).toBe(false);
    await host.files("remove", "gone");
    expect(fs.existsSync(path.join(root, "gone"))).toBe(false);
    await host.files("remove", "never-there");
    for (const self of ["", ".", "./", "src/.."]) {
      await expect(host.files("remove", self), self).rejects.toThrow(/That is the project itself|outside the project/);
    }
    await expect(host.files("remove", "..")).rejects.toThrow("outside the project");
    await expect(host.files("remove", "out-dir/secret.txt")).rejects.toThrow("outside the project");
    await expect(host.files("remove", "out-dir/dir")).rejects.toThrow("outside the project");
    await expect(host.files("remove")).rejects.toThrow("No file given");
    expect(fs.existsSync(root)).toBe(true);

    const before = snapshot(outside);
    fs.symlinkSync(outside, path.join(root, "tmp-link"));
    await host.files("remove", "tmp-link");
    expect(fs.existsSync(path.join(root, "tmp-link"))).toBe(false);
    expect(snapshot(outside)).toEqual(before);
  });

  it("searches text files for a phrase, whatever its case, skipping build folders and binaries", async () => {
    type Hit = { file: string; line: number; text: string };
    expect(await host.files<Hit[]>("grep", "needle")).toEqual([
      { file: ".env", line: 1, text: "KEY=needle" },
      { file: "src/b.tsx", line: 1, text: "export const B = () => <b>Bold Needle</b>;" },
    ]);
    expect(await host.files<Hit[]>("grep", "EDIT WHAT")).toEqual([{ file: "app/page.tsx", line: 4, text: '<h1 className="text-4xl font-bold">Edit what you see</h1>' }]);
    for (const q of ["", " ", "a", " a ", null, 5, ["needle"], undefined]) expect(await host.files("grep", q), String(q)).toEqual([]);
    expect(await host.files("grep", "no such phrase anywhere")).toEqual([]);

    fs.writeFileSync(path.join(root, "many.txt"), Array.from({ length: 500 }, (_, i) => `row ${i} haystack ${"x".repeat(300)}`).join("\n"));
    fs.writeFileSync(path.join(root, "huge.txt"), `haystack\n${"y".repeat(600 * 1024)}`);
    fs.writeFileSync(path.join(root, "image.png"), "haystack");
    host.app.hooks.emit("edited", root, "many.txt");
    const hits = await host.files<Hit[]>("grep", "haystack");
    expect(hits).toHaveLength(200);
    expect(new Set(hits.map((h) => h.file))).toEqual(new Set(["many.txt"]));
    expect(hits[0]).toMatchObject({ line: 1 });
    expect(hits.every((h) => h.text.length <= 200)).toBe(true);
    for (const f of ["many.txt", "huge.txt", "image.png"]) fs.rmSync(path.join(root, f));
    host.app.hooks.emit("edited", root, "many.txt");
  });

  it("tells the window when something else changes a folder it is showing", async () => {
    await host.files("watch", ["src", "nope", "../..", 5, "out-dir"]);
    await sleep(50);
    host.messages.length = 0;
    fs.writeFileSync(path.join(root, "src", "from-outside.ts"), "x");
    // macOS also reports, late, what earlier tests did just before the watch began: wait for the push that names this file.
    type Changed = { dirs: string[]; files: string[] };
    const changed = await waitFor(() => (host.pushes("files", "changed") as Changed[]).find((c) => c.files.includes("src/from-outside.ts")), "a push about the new file", 8000);
    expect(changed.dirs).toContain("src");
    fs.rmSync(path.join(root, "src", "from-outside.ts"));
    await expect(host.files("watch")).resolves.toBeUndefined();
    await expect(host.files("watch", "src")).resolves.toBeUndefined();
  });

  it("never touches anything outside the project, whatever path it is given", async () => {
    const beside = (): Record<string, string> => Object.fromEntries(Object.entries(snapshot(parent)).filter(([k]) => k !== "project" && !k.startsWith(`project${path.sep}`)));
    const before = beside();
    const part = fc.constantFrom("..", ".", "", "src", "app", "out-dir", "out-file", "out-dangling", "in-dir", "in-file", "dir", "secret.txt", "new", "x.txt", "~", "\\", "C:", root, outside, "a\u0000", " ");
    const pathLike = fc.oneof(fc.tuple(fc.array(part, { maxLength: 6 }), fc.constantFrom("/", "//", "\\")).map(([parts, sep]) => parts.join(sep)), fc.string({ unit: "binary", maxLength: 12 }));
    const made: string[] = [];
    await fc.assert(
      fc.asyncProperty(pathLike, pathLike, fc.constantFrom("read", "write", "create", "createDir", "rename", "stat", "list"), async (a, b, op) => {
        const run = (): Promise<unknown> => {
          if (op === "write") return host.files("write", a, "fuzz");
          if (op === "createDir") return host.files("create", a, true);
          if (op === "rename") return host.files("rename", a, b);
          return host.files(op, a);
        };
        await run().then(
          () => void (op === "write" || op === "create" || op === "createDir" ? made.push(a) : undefined),
          (err: Error) => {
            // A refusal is in words, never a raw system error.
            expect(err.message).not.toMatch(/\bE[A-Z]{3,}: /);
          },
        );
      }),
      { numRuns: 400 },
    );
    // The project's own folder may have changed; nothing beside it may have.
    expect(beside()).toEqual(before);
    expect(fs.existsSync(root)).toBe(true);
    expect(made.length).toBeGreaterThan(0);
  });

  it("refuses every call on the home screen", async () => {
    await host.call("closeProject");
    // Listing several folders answers per folder, so it says "nothing readable" instead of failing whole.
    expect(await host.files("listMany", ["src"])).toEqual({ src: null });
    for (const [method, args] of [["list", []], ["all", []], ["read", ["notes.md"]], ["stat", ["notes.md"]], ["write", ["x.txt", "x"]], ["create", ["x.txt"]], ["rename", ["a", "b"]], ["remove", ["notes.md"]], ["grep", ["needle"]], ["watch", [["src"]]]] as [string, unknown[]][]) {
      await expect(host.files(method, ...args), method).rejects.toThrow("No project is open");
    }
    expect(fs.existsSync(path.join(root, "notes.md"))).toBe(true);
    await expect(host.raw("files", "nope")).rejects.toThrow("Unknown call files.nope");
    await expect(host.raw("files", "constructor")).rejects.toThrow("Unknown call files.constructor");
  });
});
