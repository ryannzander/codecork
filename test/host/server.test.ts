/** The local server behind the window: who may talk to it, what it serves, and the socket that carries every call. */
import * as http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { App } from "../../src/host/app";
import { Server } from "../../src/host/server";
import type { ToShell } from "../../src/shell/protocol";
import { makeProject, sleep, tmp, waitFor } from "../fixtures/harness";
import { makeDist, TestHost } from "../fixtures/host";
import { fc } from "../fixtures/prop";

interface Reply {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

let host: TestHost;
beforeAll(async () => {
  host = await TestHost.start({ token: "tok-EN_123" });
});
afterAll(() => host.stop());

/** A request with full control over the path and headers, which fetch would tidy up. */
function request(pathname: string, opts: { method?: string; headers?: Record<string, string>; cookie?: string | null; port?: number; body?: string } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { ...opts.headers };
    if (opts.cookie !== null && !("cookie" in headers)) headers.cookie = opts.cookie ?? `codecork=${host.token}`;
    const req = http.request({ host: "127.0.0.1", port: opts.port ?? host.port, path: pathname, method: opts.method ?? "GET", headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end(opts.body);
  });
}

/** Opens the socket the way the page does and collects what arrives. */
function connect(opts: { cookie?: string | null; origin?: string; path?: string; hostHeader?: string } = {}): Promise<{ ws: WebSocket; got: ToShell[]; rpc: (method: string, args?: unknown, service?: string) => Promise<Extract<ToShell, { type: "result" }>> }> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {};
    if (opts.cookie !== null) headers.cookie = opts.cookie ?? `codecork=${host.token}`;
    if (opts.hostHeader) headers.host = opts.hostHeader;
    const ws = new WebSocket(`ws://127.0.0.1:${host.port}${opts.path ?? "/ws"}`, { headers, origin: opts.origin });
    const got: ToShell[] = [];
    let next = 1;
    ws.on("message", (raw) => got.push(JSON.parse(String(raw)) as ToShell));
    ws.once("error", reject);
    ws.once("open", () =>
      resolve({
        ws,
        got,
        rpc: async (method, args = [], service = "app") => {
          const id = next++;
          ws.send(JSON.stringify({ type: "rpc", id, service, method, args }));
          return waitFor(() => got.find((m): m is Extract<ToShell, { type: "result" }> => m.type === "result" && m.id === id), `the reply to ${service}.${method}`);
        },
      }),
    );
  });
}

const refused = (opts: Parameters<typeof connect>[0]): Promise<string> =>
  connect(opts).then(
    ({ ws }) => {
      ws.close();
      return "connected";
    },
    (err: Error) => `refused: ${err.message}`,
  );

