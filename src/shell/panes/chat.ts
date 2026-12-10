/** One conversation with the agent: the thread, and the box to answer it. Several can be open side by side. */
import type { AgentItem, AskBlock, Block, Chat, ChatEvent, Item, MarkBlock, SubagentBlock, TodoBlock, ToolBlock, ToolKind, UserItem } from "../../core/chat";
import { clampEffort, DEFAULT_EFFORT, type Permission } from "../../core/models";
import { createComposer, type Composer, type Config } from "../composer";
import { compact, elapsed, esc, frame, h } from "../dom";
import { icons } from "../icons";
import { markdown } from "../markdown";
import { toast } from "../menu";
import { arrive, reduced, swap } from "../motion";
import type { PaneHandle, PaneKind, PaneView } from "../panes";
import { app } from "../rpc";
import { clearChat, sessionIcons } from "../session";
import { changed, chatChanged, getChat, loadChat, state } from "../store";
import * as tree from "../layout/tree";
import { dock, openChat, openFile } from "../workspace";

const VERB: Record<ToolKind, string> = { read: "Read", search: "Searched", edit: "Edited", create: "Created", open: "Opened", diff: "Compared", setup: "", run: "Ran", web: "Fetched", agent: "Delegated", skill: "Used skill", tool: "Used" };
/** While the step is still going, for the kinds that take a moment. */
const DOING: Partial<Record<ToolKind, string>> = { run: "Running", skill: "Loading skill", tool: "Using", edit: "Editing" };
const HELPER_STATE: Record<SubagentBlock["state"], string> = { running: "Working", done: "Done", failed: "Failed", stopped: "Stopped" };
const ICON: Record<ToolKind, string> = {
  skill: sessionIcons.skill,
  tool: sessionIcons.plug,
  read: icons.eye,
  search: icons.search,
  edit: icons.pencil,
  create: icons.file,
  open: icons.code,
  diff: icons.diff,
  setup: icons.box,
  run: icons.terminal,
  web: icons.globe,
  agent: icons.sparkle,
};
const STARTERS = ["Explain how this project is put together", "Find and fix a bug", "Add a dark mode toggle", "Make the home page look more polished"];

/** When each running turn was first seen here, for the "Working · 12s" counter. */
const seenAt = new Map<string, number>();

class ChatView implements PaneView {
  readonly el: HTMLElement;
  private chat: Chat | undefined;
  private readonly inner = h("div", { class: "thread-inner" });
  private readonly thread = h("div", { class: "thread", tabindex: "-1" }, this.inner);
  private readonly jump = h("button", { class: "jump", type: "button", hidden: true, title: "Jump to the latest", html: icons.chevron, onclick: () => this.toBottom(true) });
  private readonly queue = h("div", { class: "queue" });
  private readonly notice = h("div", { class: "notice", hidden: true });
  private readonly composer: Composer;
  private readonly nodes = new Map<string, HTMLElement>();
  /** Tool rows the user opened, so a redraw of the item keeps them open. */
  private readonly opened = new Set<string>();
  private stick = true;
  private seen = true;
  private readonly offs: (() => void)[] = [];
  private timer: number | undefined;

