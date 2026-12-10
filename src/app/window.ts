/**
 * The app's one window: where it was last time, what it may load, and what
 * the page inside it is allowed to ask the system for.
 */
import * as fs from "node:fs";
import { BrowserWindow, screen, session, shell, systemPreferences, type Session } from "electron";
import { describe } from "./log";

/** What the window is painted with before the page has drawn: close to the shell's own colours, so nothing flashes. */
const DARK = { background: "#0c0c0e", symbols: "#d4d4d8" };
const LIGHT = { background: "#ffffff", symbols: "#3f3f46" };
const MIN = { width: 720, height: 480 };
const DEFAULT = { width: 1360, height: 860 };
const ZOOM = { min: -3, max: 4 };
/** What the page may ask for: the microphone for dictation, and the clipboard. */
const GRANTED = new Set(["media", "clipboard-read", "clipboard-sanitized-write", "notifications"]);

interface Saved {
  x?: number;
  y?: number;
  width: number;
  height: number;
  maximized?: boolean;
  zoom?: number;
}

export interface WindowOptions {
  /** The host's address with its one-time token. */
  url: string;
  /** The host's origin: the only place the window itself may be. */
  origin: string;
  /** Where the size and position are kept. */
  stateFile: string;
  /** Whether the shell will come up in its dark theme. */
  dark: boolean;
  /** Do not show the window when it is ready: the app was started at login and comes up out of the way. */
  hidden?: boolean;
  log(line: string): void;
}

export interface AppWindow {
  win: BrowserWindow;
  /** Changes the zoom by `delta` levels (0 puts it back to 100%) and returns the new level. */
  zoom(delta: number): number;
  /** Call when the shell's theme has changed: the window's own paint follows it. */
  retheme(): void;
}

const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function load(file: string): Saved {
  let raw: Partial<Saved> = {};
  try {
    raw = (JSON.parse(fs.readFileSync(file, "utf8")) ?? {}) as Partial<Saved>;
  } catch {
    // First run, or a file that was cut short: start from the defaults.
  }
  const saved: Saved = {
    width: num(raw.width) ? Math.max(MIN.width, Math.round(raw.width)) : DEFAULT.width,
    height: num(raw.height) ? Math.max(MIN.height, Math.round(raw.height)) : DEFAULT.height,
    maximized: raw.maximized === true,
    zoom: num(raw.zoom) ? Math.min(ZOOM.max, Math.max(ZOOM.min, raw.zoom)) : 0,
  };
  if (num(raw.x) && num(raw.y)) Object.assign(saved, { x: Math.round(raw.x), y: Math.round(raw.y) });
  return fit(saved);
}

/** Moves and shrinks the window so all of it is on a screen that is plugged in now. */
function fit(saved: Saved): Saved {
  const placed = num(saved.x) && num(saved.y);
  const area = (placed ? screen.getDisplayMatching({ x: saved.x!, y: saved.y!, width: saved.width, height: saved.height }) : screen.getPrimaryDisplay()).workArea;
  const width = Math.min(saved.width, area.width);
  const height = Math.min(saved.height, area.height);
  if (!placed) return { ...saved, width, height };
  const clamp = (v: number, lo: number, hi: number): number => Math.min(Math.max(v, lo), Math.max(lo, hi));
  return { ...saved, width, height, x: clamp(saved.x!, area.x, area.x + area.width - width), y: clamp(saved.y!, area.y, area.y + area.height - height) };
}

