/** The running app, live. Hold the selection key and drag a box over anything in it to change it. */
import { chords, runCombo } from "../commands";
import { h, iconBtn } from "../dom";
import { icons } from "../icons";
import { ask, menu, toast } from "../menu";
import type { PaneHandle, PaneKind, PaneView } from "../panes";
import { app, on } from "../rpc";
import { changed, save, saved, state } from "../store";
import { openBottom } from "../workspace";

type Device = "fit" | "tablet" | "phone";
const SIZES: Record<Exclude<Device, "fit">, { w: number; h: number }> = { tablet: { w: 820, h: 1180 }, phone: { w: 390, h: 844 } };
/** Lines in the dev server's output that mean the app is broken right now. */
const ERROR_LINE = /(^|\s)(⨯|Error:|Failed to compile|Module not found|SyntaxError|TypeError|ReferenceError|Unhandled Runtime Error)/;

class PreviewView implements PaneView {
  readonly el: HTMLElement;
  private readonly addr = h("input", { class: "addr", spellcheck: "false", "aria-label": "Path", value: "/" });
  private readonly frame = h("iframe", {
    allow: "clipboard-read; clipboard-write",
    title: "Preview",
    // Everything an app under development needs, except steering the window that holds it somewhere else.
    sandbox: "allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads allow-pointer-lock allow-presentation",
  });
  private readonly veil = h("div", { class: "veil" });
  private readonly tip = h("div", { class: "tip", hidden: true });
  private readonly warn = h("div", { class: "warnbar", hidden: true });
  private readonly errorBar = h("div", { class: "errorbar", hidden: true });
  private readonly stage = h("div", { class: "stage" });
  private readonly deviceBtn: HTMLButtonElement;
  private path = "/";
  private origin = "";
  private wasReady = false;
  private device: Device = saved<Device>("preview.device", "fit");
  private lastError = "";
  private readonly offs: (() => void)[] = [];

