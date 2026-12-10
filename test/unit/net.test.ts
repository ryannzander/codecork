import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import { parseQuickReply, quickPrompt } from "../../src/core/claude/quick";
import { HtmlInjector } from "../../src/core/inject";
import { APPROVE_TOOL, McpServer, TOOLS } from "../../src/core/mcp";
import { PreviewProxy } from "../../src/core/proxy";
import type { OverlayMessage } from "../../src/core/protocol";

const inject = async (chunks: (string | Buffer)[]): Promise<string> => {
  const out: Buffer[] = [];
  for await (const c of Readable.from(chunks.map((c) => Buffer.from(c))).pipe(new HtmlInjector("<S>"))) out.push(c as Buffer);
  return Buffer.concat(out).toString("utf8");
};

describe("HtmlInjector", () => {
  it("inserts right after <head>", async () => {
    expect(await inject(["<!doctype html><html><head><title>x</title></head><body>é</body></html>"])).toBe(
      "<!doctype html><html><head><S><title>x</title></head><body>é</body></html>",
    );
  });

  it("handles attributes and a tag split across chunks", async () => {
    expect(await inject(["<html><he", 'ad lang="en">', "<body>"])).toBe('<html><head lang="en"><S><body>');
  });

  it("does not mistake <header> for <head>", async () => {
    expect(await inject(["<body><header>x</header></body>"])).toBe("<body><header>x</header></body><S>");
  });

  it("keeps multi-byte characters intact across chunk boundaries", async () => {
    const bytes = Buffer.from("<head>日本語</head>");
    expect(await inject([bytes.subarray(0, 8), bytes.subarray(8)])).toBe("<head><S>日本語</head>");
  });

  it("appends when there is no head, without holding a large body back", async () => {
    const big = "x".repeat(70_000);
    expect(await inject([big, "tail"])).toBe(`${big}tail<S>`);
  });
});

describe("parseQuickReply", () => {
  it("reads edit blocks and trims the wrapping newlines only", () => {
    const reply = parseQuickReply(`<edit path="a.tsx">\n<old>  foo\n  bar</old>\n<new>\n  baz\n</new>\n</edit>`);
    expect(reply).toEqual({ kind: "edits", edits: [{ path: "a.tsx", old: "  foo\n  bar", new: "  baz" }] });
  });

  it("reads several blocks", () => {
    const one = `<edit path="a.tsx"><old>a</old><new>b</new></edit>`;
    const reply = parseQuickReply(`${one}\n<edit path="b.tsx"><old>c</old><new></new></edit>`);
    expect(reply.kind === "edits" && reply.edits.map((e) => e.path)).toEqual(["a.tsx", "b.tsx"]);
  });

  it("reads an escalation and rejects prose", () => {
    expect(parseQuickReply("<escalate>needs a new file</escalate>")).toEqual({ kind: "escalate", reason: "needs a new file" });
    expect(parseQuickReply("Sure! I changed it.").kind).toBe("invalid");
  });
});

describe("quickPrompt", () => {
  it("names the request, the element and each file", () => {
    const text = quickPrompt({
      prompt: "make it red",
      url: "http://127.0.0.1:5000/about?x=1",
      target: { src: "components/ui/button.tsx:11:10", use: "app/page.tsx:18:9", tag: "button", classes: "px-4", text: "Get started", html: "", rect: { x: 0, y: 0, w: 1, h: 1 } },
      parts: [],
      files: [{ path: "app/page.tsx", code: "CODE", fromLine: 1, toLine: 30, totalLines: 30, role: "uses the component" }],
    });
    expect(text).toContain("Change requested: make it red");
    expect(text).toContain("Page: /about?x=1");
    expect(text).toContain('rendered by the component used at app/page.tsx:18:9');
    expect(text).toContain('<file path="app/page.tsx" shows="whole file" role="uses the component">\nCODE\n</file>');
  });
});

