/**
 * What the dev server prints, with its colours. Read-only: the same screen the
 * terminal uses, minus the keyboard. It follows the end of the output until
 * the user scrolls up to read something.
 */
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import { comboOf } from "../commands";
import { debounce, focusAsked, h, iconBtn } from "../dom";
import { icons } from "../icons";
import { menu, toast } from "../menu";
import type { PaneHandle, PaneView } from "../panes";
import { app, connection, on, reconnected } from "../rpc";
import { changed, isMac, projectChanged, state } from "../store";
import { copyText, followLook, termOptions } from "./terminal";

/** How much raw output is kept for "Copy all". */
const KEEP = 256 * 1024;
const ESC = "\x1b";
/** Colour codes and the like, which have no place in copied text. */
const CONTROL = new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]|${ESC}\\][^\\x07${ESC}]*(?:\\x07|${ESC}\\\\)|${ESC}[@-Z\\\\-_]`, "g");

function status(): { tone: "ok" | "busy" | "bad" | "off"; text: string } {
  const p = state.preview;
  if (!state.project) return { tone: "off", text: "No project is open" };
  switch (p.state) {
    case "ready":
      return { tone: "ok", text: p.external ? `Using your own dev server at ${p.external}` : "Running" };
    case "installing":
      return { tone: "busy", text: "Installing dependencies…" };
    case "starting":
      return { tone: "busy", text: "Starting…" };
    case "failed":
      return { tone: "bad", text: p.detail ?? "Stopped with a problem" };
    case "stopped":
      return { tone: "off", text: "Stopped" };
    default:
      return { tone: "off", text: p.detail ?? "Not running" };
  }
}

class LogsView implements PaneView {
  readonly el: HTMLElement;
  private readonly screen = h("div", { class: "term-screen" });
  private readonly empty = h("div", { class: "logs-empty" });
  private readonly dot = h("i", { class: "logs-dot" });
  private readonly line = h("span", { class: "logs-status" });
  private readonly followBtn: HTMLButtonElement;
  private readonly xterm: Terminal;
  private readonly fit = new FitAddon();
  private readonly offs: (() => void)[] = [];
  private readonly sizes: ResizeObserver;
  private mounted = false;
  private disposed = false;
  private wantFocus: (() => boolean) | false = false;
  /** Keep the newest line in view. Scrolling up switches it off; scrolling back down, or the button, switches it on. */
  private follow = true;
  /** The user is in the middle of scrolling: the view is theirs until that has been looked at. */
  private scrolling = false;
  private endWas = 0;
  /** The output as it arrived, for "Copy all". */
  private text = "";
  /** Counts fetches of the starting text, so a slow answer for an earlier project is dropped. */
  private loads = 0;
  /** False while the starting text is on its way: pushes that arrive before it are already part of it. */
  private live = false;

  constructor(private readonly pane: PaneHandle) {
    this.xterm = new Terminal({ ...termOptions(), disableStdin: true, convertEol: true, cursorBlink: false, cursorInactiveStyle: "none", scrollback: 5000 });
    this.xterm.loadAddon(this.fit);
    this.xterm.loadAddon(
      new WebLinksAddon(
        (e, url) => {
          if (!(isMac() ? e.metaKey : e.ctrlKey)) return;
          if (state.desktop) void app.openExternal(url);
          else window.open(url, "_blank", "noopener");
        },
        { hover: () => (this.screen.title = `${isMac() ? "⌘" : "Ctrl"}+click to open`), leave: () => this.screen.removeAttribute("title") },
      ),
    );
    this.followBtn = iconBtn(icons.download, "Follow new output", () => this.setFollow(!this.follow));
    this.el = h(
      "div",
      { class: "logs" },
      h(
        "header",
        { class: "logs-bar" },
        this.dot,
        this.line,
        this.followBtn,
        iconBtn(icons.copy, "Copy all", () => this.copyAll()),
        iconBtn(icons.clear, "Clear", () => this.clear()),
        iconBtn(icons.reload, "Restart the dev server", () => this.restart()),
      ),
      h("div", { class: "term logs-body" }, this.screen, this.empty),
    );
    this.screen.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      menu({ x: e.clientX, y: e.clientY }, [
        { label: "Copy", disabled: !this.xterm.hasSelection(), run: () => this.copySelection() },
        { label: "Copy all", run: () => this.copyAll() },
        { label: "Select all", run: () => this.xterm.selectAll() },
        { sep: true },
        { label: "Clear", run: () => this.clear() },
      ]);
    });
    // The user scrolling, as opposed to output arriving: both move the view, only one is a decision.
    // Caught on the way down, because xterm keeps these events to itself, and read a moment later, once it has scrolled.
    const scrolled = (): void => {
      if (!this.scrolling) this.endWas = this.xterm.buffer.active.baseY;
      this.scrolling = true;
      window.setTimeout(() => this.noticeScroll(), 60);
    };
    this.screen.addEventListener("wheel", scrolled, { passive: true, capture: true });
    this.screen.addEventListener("pointerup", scrolled, true);
    this.xterm.onScroll(() => {
      // Output never moves the view away from the end, so this was the user.
      const buffer = this.xterm.buffer.active;
      if (this.follow && buffer.viewportY < buffer.baseY) this.setFollow(false);
    });
    this.xterm.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown") return true;
      const combo = comboOf(e);
      if (combo === (isMac() ? "meta+c" : "ctrl+c") || combo === "ctrl+shift+c") {
        if (this.xterm.hasSelection()) {
          e.preventDefault();
          this.copySelection();
        }
        return false;
      }
      // Paging and arrows scroll; give the follow switch a look afterwards.
      scrolled();
      return true;
    });

    const refit = debounce(() => this.fitNow(), 40);
    this.sizes = new ResizeObserver(() => refit());
    this.sizes.observe(this.screen);
    this.offs.push(
      () => refit.cancel(),
      followLook(this.xterm, () => this.fitNow()),
      changed.on(() => this.renderStatus()),
      on<{ text: string }>("preview", "log", ({ text }) => {
        if (this.live) this.write(text);
      }),
      projectChanged.on(() => this.load()),
      connection.on((up) => {
        // Output pushed while the socket was down never arrived: start again from the host's copy.
        if (up && reconnected()) this.load();
      }),
    );
    this.renderStatus();
    this.setFollow(true);
    this.load();
  }

  shown(): void {
    if (this.disposed) return;
    if (!this.mounted) {
      this.mounted = true;
      this.xterm.open(this.screen);
      if (this.wantFocus && this.wantFocus()) this.xterm.focus();
    }
    this.fitNow();
  }

  focus(): void {
    this.wantFocus = this.mounted ? false : focusAsked();
    if (this.mounted) this.xterm.focus();
  }

  hidden(): void {
    this.wantFocus = false;
  }

  dispose(): void {
    this.disposed = true;
    for (const off of this.offs) off();
    this.sizes.disconnect();
    this.xterm.dispose();
  }

  private fitNow(): void {
    if (!this.mounted || this.disposed || !this.pane.visible() || this.screen.clientWidth < 20 || this.screen.clientHeight < 10) return;
    try {
      this.fit.fit();
    } catch {
      /* the font has not been measured yet; the next resize tries again */
    }
    if (this.follow) this.xterm.scrollToBottom();
  }

  // ---- the output -------------------------------------------------------------------

  /** Starts over from what the host has kept. */
  private load(): void {
    const mine = ++this.loads;
    this.live = false;
    this.reset();
    if (!state.project) return;
    app.logs().then(
      (text) => {
        if (this.disposed || mine !== this.loads) return;
        this.live = true;
        this.write(text);
      },
      (err: Error) => {
        if (this.disposed || mine !== this.loads) return;
        this.live = true;
        this.empty.textContent = `The dev server's output could not be read: ${err.message}`;
      },
    );
  }

  private reset(): void {
    this.text = "";
    // A full reset, then no cursor: nothing is typed here.
    this.xterm.write(`${ESC}c${ESC}[?25l`);
    this.renderStatus();
  }

  private write(text: string): void {
    if (!text) return;
    this.text = (this.text + text).slice(-KEEP);
    const at = this.xterm.buffer.active.viewportY;
    this.xterm.write(text, () => {
      if (this.follow) this.xterm.scrollToBottom();
      // xterm follows the end on its own when the view is there; someone who switched following off wants it to stay put.
      else if (!this.scrolling && this.xterm.buffer.active.viewportY !== at) this.xterm.scrollToLine(at);
    });
    this.renderStatus();
  }

  private clear(): void {
    this.reset();
    this.setFollow(true);
  }

  private restart(): void {
    if (!state.project) return;
    app.restartPreview().catch((err: Error) => toast(`The dev server could not be restarted: ${err.message}`, { bad: true }));
  }

  private copyAll(): void {
    const plain = this.text.replace(CONTROL, "").replace(/\r\n?/g, "\n").trimEnd();
    if (!plain) toast("There is nothing to copy yet");
    else copyText(plain, "Copied the dev server's output");
  }

  private copySelection(): void {
    copyText(this.xterm.getSelection());
    this.xterm.clearSelection();
  }

  // ---- following the end --------------------------------------------------------------

  private setFollow(on: boolean): void {
    this.follow = on;
    this.followBtn.classList.toggle("on", on);
    this.followBtn.setAttribute("aria-pressed", String(on));
    this.followBtn.title = on ? "Following new output" : "Follow new output";
    if (on && this.mounted) this.xterm.scrollToBottom();
  }

  private noticeScroll(): void {
    this.scrolling = false;
    if (this.disposed) return;
    const buffer = this.xterm.buffer.active;
    // The end as it was when the scrolling began: lines that arrived since do not count against having reached it.
    const atEnd = buffer.viewportY >= Math.min(buffer.baseY, this.endWas);
    if (atEnd !== this.follow) this.setFollow(atEnd);
  }

  // ---- the status line ----------------------------------------------------------------

  private renderStatus(): void {
    const s = status();
    this.dot.className = `logs-dot ${s.tone}`;
    this.line.textContent = s.text;
    this.line.title = s.text;
    const p = state.preview;
    this.empty.hidden = this.text.length > 0;
    if (!this.text) {
      this.empty.textContent = !state.project
        ? "Open a project to see its dev server here."
        : p.external
          ? "This project uses a dev server you run yourself, so its output is in your own terminal."
          : p.state === "off"
            ? (p.detail ?? "This project has no dev server to run.")
            : "Nothing printed yet. The dev server's output shows up here.";
    }
  }
}

export function create(_arg: string, pane: PaneHandle): PaneView {
  return new LogsView(pane);
}