  constructor(private readonly pane: PaneHandle) {
    this.deviceBtn = iconBtn(icons.desktop, "Screen size", () => this.deviceMenu());
    const holder = h("div", { class: "frame-holder" }, this.frame);
    this.stage.append(holder, this.veil, this.warn, this.errorBar, this.tip);
    this.el = h(
      "div",
      { class: "preview" },
      h(
        "header",
        { class: "pbar" },
        iconBtn(icons.reload, "Reload the preview", () => this.go(this.addr.value || "/")),
        this.addr,
        this.deviceBtn,
        iconBtn(icons.external, "Open in your browser", () => void app.openExternal(this.path)),
        iconBtn(icons.more, "More", (e) => this.more(e.currentTarget as HTMLElement)),
      ),
      this.stage,
    );
    this.addr.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        this.go(this.addr.value || "/");
        this.frame.focus();
      }
    });
    this.addr.addEventListener("focus", () => this.addr.select());
    // Shortcuts pressed while the previewed page has the keyboard come back from the script inside it.
    const onMessage = (e: MessageEvent): void => {
      const d = e.data as { codecork?: string; combo?: unknown } | null;
      if (e.source !== this.frame.contentWindow || !d || typeof d.codecork !== "string") return;
      if (d.codecork === "ready") this.frame.contentWindow?.postMessage({ codecork: "chords", chords: chords() }, "*");
      else if (d.codecork === "chord" && typeof d.combo === "string") runCombo(d.combo);
    };
    window.addEventListener("message", onMessage);
    this.offs.push(() => window.removeEventListener("message", onMessage));
    this.offs.push(
      changed.on(() => this.render()),
      on<{ url: string }>("preview", "url", ({ url }) => {
        try {
          const u = new URL(url);
          this.path = u.pathname + u.search + u.hash;
          if (document.activeElement !== this.addr) this.addr.value = this.path;
        } catch {
          /* not a URL */
        }
      }),
      on<{ text: string }>("preview", "log", ({ text }) => this.onLog(text)),
      on<{ state: string }>("preview", "state", ({ state: s }) => {
        if (s !== "ready") this.setError("");
      }),
    );
    this.render();
  }

  focus(): void {
    this.frame.focus();
  }

  dispose(): void {
    for (const off of this.offs) off();
    this.frame.src = "about:blank";
  }

  private go(to: string): void {
    this.path = to.startsWith("/") ? to : `/${to}`;
    this.addr.value = this.path;
    if (this.origin) this.frame.src = this.origin + this.path;
  }

  private deviceMenu(): void {
    const pick = (d: Device): void => {
      this.device = d;
      save("preview.device", d);
      this.render();
    };
    menu(this.deviceBtn, [
      { label: "Fit the pane", icon: icons.desktop, checked: this.device === "fit", run: () => pick("fit") },
      { label: "Tablet", detail: "820 × 1180", icon: icons.tablet, checked: this.device === "tablet", run: () => pick("tablet") },
      { label: "Phone", detail: "390 × 844", icon: icons.phone, checked: this.device === "phone", run: () => pick("phone") },
    ], { align: "right" });
  }

  private more(anchor: HTMLElement): void {
    const p = state.preview;
    menu(anchor, [
      { label: "Restart the dev server", icon: icons.reload, run: () => void app.restartPreview() },
      { label: "Show the dev server log", icon: icons.logs, run: () => openBottom("logs") },
      { sep: true },
      {
        label: p.external ? "Use CodeCork's dev server…" : "Use my own dev server…",
        detail: p.external ?? "Point the preview at an address you run yourself",
        icon: icons.globe,
        run: () =>
          void ask({ title: "Address of your dev server", value: p.external ?? "http://localhost:3000", placeholder: "Leave empty to let CodeCork run it", ok: "Use it", check: (v) => (/^https?:\/\/[^\s/]+/i.test(v) ? null : "Use an address like http://localhost:3000") }).then((url) => {
            if (url !== null) void app.setDevServer(url).catch((err: Error) => toast(err.message, { bad: true }));
          }),
      },
      ...(p.external ? [{ label: "Go back to CodeCork's dev server", icon: icons.undo, run: () => void app.setDevServer("").catch((err: Error) => toast(err.message, { bad: true })) }] : []),
    ], { align: "right" });
  }

  private onLog(text: string): void {
    const lines = text.replace(/\u001b\[[0-9;]*m/g, "").split(/\r?\n/);
    const hit = lines.findIndex((l) => ERROR_LINE.test(l));
    if (hit >= 0) this.setError(lines.slice(hit, hit + 12).join("\n").trim().slice(0, 1500));
    else if (/Compiled|Ready in|✓/.test(text)) this.setError("");
  }

  private setError(text: string): void {
    if (text === this.lastError) return;
    this.lastError = text;
    this.errorBar.hidden = !text;
    this.pane.setBadge(text ? "attention" : null);
    if (!text) return;
    const first = text.split("\n")[0]!.slice(0, 140);
    this.errorBar.replaceChildren(
      h("i", { html: icons.bug }),
      h("span", { title: text }, first),
      h(
        "button",
        {
          type: "button",
          class: "btn primary",
          onclick: () => {
            const report = this.lastError;
            this.setError("");
            void app.send({ text: `The dev server is reporting this error. Find the cause and fix it.\n\n\`\`\`\n${report}\n\`\`\``, images: [] });
          },
        },
        "Fix it",
      ),
      iconBtn(icons.x, "Dismiss", () => this.setError("")),
    );
  }

  private render(): void {
    const p = state.preview;
    const ready = p.state === "ready" && !!p.origin;
    // Another project: drop the old page at once, or it sits behind the veil retrying a server that is gone.
    if (this.origin && p.origin !== this.origin) {
      this.origin = "";
      this.path = "/";
      this.addr.value = "/";
      this.frame.src = "about:blank";
      this.wasReady = false;
    }
    if (ready && (this.origin !== p.origin || !this.wasReady)) {
      this.origin = p.origin;
      this.frame.src = this.origin + this.path;
    }
    this.wasReady = ready;
    this.veil.hidden = ready;
    if (!ready) {
      const waiting = p.state === "installing" || p.state === "starting";
      const title = p.state === "installing" ? "Installing dependencies" : p.state === "starting" ? "Starting the preview" : p.state === "failed" ? "The preview could not start" : "The preview is not running";
      this.veil.replaceChildren(
        ...[
          waiting ? h("div", { class: "spin" }) : null,
          h("div", { class: "big" }, title),
          p.detail && !waiting ? h("div", { class: "small" }, p.detail) : null,
          waiting ? (p.state === "installing" ? h("div", { class: "small" }, "First run only. Claude can start writing while this finishes.") : null) : h("button", { type: "button", class: "btn", onclick: () => void app.restartPreview() }, "Start preview"),
          p.state === "failed" ? h("button", { type: "button", class: "btn ghost", onclick: () => openBottom("logs") }, "Show the log") : null,
        ].filter((n): n is HTMLDivElement | HTMLButtonElement => n !== null),
      );
    }
    const size = this.device === "fit" ? null : SIZES[this.device];
    this.stage.classList.toggle("device", !!size);
    this.frame.style.width = size ? `${size.w}px` : "";
    this.frame.style.height = size ? `${size.h}px` : "";
    this.deviceBtn.innerHTML = this.device === "phone" ? icons.phone : this.device === "tablet" ? icons.tablet : icons.desktop;
    this.deviceBtn.classList.toggle("on", this.device !== "fit");

    const unstamped = ready && p.stamped === false && !!state.project?.next;
    this.warn.hidden = !unstamped;
    if (unstamped && !this.warn.childElementCount) {
      this.warn.append(h("i", { html: icons.warn }), h("span", {}, "Selections here cannot point at exact code yet. Restart the dev server to turn that on."), h("button", { type: "button", class: "btn", onclick: () => void app.restartPreview() }, "Restart"));
    }
    const showTip = ready && saved("preview.tip", true) && !unstamped;
    this.tip.hidden = !showTip;
    if (showTip) {
      this.tip.replaceChildren(
        h("i", { html: icons.lasso }),
        h("span", {}, `Hold ${state.modifier} and drag a box around anything to change it`),
        iconBtn(icons.x, "Dismiss", () => {
          save("preview.tip", false);
          this.tip.hidden = true;
        }),
      );
    }
  }
}

export const previewPane: PaneKind = {
  kind: "preview",
  title: () => "Preview",
  icon: icons.globe,
  create: (_arg, pane) => new PreviewView(pane),
};
