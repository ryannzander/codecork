/**
 * What "/" and "#" do at the start of the message box.
 *
 * "/" lists the commands and skills the chat's Claude Code session offers, with CodeCork's own at the top. Most are
 * sent to the CLI as the message, exactly as typed. A few only make sense in a terminal and are left out, and a few
 * have a CodeCork equivalent that is run instead (the model picker for /model, the memory view for /memory…).
 *
 * "#" offers to add the line to the project's memory instead of sending it.
 */
import type { SlashCommand } from "../core/claude/session";
import { fuzzy, h } from "./dom";
import { icons } from "./icons";
import { popover, toast } from "./menu";
import { capabilities, capabilitiesChanged, openCapabilities, openMemory, remember, sessionIcons } from "./session";
import { openSettings } from "./settings";

/** What the chat (and its message box) can do for a command that is not sent to the CLI. */
export interface SlashActions {
  /** Start the chat over with an empty context. */
  clear(): void;
  /** Open the model and effort picker. */
  model(): void;
  rename(title: string): void;
  /** Copy the chat as Markdown. */
  copy(): void;
}

interface Native {
  name: string;
  aliases?: string[];
  description: string;
  hint?: string;
  /** Carries the command out here. Absent: the CLI does it, and CodeCork only makes sure it is offered. */
  run?: (arg: string, actions: SlashActions) => void;
}

const NATIVE: Native[] = [
  { name: "clear", aliases: ["reset", "new"], description: "Start over with an empty context. The messages stay.", run: (_arg, a) => a.clear() },
  { name: "compact", description: "Summarise the conversation so far to free up context", hint: "[what to keep]" },
  { name: "model", aliases: ["effort"], description: "Choose the model and how hard it thinks", run: (_arg, a) => a.model() },
  { name: "memory", description: "See and edit what Claude remembers between chats", run: () => openMemory() },
  { name: "mcp", aliases: ["plugin", "plugins", "skills", "agents", "list-agents"], description: "Skills, plugins and MCP servers of this session", run: () => openCapabilities() },
  { name: "config", aliases: ["settings", "permissions"], description: "Open settings", run: () => openSettings() },
  {
    name: "rename",
    description: "Give this chat a name",
    hint: "<name>",
    run: (arg, a) => (arg ? a.rename(arg) : toast("Type the new name after /rename")),
  },
  { name: "export", description: "Copy this chat as Markdown", run: (_arg, a) => a.copy() },
];

/** Built-in commands that draw in, or steer, a terminal: nothing they do has a place in this window. */
const TERMINAL_ONLY = new Set(["help", "exit", "quit", "login", "logout", "vim", "theme", "color", "focus", "doctor", "terminal-setup", "statusline", "ide", "resume", "output-style", "reload-plugins", "reload-skills", "bashes", "fast", "advisor"]);

const nativeFor = (name: string): Native | undefined => NATIVE.find((n) => n.name === name || n.aliases?.includes(name));
/** Written by the user or brought by a plugin, as opposed to built into the CLI (whose source is "built in", or not said yet). */
const own = (c: SlashCommand): boolean => c.source !== "built in" && c.source !== "";

export interface SlashItem {
  /** Without the slash. */
  name: string;
  description: string;
  hint?: string;
  /** "skill · project", "tools", "" for CodeCork's own. */
  tag: string;
  icon: string;
  native?: Native;
}

/** Everything offered after "/", in the order shown before anything is typed: CodeCork's own, then the user's, then the rest. */
export function slashItems(commands: SlashCommand[], terminalOnly: string[]): SlashItem[] {
  const terminal = new Set(terminalOnly);
  const mine = new Set(commands.filter(own).map((c) => c.name));
  // A command the user wrote under one of these names is theirs: it is listed (and sent) as theirs.
  const out: SlashItem[] = NATIVE.filter((n) => !mine.has(n.name)).map((n) => ({ name: n.name, description: n.description, hint: n.hint, tag: "", icon: n.run ? icons.command : sessionIcons.slash, native: n }));
  const rest: SlashItem[] = [];
  for (const c of commands) {
    if (terminal.has(c.name)) continue;
    if (!own(c)) {
      // A command CodeCork carries out itself is listed once, under its own description.
      if (nativeFor(c.name) || c.aliases?.some((a) => nativeFor(a))) continue;
      if (TERMINAL_ONLY.has(c.name)) continue;
    }
    const kind = c.kind === "skill" ? "skill" : "";
    rest.push({ name: c.name, description: c.description, hint: c.hint, tag: [kind, c.source === "built in" ? "" : c.source].filter(Boolean).join(" · "), icon: c.kind === "skill" ? sessionIcons.skill : sessionIcons.slash });
  }
  // The user's own first (project, then user), then built-ins, then what plugins brought.
  const rank = (i: SlashItem): number => (/\bproject\b/.test(i.tag) ? 0 : /\buser\b/.test(i.tag) ? 1 : i.name.includes(":") ? 3 : 2);
  rest.sort((a, b) => rank(a) - rank(b));
  return [...out, ...rest];
}