describe("McpServer", () => {
  const server = new McpServer();
  afterEach(() => server.stop());
  const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

  it("speaks enough MCP for a client to list and call tools", async () => {
    await server.start();
    const { id, url } = server.open();
    const init = await (await post(url, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } })).json();
    expect(init.result).toMatchObject({ protocolVersion: "2025-03-26", capabilities: { tools: {} } });
    expect((await post(url, { jsonrpc: "2.0", method: "notifications/initialized" })).status).toBe(202);
    const list = await (await post(url, { jsonrpc: "2.0", id: 2, method: "tools/list" })).json();
    // The model's tools, plus the one the CLI itself calls to ask for permission.
    expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual([...TOOLS.map((t) => t.name), APPROVE_TOOL]);

    // No task attached yet.
    const early = await (await post(url, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "edit", arguments: {} } })).json();
    expect(early.result.isError).toBe(true);

    server.bind(id, async (name, args) => ({ text: `${name}:${String(args.path)}` }));
    const call = await (await post(url, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "open_file", arguments: { path: "a.tsx" } } })).json();
    expect(call.result).toEqual({ content: [{ type: "text", text: "open_file:a.tsx" }], isError: false });

    const unknown = await (await post(url, { jsonrpc: "2.0", id: 5, method: "nope" })).json();
    expect(unknown.error.code).toBe(-32601);
  });

  it("refuses unknown sessions, browsers and closed sessions", async () => {
    await server.start();
    const { id, url } = server.open();
    const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
    expect((await post(url.replace(id, "guess"), ping)).status).toBe(404);
    expect((await post(url, ping, { origin: "https://evil.example" })).status).toBe(404);
    expect((await fetch(url)).status).toBe(405);
    expect((await post(url, ping)).status).toBe(200);
    server.close(id);
    expect((await post(url, ping)).status).toBe(404);
  });
});

