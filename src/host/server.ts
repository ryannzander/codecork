/**
 * Serves the window: one HTML page with its state already in it, the shell's
 * scripts, and a websocket for everything after that. Bound to loopback, and
 * every request has to carry the token the page was opened with.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { APP_COOKIE } from "../core/net";
import type { Boot, ToHost, ToShell } from "../shell/protocol";
import type { App } from "./app";

const COOKIE = APP_COOKIE;
/** U+2028 and U+2029 end a line in script source but not in JSON. */
const LINE_SEPARATORS = new RegExp(`[${String.fromCharCode(0x2028)}${String.fromCharCode(0x2029)}]`, "g");
const TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".map": "application/json",
  ".json": "application/json",
  ".wasm": "application/wasm",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".onnx": "application/octet-stream",
  ".bin": "application/octet-stream",
};

/** Static files above this size are read from disk each time instead of being kept in memory. */
const BIG = 1024 * 1024;
/** The most a closing window may hand over in its last request. */
const LAST_WORDS_LIMIT = 512 * 1024;

export interface ServerOptions {
  /** 0 picks a free port. */
  port?: number;
  /**
   * A port to use when it is free, falling back to any free one. The page's address is what the browser files its
   * storage under (the downloaded speech model, for one), so the desktop app asks for the same one every launch.
   */
  preferPort?: number;
  /** Fixed token, for tests. A random one is made otherwise. */
  token?: string;
}