  constructor(
    private readonly id: string,
    private readonly pane: PaneHandle,
  ) {
    this.composer = createComposer({
      draftKey: `draft:${id}`,
      mentions: true,
      placeholder: () => (this.chat?.items.length ? "Ask for a change" : "What should we build or change?"),
      busy: () => this.busy(),
      config: () => this.config(),
      setConfig: (patch) => this.setConfig(patch),
      usage: () => this.chat?.usage,
      send: (out) => {
        this.stick = true;
        void app.send({ chat: this.id, text: out.text, images: out.images, files: out.files }).then((r) => {
          if ("error" in r) toast(r.error, { bad: true });
        }, (err: Error) => toast(err.message, { bad: true }));
      },
      stop: () => void app.stop(this.id),
      slash: {
        clear: () => void clearChat(this.id),
        rename: (title) => void app.renameChat(this.id, title),
        copy: () => void app.exportChat(this.id).then((md) => navigator.clipboard.writeText(md)).then(() => toast("Chat copied")),
      },
    });
    this.el = h(
      "div",
      { class: "chat" },
      this.thread,
      this.jump,
      h("div", { class: "chat-foot" }, h("div", { class: "chat-foot-inner" }, this.notice, this.queue, this.composer.el)),
    );
    // Only the reader scrolling up lets go of the bottom: a reply that grows between a scroll and its
    // event would otherwise look like "not at the bottom any more".
    let lastTop = 0;
    this.thread.addEventListener("scroll", () => {
      const top = this.thread.scrollTop;
      const atBottom = this.thread.scrollHeight - top - this.thread.clientHeight < 48;
      if (atBottom) this.stick = true;
      else if (top < lastTop - 2) this.stick = false;
      lastTop = top;
      if (this.stick) this.jump.hidden = true;
      else this.jump.hidden = false;
    });
    // Replies also grow after they are drawn (streaming, images, folded output), so follow the height itself.
    const grown = new ResizeObserver(() => {
      if (this.stick) this.thread.scrollTop = this.thread.scrollHeight;
    });
    grown.observe(this.inner);
    this.offs.push(() => grown.disconnect());
    // Paths and links inside replies.
    this.inner.addEventListener("click", (e) => this.clicked(e));

    this.offs.push(
      chatChanged.on(({ chat, event }) => {
        if (chat.id !== this.id) return;
        this.chat = chat;
        if (event) this.onEvent(event);
        else this.renderAll();
      }),
      changed.on(() => this.onState()),
    );
    this.chat = getChat(id);
    if (this.chat) this.renderAll();
    else {
      this.inner.append(h("div", { class: "thread-loading" }));
      void loadChat(id).then((chat) => {
        if (!chat) this.inner.replaceChildren(h("div", { class: "empty-thread" }, h("div", { class: "big" }, "This chat is gone"), h("div", { class: "small" }, "It was deleted, or it belongs to another project.")));
      });
    }
    this.timer = window.setInterval(() => this.tick(), 1000);
  }

  // ---- PaneView -----------------------------------------------------------------

  focus(): void {
    this.composer.focus();
  }

  shown(): void {
    this.seen = true;
    this.badge();
    void app.activate(this.id);
    if (this.stick) this.toBottom();
  }

  dispose(): void {
    for (const off of this.offs) off();
    clearInterval(this.timer);
  }

  // ---- state ----------------------------------------------------------------------

  private busy(): boolean {
    return !!this.chat?.items.some((i) => i.kind === "agent" && i.state === "running");
  }

  private config(): Config {
    const s = state.settings;
    const model = this.chat?.model ?? s.model;
    return { model, effort: clampEffort(model, this.chat?.effort ?? s.effort) ?? DEFAULT_EFFORT, permission: this.chat?.permission ?? s.permission };
  }

  private setConfig(patch: Partial<Config>): void {
    void app.configure(this.id, patch);
    // The choice also becomes the default for the next new chat.
    void app.settings(patch);
  }

  private onState(): void {
    this.renderQueue();
    this.renderNotice();
    this.composer.refresh();
  }

  private badge(): void {
    const c = this.chat;
    if (!c) return;
    const waiting = c.items.some((i) => i.kind === "agent" && i.state === "running" && i.blocks.some((b) => b.type === "ask" && b.state === "pending"));
    this.pane.setBadge(waiting ? "attention" : this.busy() ? "busy" : this.seen ? null : "attention");
    this.pane.setTitle(c.title);
  }

  // ---- thread ---------------------------------------------------------------------

  private renderAll(): void {
    const c = this.chat;
    if (!c) return;
    this.nodes.clear();
    this.inner.replaceChildren();
    if (c.items.length === 0) this.inner.append(this.emptyState());
    for (const item of c.items) {
      const node = this.itemNode(item);
      this.nodes.set(item.id, node);
      this.inner.append(node);
      restoreScrolls(node);
    }
    this.plan();
    this.badge();
    this.onState();
    this.stick = true;
    this.toBottom();
  }

