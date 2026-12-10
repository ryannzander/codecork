/**
 * The shell: one webview that is the whole product surface. A chat on the
 * left, the live app on the right, and nothing else until it is needed.
 */
import { applyEvent, type AgentItem, type Block, type Chat, type ChatEvent, type Item, type ToolBlock, type ToolKind, type UserItem } from "../core/chat";
import { icons } from "./icons";
import { esc, markdown } from "./markdown";
import type { ShellState, ToHost, ToShell } from "./protocol";
import css from "./style.css";

declare function acquireVsCodeApi(): { postMessage(msg: ToHost): void; getState(): unknown; setState(state: unknown): void };

interface Local {
  rail: boolean;
  tip: boolean;
  draft: string;
}

const vscode = acquireVsCodeApi();
const post = (msg: ToHost): void => vscode.postMessage(msg);
const local: Local = { rail: true, tip: true, draft: "", ...(vscode.getState() as Partial<Local> | undefined) };
const remember = (): void => vscode.setState(local);

let state: ShellState | null = null;
/** Home screen shown over an open project, to start another one. */
let scratch = false;
let images: string[] = [];
let path = "/";
let frameOrigin = "";
let wasReady = false;

// ---- dom helpers ------------------------------------------------------------

type Attrs = Record<string, string | boolean | ((e: Event) => void) | undefined>;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: (Node | string | null | undefined)[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === false) continue;
    if (typeof value === "function") el.addEventListener(key.replace(/^on/, ""), value);
    else if (key === "class") el.className = String(value);
    else if (key === "html") el.innerHTML = String(value);
    else el.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children) if (child !== null && child !== undefined) el.append(child);
  return el;
}

const iconBtn = (icon: string, title: string, onclick: (e: Event) => void, cls = ""): HTMLButtonElement =>
  h("button", { class: `icon-btn ${cls}`.trim(), title, "aria-label": title, html: icon, onclick });

// ---- skeleton -----------------------------------------------------------------

const style = document.createElement("style");
style.textContent = css;
document.head.append(style);

const chatList = h("div", { class: "list chats" });
const projectList = h("div", { class: "list projects" });
const led = h("i", { class: "led" });
const footText = h("span");
const rail = h(
  "aside",
  { class: "rail" },
  h("div", { class: "rail-head" }, h("span", { class: "brand" }, "CodeCork"), iconBtn(icons.sidebar, "Hide sidebar", () => setRail(false))),
  h("button", { class: "row", onclick: () => newChat() }, h("i", { html: icons.compose }), h("span", {}, "New chat")),
  h("div", { class: "section" }, h("span", {}, "Chats")),
  chatList,
  h(
    "div",
    { class: "section" },
    h("span", {}, "Projects"),
    iconBtn(icons.folder, "Open a folder", () => post({ type: "pickFolder" })),
    iconBtn(icons.plus, "New project", () => startScratch()),
  ),
  projectList,
  h("div", { class: "rail-foot" }, led, footText, iconBtn(icons.gear, "Settings", () => post({ type: "settings" }))),
);

