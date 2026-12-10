/**
 * A terminal tab: xterm.js drawing a shell that runs on the host. The shell
 * lives on the host, not here: reloading the window, hiding the terminal or
 * switching layouts only lets go of the screen, and attaching again picks up
 * where the output left off. Only closing the tab ends the shell.
 */
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal, type ILink, type ITerminalOptions, type ITheme } from "@xterm/xterm";
import type { TermApi, TermAttach } from "../../host/services/term";
import { all as allCommands, comboOf, normalize, pretty, type Command } from "../commands";
import { debounce, Emitter, h } from "../dom";
import * as tree from "../layout/tree";
import { confirm, menu, toast } from "../menu";
import type { PaneHandle, PaneView } from "../panes";
import { app, connection, on, online, reconnected, service } from "../rpc";
import { changed, isMac, projectChanged, state } from "../store";
import { dock } from "../workspace";

const term = service<TermApi>("term");

// ---- how terminals look (the dev server log uses this too) --------------------------

const themeChanged = new Emitter<void>();
let watchingTheme = false;

const ANSI = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"] as const;

/** The terminal's colours, read from the stylesheet so dark and light live in one place. */
export function termTheme(): ITheme {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string): string => css.getPropertyValue(name).trim();
  const theme: Record<string, string> = {
    background: v("--bg"),
    foreground: v("--text"),
    cursor: v("--text"),
    cursorAccent: v("--bg"),
    selectionBackground: v("--term-selection"),
    selectionInactiveBackground: v("--term-selection-idle"),
    scrollbarSliderBackground: v("--term-scroll"),
    scrollbarSliderHoverBackground: v("--term-scroll-hover"),
    scrollbarSliderActiveBackground: v("--term-scroll-hover"),
    // Setting a scrollbar width also draws a line down its edge; this keeps it out of sight.
    overviewRulerBorder: v("--bg"),
  };
  for (const name of ANSI) {
    theme[name] = v(`--term-${name}`);
    theme[`bright${name[0]!.toUpperCase()}${name.slice(1)}`] = v(`--term-bright-${name}`);
  }
  return theme as ITheme;
}

export function termOptions(): ITerminalOptions {
  return {
    fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--mono").trim() || "monospace",
    fontSize: state.settings.fontSize,
    lineHeight: 1.15,
    theme: termTheme(),
    // Programs pick colours without knowing the background; this keeps every one of them readable on it.
    minimumContrastRatio: 4.5,
    scrollback: 10_000,
    // The width kept free for the scrollbar; the same as the app's other scrollbars.
    overviewRuler: { width: 10 },
    cursorBlink: true,
    cursorStyle: "bar",
    cursorInactiveStyle: "outline",
    allowProposedApi: false,
  };
}

/** Keeps a terminal's colours and type size in step with the app. Returns the unsubscribe. */
export function followLook(xterm: Terminal, resized: () => void): () => void {
  if (!watchingTheme) {
    watchingTheme = true;
    new MutationObserver(() => themeChanged.emit()).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  }
  const offTheme = themeChanged.on(() => {
    xterm.options.theme = termTheme();
  });
  const offSettings = changed.on((prev) => {
    if (prev.settings.fontSize === state.settings.fontSize) return;
    xterm.options.fontSize = state.settings.fontSize;
    resized();
  });
  return () => {
    offTheme();
    offSettings();
  };
}

export function copyText(text: string, done = "Copied"): void {
  if (!text) return;
  navigator.clipboard.writeText(text).then(
    () => toast(done),
    () => toast("Could not copy: the clipboard is not available", { bad: true }),
  );
}

// ---- keys that stay with the shell ---------------------------------------------------

/**
 * The app listens for its shortcuts before any pane sees a key. On a Mac that
 * never collides with the shell (Cmd for the app, Ctrl for the shell). Where
 * both use Ctrl, these few are worth more to someone typing commands than the
 * app shortcut they shadow: clear the screen, end of line, next in history,
 * save in nano, and paste. Everything else the app binds still works here.
 */
const SHELL_KEYS = new Set(["ctrl+l", "ctrl+e", "ctrl+n", "ctrl+o", "ctrl+shift+v"]);
const yielding = new WeakSet<Command>();

