/**
 * What Claude can use in this project's chats besides the model itself: MCP servers (and whether each is
 * connected), plugins, skills, commands and helpers. Read-only: these are set up with Claude Code itself, and this
 * view shows what a chat will find.
 */
import type { AgentInfo, Capabilities, PluginInfo, ServerInfo, ServerStatus, SlashCommand } from "../../core/claude/session";
import { h, iconBtn } from "../dom";
import { icons } from "../icons";
import { toast } from "../menu";
import type { PaneHandle, PaneView } from "../panes";
import { capabilities, capabilitiesChanged, openMemory, refreshCapabilities, sessionIcons } from "../session";
import { changed, state } from "../store";
import { openTerminal } from "../workspace";

const STATUS: Record<ServerStatus, { text: string; tone: "ok" | "bad" | "warn" | "off" }> = {
  connected: { text: "Connected", tone: "ok" },
  failed: { text: "Could not connect", tone: "bad" },
  "needs-auth": { text: "Needs sign-in", tone: "warn" },
  pending: { text: "Connecting…", tone: "off" },
  disabled: { text: "Switched off", tone: "off" },
};

/** "plugin:tools:tracker" is how the CLI names a plugin's server; people know it as "tracker". */
const serverName = (name: string): string => /^plugin:[^:]+:(.+)$/.exec(name)?.[1] ?? name;
const from = (source: string): string => (source === "user" ? "Yours, in every project" : source === "project" ? "This project" : source === "local" ? "This project, only you" : source === "built in" ? "Built in" : source ? `Plugin: ${source}` : "");

class CapabilitiesView implements PaneView {
  readonly el: HTMLElement;
  private readonly body = h("div", { class: "caps-body" });
  private readonly search = h("input", { type: "text", class: "caps-search", placeholder: "Filter", spellcheck: "false", "aria-label": "Filter skills and tools" });
  private readonly refreshBtn: HTMLButtonElement;
  private readonly offs: (() => void)[] = [];

  constructor(_pane: PaneHandle) {
    this.refreshBtn = iconBtn(icons.reload, "Check the servers again", () => void this.refresh());
    this.el = h(
      "div",
      { class: "caps" },
      h("div", { class: "caps-head" }, h("div", { class: "caps-title" }, h("b", {}, "Skills and tools"), h("span", {}, "What Claude can use in this project's chats.")), this.search, this.refreshBtn),
      this.body,
    );
    this.search.addEventListener("input", () => this.draw());
    this.offs.push(
      capabilitiesChanged.on(() => this.draw()),
      changed.on((prev) => prev.problem !== state.problem && this.draw()),
    );
    this.draw();
  }

  focus(): void {
    this.search.focus({ preventScroll: true });
  }

  shown(): void {
    // A server that was connecting when the list was last read has usually made up its mind by now.
    if (capabilities().servers.some((s) => s.status === "pending")) void this.refresh(true);
  }

  dispose(): void {
    for (const off of this.offs) off();
  }

  private async refresh(quiet = false): Promise<void> {
    this.refreshBtn.classList.add("spinning");
    try {
      await refreshCapabilities();
    } catch (err) {
      if (!quiet) toast((err as Error).message, { bad: true });
    } finally {
      this.refreshBtn.classList.remove("spinning");
    }
  }

  private draw(): void {
    const caps: Capabilities = capabilities();
    if (!caps.known) {
      this.body.replaceChildren(
        state.problem
          ? h("div", { class: "caps-empty" }, h("div", { class: "big" }, "Claude Code is not running"), h("div", {}, state.problem))
          : h("div", { class: "caps-empty" }, h("div", { class: "spin" }), h("div", {}, "Asking Claude Code what it has…")),
      );
      return;
    }
    const q = this.search.value.trim().toLowerCase();
    const hit = (...parts: (string | undefined)[]): boolean => !q || parts.some((p) => p?.toLowerCase().includes(q));
    const servers = caps.servers.filter((s) => hit(s.name, s.source, STATUS[s.status].text));
    const plugins = caps.plugins.filter((p) => hit(p.name, p.source));
    const skills = caps.commands.filter((c) => c.kind === "skill" && hit(c.name, c.description, c.source));
    // Before the first message the CLI has not said which commands are skills; they are all listed together until it has.
    const commands = caps.commands.filter((c) => c.kind !== "skill" && c.source !== "built in" && c.source !== "" && hit(c.name, c.description, c.source));
    const helpers = caps.agents.filter((a) => hit(a.name, a.description, a.source));
    const sections = [
      this.section("MCP servers", "Tools from other programs and services.", servers.map((s) => this.serverRow(s)), caps.servers.length, "No MCP servers are set up."),
      this.section("Plugins", "Bundles that add skills, commands, helpers and servers.", plugins.map((p) => this.pluginRow(p)), caps.plugins.length, "No plugins are installed."),
      this.section("Skills", "Know-how Claude picks up when a task calls for it. Type / in a chat to use one yourself.", skills.map((c) => this.commandRow(c, sessionIcons.skill)), caps.commands.filter((c) => c.kind === "skill").length, caps.complete ? "No skills yet." : "Listed with the commands below until a chat has had its first message."),
      this.section("Commands", "Saved prompts, yours and your plugins'. Type / in a chat to run one.", commands.map((c) => this.commandRow(c, sessionIcons.slash)), caps.commands.filter((c) => c.kind !== "skill" && c.source !== "built in" && c.source !== "").length, "No saved commands yet."),
      this.section("Helpers", "Agents Claude can hand part of the work to.", helpers.map((a) => this.helperRow(a)), caps.agents.length, "No helpers."),
    ];
    const none = q && servers.length + plugins.length + skills.length + commands.length + helpers.length === 0;
    this.body.replaceChildren(
      ...(none ? [h("div", { class: "caps-empty" }, h("div", {}, `Nothing matches “${this.search.value.trim()}”.`))] : sections.filter((s): s is HTMLElement => !!s)),
      h(
        "div",
        { class: "caps-foot" },
        h("span", {}, "These are set up with Claude Code itself, in a terminal ("),
        h("code", {}, "claude mcp"),
        h("span", {}, ", "),
        h("code", {}, "claude plugin"),
        h("span", {}, ") or in the project's "),
        h("code", {}, ".claude"),
        h("span", {}, " folder. New chats pick up what changed. "),
        h("button", { type: "button", class: "caps-link", onclick: () => openTerminal() }, "Open a terminal"),
        h("span", {}, " · "),
        h("button", { type: "button", class: "caps-link", onclick: () => openMemory() }, "Open memory"),
        caps.version ? h("span", { class: "caps-version" }, ` · Claude Code ${caps.version}`) : null,
      ),
    );
  }