const title = h("div", { class: "title" });
const threadInner = h("div", { class: "thread-inner" });
const thread = h("div", { class: "thread" }, threadInner);
const leadChip = h("button", { class: "chip", onclick: () => projectMenu() });
const thumbs = h("div", { class: "thumbs" });
const input = h("textarea", { rows: "1", spellcheck: "false" });
const fileInput = h("input", { type: "file", accept: "image/*", multiple: true, hidden: true });
const modelChip = h("button", { class: "chip", title: "Model", onclick: () => modelMenu() });
const sendBtn = h("button", { class: "send", title: "Send", onclick: () => (state?.busy ? post({ type: "stop" }) : send()) });
const starters = h("div", { class: "starters" });
const hint = h("div", { class: "hint" });
const offer = h(
  "div",
  { class: "offer", hidden: true },
  h("span", {}, "Hide the rest of VS Code for a cleaner window?"),
  h("button", { class: "yes", onclick: () => post({ type: "quiet", apply: true }) }, "Hide it"),
  h("button", { onclick: () => post({ type: "quiet", apply: false }) }, "Not now"),
);
const chat = h(
  "main",
  { class: "chat" },
  h(
    "header",
    { class: "bar" },
    iconBtn(icons.sidebar, "Show sidebar", () => setRail(true), "show-rail"),
    title,
    iconBtn(icons.compose, "New chat", () => newChat()),
  ),
  thread,
  h(
    "div",
    { class: "dock" },
    h(
      "div",
      { class: "dock-inner" },
      h("div", { class: "lead" }, leadChip),
      h(
        "div",
        { class: "composer", onclick: (e) => (e.target as HTMLElement).closest("button") || input.focus() },
        thumbs,
        input,
        h(
          "div",
          { class: "tray" },
          iconBtn(icons.plus, "Attach an image", () => fileInput.click()),
          h("span", { class: "grow" }),
          modelChip,
          sendBtn,
        ),
      ),
      starters,
      hint,
      fileInput,
    ),
  ),
  offer,
);

const addr = h("input", { class: "addr", spellcheck: "false", "aria-label": "Path", value: "/" });
const codeBtn = iconBtn(icons.code, "Show code", () => post({ type: "toggleCode" }));
const frame = h("iframe", { allow: "clipboard-read; clipboard-write", title: "Preview" });
const veil = h("div", { class: "veil" });
const tip = h("div", { class: "tip", hidden: true });
const warn = h("div", { class: "warnbar", hidden: true });
const preview = h(
  "section",
  { class: "preview" },
  h(
    "header",
    { class: "pbar" },
    iconBtn(icons.reload, "Reload", () => go(addr.value || "/")),
    addr,
    iconBtn(icons.external, "Open in browser", () => post({ type: "openExternal", path })),
    codeBtn,
  ),
  h("div", { class: "stage" }, frame, veil, warn, tip),
);

const app = h("div", { id: "app" }, rail, chat, preview);
document.body.append(app);

for (const text of ["A habit tracker with streaks", "A coffee roaster landing page", "A kanban board"]) {
  starters.append(
    h("button", {
      class: "starter",
      onclick: () => {
        input.value = text;
        grow();
        input.focus();
      },
    }, text),
  );
}

// ---- actions --------------------------------------------------------------------

function setRail(on: boolean): void {
  local.rail = on;
  remember();
  layout();
}

function newChat(): void {
  scratch = false;
  post({ type: "newChat" });
  render();
  input.focus();
}

function startScratch(): void {
  scratch = true;
  render();
  input.focus();
}

function send(): void {
  const text = input.value.trim();
  if (!text || !state || state.busy) return;
  post({ type: "send", text, images, scratch: isHome() });
  input.value = "";
  images = [];
  local.draft = "";
  remember();
  scratch = false;
  grow();
  renderThumbs();
  stick = true;
}

function go(to: string): void {
  path = to.startsWith("/") ? to : `/${to}`;
  if (frameOrigin) frame.src = frameOrigin + path;
}

const isHome = (): boolean => !state?.project || scratch;

// ---- menus ------------------------------------------------------------------------

interface MenuItem {
  label?: string;
  icon?: string;
  cap?: string;
  sep?: boolean;
  checked?: boolean;
  run?: () => void;
}

let closeMenu: (() => void) | null = null;

