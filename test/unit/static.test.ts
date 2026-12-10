/**
 * The built-in server for plain HTML projects: what it serves and how, what it refuses to serve whatever is
 * asked for, the source stamps it adds to pages, and the reload it sends when a file changes.
 */
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { contentType, LIVE_PATH, snapshot, stampHtml, StaticServer, whatChanged, type Snapshot } from "../../src/core/static";
import { parseStamp } from "../../src/stamp/transform";
import { sleep, tmp, waitFor, WINDOWS } from "../fixtures/harness";
import { fc } from "../fixtures/prop";

const servers: StaticServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => s.stop()));
});

function site(files: Record<string, string | Buffer>): string {
  const root = tmp("codecork-static-");
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  }
  return root;
}

async function serve(root: string, opts: { stamp?: boolean; live?: boolean; watchLimit?: number; watcher?: boolean } = {}): Promise<StaticServer> {
  const server = new StaticServer({ root, ...opts });
  servers.push(server);
  await server.start();
  return server;
}

/** A raw request: the path goes out exactly as written, which fetch would not allow for "..". */
function raw(port: number, target: string, headers: Record<string, string> = {}, method = "GET"): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: target, method, headers: { host: `localhost:${port}`, ...headers } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });
}

const PAGE = `<!doctype html>\n<html>\n<head>\n  <title>Site</title>\n  <link rel="stylesheet" href="style.css">\n</head>\n<body>\n  <h1 class="hero">Hello</h1>\n  <p>One</p>\n</body>\n</html>\n`;