/** "rgb(15, 15, 15)" as numbers; null for anything else, including fully transparent. */
function rgb(css: unknown): [number, number, number] | null {
  const m = /^rgba?\((\d+), (\d+), (\d+)(?:, ([\d.]+))?\)$/.exec(String(css));
  return m && Number(m[4] ?? 1) > 0 ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
const hex = (c: number[]): string => `#${c.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
const luminance = ([r, g, b]: [number, number, number]): number => 0.299 * r + 0.587 * g + 0.114 * b;

const isWeb = (url: string): boolean => /^https?:\/\//i.test(url);

function originOf(url: string | undefined): string {
  try {
    return new URL(url ?? "").origin;
  } catch {
    return "";
  }
}

/**
 * The page gets the microphone (audio only) and the clipboard, and only the
 * app's own page gets them: a previewed site in a frame is a different origin
 * and is refused, like everything else.
 */
function guardPermissions(session: Session, origin: string): void {
  session.setPermissionCheckHandler((_wc, permission, requestingOrigin, details) => {
    if (!GRANTED.has(permission) || originOf(requestingOrigin) !== origin) return false;
    return permission !== "media" || details.mediaType !== "video";
  });
  session.setPermissionRequestHandler((_wc, permission, callback, details) => {
    const mediaTypes = "mediaTypes" in details ? (details.mediaTypes ?? []) : [];
    if (!GRANTED.has(permission) || !details.isMainFrame || originOf(details.requestingUrl) !== origin || mediaTypes.includes("video")) {
      callback(false);
      return;
    }
    // macOS asks the user itself the first time; without this the page would get a silent stream.
    if (permission === "media" && process.platform === "darwin") {
      systemPreferences.askForMediaAccess("microphone").then(callback, () => callback(false));
      return;
    }
    callback(true);
  });
}

export function createWindow(opts: WindowOptions): AppWindow {
  const saved = load(opts.stateFile);
  const mac = process.platform === "darwin";
  const paint = opts.dark ? DARK : LIGHT;
  // No spell checking: prompts are full of identifiers, and there is no menu to accept a correction from.
  // Clearing the languages before a window exists also keeps Chromium from fetching a dictionary from Google.
  session.defaultSession.setSpellCheckerEnabled(false);
  if (!mac) session.defaultSession.setSpellCheckerLanguages([]);
  const win = new BrowserWindow({
    x: saved.x,
    y: saved.y,
    width: saved.width,
    height: saved.height,
    minWidth: MIN.width,
    minHeight: MIN.height,
    show: false,
    backgroundColor: paint.background,
    title: "CodeCork",
    // The shell draws its own title bar and marks what drags the window; the system keeps its buttons.
    ...(mac
      ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 14, y: 13 } }
      : { titleBarStyle: "hidden" as const, titleBarOverlay: { color: paint.background, symbolColor: paint.symbols, height: 40 } }),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
      spellcheck: false,
      zoomFactor: 1.2 ** (saved.zoom ?? 0),
    },
  });
  const wc = win.webContents;
  let zoomLevel = saved.zoom ?? 0;

  // ---- where it was -----------------------------------------------------------

  let saveTimer: NodeJS.Timeout | undefined;
  const save = (): void => {
    clearTimeout(saveTimer);
    saveTimer = undefined;
    if (win.isDestroyed()) return;
    const state: Saved = { ...win.getNormalBounds(), maximized: win.isMaximized(), zoom: zoomLevel };
    try {
      fs.writeFileSync(opts.stateFile, JSON.stringify(state));
    } catch (err) {
      opts.log(`window: could not save its position: ${(err as Error).message}`);
    }
  };
  const saveSoon = (): void => {
    saveTimer ??= setTimeout(save, 500);
  };
  win.on("resize", saveSoon);
  win.on("move", saveSoon);
  win.on("maximize", saveSoon);
  win.on("unmaximize", saveSoon);
  win.on("close", save);

  // ---- showing it ---------------------------------------------------------------

  // A page that never paints still gets a window, so the app can be seen and quit.
  const showTimer = setTimeout(() => show(), 5000);
  const show = (): void => {
    clearTimeout(showTimer);
    if (win.isDestroyed() || win.isVisible() || opts.hidden) return;
    if (saved.maximized) win.maximize();
    win.show();
  };
  win.once("ready-to-show", show);

  // ---- what it may load ---------------------------------------------------------

  guardPermissions(wc.session, opts.origin);

  const openOutside = (url: string): void => {
    if (isWeb(url)) void shell.openExternal(url).catch((err) => opts.log(`window: could not open ${url}: ${(err as Error).message}`));
  };
  // Links and window.open never make a second window: web addresses go to the browser, the rest nowhere.
  wc.setWindowOpenHandler(({ url }) => {
    openOutside(url);
    return { action: "deny" };
  });
  // The window stays on the app. Frames are left alone: the preview is the user's dev server in one.
  const stay = (e: Electron.Event, url: string, isMainFrame: boolean): void => {
    if (!isMainFrame || originOf(url) === opts.origin) return;
    e.preventDefault();
    openOutside(url);
  };
  wc.on("will-navigate", (e) => stay(e, e.url, e.isMainFrame));
  wc.on("will-redirect", (e) => stay(e, e.url, e.isMainFrame));
  wc.on("will-attach-webview", (e) => e.preventDefault());

  // ---- matching the page ----------------------------------------------------------

  // The strip behind the window buttons (Windows, Linux) and the window's own background are drawn by
  // the system, not the page. They take the colours the page actually has, whatever its theme.
  const matchPage = async (): Promise<void> => {
    try {
      if (win.isDestroyed()) return;
      const read = `[".titlebar", "body"].map((q) => getComputedStyle(document.querySelector(q) || document.body).backgroundColor)`;
      const [bar, body] = ((await wc.executeJavaScript(read)) as string[]).map(rgb);
      if (win.isDestroyed()) return;
      if (body) win.setBackgroundColor(hex(body));
      if (bar && !mac) win.setTitleBarOverlay({ color: hex(bar), symbolColor: (luminance(bar) < 128 ? DARK : LIGHT).symbols });
    } catch {
      // The page is between loads; the next one asks again.
    }
  };
  wc.on("did-finish-load", () => void matchPage());
  // The page learns of a theme change at the same moment this does, and makes it as a short cross-fade when it
  // next draws: look once it has usually restyled, and again after the fade, in case it was slow to start.
  const retheme = (): void => {
    for (const ms of [150, 500, 1200]) setTimeout(() => void matchPage(), ms);
  };

  // ---- when it goes wrong ---------------------------------------------------------

  let lastReload = 0;
  wc.on("render-process-gone", (_e, details) => {
    opts.log(`window: renderer gone (${details.reason}, exit code ${details.exitCode})`);
    // Reload a crashed page, but not in a loop.
    if (details.reason === "clean-exit" || details.reason === "killed" || win.isDestroyed() || Date.now() - lastReload < 10_000) return;
    lastReload = Date.now();
    wc.reload();
  });
  wc.on("did-fail-load", (_e, code, text, url, isMainFrame) => {
    if (isMainFrame) opts.log(`window: failed to load ${originOf(url)} (${code} ${text})`);
  });
  win.on("unresponsive", () => opts.log("window: not responding"));

  // ---- keys the menu would handle on macOS -----------------------------------------

  const zoom = (delta: number): number => {
    zoomLevel = delta === 0 ? 0 : Math.min(ZOOM.max, Math.max(ZOOM.min, zoomLevel + delta));
    if (!win.isDestroyed()) wc.setZoomLevel(zoomLevel);
    saveSoon();
    return zoomLevel;
  };
  if (!mac) {
    // Windows and Linux have no menu bar here, so the few window shortcuts are read off the keyboard directly.
    wc.on("before-input-event", (e, input) => {
      if (input.type !== "keyDown" || input.alt) return;
      const key = input.key.toLowerCase();
      let handled = true;
      if (input.control && (key === "=" || key === "+")) zoom(0.5);
      else if (input.control && !input.shift && key === "-") zoom(-0.5);
      else if (input.control && !input.shift && key === "0") zoom(0);
      else if ((input.control && input.shift && key === "i") || (!input.control && !input.shift && key === "f12")) wc.toggleDevTools();
      else handled = false;
      if (handled) e.preventDefault();
    });
  }

  wc.loadURL(opts.url).catch((err) => opts.log(`window: ${describe(err)}`));
  return { win, zoom, retheme };
}