  private emptyState(): HTMLElement {
    return h(
      "div",
      { class: "empty-thread" },
      h("div", { class: "big" }, "What should we build?"),
      h("div", { class: "small" }, `Describe a change, or hold ${state.modifier} and drag a box around anything in the preview.`),
      h(
        "div",
        { class: "starters" },
        ...STARTERS.map((text) =>
          h(
            "button",
            {
              type: "button",
              class: "starter",
              onclick: () => {
                this.composer.setText(text);
                this.composer.focus();
              },
            },
            text,
          ),
        ),
      ),
    );
  }

  private onEvent(e: ChatEvent): void {
    const c = this.chat!;
    if (e.type === "title" || e.type === "config" || e.type === "usage") {
      this.badge();
      this.composer.refresh();
      return;
    }
    const id = e.type === "user" ? e.item.id : e.turn;
    if (e.type === "delta" && this.streamInto(id)) {
      this.pin();
      return;
    }
    this.inner.querySelector(".empty-thread")?.remove();
    const item = c.items.find((i) => i.id === id);
    if (!item) return;
    const next = this.itemNode(item);
    const prev = this.nodes.get(id);
    const scrolled = prev ? scrollsOf(prev) : undefined;
    if (prev) swap(prev, next, ".tools");
    else {
      this.inner.querySelector(".plan-cta")?.remove();
      arrive(next);
      this.inner.append(next);
    }
    this.nodes.set(id, next);
    restoreScrolls(next, scrolled);
    if (e.type === "start" || e.type === "end" || e.type === "ask" || e.type === "answer") {
      if (e.type === "end" && !this.pane.visible()) this.seen = false;
      this.badge();
      this.composer.refresh();
      this.plan();
    }
    if (e.type === "user") this.stick = true;
    this.pin();
  }

  /** A streamed chunk only touches the paragraph it lands in, not the whole turn. */
  private readonly streamInto = (() => {
    const paint = frame((id: string) => {
      const item = this.chat?.items.find((i) => i.id === id);
      const node = this.nodes.get(id);
      const last = item?.kind === "agent" ? item.blocks[item.blocks.length - 1] : undefined;
      const target = [...(node?.querySelectorAll<HTMLElement>(".md.streaming") ?? [])].pop();
      if (last?.type === "text" && target) target.innerHTML = markdown(last.text);
      this.pin();
    });
    return (id: string): boolean => {
      const node = this.nodes.get(id);
      const kids = node?.children;
      // Only when the streaming paragraph is already the last thing drawn (before the "working" line).
      const tail = kids ? [...kids].reverse().find((k) => !k.classList.contains("thinking")) : undefined;
      if (!tail?.classList.contains("streaming")) return false;
      paint(id);
      return true;
    };
  })();

  private pin(): void {
    if (this.stick) this.toBottom();
    else this.jump.hidden = false;
  }

  private toBottom(smooth = false): void {
    this.stick = true;
    this.jump.hidden = true;
    this.thread.scrollTo({ top: this.thread.scrollHeight, behavior: smooth && !reduced() ? "smooth" : "auto" });
  }

  private tick(): void {
    if (!this.pane.visible()) return;
    for (const el of this.inner.querySelectorAll<HTMLElement>(".thinking .secs")) {
      const since = Number(el.dataset.since);
      if (since) el.textContent = elapsed(Date.now() - since);
    }
  }