/** The items matching what has been typed after the slash, best first. */
export function filterSlash(items: SlashItem[], query: string, cap = 60): SlashItem[] {
  if (!query) return items.slice(0, cap);
  const q = query.toLowerCase();
  return items
    .map((item, at) => {
      const names = [item.name, ...(item.native?.aliases ?? [])];
      // What starts with the typed letters comes before what merely contains them, whatever the fuzzy score says.
      const best = Math.max(...names.map((n) => (n.toLowerCase().startsWith(q) ? 1000 - n.length : n.toLowerCase().split(/[:\-_]/).some((part) => part.startsWith(q)) ? 500 - n.length : fuzzy(q, n))));
      return { item, at, score: best };
    })
    .filter((x) => x.score >= 0)
    .sort((a, b) => b.score - a.score || a.at - b.at)
    .slice(0, cap)
    .map((x) => x.item);
}

/** "/name rest" at the very start of a message, or null. */
export function parseSlash(text: string): { name: string; arg: string } | null {
  const m = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  return m ? { name: m[1]!, arg: (m[2] ?? "").trim() } : null;
}

/** "# a note" on one line, or null. "## Heading" and anything longer than a line is an ordinary message. */
export function parseNote(text: string): string | null {
  const m = /^#(?!#)\s*(\S[^\n]*)$/.exec(text.trim());
  return m ? m[1]!.trim() : null;
}

export interface SlashOptions {
  /** The message box: the list opens above it. */
  box: HTMLElement;
  input: HTMLTextAreaElement;
  actions: SlashActions;
  /** The text was changed here: the box must grow, save its draft and redraw its button. */
  changed(): void;
  /** Send the message box's text as it stands. */
  send(): void;
}

export interface Slash {
  /** Call on every change of the text. */
  update(): void;
  /** Call first on every key press; true means the key was for the list. */
  key(e: KeyboardEvent): boolean;
  /** Call before sending; true means the text was a command carried out here and must not be sent. */
  take(text: string): boolean;
}

