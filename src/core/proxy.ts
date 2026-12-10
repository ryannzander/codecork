/**
 * Local reverse proxy in front of the project's dev server, whatever it is.
 *
 *  - HTML responses get the overlay <script> injected; nothing else is altered.
 *  - Websocket upgrades (hot reload channels) are tunnelled through untouched.
 *  - /__codecork/ws is the overlay's channel to the extension host.
 */
import { EventEmitter } from "node:events";
import * as http from "node:http";
import * as net from "node:net";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { HtmlInjector } from "./inject";
import { APP_COOKIE, withoutAppCookie } from "./net";
import { OVERLAY_PATH, WS_PATH, type HostMessage, type OverlayMessage } from "./protocol";

export interface ProxyOptions {
  /** Origin of the dev server, e.g. http://localhost:3000 */
  target: string;
  /** Port to listen on; 0 picks a free one. */
  port?: number;
  /** Returns the overlay bundle. Read per request so a rebuild is picked up. */
  overlay: () => Buffer | string;
  /** Extra Host values to accept, e.g. the authority VS Code maps the port to. */
  allowedHosts?: string[];
  /** Sent to every overlay as it connects. */
  greeting?: () => HostMessage[];
}

export interface ProxyEvents {
  message: [msg: OverlayMessage, reply: (msg: HostMessage) => void];
  connect: [];
  error: [err: Error];
}

const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
const SNIPPET = `<script src="${OVERLAY_PATH}" data-codecork async></script>`;

export class PreviewProxy extends EventEmitter<ProxyEvents> {
  private server?: http.Server;
  private readonly wss = new WebSocketServer({ noServer: true });
  private target: URL;
  private readonly agent = new http.Agent({ keepAlive: true });
  port = 0;

  constructor(private readonly opts: ProxyOptions) {
    super();
    this.target = new URL(opts.target);
  }