function menu(anchor: HTMLElement, items: MenuItem[], align: "left" | "right" = "left"): void {
  closeMenu?.();
  const el = h("div", { class: "menu", role: "menu" });
  for (const item of items) {
    if (item.sep) el.append(h("div", { class: "sep" }));
    else if (item.cap) el.append(h("div", { class: "cap" }, item.cap));
    else {
      el.append(
        h(
          "button",
          {
            class: "item",
            role: "menuitem",
            onclick: () => {
              close();
              item.run?.();
            },
          },
          item.icon ? h("i", { html: item.icon }) : null,
          h("span", {}, item.label ?? ""),
          item.checked ? h("i", { class: "tick", html: icons.check }) : null,
        ),
      );
    }
  }
  document.body.append(el);
  const a = anchor.getBoundingClientRect();
  const m = el.getBoundingClientRect();
  const left = align === "left" ? a.left : a.right - m.width;
  el.style.left = `${Math.max(8, Math.min(left, window.innerWidth - m.width - 8))}px`;
  // Below the anchor when there is room, above it otherwise.
  el.style.top = `${a.bottom + 6 + m.height < window.innerHeight ? a.bottom + 6 : Math.max(8, a.top - m.height - 6)}px`;
  const outside = (e: Event): void => {
    if (!el.contains(e.target as Node)) close();
  };
  const key = (e: KeyboardEvent): void => {
    if (e.key === "Escape") close();
  };
  const close = (): void => {
    el.remove();
    window.removeEventListener("pointerdown", outside, true);
    window.removeEventListener("keydown", key, true);
    window.removeEventListener("blur", close);
    closeMenu = null;
  };
  closeMenu = close;
  window.addEventListener("pointerdown", outside, true);
  window.addEventListener("keydown", key, true);
  window.addEventListener("blur", close);
}

function projectMenu(): void {
  if (!state) return;
  const items: MenuItem[] = [{ label: "Start from scratch", icon: icons.box, checked: true }];
  const others = state.projects.filter((p) => !p.current || scratch);
  if (others.length) items.push({ sep: true }, { cap: "Open a project" });
  for (const p of others.slice(0, 8)) {
    items.push({
      label: p.name,
      icon: icons.folder,
      run: () => {
        if (p.current) {
          scratch = false;
          render();
        } else post({ type: "openProject", path: p.path });
      },
    });
  }
  items.push({ sep: true }, { label: "Open a folder…", icon: icons.folderPlus, run: () => post({ type: "pickFolder" }) });
  menu(leadChip, items);
}

function modelMenu(): void {
  if (!state) return;
  const current = state.model;
  menu(
    modelChip,
    state.models.map((m) => ({ label: cap(m), checked: m === current, run: () => post({ type: "setModel", model: m }) })),
    "right",
  );
}

const cap = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

// ---- thread -------------------------------------------------------------------------

const nodes = new Map<string, HTMLElement>();
let shownChat = "";
let stick = true;

thread.addEventListener("scroll", () => {
  stick = thread.scrollHeight - thread.scrollTop - thread.clientHeight < 40;
});

const VERB: Record<ToolKind, string> = { read: "Read", search: "Searched", edit: "Edited", create: "Created", open: "Opened", diff: "Compared", setup: "" };
const ICON: Record<ToolKind, string> = { read: icons.eye, search: icons.search, edit: icons.pencil, create: icons.file, open: icons.code, diff: icons.diff, setup: icons.box };

function toolRow(b: ToolBlock): HTMLElement {
  const open = b.file ? (): void => post({ type: "openFile", file: b.file!, line: b.line }) : undefined;
  return h(
    open ? "button" : "div",
    { class: `tool${open ? " link" : ""}${b.error ? " err" : ""}`, title: b.file ? `Open ${b.file}` : undefined, onclick: open },
    h("i", { html: ICON[b.kind] }),
    VERB[b.kind] ? h("span", { class: "verb" }, VERB[b.kind]) : null,
    h("span", { class: "label", html: `<bdi>${esc(b.label)}</bdi>` }),
    b.added ? h("span", { class: "add" }, `+${b.added}`) : null,
    b.removed ? h("span", { class: "del" }, `−${b.removed}`) : null,
  );
}