function shellKeyPressed(): boolean {
  const e = window.event;
  if (!(e instanceof KeyboardEvent) || e.type !== "keydown" || !(e.target instanceof Element)) return false;
  // A real shell only: the logs pane is drawn with the same widget but nothing in it reads keys.
  return !!e.target.closest(".term:not(.logs-body) .xterm") && SHELL_KEYS.has(comboOf(e));
}

/** Makes the commands bound to those keys stand aside for a key pressed inside a terminal. */
function yieldShellKeys(): void {
  if (isMac()) return;
  for (const c of allCommands()) {
    if (yielding.has(c) || !c.keys?.some((k) => SHELL_KEYS.has(normalize(k)))) continue;
    yielding.add(c);
    const when = c.when;
    c.when = () => !shellKeyPressed() && (when ? when() : true);
  }
}

// ---- links -----------------------------------------------------------------------------

const BARE_HOST = /(^|[^\w/.:-])((?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):\d{2,5}(?:\/[^\s"'`<>)\]]*)?)/g;

function openLink(e: MouseEvent, url: string): void {
  // A plain click is how a terminal gets focus; opening a browser needs to be meant.
  if (!(isMac() ? e.metaKey : e.ctrlKey)) return;
  if (state.desktop) void app.openExternal(url);
  else window.open(url, "_blank", "noopener");
}

/** Addresses printed without "http://", like "listening on localhost:3000". */
function bareHostLinks(xterm: Terminal, y: number): ILink[] {
  const line = xterm.buffer.active.getLine(y - 1);
  if (!line) return [];
  // Column of every character of the line's text: wide characters take two cells.
  let text = "";
  const column: number[] = [];
  for (let x = 0; x < line.length; x++) {
    const cell = line.getCell(x);
    if (!cell || cell.getWidth() === 0) continue;
    const chars = cell.getChars() || " ";
    for (let i = 0; i < chars.length; i++) column.push(x);
    text += chars;
  }
  const links: ILink[] = [];
  for (const m of text.matchAll(BARE_HOST)) {
    const start = m.index + m[1]!.length;
    const found = m[2]!.replace(/[.,;:]+$/, "");
    const url = `http://${found.replace(/^(0\.0\.0\.0|\[::\])/, "localhost")}`;
    links.push({
      text: found,
      range: { start: { x: column[start]! + 1, y }, end: { x: column[start + found.length - 1]! + 1, y } },
      activate: (e) => openLink(e, url),
    });
  }
  return links;
}

const linkHint = (): string => `${isMac() ? "⌘" : "Ctrl"}+click to open`;

// ---- the pane ----------------------------------------------------------------------------

/** Open terminal panes by their number, so a tab being closed can be told apart from one being hidden. */
const views = new Map<string, TerminalView>();
/** Tabs the user asked to close: their shells end with them. */
const closingTabs = new Set<string>();

const WRITE_CHUNK = 32 * 1024;
const ACK_EVERY = 32 * 1024;

class TerminalView implements PaneView {
  readonly el: HTMLElement;
  private readonly screen = h("div", { class: "term-screen" });
  private readonly note = h("div", { class: "term-note", hidden: true });
  private readonly xterm: Terminal;
  private readonly fit = new FitAddon();
  private readonly offs: (() => void)[] = [];
  private readonly sizes: ResizeObserver;
  private mounted = false;
  private disposed = false;
  private wantFocus = false;
  /** The shell session on the host this screen shows, once attached. */
  private sid: string | null = null;
  private running = false;
  /** A program other than the shell is in the foreground, by name. */
  program = "";
  /** Positions in the shell's output: handed to xterm, drawn by it, and reported to the host. */
  private offset = 0;
  private drawn = 0;
  private acked = 0;
  private ackTimer: number | undefined;
  /** Above zero while old output is being replayed: xterm's answers to what it reads then are not for the shell. */
  private replaying = 0;
  private attaching = false;
  private attachAgain = false;
  /** Skips the "still running" question (the user picked Kill). */
  force = false;

  constructor(private readonly pane: PaneHandle) {
    this.xterm = new Terminal(termOptions());
    this.xterm.loadAddon(this.fit);
    this.xterm.loadAddon(
      new WebLinksAddon(openLink, {
        hover: () => (this.screen.title = linkHint()),
        leave: () => this.screen.removeAttribute("title"),
      }),
    );
    this.xterm.registerLinkProvider({
      provideLinks: (y, done) => {
        const links = bareHostLinks(this.xterm, y);
        for (const link of links) {
          link.hover = () => (this.screen.title = linkHint());
          link.leave = () => this.screen.removeAttribute("title");
        }
        done(links.length ? links : undefined);
      },
    });
    this.el = h("div", { class: "term" }, this.screen, this.note);
    this.el.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      this.menu(e.clientX, e.clientY);
    });
    this.el.addEventListener("focusin", yieldShellKeys);

    this.xterm.attachCustomKeyEventHandler((e) => this.key(e));
    this.xterm.onData((data) => this.typed(data));
    this.xterm.onResize(({ cols, rows }) => {
      if (this.sid) void term.resize(this.sid, cols, rows).catch(() => undefined);
    });

    const refit = debounce(() => this.fitNow(), 40);
    this.sizes = new ResizeObserver(() => refit());
    this.sizes.observe(this.screen);
    this.offs.push(
      () => refit.cancel(),
      followLook(this.xterm, () => this.fitNow()),
      on<{ sid: string; at: number; data: string }>("term", "data", (d) => {
        if (d.sid !== this.sid) return;
        const upTo = d.at + d.data.length;
        if (upTo <= this.offset) return;
        // A hole means pushes were missed; attaching again fetches what is missing.
        if (d.at > this.offset) void this.attach();
        else this.feed(d.data.slice(this.offset - d.at), upTo);
      }),
      on<{ sid: string; replay: string; offset: number }>("term", "sync", (d) => {
        if (d.sid === this.sid) this.replay(d.replay, d.offset);
      }),
      on<{ sid: string; title: string; busy: boolean }>("term", "title", (d) => {
        if (d.sid === this.sid) this.retitle(d.title, d.busy);
      }),
      on<{ sid: string }>("term", "exit", (d) => {
        if (d.sid === this.sid) this.running = false;
      }),
      on<{ sid: string }>("term", "closed", (d) => {
        if (d.sid === this.sid) this.forget();
      }),
      connection.on((up) => {
        // Whatever was pushed while the socket was down is gone; ask for it.
        if (up && reconnected() && this.mounted) void this.attach();
      }),
      projectChanged.on(() => {
        if (this.disposed) return;
        // The same tab id means another terminal in another project.
        this.forget();
        this.xterm.reset();
        // One round trip later the new project's layout is in place, and this tab is either part of it or gone.
        void term.list().then(
          () => {
            if (!this.disposed && this.mounted && state.project) void this.attach();
          },
          () => undefined,
        );
      }),
    );
  }

  // ---- the dock's hooks ---------------------------------------------------------------

  shown(): void {
    if (this.disposed) return;
    if (!this.mounted) {
      // xterm measures its font when it is put on the page, so that waits until the tab is visible.
      this.mounted = true;
      this.xterm.open(this.screen);
      this.fitNow();
      void this.attach();
      // Asked for while it could not be given. If another pane has become the one in use since, the keyboard stays there.
      if (this.wantFocus && tree.activePane(dock.layout) === this.pane.id) this.xterm.focus();
      this.wantFocus = false;
      return;
    }
    this.fitNow();
  }

  focus(): void {
    this.wantFocus = true;
    if (this.mounted) this.xterm.focus();
  }

  hidden(): void {
    this.wantFocus = false;
  }

  dispose(): void {
    this.disposed = true;
    views.delete(this.pane.arg);
    for (const off of this.offs) off();
    this.sizes.disconnect();
    clearTimeout(this.ackTimer);
    // Hidden, rearranged or left behind by a project switch, the shell keeps running; closed by the user, it ends.
    if (closingTabs.delete(this.pane.arg) && this.sid) void term.close(this.sid).catch(() => undefined);
    this.xterm.dispose();
  }

  // ---- size ---------------------------------------------------------------------------

  private fitNow(): void {
    // A hidden pane has no size, and fitting to nothing would shrink the shell to two columns.
    if (!this.mounted || this.disposed || !this.pane.visible() || this.screen.clientWidth < 20 || this.screen.clientHeight < 10) return;
    try {
      this.fit.fit();
    } catch {
      /* the font has not been measured yet; the next resize tries again */
    }
  }

  // ---- the line to the shell ------------------------------------------------------------

  /** Starts the shell, or catches up with one that is already running. */
  private async attach(): Promise<void> {
    if (this.attaching) {
      this.attachAgain = true;
      return;
    }
    this.attaching = true;
    try {
      do {
        this.attachAgain = false;
        const project = state.project?.path;
        const have = this.offset;
        let res: TermAttach;
        try {
          res = await term.open({ id: this.pane.arg, cols: this.xterm.cols, rows: this.xterm.rows, sid: this.sid ?? undefined, have });
        } catch (err) {
          if (!this.disposed) this.fail((err as Error).message);
          return;
        }
        if (this.disposed || project !== state.project?.path) return;
        this.note.hidden = true;
        const fresh = this.sid !== res.sid;
        this.sid = res.sid;
        this.running = res.running;
        if (res.reset) this.replay(res.replay, res.offset);
        else {
          // Pushes that arrived while the call was out have already drawn the start of this.
          const skip = this.offset - have;
          if (skip < res.replay.length) this.feed(res.replay.slice(skip), res.offset);
        }
        this.retitle(res.title, res.busy);
        // The shell may have been started with a size measured before the pane settled.
        this.fitNow();
        if (fresh) void this.restoreHidden();
      } while (this.attachAgain && !this.disposed);
    } finally {
      this.attaching = false;
    }
  }

  private feed(data: string, upTo: number): void {
    this.offset = upTo;
    this.xterm.write(data, () => {
      this.drawn = Math.max(this.drawn, upTo);
      this.ackSoon();
    });
  }

  /** Clears the screen and draws the host's copy of the output instead. */
  private replay(text: string, upTo: number): void {
    this.offset = upTo;
    this.replaying++;
    // The reset travels in the stream, behind anything xterm has not got to yet.
    this.xterm.write(`\x1bc${text}`, () => {
      this.replaying--;
      this.drawn = Math.max(this.drawn, upTo);
      this.ackSoon();
    });
  }

  /** Tells the host how far the screen has got, which is what lets it send more. */
  private ackSoon(): void {
    const send = (): void => {
      clearTimeout(this.ackTimer);
      this.ackTimer = undefined;
      if (!this.sid || this.drawn === this.acked) return;
      this.acked = this.drawn;
      void term.ack(this.sid, this.drawn).catch(() => undefined);
    };
    if (this.drawn - this.acked >= ACK_EVERY) send();
    else if (this.ackTimer === undefined) this.ackTimer = window.setTimeout(send, 400);
  }

  private forget(): void {
    this.sid = null;
    this.running = false;
    this.offset = this.drawn = this.acked = 0;
    this.retitle("", false);
  }

  private fail(message: string): void {
    this.note.replaceChildren(
      h("span", {}, message),
      h("button", { type: "button", class: "btn", onclick: () => void this.attach() }, "Try again"),
    );
    this.note.hidden = false;
  }

  private typed(data: string): void {
    if (this.replaying || !online) return;
    if (!this.sid) {
      void this.attach();
      return;
    }
    const sid = this.sid;
    const lost = (err: Error): void => {
      // The host no longer has this shell (it was restarted): start over with a new one.
      if (err.message === "That terminal has closed" && this.sid === sid && !this.disposed) {
        this.forget();
        void this.attach();
      }
    };
    if (!this.running) {
      // "Press any key to restart": the key itself is not for the new shell.
      this.running = true;
      term.restart(sid, this.xterm.cols, this.xterm.rows).catch((err: Error) => {
        this.running = false;
        if (err.message === "That terminal has closed") lost(err);
        else toast(err.message, { bad: true });
      });
      return;
    }
    // A large paste goes in pieces; the socket keeps them in order.
    for (let i = 0; i < data.length; i += WRITE_CHUNK) term.write(sid, data.slice(i, i + WRITE_CHUNK)).catch(lost);
  }

  private retitle(title: string, busy: boolean): void {
    this.program = busy ? title : "";
    this.pane.setTitle(title || (this.pane.arg === "1" ? "Terminal" : `Terminal ${this.pane.arg}`));
  }

  /** Terminals that kept running while their tabs were away (the terminal was hidden) get their tabs back. */
  private async restoreHidden(): Promise<void> {
    const project = state.project?.path;
    const live = await term.list().catch(() => []);
    if (this.disposed || project !== state.project?.path) return;
    const group = tree.groupOf(dock.layout, this.pane.id);
    if (!group) return;
    const missing = live.map((t) => `term:${t.id}`).filter((id) => !dock.has(id));
    if (missing.length) dock.update((l) => missing.reduce((x, id) => tree.open(x, id, { group: group.id, index: Number.MAX_SAFE_INTEGER, background: true }), l), { animate: false });
  }

  // ---- keys, clipboard, menu ----------------------------------------------------------

  /** Returns false for keys xterm must leave alone. Keys the app binds never get this far. */
  private key(e: KeyboardEvent): boolean {
    if (e.type !== "keydown") return true;
    const combo = comboOf(e);
    const mac = isMac();
    const win = state.platform === "win";
    if (combo === (mac ? "meta+c" : "ctrl+shift+c") || (win && combo === "ctrl+c" && this.xterm.hasSelection())) {
      e.preventDefault();
      this.copy();
      return false;
    }
    // The browser pastes into xterm's own input, which knows how to hand a paste to the shell.
    if (combo === (mac ? "meta+v" : "ctrl+shift+v") || (win && combo === "ctrl+v")) return false;
    if (mac) {
      // What these keys do in every other Mac text field, said the way a shell understands.
      const line: Record<string, string> = { "alt+left": "\x1bb", "alt+right": "\x1bf", "meta+left": "\x01", "meta+right": "\x05", "meta+backspace": "\x15" };
      const send = line[combo];
      if (send) {
        e.preventDefault();
        this.typed(send);
        return false;
      }
    }
    return true;
  }

  private copy(): void {
    const text = this.xterm.getSelection();
    if (!text) return;
    copyText(text);
    this.xterm.clearSelection();
  }

  private paste(): void {
    navigator.clipboard.readText().then(
      (text) => {
        if (text) this.xterm.paste(text);
        this.xterm.focus();
      },
      () => toast(`The clipboard cannot be read from here. Paste with ${pretty(isMac() ? "meta+v" : "ctrl+shift+v")}.`, { bad: true }),
    );
  }

  private menu(x: number, y: number): void {
    const mac = isMac();
    menu({ x, y }, [
      { label: "Copy", hint: pretty(mac ? "meta+c" : "ctrl+shift+c"), disabled: !this.xterm.hasSelection(), run: () => this.copy() },
      { label: "Paste", hint: pretty(mac ? "meta+v" : "ctrl+shift+v"), run: () => this.paste() },
      { label: "Select all", run: () => this.xterm.selectAll() },
      { sep: true },
      {
        label: "Clear",
        run: () => {
          this.xterm.clear();
          if (this.sid) void term.clear(this.sid).catch(() => undefined);
          this.xterm.focus();
        },
      },
      {
        label: "Kill terminal",
        danger: true,
        run: () => {
          this.force = true;
          this.pane.close();
        },
      },
    ], { onClose: () => queueMicrotask(() => !this.disposed && document.activeElement === document.body && this.xterm.focus()) });
  }
}

export function create(_arg: string, pane: PaneHandle): PaneView {
  const view = new TerminalView(pane);
  views.set(pane.arg, view);
  return view;
}

/**
 * Asked before a terminal tab is closed by the user. Says yes unless something
 * is still running and the user would rather keep it, and remembers the answer
 * so the shell ends with the tab.
 */
export async function closing(arg: string): Promise<boolean> {
  const view = views.get(arg);
  if (view?.program && !view.force) {
    const ok = await confirm("Close this terminal?", `${view.program} is still running in it and will be stopped.`, "Close it");
    if (!ok) return false;
  }
  if (view) closingTabs.add(arg);
  else {
    // A tab that was never looked at has no screen, but its shell may be running all the same.
    const live = await term.list().catch(() => []);
    const sid = live.find((t) => t.id === arg)?.sid;
    if (sid) void term.close(sid).catch(() => undefined);
  }
  return true;
}