describe("who may talk to the server", () => {
  it("trades the token in the address for a cookie scripts cannot read", async () => {
    const res = await request(`/?t=${host.token}`, { cookie: null });
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe("/");
    expect(res.headers["set-cookie"]).toEqual([`codecork=${host.token}; Path=/; HttpOnly; SameSite=Strict`]);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(host.url).toBe(`http://127.0.0.1:${host.port}/?t=${host.token}`);
  });

  it("turns away a wrong or missing token, and any address without the cookie", async () => {
    for (const t of ["", "nope", host.token.slice(0, -1), `${host.token}x`, host.token.toUpperCase(), "%00", encodeURIComponent("é".repeat(5))]) {
      const res = await request(`/?t=${t}`, { cookie: null });
      expect(res.status, t).toBe(403);
      expect(res.body).toBe("This link has expired. Open CodeCork again.");
      expect(res.headers["set-cookie"]).toBeUndefined();
    }
    // A stale link does not work even from a window that is already in.
    expect((await request("/?t=old")).status).toBe(403);
    for (const path of ["/", "/shell/main.js", "/shell/main.css", "/nope", "/?x=1"]) {
      const res = await request(path, { cookie: null });
      expect(res.status, path).toBe(403);
      expect(res.body).not.toContain("__BOOT__");
    }
    for (const cookie of ["codecork=", "codecork=nope", `codecork=${host.token}x`, `xcodecork=${host.token}`, `other=${host.token}`, `codecork =${host.token}`, ""]) {
      expect((await request("/", { cookie })).status, cookie).toBe(403);
    }
  });

  it("finds its cookie among others", async () => {
    for (const cookie of [`codecork=${host.token}`, `a=b; codecork=${host.token}; c=d`, `a=b;codecork=${host.token}`, `theme=dark;  codecork=${host.token}`]) {
      expect((await request("/", { cookie })).status, cookie).toBe(200);
    }
  });

  it("is not fooled by a second cookie of the same name planted ahead of its own", async () => {
    // Cookies are shared between ports of one host, so a page on another port can add one; it must neither let it in nor lock the window out.
    expect((await request("/", { cookie: `codecork=planted; codecork=${host.token}` })).status).toBe(200);
    expect((await request("/", { cookie: `codecork=${host.token}; codecork=planted` })).status).toBe(200);
    for (const cookie of ["codecork=planted; codecork=also-planted", `xcodecork=${host.token}`, `codecork =${host.token}x`, `other=codecork=${host.token}`]) {
      expect((await request("/", { cookie })).status, cookie).toBe(403);
    }
  });

  it("answers only to its own loopback name, so no other site's address can reach it", async () => {
    expect((await request("/", { headers: { host: `localhost:${host.port}` } })).status).toBe(200);
    expect((await request("/", { headers: { host: `LOCALHOST:${host.port}` } })).status).toBe(200);
    for (const name of ["evil.example", `evil.example:${host.port}`, "127.0.0.1", `127.0.0.1:${host.port + 1}`, `localhost.evil.example:${host.port}`, `[::1]:${host.port}`]) {
      const res = await request("/", { headers: { host: name } });
      expect(res.status, `host "${name}"`).toBe(403);
      expect(res.body).toBe("");
      // Even the token link is dead from another name.
      expect((await request(`/?t=${host.token}`, { headers: { host: name }, cookie: null })).status, name).toBe(403);
    }
  });

  it("only reads: every other method is refused", async () => {
    for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"]) expect((await request("/", { method })).status, method).toBe(405);
    expect((await request("/shell/main.js", { method: "POST" })).status).toBe(405);
  });

  it("takes what a closing window still had to save, from the app's own page only", async () => {
    const origin = `http://127.0.0.1:${host.port}`;
    const key = "last-words-test";
    const send = (body: string, o: { origin?: string; cookie?: string | null } = {}) =>
      request("/ui", { method: "POST", body, cookie: o.cookie, headers: o.origin === "" ? {} : { origin: o.origin ?? origin } });
    const stored = async (): Promise<unknown> => JSON.parse((await request("/")).body.match(/window\.__BOOT__=(.*?)<\/script>/)![1]!).ui[key];

    expect((await send(JSON.stringify([[key, { a: 1 }]]))).status).toBe(204);
    expect(await stored()).toEqual({ a: 1 });
    // No cookie, no origin, or another page's origin: nothing changes.
    expect((await send(JSON.stringify([[key, "x"]]), { cookie: null })).status).toBe(403);
    expect((await send(JSON.stringify([[key, "x"]]), { origin: "" })).status).toBe(403);
    expect((await send(JSON.stringify([[key, "x"]]), { origin: "http://evil.example" })).status).toBe(403);
    expect((await send(JSON.stringify([[key, "x"]]), { origin: `http://127.0.0.1:${host.port + 1}` })).status).toBe(403);
    expect(await stored()).toEqual({ a: 1 });
    // Nonsense is refused, and too much is cut off.
    expect((await send("not json")).status).toBe(400);
    expect((await send(JSON.stringify({ [key]: 1 }))).status).toBe(400);
    expect((await send(JSON.stringify(Array.from({ length: 51 }, () => [key, 1])))).status).toBe(400);
    expect((await send(JSON.stringify([[key, "y".repeat(600_000)]])).catch(() => ({ status: 413 }))).status).toBe(413);
    expect((await send(JSON.stringify([[7, "x"], "x", [key, null]]))).status).toBe(204);
    expect(await stored()).toBeUndefined();
    // Only that one address takes a POST.
    expect((await request("/ui", { method: "PUT", body: "[]", headers: { origin } })).status).toBe(405);
    expect((await request("/ui")).status).toBe(404);
  });

  it("makes up a token when it is given none, or an empty one", async () => {
    const app = new App({ dataDir: tmp(), dist: host.dist, version: "t" });
    const a = new Server(app);
    const b = new Server(app, { token: "" });
    expect(a.token).toMatch(/^[0-9a-f]{48}$/);
    expect(b.token).toMatch(/^[0-9a-f]{48}$/);
    expect(a.token).not.toBe(b.token);
    const port = await b.listen();
    expect((await request(`/?t=${b.token}`, { cookie: null, port })).status).toBe(302);
    expect((await request("/?t=", { cookie: null, port })).status).toBe(403);
    await b.close();
    await app.dispose();
  });
});

