/**
 * A small web server for a folder of plain HTML, so a project with no tooling at all still gets a preview that
 * reloads as files change and that selections can be traced back from.
 *
 *  - This machine only, and only the project folder: nothing above it, nothing a link inside it points out to,
 *    and none of its dot files (a page is untrusted, and `.env` or `.git` is where the secrets are).
 *  - Each element of a served page carries where it is written (`data-src="index.html:12:5"`), the same stamp
 *    the JSX loader adds, so a box drawn on the preview finds its line.
 *  - Pages reload when a file changes; a stylesheet is swapped in place without a reload. Which of the two is
 *    read from the files themselves. A watcher only says that it is time to look: what it reports differs from
 *    system to system (macOS names folders, repeats what happened before it began, and merges events).
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import type * as net from "node:net";
import * as path from "node:path";

const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  cjs: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  map: "application/json; charset=utf-8",
  webmanifest: "application/manifest+json; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  bmp: "image/bmp",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  eot: "application/vnd.ms-fontobject",
  mp4: "video/mp4",
  webm: "video/webm",
  ogv: "video/ogg",
  mov: "video/quicktime",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  m4a: "audio/mp4",
  flac: "audio/flac",
  pdf: "application/pdf",
  wasm: "application/wasm",
  zip: "application/zip",
  glb: "model/gltf-binary",
  gltf: "model/gltf+json",
};

export function contentType(file: string): string {
  return TYPES[path.extname(file).slice(1).toLowerCase()] ?? "application/octet-stream";
}

const LOCAL = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;
export const LIVE_PATH = "/__codecork/live";
const MAX_STAMPED = 2 * 1024 * 1024;

/** Tags that draw nothing, or whose text is not markup. */
const UNSTAMPED = new Set(["html", "head", "meta", "link", "script", "style", "title", "base", "noscript", "template"]);
const RAW_TEXT = new Set(["script", "style", "textarea", "title", "xmp"]);

/**
 * Adds `data-src="file:line:col"` to the opening tag of every element in a page. A scanner, not a parser: it
 * only has to find where tags start, and it steps over comments, scripts and styles so that a "<" in them is
 * not taken for one. A tag that already has a `data-src` of its own (lazy-loading scripts use that name) is
 * left alone.
 */
export function stampHtml(html: string, file: string): string {
  let out = "";
  let line = 1;
  let lineStart = 0;
  let counted = 0;
  /** Moves the line count up to `pos`. Positions only ever grow, so each newline is looked at once. */
  const locate = (pos: number): void => {
    for (let nl = html.indexOf("\n", counted); nl >= 0 && nl < pos; nl = html.indexOf("\n", nl + 1)) {
      line++;
      lineStart = nl + 1;
    }
    counted = pos;
  };
  let copied = 0;
  for (let i = 0; i < html.length; ) {
    const lt = html.indexOf("<", i);
    if (lt < 0) break;
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end < 0 ? html.length : end + 3;
      continue;
    }
    const name = /^<([a-zA-Z][^\s/>]*)/.exec(html.slice(lt, lt + 80))?.[1];
    if (!name) {
      i = lt + 1;
      continue;
    }
    // The end of the tag: a ">" that is not inside a quoted attribute value.
    let end = lt + 1 + name.length;
    for (let quote = ""; end < html.length; end++) {
      const c = html[end]!;
      if (quote) {
        if (c === quote) quote = "";
      } else if (c === '"' || c === "'") quote = c;
      else if (c === ">") break;
    }
    const lower = name.toLowerCase();
    if (!UNSTAMPED.has(lower) && !/\sdata-src\s*=/i.test(html.slice(lt, end))) {
      locate(lt);
      const at = lt + 1 + name.length;
      out += `${html.slice(copied, at)} data-src="${file.replace(/["&<>]/g, "")}:${line}:${lt - lineStart + 1}"`;
      copied = at;
    }
    i = end + 1;
    if (RAW_TEXT.has(lower)) {
      const close = html.toLowerCase().indexOf(`</${lower}`, i);
      i = close < 0 ? html.length : close;
    }
  }
  return out + html.slice(copied);
}