export class Server {
  readonly token: string;
  private readonly http: http.Server;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });
  private readonly shellDir: string;
  private port = 0;
  /** Files are read once; the bundle does not change while the app runs. */
  private readonly cache = new Map<string, { body: Buffer; type: string; etag: string }>();

  constructor(
    private readonly app: App,
    private readonly opts: ServerOptions = {},
  ) {
    // An empty token would match nothing and lock every window out.
    this.token = opts.token || randomBytes(24).toString("hex");
    this.shellDir = path.join(app.opts.dist, "shell");
    this.http = http.createServer((req, res) => this.handle(req, res));
    this.http.on("upgrade", (req, socket, head) => {
      if (!this.trusted(req) || !this.sameOrigin(req) || new URL(req.url ?? "/", "http://x").pathname !== "/ws") {
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.connect(ws));
    });
  }

  get origin(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  /** The address to open: it carries the token once, then a cookie takes over. */
  get url(): string {
    return `${this.origin}/?t=${this.token}`;
  }

  async listen(): Promise<number> {
    const attempt = (port: number): Promise<number> =>
      new Promise((resolve, reject) => {
        const failed = (err: Error): void => reject(err);
        this.http.once("error", failed);
        this.http.listen(port, "127.0.0.1", () => {
          this.http.off("error", failed);
          this.port = (this.http.address() as AddressInfo).port;
          resolve(this.port);
        });
      });
    if (this.opts.port === undefined && this.opts.preferPort) {
      try {
        return await attempt(this.opts.preferPort);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EADDRINUSE" && (err as NodeJS.ErrnoException).code !== "EACCES") throw err;
      }
    }
    return attempt(this.opts.port ?? 0);
  }

  async close(): Promise<void> {
    for (const ws of this.wss.clients) ws.terminate();
    this.wss.close();
    this.http.closeAllConnections?.();
    await new Promise<void>((resolve) => this.http.close(() => resolve()));
  }

  // ---- who is asking ------------------------------------------------------------

  private matches(candidate: string | undefined | null): boolean {
    if (!candidate) return false;
    const a = Buffer.from(candidate);
    const b = Buffer.from(this.token);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  private trusted(req: http.IncomingMessage): boolean {
    // The Host check stops a web page from reaching this server through a DNS name it controls.
    const host = (req.headers.host ?? "").toLowerCase();
    if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`) return false;
    // Any of them may be the right one: a page on another port of this host can plant a second cookie of the same name.
    return (req.headers.cookie ?? "")
      .split(";")
      .map((c) => c.trim().split("="))
      .some(([name, ...value]) => name === COOKIE && this.matches(value.join("=")));
  }

  private sameOrigin(req: http.IncomingMessage): boolean {
    const origin = req.headers.origin;
    return !origin || origin === `http://127.0.0.1:${this.port}` || origin === `http://localhost:${this.port}`;
  }

  // ---- http -----------------------------------------------------------------------

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = new URL(req.url ?? "/", "http://x");
    const host = (req.headers.host ?? "").toLowerCase();
    if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`) {
      res.writeHead(403).end();
      return;
    }
    if (req.method === "POST" && url.pathname === "/ui") {
      this.lastWords(req, res);
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405).end();
      return;
    }
    if (url.pathname === "/" && url.searchParams.has("t")) {
      if (!this.matches(url.searchParams.get("t"))) {
        res.writeHead(403, { "content-type": "text/plain" }).end("This link has expired. Open CodeCork again.");
        return;
      }
      // Trade the token in the address for a cookie the page's scripts cannot read.
      res.writeHead(302, { "set-cookie": `${COOKIE}=${this.token}; Path=/; HttpOnly; SameSite=Strict`, location: "/", "cache-control": "no-store" }).end();
      return;
    }
    if (!this.trusted(req)) {
      res.writeHead(403, { "content-type": "text/plain" }).end("Open CodeCork from the app, not from this address.");
      return;
    }
    if (url.pathname === "/") {
      this.page(res);
      return;
    }
    if (url.pathname.startsWith("/shell/")) {
      this.file(req, res, url.pathname.slice("/shell/".length), req.method === "HEAD");
      return;
    }
    res.writeHead(404).end();
  }

  /**
   * What a closing window still had to save. A websocket message sent while a page unloads is often
   * dropped, so the window hands these over in a request the browser finishes on its own.
   */
  private lastWords(req: http.IncomingMessage, res: http.ServerResponse): void {
    // Unlike a GET, this changes something: it must come from the app's own page.
    if (!this.trusted(req) || !req.headers.origin || !this.sameOrigin(req)) {
      res.writeHead(403).end();
      return;
    }
    const parts: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > LAST_WORDS_LIMIT) {
        if (res.headersSent) return;
        // Answered and then hung up on: the rest is not read, and the connection is not kept for a next request
        // that would find it gone.
        res.writeHead(413, { connection: "close" }).end(() => req.destroy());
        return;
      }
      parts.push(chunk);
    });
    req.on("error", () => undefined);
    req.on("end", () => {
      if (res.writableEnded) return;
      let entries: unknown;
      try {
        entries = JSON.parse(Buffer.concat(parts).toString("utf8"));
      } catch {
        res.writeHead(400).end();
        return;
      }
      if (!Array.isArray(entries) || entries.length > 50) {
        res.writeHead(400).end();
        return;
      }
      for (const entry of entries) {
        if (Array.isArray(entry) && typeof entry[0] === "string") void this.app.call("app", "saveUi", [entry[0], entry[1]]).catch(() => undefined);
      }
      res.writeHead(204).end();
    });
  }

  private page(res: http.ServerResponse): void {
    const boot: Boot = { ...this.app.boot(), token: "" };
    const css = this.read("main.css");
    // "<" is escaped so nothing in a chat title or a path can close the script tag.
    const data = JSON.stringify(boot).replace(/</g, "\\u003c").replace(LINE_SEPARATORS, (c) => `\\u${c.charCodeAt(0).toString(16)}`);
    const theme = boot.state.settings.theme;
    const html = `<!doctype html>
<html lang="en" data-theme="${theme}" data-platform="${boot.state.platform}"${boot.state.desktop ? " data-desktop" : ""}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<title>CodeCork</title>
${this.preloads()}<style>${css ? css.body.toString("utf8") : ""}</style>
<script>window.__BOOT__=${data}</script>
<script type="module" src="/shell/main.js" blocking="render"></script>
<script>if(document.documentElement.dataset.theme==="system")document.documentElement.dataset.theme=matchMedia("(prefers-color-scheme: dark)").matches?"dark":"light"</script>
</head>
<body>
<div id="app"></div>
</body>
</html>`;
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy":
        "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: http://127.0.0.1:* http://localhost:*; media-src 'self' blob:; frame-src http://127.0.0.1:* http://localhost:*; connect-src 'self' ws://127.0.0.1:* ws://localhost:* https://huggingface.co https://*.huggingface.co https://*.hf.co https://cdn.jsdelivr.net; worker-src 'self' blob:; font-src 'self' data:; frame-ancestors 'none'",
      // No page may put the window inside a frame and steer clicks onto it.
      "x-frame-options": "DENY",
      "x-content-type-options": "nosniff",
    });
    res.end(html);
  }

  /** Fetch hints for the window's script and the chunks it imports at once, so they download while the page is parsed. */
  private preloads(): string {
    const main = this.read("main.js");
    if (!main) return "";
    const chunks = new Set<string>();
    for (const m of main.body.toString("utf8").matchAll(/from\s*"\.\/(chunks\/[\w.-]+\.js)"/g)) chunks.add(m[1]!);
    return ["main.js", ...chunks].map((f) => `<link rel="modulepreload" href="/shell/${f}">\n`).join("");
  }

  private read(rel: string): { body: Buffer; type: string; etag: string } | null {
    const hit = this.cache.get(rel);
    if (hit) return hit;
    const full = path.join(this.shellDir, rel);
    if (path.relative(this.shellDir, full).startsWith("..")) return null;
    try {
      const body = fs.readFileSync(full);
      // A name for this exact content, so the window can keep its copy (and the compiled code that goes with it) between launches.
      const etag = body.length > BIG ? `"${body.length}-${Math.round(fs.statSync(full).mtimeMs)}"` : `"${createHash("sha1").update(body).digest("base64url").slice(0, 22)}"`;
      const entry = { body, type: TYPES[path.extname(full)] ?? "application/octet-stream", etag };
      // Development builds are rewritten under a running server; only cache what cannot change.
      // Nor anything large (the speech runtime is 27 MB and wanted once in a blue moon).
      if (process.env.CODECORK_DEV !== "1" && entry.body.length <= BIG) this.cache.set(rel, entry);
      return entry;
    } catch {
      return null;
    }
  }

  private file(req: http.IncomingMessage, res: http.ServerResponse, rel: string, head: boolean): void {
    let decoded: string;
    try {
      decoded = decodeURIComponent(rel);
    } catch {
      res.writeHead(400).end();
      return;
    }
    const entry = this.read(decoded);
    if (!entry) {
      res.writeHead(404).end();
      return;
    }
    // "no-cache" means "ask before using your copy": the answer is a short "still the same" unless the file changed.
    if (req.headers["if-none-match"] === entry.etag) {
      res.writeHead(304, { etag: entry.etag, "cache-control": "no-cache" }).end();
      return;
    }
    res.writeHead(200, { "content-type": entry.type, "content-length": entry.body.length, "cache-control": "no-cache", etag: entry.etag, "x-content-type-options": "nosniff" });
    res.end(head ? undefined : entry.body);
  }

  // ---- websocket ------------------------------------------------------------------

  private connect(ws: WebSocket): void {
    const send = (msg: ToShell): void => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
    };
    const off = this.app.listen(send);
    ws.on("close", off);
    ws.on("error", off);
    ws.on("message", (raw) => {
      let msg: ToHost;
      try {
        msg = JSON.parse(String(raw)) as ToHost;
      } catch {
        return;
      }
      if (msg?.type !== "rpc" || typeof msg.id !== "number" || typeof msg.service !== "string" || typeof msg.method !== "string") return;
      const args = Array.isArray(msg.args) ? msg.args : [];
      this.app.call(msg.service, msg.method, args).then(
        (value) => send({ type: "result", id: msg.id, ok: true, value: value === undefined ? null : value }),
        (err: Error) => {
          this.app.log(`${msg.service}.${msg.method} failed: ${err?.message ?? err}`);
          send({ type: "result", id: msg.id, ok: false, error: String(err?.message ?? err).slice(0, 500) });
        },
      );
    });
    // Anything that changed while the page was loading.
    send({ type: "state", state: this.app.state() });
  }
}