  get origin(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  get clients(): number {
    return this.wss.clients.size;
  }

  setTarget(target: string): void {
    this.target = new URL(target);
  }

  allowHost(host: string): void {
    (this.opts.allowedHosts ??= []).push(host);
  }

  async start(): Promise<number> {
    const server = http.createServer((req, res) => this.onRequest(req, res));
    server.on("upgrade", (req, socket, head) => this.onUpgrade(req, socket, head));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(this.opts.port ?? 0, "127.0.0.1", () => resolve());
    });
    this.port = (server.address() as net.AddressInfo).port;
    return this.port;
  }

  async stop(): Promise<void> {
    for (const client of this.wss.clients) client.terminate();
    this.agent.destroy();
    const server = this.server;
    if (!server) return;
    this.server = undefined;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  broadcast(msg: HostMessage): void {
    const data = JSON.stringify(msg);
    for (const client of this.wss.clients) {
      if (client.readyState === WebSocket.OPEN) client.send(data);
    }
  }

  // ---- http -------------------------------------------------------------

  /** Only this machine may use the proxy: a page elsewhere that points a name of its own at 127.0.0.1 is turned away. */
  private local(req: http.IncomingMessage): boolean {
    const host = req.headers.host ?? "";
    return LOCAL.test(host) || !!this.opts.allowedHosts?.includes(host);
  }

  private onRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    if (!this.local(req)) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }).end("Forbidden");
      return;
    }
    const path = (req.url ?? "/").split("?")[0];
    if (path === OVERLAY_PATH) {
      res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
      res.end(this.opts.overlay());
      return;
    }

    const wantsHtml = (req.headers.accept ?? "").includes("text/html");
    const headers = this.upstreamHeaders(req.headers);
    // Ask for plain HTML so the injector can read it; assets stay compressed and are piped as-is.
    if (wantsHtml) headers["accept-encoding"] = "identity";

    const upstream = http.request(
      {
        host: this.target.hostname,
        port: this.target.port || 80,
        method: req.method,
        path: req.url,
        headers,
        agent: this.agent,
      },
      (up) => {
        const outHeaders = { ...up.headers };
        // The previewed app must not be able to replace or shadow the cookie the window signs in with.
        const set = up.headers["set-cookie"];
        if (set) {
          const kept = set.filter((c) => c.split("=")[0]!.trim().toLowerCase() !== APP_COOKIE);
          if (kept.length) outHeaders["set-cookie"] = kept;
          else delete outHeaders["set-cookie"];
        }
        const type = String(up.headers["content-type"] ?? "");
        const location = up.headers.location;
        if (location?.startsWith(this.target.origin)) {
          outHeaders.location = location.slice(this.target.origin.length) || "/";
        }
        const html = type.includes("text/html") && !up.headers["content-encoding"];
        if (!html) {
          res.writeHead(up.statusCode ?? 502, outHeaders);
          up.pipe(res);
          return;
        }
        // The page is framed by the preview panel and loads one extra script.
        delete outHeaders["content-length"];
        delete outHeaders["x-frame-options"];
        delete outHeaders["content-security-policy"];
        delete outHeaders["content-security-policy-report-only"];
        res.writeHead(up.statusCode ?? 200, outHeaders);
        up.pipe(new HtmlInjector(SNIPPET)).pipe(res);
      },
    );
    upstream.on("error", (err) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.writeHead(502, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(waitingPage(this.target.origin, err.message));
    });
    req.pipe(upstream);
  }

  private upstreamHeaders(incoming: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
    const headers: http.OutgoingHttpHeaders = { ...incoming };
    headers.host = this.target.host;
    // Cookies are shared between ports of one host, so the browser sends the window's own sign-in cookie here too. It stops here.
    const cookie = withoutAppCookie(incoming.cookie);
    if (cookie) headers.cookie = cookie;
    else delete headers.cookie;
    // Next compares Origin with Host for Fast Refresh and Server Actions.
    if (incoming.origin) headers.origin = this.target.origin;
    if (incoming.referer) {
      try {
        const ref = new URL(incoming.referer);
        headers.referer = this.target.origin + ref.pathname + ref.search;
      } catch {
        delete headers.referer;
      }
    }
    return headers;
  }

  // ---- websockets -------------------------------------------------------

  private onUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    const path = (req.url ?? "/").split("?")[0];
    if (path === WS_PATH) {
      if (!this.trusted(req)) {
        socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.onOverlay(ws));
      return;
    }
    if (!this.local(req)) {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    this.tunnel(req, socket, head);
  }

  /**
   * The overlay channel can start Claude tasks, so only our own pages may open
   * it. Host must be loopback (blocks DNS rebinding) and Origin must match
   * Host (blocks other sites the browser has open).
   */
  private trusted(req: http.IncomingMessage): boolean {
    const host = req.headers.host ?? "";
    if (!LOCAL.test(host) && !this.opts.allowedHosts?.includes(host)) return false;
    const origin = req.headers.origin;
    if (!origin) return false;
    try {
      return new URL(origin).host === host;
    } catch {
      return false;
    }
  }

  private onOverlay(ws: WebSocket): void {
    const reply = (msg: HostMessage): void => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
    };
    for (const msg of this.opts.greeting?.() ?? []) reply(msg);
    this.emit("connect");
    ws.on("message", (data) => {
      let msg: OverlayMessage;
      try {
        msg = JSON.parse(String(data)) as OverlayMessage;
      } catch {
        return;
      }
      if (msg && typeof msg.type === "string") this.emit("message", msg, reply);
    });
    ws.on("error", () => ws.terminate());
  }

  /** Raw TCP tunnel for the dev server's own websockets. */
  private tunnel(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    const up = net.connect(Number(this.target.port || 80), this.target.hostname, () => {
      const headers = this.upstreamHeaders(req.headers);
      let raw = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
      for (const [key, value] of Object.entries(headers)) {
        if (value === undefined) continue;
        for (const v of Array.isArray(value) ? value : [value]) raw += `${key}: ${v}\r\n`;
      }
      up.write(raw + "\r\n");
      if (head.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    const close = (): void => {
      up.destroy();
      socket.destroy();
    };
    up.on("error", close);
    socket.on("error", close);
    up.on("close", close);
    socket.on("close", close);
  }
}

function waitingPage(target: string, reason: string): string {
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="1">
<title>Waiting for dev server</title>
<body style="font:14px system-ui;display:grid;place-items:center;height:100vh;margin:0;color:#888;background:#111">
<div style="text-align:center"><div style="font-size:16px;color:#ddd">Waiting for the dev server at ${target}</div>
<div style="margin-top:8px">It may still be starting. This page retries every second.</div>
<div style="margin-top:8px;opacity:.5">${reason.replace(/[<>&]/g, "")}</div></div></body>`;
}