describe("the static server", () => {
  it("serves a folder on this machine only, with the right type for each kind of file", async () => {
    const root = site({ "index.html": PAGE, "style.css": "h1 { color: red }", "app.js": "console.log(1)", "data.json": "{}", "img/logo.svg": "<svg/>", "img/a.png": Buffer.from([137, 80, 78, 71]), "notes.txt": "hi", "font.woff2": Buffer.from([1]), "x.unknownext": "?" });
    const s = await serve(root);
    expect(s.url).toBe(`http://localhost:${s.port}`);
    const type = async (p: string): Promise<string | undefined> => (await raw(s.port, p)).headers["content-type"];
    expect(await type("/")).toBe("text/html; charset=utf-8");
    expect(await type("/style.css")).toBe("text/css; charset=utf-8");
    expect(await type("/app.js")).toBe("text/javascript; charset=utf-8");
    expect(await type("/data.json")).toBe("application/json; charset=utf-8");
    expect(await type("/img/logo.svg")).toBe("image/svg+xml");
    expect(await type("/img/a.png")).toBe("image/png");
    expect(await type("/font.woff2")).toBe("font/woff2");
    expect(await type("/x.unknownext")).toBe("application/octet-stream");
    const css = await raw(s.port, "/style.css");
    expect(css).toMatchObject({ status: 200, body: "h1 { color: red }" });
    // Nothing is cached (a saved file must show at once), and a browser may not guess at types.
    expect(css.headers["cache-control"]).toBe("no-store");
    expect(css.headers["x-content-type-options"]).toBe("nosniff");
    // Bound to loopback: the address the server gives is not reachable from another machine.
    expect((await raw(s.port, "/", { host: "evil.example" })).status).toBe(403);
    expect((await raw(s.port, "/", { host: `127.0.0.1:${s.port}` })).status).toBe(200);
    expect((await raw(s.port, "/", { host: `[::1]:${s.port}` })).status).toBe(200);
  });

  it("finds pages the way a static host does: index pages, clean addresses, a listing for a bare folder", async () => {
    const root = site({ "index.html": PAGE, "about.html": "<p>About</p>", "docs/index.html": "<p>Docs</p>", "files/a.txt": "a", "files/b c.txt": "b" });
    const s = await serve(root, { stamp: false, live: false });
    expect((await raw(s.port, "/about")).body).toBe("<p>About</p>");
    expect((await raw(s.port, "/about.html?x=1#y")).body).toBe("<p>About</p>");
    expect((await raw(s.port, "/docs/")).body).toBe("<p>Docs</p>");
    expect((await raw(s.port, "/docs")).body).toBe("<p>Docs</p>");
    expect((await raw(s.port, "/files/b%20c.txt")).body).toBe("b");
    const listing = await raw(s.port, "/files/");
    expect(listing.status).toBe(200);
    expect(listing.body).toContain("a.txt");
    expect(listing.body).toContain("b%20c.txt");
    expect((await raw(s.port, "/missing.html")).status).toBe(404);
    expect((await raw(s.port, "/", {}, "POST")).status).toBe(405);
    expect((await raw(s.port, "/%E0%A4%A")).status).toBe(400);
    const head = await raw(s.port, "/about.html", {}, "HEAD");
    expect(head).toMatchObject({ status: 200, body: "" });
  });

  it("answers a range request, which is how video and audio seek", async () => {
    const s = await serve(site({ "clip.mp4": Buffer.from("0123456789") }));
    const part = await raw(s.port, "/clip.mp4", { range: "bytes=2-5" });
    expect(part.status).toBe(206);
    expect(part.body).toBe("2345");
    expect(part.headers["content-range"]).toBe("bytes 2-5/10");
    expect((await raw(s.port, "/clip.mp4", { range: "bytes=4-" })).body).toBe("456789");
    expect((await raw(s.port, "/clip.mp4", { range: "bytes=50-60" })).status).toBe(416);
  });

  it("never serves anything outside the folder, its dot files, or what a link inside it points out to", async () => {
    const outside = tmp("codecork-outside-");
    fs.writeFileSync(path.join(outside, "secret.txt"), "TOP SECRET");
    const root = site({ "index.html": PAGE, ".env": "KEY=TOP SECRET", ".git/config": "TOP SECRET", "sub/.hidden/x.txt": "TOP SECRET", ".well-known/security.txt": "public", "sub/ok.txt": "fine" });
    if (!WINDOWS) {
      fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "link.txt"));
      fs.symlinkSync(outside, path.join(root, "linked"));
      fs.symlinkSync(path.join(root, "sub", "ok.txt"), path.join(root, "inside-link.txt"));
    }
    const s = await serve(root);
    const rel = path.relative(root, path.join(outside, "secret.txt")).split(path.sep).join("/");
    const attempts = ["/.env", "/.git/config", "/sub/.hidden/x.txt", "/../" + path.basename(outside) + "/secret.txt", "/" + rel, "/sub/../../" + path.basename(outside) + "/secret.txt", "/%2e%2e/" + path.basename(outside) + "/secret.txt", "/..%2f" + path.basename(outside) + "%2fsecret.txt", "/sub/..%5c..%5csecret.txt", "/link.txt", "/linked/secret.txt", "/linked/", "//etc/passwd", "/etc/passwd", "/%00", "/index.html%00.txt", "/.", "/.."];
    for (const target of attempts) {
      const res = await raw(s.port, target);
      expect(res.body, target).not.toContain("TOP SECRET");
      expect(res.body, target).not.toContain("root:");
      if (target !== "/." && target !== "/..") expect([400, 403, 404], target).toContain(res.status);
    }
    // What is meant to be public still is, and a link that stays inside the folder is followed.
    expect((await raw(s.port, "/.well-known/security.txt")).body).toBe("public");
    if (!WINDOWS) expect((await raw(s.port, "/inside-link.txt")).body).toBe("fine");
    // A listing does not name what it would not serve.
    const listing = await raw(s.port, "/sub/");
    expect(listing.body).toContain("ok.txt");
    expect(listing.body).not.toContain(".hidden");
  });

  it("gives the same answer for any path at all: a file inside the folder, or a refusal", async () => {
    const outside = tmp("codecork-outside-");
    fs.writeFileSync(path.join(outside, "secret.txt"), "TOP SECRET");
    const root = site({ "index.html": "<p>ok</p>", "a/b.txt": "inside", ".env": "TOP SECRET" });
    const s = await serve(root, { stamp: false, live: false });
    const piece = fc.constantFrom("..", ".", "a", "b.txt", ".env", "%2e%2e", "%2f", "%5c", "\\", "//", path.basename(outside), "secret.txt", "index.html", "%00", "?x", "#y", "~", "C:", "%25");
    await fc.assert(
      fc.asyncProperty(fc.array(piece, { minLength: 1, maxLength: 7 }), async (parts) => {
        const res = await raw(s.port, `/${parts.join("/")}`.replace(/[\s]/g, ""));
        expect(res.body).not.toContain("TOP SECRET");
        expect([200, 400, 403, 404]).toContain(res.status);
      }),
      { numRuns: 150 },
    );
  });

  it("stamps each element of a page with where it is written, and leaves everything else as it was", async () => {
    const s = await serve(site({ "index.html": PAGE, "sub/page.html": "<main>\n  <a href='/'>Home</a>\n</main>\n" }), { live: false });
    const html = (await raw(s.port, "/")).body;
    expect(html).toContain(`<h1 data-src="index.html:8:3" class="hero">Hello</h1>`);
    expect(html).toContain(`<p data-src="index.html:9:3">One</p>`);
    expect(html).toContain(`<body data-src="index.html:7:1">`);
    // Nothing in <head> is touched, nor the doctype.
    expect(html).toContain(`<!doctype html>\n<html>\n<head>\n  <title>Site</title>\n  <link rel="stylesheet" href="style.css">\n</head>`);
    expect(html.replace(/ data-src="[^"]*"/g, "")).toBe(PAGE);
    expect((await raw(s.port, "/sub/page.html")).body).toContain(`<a data-src="sub/page.html:2:3" href='/'>Home</a>`);
  });

  it("can serve pages exactly as written", async () => {
    const s = await serve(site({ "index.html": PAGE }), { stamp: false, live: false });
    expect((await raw(s.port, "/")).body).toBe(PAGE);
  });

  /** Listens the way a page does. Resolves once the server has answered, with what it has sent since. */
  async function listen(s: StaticServer): Promise<{ events: { type: string }[]; close(): void }> {
    const events: { type: string }[] = [];
    const req = await new Promise<http.ClientRequest>((resolve, reject) => {
      const r = http.get({ host: "127.0.0.1", port: s.port, path: LIVE_PATH, headers: { host: `localhost:${s.port}` } }, (res) => {
        expect(res.headers["content-type"]).toContain("text/event-stream");
        res.on("data", (d: Buffer) => events.push(...d.toString().split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)) as { type: string })));
        // The first bytes ("retry") come once the server has added this listener.
        res.once("data", () => resolve(r));
      });
      r.on("error", reject);
    });
    return { events, close: () => req.destroy() };
  }

  it("tells open pages to reload when a file changes, and only to swap styles when it was a stylesheet", async () => {
    const root = site({ "index.html": PAGE, "style.css": "h1 { color: red }" });
    const s = await serve(root);
    const page = (await raw(s.port, "/")).body;
    // The page carries the few lines that listen for changes, before </body>.
    expect(page).toContain(LIVE_PATH);
    expect(page.indexOf(LIVE_PATH)).toBeLessThan(page.indexOf("</body>"));
    // Through the system's own watcher, whatever it reports on this system.
    const { events, close } = await listen(s);
    fs.writeFileSync(path.join(root, "style.css"), "h1 { color: blue; }");
    await waitFor(() => events.length >= 1, "the stylesheet change", 5000);
    expect(events[0]).toEqual({ type: "css" });
    fs.writeFileSync(path.join(root, "index.html"), PAGE.replace("Hello", "Hi there"));
    await waitFor(() => events.some((e) => e.type === "reload"), "the page change", 5000);
    // A system may report one save in two parts; nothing but the stylesheet had changed until the page did.
    expect(events.slice(0, events.findIndex((e) => e.type === "reload")).every((e) => e.type === "css")).toBe(true);
    // The changed page is what is served next: nothing is cached on the way.
    expect((await raw(s.port, "/")).body).toContain("Hi there</h1>");
    close();
  });

  it("reads what changed from the files, not from what a watcher says", async () => {
    const root = site({ "index.html": PAGE, "style.css": "h1 { color: red }", "css/extra.css": "p { margin: 0 }", "notes.txt": "one", ".git/index": "x", "node_modules/lib/a.js": "x" });
    const s = await serve(root);
    const write = (rel: string, body: string): void => {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), body);
    };
    // Nothing has changed since the server started, whatever anybody reports.
    expect(s.look()).toBeNull();
    expect(s.look(true)).toBeNull();
    // A stylesheet, in any folder: styles only.
    write("style.css", "h1 { color: blue; }");
    expect(s.look()).toBe("css");
    expect(s.look()).toBeNull();
    write("css/extra.css", "p { margin: 0 auto }");
    write("style.css", "h1 { color: green; }");
    expect(s.look()).toBe("css");
    // A page, a script, any other file, or a stylesheet together with one: reload.
    write("index.html", PAGE.replace("Hello", "Hello again"));
    expect(s.look()).toBe("reload");
    write("style.css", "h1 { color: black; }");
    write("notes.txt", "one and two");
    expect(s.look()).toBe("reload");
    // New files and deleted ones count as what they are.
    write("print.css", "@media print { p { color: #000 } }");
    expect(s.look()).toBe("css");
    fs.rmSync(path.join(root, "print.css"));
    expect(s.look()).toBe("css");
    write("about/index.html", "<p>About</p>");
    expect(s.look()).toBe("reload");
    fs.rmSync(path.join(root, "notes.txt"));
    expect(s.look()).toBe("reload");
    // An editor that saves by writing beside the file and renaming over it.
    write("style.css.tmp-123", "h1 { color: teal; }");
    fs.renameSync(path.join(root, "style.css.tmp-123"), path.join(root, "style.css"));
    expect(s.look()).toBe("css");
    // Dot folders and installed packages are not the page's business.
    write(".git/index", "changed");
    write(".cache/x.html", "<p>x</p>");
    write("node_modules/lib/a.js", "changed");
    expect(s.look(true)).toBeNull();

    // What macOS has been seen to report for a saved stylesheet: no name, the folder, another file, an event
    // from before the watch began. Open pages are told "css" all the same.
    const { events, close } = await listen(s);
    write("style.css", "h1 { color: navy; margin: 0 }");
    s.heard(null);
    s.heard("");
    s.heard("index.html");
    s.heard(Buffer.from("css"));
    s.heard(path.basename(root));
    await waitFor(() => events.length >= 1, "the stylesheet change");
    expect(events[0]).toEqual({ type: "css" });
    close();
  });

  it("looks at a file's contents when its times cannot tell two saves apart", () => {
    const root = site({ "index.html": PAGE, "style.css": "h1 { color: red }", "old.css": "p { color: red }", ".env": "SECRET=1", "node_modules/x/x.css": "x", "deep/er/page.html": "<p>x</p>" });
    const hourAgo = new Date(Date.now() - 3_600_000);
    fs.utimesSync(path.join(root, "old.css"), hourAgo, hourAgo);
    const first = snapshot(root);
    expect([...first.files.keys()].sort()).toEqual(["deep/er/page.html", "index.html", "old.css", "style.css"]);
    expect(first.whole).toBe(true);
    // Just saved: read as well. Long unchanged: its size and times are enough.
    expect(first.files.get("style.css")!.hash).toBeTypeOf("string");
    expect(first.files.get("old.css")!.hash).toBeUndefined();
    expect(whatChanged(first, snapshot(root))).toBeNull();

    // On a disk that keeps times to the second or two, a second save of the same length looks the same from outside.
    const same = { stat: "17:1700000000000:1700000000000:42" };
    const before: Snapshot = { files: new Map([["style.css", { ...same, hash: "red" }], ["index.html", { stat: "9:1:1:7" }]]), whole: true };
    const after = (css: { stat: string; hash?: string }): Snapshot => ({ files: new Map([["style.css", css], ["index.html", { stat: "9:1:1:7" }]]), whole: true });
    expect(whatChanged(before, after({ ...same, hash: "tan" }))).toBe("css");
    expect(whatChanged(before, after({ ...same, hash: "red" }))).toBeNull();
    // Later the file is no longer new and is not read again: that alone is not a change.
    expect(whatChanged(before, after(same))).toBeNull();
    expect(whatChanged(after(same), before)).toBeNull();
    expect(whatChanged(before, after({ stat: "18:1700000002000:1700000002000:42" }))).toBe("css");
    expect(whatChanged(before, { files: new Map([["style.css", { ...same, hash: "red" }]]), whole: true })).toBe("reload");

    // A folder with more files than are looked at says so, and a report about it is then believed.
    const many = snapshot(root, 2);
    expect(many.whole).toBe(false);
    expect(many.files.size).toBe(2);
  });

  it("in a folder too large to look through, takes a watcher's word that something changed", async () => {
    const files: Record<string, string> = { "index.html": PAGE };
    for (let i = 0; i < 40; i++) files[`pages/p${String(i).padStart(2, "0")}.html`] = `<p>${i}</p>`;
    const root = site(files);
    // The system's watcher is left out, so that the only reports are the ones made here.
    const s = await serve(root, { watchLimit: 10, watcher: false });
    // Nothing among the files looked at has changed. Without a report that is all there is to say (a look on a
    // timer must not reload the page for ever); with one, the change may be in a file that was not looked at.
    expect(s.look()).toBeNull();
    expect(s.look(true)).toBe("reload");
    // A report still waiting when the next look comes counts just the same, and only once.
    s.heard("pages/p39.html");
    expect(s.look()).toBe("reload");
    expect(s.look()).toBeNull();
    // A report about a dot folder or installed packages is not one.
    s.heard(".git/index");
    s.heard(`node_modules${path.sep}lib${path.sep}a.js`);
    expect(s.look()).toBeNull();
    // The same folder looked through in full: a report with nothing behind it is not passed on.
    const whole = await serve(root, { watcher: false });
    whole.heard("index.html");
    expect(whole.look()).toBeNull();
    expect(whole.look(true)).toBeNull();
  });

  it("notices changes without any watcher: where the system has none to give, or its watcher says nothing", async () => {
    const root = site({ "index.html": PAGE, "style.css": "h1 { color: red }" });
    const s = await serve(root, { watcher: false });
    const { events, close } = await listen(s);
    fs.writeFileSync(path.join(root, "style.css"), "h1 { color: blue; }");
    await waitFor(() => events.length >= 1, "the stylesheet change", 5000);
    expect(events).toEqual([{ type: "css" }]);
    fs.writeFileSync(path.join(root, "index.html"), PAGE.replace("Hello", "Hi there"));
    await waitFor(() => events.length >= 2, "the page change", 5000);
    expect(events).toEqual([{ type: "css" }, { type: "reload" }]);
    // What changed while nobody was listening is not news to a page that has only just loaded.
    close();
    await waitFor(() => s.listeners === 0, "the page to stop listening");
    fs.writeFileSync(path.join(root, "index.html"), PAGE.replace("Hello", "Hi again, everyone"));
    const next = await listen(s);
    expect(s.look()).toBeNull();
    fs.writeFileSync(path.join(root, "style.css"), "h1 { color: green; margin: 0 }");
    await waitFor(() => next.events.length >= 1, "the next stylesheet change", 5000);
    expect(next.events).toEqual([{ type: "css" }]);
    next.close();
  });

  it("stops cleanly with pages still listening, and can be stopped twice", async () => {
    const s = await serve(site({ "index.html": PAGE }));
    const closed = new Promise<void>((resolve) => {
      const req = http.get({ host: "127.0.0.1", port: s.port, path: LIVE_PATH, headers: { host: `localhost:${s.port}` } }, (res) => res.on("close", () => resolve()).resume());
      req.on("error", () => resolve());
    });
    await sleep(60);
    await s.stop();
    await closed;
    await s.stop();
    await expect(raw(s.port, "/")).rejects.toThrow();
  });
});