/** What the page runs to hear about changed files. Kept tiny and dependency-free: it is part of someone else's page. */
const LIVE_SCRIPT = `<script data-codecork-live>(function(){
if(window.__codecorkLive)return;window.__codecorkLive=true;
var es=new EventSource(${JSON.stringify(LIVE_PATH)});
es.onmessage=function(e){var m;try{m=JSON.parse(e.data)}catch(_){return}
if(m.type==="css"){var links=document.querySelectorAll('link[rel~="stylesheet"]');for(var i=0;i<links.length;i++){var l=links[i];try{var u=new URL(l.href);if(u.origin!==location.origin)continue;u.searchParams.set("_cc",Date.now());l.href=u.href}catch(_){}}}
else if(m.type==="reload"){location.reload()}};
})();</script>`;

function injectLive(html: string): string {
  const at = html.search(/<\/body\s*>/i);
  return at < 0 ? html + LIVE_SCRIPT : html.slice(0, at) + LIVE_SCRIPT + html.slice(at);
}

// ---- what changed --------------------------------------------------------------------------

/** One file at one look: what the system says about it, and what it holds when that cannot be relied on. */
interface Mark {
  stat: string;
  hash?: string;
}

/** The files a page could be made of, as they were at one look. */
export interface Snapshot {
  files: Map<string, Mark>;
  /** False when the folder holds more files than are looked at. */
  whole: boolean;
}

const MAX_WATCHED = 5000;
/** How often the folder is looked at when there is no watcher, and when there is one that may miss things. */
const POLL_ALONE = 600;
const POLL_BESIDE = 2000;
const MAX_HASHED = 1024 * 1024;
/**
 * A file changed this recently is also read. Some file systems keep times to the second or two (exFAT, some
 * network shares), and two saves of the same length inside that time would otherwise look like one.
 */
const RECENT = 5000;
/** Dot files and folders, and installed packages, change for reasons that are not the page's business. */
const NOT_THE_PAGE = /(^|\/)(\.[^/]+|node_modules)(\/|$)/;

export function snapshot(root: string, max = MAX_WATCHED, now = Date.now()): Snapshot {
  const files = new Map<string, Mark>();
  // Nearest the top first, in the order of their names: when there are too many, the same ones are looked at
  // each time, and they are the ones a page is most likely made of.
  const queue: string[] = [""];
  let folders = 0;
  while (queue.length > 0) {
    // A folder of folders without end is given up on like one with too many files.
    if (++folders > max) return { files, whole: false };
    const rel = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      const at = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        queue.push(at);
        continue;
      }
      try {
        const full = path.join(root, at);
        const s = fs.statSync(full);
        if (!s.isFile()) continue;
        if (files.size >= max) return { files, whole: false };
        const mark: Mark = { stat: `${s.size}:${s.mtimeMs}:${s.ctimeMs}:${s.ino}` };
        if (Math.abs(now - s.mtimeMs) < RECENT && s.size <= MAX_HASHED) mark.hash = createHash("sha1").update(fs.readFileSync(full)).digest("base64");
        files.set(at, mark);
      } catch {
        /* gone between the listing and the look: the next look will say so */
      }
    }
  }
  return { files, whole: true };
}

/** What two looks differ by: "css" when only stylesheets changed, "reload" for anything else, null for nothing. */
export function whatChanged(before: Snapshot, after: Snapshot): "css" | "reload" | null {
  const changed: string[] = [];
  for (const [file, mark] of after.files) {
    const was = before.files.get(file);
    if (!was || was.stat !== mark.stat || (was.hash !== undefined && mark.hash !== undefined && was.hash !== mark.hash)) changed.push(file);
  }
  for (const file of before.files.keys()) if (!after.files.has(file)) changed.push(file);
  if (changed.length === 0) return null;
  return changed.every((file) => /\.css$/i.test(file)) ? "css" : "reload";
}

export interface StaticOptions {
  root: string;
  /** Add source stamps to pages. Default true. */
  stamp?: boolean;
  /** Reload pages when files change. Default true. */
  live?: boolean;
  /** How many files are looked at to see what changed. Beyond that, a watcher is taken at its word. */
  watchLimit?: number;
  /** Use the system's file watcher. Default true. Without it the folder is looked at on a timer alone. */
  watcher?: boolean;
  log?: (line: string) => void;
}

export class StaticServer {
  port = 0;
  private server?: http.Server;
  private watcher?: fs.FSWatcher;
  private poll?: NodeJS.Timeout;
  private readonly streams = new Set<http.ServerResponse>();
  /** The files as they were at the last look. */
  private seen: Snapshot = { files: new Map(), whole: true };
  private pending: NodeJS.Timeout | undefined;
  private real = "";

  constructor(private readonly opts: StaticOptions) {}

  /** How many pages are listening for changes. */
  get listeners(): number {
    return this.streams.size;
  }