function elapsed(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${Math.max(1, s)}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

function userNode(item: UserItem): HTMLElement {
  const el = h("div", { class: "user" });
  if (item.circle) {
    const c = item.circle;
    el.append(
      h(
        "button",
        { class: "circle", title: c.file ? `Open ${c.file}` : undefined, onclick: () => c.file && post({ type: "openFile", file: c.file, line: c.line }) },
        h("i", { html: icons.lasso }),
        h("span", {}, c.label),
      ),
      h("div", {}, item.text),
    );
  } else el.append(item.text);
  if (item.images) el.append(h("div", { class: "imgs" }, h("i", { html: icons.image }), `${item.images} image${item.images > 1 ? "s" : ""}`));
  return el;
}

/** Back-to-back edits of one file read as a single row. */
function merged(blocks: Block[]): Block[] {
  const out: Block[] = [];
  for (const b of blocks) {
    const prev = out[out.length - 1];
    if (b.type === "tool" && b.kind === "edit" && !b.error && prev?.type === "tool" && prev.kind === "edit" && !prev.error && prev.file === b.file) {
      out[out.length - 1] = { ...prev, line: prev.line ?? b.line, added: (prev.added ?? 0) + (b.added ?? 0), removed: (prev.removed ?? 0) + (b.removed ?? 0) };
    } else out.push(b);
  }
  return out;
}

function agentNode(item: AgentItem): HTMLElement {
  const el = h("div", { class: "agent" });
  let tools: HTMLElement | null = null;
  const each = (b: Block): void => {
    if (b.type === "text") {
      tools = null;
      if (b.text.trim()) el.append(h("div", { class: "md", html: markdown(b.text) }));
    } else {
      if (!tools) {
        tools = h("div", { class: "tools" });
        el.append(tools);
      }
      tools.append(toolRow(b));
    }
  };
  merged(item.blocks).forEach(each);

  const last = item.blocks[item.blocks.length - 1];
  if (item.state === "running" && !(last?.type === "text" && last.streaming)) {
    el.append(h("div", { class: "thinking" }, h("i"), h("span", { class: "shimmer" }, item.blocks.length ? "Working" : "Thinking")));
  }
  if (item.state === "failed") el.append(h("div", { class: "note bad" }, item.detail || "Something went wrong."));
  if (item.state === "stopped") el.append(h("div", { class: "note" }, "Stopped."));
  if (item.state !== "running" && (item.undoable || item.undone || item.ms)) {
    const foot = h("div", { class: "foot" });
    if (item.undoable) foot.append(h("button", { html: `${icons.undo}<span>Undo</span>`, title: "Revert every change this turn made", onclick: () => post({ type: "undo", turn: item.id }) }));
    if (item.undone) foot.append(h("span", {}, "Undone"));
    if (item.ms) foot.append(h("span", {}, elapsed(item.ms)));
    el.append(foot);
  }
  return el;
}

const itemNode = (item: Item): HTMLElement => (item.kind === "user" ? userNode(item) : agentNode(item));

function renderThread(full: boolean): void {
  const c = state?.chat;
  if (!c) {
    threadInner.replaceChildren();
    nodes.clear();
    shownChat = "";
    return;
  }
  if (full || shownChat !== c.id) {
    nodes.clear();
    threadInner.replaceChildren();
    shownChat = c.id;
    for (const item of c.items) {
      const node = itemNode(item);
      nodes.set(item.id, node);
      threadInner.append(node);
    }
    stick = true;
  }
  pin();
}

function refreshItem(c: Chat, id: string): void {
  const item = c.items.find((i) => i.id === id);
  if (!item) return;
  const next = itemNode(item);
  const prev = nodes.get(id);
  if (prev) prev.replaceWith(next);
  else threadInner.append(next);
  nodes.set(id, next);
  pin();
}

function pin(): void {
  if (stick) thread.scrollTop = thread.scrollHeight;
}

function onEvent(e: ChatEvent): void {
  const c = state?.chat;
  if (!c || c.id !== e.chat) return;
  applyEvent(c, e);
  if (e.type === "title") title.textContent = c.title;
  else refreshItem(c, e.type === "user" ? e.item.id : e.turn);
}

// ---- composer -----------------------------------------------------------------------------

function grow(): void {
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 220)}px`;
}

function renderThumbs(): void {
  thumbs.replaceChildren(
    ...images.map((src, i) =>
      h(
        "div",
        { class: "thumb" },
        h("img", { src, alt: "" }),
        h("button", {
          html: icons.x,
          title: "Remove",
          onclick: () => {
            images.splice(i, 1);
            renderThumbs();
          },
        }),
      ),
    ),
  );
}

function addImages(files: Iterable<File>): void {
  for (const file of files) {
    if (!file.type.startsWith("image/") || images.length >= 4 || file.size > 4_000_000) continue;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string" && images.length < 4) {
        images.push(reader.result);
        renderThumbs();
      }
    };
    reader.readAsDataURL(file);
  }
}

input.value = local.draft;
input.addEventListener("input", () => {
  grow();
  local.draft = input.value;
  remember();
  renderSend();
});
input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send();
  }
});
input.addEventListener("paste", (e) => {
  const files = [...(e.clipboardData?.files ?? [])];
  if (files.some((f) => f.type.startsWith("image/"))) {
    e.preventDefault();
    addImages(files);
  }
});
fileInput.addEventListener("change", () => {
  addImages(fileInput.files ?? []);
  fileInput.value = "";
});
addr.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    go(addr.value || "/");
    frame.focus();
  }
});

function renderSend(): void {
  const busy = !!state?.busy;
  sendBtn.className = `send${busy ? " stop" : ""}`;
  sendBtn.innerHTML = busy ? icons.stop : icons.up;
  sendBtn.title = busy ? "Stop" : "Send";
  sendBtn.toggleAttribute("disabled", !busy && !input.value.trim());
}

// ---- render -----------------------------------------------------------------------------------

function layout(): void {
  // The rail gives way first when the window, or the space left by the code pane, is narrow.
  const room = window.innerWidth >= (isHome() ? 720 : 1080);
  const open = local.rail && room;
  app.className = `${isHome() ? "home" : "work"} ${open ? "rail-open" : "no-rail"}`;
}

function renderRail(s: ShellState): void {
  chatList.replaceChildren(
    ...(s.chats.length
      ? s.chats.map((c) =>
          h(
            "button",
            { class: `row${c.id === s.chat?.id && !scratch ? " active" : ""}`, onclick: () => { scratch = false; post({ type: "openChat", id: c.id }); } },
            h("span", {}, c.title),
            c.running ? h("i", { class: "dot" }) : null,
            h("i", {
              class: "act",
              title: "Delete chat",
              html: icons.trash,
              onclick: (e) => {
                e.stopPropagation();
                post({ type: "deleteChat", id: c.id });
              },
            }),
          ),
        )
      : [h("div", { class: "empty" }, s.project ? "No chats yet" : "Chats live in a project")]),
  );
  projectList.replaceChildren(
    ...(s.projects.length
      ? s.projects.map((p) =>
          h(
            "button",
            {
              class: `row${p.current && !scratch ? " active" : ""}`,
              title: p.path,
              onclick: () => {
                if (p.current) {
                  scratch = false;
                  render();
                } else post({ type: "openProject", path: p.path });
              },
            },
            h("i", { html: icons.folder }),
            h("span", {}, p.name),
          ),
        )
      : [h("div", { class: "empty" }, "Nothing here yet")]),
  );
  led.className = `led${s.problem ? " bad" : ""}`;
  footText.textContent = s.problem ? "Claude unavailable" : `Claude · ${cap(s.model)}`;
  footText.title = s.problem ?? "";
}

function renderPreview(s: ShellState): void {
  const p = s.preview;
  const ready = p.state === "ready" && !!p.origin;
  if (ready && (frameOrigin !== p.origin || !wasReady)) {
    frameOrigin = p.origin;
    frame.src = frameOrigin + path;
  }
  wasReady = ready;
  veil.hidden = ready;
  if (!ready) {
    const waiting = p.state === "installing" || p.state === "starting";
    veil.replaceChildren();
    veil.append(
      ...[
      waiting ? h("div", { class: "spin" }) : null,
      h("div", { class: "big" }, p.state === "installing" ? "Installing dependencies" : p.state === "starting" ? "Starting the preview" : p.state === "failed" ? "The preview could not start" : "The preview is not running"),
      p.detail && !waiting ? h("div", { class: "small" }, p.detail) : null,
      waiting ? h("div", { class: "small" }, p.state === "installing" ? "First run only. Claude can start writing while this finishes." : "") : h("button", { onclick: () => post({ type: "restartPreview" }) }, "Start preview"),
      ].filter((n): n is HTMLDivElement | HTMLButtonElement => n !== null),
    );
  }
  codeBtn.classList.toggle("on", s.codeOpen);
  codeBtn.title = s.codeOpen ? "Hide code" : "Show code";

  const unstamped = ready && p.stamped === false;
  warn.hidden = !unstamped;
  if (unstamped && !warn.childElementCount) {
    warn.append(
      h("i", { html: icons.warn }),
      h("span", {}, "Select-to-edit is off here. Restart your dev server from a VS Code terminal to turn it on."),
    );
  }
  tip.hidden = !ready || !local.tip || unstamped;
  if (!tip.childElementCount) {
    tip.append(
      h("i", { html: icons.lasso }),
      h("span", {}),
      h("button", {
        html: icons.x,
        title: "Dismiss",
        onclick: () => {
          local.tip = false;
          remember();
          tip.hidden = true;
        },
      }),
    );
  }
  tip.children[1]!.textContent = `Hold ${s.modifier} and drag a box around anything to change it`;
}

function render(full = false): void {
  const s = state;
  if (!s) return;
  layout();
  renderRail(s);
  title.textContent = isHome() ? "" : (s.chat?.title ?? "New chat");
  renderThread(full);
  renderPreview(s);

  const home = isHome();
  input.placeholder = home ? "Describe the app you want to build" : s.chat?.items.length ? "Ask for a change" : "What should we build or change?";
  leadChip.innerHTML = `${icons.box}<span>Start from scratch</span>${icons.chevron}`;
  modelChip.innerHTML = `<span>${esc(cap(s.model))}</span>${icons.chevron}`;
  hint.className = `hint${s.problem ? " bad" : ""}`;
  hint.textContent = s.problem ?? (home ? "Enter to build. CodeCork sets up the project, writes the code and shows it live." : "");
  offer.hidden = !(home && s.quietOffer);
  renderSend();
  grow();
}

window.addEventListener("resize", layout);
window.addEventListener("message", (e: MessageEvent<ToShell>) => {
  const msg = e.data;
  if (!msg || typeof msg.type !== "string") return;
  if (msg.type === "state") {
    const first = state === null;
    const switched = state?.chat?.id !== msg.state.chat?.id;
    // The same chat: this side has applied the same events, so keep its copy and its scroll position.
    if (!switched && state?.chat && msg.state.chat) msg.state.chat = state.chat;
    state = msg.state;
    if (!state.project) scratch = false;
    render(first || switched);
    if (first || switched) input.focus();
  } else if (msg.type === "event") {
    onEvent(msg.event);
  } else if (msg.type === "url") {
    try {
      const u = new URL(msg.url);
      path = u.pathname + u.search + u.hash;
      if (document.activeElement !== addr) addr.value = path;
    } catch {
      /* not a URL */
    }
  } else if (msg.type === "focus") {
    input.focus();
  }
});

renderThumbs();
grow();
post({ type: "ready" });