describe("stampHtml", () => {
  it("marks tags with their line and column, counting from one", () => {
    expect(stampHtml("<div>\n  <span>a</span>\n</div>", "p.html")).toBe(`<div data-src="p.html:1:1">\n  <span data-src="p.html:2:3">a</span>\n</div>`);
  });

  it("skips what is not an element of the page: comments, scripts, styles, head matter, closing tags", () => {
    const html = `<!-- <b>not</b> -->\n<head><meta charset="utf-8"><title>T</title><script>if (a<b && c>d) x("<i>")</script><style>a>b{}</style></head>\n<textarea><p>raw</p></textarea>\n<p>real</p>`;
    const out = stampHtml(html, "x.html");
    expect([...out.matchAll(/data-src="([^"]+)"/g)].map((m) => m[1])).toEqual(["x.html:3:1", "x.html:4:1"]);
    expect(out.replace(/ data-src="[^"]*"/g, "")).toBe(html);
  });

  it("leaves a tag that already says where it came from, and copes with odd attributes", () => {
    expect(stampHtml(`<p data-src="a.tsx:1:1">x</p>`, "p.html")).toBe(`<p data-src="a.tsx:1:1">x</p>`);
    expect(stampHtml(`<a title="a > b" href=x>y</a>`, "p.html")).toBe(`<a data-src="p.html:1:1" title="a > b" href=x>y</a>`);
    expect(stampHtml(`<br/><img src=a.png />`, "p.html")).toBe(`<br data-src="p.html:1:1"/><img data-src="p.html:1:6" src=a.png />`);
    expect(stampHtml("a < b and c > d", "p.html")).toBe("a < b and c > d");
  });

  it("only ever adds attributes: any text comes back unchanged once they are taken out again", () => {
    fc.assert(
      fc.property(fc.array(fc.constantFrom("<div>", "</div>", "<p class='a'>", "text", "\n", "<!--", "-->", "<script>", "</script>", "<", ">", "\"", "'", "<br/>", "<a href=\"x>y\">", "  ", "<style>", "</style>", "<h1", "é", "<svg><path d='M0 0'/></svg>"), { maxLength: 30 }), (parts) => {
        const html = parts.join("");
        const out = stampHtml(html, "f.html");
        expect(out.replace(/ data-src="f\.html:\d+:\d+"/g, "")).toBe(html);
        for (const m of out.matchAll(/data-src="(f\.html:\d+:\d+)"/g)) {
          const at = parseStamp(m[1]!)!;
          // Each stamp points at a "<" in the original.
          expect(html.split("\n")[at.line - 1]?.[at.col - 1]).toBe("<");
        }
      }),
      { numRuns: 400 },
    );
  });
});

describe("contentType", () => {
  it("goes by the extension, whatever its case, and calls the unknown plain bytes", () => {
    expect(contentType("A.HTML")).toBe("text/html; charset=utf-8");
    expect(contentType("x.tar.gz")).toBe("application/octet-stream");
    expect(contentType("noext")).toBe("application/octet-stream");
    expect(contentType("clip.MP4")).toBe("video/mp4");
  });
});