  /** A titled group. While filtering, groups with no match are left out; otherwise an empty one says so. */
  private section(title: string, about: string, rows: HTMLElement[], total: number, empty: string): HTMLElement | null {
    if (rows.length === 0 && total > 0) return null;
    return h(
      "section",
      { class: "caps-section", "aria-label": title },
      h("h3", {}, h("span", {}, title), total ? h("span", { class: "count" }, String(total)) : null),
      h("div", { class: "caps-about" }, about),
      rows.length ? h("div", { class: "caps-rows" }, ...rows) : h("div", { class: "caps-none" }, empty),
    );
  }

  private serverRow(s: ServerInfo): HTMLElement {
    const st = STATUS[s.status];
    const facts = [from(s.source), s.status === "connected" && s.tools !== undefined ? `${s.tools} ${s.tools === 1 ? "tool" : "tools"}` : "", s.target ?? ""].filter(Boolean);
    return h(
      "div",
      { class: `caps-row server ${st.tone}`, "data-name": s.name },
      h("i", { class: `caps-led ${st.tone}`, "aria-hidden": "true" }),
      h(
        "div",
        { class: "text" },
        h("div", { class: "label" }, h("span", {}, serverName(s.name)), h("span", { class: `caps-status ${st.tone}` }, st.text)),
        facts.length ? h("div", { class: "detail" }, facts.join(" · ")) : null,
        s.status === "failed" && s.error ? h("div", { class: "detail bad" }, s.error) : null,
        s.status === "needs-auth" ? h("div", { class: "detail" }, "Sign in from Claude Code: run ", h("code", {}, "claude"), " in a terminal and type ", h("code", {}, "/mcp"), ".") : null,
      ),
    );
  }

  private pluginRow(p: PluginInfo): HTMLElement {
    return h(
      "div",
      { class: "caps-row", "data-name": p.name },
      h("i", { class: "ic", html: icons.box }),
      h("div", { class: "text" }, h("div", { class: "label" }, h("span", {}, p.name), p.version ? h("span", { class: "caps-tag" }, p.version) : null), p.source && p.source !== p.name ? h("div", { class: "detail" }, p.source) : null),
    );
  }

  private commandRow(c: SlashCommand, icon: string): HTMLElement {
    return h(
      "div",
      { class: "caps-row", "data-name": c.name },
      h("i", { class: "ic", html: icon }),
      h(
        "div",
        { class: "text" },
        h("div", { class: "label" }, h("span", {}, `/${c.name}`), c.hint ? h("span", { class: "caps-arg" }, c.hint) : null, from(c.source) ? h("span", { class: "caps-tag" }, from(c.source)) : null),
        c.description ? h("div", { class: "detail" }, c.description) : null,
      ),
    );
  }

  private helperRow(a: AgentInfo): HTMLElement {
    return h(
      "div",
      { class: "caps-row", "data-name": a.name },
      h("i", { class: "ic", html: sessionIcons.helper }),
      h("div", { class: "text" }, h("div", { class: "label" }, h("span", {}, a.name), a.source ? h("span", { class: "caps-tag" }, from(a.source)) : null, a.model ? h("span", { class: "caps-tag" }, a.model) : null), a.description ? h("div", { class: "detail" }, a.description) : null),
    );
  }
}

export function create(_arg: string, pane: PaneHandle): PaneView {
  if (!state.project) return { el: h("div", { class: "pane-missing" }, "Open a project to see what its chats can use.") };
  return new CapabilitiesView(pane);
}