describe("what the server serves", () => {
  /** Script tags the page is written with: the boot data, the shell, and the theme check. */
  const SCRIPTS = 3;
  const bootOf = (html: string): { state: { settings: { theme: string }; version: string }; ui: Record<string, unknown>; token: string } => {
    const m = /<script>window\.__BOOT__=(.*)<\/script>\n<script type="module"/.exec(html);
    if (!m) throw new Error("no boot data in the page");
    // What a browser would do with the script text.
    return new Function(`return ${m[1]}`)() as ReturnType<typeof bootOf>;
  };

  it("the page, born with the app's state and never cached", async () => {
    const res = await request("/");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["content-security-policy"]).toContain("default-src 'self'");
    // No other page may put the window in a frame.
    expect(res.headers["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(res.body).toContain(`<html lang="en" data-theme="dark" data-platform="${process.platform === "darwin" ? "mac" : process.platform === "win32" ? "win" : "linux"}">`);
    expect(res.body).toContain("<style>body { margin: 0 }\n</style>");
    expect(res.body).toContain('<link rel="modulepreload" href="/shell/main.js">');
    expect(res.body).toMatch(/<script type="module" src="\/shell\/main\.js"[^>]*><\/script>/);
    const boot = bootOf(res.body);
    expect(boot.token).toBe("");
    expect(boot.state).toEqual(JSON.parse(JSON.stringify(host.state())));
    // The token is nowhere in the page for a script to find.
    expect(res.body).not.toContain(host.token);
    expect((await request("/?x=1")).status).toBe(200);
  });

  it("keeps text from chats and settings from breaking out of the page's script", async () => {
    const nasty = `</script><script>window.pwned=1</script><!-- ${String.fromCharCode(0x2028)} ${String.fromCharCode(0x2029)} \\u003c "quotes" 'single' </SCRIPT>`;
    await host.call("saveUi", "layout", { note: nasty, [nasty]: 1 });
    await host.call("settings", { shell: nasty, theme: "light" });
    const res = await request("/");
    expect(res.body.split("</script>")).toHaveLength(SCRIPTS + 1);
    expect(res.body).not.toMatch(/<\/script><script>window\.pwned/i);
    expect(res.body).not.toContain(String.fromCharCode(0x2028));
    expect(res.body).not.toContain(String.fromCharCode(0x2029));
    expect(res.body).toContain('data-theme="light"');
    const boot = bootOf(res.body);
    expect(boot.ui.layout).toEqual({ note: nasty, [nasty]: 1 });
    expect((boot.state.settings as unknown as { shell: string }).shell).toBe(nasty);
    await host.call("saveUi", "layout", null);
    await host.call("settings", { shell: "", theme: "dark" });
  });

  it("survives any text at all in the boot data", async () => {
    await fc.assert(
      fc.asyncProperty(fc.string({ unit: "binary", maxLength: 40 }), fc.constantFrom("</script>", "<!--", "]]>", " ", "<script", ""), async (text, extra) => {
        const value = `${text}${extra}${text}`;
        await host.call("saveUi", "fuzz", value);
        const res = await request("/");
        expect(res.body.split(/<\/script>/i)).toHaveLength(SCRIPTS + 1);
        expect(bootOf(res.body).ui.fuzz).toBe(JSON.parse(JSON.stringify(value)));
      }),
      { numRuns: 150 },
    );
    await host.call("saveUi", "fuzz", null);
  });

  it("the shell's files, with a type for each kind", async () => {
    const js = await request("/shell/main.js");
    expect(js).toMatchObject({ status: 200, body: "console.log('shell');\n" });
    expect(js.headers).toMatchObject({ "content-type": "text/javascript; charset=utf-8", "content-length": "22", "cache-control": "no-cache", "x-content-type-options": "nosniff" });
    // The window may keep its copy: asked again with the tag it was given, the answer is "still the same", with no body.
    const tag = js.headers.etag as string;
    expect(tag).toMatch(/^"[\w-]{22}"$/);
    expect(await request("/shell/main.js", { headers: { "if-none-match": tag } })).toMatchObject({ status: 304, body: "" });
    expect((await request("/shell/main.js", { headers: { "if-none-match": '"something-else"' } })).status).toBe(200);
    expect((await request("/shell/main.css")).headers.etag).not.toBe(tag);
    expect((await request("/shell/main.css")).headers["content-type"]).toBe("text/css; charset=utf-8");
    expect((await request("/shell/deep/model.onnx")).headers["content-type"]).toBe("application/octet-stream");
    expect((await request("/shell/data.unknown")).headers["content-type"]).toBe("application/octet-stream");
    expect((await request("/shell/main.js?v=2")).status).toBe(200);
    expect((await request("/shell/main%2Ejs")).status).toBe(200);
    const head = await request("/shell/main.js", { method: "HEAD" });
    expect(head).toMatchObject({ status: 200, body: "" });
    expect(head.headers["content-length"]).toBe("22");
  });

  it("nothing outside the shell folder, however the path is dressed up", async () => {
    for (const path of [
      "/shell/../secret.txt",
      "/shell/%2e%2e/secret.txt",
      "/shell/..%2fsecret.txt",
      "/shell/%2e%2e%2fsecret.txt",
      "/shell/deep/../../secret.txt",
      "/shell/deep/%2e%2e/%2e%2e/secret.txt",
      "/shell/..%5csecret.txt",
      "/shell/%2e%2e/%2e%2e/%2e%2e/%2e%2e/%2e%2e/etc/passwd",
      "/shell//etc/passwd",
      "/shell/%2Fetc%2Fpasswd",
      "/shell/",
      "/shell/deep",
      "/shell/nope.js",
      "/shell/main.js%00.png",
      "/shell/%00",
      "/secret.txt",
      "/overlay.js",
      "/shellx/main.js",
      "/shell",
      "/ws",
    ]) {
      const res = await request(path);
      expect(res.status, path).toBe(404);
      expect(res.body, path).toBe("");
    }
    // A path that climbs out of /shell is just another address: here, the page itself.
    expect((await request("/shell/..")).body).toContain("<!doctype html>");
    expect((await request("/shell/%E0%A4%A")).status).toBe(400);
    expect((await request("/shell/%")).status).toBe(400);
  });

  it("answers any path with a plain status, never an error page or a hang", async () => {
    const segment = fc.constantFrom("..", ".", "%2e%2e", "%2f", "shell", "deep", "main.js", "secret.txt", "%00", "%", "%zz", "?", "#", "\\", "//", "etc", "passwd", "é", "%C3%A9", " ");
    await fc.assert(
      fc.asyncProperty(fc.array(segment, { maxLength: 8 }), async (parts) => {
        const path = `/shell/${parts.join("/")}`.replace(/ /g, "%20");
        const res = await request(path);
        expect([200, 400, 404]).toContain(res.status);
        if (res.status === 200 && !res.body.startsWith("<!doctype html>")) expect(["console.log('shell');\n", "body { margin: 0 }\n", "?", "\u0000\u0001\u0002\u0003"]).toContain(res.body);
        expect(res.body).not.toContain("outside the shell folder");
      }),
      { numRuns: 300 },
    );
  });
});

describe("the socket", () => {
  it("opens for the window, and says where things stand straight away", async () => {
    const { ws, got } = await connect();
    const first = await waitFor(() => got[0], "the first message");
    expect(first).toEqual({ type: "state", state: JSON.parse(JSON.stringify(host.state())) });
    ws.close();
  });

  it("refuses anyone without the cookie, from another site, by another name, or at another path", async () => {
    expect(await refused({ cookie: null })).toMatch(/^refused/);
    expect(await refused({ cookie: "codecork=wrong" })).toMatch(/^refused/);
    expect(await refused({ origin: "https://evil.example" })).toMatch(/^refused/);
    expect(await refused({ origin: `http://127.0.0.1:${host.port + 1}` })).toMatch(/^refused/);
    expect(await refused({ origin: "null" })).toMatch(/^refused/);
    expect(await refused({ hostHeader: `evil.example:${host.port}` })).toMatch(/^refused/);
    expect(await refused({ path: "/" })).toMatch(/^refused/);
    expect(await refused({ path: "/ws/extra" })).toMatch(/^refused/);
    expect(await refused({ path: "/shell/main.js" })).toMatch(/^refused/);
    expect(await refused({ origin: `http://127.0.0.1:${host.port}` })).toBe("connected");
    expect(await refused({ origin: `http://localhost:${host.port}` })).toBe("connected");
    expect(await refused({ path: "/ws?x=1" })).toBe("connected");
  });

  it("carries calls and their answers, errors included", async () => {
    const { ws, rpc } = await connect();
    expect(await rpc("state")).toMatchObject({ ok: true, value: { version: "0.0.0-test", project: null } });
    // Nothing to return comes back as null, so the reply is still valid JSON.
    expect(await rpc("saveUi", ["k", 1])).toEqual({ type: "result", id: 2, ok: true, value: null });
    expect(await rpc("nope")).toEqual({ type: "result", id: 3, ok: false, error: "Unknown call app.nope" });
    expect(await rpc("state", [], "nope")).toMatchObject({ ok: false, error: "Unknown call nope.state" });
    expect(await rpc("toString")).toMatchObject({ ok: false, error: "Unknown call app.toString" });
    expect(await rpc("__proto__")).toMatchObject({ ok: false, error: "Unknown call app.__proto__" });
    expect(await rpc("read", ["x"], "files")).toMatchObject({ ok: false, error: "No project is open" });
    // Arguments that are not a list count as none.
    expect(await rpc("browse", "not a list")).toMatchObject({ ok: true });
    expect(await rpc("openProject", { 0: "/x" })).toMatchObject({ ok: true, value: { error: "No folder given" } });
    expect(host.logs.some((l) => l.includes("app.nope failed: Unknown call app.nope"))).toBe(true);
    ws.close();
  });

  it("cuts a long error down before sending it", async () => {
    host.app.register("test", { boom: (() => Promise.reject(new Error("x".repeat(5000)))) as never, odd: (() => Promise.reject("just a string")) as never, nothing: (() => Promise.reject(undefined)) as never });
    const { ws, rpc } = await connect();
    const res = await rpc("boom", [], "test");
    expect(res.ok === false && res.error).toHaveLength(500);
    expect(await rpc("odd", [], "test")).toMatchObject({ ok: false, error: "just a string" });
    expect(await rpc("nothing", [], "test")).toMatchObject({ ok: false, error: "undefined" });
    ws.close();
  });

  it("ignores anything that is not a call, and keeps working", async () => {
    const { ws, got, rpc } = await connect();
    await waitFor(() => got.length === 1, "the first state");
    for (const junk of ["", "not json", "{", "null", "42", "[]", '"rpc"', '{"type":"rpc"}', '{"type":"rpc","id":"1","service":"app","method":"state"}', '{"type":"rpc","id":1,"service":5,"method":"state"}', '{"type":"rpc","id":1,"service":"app","method":null}', '{"type":"other","id":1,"service":"app","method":"state"}', '{"type":"result","id":1,"ok":true}']) {
      ws.send(junk);
    }
    ws.send(Buffer.from([0xff, 0xfe, 0x00, 0x01]));
    await sleep(60);
    expect(got.filter((m) => m.type === "result")).toEqual([]);
    expect(await rpc("state")).toMatchObject({ ok: true });
    ws.close();
  });

  it("sends every window what happens, and stops when a window goes away", async () => {
    const a = await connect();
    const b = await connect();
    await waitFor(() => a.got.length >= 1 && b.got.length >= 1, "both first states");
    const root = makeProject();
    expect(await a.rpc("openProject", [root])).toMatchObject({ ok: true, value: { ok: true } });
    await waitFor(() => b.got.some((m) => m.type === "state" && m.state.project?.path === root), "the other window to hear about the project");
    b.ws.close();
    await waitFor(() => b.ws.readyState === WebSocket.CLOSED, "the socket to close");
    const seen = b.got.length;
    await a.rpc("closeProject");
    await sleep(30);
    expect(b.got.length).toBe(seen);
    a.ws.close();
  });

  it("takes a big message and a burst of calls without losing any", async () => {
    const { ws, rpc, got } = await connect();
    const big = "x".repeat(150_000);
    expect(await rpc("saveUi", ["big", big])).toMatchObject({ ok: true });
    expect(host.app.boot().ui.big).toBe(big);
    await host.call("saveUi", "big", null);
    const before = got.filter((m) => m.type === "result").length;
    for (let i = 0; i < 300; i++) ws.send(JSON.stringify({ type: "rpc", id: 1000 + i, service: "app", method: i % 2 ? "state" : "browse", args: [] }));
    await waitFor(() => got.filter((m) => m.type === "result").length === before + 300, "300 replies");
    const ids = got.flatMap((m) => (m.type === "result" && m.id >= 1000 ? [m.id] : []));
    expect(new Set(ids).size).toBe(300);
    ws.close();
  });

  it("drops every window when the server closes", async () => {
    const other = await TestHost.start({ dist: makeDist() });
    const ws = new WebSocket(`ws://127.0.0.1:${other.port}/ws`, { headers: { cookie: `codecork=${other.token}` } });
    await new Promise((resolve, reject) => ws.once("open", resolve).once("error", reject));
    await other.stop();
    await waitFor(() => ws.readyState === WebSocket.CLOSED, "the socket to be dropped");
    await expect(fetch(other.origin)).rejects.toThrow();
    // Stopping twice is fine.
    await other.stop();
  });
});

describe("the address it listens on", () => {
  it("takes the port it prefers when that is free, and any other when it is not", async () => {
    const blocker = http.createServer();
    await new Promise<void>((r) => blocker.listen(0, "127.0.0.1", r));
    const taken = (blocker.address() as { port: number }).port;
    const make = (preferPort: number): { app: App; server: Server } => {
      const app = new App({ dataDir: tmp("codecork-data-"), dist: makeDist(), version: "0.0.0-test", log: () => undefined });
      return { app, server: new Server(app, { preferPort, token: "t" }) };
    };
    const busy = make(taken);
    try {
      const port = await busy.server.listen();
      expect(port).not.toBe(taken);
      expect(port).toBeGreaterThan(0);
      // The port the first one settled on is now free to be preferred by nobody else: a second server asks for it and is turned away too.
      const second = make(port);
      try {
        expect(await second.server.listen()).not.toBe(port);
      } finally {
        await second.server.close();
        await second.app.dispose();
      }
      await new Promise<void>((r) => blocker.close(() => r()));
      const again = make(taken);
      try {
        expect(await again.server.listen()).toBe(taken);
      } finally {
        await again.server.close();
        await again.app.dispose();
      }
    } finally {
      await busy.server.close();
      await busy.app.dispose();
      if (blocker.listening) blocker.close();
    }
  });
});