export function attachSlash(opts: SlashOptions): Slash {
  const { box, input } = opts;
  let list: HTMLElement | null = null;
  let close: (() => void) | null = null;
  let shown: SlashItem[] = [];
  let note: string | null = null;
  let pick = 0;
  /** The text for which the list was dismissed with Escape: it stays away until the text changes. */
  let dismissed: string | null = null;
  let offCaps: (() => void) | null = null;

  /**
   * The list fills in when the CLI answers, which can be a moment after the first "/": while a command is being
   * typed, a change in what is offered redraws it. Let go as soon as the typing has moved on or the box was left.
   */
  const watch = (): void => {
    offCaps ??= capabilitiesChanged.on(() => {
      if (document.activeElement === input) update();
      else unwatch();
    });
  };
  const unwatch = (): void => {
    offCaps?.();
    offCaps = null;
  };

  const query = (): string | null => {
    const m = /^\/([^\s/]*)$/.exec(input.value);
    // Only while the caret is still in the command's name.
    return m && (input.selectionStart ?? 0) >= 1 ? m[1]! : null;
  };

  const shut = (): void => close?.();

  const setText = (text: string): void => {
    input.value = text;
    input.setSelectionRange(text.length, text.length);
    opts.changed();
  };

  const run = (item: SlashItem, complete: boolean): void => {
    shut();
    if (complete || (item.hint && !/^\[/.test(item.hint))) {
      // Something has to follow the name (or Tab asked for the name only): finish it and let the typing go on.
      setText(`/${item.name} `);
      input.focus();
      return;
    }
    if (item.native?.run) {
      setText("");
      item.native.run("", opts.actions);
      return;
    }
    setText(`/${item.name}`);
    opts.send();
  };

  const acceptNote = (): void => {
    const text = note;
    shut();
    if (!text) return;
    setText("");
    void remember(text);
  };

  const rows = (): HTMLElement[] => {
    if (note !== null) {
      return [
        h(
          "button",
          { type: "button", role: "option", "aria-selected": "true", class: "item tall on", onpointerdown: (e: PointerEvent) => e.preventDefault(), onclick: acceptNote },
          h("i", { class: "ic", html: sessionIcons.memory }),
          h("span", { class: "text" }, h("span", { class: "label" }, "Add to project memory"), h("span", { class: "detail" }, "Claude reads it at the start of every chat. Esc sends it as a message instead.")),
          h("kbd", {}, "↵"),
        ),
      ];
    }
    return shown.map((item, i) =>
      h(
        "button",
        {
          type: "button",
          role: "option",
          id: `slash-${i}`,
          "aria-selected": String(i === pick),
          class: `item${i === pick ? " on" : ""}`,
          "data-name": item.name,
          // The row keeps to one line; the whole description is a hover away.
          title: item.description,
          onpointerdown: (e: PointerEvent) => e.preventDefault(),
          onclick: () => run(item, false),
        },
        h("i", { class: "ic", html: item.icon }),
        h("span", { class: "text" }, h("span", { class: "label" }, `/${item.name}`, item.hint ? h("span", { class: "arg" }, ` ${item.hint}`) : null), h("span", { class: "detail" }, item.description)),
        item.tag ? h("span", { class: "tag" }, item.tag) : null,
      ),
    );
  };

  const paint = (): void => {
    const nodes = rows();
    if (nodes.length === 0) {
      shut();
      return;
    }
    if (list?.isConnected) {
      list.replaceChildren(...nodes);
    } else {
      list = h("div", { class: "menu slash", role: "listbox", "aria-label": note !== null ? "Memory" : "Commands" }, ...nodes);
      close = popover(box, list, {
        above: true,
        cls: "slash-pop",
        onClose: () => {
          close = null;
          list = null;
          pick = 0;
          input.removeAttribute("aria-activedescendant");
        },
      });
      // As wide as the message box it belongs to, so the two read as one thing.
      const pop = list.parentElement;
      if (pop) pop.style.width = `${Math.max(320, box.offsetWidth)}px`;
      input.focus();
    }
    list.querySelector(".item.on")?.scrollIntoView({ block: "nearest" });
    if (note === null && shown[pick]) input.setAttribute("aria-activedescendant", `slash-${pick}`);
  };

  function update(): void {
    if (dismissed !== null && dismissed !== input.value) dismissed = null;
    const q = dismissed === null ? query() : null;
    if (q === null) unwatch();
    if (dismissed !== null) return;
    note = q === null ? parseNote(input.value) : null;
    if (q === null && note === null) {
      shut();
      return;
    }
    if (q !== null) {
      watch();
      const caps = capabilities();
      shown = filterSlash(slashItems(caps.commands, caps.terminalOnly), q);
      pick = Math.min(pick, Math.max(0, shown.length - 1));
    }
    paint();
  }

  function key(e: KeyboardEvent): boolean {
    if (!close) return false;
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      dismissed = input.value;
      shut();
      unwatch();
      return true;
    }
    if (note !== null) {
      if (e.key === "Enter" && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) {
        e.preventDefault();
        acceptNote();
        return true;
      }
      return false;
    }
    if (shown.length === 0) return false;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      pick = (pick + (e.key === "ArrowDown" ? 1 : -1) + shown.length) % shown.length;
      paint();
      return true;
    }
    if ((e.key === "Enter" && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey) || e.key === "Tab") {
      e.preventDefault();
      run(shown[pick]!, e.key === "Tab");
      return true;
    }
    return false;
  }

  function take(text: string): boolean {
    const cmd = parseSlash(text);
    const native = cmd ? nativeFor(cmd.name) : undefined;
    if (!cmd || !native?.run) return false;
    // The user's own command of the same name wins, as it does in the list.
    if (capabilities().commands.some((c) => c.name === cmd.name && own(c))) return false;
    shut();
    native.run(cmd.arg, opts.actions);
    return true;
  }

  return { update, key, take };
}