  get url(): string {
    return `http://localhost:${this.port}`;
  }

  async start(port = 0): Promise<number> {
    this.real = fs.realpathSync(this.opts.root);
    const server = http.createServer((req, res) => this.onRequest(req, res));
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => resolve());
    });
    this.port = (server.address() as net.AddressInfo).port;
    if (this.opts.live !== false) this.watch();
    return this.port;
  }

  async stop(): Promise<void> {
    clearTimeout(this.pending);
    clearTimeout(this.poll);
    this.watcher?.close();
    this.watcher = undefined;
    for (const res of this.streams) res.destroy();
    this.streams.clear();
    const server = this.server;
    if (!server) return;
    this.server = undefined;
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // ---- changes --------------------------------------------------------------------------

  private watch(): void {
    this.seen = snapshot(this.real, this.opts.watchLimit);
    if (this.opts.watcher === false) return this.lookEvery(POLL_ALONE);
    try {
      const watcher = fs.watch(this.real, { recursive: true }, (_event, name) => this.heard(name));
      // Too many folders to watch, or the folder went away: fall back to looking now and then.
      watcher.on("error", () => {
        watcher.close();
        if (this.watcher !== watcher) return;
        this.watcher = undefined;
        this.lookEvery(POLL_ALONE);
      });
      this.watcher = watcher;
      // A watcher can stay silent: on a network share, on a folder mounted into a container, for a save made
      // in the moment it was starting. A slower look of our own means no change goes unseen for long.
      this.lookEvery(POLL_BESIDE);
    } catch {
      this.lookEvery(POLL_ALONE);
    }
  }

  /** Looks at the folder on a timer, while a page is there to be told. Never more than a small share of the time. */
  private lookEvery(ms: number): void {
    clearTimeout(this.poll);
    const tick = (): void => {
      let took = 0;
      if (this.streams.size > 0) {
        const began = Date.now();
        this.look();
        took = Date.now() - began;
      }
      this.poll = setTimeout(tick, Math.max(ms, took * 50));
      this.poll.unref();
    };
    this.poll = setTimeout(tick, ms);
    this.poll.unref();
  }

  /**
   * A watcher reported something. Only that it did is believed, and that a name under a dot folder or
   * node_modules is not worth a look. Several files saved at once (a formatter, a git checkout) are one look.
   */
  heard(name?: string | Buffer | null): void {
    const rel = typeof name === "string" ? name.split(path.sep).join("/") : "";
    if (rel && NOT_THE_PAGE.test(rel)) return;
    clearTimeout(this.pending);
    this.pending = setTimeout(() => this.look(true), 60);
  }

  /**
   * Compares the files with how they were at the last look and tells open pages what to do about it.
   * `prompted`: a watcher said something changed. In a folder too large to look through, that is then taken
   * as a change even when none was seen.
   */
  look(prompted = false): "css" | "reload" | null {
    // A look that comes before a report has been acted on acts on it.
    const told = prompted || this.pending !== undefined;
    clearTimeout(this.pending);
    this.pending = undefined;
    const now = snapshot(this.real, this.opts.watchLimit);
    const kind = whatChanged(this.seen, now) ?? (told && !(this.seen.whole && now.whole) ? "reload" : null);
    this.seen = now;
    if (kind) {
      const msg = JSON.stringify({ type: kind });
      for (const res of this.streams) res.write(`data: ${msg}\n\n`);
    }
    return kind;
  }

  // ---- requests -------------------------------------------------------------------------

  private onRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const plain = (status: number, text: string): void => {
      res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" }).end(text);
    };
    // A page elsewhere that points a name of its own at 127.0.0.1 is turned away.
    if (!LOCAL.test(req.headers.host ?? "")) return plain(403, "Forbidden");
    if (req.method !== "GET" && req.method !== "HEAD") return plain(405, "Method not allowed");
    let pathname: string;
    try {
      pathname = decodeURIComponent((req.url ?? "/").split(/[?#]/)[0]!);
    } catch {
      return plain(400, "Bad request");
    }
    if (pathname === LIVE_PATH) return this.live(req, res);
    const file = this.resolve(pathname);
    if (file === null) return plain(404, "Not found");
    if (file === "") return this.listing(pathname, res);
    this.send(file, req, res);
  }

  /** The file a path names, "" for a folder with no index page, or null when it is not to be served. */
  private resolve(pathname: string): string | null {
    if (pathname.includes("\0") || pathname.includes("\\")) return null;
    const parts = pathname.split("/").filter(Boolean);
    // Dot files and folders stay private (".well-known" is the one that is meant to be public).
    if (parts.some((p) => p === ".." || (p.startsWith(".") && p !== ".well-known"))) return null;
    const full = path.join(this.real, ...parts);
    const candidates = [full];
    if (!path.extname(full)) candidates.push(`${full}.html`);
    for (const candidate of candidates) {
      let real: string;
      let stat: fs.Stats;
      try {
        real = fs.realpathSync(candidate);
        stat = fs.statSync(real);
      } catch {
        continue;
      }
      // A link inside the project that leads out of it is not followed.
      if (real !== this.real && !real.startsWith(this.real + path.sep)) return null;
      if (stat.isFile()) return real;
      if (stat.isDirectory()) {
        for (const index of ["index.html", "index.htm"]) {
          const page = path.join(real, index);
          if (fs.existsSync(page) && fs.statSync(page).isFile()) return page;
        }
        return "";
      }
    }
    return null;
  }

  private send(file: string, req: http.IncomingMessage, res: http.ServerResponse): void {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Not found");
      return;
    }
    const type = contentType(file);
    const headers: http.OutgoingHttpHeaders = { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff" };
    if (type.startsWith("text/html") && stat.size <= MAX_STAMPED) {
      let html: string;
      try {
        html = fs.readFileSync(file, "utf8");
      } catch {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Not found");
        return;
      }
      const rel = path.relative(this.real, file).split(path.sep).join("/");
      if (this.opts.stamp !== false) html = stampHtml(html, rel);
      if (this.opts.live !== false) html = injectLive(html);
      const body = Buffer.from(html, "utf8");
      res.writeHead(200, { ...headers, "content-length": body.length });
      res.end(req.method === "HEAD" ? undefined : body);
      return;
    }
    // Video and audio seek by asking for a range of bytes.
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
    let start = 0;
    let end = stat.size - 1;
    if (range && (range[1] || range[2])) {
      if (range[1]) {
        start = Number(range[1]);
        if (range[2]) end = Math.min(end, Number(range[2]));
      } else start = Math.max(0, stat.size - Number(range[2]));
      if (start > end || start >= stat.size) {
        res.writeHead(416, { "content-range": `bytes */${stat.size}` }).end();
        return;
      }
      res.writeHead(206, { ...headers, "accept-ranges": "bytes", "content-range": `bytes ${start}-${end}/${stat.size}`, "content-length": end - start + 1 });
    } else res.writeHead(200, { ...headers, "accept-ranges": "bytes", "content-length": stat.size });
    if (req.method === "HEAD" || stat.size === 0) {
      res.end();
      return;
    }
    const stream = fs.createReadStream(file, { start, end });
    stream.on("error", () => res.destroy());
    stream.pipe(res);
  }

  /** A folder without an index page: its pages and folders, so there is something to click. */
  private listing(pathname: string, res: http.ServerResponse): void {
    const dir = path.join(this.real, ...pathname.split("/").filter(Boolean));
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      /* gone: an empty list */
    }
    const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
    const base = pathname.endsWith("/") ? pathname : `${pathname}/`;
    const rows = entries
      .filter((e) => !e.name.startsWith(".") && e.name !== "node_modules")
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
      .slice(0, 500)
      .map((e) => `<li><a href="${esc(base + encodeURIComponent(e.name))}${e.isDirectory() ? "/" : ""}">${esc(e.name)}${e.isDirectory() ? "/" : ""}</a></li>`);
    const html = `<!doctype html><meta charset="utf-8"><title>${esc(pathname)}</title>
<body style="font:14px system-ui;margin:32px;color:#444"><p style="color:#888">No index.html in this folder.</p><ul style="line-height:1.9;padding-left:18px">${rows.join("")}</ul></body>`;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(this.opts.live !== false ? injectLive(html) : html);
  }

  private live(req: http.IncomingMessage, res: http.ServerResponse): void {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive", "x-accel-buffering": "no" });
    res.write("retry: 800\n\n");
    // Nothing is looked at on the timer while nobody listens: what changed then is not news to a page that has
    // only just loaded. (A report still waiting to be acted on is: the page may have loaded before that save.)
    if (this.streams.size === 0 && this.pending === undefined) this.seen = snapshot(this.real, this.opts.watchLimit);
    this.streams.add(res);
    req.on("close", () => this.streams.delete(res));
  }
}