describe("PreviewProxy", () => {
  let upstream: http.Server;
  let proxy: PreviewProxy;
  const seen: http.IncomingHttpHeaders[] = [];

  const boot = async (): Promise<string> => {
    seen.length = 0;
    upstream = http.createServer((req, res) => {
      seen.push(req.headers);
      if (req.url === "/asset.js") {
        res.writeHead(200, { "content-type": "text/javascript", "content-length": "9" });
        res.end("let a = 1");
      } else if (req.url === "/sets-cookies") {
        res.writeHead(200, { "content-type": "text/plain", "set-cookie": ["codecork=planted; Path=/", "mine=1; Path=/", "CodeCork=planted-too"] });
        res.end("ok");
      } else if (req.url === "/sets-only-ours") {
        res.writeHead(200, { "content-type": "text/plain", "set-cookie": "codecork=planted" });
        res.end("ok");
      } else if (req.url === "/redirect") {
        res.writeHead(307, { location: `http://localhost:${(upstream.address() as AddressInfo).port}/there` });
        res.end();
      } else {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "x-frame-options": "DENY", "content-security-policy": "default-src 'self'" });
        res.end("<html><head></head><body>hi</body></html>");
      }
    });
    const echo = new WebSocketServer({ server: upstream, path: "/_next/hmr" });
    echo.on("connection", (ws, req) => ws.send(`origin=${req.headers.origin} host=${req.headers.host}`));
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    const port = (upstream.address() as AddressInfo).port;
    proxy = new PreviewProxy({ target: `http://localhost:${port}`, overlay: () => "OVERLAY", greeting: () => [{ type: "config", modifier: "alt", quickCrop: false }] });
    await proxy.start();
    return proxy.origin;
  };

  afterEach(async () => {
    await proxy?.stop();
    upstream?.closeAllConnections();
    await new Promise((r) => upstream?.close(r));
  });

  it("injects the overlay into HTML and drops framing headers", async () => {
    const origin = await boot();
    const res = await fetch(`${origin}/`, { headers: { accept: "text/html" } });
    expect(await res.text()).toBe('<html><head><script src="/__codecork/overlay.js" data-codecork async></script></head><body>hi</body></html>');
    expect(res.headers.get("x-frame-options")).toBeNull();
    expect(res.headers.get("content-security-policy")).toBeNull();
    expect(seen[0]?.["accept-encoding"]).toBe("identity");
    expect(seen[0]?.host).toMatch(/^localhost:\d+$/);
  });

  it("keeps the app's own cookie away from the dev server, in both directions", async () => {
    const origin = await boot();
    await fetch(`${origin}/asset.js`, { headers: { cookie: "theme=dark; codecork=the-window-token; session=abc" } });
    expect(seen[0]?.cookie).toBe("theme=dark; session=abc");
    await fetch(`${origin}/asset.js`, { headers: { cookie: "codecork=the-window-token" } });
    expect(seen[1]?.cookie).toBeUndefined();
    await fetch(`${origin}/asset.js`, { headers: { cookie: "CodeCork=x; codecorker=kept" } });
    expect(seen[2]?.cookie).toBe("codecorker=kept");
    // The previewed app cannot plant a cookie of that name either.
    const res = await fetch(`${origin}/sets-cookies`);
    expect(res.headers.getSetCookie()).toEqual(["mine=1; Path=/"]);
    expect((await fetch(`${origin}/sets-only-ours`)).headers.getSetCookie()).toEqual([]);
  });

  it("answers only to this machine's own names", async () => {
    const origin = await boot();
    const port = Number(new URL(origin).port);
    const get = (host: string): Promise<number> =>
      new Promise((resolve, reject) => {
        http.get({ host: "127.0.0.1", port, path: "/asset.js", headers: { host } }, (res) => resolve(res.statusCode ?? 0)).on("error", reject);
      });
    for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`]) expect(await get(host), host).toBe(200);
    const before = seen.length;
    for (const host of [`evil.example:${port}`, "evil.example", `localhost.evil.example:${port}`, `127.0.0.1.evil.example:${port}`]) expect(await get(host), `host "${host}"`).toBe(403);
    expect(seen.length).toBe(before);
    // The same for a socket meant for the dev server.
    const ws = new WebSocket(`ws://127.0.0.1:${port}/_next/hmr`, { headers: { host: `evil.example:${port}` } });
    const outcome = await new Promise<string>((resolve) => {
      ws.on("open", () => resolve("open"));
      ws.on("unexpected-response", (_req, res) => resolve(String(res.statusCode)));
      ws.on("error", () => resolve("error"));
    });
    ws.terminate();
    expect(outcome).toBe("403");
  });

  it("passes other responses through untouched and serves the overlay", async () => {
    const origin = await boot();
    const asset = await fetch(`${origin}/asset.js`);
    expect(await asset.text()).toBe("let a = 1");
    expect(asset.headers.get("content-length")).toBe("9");
    expect(await (await fetch(`${origin}/__codecork/overlay.js`)).text()).toBe("OVERLAY");
  });

  it("keeps redirects on the proxy", async () => {
    const origin = await boot();
    const res = await fetch(`${origin}/redirect`, { redirect: "manual" });
    expect(res.headers.get("location")).toBe("/there");
  });

  it("serves a waiting page while the dev server is down", async () => {
    const origin = await boot();
    proxy.setTarget("http://127.0.0.1:1");
    const res = await fetch(`${origin}/`, { headers: { accept: "text/html" } });
    expect(res.status).toBe(502);
    expect(await res.text()).toContain("Waiting for the dev server");
  });

  it("tunnels the dev server's websockets with a rewritten origin", async () => {
    const origin = await boot();
    const ws = new WebSocket(`${origin.replace("http", "ws")}/_next/hmr`, { origin });
    const first = await new Promise<string>((resolve, reject) => {
      ws.on("message", (d) => resolve(String(d)));
      ws.on("error", reject);
    });
    ws.close();
    expect(first).toMatch(/^origin=http:\/\/localhost:\d+ host=localhost:\d+$/);
  });

  it("opens the overlay channel only to its own pages", async () => {
    const origin = await boot();
    const url = `${origin.replace("http", "ws")}/__codecork/ws`;
    const open = (opts: object): Promise<string> =>
      new Promise((resolve) => {
        const ws = new WebSocket(url, opts);
        ws.on("message", (d) => {
          resolve(String(d));
          ws.close();
        });
        ws.on("error", (e) => resolve(`refused: ${e.message}`));
      });
    expect(await open({ origin })).toBe('{"type":"config","modifier":"alt","quickCrop":false}');
    expect(await open({ origin: "https://evil.example" })).toMatch(/refused.*403/);
    expect(await open({})).toMatch(/refused.*403/);
    // DNS rebinding: the attacker's name resolves to loopback, so Origin matches Host but Host is not local.
    expect(await open({ origin: "http://evil.example:1234", headers: { host: "evil.example:1234" } })).toMatch(/refused.*403/);
  });

  it("delivers overlay messages and broadcasts replies", async () => {
    const origin = await boot();
    const got = new Promise<OverlayMessage>((resolve) => proxy.on("message", (m) => resolve(m)));
    const ws = new WebSocket(`${origin.replace("http", "ws")}/__codecork/ws`, { origin });
    const frames: string[] = [];
    ws.on("message", (d) => frames.push(String(d)));
    await new Promise((r) => ws.on("open", r));
    ws.send(JSON.stringify({ type: "undo" }));
    ws.send("not json");
    expect(await got).toEqual({ type: "undo" });
    proxy.broadcast({ type: "toast", text: "hi" });
    await new Promise((r) => setTimeout(r, 50));
    expect(frames.at(-1)).toBe('{"type":"toast","text":"hi"}');
    ws.close();
  });
});