  private clicked(e: MouseEvent): void {
    const target = e.target as HTMLElement;
    const link = target.closest("a");
    if (link) {
      e.preventDefault();
      const href = link.getAttribute("href") ?? "";
      if (/^https?:\/\//i.test(href)) void app.openExternal(href);
      return;
    }
    const copy = target.closest<HTMLElement>(".copy-code");
    if (copy) {
      const code = copy.parentElement?.querySelector("code")?.textContent ?? "";
      void navigator.clipboard.writeText(code).then(() => toast("Copied"));
      return;
    }
    const code = target.closest("code");
    if (code && !code.closest("pre")) {
      const m = /^([\w@.()[\]-][\w@./()[\]-]*\.[a-z]{1,5})(?::(\d+))?$/i.exec(code.textContent?.trim() ?? "");
      if (m) openFile(m[1]!, m[2] ? Number(m[2]) : undefined);
    }
  }

  // ---- items ----------------------------------------------------------------------

  private itemNode(item: Item): HTMLElement {
    return item.kind === "user" ? this.userNode(item) : this.agentNode(item);
  }

  private userNode(item: UserItem): HTMLElement {
    const el = h("div", { class: "user" });
    if (item.circle) {
      const c = item.circle;
      el.append(
        h("button", { type: "button", class: "circle", title: c.file ? `Open ${c.file}` : undefined, onclick: () => c.file && openFile(c.file, c.line) }, h("i", { html: icons.lasso }), h("span", {}, c.label)),
        h("div", {}, item.text),
      );
    } else el.append(item.text);
    if (item.images) el.append(h("div", { class: "imgs" }, h("i", { html: icons.image }), `${item.images} image${item.images > 1 ? "s" : ""}`));
    return el;
  }

  private toolRow(b: ToolBlock, key: string): HTMLElement {
    const open = b.file ? (): void => openFile(b.file!, b.line) : undefined;
    const head = [
      h("i", { class: b.running ? "spin-ic" : "", html: b.running ? "" : ICON[b.kind] }),
      VERB[b.kind] ? h("span", { class: "verb" }, (b.running && DOING[b.kind]) || VERB[b.kind]) : null,
      h("span", { class: "label", html: `<bdi>${esc(b.label)}</bdi>` }),
      b.added ? h("span", { class: "add" }, `+${b.added}`) : null,
      b.removed ? h("span", { class: "del" }, `−${b.removed}`) : null,
    ];
    if (b.output !== undefined && b.output !== "") {
      // A command's output folds away under its row.
      const details = h("details", { class: `tool run${b.error ? " err" : ""}` }, h("summary", {}, ...head, h("i", { class: "fold", html: icons.chevron })), h("pre", { class: "out" }, b.output));
      details.open = this.opened.has(key) || (!!b.error && !this.opened.has(`!${key}`));
      details.addEventListener("toggle", () => {
        if (details.open) {
          this.opened.add(key);
          this.opened.delete(`!${key}`);
        } else {
          this.opened.delete(key);
          this.opened.add(`!${key}`);
        }
      });
      return details;
    }
    return h(open ? "button" : "div", { class: `tool${open ? " link" : ""}${b.error ? " err" : ""}`, type: open ? "button" : undefined, title: b.file ? `Open ${b.file}` : undefined, onclick: open }, ...head);
  }

  private todoNode(b: TodoBlock): HTMLElement {
    const done = b.items.filter((t) => t.status === "done").length;
    return h(
      "div",
      { class: "todo" },
      h("div", { class: "todo-head" }, h("i", { html: icons.list }), h("span", {}, "Plan"), h("span", { class: "count" }, `${done}/${b.items.length}`)),
      ...b.items.map((t) => h("div", { class: `todo-item ${t.status}` }, h("i", { class: "box", html: t.status === "done" ? icons.check : "" }), h("span", {}, t.text))),
    );
  }

  private askNode(b: AskBlock): HTMLElement {
    const answer = (allow: boolean, always = false): void => void app.answer(this.id, b.id, allow, always);
    const el = h(
      "div",
      { class: `ask ${b.state}` },
      h(
        "div",
        { class: "ask-head" },
        h("i", { html: icons.shield }),
        // A helper's question says whose it is: the user did not start that helper themselves.
        h("span", {}, b.from ? h("span", { class: "ask-from" }, `${b.from} asks: `) : null, b.title),
        b.state !== "pending" ? h("span", { class: "ask-state" }, b.state === "allowed" ? "Allowed" : "Denied") : null,
      ),
      h("pre", { class: "ask-detail" }, b.detail),
    );
    if (b.state === "pending") {
      // A rule for one tool of an MCP server or plugin is kept under its full name; nobody needs to read that.
      const always = !b.rule
        ? null
        : b.rule.startsWith("tool:")
          ? h("button", { type: "button", class: "btn", title: "Never ask again for this tool in this project", onclick: () => answer(true, true) }, "Always allow this tool")
          : h("button", { type: "button", class: "btn", title: `Never ask again for commands starting with "${b.rule}" in this project`, onclick: () => answer(true, true) }, `Always allow `, h("code", {}, b.rule));
      el.append(
        h(
          "div",
          { class: "ask-actions" },
          h("button", { type: "button", class: "btn primary", onclick: () => answer(true) }, "Allow"),
          always,
          h("button", { type: "button", class: "btn", onclick: () => answer(false) }, "Deny"),
        ),
      );
    }
    return el;
  }

  /** A helper the agent started: what it was asked, how it is doing, and its own steps folded inside. */
  private helperNode(b: SubagentBlock, key: string): HTMLElement {
    const meta = [b.tools ? `${b.tools} ${b.tools === 1 ? "step" : "steps"}` : "", b.tokens ? `${compact(b.tokens)} tokens` : "", b.ms ? elapsed(b.ms) : ""].filter(Boolean).join(" · ");
    const mark = b.state === "running" ? h("i", { class: "spin-ic" }) : h("i", { class: "helper-mark", html: b.state === "done" ? icons.check : b.state === "failed" ? icons.x : icons.minus });
    const body = h("div", { class: "helper-body", "data-scroll": key });
    if (b.earlier) body.append(h("div", { class: "note" }, `${b.earlier} earlier ${b.earlier === 1 ? "step" : "steps"} not shown`));
    let tools: HTMLElement | null = null;
    merged(b.blocks).forEach((n, i) => {
      if (n.type === "text") {
        tools = null;
        if (n.text.trim()) body.append(h("div", { class: "md", html: markdown(n.text) }));
      } else if (n.type === "tool") {
        if (!tools) {
          tools = h("div", { class: "tools" });
          body.append(tools);
        }
        tools.append(this.toolRow(n, `${key}:${n.id ?? i}`));
      }
    });
    // What it handed back, unless its last words already were exactly that.
    const report = b.report?.trim();
    const said = b.blocks.some((n) => n.type === "text" && n.text.trim().slice(0, 200) === report?.slice(0, 200));
    if (report && !said) body.append(h("div", { class: "helper-report md", html: markdown(report) }));
    if (!body.childElementCount) body.append(h("div", { class: "note" }, b.state === "running" ? "Nothing to show yet." : "It reported back without showing its steps."));
    const details = h(
      "details",
      { class: "helper-fold" },
      h(
        "summary",
        { "aria-label": `${b.name}: ${b.label}. ${HELPER_STATE[b.state]}.` },
        mark,
        h("span", { class: "helper-name" }, b.name),
        h("span", { class: "helper-label", title: b.label }, b.label),
        b.state === "failed" || b.state === "stopped" ? h("span", { class: "helper-state" }, HELPER_STATE[b.state]) : null,
        meta ? h("span", { class: "helper-meta" }, meta) : null,
        h("i", { class: "fold", html: icons.chevron }),
      ),
      body,
    );
    // Open while it works, folded once it is done, unless the reader chose otherwise.
    details.open = this.opened.has(key) || (b.state === "running" && !this.opened.has(`!${key}`));
    // Being opened by the line above also fires "toggle"; only a click (or its keyboard twin) is the reader's choice.
    let byHand = false;
    details.querySelector("summary")!.addEventListener("click", () => (byHand = true));
    details.addEventListener("toggle", () => {
      if (details.open && b.state === "running") body.scrollTop = body.scrollHeight;
      if (!byHand) return;
      byHand = false;
      this.opened.delete(details.open ? `!${key}` : key);
      this.opened.add(details.open ? key : `!${key}`);
    });
    return h(
      "div",
      { class: `helper ${b.state}`, "data-helper": b.id },
      details,
      // What it is doing right now stays in view even when the card is folded.
      b.state === "running" && b.doing ? h("div", { class: "helper-doing" }, h("span", { class: "shimmer" }, b.doing)) : null,
    );
  }

  /** A line across the thread: the conversation was cleared or summarised here. */
  private markNode(b: MarkBlock): HTMLElement {
    const text = b.mark === "cleared" ? "Context cleared" : b.mark === "compacting" ? "Summarising the conversation…" : b.mark === "compacted" ? (b.auto ? "Summarised to make room" : "Conversation summarised") : "Could not summarise the conversation";
    const hint =
      b.mark === "cleared"
        ? "Claude remembers nothing from above this line"
        : b.mark === "compacted"
          ? "Claude now works from a summary of everything above this line"
          : undefined;
    return h(
      "div",
      { class: `mark ${b.mark}`, role: "separator", "aria-label": b.detail ? `${text}, ${b.detail}` : text, title: hint },
      h("span", { class: "mark-text" }, b.mark === "compacting" ? h("i", { class: "spin-ic" }) : null, h("span", {}, text), b.detail ? h("span", { class: "mark-detail" }, b.detail) : null),
    );
  }

  private agentNode(item: AgentItem): HTMLElement {
    // A turn that only drew a line (a cleared or summarised chat) has no reply to copy, branch from or time.
    const bare = item.blocks.length > 0 && item.blocks.every((b) => b.type === "mark");
    const el = h("div", { class: `agent ${item.state}${bare ? " bare" : ""}` });
    let tools: HTMLElement | null = null;
    let helpers: HTMLElement | null = null;
    merged(item.blocks).forEach((b, i) => {
      if (b.type !== "tool") tools = null;
      if (b.type !== "agent") helpers = null;
      if (b.type === "text") {
        if (b.text.trim()) el.append(h("div", { class: `md${b.streaming ? " streaming" : ""}`, html: markdown(b.text) }));
      } else if (b.type === "todo") {
        el.append(this.todoNode(b));
      } else if (b.type === "ask") {
        el.append(this.askNode(b));
      } else if (b.type === "mark") {
        el.append(this.markNode(b));
      } else if (b.type === "agent") {
        // Helpers started together sit side by side.
        if (!helpers) {
          helpers = h("div", { class: "helpers" });
          el.append(helpers);
        }
        helpers.append(this.helperNode(b, `${item.id}:${b.id}`));
      } else {
        if (!tools) {
          tools = h("div", { class: "tools" });
          el.append(tools);
        }
        tools.append(this.toolRow(b, `${item.id}:${b.id ?? i}`));
      }
    });

    const last = item.blocks[item.blocks.length - 1];
    const asking = item.blocks.some((b) => b.type === "ask" && b.state === "pending");
    const summarising = last?.type === "mark" && last.mark === "compacting";
    if (item.state === "running" && !asking && !summarising && !(last?.type === "text" && last.streaming)) {
      if (!seenAt.has(item.id)) seenAt.set(item.id, Date.now());
      const since = seenAt.get(item.id)!;
      el.append(h("div", { class: "thinking" }, h("i"), h("span", { class: "shimmer" }, item.blocks.length ? "Working" : "Thinking"), h("span", { class: "secs", "data-since": since }, elapsed(Date.now() - since))));
    }
    if (item.state !== "running") seenAt.delete(item.id);
    if (item.state === "failed") el.append(h("div", { class: "note bad" }, item.detail || "Something went wrong."));
    if (item.state === "stopped") el.append(h("div", { class: "note" }, "Stopped."));
    if (item.state !== "running" && !(bare && item.state === "done")) {
      const foot = h("div", { class: "foot" });
      if (item.undoable) foot.append(h("button", { type: "button", html: `${icons.undo}<span>Undo</span>`, title: "Revert every change this turn made", onclick: () => void app.undo(item.id) }));
      if (item.undone) foot.append(h("span", {}, "Undone"));
      if (item.state === "failed" || item.state === "stopped") foot.append(h("button", { type: "button", html: `${icons.reload}<span>Try again</span>`, onclick: () => this.retry(item) }));
      const text = item.blocks.map((b) => (b.type === "text" ? b.text : "")).filter(Boolean).join("\n\n");
      if (text) foot.append(h("button", { type: "button", class: "quiet", html: icons.copy, title: "Copy reply", "aria-label": "Copy reply", onclick: () => void navigator.clipboard.writeText(text).then(() => toast("Copied")) }));
      foot.append(
        h("button", {
          type: "button",
          class: "quiet",
          html: icons.fork,
          title: "Branch a new chat from here",
          "aria-label": "Branch a new chat from here",
          onclick: () => void app.forkChat(this.id, item.id).then((c) => c && openChat(c.id, { side: true })),
        }),
      );
      if (item.ms) foot.append(h("span", { class: "ms" }, elapsed(item.ms)));
      el.append(foot);
    }
    return el;
  }

  private retry(item: AgentItem): void {
    const items = this.chat?.items ?? [];
    const at = items.indexOf(item);
    const before = items.slice(0, at).reverse().find((i) => i.kind === "user");
    if (before?.kind === "user") void app.send({ chat: this.id, text: before.text, images: [] });
  }

  /** After a plan-only reply: one button to go ahead and build it. */
  private plan(): void {
    this.inner.querySelector(".plan-cta")?.remove();
    const c = this.chat;
    const last = c?.items[c.items.length - 1];
    if (!c || this.config().permission !== "plan" || last?.kind !== "agent" || last.state !== "done") return;
    // A cleared or summarised chat ends on a line, not on a plan.
    if (last.blocks.length > 0 && last.blocks.every((b) => b.type === "mark")) return;
    const build = (permission: Permission): void => {
      void app.configure(this.id, { permission });
      void app.settings({ permission });
      void app.send({ chat: this.id, text: "Go ahead and build this plan.", images: [] });
    };
    this.inner.append(
      h(
        "div",
        { class: "plan-cta" },
        h("span", {}, "Happy with the plan?"),
        h("button", { type: "button", class: "btn primary", onclick: () => build("ask") }, "Build it"),
        h("button", { type: "button", class: "btn", title: "Build it, running commands without asking unless they look risky", onclick: () => build("auto") }, "Build on auto"),
      ),
    );
  }

  private renderQueue(): void {
    const list = state.queues[this.id] ?? [];
    this.queue.hidden = list.length === 0;
    this.queue.replaceChildren(
      ...list.map((q) =>
        h(
          "div",
          { class: "queued" },
          h("i", { html: icons.queue }),
          h("span", {}, q.text || `${q.images} image${q.images === 1 ? "" : "s"}`),
          h("button", { type: "button", html: icons.x, title: "Remove from the queue", "aria-label": "Remove from the queue", onclick: () => void app.unqueue(this.id, q.id) }),
        ),
      ),
    );
  }

  private renderNotice(): void {
    this.notice.hidden = !state.problem;
    if (!state.problem) return;
    this.notice.replaceChildren(h("i", { html: icons.warn }), h("span", {}, state.problem), h("button", { type: "button", class: "btn", onclick: () => void app.restartClaude() }, "Try again"));
  }
}

/**
 * A turn is redrawn whole when something in it changes, and a helper's steps scroll inside its card: where each
 * card was scrolled to is carried over to the new one. A card that was at its end (or is new) follows its newest step.
 */
function scrollsOf(node: HTMLElement): Map<string, number | "end"> {
  const out = new Map<string, number | "end">();
  for (const el of node.querySelectorAll<HTMLElement>("[data-scroll]")) out.set(el.dataset.scroll!, el.scrollHeight - el.scrollTop - el.clientHeight < 24 ? "end" : el.scrollTop);
  return out;
}

function restoreScrolls(node: HTMLElement, from?: Map<string, number | "end">): void {
  for (const el of node.querySelectorAll<HTMLElement>("[data-scroll]")) {
    const at = from?.get(el.dataset.scroll!) ?? "end";
    el.scrollTop = at === "end" ? el.scrollHeight : at;
  }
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

export const chatPane: PaneKind = {
  kind: "chat",
  title: (id) => getChat(id)?.title ?? state.chats.find((c) => c.id === id)?.title ?? "New chat",
  icon: icons.chat,
  create: (id, pane) => new ChatView(id, pane),
  // The last chat stays however its tab is closed (button, middle click, menu): there is always somewhere to type.
  canClose: (id) => {
    const others = dock.layout.root ? tree.panes(dock.layout).filter((p) => p.startsWith("chat:") && p !== `chat:${id}`) : [];
    if (others.length > 0) return true;
    toast("The last chat stays open");
    return false;
  },
  menu: (id) => [
    { label: "Copy as Markdown", icon: icons.copy, run: () => void app.exportChat(id).then((md) => navigator.clipboard.writeText(md)).then(() => toast("Chat copied")) },
    { label: "Branch into a new chat", icon: icons.fork, run: () => void app.forkChat(id).then((c) => c && openChat(c.id, { side: true })) },
  ],
};
